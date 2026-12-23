#!/usr/bin/env node
// phase-d-appeal-review.mjs — Phase D: post-ruling appeal review.
//
// Trigger: ONLY when a dispute we were drawn in (and voted on) enters the
// Appeal period (period===3) on-chain. Execution (period===4) is too late —
// the appeal window is already closed, so it is explicitly NOT actionable.
//
// What it does:
//   1. Reads the shared draw-monitor state (read-only — this script never
//      writes state-<addr>.json, that belongs to Phase A/B).
//   2. For each known dispute/round sitting in Appeal, reads our own
//      decision.json (Phase B's recorded choice) and the CURRENT provisional
//      ruling on-chain (KlerosCore.currentRuling).
//   2b. If there is no decision.json at all (drawn but never voted), that
//      fact is final once the dispute is in Appeal: writes a "skipped"
//      marker and alerts exactly once. A failed dispute-header read (RPC)
//      is silently retried next tick; a failed currentRuling read or a
//      malformed decision.json is alerted and retried, never marked.
//   3. If our choice matches the ruling, it isn't tied AND nobody has funded
//      an appeal for any OTHER choice, nothing to review YET. This is NOT
//      final: while the dispute sits in Appeal the ruling can still be
//      flipped by someone funding another choice (dispute #339: we were with
//      the 3-1-1 majority, the dispute was marked "coherent" the instant it
//      entered Appeal, and 3h later a one-sided fundAppeal flipped the ruling
//      to "No"). So no marker is written here; the dispute is simply
//      re-checked every tick until it leaves Appeal. When it does leave
//      Appeal (Execution), a deterministic "coherent" marker is written so
//      the gate stops re-checking it forever.
//      Funding is read from DisputeKit.getFundedChoices; currentRuling's
//      `overridden` flag is deliberately NOT used (it only flips once the
//      window has closed — too late to act on).
//   4. If our choice DIVERGES from the ruling, OR the ruling is tied
//      (which resolves to "refuse to arbitrate" by default — see dispute
//      #217), that is a judgment call: the script prints full context so an
//      LLM-driven agent can re-read the evidence, weigh a possible appeal,
//      and report a confidence level. The agent — NOT this script — writes
//      dossiers/D-R/appeal-review.json once its review is done (same
//      separation of concerns as decision.json in Phase B: deterministic
//      code never records a judgment-based conclusion). The other jurors'
//      votes for THIS round, with their full justifications, are written to
//      dossiers/D-R/other-votes.json; the alert carries only excerpts.
//
// Safety: read-only. Never touches the private key, never broadcasts
// anything, never calls fundAppeal. Financing an appeal is always a manual,
// explicit decision by the human operator — this script only informs it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { fileURLToPath } from "node:url";
import { WORKDIR, NETWORK, NETWORKS } from "./config.mjs";
import { PERIOD_NAMES, COURT_LABELS } from "./constants.mjs";
import { loadState } from "./helpers/state.mjs";
import { getDisputeHeader } from "./helpers/dispute.mjs";
import * as v2Ruling from "./helpers/ruling.mjs";
import * as funding from "./helpers/funding.mjs";
import * as v2Votes from "./helpers/votes.mjs";
import * as v1 from "./helpers/v1-appeal.mjs";
import { deriveJuror } from "./address.mjs";
import { dossierDir as dossierPath } from "./helpers/dossier-status.mjs";
import { fanOut } from "./lib/networks.mjs";

const { getCurrentRuling, getFundedChoices, getAllVotesWithJustifications } = NETWORK === "arbitrum"
  ? { ...v2Ruling, ...funding, ...v2Votes }
  : v1;
const { opposingFunding } = funding;

// KLEROS_JUROR_ADDRESS exists ONLY for testing (simulate another juror) —
// same convention as monitor.mjs.
const OUR_JUROR = (process.env.KLEROS_JUROR_ADDRESS ?? deriveJuror()).toLowerCase();

const dossierDir = (disputeID, roundID) => dossierPath(WORKDIR, disputeID, roundID);
function markerPath(disputeID, roundID) {
  return `${dossierDir(disputeID, roundID)}/appeal-review.json`;
}
function otherVotesPath(disputeID, roundID) {
  return `${dossierDir(disputeID, roundID)}/other-votes.json`;
}
function decisionPath(disputeID, roundID) {
  return `${dossierDir(disputeID, roundID)}/decision.json`;
}

// Pure decision logic, exported for unit testing without any I/O:
// given our recorded choice and the on-chain ruling snapshot, decides
// whether a judgment-based review is required. A tie always requires
// review (it resolves to "refuse to arbitrate" by default — see dispute
// #217 — regardless of what any individual juror voted).
export function needsReview(ourChoice, ruling) {
  if (ruling.tied) return true;
  return Number(ruling.ruling) !== Number(ourChoice);
}

// Mirrors phase-c-executor.mjs's readDecision() guard: decision.json must
// carry a numeric choice and identify the same dispute/round it sits under,
// so a stray file copied from another dossier can never be compared.
// Returns an error string, or null when the shape is valid.
export function validateDecision(decision, disputeID, roundID) {
  if (!decision || typeof decision !== "object") return "decision.json is not an object";
  if (typeof decision.choice !== "number") return `decision.json choice is not a number (got ${JSON.stringify(decision.choice)})`;
  if (String(decision.dispute) !== String(disputeID) || Number(decision.round) !== Number(roundID)) {
    return `decision.json dispute/round mismatch (${decision.dispute}/${decision.round}) — refusing to compare`;
  }
  return null;
}

// Loads every known (disputeID, roundID) we were drawn in, from the SHARED
// state file (read-only). Does not mutate it.
function knownDraws() {
  const state = loadState();
  if (!state || !state.seen) return [];
  return Object.keys(state.seen).map((k) => {
    const [disputeID, roundID] = k.split("/");
    return { disputeID, roundID: Number(roundID), voteIDs: state.seen[k] };
  });
}

// Classifies one known draw. Returns null if not in Appeal, or if already
// marked (either "coherent" or "reviewed"). Otherwise returns a status
// object describing what the deterministic layer could establish.
async function classify(draw) {
  const { disputeID, roundID } = draw;
  // A marker is final EXCEPT the provisional "coherent" one (see below): that
  // one only means "no opposing funding yet" and must not stop the watch.
  if (existsSync(markerPath(disputeID, roundID))) {
    let marker = null;
    try { marker = JSON.parse(readFileSync(markerPath(disputeID, roundID), "utf8")); } catch { /* unreadable => treat as final */ }
    if (!marker || !marker.provisional) return null; // already handled
  }

  // A failed header read is a transient RPC problem, and at this point we do
  // not even know whether the dispute is in Appeal. Alerting here would fire
  // once per historical draw in state.seen during any RPC outage, so stay
  // silent: no marker is written, the draw is simply re-checked next tick.
  let dispute;
  try {
    dispute = await getDisputeHeader(disputeID);
  } catch {
    return null;
  }
  if (dispute.period !== 3) {
    // Left Appeal (Execution): the window is closed, nothing more can change.
    // Turn a provisional "coherent" marker into a final one so we stop re-checking.
    finalizeProvisionalMarker(disputeID, roundID);
    return null; // only Appeal is actionable here
  }

  if (!existsSync(decisionPath(disputeID, roundID))) {
    // We were drawn but never recorded a decision. Once the dispute is in
    // Appeal that can no longer change (the vote window is closed), so
    // retrying every tick is pointless. Mark it as skipped (deterministic
    // fact, no judgment involved) and surface it exactly once.
    const reason = "no decision.json found — we never voted in this round";
    writeSkippedMarker(disputeID, roundID, reason);
    return { disputeID, roundID, dispute, skipped: reason };
  }
  let decision;
  try {
    decision = JSON.parse(readFileSync(decisionPath(disputeID, roundID), "utf8"));
  } catch (e) {
    return { disputeID, roundID, dispute, error: `decision.json unreadable: ${e.message || e}` };
  }
  // Same shape check Phase C applies before acting: a malformed or
  // mismatched decision.json is an operator problem, so it stays an error
  // (re-alerted each tick until fixed) rather than being silently compared.
  const shapeError = validateDecision(decision, disputeID, roundID);
  if (shapeError) return { disputeID, roundID, dispute, error: shapeError };

  let ruling;
  try {
    ruling = await getCurrentRuling(disputeID);
  } catch (e) {
    return { disputeID, roundID, dispute, decision, error: `currentRuling failed: ${e.message || e}` };
  }

  // Appeal funding for any choice other than the current winner. A failed read
  // must NOT be silently treated as "no funding": it is alerted + retried.
  let funded = [];
  let fundingError = null;
  try {
    funded = await getFundedChoices(disputeID, roundID);
  } catch (e) {
    fundingError = `getFundedChoices failed: ${e.message || e}`;
  }
  // Retrying cannot help here: ask for one review instead, by hand.
  const fundingUnknown = funded === null;
  if (fundingUnknown) {
    funded = [];
    fundingError = "el contrato que creó la disputa no permite consultarlo: revisalo a mano";
  }
  const opposing = opposingFunding(funded, ruling.ruling);
  const fundingAlert = opposing.length > 0;
  const divergent = needsReview(decision.choice, ruling);
  // Cannot tell whether someone funded another choice AND nothing else already
  // calls for a review: do not pretend it is clean. Alert + retry, no marker.
  if (fundingError && !divergent && !fundingUnknown) {
    return { disputeID, roundID, dispute, decision, ruling, error: fundingError };
  }
  const reviewNeeded = divergent || fundingAlert || fundingUnknown;

  // Fetch every OTHER juror's full public justification so the agent that
  // writes appeal-review.json is never reasoning from our own verdict.md
  // alone against a bare on-chain tally. Verified live on dispute #300
  // (2026-10-20): a first-pass "alta confianza" appeal recommendation was
  // written without this — one of the other 3 jurors had flagged a specific
  // textual detail (HLTV's "Default" map-slot annotation) that directly
  // undercut our own reading, and we never saw it until asked. Best-effort:
  // an RPC failure here must NOT block the review (the agent can still work
  // from decision.json + ruling alone, just with a visible gap flagged), so
  // failures are captured as a field instead of thrown.
  let otherVotes = null;
  if (reviewNeeded) {
    try {
      const { tally, votes } = await getAllVotesWithJustifications(disputeID, roundID);
      otherVotes = { tally, votes: votes.filter((v) => v.juror !== OUR_JUROR) };
    } catch (e) {
      otherVotes = { error: `could not fetch other jurors' votes: ${e.message || e}` };
    }
  }
  // The alert only carries an excerpt of each justification; the full text
  // goes to the dossier so the agent can read every word. Rewritten on each
  // tick until the review marker exists, so it always reflects the chain.
  if (otherVotes && !otherVotes.error) {
    try {
      writeFileSync(
        otherVotesPath(disputeID, roundID),
        JSON.stringify({ dispute: disputeID, round: roundID, tally: otherVotes.tally, votes: otherVotes.votes }, null, 2),
      );
      otherVotes.file = otherVotesPath(disputeID, roundID);
    } catch (e) {
      otherVotes.fileError = `could not write ${otherVotesPath(disputeID, roundID)}: ${e.message || e}`;
    }
  }

  return { disputeID, roundID, dispute, decision, ruling, reviewNeeded, otherVotes, funded, opposing, fundingAlert, fundingError };
}

// Both markers may be the first file ever written under this dossier (a
// never-voted round usually has no dossier directory at all), so create it.
function writeMarker(disputeID, roundID, payload) {
  mkdirSync(dossierDir(disputeID, roundID), { recursive: true });
  writeFileSync(markerPath(disputeID, roundID), JSON.stringify(payload, null, 2));
}

// Provisional: written while the dispute is still in Appeal. `provisional: true`
// tells classify() to KEEP watching for opposing appeal funding. It is rewritten
// (not alerted) every tick, so checkedAt shows the watch is alive.
function writeCoherentMarker(disputeID, roundID, ruling, decision) {
  writeMarker(disputeID, roundID, {
    reviewed: true,
    needed: false,
    provisional: true,
    reason: "our choice matches the current ruling, it is not tied and no other choice is funded (still in Appeal: re-checked every tick)",
    ourChoice: decision.choice,
    ruling: ruling.ruling,
    tied: ruling.tied,
    checkedAt: new Date().toISOString(),
  });
}

// Called once the dispute has left Appeal: the provisional marker becomes final.
function finalizeProvisionalMarker(disputeID, roundID) {
  const path = markerPath(disputeID, roundID);
  if (!existsSync(path)) return;
  let marker;
  try { marker = JSON.parse(readFileSync(path, "utf8")); } catch { return; }
  if (!marker || !marker.provisional) return;
  const { provisional, ...rest } = marker;
  writeFileSync(path, JSON.stringify({
    ...rest,
    reason: "our choice matched the ruling, it was not tied and no other choice was funded during the whole Appeal window",
    finalizedAt: new Date().toISOString(),
  }, null, 2));
}

// Written when we never voted in this round: nothing to review, and the
// fact cannot change once the dispute is in Appeal, so the gate must stop
// re-checking it. Deterministic — no judgment involved.
function writeSkippedMarker(disputeID, roundID, reason) {
  writeMarker(disputeID, roundID, {
    reviewed: true,
    needed: false,
    reason,
    checkedAt: new Date().toISOString(),
  });
}

function renderWorkerAlert(pending) {
  const lines = [];
  lines.push("🔎 REVISIÓN POST-RULING (posible apelación) — " + COURT_LABELS[NETWORK] + " 🔎");
  lines.push("");
  for (const p of pending.sort((a, b) => Number(a.disputeID) - Number(b.disputeID))) {
    lines.push(`━━━ Disputa ${p.disputeID} · Ronda ${p.roundID} ━━━`);
    if (p.error) {
      lines.push(`⚠️ ${p.error}`);
      lines.push("");
      continue;
    }
    if (p.skipped) {
      lines.push(`⏭️ ${p.skipped}`);
      lines.push("   Esta disputa entró en Apelación sin voto nuestro — no hay nada que revisar.");
      lines.push("   Queda marcada; no se vuelve a avisar.");
      lines.push("");
      continue;
    }
    lines.push(`Período actual : ${PERIOD_NAMES[p.dispute.period]} (${p.dispute.period})`);
    lines.push(`Nuestra decisión (decision.json): choice=${p.decision.choice}`);
    lines.push(`Ruling actual on-chain           : choice=${p.ruling.ruling}  tied=${p.ruling.tied}`);
    lines.push(`Dossier: ${dossierDir(p.disputeID, p.roundID)}`);
    lines.push(`Verdict publicado: ${dossierDir(p.disputeID, p.roundID)}/verdict.md`);
    lines.push("");
    if (p.fundingAlert) {
      lines.push(`💸 ALGUIEN FONDEÓ UNA APELACIÓN PARA OTRA OPCIÓN: choices fondeadas = [${p.funded.join(", ")}], ruling actual = ${p.ruling.ruling}, opciones en contra = [${p.opposing.join(", ")}].`);
      lines.push("   Con un solo lado fondeado, ese lado gana al cerrar la ventana aunque el panel haya votado otra cosa");
      lines.push("   (dispute #339). Si nadie fondea la otra opción, el ruling se da vuelta.");
    }
    if (p.ruling.tied) {
      lines.push("⚖️ El panel quedó EMPATADO — por default resuelve en 'refuse to arbitrate'.");
    } else if (Number(p.ruling.ruling) !== Number(p.decision.choice)) {
      lines.push("⚖️ El ruling actual DIVERGE de nuestro voto.");
    } else if (p.fundingAlert) {
      lines.push("⚖️ Hoy el ruling COINCIDE con nuestro voto, pero el fondeo de arriba puede darlo vuelta.");
    }
    if (p.fundingError) lines.push(`⚠️ No se pudo leer el fondeo de la apelación (${p.fundingError}); el aviso de arriba puede estar incompleto.`);
    lines.push("");
    if (p.otherVotes?.error) {
      lines.push(`⚠️ No se pudieron traer los votos/justificaciones de los demás jurados: ${p.otherVotes.error}`);
      lines.push("   Revisá igual la evidencia vos mismo, pero marcá en tu reasoning que este dato faltó.");
      lines.push("");
    } else if (p.otherVotes) {
      lines.push(`VOTOS DE TODOS LOS JURADOS (tally: ${JSON.stringify(p.otherVotes.tally)}; tu choice=${p.decision.choice}):`);
      const fullText = p.otherVotes.file ?? "on-chain (VoteCast)";
      if (p.otherVotes.file) {
        lines.push(`Justificaciones COMPLETAS (sin recortar): ${p.otherVotes.file}`);
      } else {
        lines.push(`⚠️ ${p.otherVotes.fileError} — las justificaciones completas solo están on-chain.`);
      }
      for (const v of p.otherVotes.votes) {
        lines.push(`  — jurado ${v.juror} (voteIDs ${v.voteIds.join(",")}) votó choice=${v.choice}:`);
        if (v.ambiguous) {
          lines.push("    ⚠️ AMBIGUO: otro VoteCast reclama el mismo jurado/voteID/choice (otra ronda);");
          lines.push("       no se puede saber cuál de estas justificaciones es la de esta ronda.");
        }
        const snippet = v.justification.length > 1500 ? v.justification.slice(0, 1500) + `… [truncado, completo en ${fullText}]` : v.justification;
        lines.push(`    ${snippet.replace(/\n/g, "\n    ")}`);
      }
      lines.push("");
      lines.push("⚠️ REGLA DURA: antes de escribir confidence/recommendation en appeal-review.json,");
      lines.push("   tenés que haber leído COMPLETA (no el extracto de arriba) y considerado CADA");
      lines.push("   una de las justificaciones ajenas —");
      lines.push("   no alcanza con releer tu propio verdict.md y el tally desnudo. Si alguna");
      lines.push("   justificación ajena señala un hecho o detalle textual que tu propio análisis");
      lines.push("   no haya abordado, tu reasoning tiene que responderlo explícitamente, no");
      lines.push("   ignorarlo. Una mayoría que coincide entre sí NO es automáticamente prueba de");
      lines.push("   que están en lo correcto, pero tampoco podés sostener 'confianza alta' en una");
      lines.push("   apelación sin haber confrontado sus argumentos punto por punto.");
      lines.push("");
    }
    lines.push("Próximo paso (esto lo hacés VOS, el agente, no un script):");
    lines.push("  1. Releé el dossier completo. Si hay evidencia escaneada sin texto");
    lines.push("     extraído (ver manifest.json → warnings), hacé OCR antes de concluir");
    lines.push("     (pdftoppm + tesseract, ver skill kleros-onchain-data / sesión #217).");
    lines.push("  2. Da tu nivel de confianza honesto sobre si el ruling actual es incorrecto");
    lines.push("     y si vale la pena recomendar financiar una apelación.");
    lines.push("  3. Escribí tu conclusión en:");
    lines.push(`     ${markerPath(p.disputeID, p.roundID)}`);
    lines.push('     Formato: {"reviewed": true, "needed": true, "confidence": "...",');
    lines.push('               "recommendation": "appeal" | "no-appeal", "reasoning": "..."}');
    lines.push("  4. Avisá a Koki por Telegram con tu conclusión y el tiempo restante de la");
    lines.push("     ventana de apelación (NO financiés nada vos mismo — la decisión y la tx");
    lines.push("     son suyas, siempre).");
    lines.push("");
  }
  return lines.join("\n");
}

// Stable gate view: only dispute/round/period identity + whether a review is
// still pending (no judgment-derived fields, no timestamps beyond a 5-minute
// retry bucket) so identical situations suppress the agent and only real
// transitions (new dispute entering Appeal, marker written) wake it.
function renderGateView(pending) {
  const lines = pending.map((p) => {
    const retry = ` retry=${Math.floor(Date.now() / 300000) % 1000}`;
    return `dispute=${p.disputeID} round=${p.roundID} period=3 pending-review${retry}`;
  });
  lines.sort();
  return lines.join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  const gateMode = argv.includes("--gate");

  const draws = knownDraws();
  if (!draws.length) {
    if (gateMode) process.stdout.write("no-known-draws");
    return;
  }

  const results = [];
  for (const d of draws) {
    const c = await classify(d);
    if (c) results.push(c);
  }

  // Deterministic housekeeping: mark disputes where our choice already
  // matches the (non-tied) ruling. This requires no judgment — pure
  // chain-data comparison — so the script itself may write this marker.
  const pending = [];
  for (const r of results) {
    // error: transient (RPC) or operator-fixable — retried next tick.
    // skipped: marker already written, alerted exactly once (this tick).
    if (r.error || r.skipped) { pending.push(r); continue; }
    if (!r.reviewNeeded) {
      writeCoherentMarker(r.disputeID, r.roundID, r.ruling, r.decision);
      continue;
    }
    pending.push(r);
  }

  if (gateMode) {
    process.stdout.write(pending.length ? renderGateView(pending) : "no-actionable-appeals");
    return;
  }

  if (pending.length === 0) return; // silent tick — watchdog convention
  process.stdout.write(renderWorkerAlert(pending));
}

// Standalone execution guard.
if (import.meta.url === new URL(process.argv[1], "file://").href) {
  const args = process.argv.slice(2);
  fanOut(fileURLToPath(import.meta.url), args, NETWORKS).then((done) => done || main(args)).catch((e) => {
    console.error(`[phase-d-appeal-review] ERROR: ${e.message || e}`);
    process.exitCode = 1;
  });
}
