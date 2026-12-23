// helpers/our-votes.mjs — which vote IDs of a round belong to a juror.
//
// Always read from the chain, never from a Draw log alone: a scan can see only
// part of a round's draws. V2 keeps the drawn jurors of a round as a list; V1
// stores one record per vote. Read-only.

import { encodeFunctionData, decodeFunctionResult, parseAbi } from "viem";
import { CORE, NETWORK } from "../config.mjs";
import ROUND_ABI from "../abis/round.mjs";
import { rpcWithRetry } from "./rpc.mjs";

const V1_ABI = parseAbi([
  "function getDispute(uint256) view returns (uint256[] votesLengths, uint256[], uint256[], uint256[], uint256[], uint256[])",
  "function getVote(uint256, uint256, uint256) view returns (address account, bytes32 commit, uint256 choice, bool voted)",
]);

async function read(abi, functionName, args) {
  const data = encodeFunctionData({ abi, functionName, args });
  const res = await rpcWithRetry("eth_call", [{ to: CORE, data }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: res });
}

async function drawnJurors(disputeID, round) {
  if (NETWORK === "arbitrum") {
    return (await read(ROUND_ABI, "getRoundInfo", [BigInt(disputeID), BigInt(round)])).drawnJurors || [];
  }
  const [votesLengths] = await read(V1_ABI, "getDispute", [BigInt(disputeID)]);
  const votes = [];
  for (let id = 0n; id < votesLengths[round]; id++) {
    votes.push(read(V1_ABI, "getVote", [BigInt(disputeID), BigInt(round), id]));
  }
  return (await Promise.all(votes)).map(([account]) => account);
}

/** Vote IDs of `juror` in one round, ascending. */
export async function getOurVoteIDs(disputeID, round, juror) {
  const ours = juror.toLowerCase();
  return (await drawnJurors(disputeID, round)).flatMap((account, id) => (account.toLowerCase() === ours ? [id] : []));
}
