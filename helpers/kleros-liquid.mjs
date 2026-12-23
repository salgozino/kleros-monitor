// helpers/kleros-liquid.mjs — reads of KlerosLiquid, the Kleros V1 contract.
// The only place that knows its ABI. No key involved.

import { encodeFunctionData, decodeFunctionResult, parseAbi } from "viem";
import { CORE } from "../config.mjs";
import { rpcWithRetry } from "./rpc.mjs";

export const LIQUID_ABI = parseAbi([
  "function disputes(uint256) view returns (uint96 subcourtID, address arbitrated, uint256 numberOfChoices, uint8 period, uint256 lastPeriodChange, uint256 drawsInRound, uint256 commitsInRound, bool ruled)",
  "function getDispute(uint256) view returns (uint256[] votesLengths, uint256[], uint256[], uint256[], uint256[], uint256[])",
  "function getVote(uint256, uint256, uint256) view returns (address account, bytes32 commit, uint256 choice, bool voted)",
  "function getVoteCounter(uint256, uint256) view returns (uint256 winningChoice, uint256[] counts, bool tied)",
  "function getJuror(address) view returns (uint96[] subcourtIDs)",
  "function castCommit(uint256 disputeID, uint256[] voteIDs, bytes32 commit)",
  "function castVote(uint256 disputeID, uint256[] voteIDs, uint256 choice, uint256 salt)",
]);

export async function read(functionName, args, { abi = LIQUID_ABI, to = CORE } = {}) {
  const res = await rpcWithRetry("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: res });
}

export async function readDispute(disputeID) {
  const [, arbitrable, choices, period, lastPeriodChange] = await read("disputes", [BigInt(disputeID)]);
  return { arbitrable, choices, period, lastPeriodChange };
}

const votesPerRound = async (disputeID) => (await read("getDispute", [BigInt(disputeID)]))[0];

export const lastRound = async (disputeID) => (await votesPerRound(disputeID)).length - 1;

/** Seats of a round: the given vote IDs, or all of them. */
export async function readSeats(disputeID, round, voteIDs) {
  const ids = voteIDs ?? Array.from({ length: Number((await votesPerRound(disputeID))[round]) }, (_, id) => id);
  return Promise.all(ids.map(async (id) => {
    const [account, commit, choice, voted] = await read("getVote", [BigInt(disputeID), BigInt(round), BigInt(id)]);
    return { id: BigInt(id), account, commit, choice, voted };
  }));
}

/** Whether `juror` has stake in any court. */
export const isStaked = async (juror) => (await read("getJuror", [juror])).length > 0;
