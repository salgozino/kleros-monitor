// helpers/our-votes.mjs — which vote IDs of a round belong to a juror.
//
// Always read from the chain, never from a Draw log alone: a scan can see only
// part of a round's draws. V2 keeps the drawn jurors of a round as a list; V1
// stores one record per vote. Read-only.

import { encodeFunctionData, decodeFunctionResult } from "viem";
import { CORE, NETWORK } from "../config.mjs";
import ROUND_ABI from "../abis/round.mjs";
import { readSeats } from "./kleros-liquid.mjs";
import { rpcWithRetry } from "./rpc.mjs";

async function drawnJurors(disputeID, round) {
  if (NETWORK !== "arbitrum") return (await readSeats(disputeID, round)).map((seat) => seat.account);
  const data = encodeFunctionData({ abi: ROUND_ABI, args: [BigInt(disputeID), BigInt(round)] });
  const res = await rpcWithRetry("eth_call", [{ to: CORE, data }, "latest"]);
  return decodeFunctionResult({ abi: ROUND_ABI, data: res }).drawnJurors || [];
}

/** Vote IDs of `juror` in one round, ascending. */
export async function getOurVoteIDs(disputeID, round, juror) {
  const ours = juror.toLowerCase();
  return (await drawnJurors(disputeID, round)).flatMap((account, id) => (account.toLowerCase() === ours ? [id] : []));
}
