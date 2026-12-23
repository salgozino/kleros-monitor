// Runs the real entry scripts as child processes against a local fake RPC,
// IPFS gateway and `kleros` CLI. No network access.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { encodeAbiParameters, parseAbiParameters, toFunctionSelector } from "viem";

const ROOT = join(import.meta.dirname, "..");
const LIQUID = "0x9c1da9a04925bdfdedf0f6421bc7eea8305f9002";
const US = `0x${process.pid.toString(16).padStart(8, "0")}${"ab".repeat(16)}`; // unique lock file
const OTHER = `0x${"11".repeat(20)}`;
const META = `Qm${"a".repeat(44)}`, POLICY = `Qm${"b".repeat(44)}`, COURT = `Qm${"c".repeat(44)}`;
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const selector = (sig) => toFunctionSelector(`function ${sig}`);
const lock = `/tmp/kleros-draw-monitor-gnosis-${US.slice(2, 10)}.lock`;

let tmp, server, url, hang, files, rpcTargets, period, courts;

function rpcResult(method, params) {
  if (method === "eth_blockNumber") return "0x3e8";
  if (method === "eth_getLogs") {
    return [{
      topics: ["0x", "0x" + US.slice(2).padStart(64, "0"), "0x" + word(5)],
      data: "0x" + word(0) + word(2), transactionHash: "0xdraw", blockNumber: "0x3e7",
    }];
  }
  const data = params[0].data;
  switch (data.slice(0, 10)) {
    case selector("disputes(uint256)"):
      return encodeAbiParameters(parseAbiParameters("uint96, address, uint256, uint8, uint256, uint256, uint256, bool"), [21n, OTHER, 2n, period, 1n, 3n, 0n, false]);
    case selector("getDispute(uint256)"):
      return encodeAbiParameters(parseAbiParameters("uint256[], uint256[], uint256[], uint256[], uint256[], uint256[]"), [[3n], [], [], [], [], []]);
    case selector("getVote(uint256,uint256,uint256)"): {
      const id = Number(BigInt("0x" + data.slice(-64)));
      return encodeAbiParameters(parseAbiParameters("address, bytes32, uint256, bool"), [id === 1 ? OTHER : US, `0x${word(0)}`, 0n, false]);
    }
    case selector("getJuror(address)"):
      return encodeAbiParameters(parseAbiParameters("uint96[]"), [courts]);
    default: throw new Error(`unexpected call ${data.slice(0, 10)}`);
  }
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "gnosis-int-"));
  hang = false;
  period = 1;
  courts = [];
  rpcTargets = new Set();
  files = {
    [META]: JSON.stringify({ question: "Who?", fileURI: `/ipfs/${POLICY}/rules.txt`, rulingOptions: { type: "single-select", titles: ["Buyer", "Seller"] } }),
    [`${POLICY}/rules.txt`]: "primary document text",
    [COURT]: "court policy text",
  };
  server = createServer((req, res) => {
    if (req.method === "GET") {
      const body = files[req.url.replace("/ipfs/", "")];
      res.statusCode = body ? 200 : 404;
      return res.end(body);
    }
    if (hang) return; // never answers
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => {
      const { method, params } = JSON.parse(body);
      const target = params?.[0]?.to ?? params?.[0]?.address;
      if (target) rpcTargets.add(target.toLowerCase());
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: rpcResult(method, params) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;

  mkdirSync(join(tmp, "bin"));
  writeFileSync(join(tmp, "evidence.json"), "[]");
  writeFileSync(join(tmp, "bin", "kleros"), `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync("${tmp}/kleros-calls", a.slice(0, 2).join(" ") + "\\n");
if (a[a.indexOf("--chain") + 1] !== "gnosis") process.exit(9);
const key = a.slice(0, 2).join(" ");
const out = { "dispute policy": { metaEvidenceUri: "/ipfs/${META}" }, "court get": { policy: a[2] === "21" ? "${COURT}" : null }, "evidence list": { items: JSON.parse(fs.readFileSync("${tmp}/evidence.json")), hasMore: false }, "dispute get": { items: [] } };
console.log(JSON.stringify(out[key]));
`, { mode: 0o755 });
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(lock, { force: true });
});

function start(script, args = [], env = {}) {
  const child = spawn(process.execPath, [join(ROOT, script), ...args], {
    env: {
      PATH: join(tmp, "bin") + delimiter + process.env.PATH, HOME: tmp,
      WORKDIR: tmp, COURT_ID: "34", KLEROS_JUROR_HOME: tmp, KLEROS_JUROR_ADDRESS: US,
      NETWORKS: "gnosis", GNOSIS_RPC_URLS: JSON.stringify([url]), RPC_URLS: '["http://127.0.0.1:1"]',
      IPFS_GATEWAYS: JSON.stringify([`${url}/ipfs/`]), ...env,
    },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const done = new Promise((r) => child.on("close", (code) => r({ code, stdout, stderr })));
  return { child, done };
}

describe("Gnosis entry scripts", () => {
  it("NETWORKS=gnosis scans KlerosLiquid, keeps our seats and alerts without V2 instructions", async () => {
    const r = await start("monitor.mjs").done;
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect([...rpcTargets]).toEqual([LIQUID]);
    expect(JSON.parse(readFileSync(join(tmp, `state-gnosis-${US.slice(2, 10)}.json`), "utf8"))).toEqual({ lastBlock: 1000, seen: { "5/0": [0, 2] }, staked: false });
    expect(r.stdout).toContain("KLEROS COURT V1 · GNOSIS");
    expect(r.stdout).toContain("https://gnosisscan.io/tx/0xdraw");
    expect(r.stdout).not.toContain("kleros-juror");
  });

  it("NETWORKS=gnosis never votes through the V2 CLI, nor with a seat that is not ours", async () => {
    writeFileSync(join(tmp, "bin", "kleros-juror"), `#!/bin/sh\ntouch ${tmp}/v2-cli-used\n`, { mode: 0o755 });
    writeFileSync(join(tmp, "key"), `0x${"42".repeat(32)}`);
    writeFileSync(join(tmp, `state-gnosis-${US.slice(2, 10)}.json`), JSON.stringify({ lastBlock: 1, seen: { "5/0": [1] } }));
    mkdirSync(join(tmp, "dossiers", "gnosis-5-r0"), { recursive: true });
    writeFileSync(join(tmp, "dossiers", "gnosis-5-r0", "decision.json"), JSON.stringify({ dispute: 5, round: 0, choice: 1 }));
    const r = await start("phase-c-executor.mjs", [], { PHASE_C_BROADCAST: "1" }).done;
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/draw 5\/0: ERROR vote 1 belongs to .*, not to our key/);
    expect(existsSync(join(tmp, "v2-cli-used"))).toBe(false);
  });

  it("tells the operator once when we lose our stake", async () => {
    const tick = async () => (await start("monitor.mjs", ["--dispatch"], { AGENT_BIN: "true" }).done).stdout;
    expect(await tick()).not.toContain("STAKE");
    courts = [21n];
    expect(await tick()).not.toContain("STAKE");
    courts = [];
    expect(await tick()).toContain("⚠️ KLEROS COURT V1 · GNOSIS: NOS QUEDAMOS SIN STAKE");
    expect(await tick()).not.toContain("STAKE");
  }, 15_000);

  it.each([["monitor.mjs", ["--status"]], ["bin/kleros-monitor.mjs", ["monitor", "--status"]]])("%s --status shows both networks, even while a tick holds the lock", async (script, args) => {
    writeFileSync(lock, "");
    writeFileSync(join(tmp, `state-${US.slice(2, 10)}.json`), JSON.stringify({ lastBlock: 7, seen: {} }));
    writeFileSync(join(tmp, `state-gnosis-${US.slice(2, 10)}.json`), JSON.stringify({ lastBlock: 8, seen: { "5/0": [0, 2] } }));
    const r = await start(script, args, { NETWORKS: "arbitrum,gnosis", RPC_URLS: JSON.stringify([url]) }).done;
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.stdout).toContain("KLEROS COURT V2 · juror");
    expect(r.stdout).toContain("KLEROS COURT V1 · GNOSIS · juror");
    expect(r.stdout).toMatch(/Disputa 5 · Ronda 0[^]*commit \(1\)/);
    expect(existsSync(lock)).toBe(true);
  }, 15_000);

  describe("dispatch: the script downloads, the agent decides", () => {
    const dir = () => join(tmp, "dossiers", "gnosis-5-r0");
    const agentRuns = () => (existsSync(join(dir(), "agent-runs.jsonl")) ? readFileSync(join(dir(), "agent-runs.jsonl"), "utf8").match(/"spawned"/g)?.length ?? 0 : 0);
    const chunkCount = () => JSON.parse(readFileSync(join(dir(), "manifest.json"), "utf8")).chunkCount;
    const tick = () => start("monitor.mjs", ["--dispatch"], { AGENT_BIN: "true" }).done;

    it("waits without an agent while there is no evidence, and launches it as soon as there is", async () => {
      period = 0;
      expect(await tick()).toMatchObject({ code: 0, stdout: "", stderr: "" });
      expect([agentRuns(), chunkCount()]).toEqual([0, 0]);
      files[`Qm${"d".repeat(44)}`] = "the contract says so";
      writeFileSync(join(tmp, "evidence.json"), JSON.stringify([{ id: "1", fileUri: `/ipfs/Qm${"d".repeat(44)}` }]));
      expect((await tick()).stdout).toContain("spawned agent for gnosis dispute 5 round 0");
      expect(agentRuns()).toBe(1);
      expect(chunkCount()).toBeGreaterThan(0);
    }, 15_000);

    it("launches the agent when commit starts, even without evidence", async () => {
      await tick();
      expect(agentRuns()).toBe(1);
      expect(chunkCount()).toBeGreaterThan(0);
    });

    it.each([[0, "evidence"], [1, "commit"]])("never takes a failed evidence query for no evidence (period %i, %s)", async (current) => {
      period = 0;
      await tick(); // nobody submitted anything yet
      expect(agentRuns()).toBe(0);
      period = current;
      writeFileSync(join(tmp, "evidence.json"), "not json"); // the query fails
      await tick();
      expect(existsSync(join(dir(), "manifest.json"))).toBe(false);
      expect(agentRuns()).toBe(1);
    }, 15_000);

    it("does not spend time on alert details that this mode never prints", async () => {
      await tick();
      expect(readFileSync(join(tmp, "kleros-calls"), "utf8")).not.toContain("dispute get");
    });

    it("launches the agent to download it itself when the script fails", async () => {
      period = 0;
      delete files[META];
      await tick();
      expect(agentRuns()).toBe(1);
    });
  });

  it("a stopped monitor releases its lock, so the next tick is not skipped", async () => {
    hang = true;
    const { child, done } = start("monitor.mjs", ["--dispatch"]);
    await expect.poll(() => existsSync(lock), { timeout: 10_000 }).toBe(true);
    child.kill("SIGTERM");
    await done;
    expect(existsSync(lock)).toBe(false);
  }, 15_000);

  it("builds the V1 dossier with criteria, primary document and the policy of the dispute's court", async () => {
    const r = await start("dossier-builder.mjs", ["5", "0"]).done;
    expect(r).toMatchObject({ code: 0, stderr: "" });
    const dir = join(tmp, "dossiers", "gnosis-5-r0");
    const template = JSON.parse(readFileSync(join(dir, "template.json"), "utf8"));
    expect(template.answers.map((a) => a.title)).toEqual(["Buyer", "Seller"]);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(manifest.warnings).toEqual([]);
    const chunks = Array.from({ length: manifest.chunkCount }, (_, i) => readFileSync(join(dir, "chunks", `chunk-00${i}.txt`), "utf8")).join("");
    expect(chunks).toContain("primary document text");
    expect(chunks).toContain("court policy text");
  });

  it("without any evidence, the dossier stays unfinished only while the evidence period is open", async () => {
    const chunkCount = async () => {
      const r = await start("dossier-builder.mjs", ["5", "0"]).done;
      expect(r).toMatchObject({ code: 0, stderr: "" });
      return JSON.parse(readFileSync(join(tmp, "dossiers", "gnosis-5-r0", "manifest.json"), "utf8")).chunkCount;
    };
    period = 0;
    expect(await chunkCount()).toBe(0);
    period = 1;
    expect(await chunkCount()).toBeGreaterThan(0);
  });

  it("leaves no manifest when the MetaEvidence is unavailable, so the next tick retries", async () => {
    delete files[META];
    const r = await start("dossier-builder.mjs", ["5", "0"]).done;
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("could not fetch MetaEvidence");
    expect(existsSync(join(tmp, "dossiers", "gnosis-5-r0", "manifest.json"))).toBe(false);
  });

  it("with both networks enabled, a dead Arbitrum RPC does not hide the Gnosis draw", async () => {
    const r = await start("monitor.mjs", [], { NETWORKS: "arbitrum,gnosis" }).done;
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/\[arbitrum\] .*ERROR/);
    expect(r.stdout).toContain("KLEROS COURT V1 · GNOSIS");
  }, 30_000);
});
