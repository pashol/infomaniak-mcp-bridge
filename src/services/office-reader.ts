import type JSZip from "jszip";
import {DOMParser} from "@xmldom/xmldom";
import path from "node:path";
import {FileError} from "./file-error.js";
import {openOfficeZip} from "./office-zip.js";

const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

type XmlDocument = ReturnType<DOMParser["parseFromString"]>;
type XmlElement = NonNullable<ReturnType<ReturnType<XmlDocument["getElementsByTagNameNS"]>["item"]>>;

function nodes(parent: XmlDocument | XmlElement, namespace: string, name: string): XmlElement[] {
    const list = parent.getElementsByTagNameNS(namespace, name);
    return Array.from({length: list.length}, (_, i) => list.item(i)!);
}

async function xml(zip: JSZip, name: string): Promise<XmlDocument> {
    const file = zip.file(name);
    if (!file) throw new FileError("Missing Office document part");
    const source = await file.async("string");
    if (/<!DOCTYPE/i.test(source)) throw new FileError("Unsupported XML document type");
    return new DOMParser({onError: (level) => { if (level !== "warning") throw new FileError("Invalid Office XML"); }}).parseFromString(source, "application/xml");
}

async function targets(zip: JSZip, part: string): Promise<Map<string, string>> {
    const dir = path.posix.dirname(part);
    const rels = await xml(zip, `${dir}/_rels/${path.posix.basename(part)}.rels`);
    const result = new Map<string, string>();
    for (const rel of nodes(rels, PACKAGE_REL, "Relationship")) {
        if (rel.getAttribute("TargetMode") === "External") continue;
        const target = rel.getAttribute("Target") ?? "";
        const resolved = target.startsWith("/") ? target.slice(1) : path.posix.normalize(path.posix.join(dir, target));
        if (resolved.startsWith("../")) throw new FileError("Invalid Office document relationship");
        result.set(rel.getAttribute("Id") ?? "", resolved);
    }
    return result;
}

export async function readSpreadsheet(buffer: Buffer): Promise<{format: "xlsx"; sheets: Array<{name: string; cells: Array<{address: string; value: string}>}>; warnings: string[]}> {
    const zip = await openOfficeZip(buffer);
    const workbook = await xml(zip, "xl/workbook.xml");
    const rels = await targets(zip, "xl/workbook.xml");
    const strings = zip.file("xl/sharedStrings.xml")
        ? nodes(await xml(zip, "xl/sharedStrings.xml"), SHEET, "si").map((si) => nodes(si, SHEET, "t").map((n) => n.textContent ?? "").join(""))
        : [];
    let size = 0;
    const sheets: Array<{name: string; cells: Array<{address: string; value: string}>}> = [];
    for (const sheet of nodes(workbook, SHEET, "sheet")) {
        const target = rels.get(sheet.getAttributeNS(REL, "id") ?? "");
        if (!target) throw new FileError("Missing worksheet relationship");
        const doc = await xml(zip, target);
        const cells: Array<{address: string; value: string}> = [];
        for (const cell of nodes(doc, SHEET, "c")) {
            const address = cell.getAttribute("r");
            const type = cell.getAttribute("t");
            const raw = nodes(cell, SHEET, "v")[0]?.textContent ?? "";
            const value = type === "s" ? strings[Number(raw)] : type === "inlineStr"
                ? nodes(cell, SHEET, "t").map((n) => n.textContent ?? "").join("") : raw;
            if (value === undefined) throw new FileError("Invalid shared string index");
            if (!address) throw new FileError("Missing cell address");
            size += address.length + value.length;
            if (size > 200_000) throw new FileError("Document output is too large");
            cells.push({address, value});
        }
        const name = sheet.getAttribute("name") ?? "";
        size += name.length;
        if (size > 200_000) throw new FileError("Document output is too large");
        sheets.push({name, cells});
    }
    return {format: "xlsx", sheets, warnings: ["Cell values are unformatted; formulas are not calculated."]};
}

export async function readPresentation(buffer: Buffer): Promise<{format: "pptx"; slides: string[]; warnings: string[]}> {
    const zip = await openOfficeZip(buffer);
    const presentation = await xml(zip, "ppt/presentation.xml");
    const rels = await targets(zip, "ppt/presentation.xml");
    const slides: string[] = [];
    let size = 0;
    for (const slide of nodes(presentation, "http://schemas.openxmlformats.org/presentationml/2006/main", "sldId")) {
        const target = rels.get(slide.getAttributeNS(REL, "id") ?? "");
        if (!target) throw new FileError("Missing slide relationship");
        const doc = await xml(zip, target);
        const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
        const value = nodes(doc, drawing, "p").map((p) => nodes(p, drawing, "t").map((t) => t.textContent ?? "").join("")).join("\n");
        size += value.length;
        if (size > 200_000) throw new FileError("Document output is too large");
        slides.push(value);
    }
    return {format: "pptx", slides, warnings: ["Images, layout and speaker notes are not included."]};
}
