// Shared helper — reads a KlerosCore dispute's static header fields.
// Extracted from monitor.mjs so both Phase B (draw monitor) and Phase D
// (appeal review) can read dispute state without duplicating the ABI
// decoding logic. Read-only, no key involved.

import { keccak256, stringToHex } from "viem";
import { CORE, NETWORK } from "../config.mjs";
import { rpcWithRetry } from "./rpc.mjs";

// disputes(): the deployed proxy returns the 5 STATIC leading fields as flat words:
// (uint96 courtID, address arbitrated, uint8 period, bool ruled, uint256 lastPeriodChange)
// (the dynamic Round[] tail is truncated out by the ABI encoder for this accessor shape)
//
// Kleros V1 (KlerosLiquid) returns 8 words in another order:
// (uint96 subcourtID, address arbitrated, uint256 numberOfChoices, uint8 period,
//  uint256 lastPeriodChange, uint256 drawsInRound, uint256 commitsInRound, bool ruled)
// The period numbers are the same in both versions.
const LAYOUT = NETWORK === "arbitrum"
  ? { words: 5, period: 2, ruled: 3, lastPeriodChange: 4 }
  : { words: 8, period: 3, ruled: 7, lastPeriodChange: 4 };

export async function getDisputeHeader(disputeID) {
  const sel = keccak256(stringToHex("disputes(uint256)")).slice(0, 10);
  const arg = BigInt(disputeID).toString(16).padStart(64, "0");
  const res = await rpcWithRetry("eth_call", [{ to: CORE, data: sel + arg }, "latest"]);
  const b = res.replace(/^0x/, "");
  if (b.length < 64 * LAYOUT.words) throw new Error(`disputes(${disputeID}): unexpected returndata length ${b.length / 2}`);
  const w = [];
  for (let i = 0; i < LAYOUT.words; i++) w.push(BigInt("0x" + b.slice(i * 64, (i + 1) * 64)));
  return {
    courtID: w[0].toString(),
    arbitrated: "0x" + w[1].toString(16).padStart(40, "0").slice(-40),
    period: Number(w[LAYOUT.period]),
    ruled: w[LAYOUT.ruled] !== 0n,
    lastPeriodChange: w[LAYOUT.lastPeriodChange],
  };
}
