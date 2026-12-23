// Votes on the REAL KlerosLiquid contract, in a local anvil fork of Gnosis at
// the commit period of dispute 1117. Needs anvil and network access, so it only
// runs on request: GNOSIS_FORK_TEST=1 npx vitest run test/gnosis-voting.fork.test.mjs
// Only the justification service is faked. The key is a throwaway one.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http, parseAbi, encodeFunctionData, verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const LIQUID = "0x9C1dA9A04925bDfDedf0f6421bC7EEa8305F9002";
const RPC = "http://127.0.0.1:18545";
const ABI = parseAbi([
  "function getVote(uint256, uint256, uint256) view returns (address account, bytes32 commit, uint256 choice, bool voted)",
  "function disputes(uint256) view returns (uint96, address, uint256, uint8 period, uint256, uint256, uint256, bool)",
  "function passPeriod(uint256)",
]);

describe.skipIf(!process.env.GNOSIS_FORK_TEST)("voting on a Gnosis fork", () => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const client = createPublicClient({ transport: http(RPC) });
  const vote = (id) => client.readContract({ address: LIQUID, abi: ABI, functionName: "getVote", args: [1117n, 0n, BigInt(id)] });
  const period = async () => (await client.readContract({ address: LIQUID, abi: ABI, functionName: "disputes", args: [1117n] }))[3];
  const seat = (id) => ({ to: LIQUID, data: encodeFunctionData({ abi: ABI, functionName: "getVote", args: [1117n, 0n, BigInt(id)] }) });
  let anvil, workdir, dir, posted, serviceUp = true;

  async function tick() {
    vi.resetModules();
    process.exitCode = 0;
    const { main } = await import("../phase-c-executor.mjs");
    await main([]);
    const code = process.exitCode;
    process.exitCode = 0;
    return code;
  }

  beforeAll(async () => {
    anvil = spawn("anvil", ["--fork-url", "https://rpc.gnosischain.com", "--fork-block-number", "49551424", "--port", "18545", "--silent"]);
    await vi.waitFor(async () => expect(await client.getChainId()).toBe(100), { timeout: 30_000, interval: 300 });
    await client.request({ method: "anvil_setBalance", params: [account.address, "0xde0b6b3a7640000"] });
    // Hand two of the three drawn seats to the throwaway key.
    for (const id of [0, 2]) {
      const [drawn] = await vote(id);
      const { accessList } = await client.request({ method: "eth_createAccessList", params: [seat(id), "latest"] });
      for (const { address, storageKeys } of accessList) {
        for (const slot of storageKeys) {
          const value = await client.getStorageAt({ address, slot });
          if (BigInt(value) === BigInt(drawn)) {
            await client.request({ method: "anvil_setStorageAt", params: [address, slot, `0x${account.address.slice(2).padStart(64, "0")}`] });
          }
        }
      }
      expect((await vote(id))[0]).toBe(account.address);
    }
    workdir = mkdtempSync(join(tmpdir(), "fork-"));
    dir = join(workdir, "dossiers", "gnosis-1117-r0");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(workdir, "key"), key);
    writeFileSync(join(workdir, `state-gnosis-${account.address.slice(2, 10).toLowerCase()}.json`), JSON.stringify({ lastBlock: 1, seen: { "1117/0": [0, 2] } }));
    writeFileSync(join(dir, "template.json"), JSON.stringify({ answers: ["Refund", "Pay"] }));
    writeFileSync(join(dir, "decision.json"), JSON.stringify({ dispute: 1117, round: 0, choice: 1 }));
    writeFileSync(join(dir, "verdict.md"), "Because of clause 4.\n");
    for (const [k, v] of Object.entries({
      WORKDIR: workdir, KLEROS_JUROR_HOME: workdir, KLEROS_NETWORK: "gnosis", GNOSIS_RPC_URLS: JSON.stringify([RPC]), PHASE_C_BROADCAST: "0", KLEROS_JUROR_ADDRESS: "",
    })) vi.stubEnv(k, v);
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url, init) => {
      if (!String(url).includes("put-justification")) return realFetch(url, init);
      if (!serviceUp) throw new Error("service down");
      posted = { body: JSON.parse(init.body), votedAlready: (await vote(0))[3] };
      return new Response("{}", { status: 200 });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  }, 90_000);

  afterAll(() => {
    anvil?.kill();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (workdir) rmSync(workdir, { recursive: true, force: true });
  });

  it("simulates without broadcasting", async () => {
    expect(await tick()).toBe(0);
    expect((await vote(0))[1]).toBe(`0x${"0".repeat(64)}`);
  }, 60_000);

  it("commits all our seats once, without writing the salt anywhere", async () => {
    vi.stubEnv("PHASE_C_BROADCAST", "1");
    expect(await tick()).toBe(0);
    const [first, second] = [(await vote(0))[1], (await vote(2))[1]];
    expect(first).not.toBe(`0x${"0".repeat(64)}`);
    expect(second).toBe(first);
    const nonce = await client.getTransactionCount({ address: account.address });
    expect(nonce).toBe(1);
    expect(await tick()).toBe(0);
    expect(await client.getTransactionCount({ address: account.address })).toBe(nonce);
  }, 60_000);

  it("reveals even when the justification service is down, and reports it", async () => {
    await client.request({ method: "evm_increaseTime", params: [3100] });
    await client.request({ method: "evm_mine", params: [] });
    await client.request({ method: "anvil_impersonateAccount", params: [account.address] });
    await client.request({ method: "eth_sendTransaction", params: [{ from: account.address, to: LIQUID, data: encodeFunctionData({ abi: ABI, functionName: "passPeriod", args: [1117n] }) }] });
    await expect.poll(period).toBe(2);
    const snapshot = await client.request({ method: "evm_snapshot", params: [] });
    serviceUp = false;
    expect(await tick()).toBe(1);
    expect((await vote(0)).slice(2)).toEqual([1n, true]);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/1117\/0.*vote revealed.*service down/));
    serviceUp = true;
    await client.request({ method: "evm_revert", params: [snapshot] });
    expect((await vote(0))[3]).toBe(false);
  }, 90_000);

  it("reveals the committed choice, after posting the signed justification", async () => {
    // A decision edited after the commit must not break or change the reveal.
    writeFileSync(join(dir, "decision.json"), JSON.stringify({ dispute: 1117, round: 0, choice: 2 }));
    expect(await tick()).toBe(0);
    expect((await vote(0)).slice(2)).toEqual([1n, true]);
    expect((await vote(2)).slice(2)).toEqual([1n, true]);
    expect((await vote(1))[3]).toBe(false);

    expect(posted.votedAlready).toBe(false);
    const { justification, signature, derivedSignature, ...rest } = posted.body;
    expect(rest).toEqual({ account: account.address, chainId: 100, derived: account.address });
    expect(Object.entries(justification)).toEqual([["appeal", 0], ["disputeID", "1117"], ["justification", "Because of clause 4."], ["voteIDs", ["0", "2"]]]);
    expect(await verifyMessage({ address: account.address, message: JSON.stringify(justification), signature })).toBe(true);
    expect(await verifyMessage({ address: account.address, message: `Sign this to confirm derived account address ${account.address}. This will be used to provide justifications.`, signature: derivedSignature })).toBe(true);
    expect(readFileSync(join(workdir, "logs", "phase-c.log"), "utf8")).not.toMatch(/salt/i);
  }, 90_000);
});
