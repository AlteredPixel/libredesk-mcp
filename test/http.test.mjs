import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { freePort, spawnServer, startMockLibredesk, startupFailure, waitFor } from "./helpers.mjs";

const TOKEN = "t".repeat(48);
const TOTAL_TOOLS = 54;
const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
});

let libredesk;
let server;
let baseEnv;
let endpoint;

async function raw(path, opts = {}) {
  const res = await fetch(endpoint.replace(/\/mcp$/, "") + path, opts);
  return { status: res.status, wwwAuthenticate: res.headers.get("www-authenticate"), body: await res.text() };
}

/**
 * Asserts the server refused an oversized upload.
 *
 * Two outcomes are both correct and which one happens is a race: the server
 * replies 413 and closes, and the client either reads that response or is still
 * writing when the socket goes away and sees EPIPE/ECONNRESET. Cutting the
 * upload off mid-write is the better of the two — it stops the transfer instead
 * of absorbing megabytes — so accept either, then prove the server is still
 * healthy rather than hung or dead.
 */
async function assertUploadRefused(body, extra = {}) {
  let outcome;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` },
      body,
      ...extra,
    });
    outcome = `status ${res.status}`;
    assert.equal(res.status, 413);
  } catch (err) {
    const code = err?.cause?.code ?? "";
    assert.ok(
      ["EPIPE", "ECONNRESET", "UND_ERR_SOCKET"].includes(code),
      `expected 413 or a severed upload, got: ${err?.cause?.message ?? err}`,
    );
    outcome = `upload severed (${code})`;
  }

  const health = await raw("/healthz");
  assert.equal(health.status, 200, `server unhealthy after refusing upload (${outcome})`);
}

function connect() {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
  });
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
  return { transport, client, connected: client.connect(transport) };
}

before(async () => {
  libredesk = await startMockLibredesk();
  const port = await freePort();
  endpoint = `http://127.0.0.1:${port}/mcp`;
  baseEnv = {
    LIBREDESK_URL: libredesk.url,
    LIBREDESK_API_KEY: "ak_test",
    LIBREDESK_API_SECRET: "as_test",
    LIBREDESK_TRANSPORT: "http",
    LIBREDESK_HTTP_PORT: String(port),
    LIBREDESK_HTTP_TOKEN: TOKEN,
  };
  server = spawnServer(baseEnv);
  await waitFor(() => server.stderr.includes("listening on"));
});

after(async () => {
  server?.child.kill("SIGKILL");
  await libredesk?.close();
});

describe("http startup validation", () => {
  it("refuses to expose an unauthenticated endpoint", async () => {
    const { code, stderr } = await startupFailure({ ...baseEnv, LIBREDESK_HTTP_TOKEN: "" });
    assert.equal(code, 1);
    assert.match(stderr, /requires LIBREDESK_HTTP_TOKEN/);
  });

  it("rejects a weak token", async () => {
    const { code, stderr } = await startupFailure({ ...baseEnv, LIBREDESK_HTTP_TOKEN: "short" });
    assert.equal(code, 1);
    assert.match(stderr, /at least 24 characters/);
  });

  it("rejects an unknown transport", async () => {
    const { code, stderr } = await startupFailure({ ...baseEnv, LIBREDESK_TRANSPORT: "sse" });
    assert.equal(code, 1);
    assert.match(stderr, /must be "stdio" or "http"/);
  });
});

describe("bearer authentication", () => {
  it("rejects a request with no Authorization header", async () => {
    const res = await raw("/mcp", { method: "POST", headers: JSON_HEADERS, body: INITIALIZE });
    assert.equal(res.status, 401);
    assert.match(res.wwwAuthenticate ?? "", /Bearer realm/);
  });

  it("rejects a wrong token of identical length", async () => {
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${"x".repeat(48)}` },
      body: INITIALIZE,
    });
    assert.equal(res.status, 401);
  });

  it("rejects a token that merely starts with the right value", async () => {
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}x` },
      body: INITIALIZE,
    });
    assert.equal(res.status, 401);
  });

  it("does not backtrack on a header padded with spaces", async () => {
    // Regression: `Bearer +(.+)` backtracked polynomially on input like this.
    const started = Date.now();
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${" ".repeat(50000)}` },
      body: INITIALIZE,
    });
    assert.equal(res.status, 401);
    assert.ok(Date.now() - started < 2000, "auth check should not be super-linear");
  });

  it("accepts a token padded with extra spaces after the scheme", async () => {
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer    ${TOKEN}` },
      body: INITIALIZE,
    });
    assert.notEqual(res.status, 401);
  });

  it("rejects a non-Bearer scheme", async () => {
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Basic ${TOKEN}` },
      body: INITIALIZE,
    });
    assert.equal(res.status, 401);
  });
});

describe("routing and request guards", () => {
  it("404s an unknown path", async () => {
    const res = await raw("/", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` },
      body: INITIALIZE,
    });
    assert.equal(res.status, 404);
  });

  it("serves /healthz without auth and reveals nothing", async () => {
    const res = await raw("/healthz");
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { status: "ok" });
  });

  it("rejects an oversized body with a declared Content-Length", async () => {
    const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { pad: "x".repeat(5 * 1024 * 1024) } });
    await assertUploadRefused(huge);
  });

  it("caps a chunked body that declares no Content-Length", async () => {
    // Regression: the guard only read Content-Length, so chunked transfer bypassed it.
    const oversized = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 12; i++) controller.enqueue(new TextEncoder().encode("x".repeat(512 * 1024)));
        controller.close();
      },
    });
    await assertUploadRefused(oversized, { duplex: "half" });
  });

  it("400s a body that is not valid JSON", async () => {
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` },
      body: "{not json",
    });
    assert.equal(res.status, 400);
  });

  it("404s an unknown session id", async () => {
    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}`, "Mcp-Session-Id": "00000000-0000-0000-0000-000000000000" },
      body: INITIALIZE,
    });
    assert.equal(res.status, 404);
  });

  it("400s a GET without a session id", async () => {
    const res = await raw("/mcp", {
      method: "GET",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 400);
  });
});

describe("mcp session over streamable http", () => {
  let transport;
  let client;

  before(async () => {
    const session = connect();
    transport = session.transport;
    client = session.client;
    await session.connected;
  });
  after(async () => {
    await transport?.terminateSession();
  });

  it("completes the initialize handshake and assigns a session id", () => {
    assert.ok(transport.sessionId);
  });

  it("lists the full tool set with closed schemas", async () => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, TOTAL_TOOLS);
    assert.ok(tools.every((t) => t.inputSchema.additionalProperties === false));
  });

  it("proxies a tool call through to Libredesk", async () => {
    libredesk.requests.length = 0;
    const res = await client.callTool({ name: "get_team", arguments: { id: "42" } });
    assert.ok(libredesk.requests.some((r) => r.url.includes("/teams/42")));
    assert.match(res.content[0].text, /HTTP 200/);
  });

  it("still blocks undeclared parameters over http", async () => {
    const res = await client.callTool({ name: "update_team", arguments: { id: "1", name: "x", is_admin: true } });
    assert.ok(res.isError);
    assert.match(res.content[0].text, /Unknown parameter/);
  });

  it("still blocks arbitrary file reads over http", async () => {
    const res = await client.callTool({ name: "media_upload", arguments: { files: "/etc/passwd" } });
    assert.ok(res.isError);
    assert.match(res.content[0].text, /uploads are disabled/i);
  });
});

describe("session lifecycle", () => {
  it("isolates concurrent sessions and terminates them independently", async () => {
    const a = connect();
    await a.connected;
    const b = connect();
    await b.connected;

    assert.ok(a.transport.sessionId);
    assert.ok(b.transport.sessionId);
    assert.notEqual(a.transport.sessionId, b.transport.sessionId);

    const closedId = a.transport.sessionId;
    await a.transport.terminateSession();
    await waitFor(() => server.stderr.includes(`session closed ${closedId}`));

    const res = await raw("/mcp", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}`, "Mcp-Session-Id": closedId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    assert.equal(res.status, 404);

    const { tools } = await b.client.listTools();
    assert.equal(tools.length, TOTAL_TOOLS);
    await b.transport.terminateSession();
  });
});

describe("secret hygiene and shutdown", () => {
  it("keeps secrets out of the logs", () => {
    // Positive control first: without it these assertions would pass vacuously
    // if stderr capture ever broke.
    assert.match(server.stderr, /listening on/);
    assert.ok(!server.stderr.includes(TOKEN));
    assert.ok(!server.stderr.includes("as_test"));
  });

  it("shuts down cleanly on SIGTERM", async () => {
    const port = await freePort();
    const instance = spawnServer({ ...baseEnv, LIBREDESK_HTTP_PORT: String(port) });
    await waitFor(() => instance.stderr.includes("listening on"));

    const exited = new Promise((resolve) => instance.child.on("exit", resolve));
    instance.child.kill("SIGTERM");
    assert.equal(await exited, 0);
    assert.match(instance.stderr, /shutting down/);
  });
});
