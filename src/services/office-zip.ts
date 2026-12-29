import JSZip from "jszip";
import {FileError} from "./file-error.js";

export const MAX_EXPANDED_BYTES = 25_000_000;
const MAX_ENTRIES = 5_000;

/**
 * Opens an Office archive after measuring its real expanded size as a stream. The sizes declared
 * in the archive are attacker-controlled, so they are not trusted.
 */
export async function openOfficeZip(buffer: Buffer): Promise<JSZip> {
    let zip: JSZip;
    try {
        zip = await JSZip.loadAsync(buffer);
    } catch {
        throw new FileError("File is not a valid Office document");
    }
    const files = Object.values(zip.files).filter((file) => !file.dir);
    if (files.length > MAX_ENTRIES) throw new FileError("Document contains too many parts");
    let total = 0;
    for (const file of files) {
        total = await expandedSize(file, total);
    }
    return zip;
}

/** Adds the entry's real size to `total`, pausing decompression as soon as the limit is passed. */
function expandedSize(file: JSZip.JSZipObject, total: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const stream = file.nodeStream("nodebuffer");
        stream.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_EXPANDED_BYTES) {
                stream.pause();
                reject(new FileError("Document is too large when decompressed"));
            }
        });
        stream.on("error", () => reject(new FileError("File is not a valid Office document")));
        stream.on("end", () => resolve(total));
    });
}
