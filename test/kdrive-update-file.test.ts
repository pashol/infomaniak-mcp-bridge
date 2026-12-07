import {test} from "node:test";
import assert from "node:assert/strict";
import {updateFileTool, updateFile} from "../src/services/kdrive-update-file.js";

test("advertises destructive update", () => {
    assert.equal(updateFileTool().annotations?.destructiveHint, true);
});

test("updates by ID using the caller token and confirms returned ID", async () => {
    const calls: Array<{url: string; init: RequestInit}> = [];
    const request: typeof fetch = async (input, init) => {
        calls.push({url: String(input), init: init!});
        const data = calls.length === 1
            ? {result: true, token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", upload_url: "https://api.kdrive.infomaniak.com"}
            : calls.length === 2 ? {} : {result: true, file: {id: 42}};
        return new Response(JSON.stringify({result: "success", data}), {status: 200});
    };
    assert.equal(await updateFile({file_id: 42, base64_content: "aGVsbG8=", if_match: "abcdef0123456789"}, {token: "caller", driveId: "123", download: async () => Buffer.alloc(0), request}), 42);
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {file_id: 42, total_chunks: 1, total_size: 5});
    assert.equal((calls[0].init.headers as Record<string, string>)["If-Match"], "abcdef0123456789");
    assert.equal((calls[1].init.headers as Record<string, string>).Authorization, "Bearer caller");
    assert.match(calls[1].url, /chunk\?chunk_number=1&chunk_size=5$/);
    assert.equal(calls[2].init.redirect, "error");
});

test("rejects invalid inputs before networking", async () => {
    for (const input of [{file_id: 0, base64_content: "YQ=="}, {file_id: 2, base64_content: ""}, {file_id: 2, base64_content: "!!!"}, {file_id: 2, base64_content: "YQ==", file: {}}, {file_id: 2, base64_content: "YQ==", if_match: "bad"}]) {
        await assert.rejects(updateFile(input, {token: "x", driveId: "123", download: async () => Buffer.alloc(0), request: async () => { throw Error("network called"); }}));
    }
});

test("rejects unsafe upload URLs and mismatched confirmation", async () => {
    for (const host of ["https://evil.example", "https://api.infomaniak.com.evil.example", "http://api.infomaniak.com"]) {
        let count = 0;
        await assert.rejects(updateFile({file_id: 42, base64_content: "YQ=="}, {token: "x", driveId: "123", download: async () => Buffer.alloc(0), request: async () => {
            count++;
            return new Response(JSON.stringify({result: "success", data: {result: true, token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", upload_url: host}}));
        }}));
        assert.equal(count, 1);
    }
    let count = 0;
    await assert.rejects(updateFile({file_id: 42, base64_content: "YQ=="}, {token: "x", driveId: "123", download: async () => Buffer.alloc(0), request: async () => {
        count++;
        return new Response(JSON.stringify({result: "success", data: count === 1 ? {result: true, token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", upload_url: "https://api.kdrive.infomaniak.com"} : count === 2 ? {} : {result: true, file: {id: 43}}}));
    }}));
});

test("fails safely for session, chunk and finish errors", async () => {
    for (const failure of [1, 2, 3]) {
        let count = 0;
        await assert.rejects(updateFile({file_id: 42, base64_content: "YQ=="}, {token: "x", driveId: "123", download: async () => Buffer.alloc(0), request: async (_url, init) => {
            count++;
            assert.equal(init?.redirect, "error");
            if (count === failure) return new Response("failure", {status: 500});
            return new Response(JSON.stringify({result: "success", data: count === 1 ? {result: true, token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", upload_url: "https://api.kdrive.infomaniak.com"} : {}}));
        }}));
        assert.equal(count, failure);
    }
});

test("uses native bytes and refuses oversize or empty payloads", async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(5_000_001)]) {
        await assert.rejects(updateFile({file_id: 42, file: {}}, {token: "x", driveId: "123", download: async () => bytes, request: async () => {throw Error("network called");}}));
    }
});
