// helpers/our-votes.mjs — which vote IDs of a round belong to a juror.
//
// Always read from the chain, never from a Draw log alone: a scan can see only
// part of a round's draws. V2 keeps the drawn jurors of a round as a list; V1
// stores one record per vote. Read-only.

import { encodeFunctionData, decodeFunctionResult } from "viem";
import { CORE, NETWORK } from "../config.mjs";
import LIQUID_ABI from "../abis/kleros-liquid.mjs";
import ROUND_ABI from "../abis/round.mjs";
import { rpcWithRetry } from "./rpc.mjs";

async function read(abi, functionName, args) {
  const data = encodeFunctionData({ abi, functionName, args });
  const res = await rpcWithRetry("eth_call", [{ to: CORE, data }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: res });
}

async function drawnJurors(disputeID, round) {
  if (NETWORK === "arbitrum") {
    return (await read(ROUND_ABI, "getRoundInfo", [BigInt(disputeID), BigInt(round)])).drawnJurors || [];
  }
  const [votesLengths] = await read(LIQUID_ABI, "getDispute", [BigInt(disputeID)]);
  const votes = [];
  for (let id = 0n; id < votesLengths[round]; id++) {
    votes.push(read(LIQUID_ABI, "getVote", [BigInt(disputeID), BigInt(round), id]));
  }
  return (await Promise.all(votes)).map(([account]) => account);
}

/** V1 only: whether `juror` has stake in any court. */
export async function isStaked(juror) {
  return (await read(LIQUID_ABI, "getJuror", [juror])).length > 0;
}

/** Vote IDs of `juror` in one round, ascending. */
export async function getOurVoteIDs(disputeID, round, juror) {
  const ours = juror.toLowerCase();
  return (await drawnJurors(disputeID, round)).flatMap((account, id) => (account.toLowerCase() === ours ? [id] : []));
}
