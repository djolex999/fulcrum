import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AdaptyCliError, createAdaptyCli, createRunner, isNotWritten, type Runner } from "../../src/adapty/cli.js";
import type { ApprovedStop } from "../../src/adapty/types.js";

const detailFixture = JSON.parse(
  readFileSync(new URL("./fixtures/ab-test-get.json", import.meta.url), "utf8"),
) as { ab_test_id: string };

const APP = "f8711513-c780-42b2-b6da-6c44094f3867";
const TOKEN = "dev_live_SECRET123";

type Call = { file: string; args: string[]; env: Record<string, string> };

function fakeRunner(responses: Array<{ stdout?: string; stderr?: string; code?: number }>) {
  const calls: Call[] = [];
  const run: Runner = async (file, args, env) => {
    calls.push({ file, args, env });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)] ?? {};
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.code ?? 0 };
  };
  return { run, calls };
}

const LIST_JSON = JSON.stringify({
  data: [
    {
      ab_test_id: "a1",
      title: "T",
      type: "flow",
      state: "live",
      placement: { placement_id: "p", title: "P" },
      segment_ids: [],
      priority: 0,
      started_at: null,
      stopped_at: null,
    },
  ],
  meta: {},
});

describe("createAdaptyCli", () => {
  it("AC-5 token is passed only through env", async () => {
    const { run, calls } = fakeRunner([{ stdout: LIST_JSON }]);
    await createAdaptyCli({ appId: APP, token: TOKEN, run }).listTests();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.args.some((a) => a.includes(TOKEN))).toBe(false);
      expect(c.env.ADAPTY_TOKEN).toBe(TOKEN);
      expect(Object.keys(c.env).sort()).toEqual(["ADAPTY_TOKEN", "HOME", "PATH"]);
    }
  });

  it("every call uses --json and --app", async () => {
    const { run, calls } = fakeRunner([{ stdout: LIST_JSON }, { stdout: JSON.stringify(detailFixture) }]);
    const cli = createAdaptyCli({ appId: APP, token: TOKEN, run });
    await cli.listTests();
    await cli.getTest("a1");
    for (const c of calls) {
      expect(c.args).toContain("--json");
      expect(c.args).toContain("--app");
      expect(c.args[c.args.indexOf("--app") + 1]).toBe(APP);
    }
  });

  it("AC-5 CLI error message is redacted", async () => {
    const { run } = fakeRunner([{ code: 1, stderr: "bad token dev_live_SECRET123" }]);
    const err = await createAdaptyCli({ appId: APP, token: TOKEN, run })
      .listTests()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdaptyCliError);
    expect((err as AdaptyCliError).message).not.toContain("dev_live_SECRET123");
    expect((err as AdaptyCliError).code).toBe(1);
  });

  it("redacts the token even when it matches no pattern", async () => {
    const { run } = fakeRunner([{ code: 2, stderr: "denied for opaque-token-value" }]);
    const err = await createAdaptyCli({ appId: APP, token: "opaque-token-value", run })
      .listTests()
      .catch((e: unknown) => e);
    expect((err as AdaptyCliError).message).not.toContain("opaque-token-value");
  });

  it("listTests maps {data, meta}", async () => {
    const { run } = fakeRunner([{ stdout: LIST_JSON }]);
    const tests = await createAdaptyCli({ appId: APP, token: TOKEN, run }).listTests();
    expect(tests).toEqual([{ abTestId: "a1", title: "T", state: "live", placementTitle: "P", placementId: "p" }]);
  });

  it("getTest maps flows to arms", async () => {
    const { run, calls } = fakeRunner([{ stdout: JSON.stringify(detailFixture) }]);
    const t = await createAdaptyCli({ appId: APP, token: TOKEN, run }).getTest(detailFixture.ab_test_id);
    expect(calls[0]?.args.slice(0, 3)).toEqual(["ab-tests", "get", detailFixture.ab_test_id]);
    expect(t.placementTitle).toBe("Main paywall");
    expect(t.arms).toEqual([
      { armId: "492ea5b8-5b36-4fd1-ab04-6bcafe47059f", name: "Main - 3 plans" },
      { armId: "304fc4e1-e0e3-44aa-8cfd-e846d8099eba", name: "Main - Lifetime anchor" },
    ]);
  });

  const STOP = { abTestId: "a1", winnerArmId: "f1" } as unknown as ApprovedStop;
  const inState = (state: string) => ({ stdout: JSON.stringify({ ...detailFixture, state }) });

  it("stopTest args: reads the test, stops it once, confirms it is completed", async () => {
    const { run, calls } = fakeRunner([inState("live"), { stdout: "{}" }, inState("completed")]);
    const detail = await createAdaptyCli({ appId: APP, token: TOKEN, run }).stopTest(STOP);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.args.slice(0, 3)).toEqual(["ab-tests", "get", "a1"]);
    expect(calls[1]?.args).toEqual(["ab-tests", "stop", "a1", "--app", APP, "--winner", "f1", "-y", "--json"]);
    expect(calls[2]?.args.slice(0, 3)).toEqual(["ab-tests", "get", "a1"]);
    expect(detail.state).toBe("completed");
    expect(detail.arms).toHaveLength(2);
  });

  it("AC-4 stopTest sends no stop when the test is no longer live", async () => {
    const { run, calls } = fakeRunner([inState("completed")]);
    await expect(createAdaptyCli({ appId: APP, token: TOKEN, run }).stopTest(STOP)).rejects.toThrow(/completed, not live; no stop was sent/);
    expect(calls.some((c) => c.args[1] === "stop")).toBe(false);
  });

  it("AC-4 stopTest fails when Adapty still shows the test live after the stop", async () => {
    const { run } = fakeRunner([inState("live"), { stdout: "{}" }, inState("live")]);
    await expect(createAdaptyCli({ appId: APP, token: TOKEN, run }).stopTest(STOP)).rejects.toThrow(/still shows the test as live/);
  });

  it("a failed stop is marked not written only when that is certain", async () => {
    const rejected = { stdout: JSON.stringify({ error: { message: "gone", status: 404 } }), code: 4 };
    const outcomes: [string, Array<{ stdout?: string; code?: number }>, boolean][] = [
      ["test already completed", [inState("completed")], true],
      ["test cannot be read first", [{ code: 1 }], true],
      ["stop rejected", [inState("live"), rejected], true],
      ["stop fails without a status", [inState("live"), { code: 1 }], false],
      ["stop sent, confirmation rejected", [inState("live"), { stdout: "{}" }, rejected], false],
      ["stop sent, still live", [inState("live"), { stdout: "{}" }, inState("live")], false],
    ];
    for (const [name, responses, certain] of outcomes) {
      const { run } = fakeRunner(responses);
      const err = await createAdaptyCli({ appId: APP, token: TOKEN, run }).stopTest(STOP).catch((e: unknown) => e);
      expect(err, name).toBeInstanceOf(Error);
      expect(isNotWritten(err), name).toBe(certain);
    }
  });

  it("listTests keeps a test with no placement instead of failing the whole list", async () => {
    const row = { ab_test_id: "a1", title: "T", state: "archived", placement: null };
    const { run } = fakeRunner([{ stdout: JSON.stringify({ data: [row] }) }]);
    const tests = await createAdaptyCli({ appId: APP, token: TOKEN, run }).listTests();
    expect(tests).toEqual([{ abTestId: "a1", title: "T", state: "archived", placementTitle: "(no placement)" }]);
  });

  it("lists read every page, not only the first", async () => {
    type Cli = ReturnType<typeof createAdaptyCli>;
    const page = (n: number, row: Record<string, unknown>) => ({
      stdout: JSON.stringify({ data: [row], meta: { pagination: { count: 2, page: n, pages: 2 } } }),
    });
    const test = (id: string) => ({ ab_test_id: id, title: id, state: "live", placement: { placement_id: "p", title: "P" } });
    const cases: { responses: { stdout: string }[]; list: (c: Cli) => Promise<unknown[]> }[] = [
      { responses: [page(1, test("a1")), page(2, test("a2"))], list: (c) => c.listTests() },
      { responses: [page(1, { id: "p1", developer_id: "d1" }), page(2, { id: "p2", developer_id: "d2" })], list: (c) => c.listPlacements() },
      { responses: [page(1, { id: "f1", name: "F1" }), page(2, { id: "f2", name: "F2" })], list: (c) => c.listFlows() },
    ];
    for (const { responses, list } of cases) {
      const { run, calls } = fakeRunner(responses);
      expect(await list(createAdaptyCli({ appId: APP, token: TOKEN, run }))).toHaveLength(2);
      expect(calls.map((c) => c.args[c.args.indexOf("--page") + 1])).toEqual(["1", "2"]);
    }
  });

  it("listTests asks for paywall tests when told to (the CLI lists flow tests by default)", async () => {
    const { run, calls } = fakeRunner([{ stdout: LIST_JSON }]);
    await createAdaptyCli({ appId: APP, token: TOKEN, run }).listTests("paywall");
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf("--type") + 1]).toBe("paywall");
  });

  it("a hung CLI call is killed and reported, never awaited forever", async () => {
    const r = await createRunner(200)(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { PATH: process.env.PATH ?? "" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("timed out");
  }, 5_000);
});
