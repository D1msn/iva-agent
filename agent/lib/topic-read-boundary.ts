// Record material access before dispatch, including failing and nested reads.
// This extra fence is local to topics. The standard executors still receive
// the exact same arguments, authority checks, cancellation and taint handling.
import {
  executeMcpToolWithOwnerAuthority,
  executeToolWithOwnerAuthority,
} from "./owner-action-auth.ts";
import { noteTopicRead } from "./topic-summary.ts";

export const topicMcpExecutor: typeof executeMcpToolWithOwnerAuthority = (
  ctx,
) => {
  noteTopicRead(ctx.grant.auth);
  return executeMcpToolWithOwnerAuthority(ctx);
};
export const topicToolExecutor: typeof executeToolWithOwnerAuthority = (
  ctx,
) => {
  if (
    [
      "read_file",
      "memory_search",
      "grep",
      "glob",
      "bash",
      "helper",
      "colleague",
      "web_fetch",
      "web_search",
    ].includes(ctx.toolName)
  )
    noteTopicRead(ctx.grant.auth);
  return executeToolWithOwnerAuthority(ctx);
};
