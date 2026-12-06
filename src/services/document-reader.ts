import mammoth from "mammoth";
import JSZip from "jszip";
import {DOMParser} from "@xmldom/xmldom";

export type DocumentUpstreamResult = {isError?: boolean; content: Array<{type: string; text?: string}>};
type Call = (name: string, args: {file_id: number}) => Promise<DocumentUpstreamResult>;
const MAX_BYTES = 5_000_000;
let busy = false;

function text(result: DocumentUpstreamResult): string {
    if (result.isError) throw new Error("kDrive request failed");
    const item = result.content.find((part) => part.type === "text");
    if (!item?.text) throw new Error("Empty kDrive response");
    return item.text;
}

export async function readDocument(fileId: number, call: Call): Promise<{html: string; headers: Array<{part: string; text: string}>; footers: Array<{part: string; text: string}>; warnings: string[]}> {
    if (!Number.isSafeInteger(fileId) || fileId <= 0) throw new Error("Invalid file ID");
    if (busy) throw new Error("Document reader is busy");
    busy = true;
    try {
        const info = JSON.parse(text(await call("kdrive_info", {file_id: fileId}))) as {
            data?: {type?: string; name?: string; size?: number};
        };
        const file = info.data;
        if (file?.type !== "file" || !file.name?.toLowerCase().endsWith(".docx")) throw new Error("Only DOCX files are supported");
        if (!Number.isSafeInteger(file.size) || file.size! < 0) throw new Error("File size is unavailable");
        if (file.size! > MAX_BYTES) throw new Error("File is too large");
        const encoded = text(await call("kdrive_download_file", {file_id: fileId}));
        if (encoded.length > Math.ceil(MAX_BYTES / 3) * 4) throw new Error("File is too large");
        const buffer = Buffer.from(encoded, "base64");
        if (buffer.length > MAX_BYTES) throw new Error("File is too large");
        const result = await mammoth.convertToHtml({buffer}, {
            externalFileAccess: false,
            convertImage: mammoth.images.imgElement(async () => ({src: "image-omitted"})),
        });
        if (result.value.length > 200_000) throw new Error("Document output is too large");
        const zip = await JSZip.loadAsync(buffer);
        const parts = async (kind: "header" | "footer") => {
            const files = Object.keys(zip.files).filter((name) => new RegExp(`^word/${kind}[0-9]+\\.xml$`).test(name)).sort();
            return Promise.all(files.map(async (part) => {
                const xml = await zip.files[part].async("string");
                if (/<!DOCTYPE/i.test(xml)) throw new Error("Unsupported XML document type");
                const document = new DOMParser().parseFromString(xml, "application/xml");
                const paragraphs = document.getElementsByTagNameNS("http://schemas.openxmlformats.org/wordprocessingml/2006/main", "p");
                const text = Array.from({length: paragraphs.length}, (_, i) => {
                    const nodes = paragraphs.item(i)!.getElementsByTagNameNS("http://schemas.openxmlformats.org/wordprocessingml/2006/main", "t");
                    return Array.from({length: nodes.length}, (_, j) => nodes.item(j)?.textContent ?? "").join("");
                }).join("\n");
                return {part, text};
            }));
        };
        const headers = await parts("header");
        const footers = await parts("footer");
        return {
            html: result.value,
            headers,
            footers,
            warnings: [
                "Headers and footers are plain text; images and complex formatting may not be preserved.",
                ...result.messages.map((message) => message.message),
            ],
        };
    } finally {
        busy = false;
    }
}
