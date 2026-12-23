// helpers/dossier-status.mjs — Single source of truth for "is agent work
// pending on this draw?".
//
// Both the cron gate view (monitor.mjs --gate) and the agent dispatcher
// (lib/dispatcher.mjs) must agree on when a draw still needs an LLM agent.
// Keep the predicate here so the two never drift apart.
//
// The dispatch tick downloads the dossier with a script before asking.
// Phase A: no dossier, so the agent runs that script itself. Not during the
// evidence period (0) when the manifest says nobody submitted anything yet.
// Phase B (analysis): evidence or commit period (0, 1) without decision.json.
// Ruled disputes never have pending work.

import { existsSync, readFileSync } from "node:fs";
import { NETWORK } from "../config.mjs";

// Dispute IDs repeat across networks. Arbitrum keeps its original unprefixed
// names; every other network is prefixed.
export const NETWORK_PREFIX = NETWORK === "arbitrum" ? "" : `${NETWORK}-`;

/** Directory holding every artifact for one (dispute, round) draw. */
export function dossierDir(workdir, disputeID, roundID) {
  return `${workdir}/dossiers/${NETWORK_PREFIX}${disputeID}-r${roundID}`;
}

/** True when manifest.json exists and reports at least one chunk. */
export function dossierBuilt(dir) {
  const manifestPath = `${dir}/manifest.json`;
  if (!existsSync(manifestPath)) return false;
  try {
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    return (m.chunkCount || 0) > 0;
  } catch {
    return false;
  }
}

/** True when the Phase B output (decision.json) exists. */
export function hasDecision(dir) {
  return existsSync(`${dir}/decision.json`);
}

/**
 * Classify the pending agent work for a draw.
 *
 * @param {{ period?: number, ruled?: boolean } | null | undefined} dispute
 * @param {string} dir - dossier directory for the draw
 * @returns {{ phaseA: boolean, phaseB: boolean, pending: boolean, phaseHint: "A"|"B"|null }}
 */
export function pendingWork(dispute, dir) {
  const { period, ruled } = dispute ?? { ruled: true };
  const built = dossierBuilt(dir);
  const awaitingEvidence = !built && period === 0 && existsSync(`${dir}/manifest.json`);
  if (ruled || awaitingEvidence) return { phaseA: false, phaseB: false, pending: false, phaseHint: null };
  const phaseA = !built;
  // Period 2 (vote): Phase C is fully deterministic — agent does NOT act here.
  const phaseB = (period === 0 || period === 1) && !hasDecision(dir);
  const pending = phaseA || phaseB;
  return { phaseA, phaseB, pending, phaseHint: phaseA ? "A" : phaseB ? "B" : null };
}
