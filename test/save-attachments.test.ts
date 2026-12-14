import assert from "node:assert/strict";
import {it} from "node:test";
import {saveAttachments} from "../src/services/save-attachments.js";

const args = {folder_id: "INBOX", message_id: "31@INBOX", directory_id: 7};
function fixture(conflict = false) {
    const uploads: URL[] = [];
    const bodies: number[][] = [];
    const request: typeof fetch = async (url, init) => {
        const u = new URL(String(url));
        const ok = (data: unknown) => Response.json({result: "success", data});
        if (u.pathname === "/api/mailbox") return ok([{uuid: "mb"}]);
        if (decodeURIComponent(u.pathname) === "/api/mail/mb/folder/INBOX/message/31@INBOX") return ok({attachments: [
            {resource: "/attachment/1.2", name: "bill.pdf", size: 2},
            {part_id: 3, name: "logo.png", disposition: "INLINE", size: 2},
        ]});
        if (u.pathname.includes("/attachment/")) return new Response(new Uint8Array([0,255]));
        if (u.pathname === "/3/drive/9/upload") {
            uploads.push(u);
            bodies.push(Array.from(init?.body as Uint8Array));
            if (conflict) return Response.json({result:"error",error:{code:"file_already_exists_error"}}, {status:409});
            return ok({id: uploads.length});
        }
        if (u.pathname.endsWith("/files/1")) return ok({id:1, parent_id:7, name:"bill (1).pdf", size:2, type:"file"});
        throw new Error("unexpected request");
    };
    return {deps:{request,token:"test",driveId:"9"},uploads,bodies};
}

it("copies exact bytes, excludes inline images and reports the verified renamed file", async () => {
    const f = fixture();
    const result = await saveAttachments(args, f.deps);
    assert.deepEqual(f.bodies, [[0,255]]);
    assert.equal(f.uploads[0].searchParams.get("conflict"), "rename");
    assert.deepEqual(result, [{attachment_id:"1.2",status:"saved",file_id:1,name:"bill (1).pdf",size:2}]);
});
it("validates all selections and filenames before writing", async () => {
    const f = fixture();
    for (const extra of [{attachment_ids:["1.2","missing"]},{filenames:{"1.2":"../bad"}},{attachment_ids:[]}])
        await assert.rejects(saveAttachments({...args,...extra}, f.deps));
    await assert.rejects(saveAttachments({...args,attachment_ids:["1.2","3"],filenames:{"3":"bill.pdf"},conflict_policy:"overwrite"}, f.deps));
    assert.equal(f.uploads.length,0);
});
it("allows explicit inline selections and reports unverified writes separately", async () => {
    const f = fixture();
    const result = await saveAttachments({...args,attachment_ids:["1.2","3"],filenames:{"3":"stamp.png"},conflict_policy:"overwrite"}, f.deps);
    assert.deepEqual(result.map(r => r.status), ["saved","unverified"]);
    assert.equal(f.uploads[1].searchParams.get("file_name"), "stamp.png");
    assert.equal(f.uploads[1].searchParams.get("conflict"), "version");
});
it("skips only confirmed conflicts", async () => {
    const f = fixture(true);
    const result = await saveAttachments({...args,conflict_policy:"skip"}, f.deps);
    assert.equal(f.uploads[0].searchParams.get("conflict"), "error");
    assert.equal(result[0].status,"skipped");
    assert.equal(result[0].size,2);
});
it("rejects direction controls that disguise file extensions", async () => {
    await assert.rejects(saveAttachments({...args,filenames:{"1.2":"invoice\u202Efdp.exe"}},fixture().deps));
});
it("reports a rejected upload as failed with its known size", async () => {
    const f = fixture(true);
    const result = await saveAttachments(args,f.deps);
    assert.equal(result[0].status,"failed");
    assert.equal(result[0].size,2);
});
