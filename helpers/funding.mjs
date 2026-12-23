// helpers/funding.mjs — Reads which choices have been FUNDED for an appeal
// (DisputeKit.getFundedChoices) so Phase D can notice the one thing that can
// still flip a coherent-looking ruling while the appeal window is open:
// somebody funding a choice that is NOT the current winner.
//
// Verified live on dispute #339 (2026-11-09): we voted "Yes" with the 3-1-1
// majority, Phase D marked the dispute "coherent" at the instant it entered
// Appeal and never looked again; 3h later 0x9f4f…6ca4 called
// fundAppeal(339, 1) funding only "No" and the ruling flipped to "No" when the
// window closed. getFundedChoices(339) = [1] is exactly that signal.
//
// We deliberately do NOT use currentRuling().overridden: it only turns true
// once the window has closed, i.e. when it is too late to react.
//
// Read-only, no key involved.

import { encodeFunctionData, decodeFunctionResult } from "viem";
import { rpcWithRetry } from "./rpc.mjs";
import { getDisputeKitAddress } from "./votes.mjs";

const FUNDED_CHOICES_ABI = [{
  type: "function", name: "getFundedChoices", stateMutability: "view",
  inputs: [{ type: "uint256" }], outputs: [{ type: "uint256[]" }],
}];

// Returns the funded choices as an array of Numbers (possibly empty).
// `roundID` is only used to resolve which DisputeKit the round runs on.
export async function getFundedChoices(disputeID, roundID = 0) {
  const kit = await getDisputeKitAddress(disputeID, roundID);
  const data = encodeFunctionData({ abi: FUNDED_CHOICES_ABI, functionName: "getFundedChoices", args: [BigInt(disputeID)] });
  const res = await rpcWithRetry("eth_call", [{ to: kit, data }, "latest"]);
  return decodeFunctionResult({ abi: FUNDED_CHOICES_ABI, functionName: "getFundedChoices", data: res }).map(Number);
}

// Pure: funded choices that are NOT the currently winning ruling.
// An opponent funding the winner's own choice is harmless; funding any other
// choice is what can overturn (or force a round 2 against) the current ruling.
export function opposingFunding(fundedChoices, winningRuling) {
  return fundedChoices.filter((c) => c !== Number(winningRuling));
}

// Stable string used to alert once per distinct funding situation.
export function fundingSignature(fundedChoices) {
  return [...fundedChoices].sort((a, b) => a - b).join(",");
}
