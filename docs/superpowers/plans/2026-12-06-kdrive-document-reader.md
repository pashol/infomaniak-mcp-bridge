# kDrive Document Reader Implementation Plan

> For agentic workers: REQUIRED SUB-SKILL: use executing-plans for inline execution. Steps use checkboxes.

**Goal:** Expose a bounded, authenticated DOCX reader without replacing the official kDrive server.

**Architecture:** Start from upstream 0.2.0, which includes updated official services. Register a bridge-owned kdrive_read_document tool only when kDrive is enabled. Use the calling user's pooled official kDrive server for metadata and download; perform bounded, isolated conversion with Mammoth and explicitly report unsupported document parts.

**Tech Stack:** TypeScript, Node.js 24, MCP SDK, pinned Mammoth, node:test, Docker.

**Spec:** The approved conversation requirements: preserve existing tools and per-user access; structured document content, warnings and separately reported headers/footers; no production deployment without approval.

## Global Constraints

- No secrets, private documents or production configuration in Git.
- Never vendor or modify official Infomaniak servers.
- Preserve existing encryption key, SQLite database and OAuth configuration.
- No installation or deployment changes on QNAP during development.
- No unrestricted local paths, external entity access or unbounded archive decompression.
- Limit input, output, execution time and concurrency; report incomplete conversion explicitly.

## Review Focus

- User A cannot read a file using user B's token; test the pooled request identity.
- Disabled kDrive exposes no document tool; test discovery and invocation.
- DOCX zip bombs, malformed archives and excessive content fail within limits.
- Headers, footers, images and other unsupported structures cannot be silently omitted.
- Failed or truncated upstream downloads never produce a successful conversion response.

### Task 1: Establish and verify upstream baseline

**Files:** `package.json`, `package-lock.json`, `test/`, `scripts/check-upstream.ts`

- [ ] Record upstream 0.2.0 and exact locked versions of each Infomaniak package; compare npm releases and compatibility.
- [ ] Use Node 24, run `npm ci`, `npm run typecheck`, `npm test` and `npm run check:upstream`; record failures before any change.
- [ ] Test any newer package versions separately; retain 0.2.0 pins where compatibility is not established.

### Task 2: Test and implement bounded DOCX conversion

**Files:** create `src/services/document-reader.ts` and `test/document-reader.test.ts`; update `package.json` and `package-lock.json`.

- [ ] Add synthetic DOCX fixtures covering headings, lists, tables, footnotes, headers, footers, images and malformed or oversized archives.
- [ ] Define and test an output schema containing structured main content, header/footer text, warnings, truncation and unsupported-element indicators.
- [ ] Pin Mammoth; implement conversion isolated from the bridge process, with external access disabled and enforceable resource limits.
- [ ] Verify all synthetic tests and compare output against the known structure without logging document content.

### Task 3: Register the authenticated MCP tool

**Files:** modify `src/mcp.ts`; create or update tests under `test/`.

- [ ] Write failing tests for discovery only with enabled kDrive, positive integer file IDs, per-user upstream access, upstream errors and safe audit output.
- [ ] Add the bridge-owned tool and dispatch it using the authenticated user's pooled kDrive process; retain all official tools and policies.
- [ ] Enforce size limits before and during download, conversion and response; return explicit safe errors.
- [ ] Run routing, isolation, policy and timeout tests plus the full existing suite.

### Task 4: Build and integration verification

**Files:** `Dockerfile`, documentation, relevant tests.

- [ ] Build a pinned test image; run integration tests with synthetic fixtures and no production secrets.
- [ ] Test an authenticated end-to-end tool call and existing search/upload tools in an isolated test setup.
- [ ] With explicit user authorization, test the real document read-only and compare counts without storing or printing content.
- [ ] Document limits, warning semantics, version pins, rollback and the image build procedure.
- [ ] Request approval before backing up or modifying production deployment, and verify image, database and key backup first.
