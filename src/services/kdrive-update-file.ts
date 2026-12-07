import type {Tool} from "@modelcontextprotocol/sdk/types.js";

export function updateFileTool(): Tool {
    return {name: "kdrive_update_file", description: "Replace an existing kDrive file's contents, preserving its ID. Supply base64_content or a native file (maximum 5 MB). This overwrites the file.", inputSchema: {
        type: "object", properties: {
            file_id: {type: "integer", minimum: 1}, base64_content: {type: "string"},
            file: {type: "object", properties: {file_id: {type: "string"}, download_url: {type: "string"}, file_name: {type: "string"}, mime_type: {type: "string"}}, required: ["file_id", "download_url"], additionalProperties: false},
            if_match: {type: "string", description: "Expected kDrive ETag, to prevent overwriting a newer version."},
        }, required: ["file_id"], additionalProperties: false,
    }, _meta: {"openai/fileParams": ["file"]}, annotations: {readOnlyHint: false, destructiveHint: true, openWorldHint: false}};
}

export async function updateFile(input: Record<string, unknown>, deps: {token: string; driveId: string; download: (file: unknown) => Promise<Buffer>; request: typeof fetch}): Promise<number> {
    const id = input.file_id;
    if (Object.keys(input).some(k => !["file_id", "base64_content", "file", "if_match"].includes(k)) ||
        typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 ||
        !/^[1-9]\d*$/.test(deps.driveId) ||
        (input.if_match !== undefined && (typeof input.if_match !== "string" || !/^(?:[a-fA-F0-9]{16,32}|blank)$/.test(input.if_match))) ||
        (input.file === undefined) === (input.base64_content === undefined)) throw new Error("Invalid arguments");
    let bytes: Buffer;
    if (input.base64_content !== undefined) {
        const text = input.base64_content;
        if (typeof text !== "string" || text.length > Math.ceil(5_000_000 / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) throw new Error("Invalid content");
        bytes = Buffer.from(text, "base64");
        if (bytes.toString("base64") !== text) throw new Error("Invalid content");
    } else bytes = await deps.download(input.file);
    if (!bytes.length || bytes.length > 5_000_000) throw new Error("Invalid size");
    const base = `https://api.infomaniak.com/3/drive/${deps.driveId}/upload/session`;
    const headers: Record<string, string> = {Authorization: `Bearer ${deps.token}`};
    const call = async (url: string, init: RequestInit): Promise<Record<string, any>> => {
        const response = await deps.request(url, {...init, redirect: "error", signal: AbortSignal.timeout(30_000)});
        if (!response.ok) throw new Error("kDrive request failed");
        const body = await response.json() as Record<string, any>;
        if (body?.result !== "success" || !body.data || typeof body.data !== "object") throw new Error("Invalid kDrive response");
        return body.data;
    };
    const start = await call(`${base}/start`, {method: "POST", headers: {...headers, "Content-Type": "application/json", ...(input.if_match ? {"If-Match": input.if_match as string} : {})}, body: JSON.stringify({file_id: id, total_chunks: 1, total_size: bytes.length})});
    if (start.result !== true || typeof start.token !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(start.token) || typeof start.upload_url !== "string") throw new Error("Invalid upload session");
    const host = new URL(start.upload_url);
    if (host.protocol !== "https:" || host.username || host.password || host.port || !host.hostname.endsWith(".infomaniak.com") || host.pathname !== "/" || host.search || host.hash) throw new Error("Unsafe upload host");
    const path = `/3/drive/${deps.driveId}/upload/session/${start.token}`;
    await call(`${host.origin}${path}/chunk?chunk_number=1&chunk_size=${bytes.length}`, {method: "POST", headers: {...headers, "Content-Type": "application/octet-stream"}, body: new Uint8Array(bytes)});
    const finish = await call(`${base}/${start.token}/finish`, {method: "POST", headers: {...headers, "Content-Type": "application/json"}, body: "{}"});
    if (finish.result !== true || finish.file?.id !== id) throw new Error("Update not confirmed");
    return id;
}
