// KlerosLiquid (Kleros V1) functions this monitor uses.
import { parseAbi } from "viem";

export default parseAbi([
  "function disputes(uint256) view returns (uint96 subcourtID, address arbitrated, uint256 numberOfChoices, uint8 period, uint256 lastPeriodChange, uint256 drawsInRound, uint256 commitsInRound, bool ruled)",
  "function getDispute(uint256) view returns (uint256[] votesLengths, uint256[], uint256[], uint256[], uint256[], uint256[])",
  "function getVote(uint256, uint256, uint256) view returns (address account, bytes32 commit, uint256 choice, bool voted)",
  "function getVoteCounter(uint256, uint256) view returns (uint256 winningChoice, uint256[] counts, bool tied)",
  "function getJuror(address) view returns (uint96[] subcourtIDs)",
  "function castCommit(uint256 disputeID, uint256[] voteIDs, bytes32 commit)",
  "function castVote(uint256 disputeID, uint256[] voteIDs, uint256 choice, uint256 salt)",
]);
