// Appeal review on Gnosis (Kleros V1), against a fake chain.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, parseAbiParameters as types, toEventSelector, toFunctionSelector } from "viem";

const US = "0x606D2DD4Ca178349b327Ed7ACacf68058bd748Bc", OTHER = `0x${"11".repeat(20)}`, PROXY = `0x${"99".repeat(20)}`;
const FUNDED = toEventSelector("event RulingFunded(uint256 indexed,uint256 indexed,uint256 indexed)");
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const sel = (sig) => toFunctionSelector(`function ${sig}`);
let workdir, dir, chain;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "v1-appeal-"));
  dir = join(workdir, "dossiers", "gnosis-5-r0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(workdir, "state-gnosis-606d2dd4.json"), JSON.stringify({ lastBlock: 1, seen: { "5/0": [0] } }));
  writeFileSync(join(dir, "decision.json"), JSON.stringify({ dispute: 5, round: 0, choice: 1 }));
  chain = { period: 3, ruling: 1n, tied: false, funded: [], isProxy: true, rpcDown: false, externalID: 5n, rounds: [3n], lastVoted: true };
  for (const [k, v] of Object.entries({ WORKDIR: workdir, KLEROS_NETWORK: "gnosis", KLEROS_JUROR_ADDRESS: US })) vi.stubEnv(k, v);
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ payload: { justifications: [{ voteID: 2, justification: "I read clause 9." }] } })));
});
afterEach(() => {
  vi.doUnmock("../helpers/rpc.mjs");
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(workdir, { recursive: true, force: true });
});

function call({ to, data }) {
  const enc = (t, v) => encodeAbiParameters(types(t), v);
  if (to === PROXY) {
    if (!chain.isProxy) throw new Error("execution reverted");
    if (data.startsWith(sel("externalIDtoLocalID(uint256)"))) return enc("uint256", [77n]);
    if (data.startsWith(sel("disputes(uint256)"))) return enc("bytes, bool, uint256, uint256", ["0x", false, 0n, chain.externalID]);
  }
  switch (data.slice(0, 10)) {
    case sel("disputes(uint256)"): return enc("uint96, address, uint256, uint8, uint256, uint256, uint256, bool", [21n, PROXY, 2n, chain.period, BigInt(Math.floor(Date.now() / 1000) - 600), 3n, 3n, false]);
    case sel("getDispute(uint256)"): return enc("uint256[], uint256[], uint256[], uint256[], uint256[], uint256[]", [chain.rounds, [], [], [], [], []]);
    case sel("getVoteCounter(uint256,uint256)"): expect(BigInt(`0x${data.slice(-64)}`)).toBe(BigInt(chain.rounds.length - 1)); return enc("uint256, uint256[], bool", [chain.ruling, [], chain.tied]);
    case sel("getVote(uint256,uint256,uint256)"): {
      const id = Number(BigInt(`0x${data.slice(-64)}`));
      return enc("address, bytes32, uint256, bool", [id ? OTHER : US, word(0), id ? 2n : 1n, id !== 2 || chain.lastVoted]);
    }
    default: throw new Error(`unexpected call ${data.slice(0, 10)}`);
  }
}

async function tick() {
  vi.resetModules();
  vi.doMock("../helpers/rpc.mjs", () => ({
    rpcWithRetry: async (method, [p]) => {
      if (method === "eth_blockNumber") return "0xf4240";
      if (method === "eth_call") return call(p);
      if (chain.rpcDown) throw new Error("logs unavailable");
      expect(p).toMatchObject({ address: PROXY, topics: [FUNDED, word(77), word(chain.rounds.length - 1)] });
      // Appeal started 600 s ago, at most 150 blocks: the window must cover it.
      expect(1_000_000 - Number(BigInt(p.fromBlock))).toBeGreaterThanOrEqual(150);
      expect(p.toBlock).toBe("latest");
      return chain.funded.map((c) => ({ topics: [FUNDED, word(77), word(0), word(c)] }));
    },
  }));
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((s) => { out += s; return true; });
  try { await (await import("../phase-d-appeal-review.mjs")).main([]); } finally { spy.mockRestore(); }
  return out;
}
const marker = () => JSON.parse(readFileSync(join(dir, "appeal-review.json"), "utf8"));

describe("appeal review on Gnosis", () => {
  it("stays silent and keeps watching while our choice wins and nobody funds another", async () => {
    chain.funded = [1];
    expect(await tick()).toBe("");
    expect(marker()).toMatchObject({ provisional: true, ruling: 1 });
    chain.period = 4;
    expect(await tick()).toBe("");
    expect(marker().provisional).toBeUndefined();
  });

  it("alerts when somebody funds another choice, with the other jurors' justifications", async () => {
    await tick();
    chain.funded = [2];
    const out = await tick();
    expect(out).toContain("KLEROS COURT V1 · GNOSIS");
    expect(out).toContain("choices fondeadas = [2]");
    expect(JSON.parse(readFileSync(join(dir, "other-votes.json"), "utf8"))).toMatchObject({
      tally: { 1: 1, 2: 2 }, votes: [{ juror: OTHER, choice: 2, voteIds: [1, 2], justification: "I read clause 9." }],
    });
  });

  it("alerts when the ruling differs or is tied", async () => {
    chain.ruling = 2n;
    expect(await tick()).toContain("DIVERGE");
    chain.tied = true;
    expect(await tick()).toContain("EMPATADO");
  });

  it("asks for one review when the contract does not say who funded, and stops once it is reviewed", async () => {
    chain.isProxy = false;
    expect(await tick()).toContain("No se pudo leer el fondeo");
    writeFileSync(join(dir, "appeal-review.json"), JSON.stringify({ reviewed: true, needed: true }));
    expect(await tick()).toBe("");
  });

  it("uses the last round for the ruling and the funding after a previous appeal", async () => {
    chain.rounds = [3n, 7n];
    chain.funded = [2];
    expect(await tick()).toContain("choices fondeadas = [2]");
  });

  it("does not trust a contract that maps our dispute to another one", async () => {
    chain.externalID = 6n;
    expect(await tick()).toContain("No se pudo leer el fondeo");
  });

  it("still shows the votes when the justification service is down, and skips seats that did not vote", async () => {
    vi.stubGlobal("fetch", async () => new Response("oops", { status: 503 }));
    chain.ruling = 2n;
    chain.lastVoted = false;
    await tick();
    expect(JSON.parse(readFileSync(join(dir, "other-votes.json"), "utf8"))).toMatchObject({
      tally: { 1: 1, 2: 1 }, votes: [{ juror: OTHER, choice: 2, voteIds: [1], justification: "(no disponible: justification service answered 503)" }],
    });
  });

  it("reports a failed funding read and leaves no marker", async () => {
    chain.rpcDown = true;
    expect(await tick()).toContain("logs unavailable");
    expect(existsSync(join(dir, "appeal-review.json"))).toBe(false);
  });
});
