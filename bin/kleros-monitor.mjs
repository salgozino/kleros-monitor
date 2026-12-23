#!/usr/bin/env node
// bin/kleros-monitor.mjs — Single entry point for the kleros-monitor CLI.
//
// Subcommands:
//   monitor | watch        — scan for new draws (kleros-draw-monitor)
//   dispatch               — alias for `monitor --dispatch` (one agent per draw)
//   dossier | evidence-download — build evidence dossier for a dispute
//   vote-executor          — run the deterministic vote executor
//   doctor                 — run environment health checks
//   skill                  — harness skill generation utilities
//
// All flags after the subcommand are forwarded to the respective main().
//
// Usage:
//   kleros-monitor [monitor|watch] [flags]
//   kleros-monitor dispatch
//   kleros-monitor dossier <disputeID> [round] [flags]
//   kleros-monitor evidence-download <disputeID> [round] [flags]
//   kleros-monitor vote-executor [flags]
//   kleros-monitor doctor [--json]
//   kleros-monitor skill generate --dispute <id> --round <n> [--harness <name>] [--stdout]
//   kleros-monitor --help | -h

const USAGE = `
Usage: kleros-monitor <subcommand> [flags]

Subcommands:
  monitor, watch           Scan for new draws (Kleros Draw Monitor).
                           Flags: --status, --gate, --dispatch
                           (--gate and --dispatch are mutually exclusive)
  dispatch                 Alias for \`monitor --dispatch\`: scan, then spawn one
                           isolated agent per (dispute, round) with pending work.
                           Empty stdout = nothing happened this tick.
  dossier, evidence-download
                           Build evidence dossier for a dispute.
                           Args: <disputeID> [round]
  vote-executor            Run the deterministic vote executor.
                           Env: PHASE_C_BROADCAST=1 to broadcast on-chain.
  doctor                   Run environment health checks.
                           Flags: --json
  skill generate           Render the verdict-skill prompt for ONE draw and write
                           it to \$WORKDIR/veredict-skill.md (or print with --stdout).
                           Required: --dispute <id> --round <n>
                           Options: --harness <name> (default: hermes), --stdout

Options:
  --help, -h               Show this help and exit.
`.trim();

// The cron entry scripts own their lock, their output and the run of every
// enabled network, so they are executed as they are, never imported.
async function runEntry(script, args) {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL(`../${script}`, import.meta.url));
  process.exitCode = spawnSync(process.execPath, [path, ...args], { stdio: "inherit" }).status ?? 1;
}

const [, , subcommand, ...rest] = process.argv;

switch (subcommand) {
  case "monitor":
  case "watch":
    await runEntry("monitor.mjs", rest);
    break;

  case "dispatch":
    await runEntry("monitor.mjs", ["--dispatch", ...rest]);
    break;

  case "dossier":
  case "evidence-download": {
    const { main } = await import("../dossier-builder.mjs");
    await main(rest);
    break;
  }

  case "vote-executor":
    await runEntry("phase-c-executor.mjs", rest);
    break;

  case "doctor": {
    const { runDoctor } = await import("../lib/doctor.mjs");
    await runDoctor(rest);
    break;
  }

  case "skill": {
    const { main } = await import("../lib/skill.mjs");
    await main(rest);
    break;
  }

  case "--help":
  case "-h":
  case undefined:
    process.stdout.write(USAGE + "\n");
    process.exit(0);
    break;

  default:
    process.stderr.write(`Unknown subcommand: ${subcommand}\n\n${USAGE}\n`);
    process.exit(1);
}
