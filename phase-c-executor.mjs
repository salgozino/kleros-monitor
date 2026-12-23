#!/usr/bin/env node
// phase-c-executor.mjs — deterministic, NO-LLM executor for Kleros voting.
//
// Runs every minute via cron (no_agent OR as the cron script). Reads the
// already-decided choice (decision.json) + on-chain state, and performs the
// on-chain action when the period is right. NEVER reasons, NEVER decides a
// choice — that is Fase B (the LLM). This is pure state-machine logic.
//
// Logic:
//   - For each known draw (dispute/round in monitor state):
//       * Read decision.json -> { dispute, round, choice }
//       * If missing -> skip (Fase B hasn't decided yet; do nothing)
//       * Vote IDs ALWAYS come from monitor state (on-chain-derived via
//         getRoundInfo), never from Fase B's output — decision.json has no
//         votes field on purpose, so a hand-written vote id can never end up
//         driving an on-chain action. This replaces the older verdict.md
//         VOTES-vs-on-chain cross-check with something stronger: there is no
//         longer a second, possibly-wrong votes source to cross-check at all.
//       * kleros-juror status -> current period + actionRequired
//       * Vote-safety guard: CHOICE must be inside the dossier's actual
//         ruling range (0..answers.length from template.json) before any
//         on-chain call. Fail-closed: if the range can't be determined, halt
//         rather than let an out-of-range choice through.
//       * period === commit(1) && not yet committed -> commit --broadcast
//       * period === vote(2)   && committed && not yet revealed -> reveal --broadcast
//       * period === execution(4) -> record it in closed-<addr>.json and never
//         query it again
//       * else -> nothing this tick
//   - A failing draw never stops the others: the error goes to the log and to
//     stderr, and the tick exits 1 so the scheduler can notify it.
//   - Anti-duplicate: always run `status` first; never re-commit/re-reveal.
//     The CLI itself refuses (ALREADY_COMMITTED / WRONG_PERIOD), but we
//     pre-check to avoid even attempting.
//
// verdict.md (same dossier dir) is passed to --justification on reveal and
// is emitted VERBATIM in the public on-chain VoteCast event — this script
// never reads or parses it, only points the CLI at the file path. Fase B is
// responsible for keeping it clean public markdown only (no session ids, no
// machine-parseable headers): whatever is in that file goes on-chain as-is.
//
// Kleros V1 (Gnosis) has no on-chain text: there the file is signed and posted to
// Kleros's justification service right before the reveal.
//
// Safety: simulate is the default; only --broadcast sends. This script is
// invoked WITH --broadcast by the cron job (the human already approved the
// on-chain action when the LLM wrote decision.json + verdict.md).
//
// Requires kleros-juror >= 0.1.0 — the minimum version that supports --home.

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { WORKDIR, KLEROS_JUROR_HOME, NETWORK, NETWORKS } from "./config.mjs";
import { dossierDir } from "./helpers/dossier-status.mjs";
import * as v1 from "./helpers/v1-voting.mjs";
import { fanOut } from "./lib/networks.mjs";
import { loadState, STATE_FILE } from "./helpers/state.mjs";

// --home flag: routes kleros-juror to the operator's key directory.
// Required since kleros-juror >= 0.1.0.
const HOME_ARGS = ["--home", KLEROS_JUROR_HOME];

// Derive CORE from config (not from constants — operator may override).
import { CORE } from "./config.mjs";

// kleros-juror only knows Kleros V2 on Arbitrum. The other networks run V1,
// where helpers/v1-voting.mjs signs with the same key.
const V2 = NETWORK === "arbitrum";

// Broadcast is controlled by env var (scheduler passes no CLI args reliably).
const BROADCAST = process.env.PHASE_C_BROADCAST === "1";

function log(msg) {
  // Write ONLY to the log file, never stdout: the cron scheduler delivers
  // stdout to Telegram, and the operator wants to hear about errors only.
  // Commits and reveals are recorded here; failures also go to stderr.
  const line = `${new Date().toISOString()} ${msg}`;
  try {
    mkdirSync(`${WORKDIR}/logs`, { recursive: true });
    writeFileSync(`${WORKDIR}/logs/phase-c.log`, line + "\n", { flag: "a" });
  } catch {}
}

// Draws whose dispute reached execution, the terminal period. Nothing can
// change for them, so they are never queried again: one status call per known
// draw made a tick take over 3 minutes with 107 draws, longer than some vote
// periods leave to reveal. Kept apart from the monitor state file, which only
// the monitor writes.
const CLOSED_FILE = join(dirname(STATE_FILE), basename(STATE_FILE).replace(/^state-/, "closed-"));

function loadClosed() {
  try {
    const keys = JSON.parse(readFileSync(CLOSED_FILE, "utf8"));
    return new Set(Array.isArray(keys) ? keys : []);
  } catch { return new Set(); }
}

function saveClosed(closed) {
  const tmp = CLOSED_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify([...closed]));
  renameSync(tmp, CLOSED_FILE);
}

// Reads dossiers/D-R/decision.json -> { dispute, round, choice }. Votes are
// intentionally NOT read from here — they always come from monitor state
// (the caller's local `votes`, itself derived from on-chain drawnJurors).
// Cross-checks dispute/round against the folder identity so a stray/copied
// decision.json from another dispute can never get acted on by mistake.
function readDecision(dispute, round) {
  const p = `${dossierDir(WORKDIR, dispute, round)}/decision.json`;
  if (!existsSync(p)) return null;
  try {
    const d = JSON.parse(readFileSync(p, "utf8"));
    if (typeof d.choice !== "number") return null;
    if (String(d.dispute) !== String(dispute) || Number(d.round) !== Number(round)) {
      log(`draw ${dispute}/${round}: decision.json dispute/round mismatch (${d.dispute}/${d.round}) — refusing to act`);
      return null;
    }
    return d;
  } catch { return null; }
}

// Read template.json answers array from the dossier for a given dispute/round.
// Returns the top-level `answers` array (non-empty) on success.
// Returns null on: file missing, JSON parse error, missing `answers`, non-array, or empty array.
// Never throws.
function readTemplateAnswers(dispute, round) {
  const p = `${dossierDir(WORKDIR, dispute, round)}/template.json`;
  try {
    const txt = readFileSync(p, "utf8");
    const obj = JSON.parse(txt);
    if (!Array.isArray(obj.answers) || obj.answers.length === 0) return null;
    return obj.answers;
  } catch {
    return null;
  }
}

function klerosStatus(dispute, round, votes) {
  const args = ["status", "--dispute", String(dispute), "--round", String(round), "--votes", votes, ...HOME_ARGS];
  try {
    const out = execFileSync("kleros-juror", args, { encoding: "utf8", timeout: 60_000 });
    return JSON.parse(out);
  } catch (e) {
    const msg = e.stdout || e.stderr || e.message || "";
    try { return JSON.parse(msg); } catch { return { parseError: msg.slice(0, 200) }; }
  }
}

function klerosCommit(dispute, round, votes, choice) {
  const base = ["commit", "--dispute", String(dispute), "--round", String(round), "--votes", votes, "--choice", String(choice), ...HOME_ARGS];
  const sim = execFileSync("kleros-juror", [...base], { encoding: "utf8", timeout: 90_000 });
  const simJson = JSON.parse(sim);
  if (!BROADCAST) return { broadcast: false, simJson };
  const out = execFileSync("kleros-juror", [...base, "--broadcast"], { encoding: "utf8", timeout: 90_000 });
  return { broadcast: true, json: JSON.parse(out) };
}

function klerosReveal(dispute, round, votes, choice) {
  const verdictPath = `${dossierDir(WORKDIR, dispute, round)}/verdict.md`;
  const base = ["reveal", "--dispute", String(dispute), "--round", String(round), "--votes", votes, "--choice", String(choice), "--justification", `@${verdictPath}`, ...HOME_ARGS];
  const sim = execFileSync("kleros-juror", [...base], { encoding: "utf8", timeout: 90_000 });
  const simJson = JSON.parse(sim);
  if (!BROADCAST) return { broadcast: false, simJson };
  const out = execFileSync("kleros-juror", [...base, "--broadcast"], { encoding: "utf8", timeout: 90_000 });
  return { broadcast: true, json: JSON.parse(out) };
}

async function processDraw(key, onchainVotes, closed) {
  const [dispute, round] = key.split("/");
  const votes = onchainVotes.join(",");
  const v = readDecision(dispute, round);
  if (!v && V2) {
    log(`draw ${key}: no decision.json yet (Fase B pending) — skip`);
    return;
  }
  const status = V2 ? klerosStatus(dispute, round, votes) : await v1.status(dispute, round, onchainVotes);
  if (status.parseError) throw new Error(`status error ${status.parseError}`);
  const period = status.period;
  if (period === "execution") {
    closed.add(key);
    saveClosed(closed);
    log(`draw ${key}: period=execution — closed, not queried again`);
    return;
  }
  const actionReq = status.actionRequired;

  // On V1 the committed choice is recovered from the chain, so a reveal needs
  // nothing from the dossier and no file problem below can stop it.
  if (!V2 && actionReq === "reveal") {
    log(`draw ${key}: REVEAL broadcast=${BROADCAST}`);
    const r = await v1.reveal(dispute, round, onchainVotes, {
      broadcast: BROADCAST,
      justificationFile: `${dossierDir(WORKDIR, dispute, round)}/verdict.md`,
    });
    log(`draw ${key}: reveal result ${JSON.stringify(r)}`);
    return;
  }
  if (!v) {
    log(`draw ${key}: no decision.json yet (Fase B pending) — skip`);
    return;
  }

  // Vote-safety guard: cross-validate CHOICE against the dossier's actual
  // ruling range before any on-chain call. Fail-closed on all failure modes.
  // NOTE: this used to ALSO cross-check VOTES (monitor state vs. whatever
  // the LLM declared in verdict.md's VOTES line) — that check is gone on
  // purpose, not by oversight: decision.json never carries a votes field at
  // all anymore, so there is no second, possibly-wrong source left to
  // disagree with `votes` above. CHOICE range is a fully separate risk (the
  // LLM picking a ruling id that doesn't exist for this dispute) and stays
  // guarded exactly as before.
  if (onchainVotes.length === 0) {
    const reason = "empty on-chain vote set";
    throw new Error(`HALT — ${reason}. NO on-chain action taken. Operator: verify dossier/state then re-run.`);
  }
  const answers = readTemplateAnswers(dispute, round);
  if (answers === null) {
    const reason = "ruling range unavailable";
    throw new Error(`HALT — ${reason}. NO on-chain action taken. Operator: verify dossier then re-run.`);
  }
  if (v.choice < 0 || v.choice > answers.length) {
    const reason = `CHOICE out of range [0..${answers.length}]`;
    throw new Error(`HALT — ${reason}. actual(decision.json)=${v.choice}. NO on-chain action taken. Operator: verify decision.json then re-run.`);
  }

  if (period === "commit" && (actionReq === "commit" || actionReq === "commit_or_reveal")) {
    log(`draw ${key}: COMMIT choice=${v.choice} broadcast=${BROADCAST}`);
    const r = V2
      ? klerosCommit(dispute, round, votes, v.choice)
      : await v1.commit(dispute, round, onchainVotes, v.choice, { broadcast: BROADCAST });
    log(`draw ${key}: commit result ${JSON.stringify(r.json || r.simJson || r).slice(0, 200)}`);
  } else if (period === "vote" && actionReq === "reveal") {
    log(`draw ${key}: REVEAL choice=${v.choice} broadcast=${BROADCAST}`);
    const r = klerosReveal(dispute, round, votes, v.choice);
    log(`draw ${key}: reveal result ${JSON.stringify(r.json || r.simJson).slice(0, 200)}`);
  } else {
    log(`draw ${key}: period=${period} actionReq=${actionReq} — wait`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const st = loadState();
  if (!st || !st.seen || Object.keys(st.seen).length === 0) {
    // Silent: nothing to do, don't notify (watchdog pattern).
    return;
  }
  const startedAt = Date.now();
  const closed = loadClosed();
  const keys = Object.keys(st.seen);
  const open = keys.filter((key) => !closed.has(key));
  let failed = 0;
  for (const key of open) {
    try {
      await processDraw(key, st.seen[key], closed);
    } catch (e) {
      // One failing draw must not cost us the votes of the others.
      // stderr plus the exit code is what the scheduler reports to the operator.
      const line = `draw ${key}: ERROR ${e.shortMessage || e.message || e}`;
      log(line);
      console.error(line);
      failed++;
      process.exitCode = 1;
    }
  }
  log(`tick: ${keys.length} draws, ${keys.length - open.length} already closed, ${failed} failed, ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

// Longer than the slowest single V2 draw (status 60s, simulate 90s, broadcast
// 90s), short enough for two more ticks in a 10-minute vote period.
const TICK_TIMEOUT_MS = 250_000;

// Standalone execution guard — runs when invoked directly via `node phase-c-executor.mjs`.
if (import.meta.url === new URL(process.argv[1], "file://").href) {
  try {
    const args = process.argv.slice(2);
    if (!(await fanOut(fileURLToPath(import.meta.url), args, NETWORKS, { timeoutMs: TICK_TIMEOUT_MS }))) await main(args);
  } catch (e) {
    log(`ERROR ${e.message || e}`);
    console.error(`ERROR ${e.message || e}`);
    process.exitCode = 1;
  }
}
