import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbTestDetail, ApprovedStop } from "../../src/adapty/types.js";
import { createLedger } from "../../src/gate/ledger.js";
import { createGate, type Judge } from "../../src/gate/pending.js";
import { buildApprovalApp } from "../../src/ui/approve.js";

const DETAIL: AbTestDetail = {
  abTestId: "t1",
  title: "T",
  state: "completed",
  placementTitle: "P",
  arms: [{ armId: "a1", name: "A" }],
};
const winner: Judge = async () => ({ verdict: "WINNER", winnerArmId: "a1", reasons: ["clear win"] });
const REQ = { testId: "t1", winnerArmId: "a1", metric: "arpu", rationale: "ship it" };
const PORT = 8787;
const GOOD = `http://127.0.0.1:${PORT}`;
const HOST = `127.0.0.1:${PORT}`;
const LOGIN = "l".repeat(64);
const CSRF_SECRET = "c".repeat(64);
// Set by await setup() after a real login through the app.
let COOKIE = "";
let CSRF = "";

let dir: string;
let calls: ApprovedStop[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fulcrum-ui-"));
  calls = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function setup(judge: Judge = winner, now?: () => number) {
  const ledger = createLedger(join(dir, "ledger.jsonl"));
  const cli = {
    stopTest: async (a: ApprovedStop) => {
      calls.push(a);
      return DETAIL;
    },
  };
  const gate = createGate({ cli, ledger, judge });
  const app = buildApprovalApp(gate, ledger, { port: PORT, loginCode: LOGIN, csrfSecret: CSRF_SECRET, ...(now ? { now } : {}) });
  const s = await loginSession(app);
  COOKIE = s.cookie;
  CSRF = s.csrf;
  return { gate, ledger, app };
}

async function loginSession(app: ReturnType<typeof buildApprovalApp>) {
  const res = await app.request(`/login?t=${LOGIN}`, { headers: { host: HOST } });
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const csrf = createHmac("sha256", CSRF_SECRET).update(cookie.split("=")[1] ?? "").digest("hex");
  return { cookie, csrf };
}

interface Opts {
  cookie?: string | null;
  csrf?: string | null;
  origin?: string | null;
  host?: string;
}
function post(name: string, o: Opts = {}) {
  const params = new URLSearchParams({ name });
  const csrf = o.csrf === undefined ? CSRF : o.csrf;
  if (csrf !== null) params.set("csrf", csrf);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    host: o.host ?? HOST,
  };
  const origin = o.origin === undefined ? GOOD : o.origin;
  if (origin !== null) headers["origin"] = origin;
  const cookie = o.cookie === undefined ? COOKIE : o.cookie;
  if (cookie !== null) headers["cookie"] = cookie;
  return { method: "POST", headers, body: params.toString() };
}
const get = (o: Opts = {}) => {
  const headers: Record<string, string> = { host: o.host ?? HOST };
  const cookie = o.cookie === undefined ? COOKIE : o.cookie;
  if (cookie !== null) headers["cookie"] = cookie;
  return { headers };
};

describe("approval page", () => {
  it("GET / lists a pending action with csrf field and rationale", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    const html = await (await app.request("/", get())).text();
    for (const s of [actionId, "t1", "arpu", "WINNER", "clear win", `/approve/${actionId}`, `/reject/${actionId}`]) {
      expect(html).toContain(s);
    }
    expect(html).toContain(`name="csrf" value="${CSRF}"`);
    expect(html).not.toContain("<script");
  });

  it("a pending card shows the test title and arm name (escaped) next to the ids", async () => {
    const ledger = createLedger(join(dir, "labels.jsonl"));
    const gate = createGate({ cli: { stopTest: async () => DETAIL }, ledger, judge: winner });
    const labels = new Map<string, { testTitle: string; armName: string }>();
    const app = buildApprovalApp(gate, ledger, { port: PORT, loginCode: LOGIN, csrfSecret: CSRF_SECRET, labels });
    const s = await loginSession(app);
    const { actionId } = await gate.requestStop(REQ);
    labels.set(actionId, { testTitle: "Throwaway B: <rehearsal>", armName: "Onboarding - Weekly first" });
    const html = await (await app.request("/", { headers: { host: HOST, cookie: s.cookie } })).text();
    expect(html).toContain("Throwaway B: &lt;rehearsal&gt;");
    expect(html).toContain("Onboarding - Weekly first");
    expect(html).toContain("t1");
  });

  it("the rationale is shown escaped on the page", async () => {
    const { gate, app } = await setup();
    await gate.requestStop({ ...REQ, rationale: "<b>because</b> ship it" });
    const html = await (await app.request("/", get())).text();
    expect(html).toContain("&lt;b&gt;because&lt;/b&gt; ship it");
    expect(html).not.toContain("<b>because");
  });

  it("approve with a name executes once and redirects", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    const res = await app.request(`/approve/${actionId}`, post("djole"));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    expect(calls).toHaveLength(1);
    await app.request(`/approve/${actionId}`, post("djole"));
    expect(calls).toHaveLength(1);
  });

  it("approve with an empty or blank name is 400 and makes no CLI call", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    expect((await app.request(`/approve/${actionId}`, post(""))).status).toBe(400);
    expect((await app.request(`/approve/${actionId}`, post("   "))).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(gate.status(actionId).status).toBe("pending");
  });

  it("AC-4 POST approve without session cookie is 401 and runs no stop", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    expect((await app.request(`/approve/${actionId}`, post("djole", { cookie: null }))).status).toBe(401);
    expect((await app.request(`/approve/${actionId}`, post("djole", { cookie: "fulcrum_session=wrong" }))).status).toBe(401);
    expect((await app.request(`/reject/${actionId}`, post("djole", { cookie: null }))).status).toBe(401);
    expect(calls).toHaveLength(0);
    expect(gate.status(actionId).status).toBe("pending");
  });

  it("POST approve with cookie but wrong or missing csrf is 403 and runs no stop", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    expect((await app.request(`/approve/${actionId}`, post("djole", { csrf: null }))).status).toBe(403);
    expect((await app.request(`/approve/${actionId}`, post("djole", { csrf: "x".repeat(64) }))).status).toBe(403);
    expect((await app.request(`/reject/${actionId}`, post("djole", { csrf: "" }))).status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(gate.status(actionId).status).toBe("pending");
  });

  it("POST approve with no Origin header is 403", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    expect((await app.request(`/approve/${actionId}`, post("djole", { origin: null }))).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("a foreign Origin is 403 and makes no CLI call", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    for (const origin of ["https://evil.example", "null", `http://127.0.0.1:${PORT + 1}`, `http://localhost:${PORT}.evil.com`]) {
      expect((await app.request(`/approve/${actionId}`, post("djole", { origin }))).status).toBe(403);
    }
    expect(calls).toHaveLength(0);
  });

  it("localhost origin and host are accepted", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    const res = await app.request(
      `/reject/${actionId}`,
      post("djole", { origin: `http://localhost:${PORT}`, host: `localhost:${PORT}` }),
    );
    expect(res.status).toBe(303);
    expect(gate.status(actionId).status).toBe("rejected");
    expect(calls).toHaveLength(0);
  });

  it("unknown id is 404", async () => {
    const { app } = await setup();
    expect((await app.request("/approve/nope", post("djole"))).status).toBe(404);
    expect((await app.request("/reject/nope", post("djole"))).status).toBe(404);
  });

  it("GET / without cookie is 401, GET /ledger too", async () => {
    const { app } = await setup();
    const res = await app.request("/", get({ cookie: null }));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Open the link Fulcrum opened in your browser");
    expect((await app.request("/ledger", get({ cookie: null }))).status).toBe(401);
  });

  it("GET /login with wrong t or no t is 401", async () => {
    const { app } = await setup();
    expect((await app.request("/login?t=nope", get({ cookie: null }))).status).toBe(401);
    const none = await app.request("/login", get({ cookie: null }));
    expect(none.status).toBe(401);
    expect(await none.text()).toContain("Restart Fulcrum");
  });

  it("GET /login with right t sets HttpOnly SameSite=Strict cookie", async () => {
    const app = buildApprovalApp(createGate({ cli: { stopTest: async () => DETAIL }, ledger: createLedger(join(dir, "l2.jsonl")), judge: winner }), undefined, { port: PORT, loginCode: LOGIN, csrfSecret: CSRF_SECRET });
    const res = await app.request(`/login?t=${LOGIN}`, get({ cookie: null }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toContain("Path=/");
  });

  it("cookie value is not the login code", async () => {
    await setup();
    expect(COOKIE).toMatch(/^fulcrum_session=[0-9a-f]{64}$/);
    expect(COOKIE).not.toContain(LOGIN);
    expect(COOKIE).not.toContain(CSRF_SECRET);
  });

  it("login code is single-use", async () => {
    const { app } = await setup();
    const second = await app.request(`/login?t=${LOGIN}`, get({ cookie: null }));
    expect(second.status).toBe(401);
    expect(second.headers.get("set-cookie")).toBeNull();
  });

  it("login code expires after 60 s", async () => {
    let t = 1_000_000;
    const ledger = createLedger(join(dir, "l3.jsonl"));
    const gate = createGate({ cli: { stopTest: async () => DETAIL }, ledger, judge: winner });
    const app = buildApprovalApp(gate, ledger, { port: PORT, loginCode: LOGIN, csrfSecret: CSRF_SECRET, now: () => t });
    t += 61_000;
    expect((await app.request(`/login?t=${LOGIN}`, get({ cookie: null }))).status).toBe(401);
    const app2 = buildApprovalApp(gate, ledger, { port: PORT, loginCode: LOGIN, csrfSecret: CSRF_SECRET, now: () => t });
    t += 59_000;
    expect((await app2.request(`/login?t=${LOGIN}`, get({ cookie: null }))).status).toBe(303);
  });

  it("csrf from one session is rejected for another session", async () => {
    const { gate, app } = await setup();
    const { actionId } = await gate.requestStop(REQ);
    // A second session needs a fresh login code, so build a second app instance sharing the gate
    // is not enough; derive a csrf for a different session id and expect rejection.
    const other = createHmac("sha256", CSRF_SECRET).update("some-other-session").digest("hex");
    expect((await app.request(`/approve/${actionId}`, post("djole", { csrf: other }))).status).toBe(403);
    expect(calls).toHaveLength(0);
    expect((await app.request(`/approve/${actionId}`, post("djole"))).status).toBe(303);
  });

  it("wrong Host is rejected", async () => {
    const { app } = await setup();
    for (const host of ["evil.example", `127.0.0.1:${PORT + 1}`, `localhost`]) {
      expect((await app.request("/", get({ host }))).status).toBe(421);
      expect((await app.request(`/login?t=${LOGIN}`, get({ host, cookie: null }))).status).toBe(421);
    }
  });

  it("frame headers present", async () => {
    const { app } = await setup();
    for (const res of [
      await app.request("/", get()),
      await app.request("/", get({ cookie: null })),
      await app.request(`/login?t=${LOGIN}`, get({ cookie: null })),
    ]) {
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    }
  });

  it("a gate refusal shows its reason instead of crashing", async () => {
    let n = 0;
    const flip: Judge = async () =>
      n++ === 0
        ? { verdict: "WINNER", winnerArmId: "a1", reasons: ["ok"] }
        : { verdict: "CONTINUE", reasons: ["data moved <b>"] };
    const { gate, app } = await setup(flip);
    const { actionId } = await gate.requestStop(REQ);
    const res = await app.request(`/approve/${actionId}`, post("djole"));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("re-judge at approval did not confirm");
    expect(html).toContain("&lt;b&gt;");
    expect(calls).toHaveLength(0);
  });

  it("escapes agent-supplied values", async () => {
    const evil: Judge = async () => ({
      verdict: "WINNER",
      winnerArmId: "a1",
      reasons: ["<script>alert(1)</script>"],
    });
    const { gate, app } = await setup(evil);
    await gate.requestStop({ ...REQ, testId: "t<img src=x>", rationale: "<script>alert(2)</script>" });
    const html = await (await app.request("/", get())).text();
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    const l = await (await app.request("/ledger", get())).text();
    expect(l).not.toContain("<script>alert");
    expect(l).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
  });

  it("GET /ledger shows only the last 20 entries and is read-only", async () => {
    const { ledger, app } = await setup();
    for (let i = 0; i < 25; i++) {
      ledger.append({ id: `id-${i}`, ts: "2026-11-07T00:00:00Z", tool: "request_stop", testId: "t", args: {}, verdict: "X", status: "blocked", reason: "r" });
    }
    const html = await (await app.request("/ledger", get())).text();
    expect(html).toContain("id-24");
    expect(html).toContain("id-5<");
    expect(html).not.toContain("id-4<");
    expect(html).not.toContain("<form");
    expect((await app.request("/ledger", { ...post("x") })).status).toBe(404);
  });
});

describe("startApprovalPage", () => {
  async function start(env: Record<string, string | undefined> = {}, listen: "ok" | "fail" = "ok") {
    vi.resetModules();
    const handlers: Record<string, (e: Error) => void> = {};
    let onListening: () => void = () => {};
    const serve = vi.fn((_opts: unknown, cb?: () => void) => {
      if (cb) onListening = cb;
      return {
      on: (ev: string, fn: (e: Error) => void) => {
        handlers[ev] = fn;
      },
      };
    });
    vi.doMock("@hono/node-server", () => ({ serve }));
    const prev = process.env.FULCRUM_NO_BROWSER;
    if ("FULCRUM_NO_BROWSER" in env) {
      if (env.FULCRUM_NO_BROWSER === undefined) delete process.env.FULCRUM_NO_BROWSER;
      else process.env.FULCRUM_NO_BROWSER = env.FULCRUM_NO_BROWSER;
    }
    const mod = await import("../../src/ui/approve.js");
    const { gate, ledger } = await setup();
    const logs: string[] = [];
    const urls: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    mod.startApprovalPage(gate, 9999, ledger, (m) => logs.push(m), (u) => urls.push(u));
    if (listen === "ok") onListening();
    else handlers["error"]?.(new Error("listen EADDRINUSE"));
    const written = [...stderr.mock.calls, ...stdout.mock.calls].map((c) => String(c[0]));
    stderr.mockRestore();
    stdout.mockRestore();
    if (prev === undefined) delete process.env.FULCRUM_NO_BROWSER;
    else process.env.FULCRUM_NO_BROWSER = prev;
    vi.doUnmock("@hono/node-server");
    return { serve, handlers, logs, urls, written, gate };
  }

  it("binds 127.0.0.1 only", async () => {
    const { serve } = await start({ FULCRUM_NO_BROWSER: "1" });
    expect(serve).toHaveBeenCalledTimes(1);
    const opts = serve.mock.calls[0]?.[0] as { hostname: string; port: number };
    expect(opts.hostname).toBe("127.0.0.1");
    expect(opts.port).toBe(9999);
  });

  it("opens the login url with the one-time code; FULCRUM_NO_BROWSER=1 skips it", async () => {
    const r = await start({ FULCRUM_NO_BROWSER: undefined });
    expect(r.urls).toHaveLength(1);
    expect(r.urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:9999\/login\?t=[0-9a-f]{64}$/);
    const skipped = await start({ FULCRUM_NO_BROWSER: "1" });
    expect(skipped.urls).toHaveLength(0);
  });

  it("secrets never logged", async () => {
    const r = await start({ FULCRUM_NO_BROWSER: undefined });
    const secret = /t=([0-9a-f]{64})/.exec(r.urls[0] ?? "")?.[1] ?? "";
    expect(secret).toHaveLength(64);
    expect([...r.logs, ...r.written].join("\n")).not.toContain(secret);
  });

  it("browser not opened when listen fails", async () => {
    const r = await start({ FULCRUM_NO_BROWSER: undefined }, "fail");
    expect(r.urls).toHaveLength(0);
    expect(r.logs.join("\n")).toContain("EADDRINUSE");
    expect(r.logs.join("\n")).not.toContain("approval page on");
  });

  it("browser is opened only after listening", async () => {
    const r = await start({ FULCRUM_NO_BROWSER: undefined }, "ok");
    expect(r.urls).toHaveLength(1);
  });

  it("a serve error is logged and does not throw", async () => {
    const r = await start({ FULCRUM_NO_BROWSER: "1" });
    expect(() => r.handlers["error"]?.(new Error("listen EADDRINUSE"))).not.toThrow();
    expect(r.logs.join("\n")).toContain("EADDRINUSE");
  });
});

describe("opening the browser", () => {
  it("AC-TOKEN the browser command gets PATH and HOME, and no other variable of the Fulcrum process", async () => {
    const { defaultOpen } = await import("../../src/ui/approve.js");
    const out = join(dir, "seen.txt");
    // A fake `open` first on PATH that records the names of the variables it was handed.
    const script = ["#!/bin/sh", `env | cut -d= -f1 > "${out}.tmp"`, `mv "${out}.tmp" "${out}"`, ""].join("\n");
    writeFileSync(join(dir, "open"), script, { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
    const secrets = ["ADAPTY_TOKEN", "ANTHROPIC_API_KEY", "ANY_FUTURE_SECRET"];
    for (const name of secrets) vi.stubEnv(name, "opaque-test-value");
    try {
      defaultOpen(() => {})("http://127.0.0.1:1/");
      await vi.waitFor(() => expect(existsSync(out)).toBe(true), { timeout: 3_000 });
    } finally {
      vi.unstubAllEnvs();
    }
    const names = readFileSync(out, "utf8").trim().split("\n");
    expect(names).toEqual(expect.arrayContaining(["PATH", "HOME"]));
    expect(names.filter((n) => secrets.includes(n))).toEqual([]);
  });
});

describe("login TTL", () => {
  it("reads FULCRUM_LOGIN_TTL in seconds, 10-3600, else 60", async () => {
    const { loginTtlMs } = await import("../../src/ui/approve.js");
    expect(loginTtlMs(undefined)).toBe(60_000);
    expect(loginTtlMs("120")).toBe(120_000);
    expect(loginTtlMs("10")).toBe(10_000);
    expect(loginTtlMs("3600")).toBe(3_600_000);
    for (const bad of ["9", "3601", "abc", "", "1.5", "-5", "0"]) expect(loginTtlMs(bad)).toBe(60_000);
  });

  it("the login link expires after the configured TTL", async () => {
    const ledger = createLedger(join(dir, "ttl.jsonl"));
    const gate = createGate({ cli: { stopTest: async () => DETAIL }, ledger, judge: winner });
    let t = 1_000_000;
    const app = buildApprovalApp(gate, ledger, { port: PORT, loginCode: LOGIN, csrfSecret: CSRF_SECRET, now: () => t, loginTtlMs: 30_000 });
    t += 31_000;
    const res = await app.request(`/login?t=${LOGIN}`, { headers: { host: HOST } });
    expect(res.status).toBe(401);
  });
});
