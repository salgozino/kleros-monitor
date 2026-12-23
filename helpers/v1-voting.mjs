// helpers/v1-voting.mjs — commit and reveal on Kleros V1 (KlerosLiquid, Gnosis).
//
// Same three operations the vote executor gets from the kleros-juror CLI on V2.
// Nothing is stored between commit and reveal: the salt is derived from the
// juror key, and the committed choice is recovered from the commit itself, so a
// lost or edited file can never prevent a reveal.

import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, encodePacked, fallback, http, keccak256, zeroHash } from "viem";
import { gnosis } from "viem/chains";
import { jurorAccount } from "../address.mjs";
import { CORE, KLEROS_JUROR_HOME, RPC_URLS } from "../config.mjs";
import { PERIOD_NAMES } from "../constants.mjs";
import { LIQUID_ABI, lastRound, readDispute, readSeats } from "./kleros-liquid.mjs";

const JUSTIFICATION_URL = "https://kleros-api.netlify.app/.netlify/functions/put-justification";
const RECEIPT_TIMEOUT_MS = 60_000;
const MAX_CHOICES = 1000n; // far above any ballot we vote; keeps the reveal search short

const transport = fallback(RPC_URLS.map((url) => http(url, { timeout: 15_000 })));
const client = createPublicClient({ chain: gnosis, transport });
const account = () => jurorAccount(KLEROS_JUROR_HOME);

/** Our seats in a round, with what the contract stores for each. */
async function ourSeats(dispute, round, voteIDs) {
  const juror = account().address;
  const seats = await readSeats(dispute, round, voteIDs);
  const foreign = seats.find((s) => s.account !== juror);
  if (foreign) throw new Error(`vote ${foreign.id} belongs to ${foreign.account}, not to our key`);
  return seats;
}

/** @returns {Promise<{ period: string, actionRequired: "commit"|"reveal"|"none" }>} */
export async function status(dispute, round, voteIDs) {
  const period = PERIOD_NAMES[(await readDispute(dispute)).period];
  // Votes always go to the current round: an old one has nothing left to do.
  if (!["commit", "vote"].includes(period) || await lastRound(dispute) !== Number(round)) return { period, actionRequired: "none" };
  const seats = await ourSeats(dispute, round, voteIDs);
  if (period === "commit") return { period, actionRequired: seats.some((s) => s.commit === zeroHash) ? "commit" : "none" };
  return { period, actionRequired: seats.some((s) => s.commit !== zeroHash && !s.voted) ? "reveal" : "none" };
}

// Signatures are deterministic, so the same draw always gives the same salt,
// and only the key can produce it. One salt per chain, contract, dispute and round.
async function saltFor(dispute, round) {
  const message = `kleros-monitor vote salt\nchain ${gnosis.id}\ncontract ${CORE}\ndispute ${dispute}\nround ${round}`;
  return BigInt(keccak256(await account().signMessage({ message })));
}

const commitment = (choice, salt) => keccak256(encodePacked(["uint256", "uint256"], [choice, salt]));

/** Simulate, and with `broadcast` send and wait until it is mined. */
async function send(functionName, args, broadcast) {
  // viem's full message lists the arguments, and the salt is one of them.
  const { request } = await client.simulateContract({ account: account(), address: CORE, abi: LIQUID_ABI, functionName, args })
    .catch((e) => { throw new Error(e.shortMessage ?? `${functionName} simulation failed`); });
  if (!broadcast) return { ok: true, broadcast };
  const hash = await createWalletClient({ chain: gnosis, transport }).writeContract(request)
    .catch((e) => { throw new Error(e.shortMessage ?? `${functionName} could not be sent`); });
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
  return { ok: true, broadcast, hash };
}

export async function commit(dispute, round, voteIDs, choice, { broadcast }) {
  // The contract only sees a hash now: it would refuse the choice at the reveal.
  const { choices: accepted } = await readDispute(dispute);
  if (choice > accepted || choice > MAX_CHOICES) throw new Error(`choice ${choice} is not accepted by the contract (0 to ${accepted})`);
  const open = (await ourSeats(dispute, round, voteIDs)).filter((s) => s.commit === zeroHash).map((s) => s.id);
  return send("castCommit", [BigInt(dispute), open, commitment(BigInt(choice), await saltFor(dispute, round))], broadcast);
}

export async function reveal(dispute, round, voteIDs, { broadcast, justificationFile }) {
  const seats = (await ourSeats(dispute, round, voteIDs)).filter((s) => s.commit !== zeroHash && !s.voted);
  const salt = await saltFor(dispute, round);
  let choice = 0n;
  while (choice <= MAX_CHOICES && commitment(choice, salt) !== seats[0].commit) choice++;
  if (choice > MAX_CHOICES) throw new Error("the stored commit was not made with this key and salt: reveal it where it was committed");
  const open = seats.map((s) => s.id);

  // The service only accepts seats that have not voted, so it goes first; the
  // vote is sent whatever the service answers.
  let failure = null;
  if (broadcast) {
    await postJustification({ dispute: BigInt(dispute), round: BigInt(round), voteIDs: open, file: justificationFile }).catch((e) => { failure = e; });
  }
  const result = await send("castVote", [BigInt(dispute), open, choice, salt], broadcast);
  if (failure) throw new Error(`vote revealed (${result.hash}), but its justification was not published: ${failure.message}`);
  return { ...result, choice: String(choice) };
}

/** Publish the text of a vote on Kleros's justification service, signed by the juror. */
async function postJustification({ dispute, round, voteIDs, file }) {
  const juror = account();
  // Key order is part of what the service verifies.
  const justification = { appeal: Number(round), disputeID: String(dispute), justification: readFileSync(file, "utf8").trimEnd(), voteIDs: voteIDs.map(String) };
  const [signature, derivedSignature] = await Promise.all([
    juror.signMessage({ message: JSON.stringify(justification) }),
    juror.signMessage({ message: `Sign this to confirm derived account address ${juror.address}. This will be used to provide justifications.` }),
  ]);
  const res = await fetch(JUSTIFICATION_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account: juror.address, chainId: gnosis.id, derived: juror.address, derivedSignature, justification, signature }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`justification service answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
