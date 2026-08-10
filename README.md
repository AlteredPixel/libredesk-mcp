# libredesk-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Libredesk](https://libredesk.io) — the open-source omnichannel customer support desk.

Exposes the entire Libredesk REST API (54 endpoints) as MCP tools, generated dynamically from the official OpenAPI spec.

## Tools

All Libredesk REST endpoints become tools — **24 read (`GET`) and 30 write**. Highlights:

- **Conversations** — `get_all_conversations`, `get_conversation`, `send_message`, `update_conversation_status`, `update_conversation_priority`, `update_conversationtags`, `update_user_assignee`, `update_team_assignee`, `search_conversations`, ...
- **Contacts** — `get_contacts`, `get_contact`, `update_contact`, `block_contact`, `search_contacts`, `get_contact_notes`, `create_contact_note`
- **Agents** — `get_agents`, `get_current_agent`, `create_agent`, `update_agent`, `generate_apikey`, `revoke_apikey`
- **Teams** — `get_teams`, `create_team`, `update_team`, `delete_team`
- **Status & Priority** — `get_statuses`, `get_priorities`, `create_status`, `update_status`
- **AI** — `aicompletion`, `get_aiprompts`, `update_aiprovider`
- **Search** — `search_conversations`, `search_contacts`, `search_messages`
- **Media** — `media_upload`
- **Health** — `health_check`

The startup banner on stderr reports how many tools were registered. Misspelling a
name in `LIBREDESK_TOOLS_ALLOW`/`LIBREDESK_TOOLS_DENY` is a fatal error rather than a
silently-ignored rule.

## Setup

### 1. Get a Libredesk API key

Log in to your Libredesk instance as an agent, open your profile, and generate an API key. You'll get an `api_key` and `api_secret`.

### 2. Add to Claude Code

```bash
claude mcp add-json libredesk --scope user '{
  "command": "node",
  "args": ["/absolute/path/to/libredesk-mcp/dist/index.js"],
  "env": {
    "LIBREDESK_URL": "http://localhost:9000",
    "LIBREDESK_API_KEY": "ak_...",
    "LIBREDESK_API_SECRET": "as_..."
  }
}'
```

Or once published to npm:

```bash
claude mcp add-json libredesk --scope user '{
  "command": "npx",
  "args": ["-y", "libredesk-mcp"],
  "env": {
    "LIBREDESK_URL": "http://localhost:9000",
    "LIBREDESK_API_KEY": "ak_...",
    "LIBREDESK_API_SECRET": "as_..."
  }
}'
```

Restart your Claude Code session; you should see `libredesk` as `✓ Connected` in `claude mcp list`.

### 3. Other MCP clients

Add to your MCP host's config (Cursor, Claude Desktop, etc.):

```json
{
  "mcpServers": {
    "libredesk": {
      "command": "node",
      "args": ["/absolute/path/to/libredesk-mcp/dist/index.js"],
      "env": {
        "LIBREDESK_URL": "http://localhost:9000",
        "LIBREDESK_API_KEY": "ak_...",
        "LIBREDESK_API_SECRET": "as_..."
      }
    }
  }
}
```

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `LIBREDESK_URL` | yes | — | Base URL of your Libredesk instance, no trailing slash. e.g. `http://localhost:9000`. Must be `http://` or `https://`. |
| `LIBREDESK_API_KEY` | yes | — | Agent API key from the Libredesk admin UI |
| `LIBREDESK_API_SECRET` | yes | — | Agent API secret paired with the key |
| `LIBREDESK_UPLOAD_ROOT` | no | *(unset — uploads disabled)* | `:`-separated absolute directories that `media_upload` / `update_contact` may read files from. **Unset means no file may be read from disk.** |
| `LIBREDESK_MAX_UPLOAD_BYTES` | no | `26214400` (25 MiB) | Maximum size of a single uploaded file |
| `LIBREDESK_READONLY` | no | `0` | `1`/`true`/`yes` registers only the 24 `GET` tools |
| `LIBREDESK_TOOLS_ALLOW` | no | *(all)* | Comma-separated allowlist of tool names; everything else is hidden |
| `LIBREDESK_TOOLS_DENY` | no | *(none)* | Comma-separated denylist of tool names |
| `LIBREDESK_TIMEOUT_MS` | no | `30000` | Per-request timeout |
| `LIBREDESK_TRANSPORT` | no | `stdio` | `stdio` or `http` (Streamable HTTP) |

### Streamable HTTP only (`LIBREDESK_TRANSPORT=http`)

| Variable | Required | Default | Description |
|---|---|---|---|
| `LIBREDESK_HTTP_TOKEN` | **yes** | — | Shared bearer token. Minimum 24 chars; the server refuses to start without it. |
| `LIBREDESK_HTTP_HOST` | no | `127.0.0.1` | Bind address |
| `LIBREDESK_HTTP_PORT` | no | `9100` | Bind port |
| `LIBREDESK_HTTP_PATH` | no | `/mcp` | Endpoint path |
| `LIBREDESK_HTTP_MAX_BODY_BYTES` | no | `4194304` (4 MiB) | Requests declaring a larger body get `413` |

## Transports

### stdio (default)

The server runs as a child process of your MCP client and talks over `stdin`/`stdout`.
No port is opened. This is the right choice for local clients (Claude Code, Claude
Desktop, Cursor) and needs no configuration beyond the Libredesk credentials.

### Streamable HTTP

For a shared or remote deployment. Streaming responses use SSE *within* the Streamable
HTTP transport; the deprecated standalone `/sse` transport is not implemented.

```bash
LIBREDESK_TRANSPORT=http \
LIBREDESK_HTTP_HOST=0.0.0.0 \
LIBREDESK_HTTP_PORT=9100 \
LIBREDESK_HTTP_TOKEN="$(openssl rand -hex 32)" \
LIBREDESK_URL=https://desk.example.com \
LIBREDESK_API_KEY=ak_... LIBREDESK_API_SECRET=as_... \
node dist/index.js
```

Secrets belong in an environment file, never in the repo or a shell history. Write the
variables above into a `.env` and lock it down, then load it with Node's built-in flag —
no `dotenv` dependency needed:

```bash
chmod 600 .env
node --env-file=.env dist/index.js
```

Working from a source checkout, [`example.env`](example.env) is a commented starting
point (`cp example.env .env`). It ships with the repository only, not with the npm
package, whose contents are limited to `dist/` and this README. `.env` and `.env.*` are
gitignored.

Under systemd, prefer `EnvironmentFile=` so the values never appear in the unit file or
in `ps`:

```ini
[Service]
EnvironmentFile=/etc/libredesk-mcp.env   # chmod 600, owned by the service user
ExecStart=/usr/bin/node /opt/libredesk-mcp/dist/index.js
```

Point a client at it with an `Authorization: Bearer <token>` header:

```json
{
  "mcpServers": {
    "libredesk": {
      "type": "http",
      "url": "http://libredesk-host:9100/mcp",
      "headers": { "Authorization": "Bearer <LIBREDESK_HTTP_TOKEN>" }
    }
  }
}
```

Endpoints:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/mcp` | bearer | Initialize a session, then send JSON-RPC requests |
| `GET` | `/mcp` | bearer | Server→client SSE stream (requires `Mcp-Session-Id`) |
| `DELETE` | `/mcp` | bearer | Terminate a session |
| `GET` | `/healthz` | none | Liveness probe; returns `{"status":"ok"}` and nothing else |

Each session gets its own MCP server instance and a UUID session id. Requests carrying an
unknown or terminated `Mcp-Session-Id` are rejected with `404`.

**Network exposure is your responsibility.** The bearer token is the only application-layer
control — there is deliberately **no `Host`/`Origin` allowlist**, so the endpoint works
unchanged behind a private overlay network (Tailscale, WireGuard) or a reverse proxy.
Run it on a private interface, and terminate TLS at a proxy if the traffic crosses any
untrusted link. Do not expose this port to the public internet.

The server exits with a clear error if `LIBREDESK_URL`, `LIBREDESK_API_KEY` or
`LIBREDESK_API_SECRET` is missing or malformed, rather than starting up and failing
on every call.

Authentication uses Libredesk's token scheme: `Authorization: token <api_key>:<api_secret>`.

## Docker

The image is built from this repository and expects an existing Libredesk instance to
point `LIBREDESK_URL` at — it does not ship one.

```bash
cp example.env .env && chmod 600 .env   # fill in URL, key, secret, HTTP token
docker compose up -d --build
curl http://127.0.0.1:9100/healthz       # {"status":"ok"}
```

[`docker-compose.yml`](docker-compose.yml) passes `.env` through untouched — every
variable in [Environment variables](#environment-variables) behaves exactly as it does
outside Docker. Your `.env` needs `LIBREDESK_TRANSPORT=http` and, because the app's
`127.0.0.1` default would leave the listener reachable only from inside the container,
`LIBREDESK_HTTP_HOST=0.0.0.0`. Port `9100` is published on all interfaces, so the
endpoint answers at `http://<host>:9100/mcp` with the usual bearer token.

The warnings in [Streamable HTTP](#streamable-http) still apply — there is no
`Host`/`Origin` allowlist, so put it on a private network or behind a TLS-terminating
proxy rather than on the public internet.

The container runs as the unprivileged `node` user with a read-only root filesystem, all
capabilities dropped and `no-new-privileges`; the server never writes to disk. Docker's
health check polls `/healthz`, and `SIGTERM` triggers the existing graceful shutdown.

If the container cannot resolve `LIBREDESK_URL` while the host can, it is usually the
resolver: a host running `systemd-resolved` publishes `127.0.0.53`, which Docker cannot
pass into a container, so it substitutes upstream resolvers that may not serve your
internal or overlay-network names. The commented `dns:` entry in the compose file is
there for that case.

Uploads are off unless you opt in. Mount a dedicated staging directory read-only and
point the variable at the **in-container** path — it must exist when the server starts:

```yaml
volumes:
  - /var/lib/libredesk-mcp/uploads:/uploads:ro
environment:
  LIBREDESK_UPLOAD_ROOT: /uploads
```

For a local MCP client that speaks stdio, run the same image as a one-shot child process
instead of a service — `-i` is required, and no port is opened:

```bash
docker run -i --rm --env-file .env -e LIBREDESK_TRANSPORT=stdio libredesk-mcp:local
```

## Security

This server hands an LLM an authenticated connection to your helpdesk, and the data it
returns (ticket bodies, contact names, notes) is **written by the public**. Treat every
response as untrusted input capable of carrying prompt injection, and configure
accordingly.

**Grant the least privilege that works.** The API key is a real agent credential; the
server can do anything that agent can, including `delete_team`, `revoke_apikey`,
`generate_apikey` and `update_aiprovider`. For read-mostly assistants:

```json
"env": { "LIBREDESK_READONLY": "1" }
```

or pin an explicit allowlist:

```json
"env": { "LIBREDESK_TOOLS_ALLOW": "get_conversation,search_conversations,send_message" }
```

**File uploads are opt-in and confined.** `media_upload` and `update_contact` read a
local file path chosen by the model. Without `LIBREDESK_UPLOAD_ROOT` they refuse to read
anything. When set, paths are resolved with `realpath` *before* the containment check, so
symlinks and `../` cannot escape the root, and directories and oversized files are
rejected. Never point the root at a home directory — use a dedicated staging folder.

**Over Streamable HTTP, every guarantee above still applies** — the tool policy, schema
filtering and upload confinement live below the transport, so they are identical on stdio
and HTTP. The endpoint additionally requires a bearer token (compared in constant time),
caps request bodies, and drains rejected requests so a client that keeps uploading after a
`401`/`413` cannot tie up a connection.

**What the server will not do:**

- Contact any host other than `LIBREDESK_URL`. Path and query parameters are
  percent-encoded, so no argument can retarget the request, and redirects are
  **not followed** (a `3xx` is reported instead of being chased to another origin).
- Forward undeclared fields. Every request body is filtered against the OpenAPI schema
  and unknown parameters are rejected, so extra properties (`role_id`, `enabled`, …)
  cannot be smuggled into a write.
- Log, persist, or place credentials in a URL. They are read from the environment and
  sent only as an `Authorization` header.

**Use `https://` for any non-loopback instance** — the key and secret are sent on every
request, and the server warns on stderr if you use plaintext `http://` to a remote host.

## How it works

On startup the server reads a bundled copy of Libredesk's [OpenAPI spec](https://docs.libredesk.io/api-reference/openapi.json), walks every operation, and registers it as an MCP tool with:

- `tool name` — derived from the operation's `operationId` (e.g. `handleGetConversation` → `get_conversation`).
- `description` — built from the operation `summary`, `description`, HTTP method/path, and tags.
- `inputSchema` — flattened from path parameters, query parameters, and the request body's JSON schema (with `$ref`s resolved against `components.schemas`).

When a tool is called, the server substitutes path params, builds the query string, sets the auth header, sends the request, and returns the response body verbatim (pretty-printed JSON when applicable) along with the HTTP status line. Errors from Libredesk are returned as-is so you can see why a request was rejected.

## Develop

```bash
npm install
npm run build       # tsc + copy openapi.json into dist/
npm run dev         # tsx src/index.ts (live TypeScript)
npm start           # node dist/index.js
npm test            # builds, then runs the suite against dist/
```

### Tests

`npm test` runs 44 checks on the built artifact with the Node test runner — no test
dependencies. They are security regression tests: each one pins a property that was a real
defect at some point, so a failure means a guarantee documented above has been lost.

- `test/stdio.test.mjs` — startup validation, closed schemas, body filtering, upload
  confinement (outside-root, escaping symlink, traversal, directory, size cap), path-param
  encoding, redirect refusal, timeouts, and the read-only/allow/deny policy.
- `test/http.test.mjs` — bearer auth (including a wrong token of identical length, which
  would pass under a non-constant-time compare), routing, oversized bodies, session
  isolation and termination, secret hygiene, clean SIGTERM shutdown.

Both spawn a stand-in Libredesk on an ephemeral port and assert on what actually left the
process, so "no secret reached the network" is verified rather than assumed.

Refresh the bundled OpenAPI spec:

```bash
curl -sL https://docs.libredesk.io/api-reference/openapi.json > src/openapi.json
npm run build
```

## License

MIT
