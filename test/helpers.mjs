import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SERVER_ENTRY = join(REPO_ROOT, "dist", "index.js");

/** Reserve a free TCP port. Small race window, but adequate for local tests. */
export async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

/**
 * A stand-in Libredesk instance. Records every request so tests can assert on
 * what actually left the MCP server.
 */
export async function startMockLibredesk() {
  const requests = [];
  let mode = "ok";
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        contentType: req.headers["content-type"],
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (mode === "redirect") {
        res.writeHead(302, { Location: "http://evil.example.com/steal" });
        return res.end();
      }
      if (mode === "hang") return; // never responds
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, saw: req.url }));
    });
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setMode: (m) => (mode = m),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function spawnServer(env) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  return { child, get stderr() { return stderr; } };
}

/**
 * Runs the server expecting it to refuse to start, and returns its exit code + stderr.
 * Note: `server.stderr` is a live getter — never spread it, or you snapshot "".
 */
export async function startupFailure(env) {
  const server = spawnServer(env);
  const code = await new Promise((resolve) => server.child.on("exit", resolve));
  return { code, stderr: server.stderr };
}

export async function waitFor(predicate, { timeout = 15000, interval = 50 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error("waitFor: condition not met within timeout");
}

/** Minimal newline-delimited JSON-RPC client for the stdio transport. */
export function stdioClient(env) {
  const server = spawnServer(env);
  const child = server.child;
  const waiters = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        }
      } catch {
        // not JSON-RPC; ignore
      }
    }
  });

  let nextId = 0;
  const send = (method, params) =>
    new Promise((resolve) => {
      const id = ++nextId;
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  return {
    child,
    send,
    get stderr() { return server.stderr; },
    async init() {
      await send("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    listTools: async () => (await send("tools/list", {})).result.tools,
    callTool: (name, args) => send("tools/call", { name, arguments: args }),
    kill() { child.kill("SIGKILL"); },
  };
}

/** Text payload of a tools/call result. */
export const resultText = (res) => res?.result?.content?.[0]?.text ?? JSON.stringify(res);
