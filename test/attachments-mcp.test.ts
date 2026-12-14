import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {readFile} from "node:fs/promises";
import type {AddressInfo} from "node:net";
import {it} from "node:test";
import express from "express";
import type {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {BridgeAuthProvider} from "../src/auth/provider.js";
import {loadConfig} from "../src/config.js";
import {encrypt, randomToken, sha256} from "../src/crypto.js";
import {InfomaniakOidc} from "../src/infomaniak/oidc.js";
import {mcpRouter} from "../src/mcp.js";
import {ProcessPool} from "../src/services/pool.js";
import {ALL_SERVICES} from "../src/services/registry.js";
import {Repo} from "../src/store/repo.js";
import {SqliteStore} from "../src/store/sqlite.js";

it("creates a kDrive attachment draft using only the calling user's token", async () => {
    const cfg = loadConfig({PUBLIC_URL: "http://localhost:3000", INFOMANIAK_CLIENT_ID: "cid",
        INFOMANIAK_CLIENT_SECRET: "secret", BRIDGE_ENCRYPTION_KEY: randomBytes(32).toString("base64")});
    const store = new SqliteStore(":memory:");
    const repo = new Repo(store);
    const epoch = randomToken(16);
    await repo.putUser({id: "draft-user", apiTokenEnc: encrypt("draft-token", cfg.encryptionKey), epoch});
    const token = randomToken(32);
    await repo.putToken(sha256(token), {kind: "access", clientId: "client", userId: "draft-user",
        userEpoch: epoch, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600}, 3600);
    const provider = new BridgeAuthProvider(repo, new InfomaniakOidc("cid", "secret", "http://localhost:3000/auth/infomaniak/callback"), cfg);
    const seen: string[] = [];
    const pool = new ProcessPool({idleTtlSec: 60, max: 5, version: "test", createClient: async (service, user, apiToken) => {
        assert.equal(user, "draft-user");
        assert.equal(apiToken, "draft-token");
        return {
            listTools: async () => ({tools: []}),
            callTool: async ({name, arguments: args}: {name: string; arguments: Record<string, unknown>}) => {
                seen.push(`${service.name}:${name}`);
                if (name === "kdrive_info") return {content: [{type: "text", text: JSON.stringify({data: {type: "file", name: "test.txt", size: 3}})}]};
                if (name === "kdrive_download_file") return {content: [{type: "text", text: "YWJj"}]};
                if (name === "mail_create_draft") return {content: [{type: "text", text: '{"uuid":"draft123"}'}]};
                if (name === "mail_update_draft") {
                    assert.equal(args.mailbox_uuid, "chosen-mailbox");
                    assert.equal((await readFile((args.attachments as string[])[0])).toString(), "abc");
                    return {content: [{type: "text", text: "{}"}]};
                }
                throw new Error("unexpected tool");
            },
            close: async () => undefined,
        } as unknown as Client;
    }});
    const app = express();
    app.use(express.json());
    app.use(mcpRouter({cfg, repo, provider, services: [ALL_SERVICES.mail, ALL_SERVICES.kdrive], pool, version: "test"}));
    const server = app.listen(0);
    try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
        const list = await fetch(url, {method: "POST", headers: {
            Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        }, body: JSON.stringify({jsonrpc: "2.0", id: 2, method: "tools/list"})});
        const tools = (await list.json() as {result: {tools: import("@modelcontextprotocol/sdk/types.js").Tool[]}}).result.tools;
        assert.equal(tools.find(t => t.name === "mail_save_attachments_to_kdrive")?.annotations?.readOnlyHint, false);
        const response = await fetch(url, {method: "POST", headers: {
            Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        }, body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "mail_create_draft_with_attachments",
            arguments: {to: "a@example.com", subject: "Test", body: "", mailbox_uuid: "chosen-mailbox", kdrive_file_ids: [42]},
        }})});
        const json = await response.json() as {result: {isError?: boolean; content: Array<{text: string}>}};
        assert.equal(json.result.isError, undefined);
        assert.equal(JSON.parse(json.result.content[0].text).uuid, "draft123");
        assert.deepEqual(seen, ["kdrive:kdrive_info", "kdrive:kdrive_download_file", "mail:mail_create_draft", "mail:mail_update_draft"]);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.closeAll();
        await store.close();
    }
});
