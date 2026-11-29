// A thread's reviewer state and approval history, read once per thread and
// shared by the header row, the composer segment and the Approvals tab.
import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ThreadHistory, ThreadReviewState, rpcContract } from "../server";
import { useSharedQuery } from "./shared-query";

export const CHANGED = "approval-reviewer:changed";

/** Poll fast while a request waits or is under review; slowly until the first read succeeds; otherwise not at all. */
function statePollMs(state: ThreadReviewState | null): number | null {
  if (state === null) return 10_000;
  return state.waitingOnYou != null || state.reviewing != null ? 4000 : null;
}

function historyPollMs(history: ThreadHistory | null): number | null {
  if (history === null) return 10_000;
  return history.items.some((item) => item.status === "waiting" || item.status === "reviewing") ? 3000 : null;
}

function useThreadChanged(threadId: string, refresh: () => void) {
  useRealtime(CHANGED, (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) refresh();
  });
}

export function useReviewState(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const read = useCallback(() => rpc.call("thread_state", { threadId }), [rpc, threadId]);
  // A failed refresh (a plugin reload, a slow server) keeps what is shown,
  // so "left to you" stays until the approval is actually settled.
  const query = useSharedQuery(`state:${threadId}`, read, statePollMs);
  useThreadChanged(threadId, query.refresh);
  const { set, refresh } = query;
  const setMode = useCallback(
    (mode: "on" | "off" | "default") => {
      rpc.call("set_override", { threadId, mode }).then(set, () => refresh());
    },
    [rpc, threadId, set, refresh],
  );
  return { state: query.value, setMode };
}

export function useThreadHistory(threadId: string, enabled = true) {
  const rpc = useRpc<typeof rpcContract>();
  const read = useCallback(() => rpc.call("thread_history", { threadId }), [rpc, threadId]);
  const query = useSharedQuery(enabled ? `history:${threadId}` : null, read, historyPollMs);
  useThreadChanged(threadId, query.refresh);
  return { history: query.value, error: query.error, refetch: query.refresh };
}
