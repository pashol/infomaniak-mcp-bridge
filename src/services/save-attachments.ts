import type {Tool} from "@modelcontextprotocol/sdk/types.js";
import {z} from "zod";

const id = z.string().min(1).max(256).regex(/^[^/\\\x00-\x1f]+$/).refine(s => s !== "." && s !== "..");
const filename = z.string().min(1).max(200).regex(/^[^/\\\x00-\x1f\x7f]+$/)
    .refine(s => s === s.trim() && s !== "." && s !== ".." && !/\p{Bidi_Control}/u.test(s));
const input = z.strictObject({
    mailbox_uuid: id.optional(), folder_id: id, message_id: id, directory_id: z.int().positive(),
    attachment_ids: z.array(id).min(1).max(20).optional(),
    filenames: z.record(z.string(), filename).optional(),
    conflict_policy: z.enum(["rename", "skip", "overwrite"]).optional(),
});

export function saveAttachmentsTool(): Tool {
    const {$schema, ...schema} = z.toJSONSchema(input, {target: "draft-7"});
    return {
        name: "mail_save_attachments_to_kdrive",
        description: "Copy attachments from one email to a kDrive directory. Omit attachment_ids for all non-inline files. filenames maps attachment IDs to new names. Default rename; use overwrite only on explicit request. Up to 20 files, 25 MiB total. Check unverified uploads before retrying.",
        inputSchema: schema as Tool["inputSchema"],
        annotations: {readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false},
    };
}

type Dependencies = {token: string; driveId: string; request: typeof fetch};
const limit = 25 * 1024 * 1024;
const attachment = z.object({
    resource: z.string().nullish(), part_id: z.union([z.number(), z.string()]).nullish(),
    name: z.string().nullish(), disposition: z.string().nullish(), content_id: z.string().nullish(),
    size: z.number().nonnegative().nullish(),
});

export async function saveAttachments(args: unknown, deps: Dependencies) {
    const a = input.parse(args);
    if (!/^[1-9]\d*$/.test(deps.driveId)) throw new Error("Invalid drive");
    const mail = "https://mail.infomaniak.com/api";
    const drive = `https://api.infomaniak.com/3/drive/${deps.driveId}`;
    const signal = AbortSignal.timeout(50_000);
    const headers = {Authorization: `Bearer ${deps.token}`};
    const options = {headers, signal, redirect: "error" as const};
    async function metadata(url: string) {
        const res = await deps.request(url, options);
        if (!res.ok) throw new Error("Request failed");
        return z.object({result:z.literal("success"), data:z.unknown()}).parse(await res.json()).data;
    }
    const mailbox = a.mailbox_uuid ?? z.array(z.object({uuid:id})).min(1).parse(await metadata(`${mail}/mailbox`))[0].uuid;
    const message = `${mail}/mail/${encodeURIComponent(mailbox)}/folder/${encodeURIComponent(a.folder_id)}/message/${encodeURIComponent(a.message_id)}`;
    const data = await metadata(`${message}?prefered_format=html&with=auto_uncrypt,thread_context`);
    const {attachments} = z.object({attachments:z.array(attachment).nullish()}).parse(data);
    const selected = (attachments ?? []).flatMap(file => {
        const disposition = file.disposition?.toLowerCase();
        if (!a.attachment_ids && (disposition === "inline" || (!disposition && file.content_id))) return [];
        const key = id.parse(file.resource?.split("?")[0].split("/").pop() || file.part_id?.toString());
        if (a.attachment_ids && !a.attachment_ids.includes(key)) return [];
        const name = filename.parse(a.filenames && Object.hasOwn(a.filenames,key) ? a.filenames[key] : file.name);
        return [{key, name, size:file.size}];
    });
    const keys = new Set(selected.map(f => f.key));
    if (a.conflict_policy === "overwrite" &&
        new Set(selected.map(f => f.name.normalize().toLowerCase())).size !== selected.length)
        throw new Error("Ambiguous overwrite targets");
    if (!keys.size || keys.size > 20 || keys.size !== selected.length ||
        (a.attachment_ids && keys.size !== a.attachment_ids.length) ||
        Object.keys(a.filenames ?? {}).some(k => !keys.has(k)) ||
        selected.reduce((n,f) => n + (f.size ?? 0),0) > limit) throw new Error("Invalid selection");

    const conflict = {rename:"rename", skip:"error", overwrite:"version"}[a.conflict_policy ?? "rename"];
    const results = [];
    let remaining = limit;
    for (const {key, name, size} of selected) {
        const item = {attachment_id:key, name, size:size ?? null};
        let uploading = false;
        let fileId: number | undefined;
        try {
            const res = await deps.request(`${message}/attachment/${encodeURIComponent(key)}`, options);
            if (!res.ok || !res.body) throw new Error("Download failed");
            const chunks: Uint8Array[] = [];
            for await (const chunk of res.body) {
                remaining -= chunk.byteLength;
                if (remaining < 0) throw new Error("Size limit");
                chunks.push(chunk);
            }
            const bytes = Buffer.concat(chunks);
            item.size = bytes.length;
            if (size != null && bytes.length !== size) throw new Error("Size mismatch");
            const params = new URLSearchParams({directory_id:String(a.directory_id), file_name:name,
                total_size:String(bytes.length), conflict});
            uploading = true;
            const upload = await deps.request(`${drive}/upload?${params}`, {...options, method:"POST",
                headers:{...headers,"Content-Type":"application/octet-stream"}, body:bytes});
            const body = await upload.json() as {result:string; data?:{id?:number}; error?:{code?:string}};
            if (conflict === "error" && body.result === "error" &&
                ["destination_already_exists","file_already_exists_error"].includes(body.error?.code ?? "")) {
                results.push({...item,status:"skipped"});
                continue;
            }
            if (body.result === "error" && body.error?.code && (upload.ok || (upload.status >= 400 && upload.status < 500))) {
                results.push({...item,status:"failed"});
                continue;
            }
            if (!upload.ok || body.result !== "success") throw new Error("Upload failed");
            fileId = z.int().positive().parse(body.data?.id);
            const saved = z.object({id:z.literal(fileId), type:z.literal("file"), name:filename,
                size:z.literal(bytes.length), parent_id:z.literal(a.directory_id).optional()})
                .parse(await metadata(`${drive}/files/${fileId}`));
            results.push({...item,status:"saved",file_id:fileId,name:saved.name,size:saved.size});
        } catch {
            results.push({...item,status:uploading ? "unverified" : "failed",file_id:fileId});
        }
    }
    return results;
}
