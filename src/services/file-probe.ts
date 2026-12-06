import {isIP} from "node:net";
import type {Readable} from "node:stream";
import {lookup} from "node:dns/promises";
import https from "node:https";

export type DownloadDeps = {
    resolve: (host: string) => Promise<string[]>;
    request: (url: URL, address: string, signal: AbortSignal) => Promise<{status: number; length?: string; body: Readable}>;
};

const defaultDeps: DownloadDeps = {
    resolve: async (host) => (await lookup(host, {all: true, family: 4})).map((item) => item.address),
    request: (url, address, signal) => new Promise((resolve, reject) => {
        const req = https.get(url, {
            signal,
            family: 4,
            lookup: (_hostname, _options, callback) => callback(null, address, 4),
        }, (response) => resolve({
            status: response.statusCode ?? 0,
            length: response.headers["content-length"],
            body: response,
        }));
        req.on("error", reject);
    }),
};

async function consumeDownload<T>(input: unknown, consume: (body: Readable) => Promise<T>, deps: DownloadDeps): Promise<T> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid file");
    const file = input as Record<string, unknown>;
    if (Object.keys(file).some((key) => !["download_url", "file_id", "mime_type", "file_name"].includes(key)) ||
        typeof file.download_url !== "string" || typeof file.file_id !== "string" || !file.file_id ||
        (file.mime_type !== undefined && typeof file.mime_type !== "string") ||
        (file.file_name !== undefined && typeof file.file_name !== "string")) throw new Error("Invalid file");
    const url = validateFileUrl(file.download_url);
    const signal = AbortSignal.timeout(15_000);
    const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Download timed out")), {once: true}));
    const addresses = await Promise.race([deps.resolve(url.hostname), aborted]);
    if (!addresses.length || addresses.some((address) => !publicIpv4(address))) throw new Error("Unsafe file destination");
    const response = await Promise.race([deps.request(url, addresses[0], signal), aborted]);
    if (response.status !== 200 || (response.length !== undefined &&
        (!/^\d+$/.test(response.length) || Number(response.length) > 5_000_000))) {
        response.body.destroy();
        throw new Error("Invalid file response");
    }
    try {
        return await Promise.race([consume(response.body), aborted]);
    } finally {
        response.body.destroy();
    }
}
export async function downloadFileBytes(input: unknown, deps: DownloadDeps = defaultDeps): Promise<Buffer> {
    return consumeDownload(input, async (body) => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const item of body) {
            const chunk = Buffer.isBuffer(item) ? item : Buffer.from(item);
            size += chunk.length;
            if (size > 5_000_000) throw new Error("File too large");
            chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
    }, deps);
}

export function validateFileUrl(value: string): URL {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !["openai.com", "oaiusercontent.com", "blob.core.windows.net"].some((domain) => host === domain || host.endsWith(`.${domain}`))) {
        throw new Error("Unsupported file URL");
    }
    return url;
}

export function publicIpv4(address: string): boolean {
    if (isIP(address) !== 4) return false;
    const [a, b, c] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113));
}
