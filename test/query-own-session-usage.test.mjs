// Tests for scripts/query-own-session-usage.py — the line pasted into the public
// "Analysis metadata" footer of every verdict. Runs the real script against a
// throw-away HOME with a hand-built state.db (never touches ~/.hermes).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dirname, "../scripts/query-own-session-usage.py");
const REAL_PRICING = resolve(import.meta.dirname, "../api-pricing.json");

let home, pricing;

function seed(rows) {
  const py = `
import sqlite3, sys, json
rows = json.loads(sys.argv[2])
con = sqlite3.connect(sys.argv[1])
con.execute("""CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT,
  api_call_count INT, input_tokens INT, output_tokens INT, cache_read_tokens INT, cache_write_tokens INT,
  reasoning_tokens INT, estimated_cost_usd REAL, cost_status TEXT)""")
for r in rows: con.execute("INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)", r)
con.commit()`;
  const r = spawnSync("python3", ["-c", py, join(home, ".hermes", "state.db"), JSON.stringify(rows)]);
  expect(r.status, r.stderr?.toString()).toBe(0);
}

function run(env = {}) {
  const r = spawnSync("python3", [SCRIPT], {
    env: { PATH: process.env.PATH, HOME: home, HERMES_SESSION_ID: "S1", KLEROS_API_PRICING: pricing, ...env },
  });
  return { out: r.stdout.toString().trim(), err: r.stderr.toString(), code: r.status };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "usage-home-"));
  mkdirSync(join(home, ".hermes"));
  pricing = REAL_PRICING;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("query-own-session-usage.py cost line", () => {
  it("Hermes cost 'unknown' + model in api-pricing.json -> priced from the file, same plain format as Hermes' own figure", () => {
    // Real numbers from dispute #367's agent-usage.json (claude-sonnet-5-5)
    seed([["S1", "claude-sonnet-5-5", "anthropic", 5, 12, 1127, 171975, 22282, 0, 0.0, "unknown"]]);
    const { out, code } = run();
    expect(code).toBe(0);
    // 12*2 + 1127*10 + 171975*0.10 + 22282*2.50 = 84,198.5 / 1e6 = 0.0842
    expect(out).toContain("cost: $0.0842");
    expect(out).not.toMatch(/~|list price/);
    expect(out).not.toContain("cost: unknown");
  });

  it("Hermes cost 'estimated' is kept as-is: Hermes' figure wins over the file", () => {
    seed([["S1", "claude-sonnet-5", "anthropic", 3, 10, 100, 1000, 500, 0, 0.1234, "estimated"]]);
    const { out } = run();
    expect(out).toContain("cost: $0.1234");
    expect(out).not.toContain("list price");
  });

  it("model with NO rate anywhere stays 'unknown' (never free, never guessed)", () => {
    seed([["S1", "some-future-model", "anthropic", 2, 10, 100, 0, 0, 0, 0.0, "unknown"]]);
    expect(run().out).toContain("cost: unknown");
  });

  it("missing/unreadable pricing file degrades to 'unknown' instead of crashing", () => {
    seed([["S1", "claude-sonnet-5-5", "anthropic", 1, 10, 10, 0, 0, 0, 0.0, "unknown"]]);
    const r = run({ KLEROS_API_PRICING: join(home, "nope.json") });
    expect(r.code).toBe(0);
    expect(r.out).toContain("cost: unknown");
  });

  it("multi-model session: one estimated + one priced from the file -> plain numeric TOTAL", () => {
    seed([
      ["S1", "claude-sonnet-5", "anthropic", 4, 10, 100, 0, 0, 0, 0.0010, "estimated"],
      ["S1", "claude-sonnet-5-5", "anthropic", 2, 10, 100, 0, 0, 0, 0.0, "unknown"],
    ]);
    const { out } = run();
    expect(out).toMatch(/TOTAL: .* cost: \$0\.0[0-9]{3}$/m);
    expect(out).not.toMatch(/~|estimates/);
  });

  it("multi-model session with one unpriceable model: TOTAL stays 'unknown'", () => {
    seed([
      ["S1", "claude-sonnet-5-5", "anthropic", 2, 10, 100, 0, 0, 0, 0.0, "unknown"],
      ["S1", "mystery-model", "x", 2, 10, 100, 0, 0, 0, 0.0, "unknown"],
    ]);
    expect(run().out).toMatch(/TOTAL: .*unknown \(one or more models lack pricing data\)/);
  });

  it("still never prints the session id (public footer safety)", () => {
    seed([["S1", "claude-sonnet-5-5", "anthropic", 1, 10, 10, 0, 0, 0, 0.0, "unknown"]]);
    const r = run({ HERMES_SESSION_ID: "S1-SECRET-ID" });
    expect(r.out + r.err).not.toContain("S1-SECRET-ID");
  });
});
