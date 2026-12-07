# kDrive Update File Implementation Plan

**Goal:** Replace the content of an existing kDrive file while retaining its ID.

**Architecture:** Add a bridge-owned destructive MCP tool, leaving the official kDrive server unmodified. Use the authenticated caller's enrolled token and the configured drive ID for Infomaniak's upload-session API, targeting the existing `file_id`; accept either base64 bytes or a ChatGPT native file.

**Tech Stack:** TypeScript, Node.js, MCP SDK, node:test, Infomaniak kDrive API.

**Spec:** The user request in this conversation; [Infomaniak upload-session start](https://developer.infomaniak.com/docs/api/post/3/drive/%7Bdrive_id%7D/upload/session/start).

## Global Constraints

- Do not modify or vendor the official upstream server.
- Preserve unrelated uncommitted changes and deployment secrets.
- Limit input to 5,000,000 bytes; reject empty files because the session API requires at least one byte.
- Target only a positive existing file ID; never fall back to creating or deleting a file.
- Treat the write as destructive, and do not log credentials, file contents, or session URLs.
- Validate the returned upload URL before sending credentials or content; disallow redirects.
- After an ambiguous finish failure, report an unconfirmed result and instruct the caller to inspect the target before retrying.

## Review Focus

- Invalid ID, ambiguous input, malformed base64 and empty or oversized content must fail before upload.
- Hostile or malformed upload URLs must never receive tokens or data.
- Session, chunk and finish failures must not be reported as success.
- A finish response identifying a different file must not be reported as success.
- Concurrent modifications should be protected using `If-Match` when an expected version is supplied.

## Task 1: Tested update tool

**Files:** Create `src/services/kdrive-update-file.ts` and `test/kdrive-update-file.test.ts`; modify `src/mcp.ts`, MCP integration tests and `README.md`.

**Interface:** `kdrive_update_file` accepts `file_id`, exactly one of `base64_content` or native `file`, and optional `if_match`. It returns the confirmed file ID and update result. Native `file` uses the existing restricted downloader.

- [ ] Write failing tests for tool discovery, destructive annotation, input validation, authenticated per-user routing, and the request sequence; run and confirm expected failures.
- [ ] Write failing tests covering the five review-focus cases and HTTP redirects, timeouts, API errors, and a missing or malformed session response; run and confirm expected failures.
- [ ] Implement the bridge tool and its integration: start a session with `file_id`, `total_chunks: 1`, `total_size`, and optional `If-Match`; send a binary chunk using the validated API-provided upload URL; finish the session and validate the returned identity.
- [ ] Document usage, 5 MB limit, optional concurrency guard, ambiguous outcomes and native-client compatibility.
- [ ] Run `npm run typecheck`, `npm test` and `npm run check:upstream`; fix failures and report any unrelated pre-existing failures.

## Task 2: Deployment and isolated live verification

- [ ] Inspect the existing image, connector, proxy and stack configuration without exposing `.env` or credentials; preserve existing backups and encryption key.
- [ ] Build and publish the reviewed image and deploy it with a reversible, secret-preserving Compose change.
- [ ] Verify internal and public health; restart the connector only if the documented tunnel problem occurs.
- [ ] Test with a newly created disposable kDrive file: update its content, read it back and confirm that its ID is unchanged. Do not modify any existing user document for this test.
- [ ] Refresh the client tool list if needed and report deployment status and any unverified behavior.
