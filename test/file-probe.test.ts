import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {Readable} from "node:stream";
import {validateFileUrl, publicIpv4, downloadFileBytes, type DownloadDeps} from "../src/services/file-probe.js";

describe("ChatGPT file probe security", () => {
    it("accepts only HTTPS file hosts and forbids credentials and nonstandard ports", () => {
        assert.equal(validateFileUrl("https://files.oaiusercontent.com/file?signature=redacted").hostname, "files.oaiusercontent.com");
        assert.equal(validateFileUrl("https://example.blob.core.windows.net/file").hostname, "example.blob.core.windows.net");
        for (const url of [
            "http://files.oaiusercontent.com/file",
            "https://oaiusercontent.com.attacker.example/file",
            "https://127.0.0.1/file",
            "https://user:password@files.oaiusercontent.com/file",
            "https://files.oaiusercontent.com:8443/file",
        ]) assert.throws(() => validateFileUrl(url));
    });

    it("rejects private, reserved and IPv6 destinations", () => {
        for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.1.1", "0.0.0.0", "::1", "::ffff:127.0.0.1"]) {
            assert.equal(publicIpv4(ip), false, ip);
        }
        assert.equal(publicIpv4("8.8.8.8"), true);
    });

    it("rejects streams exceeding the size limit", async () => {
        const deps: DownloadDeps = {resolve: async () => ["8.8.8.8"], request: async () => ({
            status: 200, body: Readable.from([Buffer.alloc(5_000_001)]),
        })};
        await assert.rejects(downloadFileBytes({download_url: "https://files.oaiusercontent.com/a", file_id: "file_1"}, deps), /too large/i);
    });

    it("downloads from the vetted public address", async () => {
        const deps: DownloadDeps = {
            resolve: async () => ["8.8.8.8"],
            request: async (_url, ip) => {
                assert.equal(ip, "8.8.8.8");
                return {status: 200, length: "3", body: Readable.from([Buffer.from("abc")])};
            },
        };
        const result = await downloadFileBytes({download_url: "https://files.oaiusercontent.com/a", file_id: "file_1"}, deps);
        assert.deepEqual(result, Buffer.from("abc"));
    });

    it("provides the exact downloaded bytes to the draft adapter", async () => {
        const deps: DownloadDeps = {
            resolve: async () => ["8.8.8.8"],
            request: async () => ({status: 200, length: "3", body: Readable.from([Buffer.from("abc")])}),
        };
        const result = await downloadFileBytes({download_url: "https://files.oaiusercontent.com/a", file_id: "file_1"}, deps);
        assert.deepEqual(result, Buffer.from("abc"));
    });

    it("never connects when any DNS address is private", async () => {
        let connected = false;
        const deps: DownloadDeps = {
            resolve: async () => ["8.8.8.8", "127.0.0.1"],
            request: async () => { connected = true; throw new Error("must not connect"); },
        };
        await assert.rejects(downloadFileBytes({download_url: "https://files.oaiusercontent.com/a", file_id: "file_1"}, deps));
        assert.equal(connected, false);
    });

    it("rejects redirects and oversized advertised lengths", async () => {
        for (const response of [{status: 302, length: "0"}, {status: 200, length: "5000001"}]) {
            const deps: DownloadDeps = {resolve: async () => ["8.8.8.8"], request: async () => ({...response, body: Readable.from([])})};
            await assert.rejects(downloadFileBytes({download_url: "https://files.oaiusercontent.com/a", file_id: "file_1"}, deps));
        }
    });
});
