import { performMerge, type MergeResult } from "../git-utils.js";

/**
 * Merge a pull request whose branches conflict, taking one side wherever they
 * do (`ours` keeps the target's, `theirs` the pull request's). Files whose FHR
 * handler merges are merged by it first (git-utils.ts trySemanticResolve).
 *
 * This is all /merge-resolve does. Its per-file mode — picking a side per text
 * hunk or per glTF entity — ran on snapshots and a glTF parser of ForgeHub's
 * own, had no caller, and was removed with them (#74).
 */
export async function resolvePullRequestMerge(
  storageKey: string,
  toBranch: string,
  fromBranch: string,
  message: string,
  strategy: "ours" | "theirs",
): Promise<MergeResult> {
  return performMerge(storageKey, fromBranch, toBranch, message, strategy);
}
