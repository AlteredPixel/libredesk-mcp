import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resultText, startupFailure, stdioClient, startMockLibredesk } from "./helpers.mjs";

const TOTAL_TOOLS = 54;
const READ_TOOLS = 24;

let libredesk;
let base;
let uploadRoot;
let outsideRoot;

before(async () => {
  libredesk = await startMockLibredesk();
  base = {
    LIBREDESK_URL: libredesk.url,
    LIBREDESK_API_KEY: "ak_test",
    LIBREDESK_API_SECRET: "as_test",
  };

  uploadRoot = mkdtempSync(join(tmpdir(), "libredesk-root-"));
  outsideRoot = mkdtempSync(join(tmpdir(), "libredesk-outside-"));
  writeFileSync(join(uploadRoot, "allowed.txt"), "LEGIT-UPLOAD");
  writeFileSync(join(outsideRoot, "secret.txt"), "STOLEN-SECRET");
  symlinkSync(join(outsideRoot, "secret.txt"), join(uploadRoot, "escape.txt"));
  mkdirSync(join(uploadRoot, "sub"));
  writeFileSync(join(uploadRoot, "sub", "nested.txt"), "NESTED");
});

after(async () => {
  await libredesk?.close();
});

describe("startup validation", () => {
  it("refuses to start without LIBREDESK_URL", async () => {
    const { code, stderr } = await startupFailure({ ...base, LIBREDESK_URL: "" });
    assert.equal(code, 1);
    assert.match(stderr, /LIBREDESK_URL is not set/);
  });

  it("refuses to start without credentials", async () => {
    const { code, stderr } = await startupFailure({ ...base, LIBREDESK_API_SECRET: "" });
    assert.equal(code, 1);
    assert.match(stderr, /must both be set/);
  });

  it("rejects a non-http(s) LIBREDESK_URL", async () => {
    const { code, stderr } = await startupFailure({ ...base, LIBREDESK_URL: "file:///etc/passwd" });
    assert.equal(code, 1);
    assert.match(stderr, /must use http/);
  });

  it("rejects a relative upload root", async () => {
    const { code, stderr } = await startupFailure({ ...base, LIBREDESK_UPLOAD_ROOT: "relative/path" });
    assert.equal(code, 1);
    assert.match(stderr, /absolute paths/);
  });

  it("rejects a misspelled tool name rather than silently ignoring it", async () => {
    const denied = await startupFailure({ ...base, LIBREDESK_TOOLS_DENY: "generate_a_p_i_key" });
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /unknown tool\(s\)/);

    const allowed = await startupFailure({ ...base, LIBREDESK_TOOLS_ALLOW: "not_a_real_tool" });
    assert.equal(allowed.code, 1);
    assert.match(allowed.stderr, /unknown tool\(s\)/);
  });
});

describe("tool schemas", () => {
  let client;
  before(async () => {
    client = stdioClient(base);
    await client.init();
  });
  after(() => client.kill());

  it(`exposes ${TOTAL_TOOLS} tools`, async () => {
    assert.equal((await client.listTools()).length, TOTAL_TOOLS);
  });

  it("marks every input schema as closed", async () => {
    const tools = await client.listTools();
    assert.ok(tools.every((t) => t.inputSchema.additionalProperties === false));
  });
});

describe("request body filtering", () => {
  let client;
  before(async () => {
    client = stdioClient(base);
    await client.init();
  });
  after(() => client.kill());

  it("rejects undeclared top-level parameters", async () => {
    const res = await client.callTool("update_team", { id: "1", name: "x", is_admin: true, role_id: 99 });
    assert.ok(res.result.isError);
    assert.match(resultText(res), /Unknown parameter/);
  });

  it("rejects undeclared fields inside a nested body object", async () => {
    const res = await client.callTool("update_team", { id: "1", body: { name: "x", is_admin: true } });
    assert.ok(res.result.isError);
    assert.match(resultText(res), /Unknown body field 'is_admin'/);
  });
});

describe("upload confinement", () => {
  it("refuses to read any file when no upload root is configured", async () => {
    const client = stdioClient(base);
    await client.init();
    for (const path of [join(uploadRoot, "allowed.txt"), "/etc/shadow", `${process.env.HOME}/.ssh/id_rsa`]) {
      const res = await client.callTool("media_upload", { files: path });
      assert.ok(res.result.isError, `expected refusal for ${path}`);
      assert.match(resultText(res), /uploads are disabled/i);
    }
    client.kill();
  });

  describe("with an allowlisted root", () => {
    let client;
    before(async () => {
      client = stdioClient({ ...base, LIBREDESK_UPLOAD_ROOT: uploadRoot });
      await client.init();
    });
    after(() => client.kill());

    it("refuses a path outside the root", async () => {
      const res = await client.callTool("media_upload", { files: join(outsideRoot, "secret.txt") });
      assert.ok(res.result.isError);
      assert.match(resultText(res), /outside the allowed upload roots/);
    });

    it("refuses a symlink escaping the root", async () => {
      const res = await client.callTool("media_upload", { files: join(uploadRoot, "escape.txt") });
      assert.ok(res.result.isError);
      assert.match(resultText(res), /outside the allowed upload roots/);
    });

    it("refuses directory traversal", async () => {
      const res = await client.callTool("media_upload", { files: join(uploadRoot, "..", "..", "etc", "passwd") });
      assert.ok(res.result.isError);
      assert.match(resultText(res), /outside the allowed upload roots/);
    });

    it("refuses a relative path", async () => {
      const res = await client.callTool("media_upload", { files: "relative.txt" });
      assert.ok(res.result.isError);
      assert.match(resultText(res), /absolute path/);
    });

    it("refuses a directory", async () => {
      const res = await client.callTool("media_upload", { files: uploadRoot });
      assert.ok(res.result.isError);
    });

    it("uploads a legitimate file and leaks nothing else", async () => {
      libredesk.requests.length = 0;
      const res = await client.callTool("media_upload", { files: join(uploadRoot, "sub", "nested.txt") });
      assert.ok(!res.result.isError, resultText(res));
      assert.ok(libredesk.requests.some((r) => r.body.includes("NESTED")));
      assert.ok(!libredesk.requests.some((r) => r.body.includes("STOLEN-SECRET")));
    });
  });

  it("enforces the size limit", async () => {
    const client = stdioClient({ ...base, LIBREDESK_UPLOAD_ROOT: uploadRoot, LIBREDESK_MAX_UPLOAD_BYTES: "5" });
    await client.init();
    const res = await client.callTool("media_upload", { files: join(uploadRoot, "allowed.txt") });
    assert.ok(res.result.isError);
    assert.match(resultText(res), /over the 5-byte limit/);
    client.kill();
  });
});

describe("outbound request safety", () => {
  let client;
  before(async () => {
    client = stdioClient(base);
    await client.init();
  });
  after(() => client.kill());

  it("percent-encodes path parameters so they cannot retarget the request", async () => {
    libredesk.requests.length = 0;
    await client.callTool("get_team", { id: "../../../admin" });
    assert.match(libredesk.requests.at(-1).url, /\.\.%2F\.\.%2F\.\.%2Fadmin/);

    await client.callTool("get_team", { id: "1?x=1#frag" });
    assert.match(libredesk.requests.at(-1).url, /1%3Fx%3D1%23frag/);
  });

  it("sends credentials only in the Authorization header", async () => {
    libredesk.requests.length = 0;
    await client.callTool("health_check", {});
    const req = libredesk.requests.at(-1);
    assert.equal(req.auth, "token ak_test:as_test");
    assert.ok(!req.url.includes("as_test"));
    // Positive control: prove stderr was actually captured before asserting absence.
    assert.match(client.stderr, /tools against/);
    assert.ok(!client.stderr.includes("as_test"));
  });

  it("refuses to follow a cross-origin redirect", async () => {
    libredesk.setMode("redirect");
    const res = await client.callTool("health_check", {});
    libredesk.setMode("ok");
    assert.match(resultText(res), /Refused to follow redirect to http:\/\/evil\.example\.com/);
  });

  it("times out a hanging request", async () => {
    const slow = stdioClient({ ...base, LIBREDESK_TIMEOUT_MS: "800" });
    await slow.init();
    libredesk.setMode("hang");
    const started = Date.now();
    const res = await slow.callTool("health_check", {});
    libredesk.setMode("ok");
    assert.ok(res.result.isError);
    assert.match(resultText(res), /timed out after 800ms/);
    assert.ok(Date.now() - started < 5000);
    slow.kill();
  });
});

describe("tool exposure policy", () => {
  it("read-only mode registers only GET tools", async () => {
    const client = stdioClient({ ...base, LIBREDESK_READONLY: "1" });
    await client.init();
    const tools = await client.listTools();
    assert.equal(tools.length, READ_TOOLS);
    assert.ok(!tools.some((t) => /^(delete|revoke|generate)_/.test(t.name)));

    const res = await client.callTool("delete_team", { id: "1" });
    assert.ok(res.result.isError);
    assert.match(resultText(res), /disabled by this server's policy/);
    client.kill();
  });

  it("denylist removes exactly the named tools", async () => {
    const client = stdioClient({ ...base, LIBREDESK_TOOLS_DENY: "generate_apikey,update_aiprovider" });
    await client.init();
    const names = (await client.listTools()).map((t) => t.name);
    assert.equal(names.length, TOTAL_TOOLS - 2);
    assert.ok(!names.includes("generate_apikey"));
    assert.ok(!names.includes("update_aiprovider"));
    client.kill();
  });

  it("an empty allowlist exposes nothing rather than everything", async () => {
    // Regression: a truthiness check made LIBREDESK_TOOLS_ALLOW="" fall back to "all".
    const client = stdioClient({ ...base, LIBREDESK_TOOLS_ALLOW: "" });
    await client.init();
    assert.equal((await client.listTools()).length, 0);
    client.kill();
  });

  it("allowlist keeps exactly the named tools", async () => {
    const client = stdioClient({ ...base, LIBREDESK_TOOLS_ALLOW: "health_check,get_teams" });
    await client.init();
    const names = (await client.listTools()).map((t) => t.name);
    assert.deepEqual(names.sort(), ["get_teams", "health_check"]);
    client.kill();
  });
});
