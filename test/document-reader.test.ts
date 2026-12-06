import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {readDocument} from "../src/services/document-reader.js";
import {documentReaderTool} from "../src/mcp.js";
import JSZip from "jszip";

function makePdf(content: string): Buffer {
    const stream = `BT /F1 12 Tf 72 720 Td (${content}) Tj ET`;
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    for (const [index, object] of objects.entries()) {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    }
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf, "ascii");
}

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

    for (const extension of ["tex", "sty", "cls", "svg", "txt", "md", "csv", "json",
        "xml", "html", "htm", "yaml", "yml", "tsv", "log", "js", "ts", "py", "css", "sh", "sql"]) {
        it(`reads UTF-8 .${extension} files without changing their content`, async () => {
            const content = "Grüezi\n\\test{Ä} & <svg>\n";
            const bytes = Buffer.from(content, "utf8");
            const call = async (name: string) => ({
                content: [{type: "text", text: name === "kdrive_info"
                    ? JSON.stringify({data: {type: "file", name: `example.${extension.toUpperCase()}`, size: bytes.length}})
                    : bytes.toString("base64")}],
            });
            const result = await readDocument(55, call);
            assert.ok("text" in result);
            assert.equal(result.text, content);
        });
    }

    it("rejects text files that are not UTF-8", async () => {
        const call = async (name: string) => ({content: [{type: "text", text: name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "bad.tex", size: 1}})
            : Buffer.from([0xff]).toString("base64")}]});
        await assert.rejects(readDocument(55, call), /utf-8/i);
    });

    it("reads an empty text file", async () => {
        const call = async (name: string) => ({content: [{type: "text", text: name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "empty.txt", size: 0}}) : ""}]});
        const result = await readDocument(55, call);
        assert.ok("text" in result);
        assert.equal(result.text, "");
    });

    it("extracts embedded PDF text and preserves page boundaries", async () => {
        const bytes = makePdf("PDF Beispieltext");
        const call = async (name: string) => ({content: [{type: "text", text: name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "test.pdf", size: bytes.length}})
            : bytes.toString("base64")}]});
        const result = await readDocument(55, call);
        assert.ok("pages" in result);
        assert.equal(result.pages.length, 1);
        assert.match(result.pages[0], /PDF Beispieltext/);
    });

    it("warns when a PDF has no extractable text", async () => {
        const bytes = makePdf("");
        const call = async (name: string) => ({content: [{type: "text", text: name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "blank.pdf", size: bytes.length}})
            : bytes.toString("base64")}]});
        const result = await readDocument(55, call);
        assert.ok("pages" in result);
        assert.match(result.warnings.join(" "), /OCR/i);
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
        assert.ok("html" in result);
        assert.match(result.html, /Testinhalt/);
        assert.equal(result.headers[0].text, "Testkopf");
        assert.equal(result.footers[0].text, "Testfuss");
    });
});
