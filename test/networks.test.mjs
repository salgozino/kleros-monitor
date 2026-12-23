// Network identity (paths, state, agent environment) and the per-network runner.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.mjs";

const BASE = { WORKDIR: "/w", COURT_ID: "34", KLEROS_JUROR_HOME: "/h" };
let tmp;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "networks-"));
  vi.stubEnv("KLEROS_JUROR_ADDRESS", "0x606D2DD4Ca178349b327Ed7ACacf68058bd748Bc");
  vi.stubEnv("WORKDIR", tmp);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe("network configuration", () => {
  it("defaults to Arbitrum only, with the RPC_URLS override it always had", () => {
    const cfg = loadConfig({ ...BASE, RPC_URLS: '["https://a"]' });
    expect(cfg.NETWORKS).toEqual(["arbitrum"]);
    expect(cfg.NETWORK).toBe("arbitrum");
    expect(cfg.RPC_URLS).toEqual(["https://a"]);
  });

  it("selects the RPC endpoints of the active network", () => {
    const env = { ...BASE, NETWORKS: "arbitrum, gnosis", RPC_URLS: '["https://a"]', GNOSIS_RPC_URLS: '["https://g"]' };
    expect(loadConfig(env).NETWORKS).toEqual(["arbitrum", "gnosis"]);
    expect(loadConfig({ ...env, KLEROS_NETWORK: "gnosis" }).RPC_URLS).toEqual(["https://g"]);
    expect(loadConfig({ ...env, GNOSIS_RPC_URLS: "", KLEROS_NETWORK: "gnosis" }).RPC_URLS).toEqual(["https://rpc.gnosischain.com"]);
  });

  it("rejects an unknown network in either variable", () => {
    expect(() => loadConfig({ ...BASE, NETWORKS: "arbitrum,gnosys" })).toThrow(/Unknown network: gnosys/);
    expect(() => loadConfig({ ...BASE, KLEROS_NETWORK: "base" })).toThrow(/Unknown network: base/);
  });
});

describe("network identity in paths", () => {
  it("keeps the Arbitrum paths unchanged", async () => {
    const { dossierDir } = await import("../helpers/dossier-status.mjs");
    const { STATE_FILE, LOCK_FILE } = await import("../helpers/state.mjs");
    expect(dossierDir(tmp, "5", 0)).toBe(`${tmp}/dossiers/5-r0`);
    expect(STATE_FILE).toBe(`${tmp}/state-606d2dd4.json`);
    expect(LOCK_FILE).toBe("/tmp/kleros-draw-monitor-606d2dd4.lock");
  });

  it("prefixes every Gnosis path so equal dispute IDs never collide", async () => {
    vi.stubEnv("KLEROS_NETWORK", "gnosis");
    const { dossierDir } = await import("../helpers/dossier-status.mjs");
    const { STATE_FILE, LOCK_FILE } = await import("../helpers/state.mjs");
    expect(dossierDir(tmp, "5", 0)).toBe(`${tmp}/dossiers/gnosis-5-r0`);
    expect(STATE_FILE).toBe(`${tmp}/state-gnosis-606d2dd4.json`);
    expect(LOCK_FILE).toBe("/tmp/kleros-draw-monitor-gnosis-606d2dd4.lock");
  });

  it("no module builds a dossier path by hand", () => {
    const root = new URL("..", import.meta.url).pathname;
    const files = ["", "lib/", "helpers/"].flatMap((d) => readdirSync(root + d).filter((f) => f.endsWith(".mjs")).map((f) => d + f));
    const byHand = files.filter((f) => f !== "helpers/dossier-status.mjs" && /-r\$\{/.test(readFileSync(root + f, "utf8")));
    expect(byHand).toEqual([]);
  });
});

describe("dispatcher on Gnosis", () => {
  it("runs the agent with its network in the environment, prompt and label", async () => {
    vi.stubEnv("KLEROS_NETWORK", "gnosis");
    const { reconcile } = await import("../lib/dispatcher.mjs");
    const spawn = vi.fn(() => ({ pid: 4242 }));
    const lines = reconcile([{ disputeID: "5", roundID: 0, dispute: { period: 0, ruled: false } }], { WORKDIR: tmp }, { spawn });
    const { env, args } = spawn.mock.calls[0][0];
    expect(env.KLEROS_NETWORK).toBe("gnosis");
    expect(args[1]).toContain("KLEROS_NETWORK=gnosis node");
    expect(args[1]).toContain(`${tmp}/dossiers/gnosis-5-r0`);
    expect(args[1]).not.toMatch(/\{\{/);
    expect(lines).toEqual(["spawned agent for gnosis dispute 5 round 0 (pid 4242, phase A)"]);
  });
});

describe("scripts that only support Arbitrum", () => {
  it.each(["phase-c-executor.mjs", "phase-d-appeal-review.mjs"])("%s refuses to run on Gnosis", async (file) => {
    vi.stubEnv("KLEROS_NETWORK", "gnosis");
    const { main } = await import(`../${file}`);
    await expect((async () => main([]))()).rejects.toThrow(/not supported on gnosis yet/);
  });
});

describe("runPerNetwork", () => {
  const script = (body) => { const p = join(tmp, "child.mjs"); writeFileSync(p, body); return p; };

  it("runs every network at the same time and joins their output", async () => {
    const { runPerNetwork } = await import("../lib/networks.mjs");
    const p = script(`setTimeout(() => console.log(process.env.KLEROS_NETWORK, process.argv[2]), 400);`);
    const t = Date.now();
    const r = await runPerNetwork(p, ["--x"], ["arbitrum", "gnosis"], { timeoutMs: 5000 });
    expect(r).toEqual({ stdout: "arbitrum --x\ngnosis --x\n", stderr: "", exitCode: 0 });
    expect(Date.now() - t).toBeLessThan(780);
  });

  it("a failing network does not hide the other, and is named in the error", async () => {
    const { runPerNetwork } = await import("../lib/networks.mjs");
    const p = script(`if (process.env.KLEROS_NETWORK === "gnosis") { console.error("rpc down"); process.exitCode = 1; } else console.log("fine");`);
    const r = await runPerNetwork(p, [], ["arbitrum", "gnosis"], { timeoutMs: 5000 });
    expect(r.stdout).toBe("fine\n");
    expect(r.stderr).toBe("[gnosis] rpc down\n");
    expect(r.exitCode).toBe(1);
  });

  it("stops a hung network at the time limit and still returns the other", async () => {
    const { runPerNetwork } = await import("../lib/networks.mjs");
    const p = script(`if (process.env.KLEROS_NETWORK === "arbitrum") setInterval(() => {}, 1000); else console.log("fine");`);
    const r = await runPerNetwork(p, [], ["arbitrum", "gnosis"], { timeoutMs: 700 });
    expect(r.stdout).toBe("fine\n");
    expect(r.stderr).toMatch(/\[arbitrum\] stopped after 0\.7s/);
    expect(r.exitCode).toBe(1);
  });
});
