import assert from "node:assert/strict";
import {it} from "node:test";
import {uploadNativeFile, nativeUploadTool} from "../src/services/kdrive-upload-native.js";

it("uploads the exact ChatGPT file bytes into the requested directory", async () => {
    const bytes = Buffer.from([0, 1, 2, 255]);
    let actual: Record<string, unknown> | undefined;
    const result = await uploadNativeFile({
        file: {file_id: "f", download_url: "https://example.invalid/file", file_name: "test.xlsx"},
        directory_id: 42,
    }, {
        download: async () => bytes,
        upload: async (args) => { actual = args; return {content: [{type: "text", text: '{"data":{"id":123}}'}]}; },
    });
    assert.deepEqual(actual, {file_name: "test.xlsx", directory_id: 42, base64_content: bytes.toString("base64")});
    assert.equal(result.isError, undefined);
    assert.deepEqual(nativeUploadTool()._meta?.["openai/fileParams"], ["file"]);
});

it("rejects invalid filenames and directories before downloading", async () => {
    let called = false;
    await assert.rejects(uploadNativeFile({
        file: {file_id: "f", download_url: "https://example.invalid/file", file_name: "../bad"},
        directory_id: 0,
    }, {download: async () => { called = true; return Buffer.alloc(0); }, upload: async () => ({content: []})}));
    assert.equal(called, false);
});
