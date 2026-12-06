import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {readDocument} from "../src/services/document-reader.js";
import {documentReaderTool} from "../src/mcp.js";
import JSZip from "jszip";

describe("readDocument", () => {
    it("exposes a read-only tool when kDrive is enabled", () => {
        const tool = documentReaderTool(true);
        assert.equal(tool?.name, "kdrive_read_document");
        assert.equal(tool?.annotations?.readOnlyHint, true);
        assert.equal(documentReaderTool(false), undefined);
    });
    it("rejects files larger than the limit before downloading", async () => {
        let downloaded = false;
        const call = async (name: string) => {
            if (name === "kdrive_info") return {content: [{type: "text", text: JSON.stringify({data: {type: "file", name: "test.docx", size: 6_000_000}})}]};
            downloaded = true;
            return {content: []};
        };
        await assert.rejects(readDocument(55, call), /too large/i);
        assert.equal(downloaded, false);
    });

    it("reads a DOCX document and warns about headers and footers", async () => {
        const zip = new JSZip();
        zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
        zip.file("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
        zip.file("word/document.xml", '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Testinhalt</w:t></w:r></w:p></w:body></w:document>');
        zip.file("word/header1.xml", '<?xml version="1.0"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Testkopf</w:t></w:r></w:p></w:hdr>');
        zip.file("word/footer1.xml", '<?xml version="1.0"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Testfuss</w:t></w:r></w:p></w:ftr>');
        const bytes = await zip.generateAsync({type: "nodebuffer"});
        const call = async (name: string) => ({
            content: [{type: "text", text: name === "kdrive_info"
                ? JSON.stringify({data: {type: "file", name: "test.docx", size: bytes.length}})
                : bytes.toString("base64")}],
        });
        const result = await readDocument(55, call);
        assert.match(result.html, /Testinhalt/);
        assert.equal(result.headers[0].text, "Testkopf");
        assert.equal(result.footers[0].text, "Testfuss");
    });
});
