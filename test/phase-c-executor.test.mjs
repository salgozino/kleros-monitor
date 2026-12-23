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
  vi.doMock("node:child_process", async (original) => ({
    ...(await original()),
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

const logLines = () => readFileSync(join(workdir, "logs", "phase-c.log"), "utf8").trimEnd().split("\n");
const closedFile = () => join(workdir, "closed-12345678.json");

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "phase-c-"));
  periods = {};
  seen = {};
  vi.stubEnv("WORKDIR", workdir);
  vi.stubEnv("PHASE_C_BROADCAST", "0");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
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
    const before = process.exitCode;
    try {
      await tick();
      await tick();
    } finally {
      process.exitCode = before;
    }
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
      // Hermes puts stderr in the failure notification.
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/5\/0.*simulation reverted/));
    } finally {
      process.exitCode = before;
    }
  });

  it("reports a failed status read: the operator must know the vote is not being tracked", async () => {
    addDraw(5, "vote");
    periods[5] = { fail: true };
    const before = process.exitCode;
    try {
      await tick();
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/5\/0.*rpc down/));
    } finally {
      process.exitCode = before;
    }
  });

  it("logs one summary line per tick, even when every draw is closed", async () => {
    addDraw(5, "execution");
    await tick();
    expect(logLines().at(-1)).toMatch(/tick: 1 draws, 0 already closed, 0 failed, \d+\.\ds$/);
    await tick();
    expect(logLines().at(-1)).toMatch(/tick: 1 draws, 1 already closed, 0 failed, \d+\.\ds$/);
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("commits and reveals without notifying: only errors reach the operator", async () => {
    addDraw(5, "commit", "commit");
    addDraw(6, "vote", "reveal");
    await tick();
    expect(calls).toEqual(["status 5", "commit 5", "status 6", "reveal 6"]);
    expect(logLines().some((l) => l.includes("draw 5/0: COMMIT choice=1"))).toBe(true);
    expect(logLines().some((l) => l.includes("draw 6/0: REVEAL choice=1"))).toBe(true);
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("reports a halted vote as an error and takes no on-chain action", async () => {
    addDraw(5, "commit", "commit");
    writeFileSync(join(workdir, "dossiers", "5-r0", "template.json"), JSON.stringify({ answers: [] }));
    const before = process.exitCode;
    try {
      await tick();
      expect(calls).toEqual(["status 5"]);
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/5\/0.*HALT.*ruling range unavailable/));
      expect(console.log).not.toHaveBeenCalled();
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
