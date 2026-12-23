// lib/networks.mjs — run one entry script once per network, side by side.
//
// Every module reads its network from KLEROS_NETWORK at import time, so one
// process serves exactly one network. When several networks are enabled, each
// cron entry point starts one child per network: a slow or failing network
// never delays or hides the other.

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

async function runOne(scriptPath, args, network, timeoutMs) {
  const options = { env: { ...process.env, KLEROS_NETWORK: network }, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 };
  const result = await execFile(process.execPath, [scriptPath, ...args], options).catch((e) => ({
    stdout: e.stdout ?? "",
    stderr: `${e.stderr ?? ""}${e.killed ? `stopped after ${timeoutMs / 1000}s\n` : ""}` || `${e.message}\n`,
    failed: true,
  }));
  // Name the network on every error line: this is what reaches the operator.
  return { ...result, stderr: result.stderr.replace(/^(?=.)/gm, `[${network}] `) };
}

/**
 * Run `scriptPath` for all `networks` at the same time.
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: 0|1 }>} outputs
 *   joined in the order of `networks`; exitCode 1 when any of them failed.
 */
export async function runPerNetwork(scriptPath, args, networks, { timeoutMs }) {
  const results = await Promise.all(networks.map((n) => runOne(scriptPath, args, n, timeoutMs)));
  return {
    stdout: results.map((r) => r.stdout).join(""),
    stderr: results.map((r) => r.stderr).join(""),
    exitCode: results.some((r) => r.failed) ? 1 : 0,
  };
}

/**
 * For entry scripts: when several networks are enabled and none was chosen,
 * run them all and return true. Otherwise return false and let the caller
 * serve its single network in this process.
 */
export async function fanOut(scriptPath, args, networks, { timeoutMs = 180_000 } = {}) {
  if (process.env.KLEROS_NETWORK || networks.length < 2) return false;
  const r = await runPerNetwork(scriptPath, args, networks, { timeoutMs });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.exitCode;
  return true;
}
