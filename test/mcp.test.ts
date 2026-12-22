import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import type {AddressInfo} from "node:net";
import {after, before, describe, it} from "node:test";
import express from "express";
import type {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {BridgeAuthProvider} from "../src/auth/provider.js";
import {loadConfig} from "../src/config.js";
import {encrypt, randomToken, sha256} from "../src/crypto.js";
import {InfomaniakOidc} from "../src/infomaniak/oidc.js";
import {applyPolicy, mcpRouter} from "../src/mcp.js";
import {attachmentTool} from "../src/services/attachments.js";
import {saveAttachmentsTool} from "../src/services/save-attachments.js";
import {ProcessPool} from "../src/services/pool.js";
import {ALL_SERVICES} from "../src/services/registry.js";
import {Repo} from "../src/store/repo.js";
import {SqliteStore} from "../src/store/sqlite.js";

const KEY = randomBytes(32).toString("base64");
const cfg = loadConfig({
    PUBLIC_URL: "http://localhost:3000",
    INFOMANIAK_CLIENT_ID: "cid",
    INFOMANIAK_CLIENT_SECRET: "csecret",
    BRIDGE_ENCRYPTION_KEY: KEY,
});

describe("read-only tool annotations", () => {
    for (const [service, names] of [
        ["kdrive", ["kdrive_search", "kdrive_download_file", "kdrive_info", "kdrive_list", "kdrive_recents", "kdrive_shared_with_me"]],
        ["mail", ["mail_list_mailboxes", "mail_list_folders", "mail_list_emails", "mail_search_emails", "mail_download_attachment", "mail_list_drafts"]],
        ["calendar", ["calendar_list_calendars", "calendar_list_events", "calendar_get_event"]],
        ["contact", ["contact_list", "contact_search"]],
    ] as const) {
        for (const name of names) it(`marks ${name} read-only`, () => {
            const tool = applyPolicy(ALL_SERVICES[service], {name, inputSchema: {type: "object"}});
            assert.equal(tool.annotations?.readOnlyHint, true);
        });
    }
    it("does not mark writes, uncertain reads, unknown tools or other services as read-only", () => {
        for (const name of ["mail_create_draft", "mail_send_email", "mail_read_email", "mail_unrecognized"]) {
            assert.notEqual(applyPolicy(ALL_SERVICES.mail, {name, inputSchema: {type: "object"}}).annotations?.readOnlyHint, true);
        }
        assert.notEqual(applyPolicy(ALL_SERVICES.calendar, {name: "mail_search_emails", inputSchema: {type: "object"}}).annotations?.readOnlyHint, true);
    });
    it("preserves an upstream explicit write annotation", () => {
        const tool = applyPolicy(ALL_SERVICES.mail, {name: "mail_search_emails", inputSchema: {type: "object"}, annotations: {readOnlyHint: false}});
        assert.equal(tool.annotations?.readOnlyHint, false);
    });
});

describe("mail tool annotations", () => {
    for (const [names, readOnlyHint, destructiveHint, openWorldHint, idempotentHint] of [
        [["list_mailboxes", "list_folders", "list_emails", "search_emails", "download_attachment", "list_drafts"], true, false, false, true],
        [["create_folder", "create_draft"], false, false, false, false],
        [["read_email", "mark_email", "flag_email", "rename_folder", "move_email", "archive_email"], false, false, false, true],
        [["delete_folder", "delete_email", "delete_draft", "update_draft"], false, true, false, false],
        [["send_email", "send_draft"], false, true, true, false],
    ] as const) {
        for (const name of names) it(`classifies mail_${name}`, () => {
            const tool = applyPolicy(ALL_SERVICES.mail, {name: `mail_${name}`, inputSchema: {type: "object"}});
            assert.deepEqual(tool.annotations, {readOnlyHint, destructiveHint, openWorldHint, idempotentHint});
        });
    }
    it("does not promise safe retries for attachment creation or copying", () => {
        assert.equal(attachmentTool().annotations?.idempotentHint, false);
        assert.equal(saveAttachmentsTool().annotations?.idempotentHint, false);
    });
});

describe("calendar tool annotations", () => {
    for (const name of ["calendar_list_calendars", "calendar_list_events", "calendar_get_event"]) {
        it(`marks ${name} as a bounded read`, () => {
            const tool = applyPolicy(ALL_SERVICES.calendar, {name, inputSchema: {type: "object"}});
            assert.deepEqual(tool.annotations, {
                readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true,
            });
        });
    }
    for (const name of ["calendar_create_event", "calendar_update_event", "calendar_delete_event"]) {
        it(`accounts for outgoing notifications in ${name} without changing its arguments`, () => {
            const properties = name === "calendar_create_event" ? {attendees: {type: "string"}} : {notify_attendees: {type: "boolean"}};
            const tool = applyPolicy(ALL_SERVICES.calendar, {name, inputSchema: {type: "object", properties}});
            assert.deepEqual(tool.inputSchema.properties, properties);
            assert.deepEqual(tool.annotations, {
                readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false,
            });
        });
    }
    it("leaves unreviewed tools and explicit upstream annotations alone", () => {
        const inputSchema = {type: "object"} as const;
        assert.equal(applyPolicy(ALL_SERVICES.calendar, {name: "calendar_unknown", inputSchema}).annotations, undefined);
        assert.equal(applyPolicy(ALL_SERVICES.mail, {name: "calendar_create_event", inputSchema}).annotations, undefined);
        const tool = applyPolicy(ALL_SERVICES.calendar, {
            name: "calendar_get_event", inputSchema, annotations: {readOnlyHint: false, title: "Event"},
        });
        assert.equal(tool.annotations?.readOnlyHint, false);
        assert.equal(tool.annotations?.title, "Event");
    });
});

describe("mcpRouter", () => {
    let store: SqliteStore;
    let pool: ProcessPool;
    let server: import("node:http").Server;
    let baseUrl: string;
    let accessToken: string;
    let failListTools = false;
    let failCallTool = false;
    let spawnCount = 0;

    before(async () => {
        store = new SqliteStore(":memory:");
        const repo = new Repo(store);
        const oidc = new InfomaniakOidc("cid", "csecret", "http://localhost:3000/auth/infomaniak/callback");
        const provider = new BridgeAuthProvider(repo, oidc, cfg);
        const epoch = randomToken(16);
        await repo.putUser({id: "u1", apiTokenEnc: encrypt("tok", cfg.encryptionKey), enrolledAt: Date.now(), epoch});
        accessToken = randomToken(32);
        await repo.putToken(
            sha256(accessToken),
            {kind: "access", clientId: "c1", userId: "u1", userEpoch: epoch, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600},
            3600,
        );

        pool = new ProcessPool({
            idleTtlSec: 60,
            max: 5,
            version: "test",
            createClient: async () => {
                spawnCount++;
                return {
                    onclose: undefined,
                    onerror: undefined,
                    listTools: async () => {
                        if (failListTools) throw new Error("upstream down");
                        return {tools: [
                            {name: "mail_list", inputSchema: {type: "object", properties: {attachments: {type: "array"}}}},
                            {name: "mail_search_emails", inputSchema: {type: "object"}},
                        ]};
                    },
                    callTool: async () => {
                        if (failCallTool) throw new Error("timed out");
                        return {content: [{type: "text", text: "ok"}]};
                    },
                    close: async () => undefined,
                } as unknown as Client;
            },
        });

        const app = express();
        app.use(express.json());
        app.use(mcpRouter({cfg, repo, provider, services: [ALL_SERVICES.mail], pool, version: "test"}));
        server = app.listen(0);
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.closeAll();
        await store.close();
    });

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
        fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
        });

    it("advertises the attachment tool only to authenticated users and rejects raw paths", async () => {
        const unauthenticated = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: {"Content-Type": "application/json", Accept: "application/json, text/event-stream"},
            body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/list", params: {}}),
        });
        assert.equal(unauthenticated.status, 401);
        const listed = await rpc("tools/list");
        const list = await listed.json() as {result: {tools: Array<{name: string; _meta?: Record<string, unknown>; annotations?: {readOnlyHint?: boolean}}>}};
        assert.equal(list.result.tools.find((tool) => tool.name === "mail_search_emails")?.annotations?.readOnlyHint, true);
        const probe = list.result.tools.find((tool) => tool.name === "mail_probe_chatgpt_file");
        assert.equal(list.result.tools.some(t => t.name === "mail_save_attachments_to_kdrive"), false);
        assert.equal(probe, undefined);
        const draftTool = list.result.tools.find((tool) => tool.name === "mail_create_draft_with_attachments");
        assert.deepEqual(draftTool?._meta?.["openai/fileParams"], ["files"]);
        const invalid = await rpc("tools/call", {name: "mail_create_draft_with_attachments", arguments: {to: "a", subject: "s", body: "", attachments: ["/etc/passwd"]}});
        const rejected = await invalid.json() as {result: {isError?: boolean}};
        assert.equal(rejected.result.isError, true);
        await pool.evictUser("u1");
    });

    it("returns 405 with Allow: POST for GET and DELETE /mcp", async () => {
        for (const method of ["GET", "DELETE"]) {
            const res = await fetch(`${baseUrl}/mcp`, {method});
            assert.equal(res.status, 405);
            assert.equal(res.headers.get("allow"), "POST");
        }
    });

    it("returns a JSON-RPC error instead of an empty list when every upstream service fails", async () => {
        failListTools = true;
        const res = await rpc("tools/list");
        const body = (await res.json()) as {error?: {message?: string}};
        assert.ok(body.error, "Expected JSON-RPC error when all upstream services fail");
        failListTools = false;
    });

    it("evicts a wedged upstream process after a tool call error so the next call respawns cleanly", async () => {
        await pool.evictUser("u1");
        const beforeSpawns = spawnCount;

        failCallTool = true;
        const failedRes = await rpc("tools/call", {name: "mail_list", arguments: {}});
        const failedBody = (await failedRes.json()) as {error?: unknown};
        assert.ok(failedBody.error);
        assert.equal(spawnCount, beforeSpawns + 1);
        assert.equal(pool.size, 0);

        failCallTool = false;
        const okRes = await rpc("tools/call", {name: "mail_list", arguments: {}});
        const okBody = (await okRes.json()) as {result?: {content?: Array<{text?: string}>}};
        assert.equal(okBody.result?.content?.[0]?.text, "ok");
        assert.equal(spawnCount, beforeSpawns + 2);
    });
});
