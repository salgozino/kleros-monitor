// helpers/our-votes.mjs — which vote IDs of a round belong to a juror.
//
// Always read from the chain, never from a Draw log alone: a scan can see only
// part of a round's draws. V2 keeps the drawn jurors of a round as a list; V1
// stores one record per vote. Read-only.

import { NETWORK } from "../config.mjs";
import ROUND_ABI from "../abis/round.mjs";
import { read, readSeats } from "./kleros-liquid.mjs";

async function drawnJurors(disputeID, round) {
  if (NETWORK !== "arbitrum") return (await readSeats(disputeID, round)).map((seat) => seat.account);
  return (await read("getRoundInfo", [BigInt(disputeID), BigInt(round)], { abi: ROUND_ABI })).drawnJurors || [];
}

/** Vote IDs of `juror` in one round, ascending. */
export async function getOurVoteIDs(disputeID, round, juror) {
  const ours = juror.toLowerCase();
  return (await drawnJurors(disputeID, round)).flatMap((account, id) => (account.toLowerCase() === ours ? [id] : []));
}
