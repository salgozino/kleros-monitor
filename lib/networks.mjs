// lib/networks.mjs — run one entry script once per network, side by side.
//
// Every module reads its network from KLEROS_NETWORK at import time, so one
// process serves exactly one network. When several networks are enabled, each
// cron entry point starts one child per network: a slow or failing network
// never delays or hides the other.

import { spawn } from "node:child_process";

const KILL_GRACE_MS = 5_000;

function runOne(scriptPath, args, network, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, KLEROS_NETWORK: network },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", timedOut = false, killTimer;
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, timeoutMs);
    const finish = (code, error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (error) stderr += `could not start: ${error.message}\n`;
      if (timedOut) stderr += `stopped after ${timeoutMs / 1000}s\n`;
      // Name the network on every error line: this is what reaches the operator.
      stderr = stderr.split("\n").map((l) => (l ? `[${network}] ${l}` : l)).join("\n");
      resolve({ stdout, stderr, failed: code !== 0 });
    };
    child.on("error", (e) => finish(1, e));
    child.on("close", (code) => finish(code));
  });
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
