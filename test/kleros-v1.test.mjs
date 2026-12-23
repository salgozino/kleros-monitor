// Kleros V1 (KlerosLiquid on Gnosis) reads: dispute header, our votes, ballot.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { encodeAbiParameters, parseAbiParameters } from "viem";

const US = "0x606D2DD4Ca178349b327Ed7ACacf68058bd748Bc";
const OTHER = "0x245314a76FC9b8e48Fea7Abb3B9B07E34E13d8C6";
const ZERO32 = "0x" + "0".repeat(64);
let calls;

function mockRpc(answers) {
  calls = [];
  vi.doMock("../helpers/rpc.mjs", () => ({
    rpcWithRetry: async (method, [{ to, data }]) => {
      calls.push(to);
      return answers(data);
    },
  }));
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("KLEROS_NETWORK", "gnosis");
  vi.stubEnv("KLEROS_JUROR_ADDRESS", US);
});
afterEach(() => {
  vi.doUnmock("../helpers/rpc.mjs");
  vi.unstubAllEnvs();
});

describe("contract selection", () => {
  it("Gnosis always uses KlerosLiquid, even when CORE overrides the Arbitrum address", async () => {
    const { loadConfig } = await import("../config.mjs");
    const env = { WORKDIR: "/w", COURT_ID: "34", KLEROS_JUROR_HOME: "/h", CORE: "0xabc", EVIDENCE_CHAIN: "arbitrum-one" };
    const gnosis = loadConfig({ ...env, KLEROS_NETWORK: "gnosis" });
    expect(gnosis.CORE).toBe("0x9C1dA9A04925bDfDedf0f6421bC7EEa8305F9002");
    expect(gnosis.EVIDENCE_CHAIN).toBe("gnosis");
    expect(loadConfig(env).CORE).toBe("0xabc");
  });
});

describe("getDisputeHeader on V1", () => {
  it("reads the KlerosLiquid layout, where the number of choices precedes the period", async () => {
    mockRpc(() => encodeAbiParameters(
      parseAbiParameters("uint96, address, uint256, uint8, uint256, uint256, uint256, bool"),
      [21n, OTHER, 2n, 1, 1700000000n, 3n, 0n, false],
    ));
    const { getDisputeHeader } = await import("../helpers/dispute.mjs");
    expect(await getDisputeHeader("1117")).toEqual({
      courtID: "21", arbitrated: OTHER.toLowerCase(), period: 1, ruled: false, lastPeriodChange: 1700000000n,
    });
    expect(calls).toEqual(["0x9C1dA9A04925bDfDedf0f6421bC7EEa8305F9002"]);
  });
});

describe("getOurVoteIDs on V1", () => {
  it("returns only our seats in the requested round", async () => {
    const seats = { 0: [US], 1: [OTHER, US, US] };
    const uints = parseAbiParameters("uint256[], uint256[], uint256[], uint256[], uint256[], uint256[]");
    mockRpc((data) => {
      const words = data.slice(10).match(/.{64}/g).map((w) => Number(BigInt("0x" + w)));
      if (words.length === 1) return encodeAbiParameters(uints, [[1n, 3n], [], [], [], [], []]);
      return encodeAbiParameters(parseAbiParameters("address, bytes32, uint256, bool"), [seats[words[1]][words[2]], ZERO32, 0n, false]);
    });
    const { getOurVoteIDs } = await import("../helpers/our-votes.mjs");
    expect(await getOurVoteIDs("7", 1, US)).toEqual([1, 2]);
  });
});

describe("ballotAnswers", () => {
  const load = async () => (await import("../helpers/meta-evidence.mjs")).ballotAnswers;

  it("maps single-select titles to answers, so choice N is answers[N-1]", async () => {
    const ballotAnswers = await load();
    const rulingOptions = { type: "single-select", titles: ["Refund", "Pay"], descriptions: ["r", "p"] };
    expect(ballotAnswers({ rulingOptions })).toEqual([{ title: "Refund", description: "r" }, { title: "Pay", description: "p" }]);
    expect(ballotAnswers({ rulingOptions: { titles: ["Yes", "No"] } })).toEqual([{ title: "Yes", description: "" }, { title: "No", description: "" }]);
  });

  it.each([
    ["another ballot type", { rulingOptions: { type: "multiple-select", titles: ["a", "b"] } }],
    ["no ruling options", { question: "?" }],
    ["a ballot computed by a script", { dynamicScriptURI: "/ipfs/Qm", rulingOptions: { titles: ["a", "b"] } }],
  ])("offers no answers for %s, so the vote is halted and reported", async (_name, metaEvidence) => {
    expect((await load())(metaEvidence)).toEqual([]);
  });
});

describe("ipfsPath", () => {
  it("keeps the file path inside a directory and drops the gateway", async () => {
    const { ipfsPath } = await import("../helpers/ipfs.mjs");
    const cid = "QmTsPLwhozEqjWnYKsnamZiJW47LFT7LzkQhKw5ygQxqyH";
    expect(ipfsPath(`${cid}/policy.json`)).toBe(`${cid}/policy.json`);
    expect(ipfsPath(`/ipfs/${cid}`)).toBe(cid);
    expect(ipfsPath(`ipfs://${cid}/a/b.pdf`)).toBe(`${cid}/a/b.pdf`);
    expect(ipfsPath(`https://cdn.kleros.link/ipfs/${cid}/x%20y.pdf`)).toBe(`${cid}/x%20y.pdf`);
    expect(ipfsPath(`/ipfs/${cid}/Juror Guide.pdf`)).toBe(`${cid}/Juror Guide.pdf`);
    // Dot segments would leave the CID and fetch mutable content from the gateway.
    expect(ipfsPath(`/ipfs/${cid}/../../ipns/evil`)).toBe(null);
    expect(ipfsPath(`/ipfs/${cid}/%2e%2e/%2E./ipns/evil`)).toBe(null);
    expect(ipfsPath(`/ipfs/${cid}/..\\..\\..\\ipns\\evil`)).toBe(null);
    expect(ipfsPath(`/ipfs/${cid}/.\t./.\t./ipns/evil`)).toBe(null);
    expect(ipfsPath(`/ipfs/${cid}/.. `)).toBe(null);
    expect(ipfsPath("https://example.com/a.pdf")).toBe(null);
    expect(ipfsPath(null)).toBe(null);
  });
});
