// Approval Reviewer frontend: one segment in the context row above a thread's
// composer. It says whether the reviewer handles this thread's approvals and
// why, shows what it decided, and switches it on or off for the thread.
import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import type { ReviewRecord, ThreadReviewState, rpcContract } from "./server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const CHANGED = "approval-reviewer:changed";

function useReviewState(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<ThreadReviewState | null>(null);
  const refetch = useCallback(() => {
    rpc.call("thread_state", { threadId }).then(setState, () => setState(null));
  }, [rpc, threadId]);
  useEffect(refetch, [refetch]);
  useRealtime(CHANGED, (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) refetch();
  });
  const setMode = useCallback(
    (mode: "on" | "off" | "default") => {
      rpc.call("set_override", { threadId, mode }).then(setState, () => refetch());
    },
    [rpc, threadId, refetch],
  );
  return { state, setMode };
}

function useSegmentVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const { state } = useReviewState(threadId);
  if (state === null) return false;
  const decided = state.counts.allow + state.counts.deny + state.counts.ask;
  return state.active || state.override !== null || decided > 0;
}

function Summary({ threadId, isExpanded, onToggle }: ExperimentalThreadContextSegmentProps) {
  const { state } = useReviewState(threadId);
  if (state === null) return null;
  const label = state.reviewing ? "Reviewing…" : state.active ? "Reviewer on" : "Reviewer off";
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={isExpanded}
      title={state.why}
      className="inline-flex min-w-0 items-center gap-1.5 rounded px-1 text-xs text-muted-foreground hover:text-foreground"
    >
      <Icon
        name={state.active ? "SecurityCheck" : "SquareUnlock02"}
        fallback="Lock"
        className={cn("size-3.5 shrink-0", state.reviewing && "animate-pulse", state.active && "text-foreground")}
        aria-hidden="true"
      />
      <span className="truncate">{label}</span>
      {state.counts.allow + state.counts.deny > 0 ? (
        <span className="shrink-0 tabular-nums">
          {state.counts.allow}✓ {state.counts.deny}✕
        </span>
      ) : null}
    </button>
  );
}

function ModeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "rounded border px-2 py-0.5 text-xs",
        active ? "border-foreground/40 bg-foreground/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function RecordRow({ entry }: { entry: ReviewRecord }) {
  const icon = entry.decision === "allow" ? "SecurityCheck" : entry.decision === "deny" ? "Lock" : "FileQuestion";
  const verb = entry.decision === "allow" ? "Allowed" : entry.decision === "deny" ? "Denied" : "Left to you";
  return (
    <li className="flex items-start gap-2 py-1 text-xs">
      <Icon name={icon} fallback="Lock" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0">
        <div className="truncate font-mono text-foreground">{entry.headline}</div>
        <div className="text-muted-foreground">
          {verb} by {entry.by} · {new Date(entry.at).toLocaleTimeString()} · {entry.reason}
        </div>
      </div>
    </li>
  );
}

function Details({ threadId, isExpanded }: ExperimentalThreadContextSegmentProps) {
  const { state, setMode } = useReviewState(threadId);
  if (!isExpanded || state === null) return null;
  return (
    <div className="flex max-h-64 flex-col gap-2 overflow-y-auto px-3 pb-2 pt-1">
      <div className="text-xs text-muted-foreground">{state.why}. Approvals the reviewer does not settle stay with you.</div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-muted-foreground">This thread:</span>
        <ModeButton active={state.override === null} onClick={() => setMode("default")}>
          Default
        </ModeButton>
        <ModeButton active={state.override === "on"} onClick={() => setMode("on")}>
          On
        </ModeButton>
        <ModeButton active={state.override === "off"} onClick={() => setMode("off")}>
          Off
        </ModeButton>
      </div>
      {state.reviewing ? (
        <div className="text-xs">
          Reviewing: <span className="font-mono">{state.reviewing.headline}</span>
        </div>
      ) : null}
      {state.recent.length > 0 ? (
        <ul className="divide-y divide-border">
          {state.recent.map((entry) => (
            <RecordRow key={`${entry.interactionId}-${entry.at}`} entry={entry} />
          ))}
        </ul>
      ) : (
        <div className="text-xs text-muted-foreground">No decisions yet.</div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadContextSegment({
    id: "approval-reviewer",
    title: "Approval reviewer",
    group: "3_approvalReviewer",
    summary: Summary,
    details: Details,
    useVisible: useSegmentVisible,
  });
});
