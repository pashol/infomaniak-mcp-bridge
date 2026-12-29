import type {CallToolResult} from "@modelcontextprotocol/sdk/types.js";
import path from "node:path";
import {FileError} from "./file-error.js";

const LIMIT = 5_000_000;
const MIME: Record<string, string> = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".txt": "text/plain",
    ".tex": "text/plain",
    ".sty": "text/plain",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
};

type Call = (name: string, args: {file_id: number}) => Promise<CallToolResult>;

function upstreamText(result: CallToolResult): string {
    if (result.isError) throw new FileError("kDrive request failed");
    const content = result.content.find((item) => item.type === "text");
    if (!content || content.type !== "text") throw new Error("Missing kDrive response");
    return content.text;
}

export async function nativeFile(fileId: number, call: Call): Promise<CallToolResult> {
    if (!Number.isSafeInteger(fileId) || fileId <= 0) throw new Error("Invalid file ID");
    const info = JSON.parse(upstreamText(await call("kdrive_info", {file_id: fileId}))) as {
        data?: {type?: string; name?: string; size?: number};
    };
    const file = info.data;
    if (file?.type !== "file" || !file.name) throw new FileError("Not a file");
    if (!Number.isSafeInteger(file.size) || file.size! < 0) throw new FileError("File size is unavailable");
    if (file.size! > LIMIT) throw new FileError("File is too large (maximum 5 MB)");
    const blob = upstreamText(await call("kdrive_download_file", {file_id: fileId}));
    if (blob.length > Math.ceil(LIMIT / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(blob)) {
        throw new Error("Invalid or oversized download");
    }
    const bytes = Buffer.from(blob, "base64");
    if (bytes.length > LIMIT || bytes.length !== file.size) throw new FileError("Downloaded file size mismatch");
    const mimeType = MIME[path.extname(file.name).toLowerCase()] ?? "application/octet-stream";
    return {content: [
        {type: "text", text: JSON.stringify({name: file.name, size: bytes.length, mime_type: mimeType})},
        {type: "resource", resource: {uri: `kdrive://file/${fileId}/${encodeURIComponent(file.name)}`, mimeType, blob}},
    ]};
}
