#!/usr/bin/env node
// kleros-draw-monitor — detects if OUR juror address has been drawn in a
// Kleros Court V2 dispute (Arbitrum One).
//
// How it works:
//   1. Incrementally scans KlerosCore `Draw(address indexed, uint256 indexed, uint256, uint256)`
//      logs filtered by our juror address (topic1).
//   2. Groups hits by (disputeID, roundID) and cross-checks on-chain round data
//      (getRoundInfo) to derive our exact vote IDs.
//   3. Prints an alert (with ready-to-run kleros-juror commands) ONLY when a new
//      draw appears. Silence = nothing new. Designed for a 5-minute watchdog cron
//      in no-agent mode: stdout IS the alert, empty stdout stays silent.
//
// Safety: never touches the private key, never broadcasts anything. Read-only.

import { execFile as execFileCb } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { CORE, WORKDIR, NETWORK, NETWORKS, EVIDENCE_CHAIN, loadConfig } from "./config.mjs";
import { TOPIC_DRAW, PERIOD_NAMES, COURT_LABELS, INIT_LOOKBACK_BLOCKS } from "./constants.mjs";
import { deriveJuror } from "./address.mjs";
import { rpcWithRetry } from "./helpers/rpc.mjs";
import { loadState, saveState, acquireLock, releaseLock } from "./helpers/state.mjs";
import { hex } from "./helpers/utils.mjs";
import { getDisputeHeader } from "./helpers/dispute.mjs";
import { getOurVoteIDs } from "./helpers/our-votes.mjs";
import { isStaked } from "./helpers/kleros-liquid.mjs";
import { dossierDir, dossierBuilt, pendingWork } from "./helpers/dossier-status.mjs";
import { isPidAlive, readClaim, reconcile } from "./lib/dispatcher.mjs";
import { fanOut } from "./lib/networks.mjs";

const execFile = promisify(execFileCb);

// ---------------------------------------------------------------- config ---
// KLEROS_JUROR_ADDRESS exists ONLY for testing (simulate another juror).
const juror = (process.env.KLEROS_JUROR_ADDRESS ?? deriveJuror()).toLowerCase();
const COURT_LABEL = COURT_LABELS[NETWORK];
const EXPLORER = { arbitrum: "https://arbiscan.io", gnosis: "https://gnosisscan.io" }[NETWORK];
const initLookback = Number(process.env.INIT_LOOKBACK_BLOCKS || INIT_LOOKBACK_BLOCKS[NETWORK]);

// ------------------------------------------------------------- getLogs -----
async function fetchDrawLogs(fromBlock, toBlock) {
  const params = [{
    address: CORE,
    topics: [
      TOPIC_DRAW,
      "0x" + juror.toLowerCase().replace(/^0x/, "").padStart(64, "0"), // our address
      null, // any dispute
    ],
    fromBlock: hex(fromBlock),
    toBlock: hex(toBlock),
  }];
  const logs = await rpcWithRetry("eth_getLogs", params);
  const out = [];
  for (const lg of logs) {
    const data = lg.data.replace(/^0x/, "");
    out.push({
      disputeID: BigInt(lg.topics[2]).toString(),
      roundID: Number(BigInt("0x" + data.slice(0, 64))),
      voteID: Number(BigInt("0x" + data.slice(64, 128))),
      txHash: lg.transactionHash,
      blockNumber: parseInt(lg.blockNumber, 16),
    });
  }
  return out;
}

// Scans [fromBlock..toBlock] with adaptive chunk sizes (public RPCs cap ranges).
async function scanRange(fromBlock, toBlock) {
  const events = [];
  let chunk = 50_000; // arb1.arbitrum.io accepted 50k fine; halves on failure
  let cursor = fromBlock;
  while (cursor <= toBlock) {
    const hi = Math.min(cursor + chunk - 1, toBlock);
    try {
      const evs = await fetchDrawLogs(cursor, hi);
      events.push(...evs);
      cursor = hi + 1;
      chunk = Math.min(chunk * 2, 200_000);
    } catch {
      chunk = Math.floor(chunk / 2);
      if (chunk < 5_000) throw new Error(`eth_getLogs keeps failing at block ${cursor}`);
    }
  }
  return events;
}

// ------------------------------------------------------------ rendering ----
// Optional enrichment via @kleros/agentkit (official Kleros read-only CLI):
// adds deadline, juror count and human-readable ruling options to the alert.
// Best-effort: if the binary is missing or slow, we alert anyway.
async function enrichViaAgentkit(disputeID) {
  try {
    const { stdout } = await execFile("kleros", ["dispute", "get", String(disputeID), "--chain", EVIDENCE_CHAIN, "--format", "json"], { timeout: 45_000 });
    const parsed = JSON.parse(stdout);
    const it = parsed?.items?.[0];
    if (!it) return null;
    const opts = (it.rulingOptions || [])
      .map((o) => `${o.value}=${o.title}`)
      .slice(0, 6)
      .join(" | ");
    return {
      deadline: it.deadline || null,
      jurorCount: it.round?.jurorCount ?? null,
      status: it.status || null,
      rulingLabel: typeof it.ruling === "number" || typeof it.ruling === "string" ? it.rulingLabel : null,
      options: opts || null,
    };
  } catch {
    return null;
  }
}

function renderAlert(groups, isNewMap, opts = {}) {
  const lines = [];
  lines.push(`⚖️ SORTEO EN ${COURT_LABEL} ⚖️`);
  lines.push("");
  // NOTE: this text is the hash input for the cron monitor_script gate.
  // It MUST be byte-stable within a single (dispute, round, period) state so
  // identical situations suppress the agent, and only real transitions wake it.
  // No timestamps, no "nuevo/conocido" tags, no live-majority fields here.
  for (const g of groups.sort((a, b) => Number(a.disputeID) - Number(b.disputeID))) {
    lines.push(`━━━ Disputa ${g.disputeID} · Ronda ${g.roundID} ━━━`);
    lines.push(`Votos nuestros : ${g.voteIDs.join(", ")}`);
    if (!g.dispute) {
      lines.push("(no se pudo leer el estado on-chain de la disputa en este momento)");
      lines.push("");
      continue;
    }
    lines.push(`Período actual : ${PERIOD_NAMES[g.dispute.period] ?? "?"} (${g.dispute.period})`);
    lines.push(`Corte          : ${g.dispute.courtID}   |   Ruled: ${g.dispute.ruled ? "sí" : "no"}`);
    lines.push(`Arbitrable     : ${g.dispute.arbitrated}`);
    // NOTE: lastPeriodChange is a timestamp and changes every tick — but it is
    // EXCLUDED from the monitor gate hash (see renderGateView below). Only
    // dispute/round/period identity drives wake/suppress decisions.
    if (g.enrich) {
      const e = g.enrich;
      if (e.jurorCount != null) lines.push(`Jurors en ronda: ${e.jurorCount} (votos nuestros: ${g.voteIDs.length})`);
      if (e.deadline) lines.push(`Deadline del período: ${new Date(e.deadline).toISOString().replace("T", " ").slice(0, 16)} UTC`);
      if (e.options) lines.push(`Opciones de voto: ${e.options}`);
      // Live majority deliberately omitted from gate text (changes as votes land,
      // would re-wake the agent mid-period without any new actionable state).
    }
    for (const e of g.events) lines.push(`Draw tx        : ${EXPLORER}/tx/${e.txHash}`);
    if (NETWORK === "arbitrum") {
      const votesArg = g.voteIDs.join(",");
      lines.push("");
      lines.push(`Siguiente paso (decidir el voto ANTES de actuar):`);
      lines.push(`  kleros-juror status --dispute ${g.disputeID} --round ${g.roundID} --votes ${votesArg}`);
      if (!g.dispute.ruled && g.dispute.period === 0)
        lines.push("⏱️ Estamos en EVIDENCE — con corte 34 esto dura ~10 min, MUY corto. Empezá a leer el dossier YA (no esperes a commit). No commitees todavía: el período no lo permite. Dejá el veredicto redactado y listo para el próximo tick.");
      if (!g.dispute.ruled && g.dispute.period === 1)
        lines.push("⏳ Estamos en COMMIT: la ventana suele ser CORTA (~45 min). Decidí y commiteá ya.");
      if (!g.dispute.ruled && g.dispute.period === 2)
        lines.push("⏳ Estamos en VOTE: corré `kleros-juror status` YA — te dice si hay que revelar y el deadline exacto.");
    }
    if (g.dispute.period === 4 || g.dispute.ruled)
      lines.push("ℹ️ La disputa ya está ejecutada/cerrada: solo registro informativo.");
    lines.push("");
  }
  if (opts.footer) { lines.push(opts.footer); lines.push(""); }
  return lines.join("\n");
}

// --------------------------------------------------------------- main ------
export async function main(argv = process.argv.slice(2)) {
  const statusOnly = argv.includes("--status");
  const gateMode = argv.includes("--gate");
  const dispatchMode = argv.includes("--dispatch");
  if (gateMode && dispatchMode) throw new Error("--gate and --dispatch are mutually exclusive");

  const headHex = await rpcWithRetry("eth_blockNumber", []);
  const head = parseInt(headHex, 16);

  let state = loadState();
  let firstRun = false;
  if (!state) {
    firstRun = true;
    state = { lastBlock: Math.max(0, head - initLookback), seen: {} };
  }

  // Status mode is read-only: report what we already know, enriched live.
  if (statusOnly) {
    console.log(`# ${COURT_LABEL} · juror ${juror}`);
    console.log(`# bloque escaneado hasta: ${state.lastBlock} | head actual: ${head}`);
    const keys = Object.keys(state.seen);
    console.log(`# sorteos conocidos: ${keys.length}`);
    if (!keys.length) { console.log("# sin sorteos registrados todavía."); return; }
    const groups = [];
    for (const k of keys) {
      const [d, r] = k.split("/");
      const g = { disputeID: d, roundID: Number(r), voteIDs: state.seen[k], events: [] };
      try { g.dispute = await getDisputeHeader(d); } catch { g.dispute = null; }
      groups.push(g);
    }
    const noneNew = new Map(keys.map((k) => [k, false]));
    process.stdout.write(renderAlert(groups, noneNew));
    return;
  }

  const events = await scanRange(state.lastBlock + (firstRun ? 0 : 1), head);

  // Group by dispute/round.
  const byKey = new Map();
  for (const e of events) {
    const k = `${e.disputeID}/${e.roundID}`;
    if (!byKey.has(k)) byKey.set(k, { disputeID: e.disputeID, roundID: e.roundID, voteSet: new Set(), events: [] });
    const g = byKey.get(k);
    g.voteSet.add(e.voteID);
    g.events.push(e);
  }

  // Enrich + verify vote IDs against the chain records (source of truth).
  const groups = [];
  for (const g of byKey.values()) {
    const [dispute, derived] = await Promise.all([getDisputeHeader(g.disputeID), getOurVoteIDs(g.disputeID, g.roundID, juror)]);
    g.voteIDs = derived.length ? derived : [...g.voteSet].sort((a, b) => a - b);
    g.dispute = dispute;
    groups.push(g);
  }

  // Which keys are NEW?
  const isNewMap = new Map();
  const fresh = [];
  for (const g of groups) {
    const k = `${g.disputeID}/${g.roundID}`;
    const prev = state.seen[k];
    if (!prev) { isNewMap.set(k, true); fresh.push(g); continue; }
    const newVotes = g.voteIDs.filter((v) => !prev.includes(v));
    if (newVotes.length) { isNewMap.set(k, true); fresh.push(g); }
    else isNewMap.set(k, false);
  }

  // Re-alert while a KNOWN draw (from persisted state) sits inside an actionable
  // window (un-ruled + commit=1): a missed alert must never cost us a case.
  // Incremental scans don't re-see old draws, so we check them explicitly.
  // NOTE: vote (period=2) is NOT re-alerted — Phase C handles it deterministically.
  const alreadyAlerted = new Set(fresh.map((g) => `${g.disputeID}/${g.roundID}`));
  for (const k of Object.keys(state.seen)) {
    if (alreadyAlerted.has(k)) continue;
    const [d, r] = k.split("/");
    try {
      const dispute = await getDisputeHeader(d);
      if (!dispute.ruled && dispute.period === 1) {
        fresh.push({ disputeID: d, roundID: Number(r), voteIDs: state.seen[k], events: [], dispute });
      }
    } catch { /* transient RPC failure on one dispute must not kill the tick */ }
  }

  // Best-effort enrichment (agentkit) only for what we are about to alert on.
  if (!gateMode && !dispatchMode) {
    for (const g of fresh) g.enrich = await enrichViaAgentkit(g.disputeID);
  }

  // KlerosLiquid removes every stake of a juror that misses a vote or can no
  // longer cover it, and nothing else would tell us that we stopped being drawn.
  let stakeLost = false;
  if (NETWORK !== "arbitrum" && !gateMode) {
    try {
      const staked = await isStaked(juror);
      stakeLost = Boolean(state.staked) && !staked;
      state.staked = staked;
    } catch { /* transient RPC failure: compare again next tick */ }
  }

  // Persist state BEFORE printing (crash-safety: prefer re-alert over losing one).
  for (const g of groups) state.seen[`${g.disputeID}/${g.roundID}`] = g.voteIDs;
  state.lastBlock = head;
  saveState(state);

  if (stakeLost) console.log(`⚠️ ${COURT_LABEL}: NOS QUEDAMOS SIN STAKE en todas las cortes. No nos van a sortear hasta volver a stakear.`);

  if (fresh.length === 0) {
    // Silent success: nothing new. (Watchdog convention.)
    return;
  }

  const footer = firstRun
    ? "(escaneo inicial: sorteos históricos encontrados dentro de la ventana de búsqueda)"
    : undefined;
  // Gate and dispatch modes own stdout: the alert text would pollute the
  // gate hash / the operator notification, so it is suppressed there.
  if (!gateMode && !dispatchMode) process.stdout.write(renderAlert(fresh, isNewMap, { footer }));
}

// ------------------------------------------------------- known draws ------
// Rebuild the list of draws we know about from persisted state, with a live
// dispute header for each. Shared by --gate and --dispatch so both modes see
// exactly the same set of (dispute, round) candidates.
export async function collectKnownDraws({ state = loadState(), fetchHeader = getDisputeHeader } = {}) {
  if (!state || Object.keys(state.seen).length === 0) return null;
  const draws = [];
  for (const k of Object.keys(state.seen)) {
    const [d, r] = k.split("/");
    let dispute = null;
    try { dispute = await fetchHeader(d); } catch { /* transient RPC failure: treat as unknown */ }
    draws.push({ disputeID: d, roundID: Number(r), voteIDs: state.seen[k], dispute });
  }
  return draws;
}

// Only actionable states belong in the gate view / dispatcher input. A draw
// is actionable if:
//   - it is in an active period (evidence=0, commit=1, vote=2), OR
//   - its dossier is NOT yet complete (chunkCount===0 / no manifest), meaning
//     Fase A (download) is still in progress and must keep retrying each tick.
// A draw in appeal/execution with a complete dossier is NOT actionable
// (nothing to do). Ruled disputes are never actionable.
export function actionableDraws(draws) {
  return draws.filter((g) => {
    if (!g.dispute || g.dispute.ruled) return false;
    if (g.dispute.period === 0 || g.dispute.period === 1 || g.dispute.period === 2) return true;
    // period 3 (appeal) or 4 (execution): actionable only if dossier incomplete
    return !dossierBuilt(dossierDir(WORKDIR, g.disputeID, g.roundID));
  });
}

// ------------------------------------------------------- cron monitor gate --
// When the cron job runs this file as its monitor_script, Hermes hashes the
// ENTIRE stdout: UNCHANGED output suppresses the agent tick entirely, CHANGED
// output wakes the agent with a diff. The full alert above contains volatile
// fields (deadlines rendered from agentkit, draw tx lists, footers), so the
// gate must hash a STABLE VIEW keyed only by actionable identity:
//   (disputeID, roundID, period, ruled) per known draw.
// Same view twice in a row -> silent no-op tick (no agent, no tokens).
// Any transition (new draw, commit->vote, vote->appeal, ruled) -> agent wakes.
//
// While a draw has pending agent work (see helpers/dossier-status.mjs: Fase A
// download not done, or Fase B decision.json missing in commit), keep
// re-waking the agent on a fixed cadence so a transient LLM/provider failure
// (e.g. HTTP 503) cannot strand the dispute. The `retry` suffix rotates every
// 5 minutes (deterministic, no per-second timestamp) so the gate hash changes
// roughly once per window, forcing a re-run, but stays stable enough to avoid
// spending tokens every single tick. Once the relevant work is done the suffix
// becomes `done` and the view stabilizes -> agent suppressed (work done).
export function renderGateView(fresh, { now = Date.now(), workdir = WORKDIR } = {}) {
  const lines = fresh.map((g) => {
    const period = g.dispute?.period ?? "?";
    const ruled = g.dispute?.ruled ? 1 : 0;
    const { pending } = pendingWork(g.dispute, dossierDir(workdir, g.disputeID, g.roundID));
    const retry = pending ? ` retry=${Math.floor(now / 300000) % 1000}` : " done";
    return `dispute=${g.disputeID} round=${g.roundID} period=${period} ruled=${ruled}${retry}`;
  });
  lines.sort();
  return lines.join("\n");
}

// --------------------------------------------------------- dispatch tick --
// `--dispatch`: no_agent cron mode. One isolated agent per (dispute, round)
// with pending work; see lib/dispatcher.mjs. Returns the event lines to print
// (empty array = silent tick).
export async function runDispatchTick({ draws, cfg = loadConfig(process.env), deps } = {}) {
  const known = draws ?? (await collectKnownDraws());
  if (!known) return [];
  const active = actionableDraws(known);
  await Promise.all(active.map(downloadDossier));
  return reconcile(active, cfg, deps);
}

// Download the evidence of a draw that has no dossier yet, without an LLM. If
// it fails, the agent runs the same script: see helpers/dossier-status.mjs.
async function downloadDossier({ disputeID, roundID }) {
  const dir = dossierDir(WORKDIR, disputeID, roundID);
  if (dossierBuilt(dir) || isPidAlive(readClaim(dir)?.pid)) return;
  const script = fileURLToPath(new URL("./dossier-builder.mjs", import.meta.url));
  await execFile(process.execPath, [script, disputeID, String(roundID)], { timeout: 60_000 }).catch(() => {});
}

// Standalone execution guard — runs when invoked directly via `node monitor.mjs`.
if (import.meta.url === new URL(process.argv[1], "file://").href
    && !(await fanOut(fileURLToPath(import.meta.url), process.argv.slice(2), NETWORKS))) {
  // --status only reads: it needs no lock and must answer during a tick.
  if (!process.argv.includes("--status")) acquireLock();
  // lib/networks.mjs stops a run that takes too long. Without this the lock
  // would stay and the next ticks would exit silently until it expires.
  process.once("SIGTERM", () => { releaseLock(); process.exit(143); });
  const standaloneArgv = process.argv.slice(2);
  const standaloneGate = standaloneArgv.includes("--gate");
  const standaloneDispatch = standaloneArgv.includes("--dispatch") && !standaloneArgv.includes("--status");

  main(standaloneArgv)
    .then(async () => {
      if (standaloneDispatch) {
        const lines = await runDispatchTick();
        if (lines.length) process.stdout.write(lines.join("\n") + "\n");
        return;
      }
      // --gate: cron monitor_script mode. main() already computed `fresh` but it
      // is scoped inside; re-derive the gate view from persisted state instead.
      if (!standaloneGate) return;
      const known = await collectKnownDraws();
      if (!known) {
        console.log("no-known-draws");
        return;
      }
      const actionable = actionableDraws(known);
      process.stdout.write(actionable.length ? renderGateView(actionable) : "no-actionable-draws");
    })
    .catch((e) => {
      console.error(`[kleros-draw-monitor] ERROR: ${e.message || e}`);
      process.exitCode = 1;
    })
    .finally(() => {
      // Release the single-instance lock no matter how the run ended.
      releaseLock();
    });
}
