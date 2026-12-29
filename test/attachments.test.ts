import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {readFile, access} from "node:fs/promises";
import {createDraftWithAttachments} from "../src/services/attachments.js";

describe("draft attachments", () => {
    it("creates a draft then attaches both sources using private temporary files and cleans up", async () => {
        const calls: string[] = [];
        let paths: string[] = [];
        const result = await createDraftWithAttachments({
            to: "a@example.com", subject: "Test", body: "Body", mailbox_uuid: "box",
            files: [{download_url: "https://files.oaiusercontent.com/f", file_id: "f", file_name: "report.pdf"}],
            kdrive_file_ids: [42],
        }, {
            chatFile: async () => Buffer.from("chat"),
            drive: async (name) => ({content: [{type: "text", text: name === "kdrive_info"
                ? JSON.stringify({data: {type: "file", name: "drive.txt", size: 5}})
                : Buffer.from("drive").toString("base64")}]}),
            mail: async (name, args) => {
                calls.push(name);
                if (name === "mail_create_draft") {
                    assert.equal(args.mailbox_uuid, "box");
                    return {content: [{type: "text", text: JSON.stringify({uuid: "draft-1", uid: "1"})}]};
                }
                assert.equal(args.mailbox_uuid, "box");
                paths = args.attachments as string[];
                assert.equal((await readFile(paths[0])).toString(), "chat");
                assert.equal((await readFile(paths[1])).toString(), "drive");
                return {content: [{type: "text", text: "{}"}]};
            },
        });
        assert.deepEqual(calls, ["mail_create_draft", "mail_update_draft"]);
        assert.equal(result.uuid, "draft-1");
        assert.equal(result.attachmentsAdded, 2);
        for (const path of paths) await assert.rejects(access(path));
    });

    it("passes body_format to the draft and rejects unknown formats", async () => {
        const formats: unknown[] = [];
        const deps = {
            chatFile: async () => Buffer.from("x"),
            drive: async () => { throw new Error("unexpected"); },
            mail: async (name: string, args: Record<string, unknown>) => {
                if (name === "mail_create_draft") formats.push(args.body_format);
                return {content: [{type: "text" as const, text: '{"uuid":"d"}'}]};
            },
        };
        const draft = {to: "a@example.com", subject: "T", body: "<b>x</b>", files: [{download_url: "https://files.oaiusercontent.com/f", file_id: "f"}]};
        await createDraftWithAttachments({...draft, body_format: "html"}, deps);
        await createDraftWithAttachments(draft, deps);
        await assert.rejects(createDraftWithAttachments({...draft, body_format: "markdown"}, deps));
        assert.deepEqual(formats, ["html", undefined]);
    });

    it("reports the existing draft UUID on update failure and cleans temporary files", async () => {
        let path = "";
        const result = await createDraftWithAttachments({
            to: "a@example.com", subject: "Test", body: "", files: [{download_url: "https://files.oaiusercontent.com/f", file_id: "f", file_name: "a.pdf"}],
        }, {
            chatFile: async () => Buffer.from("x"),
            drive: async () => { throw new Error("unexpected"); },
            mail: async (name, args) => {
                if (name === "mail_create_draft") return {content: [{type: "text", text: '{"uuid":"draft-2"}'}]};
                path = (args.attachments as string[])[0];
                return {isError: true, content: [{type: "text", text: "failed"}]};
            },
        });
        assert.equal(result.uuid, "draft-2");
        assert.equal(result.attachmentsAdded, null);
        assert.equal(result.partial, true);
        await assert.rejects(access(path));
    });

    it("rejects dangerous filenames and invalid IDs before making any mail call", async () => {
        let called = false;
        const deps = {
            chatFile: async () => Buffer.from("x"),
            drive: async () => { throw new Error("unexpected"); },
            mail: async () => { called = true; return {content: []}; },
        };
        await assert.rejects(createDraftWithAttachments({to: "a", subject: "s", body: "", files: [
            {download_url: "https://files.oaiusercontent.com/f", file_id: "f", file_name: "../secret"},
        ]}, deps));
        await assert.rejects(createDraftWithAttachments({to: "a", subject: "s", body: "", kdrive_file_ids: [-1]}, deps));
        assert.equal(called, false);
    });

    it("does not create a draft if kDrive access is denied or the content size differs", async () => {
        let called = false;
        for (const info of [
            {isError: true, content: [{type: "text" as const, text: "denied"}]},
            {content: [{type: "text" as const, text: JSON.stringify({data: {type: "file", name: "a.pdf", size: 4}})}]},
        ]) {
            await assert.rejects(createDraftWithAttachments({to: "a", subject: "s", body: "", kdrive_file_ids: [1]}, {
                chatFile: async () => Buffer.from(""),
                drive: async (name) => name === "kdrive_info" ? info : {content: [{type: "text", text: "YWJj"}]},
                mail: async () => { called = true; return {content: []}; },
            }));
        }
        assert.equal(called, false);
    });
});
