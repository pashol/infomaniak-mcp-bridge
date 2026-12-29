import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import type {AddressInfo} from "node:net";
import {it} from "node:test";
import express from "express";
import JSZip from "jszip";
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

it("reads a DOCX through MCP using the authenticated user's kDrive process", async () => {
    const zip = new JSZip();
    zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Reader integration test</w:t></w:r></w:p></w:body></w:document>');
    const bytes = await zip.generateAsync({type: "nodebuffer"});
    const cfg = loadConfig({PUBLIC_URL: "http://localhost:3000", INFOMANIAK_CLIENT_ID: "cid",
        INFOMANIAK_CLIENT_SECRET: "secret", BRIDGE_ENCRYPTION_KEY: randomBytes(32).toString("base64")});
    const store = new SqliteStore(":memory:");
    const repo = new Repo(store);
    const epoch = randomToken(16);
    await repo.putUser({id: "reader-user", apiTokenEnc: encrypt("reader-token", cfg.encryptionKey), epoch});
    const accessToken = randomToken(32);
    await repo.putToken(sha256(accessToken), {kind: "access", clientId: "client", userId: "reader-user",
        userEpoch: epoch, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600}, 3600);
    const provider = new BridgeAuthProvider(repo, new InfomaniakOidc("cid", "secret", "http://localhost:3000/auth/infomaniak/callback"), cfg);
    let actualToken = "";
    let closes = 0;
    const pool = new ProcessPool({idleTtlSec: 60, max: 5, version: "test", createClient: async (_service, _userId, token) => {
        actualToken = token;
        return {
            listTools: async () => ({tools: []}),
            callTool: async ({name, arguments: args}: {name: string; arguments: {file_id: number}}) => ({content: [{type: "text", text: name === "kdrive_info"
                ? JSON.stringify({data: {type: "file", name: args.file_id === 66 ? "tool.exe" : "sample.docx", size: bytes.length}})
                : bytes.toString("base64")}]}),
            close: async () => { closes++; },
        } as unknown as Client;
    }});
    const app = express();
    app.use(express.json());
    app.use(mcpRouter({cfg, repo, provider, services: [ALL_SERVICES.kdrive], pool, version: "test"}));
    const server = app.listen(0);
    try {
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
        const rpc = (method: string, params: object = {}) => fetch(baseUrl, {method: "POST",
            headers: {Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream"},
            body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params})});
        const listing = await (await rpc("tools/list")).json() as {result: {tools: Array<{name: string}>}};
        assert.ok(listing.result.tools.some((tool) => tool.name === "kdrive_read_document"));
        assert.ok(listing.result.tools.some((tool) => tool.name === "kdrive_update_file"));
        const response = await (await rpc("tools/call", {name: "kdrive_read_document", arguments: {file_id: 55}})).json() as {
            result: {isError?: boolean; content: Array<{text: string}>};
        };
        assert.equal(response.result.isError, undefined);
        assert.match(JSON.parse(response.result.content[0].text).html, /Reader integration test/);
        const parallel = await Promise.all([55, 66, 55].map(async (file_id) =>
            await (await rpc("tools/call", {name: "kdrive_read_document", arguments: {file_id}})).json() as typeof response));
        assert.deepEqual(parallel.map((r) => r.result.isError), [undefined, true, undefined]);
        assert.match(parallel[1].result.content[0].text, /Unsupported file format/);
        assert.equal(closes, 0, "a rejected file must not close the shared kDrive process");
        assert.ok(listing.result.tools.some((tool) => tool.name === "kdrive_download_native_file"));
        const native = await (await rpc("tools/call", {name: "kdrive_download_native_file", arguments: {file_id: 55}})).json() as {
            result: {isError?: boolean; content: Array<{type: string; resource?: {blob: string; mimeType: string}}>};
        };
        assert.equal(native.result.isError, undefined);
        const resource = native.result.content.find((item) => item.type === "resource")?.resource;
        assert.equal(resource?.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        assert.deepEqual(Buffer.from(resource!.blob, "base64"), bytes);
        assert.equal(actualToken, "reader-token");
        const originalFetch = globalThis.fetch;
        const previousDrive = process.env.KDRIVE_ID;
        let updateCalls = 0;
        process.env.KDRIVE_ID = "123";
        globalThis.fetch = async (url, init) => {
            if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, init);
            updateCalls++;
            assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer reader-token");
            const data = updateCalls === 1 ? {result: true, token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", upload_url: "https://api.kdrive.infomaniak.com"} : updateCalls === 2 ? {} : {result: true, file: {id: 55}};
            return new Response(JSON.stringify({result: "success", data}));
        };
        try {
            const updated = await (await rpc("tools/call", {name: "kdrive_update_file", arguments: {file_id: 55, base64_content: "YQ=="}})).json() as {result: {isError?: boolean; content: Array<{text: string}>}};
            assert.equal(updated.result.isError, undefined);
            assert.equal(JSON.parse(updated.result.content[0].text).file_id, 55);
            assert.equal(updateCalls, 3);
        } finally {
            globalThis.fetch = originalFetch;
            if (previousDrive === undefined) delete process.env.KDRIVE_ID;
            else process.env.KDRIVE_ID = previousDrive;
        }
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.closeAll();
        await store.close();
    }
});
