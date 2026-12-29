import assert from "node:assert/strict";
import {it} from "node:test";
import {nativeFile} from "../src/services/native-file.js";
import type {CallToolResult} from "@modelcontextprotocol/sdk/types.js";

const text = (value: string): CallToolResult => ({content: [{type: "text", text: value}]});

it("rejects oversized metadata before downloading", async () => {
    const calls: string[] = [];
    await assert.rejects(nativeFile(1, async (name) => {
        calls.push(name);
        return text(JSON.stringify({data: {type: "file", name: "large.bin", size: 5_000_001}}));
    }), /too large/i);
    assert.deepEqual(calls, ["kdrive_info"]);
});

it("rejects corrupted base64 and mismatched file sizes", async () => {
    for (const data of ["!!!!", Buffer.from("wrong").toString("base64")]) {
        await assert.rejects(nativeFile(1, async (name) => text(name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "file.bin", size: 3}}) : data)));
    }
});

it("rejects unsuccessful kDrive responses", async () => {
    await assert.rejects(nativeFile(1, async () => ({isError: true, content: [{type: "text", text: "denied"}]})), /failed/);
});
