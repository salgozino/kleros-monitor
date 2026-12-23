// The vote executor on Gnosis against an in-memory KlerosLiquid. The same flow
// runs on the real contract in gnosis-voting.fork.test.mjs, on request.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const ZERO = `0x${"0".repeat(64)}`;
const EVIDENCE = 0, COMMIT = 1, VOTE = 2;
let workdir, dir, key, us, chain, posts, service;

beforeEach(() => {
  key = generatePrivateKey();
  us = privateKeyToAccount(key).address;
  const seat = (account) => ({ account, commit: ZERO, choice: 0n, voted: false });
  chain = { period: COMMIT, choices: 2n, rounds: [[seat(us), seat(`0x${"11".repeat(20)}`), seat(us)]], sent: [], revert: false };
  posts = [];
  service = () => new Response("{}", { status: 200 });
  workdir = mkdtempSync(join(tmpdir(), "v1-vote-"));
  dir = join(workdir, "dossiers", "gnosis-5-r0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(workdir, "key"), key);
  writeFileSync(join(workdir, `state-gnosis-${us.slice(2, 10).toLowerCase()}.json`), JSON.stringify({ lastBlock: 1, seen: { "5/0": [0, 2] } }));
  writeFileSync(join(dir, "template.json"), JSON.stringify({ answers: ["a", "b", "c"] }));
  writeFileSync(join(dir, "verdict.md"), "Because.\n");
  decide(1);
  for (const [k, v] of Object.entries({ WORKDIR: workdir, KLEROS_JUROR_HOME: workdir, KLEROS_NETWORK: "gnosis", PHASE_C_BROADCAST: "1", KLEROS_JUROR_ADDRESS: "" })) vi.stubEnv(k, v);
  vi.stubGlobal("fetch", async (url, init) => { posts.push(JSON.parse(init.body)); return service(); });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.doUnmock("viem");
  vi.doUnmock("../helpers/rpc.mjs");
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(workdir, { recursive: true, force: true });
});

function decide(choice) { writeFileSync(join(dir, "decision.json"), JSON.stringify({ dispute: 5, round: 0, choice })); }

function reads({ functionName, args }) {
  if (functionName === "disputes") return [21n, us, chain.choices, chain.period, 0n, 0n, 0n, false];
  if (functionName === "getDispute") return [chain.rounds.map((r) => BigInt(r.length)), [], [], [], [], []];
  const s = chain.rounds[Number(args[1])][Number(args[2])];
  return [s.account, s.commit, s.choice, s.voted];
}

function writes({ functionName, args }) {
  chain.sent.push(functionName);
  for (const id of args[1]) {
    const s = chain.rounds.at(-1)[Number(id)];
    if (functionName === "castCommit") s.commit = args[2];
    else Object.assign(s, { choice: args[2], voted: true });
  }
  return "0xhash";
}

async function tick() {
  vi.resetModules();
  vi.doMock("../helpers/rpc.mjs", () => ({
    rpcWithRetry: async (_method, [{ data }]) => {
      const { LIQUID_ABI: abi } = await import("../helpers/kleros-liquid.mjs");
      const call = decodeFunctionData({ abi, data });
      return encodeFunctionResult({ abi, functionName: call.functionName, result: reads(call) });
    },
  }));
  vi.doMock("viem", async (original) => {
    const viem = await original();
    return {
      ...viem,
      createPublicClient: () => ({
        simulateContract: async (call) => {
          if (chain.revert) {
            const cause = new viem.ContractFunctionRevertedError({ abi: call.abi, functionName: call.functionName, message: "boom" });
            throw new viem.ContractFunctionExecutionError(cause, { abi: call.abi, args: call.args, functionName: call.functionName, contractAddress: call.address });
          }
          return { request: call };
        },
        waitForTransactionReceipt: async () => ({ status: "success" }),
      }),
      createWalletClient: () => ({ writeContract: async (call) => writes(call) }),
    };
  });
  const before = process.exitCode;
  process.exitCode = 0;
  try {
    const { main } = await import("../phase-c-executor.mjs");
    await main([]);
    return process.exitCode;
  } finally { process.exitCode = before; }
}

const seats = () => chain.rounds[0];
const output = () => readFileSync(join(workdir, "logs", "phase-c.log"), "utf8") + JSON.stringify(console.error.mock.calls);

describe("voting on Gnosis", () => {
  it("commits our seats once, then justifies and reveals the same choice", async () => {
    expect(await tick()).toBe(0);
    expect(await tick()).toBe(0);
    expect(chain.sent).toEqual(["castCommit"]);
    expect(seats()[0].commit).not.toBe(ZERO);
    expect(seats()[2].commit).toBe(seats()[0].commit);
    expect(seats()[1].commit).toBe(ZERO);
    chain.period = VOTE;
    expect(await tick()).toBe(0);
    expect(await tick()).toBe(0);
    expect(chain.sent).toEqual(["castCommit", "castVote"]);
    expect(seats().map((s) => [s.choice, s.voted])).toEqual([[1n, true], [0n, false], [1n, true]]);
    expect(posts.map((p) => p.justification)).toEqual([{ appeal: 0, disputeID: "5", justification: "Because.", voteIDs: ["0", "2"] }]);
  });

  it.each(["verdict.md", "decision.json", "template.json"])("reveals a committed vote even if %s was lost", async (file) => {
    await tick();
    chain.period = VOTE;
    rmSync(join(dir, file));
    await tick();
    expect(seats()[0]).toMatchObject({ choice: 1n, voted: true });
  });

  it("reveals the committed choice when the decision was edited, and logs that one", async () => {
    await tick();
    chain.period = VOTE;
    decide(2);
    expect(await tick()).toBe(0);
    expect(seats()[0].choice).toBe(1n);
    expect(output()).toMatch(/reveal result .*"choice":"1"/);
  });

  it("reveals and reports it when the justification is refused", async () => {
    await tick();
    chain.period = VOTE;
    service = () => new Response("bad signature", { status: 400 });
    expect(await tick()).toBe(1);
    expect(seats()[0].voted).toBe(true);
    expect(output()).toContain("justification was not published: justification service answered 400: bad signature");
  });

  it("never prints the salt or the call arguments when a vote reverts", async () => {
    await tick();
    chain.period = VOTE;
    chain.revert = true;
    expect(await tick()).toBe(1);
    expect(output()).toMatch(/ERROR .*castVote.* reverted/);
    expect(output()).not.toMatch(/\d{40,}|args:/);
  });

  it("refuses to commit a choice the contract does not accept", async () => {
    decide(3); // the ballot lists 3 answers, the contract accepts 2
    expect(await tick()).toBe(1);
    expect(chain.sent).toEqual([]);
    expect(output()).toContain("choice 3 is not accepted by the contract (0 to 2)");
  });

  it("gives up quickly on a commit it did not make, whatever the number of choices", async () => {
    chain.period = VOTE;
    chain.choices = 2n ** 256n - 2n;
    seats()[0].commit = seats()[2].commit = `0x${"77".repeat(32)}`;
    expect(await tick()).toBe(1);
    expect(chain.sent).toEqual([]);
    expect(output()).toContain("was not made with this key");
  }, 5_000);

  it("does nothing during evidence, in a past round, without a decision, or without broadcast", async () => {
    chain.period = EVIDENCE;
    expect(await tick()).toBe(0);
    chain.period = COMMIT;
    rmSync(join(dir, "decision.json"));
    expect(await tick()).toBe(0);
    decide(1);
    vi.stubEnv("PHASE_C_BROADCAST", "0");
    expect(await tick()).toBe(0);
    vi.stubEnv("PHASE_C_BROADCAST", "1");
    chain.rounds.push([]);
    expect(await tick()).toBe(0);
    expect(chain.sent).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("never reuses a salt across disputes or rounds", async () => {
    await tick();
    const first = seats()[0].commit;
    const state = join(workdir, `state-gnosis-${us.slice(2, 10).toLowerCase()}.json`);
    for (const [d, r] of [[6, 0], [5, 1]]) {
      const other = join(workdir, "dossiers", `gnosis-${d}-r${r}`);
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, "template.json"), JSON.stringify({ answers: ["a", "b"] }));
      writeFileSync(join(other, "decision.json"), JSON.stringify({ dispute: d, round: r, choice: 1 }));
      writeFileSync(state, JSON.stringify({ lastBlock: 1, seen: { [`${d}/${r}`]: [0] } }));
      chain.rounds = Array.from({ length: r + 1 }, () => [{ account: us, commit: ZERO, choice: 0n, voted: false }]);
      expect(await tick()).toBe(0);
      expect(chain.rounds.at(-1)[0].commit).not.toBe(ZERO);
      expect(chain.rounds.at(-1)[0].commit).not.toBe(first);
    }
  });
});
