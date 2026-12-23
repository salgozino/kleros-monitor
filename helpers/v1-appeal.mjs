// helpers/v1-appeal.mjs — what the appeal review needs to know, on Kleros V1.
// Same functions and results as ruling.mjs, funding.mjs and votes.mjs on V2.
// Read-only, no key involved.

import { encodeFunctionData, decodeFunctionResult, encodeEventTopics, parseAbi, toHex } from "viem";
import { CORE } from "../config.mjs";
import LIQUID_ABI from "../abis/kleros-liquid.mjs";
import { rpcWithRetry } from "./rpc.mjs";

const JUSTIFICATIONS_URL = "https://kleros-api.netlify.app/.netlify/functions/get-justifications";
const MIN_BLOCK_SECONDS = 4; // Gnosis makes a block every 5s: a safe lower bound

// V1 leaves appeal funding to the contract that created the dispute. This is
// the ArbitrableProxy interface, the one used to open standalone cases.
const PROXY_ABI = parseAbi([
  "function externalIDtoLocalID(uint256) view returns (uint256)",
  "function disputes(uint256) view returns (bytes, bool, uint256, uint256 disputeIDOnArbitratorSide)",
  "event RulingFunded(uint256 indexed localDisputeID, uint256 indexed round, uint256 indexed ruling)",
]);

async function read(functionName, args, { abi = LIQUID_ABI, to = CORE } = {}) {
  const res = await rpcWithRetry("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: res });
}

const lastRound = async (disputeID) => (await read("getDispute", [BigInt(disputeID)]))[0].length - 1;

export async function getCurrentRuling(disputeID) {
  const [winningChoice, , tied] = await read("getVoteCounter", [BigInt(disputeID), BigInt(await lastRound(disputeID))]);
  return { ruling: tied ? 0 : Number(winningChoice), tied };
}

/** Fully funded choices, or null when the arbitrable has no known way to tell. */
export async function getFundedChoices(disputeID) {
  const [, arbitrable, , , lastPeriodChange] = await read("disputes", [BigInt(disputeID)]);
  let localID;
  try {
    const proxy = { abi: PROXY_ABI, to: arbitrable };
    localID = await read("externalIDtoLocalID", [BigInt(disputeID)], proxy);
    if ((await read("disputes", [localID], proxy))[3] !== BigInt(disputeID)) return null;
  } catch (e) {
    if (/revert|execution error|"0x"/i.test(e.message)) return null;
    throw e;
  }
  const head = Number(await rpcWithRetry("eth_blockNumber", []));
  const appealBlocks = Math.ceil((Date.now() / 1000 - Number(lastPeriodChange)) / MIN_BLOCK_SECONDS) + 10;
  const logs = await rpcWithRetry("eth_getLogs", [{
    address: arbitrable,
    topics: encodeEventTopics({ abi: PROXY_ABI, eventName: "RulingFunded", args: { localDisputeID: localID, round: BigInt(await lastRound(disputeID)) } }).filter(Boolean),
    fromBlock: toHex(Math.max(0, head - appealBlocks)),
    toBlock: "latest",
  }]);
  return logs.map((l) => Number(BigInt(l.topics[3])));
}

export async function getAllVotesWithJustifications(disputeID, roundID) {
  const [votesLengths] = await read("getDispute", [BigInt(disputeID)]);
  const seats = await Promise.all(Array.from({ length: Number(votesLengths[roundID]) }, (_, id) => read("getVote", [BigInt(disputeID), BigInt(roundID), BigInt(id)])));
  let texts = new Map(), missing = "(sin justificación publicada)";
  try {
    const res = await fetch(`${JUSTIFICATIONS_URL}?chainId=100&disputeId=${disputeID}&round=${roundID}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`justification service answered ${res.status}`);
    // Each text is stored under the last vote ID of the seats it covers.
    texts = new Map((await res.json()).payload.justifications.map((j) => [seats[j.voteID]?.[0], String(j.justification)]));
  } catch (e) {
    missing = `(no disponible: ${e.message})`; // the votes are still worth showing
  }

  const tally = {}, byJuror = new Map();
  seats.forEach(([account, , choice, voted], id) => {
    if (!voted) return;
    tally[choice] = (tally[choice] || 0) + 1;
    const key = `${account}/${choice}`;
    if (!byJuror.has(key)) byJuror.set(key, { juror: account.toLowerCase(), choice: Number(choice), voteIds: [], justification: texts.get(account) ?? missing });
    byJuror.get(key).voteIds.push(id);
  });
  return { tally, votes: [...byJuror.values()] };
}
