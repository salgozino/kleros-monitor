// helpers/meta-evidence.mjs — resolution criteria of a Kleros V1 dispute.
//
// V1 has no dispute template: the question, the ballot and the primary document
// come from the ERC-1497 MetaEvidence of the arbitrable. It is reshaped here to
// what the rest of the pipeline reads from a V2 template (`answers`, `policyURI`).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { EVIDENCE_CHAIN } from "../config.mjs";
import { fetchIpfs, ipfsPath } from "./ipfs.mjs";

function kleros(...args) {
  const out = execFileSync("kleros", [...args, "--chain", EVIDENCE_CHAIN, "--format", "json"], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(out.toString());
}

/**
 * Choices the pipeline may vote for: choice N is the Nth answer. Empty when the
 * ballot is not a plain list, which makes the vote executor halt and report it
 * instead of voting a number whose meaning is unknown.
 */
export function ballotAnswers(metaEvidence) {
  const options = metaEvidence.rulingOptions;
  if (metaEvidence.dynamicScriptURI || !Array.isArray(options?.titles)) return [];
  if (options.type && options.type !== "single-select") return [];
  return options.titles.map((title, i) => ({ title, description: options.descriptions?.[i] ?? "" }));
}

/** Download the MetaEvidence into `dir` and return it as a template. Throws when unavailable. */
export async function fetchCriteria(disputeID, dir) {
  const { metaEvidenceUri } = kleros("dispute", "policy", String(disputeID));
  const path = ipfsPath(metaEvidenceUri);
  if (!path) throw new Error(`no MetaEvidence found for dispute ${disputeID}`);
  const file = `${dir}/meta-evidence.json`;
  if (!(await fetchIpfs(path, file))) throw new Error(`could not fetch MetaEvidence ${path}`);
  const metaEvidence = JSON.parse(readFileSync(file, "utf8"));
  return {
    uri: metaEvidenceUri,
    template: { ...metaEvidence, answers: ballotAnswers(metaEvidence), policyURI: metaEvidence.fileURI },
  };
}

/** IPFS location of the policy of a court, or null when it has none. */
export function courtPolicyUri(courtID) {
  return kleros("court", "get", String(courtID)).policy || null;
}
