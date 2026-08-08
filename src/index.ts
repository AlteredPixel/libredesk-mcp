#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";

type JsonSchema = Record<string, unknown>;

interface OpenAPIParameter {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required?: boolean;
  description?: string;
  schema?: JsonSchema;
}

interface OpenAPIOperation {
  operationId: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: OpenAPIParameter[];
  requestBody?: {
    required?: boolean;
    description?: string;
    content?: Record<string, { schema?: JsonSchema }>;
  };
}

interface OpenAPISpec {
  paths: Record<string, Record<string, OpenAPIOperation>>;
  components?: { schemas?: Record<string, JsonSchema> };
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  method: string;
  path: string;
  pathParams: string[];
  queryParams: { name: string; required: boolean }[];
  hasBody: boolean;
  bodyContentType: string | null;
  isMultipart: boolean;
  /** Input property name -> wire field name, for every field declared by the spec. */
  bodyFields: Map<string, string>;
  /** Wire field names the spec marks as `format: binary` (uploaded from a local file). */
  binaryWireFields: Set<string>;
  /** True when the body schema is not a plain object, so it is passed through as `body`. */
  freeFormBody: boolean;
  isWrite: boolean;
}

interface HttpConfig {
  host: string;
  port: number;
  path: string;
  token: string;
  maxBodyBytes: number;
}

interface Config {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  timeoutMs: number;
  maxUploadBytes: number;
  uploadRoots: string[];
  readOnly: boolean;
  allow: Set<string> | null;
  deny: Set<string>;
  transport: "stdio" | "http";
  http: HttpConfig | null;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const DEFAULT_HTTP_PORT = 9100;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const MIN_HTTP_TOKEN_LENGTH = 24;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer; got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parseListEnv(name: string): string[] {
  return (process.env[name] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadConfig(): Config {
  const rawUrl = (process.env.LIBREDESK_URL || "").trim().replace(/\/+$/, "");
  if (!rawUrl) {
    throw new Error("LIBREDESK_URL is not set. Example: http://localhost:9000");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`LIBREDESK_URL is not a valid URL: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`LIBREDESK_URL must use http:// or https://; got ${parsed.protocol}//`);
  }
  if (parsed.protocol === "http:" && !LOOPBACK.has(parsed.hostname)) {
    console.error(
      `[libredesk-mcp] WARNING: LIBREDESK_URL uses plaintext http:// to a remote host (${parsed.hostname}). ` +
        "Your API key and secret will travel unencrypted. Use https:// in production.",
    );
  }

  const apiKey = process.env.LIBREDESK_API_KEY || "";
  const apiSecret = process.env.LIBREDESK_API_SECRET || "";
  if (!apiKey || !apiSecret) {
    throw new Error("LIBREDESK_API_KEY and LIBREDESK_API_SECRET must both be set.");
  }

  // Uploads read files off the local disk, so they are opt-in and confined to
  // explicitly allowlisted directories. Unset => uploads disabled entirely.
  const uploadRoots: string[] = [];
  for (const entry of (process.env.LIBREDESK_UPLOAD_ROOT || "").split(delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!isAbsolute(trimmed)) {
      throw new Error(`LIBREDESK_UPLOAD_ROOT entries must be absolute paths; got ${JSON.stringify(trimmed)}`);
    }
    try {
      uploadRoots.push(realpathSync(trimmed));
    } catch {
      throw new Error(`LIBREDESK_UPLOAD_ROOT entry does not exist: ${trimmed}`);
    }
  }

  const transportRaw = (process.env.LIBREDESK_TRANSPORT || "stdio").trim().toLowerCase();
  if (transportRaw !== "stdio" && transportRaw !== "http") {
    throw new Error(`LIBREDESK_TRANSPORT must be "stdio" or "http"; got ${JSON.stringify(transportRaw)}`);
  }
  const transport: "stdio" | "http" = transportRaw;

  return {
    baseUrl: rawUrl,
    apiKey,
    apiSecret,
    timeoutMs: parseIntEnv("LIBREDESK_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    maxUploadBytes: parseIntEnv("LIBREDESK_MAX_UPLOAD_BYTES", DEFAULT_MAX_UPLOAD_BYTES),
    uploadRoots,
    readOnly: /^(1|true|yes)$/i.test(process.env.LIBREDESK_READONLY || ""),
    // Presence, not truthiness: LIBREDESK_TOOLS_ALLOW="" must mean "allow nothing",
    // never fall back to exposing every tool.
    allow:
      process.env.LIBREDESK_TOOLS_ALLOW !== undefined
        ? new Set(parseListEnv("LIBREDESK_TOOLS_ALLOW"))
        : null,
    deny: new Set(parseListEnv("LIBREDESK_TOOLS_DENY")),
    transport,
    http: transport === "http" ? loadHttpConfig() : null,
  };
}

function loadHttpConfig(): HttpConfig {
  const host = (process.env.LIBREDESK_HTTP_HOST || "127.0.0.1").trim();
  const port = parseIntEnv("LIBREDESK_HTTP_PORT", DEFAULT_HTTP_PORT);
  if (port > 65535) throw new Error(`LIBREDESK_HTTP_PORT must be <= 65535; got ${port}`);

  let path = (process.env.LIBREDESK_HTTP_PATH || "/mcp").trim();
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1 && path.endsWith("/")) path = path.replace(/\/+$/, "");

  // This endpoint drives an authenticated helpdesk connection and can read local
  // files, so it is never exposed without a shared secret.
  const token = process.env.LIBREDESK_HTTP_TOKEN || "";
  if (!token) {
    throw new Error(
      "LIBREDESK_TRANSPORT=http requires LIBREDESK_HTTP_TOKEN — the MCP endpoint must not be unauthenticated. " +
        "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }
  if (token.length < MIN_HTTP_TOKEN_LENGTH) {
    throw new Error(
      `LIBREDESK_HTTP_TOKEN must be at least ${MIN_HTTP_TOKEN_LENGTH} characters; got ${token.length}.`,
    );
  }

  // No Host/Origin allowlist by design: this endpoint is expected to sit on a
  // private network boundary (e.g. Tailscale), with the bearer token as the
  // application-layer control. Add a reverse proxy if you need origin policy.
  if (host === "0.0.0.0" || host === "::") {
    console.error(
      `[libredesk-mcp] WARNING: binding to ${host} listens on every interface. ` +
        "Make sure only your private network can reach this port.",
    );
  }

  return {
    host,
    port,
    path,
    token,
    maxBodyBytes: parseIntEnv("LIBREDESK_HTTP_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES),
  };
}

function loadSpec(): OpenAPISpec {
  const candidates = [
    join(__dirname, "openapi.json"),
    join(__dirname, "..", "src", "openapi.json"),
  ];
  for (const p of candidates) {
    try {
      const raw = readFileSync(p, "utf-8");
      return JSON.parse(raw) as OpenAPISpec;
    } catch {
      // try next
    }
  }
  throw new Error("Unable to locate bundled openapi.json");
}

function resolveRef(spec: OpenAPISpec, ref: string): JsonSchema {
  if (!ref.startsWith("#/")) return {};
  const segments = ref.slice(2).split("/");
  let current: unknown = spec;
  for (const seg of segments) {
    if (current && typeof current === "object" && Object.prototype.hasOwnProperty.call(current, seg)) {
      current = (current as Record<string, unknown>)[seg];
    } else {
      return {};
    }
  }
  return (current as JsonSchema) ?? {};
}

function dereference(spec: OpenAPISpec, schema: JsonSchema, seen = new Set<string>()): JsonSchema {
  if (!schema || typeof schema !== "object") return schema;
  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return {};
    seen.add(schema.$ref);
    return dereference(spec, resolveRef(spec, schema.$ref), seen);
  }
  const out: JsonSchema = {};
  for (const [k, v] of Object.entries(schema)) {
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" ? dereference(spec, item as JsonSchema, new Set(seen)) : item,
      );
    } else if (v && typeof v === "object") {
      out[k] = dereference(spec, v as JsonSchema, new Set(seen));
    } else {
      out[k] = v;
    }
  }
  return out;
}

// MCP tool names must be <= 64 chars, alphanumeric+underscore+hyphen.
function toolNameFromOperationId(operationId: string): string {
  let s = operationId.replace(/^handle/, "");
  s = s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  s = s.replace(/[^a-z0-9_]/g, "_");
  if (s.length > 60) s = s.slice(0, 60);
  return s || operationId;
}

function buildTools(spec: OpenAPISpec): ToolDef[] {
  const tools: ToolDef[] = [];
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const lower = method.toLowerCase();
      if (!["get", "post", "put", "patch", "delete"].includes(lower)) continue;

      const name = toolNameFromOperationId(op.operationId);
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      const pathParams: string[] = [];
      const queryParams: { name: string; required: boolean }[] = [];
      const has = (k: string) => Object.prototype.hasOwnProperty.call(properties, k);

      for (const param of op.parameters || []) {
        const schema = param.schema ? dereference(spec, param.schema) : { type: "string" };
        const desc = [param.description, `(${param.in} parameter)`].filter(Boolean).join(" ");
        properties[param.name] = { ...schema, description: desc };
        if (param.in === "path") {
          pathParams.push(param.name);
          required.push(param.name);
        } else if (param.in === "query") {
          queryParams.push({ name: param.name, required: !!param.required });
          if (param.required) required.push(param.name);
        }
      }

      let hasBody = false;
      let bodyContentType: string | null = null;
      let isMultipart = false;
      let freeFormBody = false;
      const bodyFields = new Map<string, string>();
      const binaryWireFields = new Set<string>();

      if (op.requestBody?.content) {
        // Prefer application/json, otherwise multipart, otherwise whatever comes first.
        const entries = Object.entries(op.requestBody.content);
        const pick =
          entries.find(([ct]) => ct === "application/json") ||
          entries.find(([ct]) => ct === "multipart/form-data") ||
          entries[0];
        if (pick && pick[1]?.schema) {
          hasBody = true;
          bodyContentType = pick[0];
          isMultipart = pick[0] === "multipart/form-data";
          const resolved = dereference(spec, pick[1].schema);
          if (resolved.type === "object" && resolved.properties) {
            const bodyProps = resolved.properties as Record<string, JsonSchema>;
            const bodyRequired = (resolved.required as string[] | undefined) || [];
            for (const [wireKey, bv] of Object.entries(bodyProps)) {
              const fieldSchema = bv as JsonSchema;
              const isBinary = fieldSchema.format === "binary";
              if (isBinary) binaryWireFields.add(wireKey);
              const annotated: JsonSchema = isBinary
                ? {
                    type: "string",
                    description: `(body, file) ${fieldSchema.description || ""} — absolute path to a local file inside an allowlisted upload root; its contents are uploaded.`,
                  }
                : { ...fieldSchema, description: `(body) ${fieldSchema.description || ""}` };
              // Disambiguate against a path/query parameter of the same name.
              const inputKey = has(wireKey) ? `body_${wireKey}` : wireKey;
              properties[inputKey] = annotated;
              bodyFields.set(inputKey, wireKey);
              if (op.requestBody.required && bodyRequired.includes(wireKey)) required.push(inputKey);
            }
          } else {
            freeFormBody = true;
            properties["body"] = { ...resolved, description: "Request body" };
            if (op.requestBody.required) required.push("body");
          }
        }
      }

      const description = [
        op.summary || op.operationId,
        op.description,
        `${method.toUpperCase()} ${path}`,
        op.tags?.length ? `Tags: ${op.tags.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      tools.push({
        name,
        description,
        inputSchema: {
          type: "object",
          properties,
          required: [...new Set(required)],
          additionalProperties: false,
        },
        method: lower,
        path,
        pathParams,
        queryParams,
        hasBody,
        bodyContentType,
        isMultipart,
        bodyFields,
        binaryWireFields,
        freeFormBody,
        isWrite: lower !== "get",
      });
    }
  }
  return tools;
}

function selectTools(all: ToolDef[], cfg: Config): ToolDef[] {
  // A misspelled name in the allow/deny list would silently grant access to a
  // tool the operator believes is blocked, so unknown names are fatal.
  const known = new Set(all.map((t) => t.name));
  for (const [envVar, names] of [
    ["LIBREDESK_TOOLS_ALLOW", cfg.allow ? [...cfg.allow] : []],
    ["LIBREDESK_TOOLS_DENY", [...cfg.deny]],
  ] as const) {
    const unknown = names.filter((n) => !known.has(n));
    if (unknown.length > 0) {
      throw new Error(
        `${envVar} names unknown tool(s): ${unknown.join(", ")}. ` +
          `Run with LIBREDESK_TOOLS_ALLOW unset to see valid names, e.g. ${[...known].sort().slice(0, 3).join(", ")}, ...`,
      );
    }
  }

  return all.filter((t) => {
    if (cfg.readOnly && t.isWrite) return false;
    if (cfg.deny.has(t.name)) return false;
    if (cfg.allow && !cfg.allow.has(t.name)) return false;
    return true;
  });
}

function authHeader(cfg: Config): string {
  // Libredesk supports either:
  //   Authorization: token <api_key>:<api_secret>
  //   Authorization: Basic base64(<api_key>:<api_secret>)
  // We use token auth; it's the documented preferred form.
  return `token ${cfg.apiKey}:${cfg.apiSecret}`;
}

/**
 * Reads a file for a multipart upload, confined to the configured allowlist.
 * Symlinks are resolved before the prefix check so they cannot escape a root.
 */
function readUploadFile(cfg: Config, rawPath: unknown, field: string): { data: Buffer; name: string } {
  if (typeof rawPath !== "string" || !rawPath) {
    throw new Error(`Binary field '${field}' must be a non-empty string file path.`);
  }
  if (cfg.uploadRoots.length === 0) {
    throw new Error(
      `File uploads are disabled: LIBREDESK_UPLOAD_ROOT is not set, so '${field}' cannot be read from disk. ` +
        "Set it to the absolute directory holding files you allow this server to upload.",
    );
  }
  if (!isAbsolute(rawPath)) {
    throw new Error(`Binary field '${field}' must be an absolute path; got ${JSON.stringify(rawPath)}`);
  }

  let real: string;
  try {
    real = realpathSync(rawPath);
  } catch {
    throw new Error(`Binary field '${field}': file not found or unreadable: ${rawPath}`);
  }

  const inRoot = cfg.uploadRoots.some((root) => real === root || real.startsWith(root + sep));
  if (!inRoot) {
    throw new Error(
      `Binary field '${field}': ${rawPath} resolves outside the allowed upload roots ` +
        `(${cfg.uploadRoots.join(", ")}) and was refused.`,
    );
  }

  const st = statSync(real);
  if (!st.isFile()) {
    throw new Error(`Binary field '${field}': ${rawPath} is not a regular file.`);
  }
  if (st.size > cfg.maxUploadBytes) {
    throw new Error(
      `Binary field '${field}': ${rawPath} is ${st.size} bytes, over the ${cfg.maxUploadBytes}-byte limit ` +
        "(raise LIBREDESK_MAX_UPLOAD_BYTES if intended).",
    );
  }
  return { data: readFileSync(real), name: basename(real) };
}

/**
 * Maps caller arguments onto the wire fields declared by the spec.
 * Anything undeclared is rejected rather than forwarded, so callers cannot
 * smuggle extra fields (roles, flags, ownership) into a write request.
 */
function collectBody(tool: ToolDef, args: Record<string, unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [inputKey, wireKey] of tool.bodyFields) {
    const v = args[inputKey];
    if (v !== undefined && v !== null) out.set(wireKey, v);
  }

  // Also accept a nested `body` object, validated against the same declared fields.
  const nested = args.body;
  if (nested !== undefined && nested !== null) {
    if (typeof nested !== "object" || Array.isArray(nested)) {
      throw new Error("`body` must be an object.");
    }
    const allowed = new Set(tool.bodyFields.values());
    for (const [k, v] of Object.entries(nested as Record<string, unknown>)) {
      if (!allowed.has(k)) {
        throw new Error(
          `Unknown body field '${k}' for tool '${tool.name}'. Allowed: ${[...allowed].sort().join(", ") || "(none)"}`,
        );
      }
      if (v !== undefined && v !== null) out.set(k, v);
    }
  }
  return out;
}

function validateArgs(tool: ToolDef, args: Record<string, unknown>): void {
  const allowed = new Set<string>([
    ...tool.pathParams,
    ...tool.queryParams.map((q) => q.name),
    ...tool.bodyFields.keys(),
  ]);
  if (tool.freeFormBody) allowed.add("body");
  else if (tool.bodyFields.size > 0) allowed.add("body");

  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown parameter(s) for tool '${tool.name}': ${unknown.join(", ")}. ` +
        `Allowed: ${[...allowed].sort().join(", ") || "(none)"}`,
    );
  }
}

async function callOperation(cfg: Config, tool: ToolDef, args: Record<string, unknown>): Promise<string> {
  validateArgs(tool, args);

  let url = `${cfg.baseUrl}${tool.path}`;
  for (const p of tool.pathParams) {
    const v = args[p];
    if (v === undefined || v === null || v === "") {
      throw new Error(`Missing required path parameter: ${p}`);
    }
    // encodeURIComponent escapes / ? # : @ % & $, so a path param cannot break
    // out of its segment, traverse, or redirect the request to another host.
    url = url.replace(`{${p}}`, encodeURIComponent(String(v)));
  }

  const qs = new URLSearchParams();
  for (const q of tool.queryParams) {
    const v = args[q.name];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (const item of v) qs.append(q.name, String(item));
    } else {
      qs.append(q.name, String(v));
    }
  }
  const qsStr = qs.toString();
  if (qsStr) url += (url.includes("?") ? "&" : "?") + qsStr;

  const headers: Record<string, string> = {
    Authorization: authHeader(cfg),
    Accept: "application/json",
  };

  let body: BodyInit | undefined;
  if (tool.hasBody) {
    if (tool.freeFormBody) {
      if (args.body !== undefined && args.body !== null) {
        body = JSON.stringify(args.body);
        headers["Content-Type"] = tool.bodyContentType || "application/json";
      }
    } else if (tool.isMultipart) {
      const form = new FormData();
      for (const [wireKey, value] of collectBody(tool, args)) {
        if (tool.binaryWireFields.has(wireKey)) {
          const file = readUploadFile(cfg, value, wireKey);
          form.append(wireKey, new Blob([new Uint8Array(file.data)]), file.name);
        } else if (Array.isArray(value)) {
          for (const v of value) form.append(wireKey, typeof v === "object" ? JSON.stringify(v) : String(v));
        } else if (typeof value === "object") {
          form.append(wireKey, JSON.stringify(value));
        } else {
          form.append(wireKey, String(value));
        }
      }
      body = form;
      // Do NOT set Content-Type — fetch/undici will add it with the proper boundary.
    } else {
      const fields = collectBody(tool, args);
      if (fields.size > 0) {
        body = JSON.stringify(Object.fromEntries(fields));
        headers["Content-Type"] = tool.bodyContentType || "application/json";
      }
    }
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: tool.method.toUpperCase(),
      headers,
      body,
      // Never follow a redirect: it could send this request (and its payload) to
      // a host other than LIBREDESK_URL.
      redirect: "manual",
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error(`Request to ${url} timed out after ${cfg.timeoutMs}ms.`);
    }
    throw err;
  }

  const meta = `HTTP ${res.status} ${res.statusText} — ${tool.method.toUpperCase()} ${url}`;

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location") || "(none)";
    // Discard the unread body, otherwise the socket stays tied up.
    await res.body?.cancel();
    return `${meta}\n\nRefused to follow redirect to ${location}. Point LIBREDESK_URL at the final address instead.`;
  }

  const text = await res.text();
  if (!res.ok) {
    return `${meta}\n\n${text}`;
  }
  try {
    const parsed = JSON.parse(text);
    return `${meta}\n\n${JSON.stringify(parsed, null, 2)}`;
  } catch {
    return `${meta}\n\n${text}`;
  }
}

function buildMcpServer(cfg: Config, tools: ToolDef[], allTools: ToolDef[]): Server {
  const byName = new Map(tools.map((t) => [t.name, t]));

  const server = new Server(
    { name: "libredesk-mcp", version: "0.3.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = byName.get(req.params.name);
    if (!tool) {
      const hidden = allTools.some((t) => t.name === req.params.name);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: hidden
              ? `Tool '${req.params.name}' is disabled by this server's policy (LIBREDESK_READONLY / LIBREDESK_TOOLS_ALLOW / LIBREDESK_TOOLS_DENY).`
              : `Unknown tool: ${req.params.name}`,
          },
        ],
      };
    }
    try {
      const result = await callOperation(cfg, tool, (req.params.arguments || {}) as Record<string, unknown>);
      return { content: [{ type: "text", text: result }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: "text", text: msg }] };
    }
  });

  return server;
}

const BEARER_SCHEME = "bearer ";

/**
 * Constant-time bearer token comparison, so the token cannot be recovered by timing.
 * Parsed with plain string slicing rather than a regex: matching `Bearer +(.+)` against
 * an attacker-supplied header backtracks polynomially on long runs of spaces.
 */
function isAuthorized(req: IncomingMessage, token: string): boolean {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return false;
  const header = raw.trim();
  if (header.length <= BEARER_SCHEME.length) return false;
  if (header.slice(0, BEARER_SCHEME.length).toLowerCase() !== BEARER_SCHEME) return false;

  const given = Buffer.from(header.slice(BEARER_SCHEME.length).trimStart(), "utf8");
  const expected = Buffer.from(token, "utf8");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

/**
 * Rejects a request before its body has been consumed. The inbound stream is
 * drained and keep-alive disabled, otherwise a client still uploading would
 * stall the socket after we have already replied.
 */
function rpcError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
) {
  req.resume();
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, { Connection: "close", ...headers });
}

class BodyTooLargeError extends Error {}
class MalformedBodyError extends Error {}

/**
 * Reads and parses a request body, aborting once `limit` bytes have arrived.
 * Counting as we read is what actually enforces the cap: `Content-Length` alone
 * is advisory and absent entirely under chunked transfer encoding.
 */
async function readCappedJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new BodyTooLargeError();
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new MalformedBodyError();
  }
}

async function startHttpTransport(cfg: Config, tools: ToolDef[], allTools: ToolDef[]): Promise<void> {
  const http = cfg.http!;
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://placeholder");

    // Unauthenticated liveness probe; deliberately reveals nothing.
    if (url.pathname === "/healthz" && req.method === "GET") {
      return sendJson(res, 200, { status: "ok" });
    }
    if (url.pathname !== http.path) {
      return rpcError(req, res, 404, -32601, "Not found");
    }
    if (!isAuthorized(req, http.token)) {
      return rpcError(req, res, 401, -32001, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="libredesk-mcp"' });
    }

    // Cheap pre-check when the client declares its size; the streaming cap below
    // is what enforces the limit for chunked or mis-declared bodies.
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > http.maxBodyBytes) {
      return rpcError(req, res, 413, -32600, `Request body exceeds ${http.maxBodyBytes} bytes`);
    }

    let parsedBody: unknown;
    if (req.method === "POST") {
      try {
        parsedBody = await readCappedJsonBody(req, http.maxBodyBytes);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          return rpcError(req, res, 413, -32600, `Request body exceeds ${http.maxBodyBytes} bytes`);
        }
        if (err instanceof MalformedBodyError) {
          return rpcError(req, res, 400, -32700, "Parse error: request body is not valid JSON");
        }
        throw err;
      }
    }

    try {
      const sessionId = req.headers["mcp-session-id"];
      if (typeof sessionId === "string" && sessions.has(sessionId)) {
        return await sessions.get(sessionId)!.handleRequest(req, res, parsedBody);
      }
      if (sessionId !== undefined) {
        return rpcError(req, res, 404, -32001, "Unknown or expired session");
      }
      if (req.method !== "POST") {
        return rpcError(req, res, 400, -32600, "Missing Mcp-Session-Id header; initialize with POST first");
      }

      // New session: each gets its own Server + transport pair.
      let transport: StreamableHTTPServerTransport;
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
          console.error(`[libredesk-mcp] session opened ${id} (${sessions.size} active)`);
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
          console.error(`[libredesk-mcp] session closed ${id} (${sessions.size} active)`);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await buildMcpServer(cfg, tools, allTools).connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      console.error("[libredesk-mcp] request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) rpcError(req, res, 500, -32603, "Internal server error");
      else res.end();
    }
  });

  httpServer.headersTimeout = 20_000;
  httpServer.requestTimeout = 0; // streams are long-lived by design

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(http.port, http.host, resolve);
  });

  const shutdown = () => {
    console.error("[libredesk-mcp] shutting down");
    for (const t of sessions.values()) void t.close();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.error(`[libredesk-mcp] listening on http://${http.host}:${http.port}${http.path} (bearer auth required)`);
}

async function main() {
  const cfg = loadConfig();
  const spec = loadSpec();
  const allTools = buildTools(spec);
  const tools = selectTools(allTools, cfg);

  const policy = [
    cfg.readOnly ? "read-only" : `${tools.filter((t) => t.isWrite).length} write`,
    cfg.allow ? "allowlisted" : null,
    cfg.deny.size ? `${cfg.deny.size} denied` : null,
    cfg.uploadRoots.length ? `uploads from ${cfg.uploadRoots.join(", ")}` : "uploads disabled",
  ]
    .filter(Boolean)
    .join(", ");
  console.error(
    `[libredesk-mcp] ${tools.length}/${allTools.length} tools against ${cfg.baseUrl} (${policy})`,
  );
  if (tools.length === 0) {
    console.error(
      "[libredesk-mcp] WARNING: no tools are exposed — check LIBREDESK_READONLY / " +
        "LIBREDESK_TOOLS_ALLOW / LIBREDESK_TOOLS_DENY. An empty LIBREDESK_TOOLS_ALLOW allows nothing.",
    );
  }

  if (cfg.transport === "http") {
    await startHttpTransport(cfg, tools, allTools);
  } else {
    await buildMcpServer(cfg, tools, allTools).connect(new StdioServerTransport());
    console.error("[libredesk-mcp] ready on stdio");
  }
}

main().catch((err) => {
  console.error("[libredesk-mcp] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
