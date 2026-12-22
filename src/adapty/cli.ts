// The only wrapper around the `adapty` CLI. The Adapty token must exist only inside this
// process. It is handed to the CLI through the child's environment, never in argv (visible in
// `ps`), never inherited, and anything that comes back is redacted before it can reach a log, error or the agent.

import { execFile } from "node:child_process";
import { redactSecrets } from "../safety/secrets.js";
import type { AbTestDetail, AbTestState, AbTestSummary, ApprovedCreate, ApprovedStop, Flow, Placement } from "./types.js";

export type Runner = (
  file: string,
  args: string[],
  env: Record<string, string>,
) => Promise<{ stdout: string; stderr: string; code: number }>;

export class AdaptyCliError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.name = "AdaptyCliError";
    this.code = code;
  }
}

// After a failed write the question is whether Adapty may have changed anyway. We only say "no" when that is certain:
// nothing was sent, or the API answered with a rejection. A timeout, a 5xx or a lost connection stays uncertain.
const notWritten = (err: unknown): Error => Object.assign(err instanceof Error ? err : new Error(String(err)), { notWritten: true as const });

/** True only if the failed write certainly changed nothing in Adapty. */
export const isNotWritten = (err: unknown): boolean => err instanceof Error && "notWritten" in err && err.notWritten === true;

/** With --json the CLI prints an API error as {"error": {"status": 404, ...}}. 408 is a timeout, not a rejection. */
function isRejection(stdout: string): boolean {
  try {
    const status = (JSON.parse(stdout) as { error?: { status?: unknown } } | null)?.error?.status;
    return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
  } catch {
    return false;
  }
}

// execFile runs the binary with an args array and no shell, so values can't be turned into shell commands.
// The env is passed explicitly: the child gets exactly what we give it and nothing from process.env.
// A call that hangs is killed after timeoutMs: otherwise its approval stays in flight and its test stays reserved forever.
export const createRunner = (timeoutMs = 60_000): Runner => (file, args, env) =>
  new Promise((resolve) => {
    execFile(file, args, { env, maxBuffer: 10 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr, code: 0 });
      const code = typeof error.code === "number" ? error.code : 1;
      if (error.killed && error.signal === "SIGTERM" && typeof error.code !== "string") {
        return resolve({ stdout, stderr: `timed out after ${timeoutMs} ms; a write may still have reached Adapty, check there. ${stderr}`, code });
      }
      // spawn failures (ENOENT) have no stderr; surface the error text instead
      resolve({ stdout, stderr: stderr || error.message, code });
    });
  });

export const defaultRunner: Runner = createRunner();

interface RawTest {
  ab_test_id: string;
  title: string;
  state: AbTestState;
  /** null in the CLI's own types: a test can have no placement. */
  placement: { placement_id: string; title: string } | null;
  flows?: { flow_id: string; flow_name: string }[];
}

function toSummary(t: RawTest): AbTestSummary {
  return {
    abTestId: t.ab_test_id,
    title: t.title,
    state: t.state,
    placementTitle: t.placement?.title ?? "(no placement)",
    ...(t.placement ? { placementId: t.placement.placement_id } : {}),
  };
}

function toDetail(t: RawTest): AbTestDetail {
  return {
    ...toSummary(t),
    arms: (t.flows ?? []).map((f) => ({ armId: f.flow_id, name: f.flow_name })),
  };
}

export function createAdaptyCli(opts: { appId: string; token: string; run?: Runner; bin?: string }) {
  const run = opts.run ?? defaultRunner;
  const bin = opts.bin ?? "adapty";
  // That is why the env is built by hand with just PATH, HOME and the token. Nothing else leaks to the child.
  // The token lives only in the child env: no argv, no inherited process.env.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ADAPTY_TOKEN: opts.token,
  };

  // CLI error text can echo the token (a bad-auth message, a debug line). Cut out the exact token
  // first, then run the general secret patterns, before the text goes into an Error.
  const redact = (text: string): string => {
    const withoutToken = opts.token ? text.split(opts.token).join("[REDACTED]") : text;
    return redactSecrets(withoutToken);
  };

  async function exec(args: string[], kind: "read" | "write" = "read"): Promise<string> {
    const result = await run(bin, args, env);
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || "no output";
      const err = new AdaptyCliError(
        redact(`adapty ${args[0] ?? ""} ${args[1] ?? ""} failed (exit ${result.code}): ${detail}`),
        result.code,
      );
      throw kind === "write" && isRejection(result.stdout) ? notWritten(err) : err;
    }
    return result.stdout;
  }

  function parse<T>(stdout: string, what: string): T {
    try {
      return JSON.parse(stdout) as T;
    } catch {
      throw new AdaptyCliError(`adapty ${what} returned non-JSON output`, 0);
    }
  }

  // The CLI returns 20 rows by default. Read every page, or a live test on page 2 would be invisible to the policy check.
  async function listAll<T>(args: string[]): Promise<T[]> {
    const rows: T[] = [];
    for (let page = 1, pages = 1; page <= pages; page++) {
      const out = await exec([...args, "--app", opts.appId, "--page-size", "100", "--page", String(page), "--json"]);
      const res = parse<{ data?: T[]; meta?: { pagination?: { pages?: number } } }>(out, args.join(" "));
      if (!Array.isArray(res.data)) throw new AdaptyCliError(`adapty ${args.join(" ")} returned no data list`, 0);
      rows.push(...res.data);
      pages = res.meta?.pagination?.pages ?? 1;
    }
    return rows;
  }

  /** One type at a time, as the CLI does: flow tests unless "paywall" is asked for. */
  async function listTests(type: "flow" | "paywall" = "flow"): Promise<AbTestSummary[]> {
    return (await listAll<RawTest>(["ab-tests", "list", "--type", type])).map(toSummary);
  }

  async function getTest(id: string): Promise<AbTestDetail> {
    const out = await exec(["ab-tests", "get", id, "--app", opts.appId, "--json"]);
    return toDetail(parse<RawTest>(out, "ab-tests get"));
  }

  // The only write. Its parameter type ApprovedStop can only be built by the gate after a human approval,
  // so no other code can compile a call to this. A stop cannot be undone, so we read the test right before
  // (someone may have stopped it in Adapty since the request) and right after (exit 0 alone is not proof).
  async function stopTest(action: ApprovedStop): Promise<AbTestDetail> {
    const before = await getTest(action.abTestId).catch((err: unknown) => {
      throw notWritten(err);
    });
    if (before.state !== "live") throw notWritten(new Error(`test ${action.abTestId} is ${before.state}, not live; no stop was sent`));
    await exec([
      "ab-tests", "stop", action.abTestId,
      "--app", opts.appId,
      "--winner", action.winnerArmId,
      "-y", "--json",
    ], "write");
    const after = await getTest(action.abTestId);
    if (after.state === "live") throw new Error(`the stop call returned success but Adapty still shows the test as live; check test ${action.abTestId} in Adapty`);
    return after;
  }

  // Read-only lookups used to validate a proposal. Parsing is tolerant: a row missing an id is skipped
  // rather than guessed.
  async function listPlacements(): Promise<Placement[]> {
    const rows = await listAll<Record<string, unknown>>(["placements", "list"]);
    return rows.flatMap((r) =>
      typeof r.id === "string" && typeof r.developer_id === "string"
        ? [{ id: r.id, developerId: r.developer_id, title: typeof r.title === "string" ? r.title : r.developer_id }]
        : [],
    );
  }

  async function listFlows(): Promise<Flow[]> {
    const rows = await listAll<Record<string, unknown>>(["flows", "list"]);
    return rows.flatMap((r) =>
      typeof r.id === "string" && typeof r.name === "string"
        ? [{ id: r.id, name: r.name, status: typeof r.status === "string" ? r.status : "unknown" }]
        : [],
    );
  }

  const audienceArgs = (a: ApprovedCreate): string[] =>
    a.audience === "all" ? ["--all-users"] : ["--segment", a.audience.segmentId];

  // The only create. Like stopTest, ApprovedCreate can only be built by the proposal queue after a human
  // approval. It creates a DRAFT (nothing goes live); starting it stays a human decision in Adapty. The id is read tolerantly from the response, and
  // if it can't be found we fail closed: starting something we cannot name is never an option.
  async function createTest(a: ApprovedCreate): Promise<{ abTestId: string }> {
    const flows = JSON.stringify(a.flows.map((f) => ({ flow_id: f.flowId, weight: f.weight, title: f.title })));
    const out = await exec([
      "ab-tests", "create",
      "--app", opts.appId,
      "--title", a.title,
      "--placement", a.placementId,
      "--flows", flows,
      "--goal", a.goal,
      ...audienceArgs(a),
      "--json",
    ], "write");
    const raw = parse<{ ab_test_id?: unknown; data?: { ab_test_id?: unknown } }>(out, "ab-tests create");
    const id = raw.ab_test_id ?? raw.data?.ab_test_id;
    if (typeof id !== "string" || id === "") {
      throw new AdaptyCliError("adapty ab-tests create succeeded but the response has no ab_test_id; check Adapty for a draft test", 0);
    }
    return { abTestId: id };
  }

  return { listTests, getTest, stopTest, listPlacements, listFlows, createTest };
}

export type AdaptyCli = ReturnType<typeof createAdaptyCli>;
