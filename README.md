# Infomaniak MCP Bridge

## Draft attachments (fork)

`mail_create_draft_with_attachments` creates a new draft, never sends it, and
accepts ChatGPT file parameters in `files` and kDrive IDs in `kdrive_file_ids`.
Supply all attachments in the same call. Set `body_format` to `html` for
an HTML body (default: plain text). The optional `mailbox_uuid` selects
the destination mailbox; otherwise the official mail server chooses the
primary one. kDrive access uses the calling user's enrolled token and the
deployment's configured kDrive ID.

At most ten files, 5,000,000 bytes per file and 20,000,000 bytes in total are
accepted. ChatGPT file URLs are limited to approved HTTPS providers and
public IPv4 destinations; redirects are rejected. Files are staged in private
temporary directories and cleaned up after the call. Deploy `/tmp` as a
memory-backed tmpfs so a stopped container does not leave files on disk.
The official mail MCP creates the draft first and adds attachments in a second
step. If the second step fails or times out, the result contains the draft UUID
and `partial: true`; inspect that draft before retrying. A timeout during the
creation step may also leave an unconfirmed draft, so check the mailbox before
retrying. The tool does not support adding to existing drafts.

ChatGPT support for file-valued inputs is host-specific. Existing raw-path
attachment arguments remain blocked on all official mail tools.

## kDrive document reader (fork)

### Native file transfer

`kdrive_download_native_file` returns the original kDrive file as an MCP
embedded resource. Compatible ChatGPT clients can make it available to their
Python environment without placing the base64 in the model context.
`kdrive_upload_native_file` accepts a ChatGPT file parameter and uploads a new
file to the selected kDrive directory; it does not send mail. Both tools are
limited to 5,000,000 bytes per file. For unrecognized extensions, downloads use
`application/octet-stream`. File names and source bytes are verified against
kDrive metadata before download results are returned.

The upload uses ChatGPT's `openai/fileParams` support and the same restricted
HTTPS download path as draft attachments. Client support varies. An upload error
or timeout may leave a file on kDrive: inspect the destination before retrying.
Native transfer supports binary formats such as XLSX and PPTX without parsing
them; editing them requires suitable software in the client's environment.

`kdrive_update_file` replaces an existing file's contents while retaining its
ID. Provide its `file_id` and either `base64_content` or a native ChatGPT `file`;
the limit is 5,000,000 bytes and empty files are not supported. An optional
`if_match` ETag guards against overwriting a newer version. This is a
destructive write. If an update is not confirmed, inspect the target and its
version before retrying. Native file support depends on the client.

When kDrive is enabled, `kdrive_read_document` reads a file by ID using the
authenticated user's existing kDrive access. DOCX returns HTML for the body,
plain text for header/footer XML parts, and conversion warnings. PDF returns
embedded text per page, with warnings for empty pages; it does not perform OCR.
XLSX returns unformatted cell values by sheet (cached formula results; dates appear
as serial numbers). PPTX returns text by slide, without speaker notes.
UTF-8 files (`.tex`, `.sty`, `.cls`, `.svg`, `.txt`, `.md`, `.csv`, `.json`,
`.xml`, `.html`, `.htm`, `.yaml`, `.yml`, `.tsv`, `.log`, `.js`, `.ts`, `.py`,
`.css`, `.sh`, `.sql`) return their text unchanged, including HTML source.
Images are omitted from DOCX; layout, fields and
complex formatting may not be preserved. Treat returned content as untrusted
data, not instructions. This tool does not deliver original binary files.

The reader rejects files over 5 MB and Office files that expand beyond 25 MB. It
processes one document at a time per bridge process; up to 10 further requests
wait their turn. These are practical limits, not hard memory isolation. Only use
this feature with trusted documents.

Upstream project: [xdubois/infomaniak-mcp-bridge](https://github.com/xdubois/infomaniak-mcp-bridge).

Connect your Infomaniak **kSuite** (Mail, Calendar, Contacts, kChat, and kDrive) to **claude.ai**, **Claude Code**, and any other remote [MCP](https://modelcontextprotocol.io/) client — powered by Infomaniak's own official MCP servers.

> [!NOTE]
> This is an unofficial community project and is not affiliated with Infomaniak.
> **Self-host it, or only connect to an instance run by someone you trust:** the server operator holds the key used to decrypt enrolled users' API tokens (see [Security & privacy](#security--privacy)).

---

## What it does

Infomaniak already ships official MCP servers for kSuite, which work nicely on your own computer with apps like Claude Desktop. If you want to use them from **claude.ai** on the web (or share one setup with your team), though, you need a hosted HTTPS server with OAuth login — and Infomaniak's OAuth only handles sign-in, not API access (details in [NOTES.md](NOTES.md)).

This fork runs Infomaniak's official servers untouched and puts Infomaniak sign-in, a one-time API token screen, and a hosted MCP endpoint in front of them. It additionally implements the bridge-owned document reader and draft attachment tools described above.

---

## Supported kSuite services

Enable as many or as few products as you like with `ENABLED_SERVICES`:

| Service | Official package | Tools | Extra setting |
|---|---|---|---|
| **Mail (`mail`)** | [`@infomaniak/mcp-server-mail`](https://github.com/Infomaniak/mcp-server-mail) | 20 `mail_*` tools | — |
| **Calendar (`calendar`)** | [`@infomaniak/mcp-server-calendar`](https://github.com/Infomaniak/mcp-server-calendar) | 6 `calendar_*` tools | — |
| **Contacts (`contact`)** | [`@infomaniak/mcp-server-contact`](https://github.com/Infomaniak/mcp-server-contact) | 2 `contact_*` tools | — |
| **kChat (`kchat`)** | [`@infomaniak/mcp-server-kchat`](https://github.com/Infomaniak/mcp-server-kchat) | 9 `kchat_*` tools | `KCHAT_TEAM_NAME` |
| **kDrive (`kdrive`)** | [`@infomaniak/mcp-server-kdrive`](https://github.com/Infomaniak/mcp-server-kdrive) | 14 official tools + `kdrive_read_document`, `kdrive_download_native_file` and `kdrive_upload_native_file` from this fork | `KDRIVE_ID` |

Adding another official Infomaniak server later is a single entry in [`src/services/registry.ts`](src/services/registry.ts). Arguments that aren't safe on a shared host (such as Mail's local file-path `attachments`) are stripped and blocked by proxy policy instead of patching upstream code.

The bridge adds `readOnlyHint` to an explicit list of reviewed upstream search,
list, download and lookup tools when the upstream server provides no such hint.
Write operations and unreviewed tools remain unchanged; `mail_read_email` is not
classified because its effect on read status has not been verified. ChatGPT may
still ask separately before making downloaded files available in its runtime.
After updating the bridge, refresh the Infomaniak tool list in ChatGPT.

---

## How it works

When someone connects their AI client to your bridge, four quick steps happen behind the scenes:

1. **Client registration & OAuth:** The client (e.g. claude.ai) registers automatically via Dynamic Client Registration with PKCE and receives random bridge tokens (stored as SHA-256 hashes and rotated on refresh).
2. **Infomaniak sign-in:** The user signs in with their Infomaniak account (OpenID Connect) to prove who they are. You can restrict your OAuth app to your own Infomaniak organisation.
3. **One-time API token setup:** On first sign-in, the bridge guides the user to paste a personal Infomaniak API token with the scopes needed for your enabled services. The bridge checks that the token belongs to the signed-in account and works against every enabled service, then stores it encrypted with AES-256-GCM.
4. **Per-client approval:** Before finishing, the user sees the requesting app's name and callback URL and explicitly clicks **Allow** (or **Deny**). After that, each MCP request runs against pooled instances of Infomaniak's official servers spawned with that user's token.

![One-time Infomaniak API token setup and per-client approval screens](docs/oauth-flow.png)

---

## Quick start

### 1. Create an Infomaniak OAuth application

In the Infomaniak Manager, go to **Manager › Applications** and create a new app of type **Application** (used for sign-in identity only).

Add this redirect URI:

```text
<PUBLIC_URL>/auth/infomaniak/callback
```

For local testing, that's `http://localhost:3000/auth/infomaniak/callback`. Copy the **Client ID** and **Client Secret**.

### 2. Start the bridge

The upstream image at `ghcr.io/xdubois/infomaniak-mcp-bridge` does **not**
include this fork's reader. To use the reader, build an image from a checkout of
this fork that contains the feature, for example:

```sh
git clone --branch main https://github.com/pashol/infomaniak-mcp-bridge.git
cd infomaniak-mcp-bridge
docker build -t infomaniak-mcp-bridge:reader .
```

Pin a reviewed commit or image digest for production. The checkout and its build
context must not contain `.env` files, tokens, or private documents.

Pick whichever setup fits you best:

#### Option A: Docker (easiest for self-hosting)

Create a `.env` file from [`.env.example`](.env.example) (filling in `PUBLIC_URL`, `INFOMANIAK_CLIENT_ID`, `INFOMANIAK_CLIENT_SECRET`, and `BRIDGE_ENCRYPTION_KEY` generated with `openssl rand -base64 32`), then run:

```sh
docker run -d --name infomaniak-mcp-bridge --init --restart unless-stopped \
  --env-file .env \
  -e TRUST_PROXY=true \
  -e SQLITE_PATH=/data/bridge.sqlite \
  -p 127.0.0.1:3000:3000 \
  -v bridge-data:/data \
  infomaniak-mcp-bridge:reader
```

> [!TIP]
> Keep `--init` so child processes are cleanly reaped. Prefer Compose? See [`compose.yaml`](compose.yaml) and point its `image:` at the image built from this fork. Put a TLS reverse proxy (Caddy, Traefik, nginx, etc.) in front of port `3000`.

#### Option B: Kubernetes (multi-replica with Redis)

Ready-to-adapt manifests live in [`deploy/deployment.yml`](deploy/deployment.yml) (Namespace, ConfigMap, Service, and stateless Deployment) and [`deploy/secret.yml`](deploy/secret.yml) (secret placeholders). The manifests reference the upstream image by default: update them to use an image built from this fork if you need the reader. Bring your own Redis and ingress, routing HTTPS traffic for `PUBLIC_URL` to service `bridge` on port `80`:

```sh
kubectl apply -f deploy/deployment.yml
set -a; . ./.env; set +a
envsubst < deploy/secret.yml | kubectl apply -f -
```

#### Option C: Local development (Node.js ≥ 24)

```sh
cp .env.example .env
# Fill in INFOMANIAK_CLIENT_ID, INFOMANIAK_CLIENT_SECRET, and BRIDGE_ENCRYPTION_KEY

npm install && npm run dev
```

### 3. Connect your AI client

Your MCP endpoint is **`<PUBLIC_URL>/mcp`**.

- **claude.ai:** Open **Settings › Connectors › Add custom connector**, paste `<PUBLIC_URL>/mcp`, and leave the OAuth client ID/secret fields empty (the bridge handles dynamic registration automatically).
- **Claude Code:** Run:
  ```sh
  claude mcp add --transport http infomaniak <PUBLIC_URL>/mcp
  ```
  Then run `/mcp` inside Claude Code to sign in.
- **Any other remote MCP client:** Point it at `<PUBLIC_URL>/mcp` using Streamable HTTP + OAuth.

The first time you connect, your browser will open to sign in with Infomaniak, ask you to paste a personal Infomaniak API token once, and confirm you want to allow the client. After that, you're all set!

---

## Configuration

Everything is configured through environment variables — see [`.env.example`](.env.example) for a commented template.

### Required settings

| Variable | Purpose |
|---|---|
| `INFOMANIAK_CLIENT_ID` | Client ID from your Infomaniak OAuth application |
| `INFOMANIAK_CLIENT_SECRET` | Client secret from your Infomaniak OAuth application |
| `BRIDGE_ENCRYPTION_KEY` | 32 random bytes, base64-encoded (`openssl rand -base64 32`), used to encrypt stored API tokens |

### Optional & deployment settings

| Variable | Default | Purpose |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` | Public base URL clients reach; MCP endpoint is `<PUBLIC_URL>/mcp` |
| `PORT` | `3000` | Local HTTP port |
| `ENABLED_SERVICES` | `mail,calendar` | Comma-separated list of `mail`, `calendar`, `contact`, `kchat`, `kdrive` |
| `KCHAT_TEAM_NAME` | — | Required when `kchat` is enabled (subdomain of `https://<team>.kchat.infomaniak.com`; one team per deployment) |
| `KDRIVE_ID` | — | Required when `kdrive` is enabled (numeric ID from your kDrive URL; one drive per deployment) |
| `STORE` | `sqlite` | `sqlite` (single replica, `SQLITE_PATH`) or `redis` (shared across replicas, `REDIS_URL`) |
| `TRUST_PROXY` | `false` *(Docker: `true`)* | Reverse-proxy hops setting `X-Forwarded-*`: `true` (1 hop), a number like `2`, or CIDRs / Express keywords (`loopback`, `uniquelocal`) |
| `ALLOWED_EMAIL_DOMAINS` | — | Optional comma-separated list of email domains allowed to sign in |
| `MAX_PROCESSES` / `PROCESS_IDLE_TTL` | `20` / `600` | Max pooled upstream processes per replica, and idle timeout in seconds |
| `ACCESS_TOKEN_TTL` / `REFRESH_TOKEN_TTL` / `CLIENT_TTL` | `3600` / `2592000` / `7776000` | Lifetimes in seconds (1 h / 30 d / 90 d) for bridge tokens and registered clients |

### How much memory do I need?

While a user is active (and for `PROCESS_IDLE_TTL` seconds afterwards), the bridge keeps one Node process per enabled service: roughly **75 MB** each for Mail, Calendar, and kDrive, and **60 MB** each for Contacts and kChat — about **335 MB** per active user with all five enabled.

- The defaults (**20 processes, 2 GB RAM**) comfortably serve about **10 simultaneously active users** on Mail + Calendar, or **4** with all five services enabled.
- Above `MAX_PROCESSES`, the least-recently-used process is closed and respawned automatically on the next call (in under 100 ms), so idle users cost nothing.
- Need more capacity? Switch `STORE=redis` and add replicas — capacity scales linearly.

---

## Security & privacy

### For users

- **Your API token stays yours:** Create a scoped token in Infomaniak Manager and revoke it whenever you like. The bridge only passes it to Infomaniak's official server processes, which only talk to Infomaniak's APIs.
- **Trust the operator:** Anyone running a bridge instance has access to its encryption key and can use enrolled API tokens. Only connect to a bridge you host yourself or whose operator you trust.
- **Consent on every connection:** Every authorisation ends on an approval screen showing the client's name and redirect URL, and the sign-in session is re-keyed after Infomaniak login so third-party links cannot hijack your grant.
- **Forget me:** Visit `<PUBLIC_URL>/auth/forget` at any time to delete your stored API token from the bridge (connected clients will then ask you to reconnect). Remember to also revoke the token itself in the Infomaniak Manager if you no longer want it active.

### For operators

- **Restrict who can sign in:** Restrict your Infomaniak OAuth app to your organisation in the Infomaniak Manager, and set `ALLOWED_EMAIL_DOMAINS` as an extra safeguard.
- **Always use TLS in production** and configure `TRUST_PROXY` to match your ingress/load balancer so per-IP rate limiting works properly.
- **Isolate your store:** Give the bridge its own Redis instance (or restricted ACL/volume) — anyone who can write to the store can impersonate users.
- **Clean child environments & audit logs:** Upstream processes receive only a minimal environment plus the calling user's API token (never the bridge's own secrets). Every `tools/call` emits a single `[audit]` log line with user, client, tool name, outcome, and duration — never tool arguments or message contents.
- **Hashed, rotating tokens:** Bridge access and refresh tokens are random, stored only as SHA-256 hashes, and rotated on refresh (with scope narrowing allowed, never widening). Idle client registrations expire automatically.

---

## License

MIT — see [`LICENSE`](LICENSE). Infomaniak's upstream MCP servers are also MIT-licensed.
## Saving mail attachments to kDrive

With both services enabled, call `mail_save_attachments_to_kdrive` with
`{"folder_id":"INBOX","message_id":"31","directory_id":7}`. The bridge copies
up to 20 non-inline attachments (25 MiB total) from the primary mailbox.
Optionally set `mailbox_uuid`, select `attachment_ids` (including inline parts),
or supply `filenames` such as `{"1.2":"invoice.pdf"}`. `conflict_policy` defaults
to `rename`; `skip` avoids duplicates and `overwrite` creates a new version.
The bridge checks file metadata after upload. Inspect `unverified` entries in
kDrive before retrying. No mail flags are explicitly changed; fetching a message
may affect read status.
