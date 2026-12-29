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
    it("reads PPTX slides in presentation order and preserves paragraphs", async () => {
        const zip = new JSZip();
        zip.file("ppt/presentation.xml", `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="r2"/><p:sldId id="257" r:id="r1"/></p:sldIdLst></p:presentation>`);
        zip.file("ppt/_rels/presentation.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Target="slides/slide1.xml"/><Relationship Id="r2" Target="slides/slide2.xml"/></Relationships>`);
        zip.file("ppt/slides/slide1.xml", `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Erste Folie</a:t></a:r></a:p><a:p><a:r><a:t>Mehr</a:t></a:r></a:p></p:sld>`);
        zip.file("ppt/slides/slide2.xml", `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>`);
        const bytes = await zip.generateAsync({type: "nodebuffer"});
        const call = async (name: string) => ({content: [{type: "text", text: name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "test.pptx", size: bytes.length}}) : bytes.toString("base64")}]});
        const result = await readDocument(55, call);
        assert.deepEqual(result, {format: "pptx", slides: ["", "Erste Folie\nMehr"], warnings: ["Images, layout and speaker notes are not included."]});
    });
    it("reads XLSX sheets in workbook order with shared, inline and cached values", async () => {
        const zip = new JSZip();
        zip.file("xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Zweite" sheetId="2" r:id="r2"/><sheet name="Erste" sheetId="1" r:id="r1"/></sheets></workbook>`);
        zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/><Relationship Id="r2" Target="worksheets/sheet2.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>`);
        zip.file("xl/sharedStrings.xml", `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Grüezi</t></si></sst>`);
        zip.file("xl/worksheets/sheet1.xml", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C4" t="inlineStr"><is><t>Hallo</t></is></c><c r="D4"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>`);
        zip.file("xl/worksheets/sheet2.xml", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`);
        const bytes = await zip.generateAsync({type: "nodebuffer"});
        const call = async (name: string) => ({content: [{type: "text", text: name === "kdrive_info"
            ? JSON.stringify({data: {type: "file", name: "test.xlsx", size: bytes.length}}) : bytes.toString("base64")}]});
        const result = await readDocument(55, call);
        assert.deepEqual(result, {format: "xlsx", sheets: [
            {name: "Zweite", cells: []},
            {name: "Erste", cells: [{address: "A1", value: "Grüezi"}, {address: "C4", value: "Hallo"}, {address: "D4", value: "2"}]},
        ], warnings: ["Cell values are unformatted; formulas are not calculated."]});
    });
    const serve = (name: string, bytes: Buffer) => async (tool: string) => ({content: [{type: "text", text: tool === "kdrive_info"
        ? JSON.stringify({data: {type: "file", name, size: bytes.length}}) : bytes.toString("base64")}]});
    for (const extension of ["docx", "xlsx", "pptx"]) {
        it(`rejects a .${extension} archive that expands beyond the limit`, async () => {
            const zip = new JSZip();
            zip.file("bomb.xml", Buffer.alloc(30_000_000, 97));
            const bytes = await zip.generateAsync({type: "nodebuffer", compression: "DEFLATE"});
            assert.ok(bytes.length < 100_000);
            await assert.rejects(readDocument(55, serve(`bomb.${extension}`, bytes)), /too large when decompressed/);
        });
        it(`rejects a malformed .${extension} file`, async () => {
            await assert.rejects(readDocument(55, serve(`bad.${extension}`, Buffer.from("not a zip"))), /not a valid Office document/);
        });
    }
    it("rejects XML document types in Office files", async () => {
        const zip = new JSZip();
        zip.file("xl/workbook.xml", '<!DOCTYPE x [<!ENTITY a "b">]><x/>');
        await assert.rejects(readDocument(55, serve("a.xlsx", await zip.generateAsync({type: "nodebuffer"}))), /document type/);
    });
    it("queues parallel reads, one at a time, and continues after a failure", async () => {
        let active = 0;
        let peak = 0;
        const call = (name: string) => async (tool: string) => {
            peak = Math.max(peak, ++active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active--;
            return serve(name, Buffer.from(name))(tool);
        };
        const results = await Promise.allSettled(["a.txt", "b.exe", "c.txt"].map((name) => readDocument(55, call(name))));
        assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
        assert.equal(peak, 1);
    });
    it("limits how many reads may wait", async () => {
        const results = await Promise.allSettled(Array.from({length: 15}, () => readDocument(55, serve("a.txt", Buffer.from("a")))));
        const rejected = results.filter((r) => r.status === "rejected");
        assert.equal(rejected.length, 5);
        assert.match(String(rejected[0].reason), /busy/);
        await readDocument(55, serve("a.txt", Buffer.from("a")));
    });
    it("describes the supported Office formats", () => {
        assert.match(documentReaderTool(true)!.description!, /DOCX.*PPTX.*XLSX/);
    });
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
