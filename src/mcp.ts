import {Router, type Request, type Response} from "express";
import {requireBearerAuth} from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {getOAuthProtectedResourceMetadataUrl} from "@modelcontextprotocol/sdk/server/auth/router.js";
import {Server} from "@modelcontextprotocol/sdk/server/index.js";
import {StreamableHTTPServerTransport} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool} from "@modelcontextprotocol/sdk/types.js";
import type {BridgeAuthProvider} from "./auth/provider.js";
import type {Config} from "./config.js";
import {decrypt} from "./crypto.js";
import {errorMessage} from "./infomaniak/api.js";
import type {PooledServer, ProcessPool} from "./services/pool.js";
import type {Service} from "./services/registry.js";
import type {Repo} from "./store/repo.js";
import {readDocument, type DocumentUpstreamResult} from "./services/document-reader.js";
import {downloadFileBytes} from "./services/file-probe.js";
import {attachmentTool, createDraftWithAttachments} from "./services/attachments.js";
import {saveAttachments, saveAttachmentsTool} from "./services/save-attachments.js";
import {nativeFile} from "./services/native-file.js";
import {nativeUploadTool, uploadNativeFile} from "./services/kdrive-upload-native.js";
import {updateFile, updateFileTool} from "./services/kdrive-update-file.js";

interface Deps {
    cfg: Config;
    repo: Repo;
    provider: BridgeAuthProvider;
    services: Service[];
    pool: ProcessPool;
    version: string;
}

export const MCP_PATH = "/mcp";
const UPSTREAM_TIMEOUT_MS = 120_000;

const READ_ONLY_TOOLS: Record<string, ReadonlySet<string>> = {
    kdrive: new Set(["kdrive_search", "kdrive_download_file", "kdrive_info", "kdrive_list", "kdrive_recents", "kdrive_shared_with_me"]),
    mail: new Set(["mail_list_mailboxes", "mail_list_folders", "mail_list_emails", "mail_search_emails", "mail_download_attachment", "mail_list_drafts"]),
    calendar: new Set(["calendar_list_calendars", "calendar_list_events", "calendar_get_event"]),
    contact: new Set(["contact_list", "contact_search"]),
};

/** tools/list view of an upstream tool with policy-hidden arguments removed from its schema. */
export function applyPolicy(service: Service, tool: Tool): Tool {
    if (READ_ONLY_TOOLS[service.name]?.has(tool.name) && tool.annotations?.readOnlyHint === undefined) {
        tool = {...tool, annotations: {...tool.annotations, readOnlyHint: true}};
    }
    const hidden = service.hiddenArgs?.names ?? [];
    if (!hidden.length || !tool.inputSchema?.properties) return tool;
    const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties).filter(([k]) => !hidden.includes(k)));
    const required = tool.inputSchema.required?.filter((k) => !hidden.includes(k));
    return {...tool, inputSchema: {...tool.inputSchema, properties, ...(required ? {required} : {})}};
}

/** Returns the reason if the call uses a hidden argument (non-empty), else undefined. */
export function policyViolation(service: Service, args: Record<string, unknown> | undefined): string | undefined {
    if (!service.hiddenArgs || !args) return undefined;
    for (const name of service.hiddenArgs.names) {
        const v = args[name];
        if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) continue;
        return `${service.hiddenArgs.reason} (argument "${name}")`;
    }
    return undefined;
}

const errorResult = (text: string): CallToolResult => ({content: [{type: "text", text}], isError: true});

export function documentReaderTool(enabled: boolean): Tool | undefined {
    if (!enabled) return undefined;
    return {
        name: "kdrive_read_document",
        description: "Read DOCX as HTML, extract text from PDF, or read UTF-8 text files (TEX, STY, CLS, SVG, TXT, MD, CSV, JSON, XML, HTML, HTM, YAML, YML, TSV, LOG, JS, TS, PY, CSS, SH, SQL) from kDrive.",
        inputSchema: {type: "object", properties: {file_id: {type: "integer", minimum: 1}}, required: ["file_id"], additionalProperties: false},
        annotations: {readOnlyHint: true},
    };
}

/**
 * Stateless Streamable HTTP: every POST builds a throwaway MCP server that proxies
 * tools/list and tools/call to the calling user's upstream processes (one official
 * Infomaniak server per enabled service, from the pool).
 */
export function mcpRouter({cfg, repo, provider, services, pool, version}: Deps): Router {
    const r = Router();
    const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(MCP_PATH, cfg.publicUrl));
    const bearer = requireBearerAuth({verifier: provider, resourceMetadataUrl});

    r.post(MCP_PATH, bearer, async (req: Request, res: Response) => {
        const userId = req.auth?.extra?.userId;
        const user = typeof userId === "string" ? await repo.getUser(userId) : undefined;
        if (!user?.apiTokenEnc) {
            // Valid bridge token but no API token on file: answer like an expired token so the
            // client re-runs the OAuth flow, which lands on enrolment.
            res.set("WWW-Authenticate", `Bearer error="invalid_token", error_description="No Infomaniak API token enrolled", resource_metadata="${resourceMetadataUrl}"`);
            res.status(401).json({error: "invalid_token", error_description: "No Infomaniak API token enrolled; reconnect the connector"});
            return;
        }
        let apiToken: string;
        try {
            apiToken = decrypt(user.apiTokenEnc, cfg.encryptionKey);
        } catch (e) {
            // E.g. the encryption key was rotated: treat as "no usable token" so the client
            // re-runs the OAuth flow and re-enrols, instead of a raw 500.
            console.error(`[mcp] stored API token undecryptable for user ${user.id}: ${errorMessage(e)}`);
            res.set("WWW-Authenticate", `Bearer error="invalid_token", error_description="No Infomaniak API token enrolled", resource_metadata="${resourceMetadataUrl}"`);
            res.status(401).json({error: "invalid_token", error_description: "No Infomaniak API token enrolled; reconnect the connector"});
            return;
        }
        const upstream = (service: Service) => pool.acquire(service, user.id, apiToken);
        const clientId = req.auth?.clientId ?? "unknown";

        const server = new Server({name: "infomaniak-mcp-bridge", version}, {capabilities: {tools: {}}});

        server.setRequestHandler(ListToolsRequestSchema, async () => {
            const lists = await Promise.allSettled(
                services.map(async (s) => (await pool.listTools(await upstream(s))).map((t) => applyPolicy(s, t))),
            );
            const tools: Tool[] = [];
            let fulfilled = 0;
            lists.forEach((l, i) => {
                if (l.status === "fulfilled") {
                    fulfilled++;
                    tools.push(...l.value);
                } else {
                    console.error(`[mcp] tools/list from ${services[i].name} failed for user ${user.id}: ${errorMessage(l.reason)}`);
                }
            });
            if (services.length > 0 && fulfilled === 0) {
                throw new Error("All upstream Infomaniak MCP services failed to list tools");
            }
            const reader = documentReaderTool(services.some((s) => s.name === "kdrive"));
            if (reader) tools.push(reader);
            if (services.some((s) => s.name === "kdrive")) tools.push({
                name: "kdrive_download_native_file",
                description: "Download the original kDrive file as an MCP embedded file resource, for clients that support native file transfer. Maximum 5 MB.",
                inputSchema: {type: "object", properties: {file_id: {type: "integer", minimum: 1}}, required: ["file_id"], additionalProperties: false},
                annotations: {readOnlyHint: true},
            });
            if (services.some((s) => s.name === "kdrive")) tools.push(nativeUploadTool());
            if (services.some((s) => s.name === "kdrive")) tools.push(updateFileTool());
            if (services.some((s) => s.name === "mail")) tools.push(attachmentTool());
            if (services.some(s => s.name === "mail") && services.some(s => s.name === "kdrive"))
                tools.push(saveAttachmentsTool());
            return {tools};
        });

        server.setRequestHandler(CallToolRequestSchema, async (req) => {
            const {name, arguments: args} = req.params;
            const started = Date.now();
            // Audit trail: who called what through which client. Tool ARGUMENTS are never
            // logged (they carry message bodies, file names, ...); the outcome line is the
            // only record of a user's actions on the shared host.
            const audit = (outcome: string, detail = "") =>
                console.info(`[audit] user=${user.id} client=${clientId} tool=${name} ${outcome}${detail ? ` (${detail})` : ""} ${Date.now() - started}ms`);
            if (name === "mail_save_attachments_to_kdrive") {
                if (!services.some(s => s.name === "mail") || !services.some(s => s.name === "kdrive"))
                    return errorResult("Mail and kDrive are required.");
                try {
                    const files = await saveAttachments(args, {token: apiToken, driveId: process.env.KDRIVE_ID ?? "", request: fetch});
                    const partial = files.some(f => f.status === "failed" || f.status === "unverified");
                    audit(partial ? "partial" : "ok");
                    return {content: [{type: "text", text: JSON.stringify({files})}], ...(partial ? {isError: true} : {})};
                } catch {
                    audit("error");
                    return errorResult("Cannot prepare attachments. Check mailbox, message, selection, filenames and size limits.");
                }
            }
            if (name === "mail_create_draft_with_attachments") {
                const mail = services.find((s) => s.name === "mail");
                const drive = services.find((s) => s.name === "kdrive");
                if (!mail) return errorResult("Mail service is not enabled.");
                let mailEntry: PooledServer | undefined;
                try {
                    const result = await createDraftWithAttachments(args ?? {}, {
                        chatFile: downloadFileBytes,
                        drive: async (tool, values) => {
                            if (!drive) throw new Error("kDrive service not enabled");
                            const entry = await upstream(drive);
                            return await entry.client.callTool({name: tool, arguments: values}, undefined, {timeout: UPSTREAM_TIMEOUT_MS}) as CallToolResult;
                        },
                        mail: async (tool, values) => {
                            mailEntry ??= await upstream(mail);
                            return await mailEntry.client.callTool({name: tool, arguments: values}, undefined, {timeout: UPSTREAM_TIMEOUT_MS}) as CallToolResult;
                        },
                    });
                    audit(result.partial ? "partial" : "ok");
                    return {content: [{type: "text", text: JSON.stringify(result)}], ...(result.partial ? {isError: true} : {})};
                } catch {
                    audit("error");
                    return errorResult("Draft creation was not confirmed. Check file permissions, types and sizes; inspect the drafts folder before retrying.");
                }
            }
            const service = services.find((s) => name.startsWith(`${s.name}_`));
            if (!service) {
                audit("rejected", "unknown tool");
                return errorResult(`Unknown tool: ${name}`);
            }
            const violation = policyViolation(service, args);
            if (violation) {
                audit("rejected", "policy");
                return errorResult(violation);
            }
            let entry: PooledServer | undefined;
            try {
                if (name === "kdrive_update_file") {
                    const fileId = await updateFile(args ?? {}, {token: apiToken, driveId: process.env.KDRIVE_ID ?? "", download: downloadFileBytes, request: fetch});
                    audit("ok");
                    return {content: [{type: "text", text: JSON.stringify({file_id: fileId})}]};
                }
                entry = await upstream(service);
                if (name === "kdrive_upload_native_file") {
                    const current = entry;
                    const result = await uploadNativeFile(args ?? {}, {
                        download: downloadFileBytes,
                        upload: async (values) => await current.client.callTool({name: "kdrive_upload_file", arguments: values}, undefined, {timeout: UPSTREAM_TIMEOUT_MS}) as CallToolResult,
                    });
                    audit(result.isError ? "error" : "ok");
                    return result;
                }
                if (name === "kdrive_download_native_file") {
                    const fileId = args?.file_id;
                    if (typeof fileId !== "number" || !Number.isSafeInteger(fileId) || fileId <= 0 ||
                        Object.keys(args ?? {}).some((key) => key !== "file_id")) return errorResult("Invalid file ID");
                    const current = entry;
                    const result = await nativeFile(fileId, async (toolName, toolArgs) =>
                        await current.client.callTool({name: toolName, arguments: toolArgs}, undefined, {timeout: UPSTREAM_TIMEOUT_MS}) as CallToolResult);
                    audit("ok");
                    return result;
                }
                if (name === "kdrive_read_document") {
                    const fileId = args?.file_id;
                    if (typeof fileId !== "number" || !Number.isSafeInteger(fileId) || fileId <= 0 ||
                        Object.keys(args ?? {}).some((key) => key !== "file_id")) {
                        audit("rejected", "invalid argument");
                        return errorResult("Invalid file ID");
                    }
                    const current = entry;
                    const document = await readDocument(fileId, async (toolName, toolArgs) =>
                        await current.client.callTool({name: toolName, arguments: toolArgs}, undefined, {timeout: UPSTREAM_TIMEOUT_MS}) as DocumentUpstreamResult);
                    audit("ok");
                    return {content: [{type: "text", text: JSON.stringify(document)}]};
                }
                const result = (await entry.client.callTool({name, arguments: args ?? {}}, undefined, {timeout: UPSTREAM_TIMEOUT_MS})) as CallToolResult;
                audit(result.isError ? "error" : "ok");
                return result;
            } catch (e) {
                // Evict wedged/broken upstream process so the next call respawns a healthy one.
                if (entry) void pool.evict(entry.key);
                if (name === "kdrive_update_file") {
                    audit("error");
                    return errorResult("Update not confirmed. Inspect the target file and its version before retrying.");
                }
                if (name === "kdrive_upload_native_file") {
                    audit("error");
                    return errorResult("Upload not confirmed. Check the target folder before retrying.");
                }
                if (name === "kdrive_read_document" || name === "kdrive_download_native_file") {
                    audit("error");
                    return errorResult("Could not read file. Check file type and size, then try again.");
                }
                audit("error", errorMessage(e));
                throw e;
            }
        });

        const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
        res.on("close", () => {
            void transport.close();
            void server.close();
        });
        try {
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (e) {
            console.error("[mcp] request failed:", e);
            if (!res.headersSent) res.status(500).json({jsonrpc: "2.0", error: {code: -32603, message: "Internal server error"}, id: null});
        }
    });

    const methodNotAllowed = (_req: Request, res: Response) => {
        res.set("Allow", "POST").status(405).json({jsonrpc: "2.0", error: {code: -32000, message: "Method not allowed."}, id: null});
    };
    r.get(MCP_PATH, methodNotAllowed);
    r.delete(MCP_PATH, methodNotAllowed);
    return r;
}
