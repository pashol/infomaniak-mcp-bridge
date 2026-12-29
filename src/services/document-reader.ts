import mammoth from "mammoth";
import {DOMParser} from "@xmldom/xmldom";
import {getDocumentProxy} from "unpdf";
import {FileError} from "./file-error.js";
import {openOfficeZip} from "./office-zip.js";
import {readPresentation, readSpreadsheet} from "./office-reader.js";

export type DocumentUpstreamResult = {isError?: boolean; content: Array<{type: string; text?: string}>};
type Call = (name: string, args: {file_id: number}) => Promise<DocumentUpstreamResult>;
const MAX_BYTES = 5_000_000;
const MAX_WAITING = 10;
let waiting = 0;
let last: Promise<unknown> = Promise.resolve();

/** Runs one reader at a time to bound memory use; further requests wait for their turn. */
async function inTurn<T>(run: () => Promise<T>): Promise<T> {
    if (waiting >= MAX_WAITING) throw new FileError("Document reader is busy; try again shortly");
    waiting++;
    const result = last.then(() => {
        waiting--;
        return run();
    });
    last = result.catch(() => undefined);
    return result;
}

function text(result: DocumentUpstreamResult): string {
    if (result.isError) throw new FileError("kDrive request failed");
    const item = result.content.find((part) => part.type === "text");
    if (item?.text === undefined) throw new FileError("Empty kDrive response");
    return item.text;
}

export async function readDocument(fileId: number, call: Call) {
    if (!Number.isSafeInteger(fileId) || fileId <= 0) throw new FileError("Invalid file ID");
    return inTurn(() => read(fileId, call));
}

async function read(fileId: number, call: Call): Promise<{html: string; headers: Array<{part: string; text: string}>; footers: Array<{part: string; text: string}>; warnings: string[]} | {text: string; format: "text"} | {format: "pdf"; pages: string[]; warnings: string[]} | Awaited<ReturnType<typeof readSpreadsheet>> | Awaited<ReturnType<typeof readPresentation>>> {
    const info = JSON.parse(text(await call("kdrive_info", {file_id: fileId}))) as {
        data?: {type?: string; name?: string; size?: number};
    };
    const file = info.data;
    if (file?.type !== "file" || !file.name) throw new FileError("Unsupported file");
    const ext = file.name.split(".").pop()?.toLowerCase();
    const textFormat = ["tex", "sty", "cls", "svg", "txt", "md", "csv", "json",
        "xml", "html", "htm", "yaml", "yml", "tsv", "log", "js", "ts", "py", "css", "sh", "sql"].includes(ext ?? "");
    if (ext !== "docx" && ext !== "pdf" && ext !== "xlsx" && ext !== "pptx" && !textFormat) throw new FileError("Unsupported file format");
    if (!Number.isSafeInteger(file.size) || file.size! < 0) throw new FileError("File size is unavailable");
    if (file.size! > MAX_BYTES) throw new FileError("File is too large");
    const encoded = text(await call("kdrive_download_file", {file_id: fileId}));
    if (encoded.length > Math.ceil(MAX_BYTES / 3) * 4) throw new FileError("File is too large");
    const buffer = Buffer.from(encoded, "base64");
    if (buffer.length > MAX_BYTES) throw new FileError("File is too large");
    if (ext === "xlsx") return await readSpreadsheet(buffer);
    if (ext === "pptx") return await readPresentation(buffer);
    if (textFormat) {
        let value: string;
        try { value = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(buffer); }
        catch { throw new FileError("File is not valid UTF-8"); }
        if (value.length > 200_000) throw new FileError("Document output is too large");
        return {text: value, format: "text"};
    }
    if (ext === "pdf") {
        const pdf = await getDocumentProxy(new Uint8Array(buffer), {maxImageSize: 16_777_216});
        try {
            if (pdf.numPages > 100) throw new FileError("PDF has too many pages");
            const pages: string[] = [];
            let count = 0;
            for (let i = 1; i <= pdf.numPages; i++) {
                const page = await pdf.getPage(i);
                const content = await page.getTextContent();
                const pageText = content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
                count += pageText.length;
                if (count > 200_000) throw new FileError("Document output is too large");
                pages.push(pageText);
                page.cleanup();
            }
            const empty = pages.flatMap((value, index) => value.trim() ? [] : [index + 1]);
            return {format: "pdf", pages, warnings: empty.length
                ? [`No extractable text on page(s) ${empty.join(", ")}; OCR may be needed.`] : []};
        } finally {
            await pdf.cleanup();
        }
    }
    const zip = await openOfficeZip(buffer);
    const result = await mammoth.convertToHtml({buffer}, {
        externalFileAccess: false,
        convertImage: mammoth.images.imgElement(async () => ({src: "image-omitted"})),
    });
    if (result.value.length > 200_000) throw new FileError("Document output is too large");
    const parts = async (kind: "header" | "footer") => {
        const files = Object.keys(zip.files).filter((name) => new RegExp(`^word/${kind}[0-9]+\\.xml$`).test(name)).sort();
        return Promise.all(files.map(async (part) => {
            const xml = await zip.files[part].async("string");
            if (/<!DOCTYPE/i.test(xml)) throw new FileError("Unsupported XML document type");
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
}
