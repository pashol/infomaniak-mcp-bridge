import type {CallToolResult, Tool} from "@modelcontextprotocol/sdk/types.js";

export function nativeUploadTool(): Tool {
    return {
        name: "kdrive_upload_native_file",
        description: "Upload a ChatGPT-provided file as a new kDrive file. The file must be passed as a native file parameter, not a local path. Maximum 5 MB.",
        inputSchema: {type: "object", properties: {
            file: {type: "object", properties: {
                file_id: {type: "string"}, download_url: {type: "string"},
                file_name: {type: "string"}, mime_type: {type: "string"},
            }, required: ["file_id", "download_url"], additionalProperties: false},
            file_name: {type: "string"},
            directory_id: {type: "integer", minimum: 1},
        }, required: ["file"], additionalProperties: false},
        _meta: {"openai/fileParams": ["file"]},
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false},
    };
}

export async function uploadNativeFile(input: Record<string, unknown>, deps: {
    download: (file: unknown) => Promise<Buffer>;
    upload: (args: Record<string, unknown>) => Promise<CallToolResult>;
}): Promise<CallToolResult> {
    if (Object.keys(input).some((k) => !["file", "file_name", "directory_id"].includes(k)) ||
        !input.file || typeof input.file !== "object" || Array.isArray(input.file)) throw new Error("Invalid file arguments");
    const file = input.file as Record<string, unknown>;
    if (Object.keys(file).some((k) => !["file_id", "download_url", "file_name", "mime_type"].includes(k)) ||
        typeof file.file_id !== "string" || !file.file_id || typeof file.download_url !== "string") throw new Error("Invalid file");
    const name = input.file_name ?? file.file_name;
    if (typeof name !== "string" || !name || name.length > 200 || name === "." || name === ".." ||
        /[/\\\x00-\x1f\x7f]/.test(name)) throw new Error("Invalid filename");
    const dir = input.directory_id ?? 1;
    if (typeof dir !== "number" || !Number.isSafeInteger(dir) || dir <= 0) throw new Error("Invalid directory");
    const bytes = await deps.download(file);
    if (bytes.length > 5_000_000) throw new Error("File too large");
    return deps.upload({file_name: name, directory_id: dir, base64_content: bytes.toString("base64")});
}
