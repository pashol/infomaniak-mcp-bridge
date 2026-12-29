import {mkdtemp, mkdir, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {CallToolResult, Tool} from "@modelcontextprotocol/sdk/types.js";

const LIMIT = 5_000_000;
type Result = CallToolResult;
type Call = (name: string, args: Record<string, unknown>) => Promise<Result>;
type Deps = {chatFile: (file: unknown) => Promise<Buffer>; drive: Call; mail: Call};

export function attachmentTool(): Tool {
    return {
        name: "mail_create_draft_with_attachments",
        description: "Create a new mail draft with files supplied by ChatGPT and/or kDrive; never sends it. Provide all attachments together. Returns a draft ID if attachment upload fails.",
        inputSchema: {
            type: "object",
            properties: {
                to: {type: "string"}, subject: {type: "string"}, body: {type: "string"},
                body_format: {type: "string", enum: ["text", "html"], description: "Format of body. Default text; html is sanitized by the mail server."},
                mailbox_uuid: {type: "string"}, cc: {type: "string"}, bcc: {type: "string"},
                files: {type: "array", maxItems: 10, items: {
                    type: "object", properties: {
                        download_url: {type: "string"}, file_id: {type: "string"},
                        mime_type: {type: "string"}, file_name: {type: "string"},
                    }, required: ["download_url", "file_id"], additionalProperties: false,
                }},
                kdrive_file_ids: {type: "array", maxItems: 10, items: {type: "integer", minimum: 1}},
            },
            required: ["to", "subject", "body"], additionalProperties: false,
        },
        _meta: {"openai/fileParams": ["files"]},
        annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false},
    };
}

function text(result: Result): string {
    if (result.isError) throw new Error("Upstream tool failed");
    const part = result.content.find((c) => c.type === "text");
    if (!part || part.type !== "text") throw new Error("Missing upstream result");
    return part.text;
}

function filename(value: unknown): string {
    if (typeof value !== "string" || !value || value.length > 200 || value === "." || value === ".." ||
        /[/\\\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid filename");
    return value;
}

export async function createDraftWithAttachments(input: Record<string, unknown>, deps: Deps): Promise<{uuid: string; attachmentsAdded: number | null; partial?: boolean; message?: string; warnings?: unknown}> {
    const allowed = ["to", "subject", "body", "cc", "bcc", "mailbox_uuid", "body_format", "files", "kdrive_file_ids"];
    if (Object.keys(input).some((k) => !allowed.includes(k)) ||
        typeof input.to !== "string" || !input.to.trim() || typeof input.subject !== "string" ||
        typeof input.body !== "string" ||
        (input.body_format !== undefined && input.body_format !== "text" && input.body_format !== "html") ||
        ["cc", "bcc", "mailbox_uuid"].some((k) => input[k] !== undefined && typeof input[k] !== "string")) throw new Error("Invalid draft arguments");
    const files = input.files ?? [];
    const ids = input.kdrive_file_ids ?? [];
    if (!Array.isArray(files) || !Array.isArray(ids) || !files.length && !ids.length || files.length + ids.length > 10 ||
        ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error("Invalid attachments");
    for (const file of files) {
        if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("Invalid file");
        const f = file as Record<string, unknown>;
        if (Object.keys(f).some((key) => !["download_url", "file_id", "file_name", "mime_type"].includes(key)) ||
            typeof f.download_url !== "string" || typeof f.file_id !== "string" || !f.file_id ||
            (f.mime_type !== undefined && typeof f.mime_type !== "string")) throw new Error("Invalid file");
        filename(f.file_name ?? "attachment");
    }
    const root = await mkdtemp(join(tmpdir(), "ik-mail-"));
    try {
        const paths: string[] = [];
        let total = 0;
        const add = async (name: string, bytes: Buffer) => {
            if (bytes.length > LIMIT || (total += bytes.length) > 20_000_000) throw new Error("Attachments too large");
            const dir = join(root, String(paths.length));
            await mkdir(dir, {mode: 0o700});
            const path = join(dir, filename(name));
            await writeFile(path, bytes, {mode: 0o600, flag: "wx"});
            paths.push(path);
        };
        for (const file of files) {
            const f = file as Record<string, unknown>;
            await add(filename(f.file_name ?? "attachment"), await deps.chatFile(f));
        }
        for (const id of ids) {
            const info = JSON.parse(text(await deps.drive("kdrive_info", {file_id: id}))) as {data?: {type?: string; name?: string; size?: number}};
            const file = info.data;
            if (file?.type !== "file" || !Number.isSafeInteger(file.size) || file.size! < 0 || file.size! > LIMIT) throw new Error("Invalid kDrive file");
            const name = filename(file.name);
            const encoded = text(await deps.drive("kdrive_download_file", {file_id: id}));
            if (encoded.length > Math.ceil(LIMIT / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new Error("Invalid kDrive file");
            const bytes = Buffer.from(encoded, "base64");
            if (bytes.length !== file.size) throw new Error("kDrive file size changed");
            await add(name, bytes);
        }
        const draftArgs = Object.fromEntries(["to", "subject", "body", "body_format", "cc", "bcc", "mailbox_uuid"].filter((k) => input[k] !== undefined).map((k) => [k, input[k]]));
        const created = JSON.parse(text(await deps.mail("mail_create_draft", draftArgs))) as {uuid?: unknown; warnings?: unknown};
        if (typeof created.uuid !== "string" || !created.uuid) throw new Error("Missing draft ID");
        try {
            text(await deps.mail("mail_update_draft", {draft_uuid: created.uuid, mailbox_uuid: input.mailbox_uuid, attachments: paths}));
            return {uuid: created.uuid, attachmentsAdded: paths.length, ...(created.warnings ? {warnings: created.warnings} : {})};
        } catch {
            return {uuid: created.uuid, attachmentsAdded: null, partial: true, message: "Draft created, but attachments could not be confirmed. Inspect the draft before retrying.", ...(created.warnings ? {warnings: created.warnings} : {})};
        }
    } finally {
        await rm(root, {recursive: true, force: true});
    }
}
