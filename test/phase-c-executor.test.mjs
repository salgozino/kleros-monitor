// Tests for phase-c-executor.mjs — finished disputes must not slow the tick.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let workdir, calls, periods, seen;

function addDraw(dispute, period, actionRequired = "none") {
  const dir = join(workdir, "dossiers", `${dispute}-r0`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "decision.json"), JSON.stringify({ dispute, round: 0, choice: 1 }));
  writeFileSync(join(dir, "template.json"), JSON.stringify({ answers: ["a", "b"] }));
  writeFileSync(join(dir, "verdict.md"), "text");
  seen[`${dispute}/0`] = [0];
  periods[dispute] = { period, actionRequired };
}

async function tick() {
  calls = [];
  vi.resetModules();
  vi.doMock("node:child_process", () => ({
    execFileSync: (_bin, args) => {
      const dispute = args[args.indexOf("--dispute") + 1];
      calls.push(`${args[0]} ${dispute}`);
      const answer = periods[dispute];
      if (args[0] !== "status") {
        if (answer.failAction) throw new Error("simulation reverted");
        return "{}";
      }
      if (answer.fail) throw new Error("rpc down");
      return JSON.stringify(answer);
    },
  }));
  vi.doMock("../helpers/state.mjs", () => ({
    STATE_FILE: join(workdir, "state-12345678.json"),
    loadState: () => ({ lastBlock: 1, seen }),
  }));
  const { main } = await import("../phase-c-executor.mjs");
  await main([]);
}

const closedFile = () => join(workdir, "closed-12345678.json");

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "phase-c-"));
  periods = {};
  seen = {};
  vi.stubEnv("WORKDIR", workdir);
  vi.stubEnv("PHASE_C_BROADCAST", "0");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.doUnmock("../helpers/state.mjs");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(workdir, { recursive: true, force: true });
});

describe("phase-c-executor — finished disputes", () => {
  it("queries a dispute in execution once and never again", async () => {
    addDraw(5, "execution");
    addDraw(6, "evidence");
    await tick();
    expect(calls).toEqual(["status 5", "status 6"]);
    await tick();
    expect(calls).toEqual(["status 6"]);
  });

  it("keeps querying a dispute in appeal, and one whose status read failed", async () => {
    addDraw(5, "appeal");
    addDraw(6, "execution");
    periods[6] = { fail: true };
    await tick();
    await tick();
    expect(calls).toEqual(["status 5", "status 6"]);
  });

  it("still reveals an active dispute after closing another", async () => {
    addDraw(5, "execution");
    addDraw(6, "vote", "reveal");
    await tick();
    await tick();
    expect(calls).toEqual(["status 6", "reveal 6"]);
  });

  it("treats a corrupt closed file as empty and rewrites it", async () => {
    addDraw(5, "execution");
    writeFileSync(closedFile(), "{not json");
    await tick();
    expect(calls).toEqual(["status 5"]);
    expect(JSON.parse(readFileSync(closedFile(), "utf8"))).toEqual(["5/0"]);
  });

  it("a failed reveal does not stop the following disputes, and the tick exits non-zero", async () => {
    addDraw(5, "vote", "reveal");
    periods[5].failAction = true;
    addDraw(6, "vote", "reveal");
    const before = process.exitCode;
    try {
      await tick();
      expect(calls).toEqual(["status 5", "reveal 5", "status 6", "reveal 6"]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
    }
  });

  it("writes no closed file while nothing has finished", async () => {
    addDraw(6, "evidence");
    await tick();
    expect(existsSync(closedFile())).toBe(false);
  });
});
