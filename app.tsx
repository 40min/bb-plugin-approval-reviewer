// Approval Reviewer frontend: a segment in the context row above a thread's
// composer (a short summary and the per-thread switch), the Approvals tab in
// the side panel (./panel) and the settings sections (./settings).
import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadHeaderRowProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import type { HistoryItem, ThreadReviewState, rpcContract } from "./server";
import { APPROVALS_TAB, ApprovalsTab, ago, focusApproval, statusOf, useNow, useThreadHistory } from "./panel";
import { AdvancedSection, ParallelSection, ProvidersSection, ReviewerSection, RulesSection } from "./settings";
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
  const waiting = state?.waitingOnYou != null || state?.reviewing != null;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(refetch, 4000);
    return () => clearInterval(timer);
  }, [waiting, refetch]);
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
      className="inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
    >
      <Icon
        name={state.active ? "SecurityCheck" : "SquareUnlock02"}
        fallback="Lock"
        className={cn("size-3.5 shrink-0", state.reviewing && "animate-pulse", state.active && "text-foreground")}
        aria-hidden="true"
      />
      <span className="truncate">{label}</span>
      {state.waitingOnYou ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-amber-500">
          <span className="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
          needs you
        </span>
      ) : state.counts.allow + state.counts.deny > 0 ? (
        <span className="shrink-0 tabular-nums">
          {state.counts.allow}✓ {state.counts.deny}✕
        </span>
      ) : null}
    </button>
  );
}

const MODES: { value: "default" | "on" | "off"; label: string }[] = [
  { value: "default", label: "Default" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];

const RECENT_IN_SEGMENT = 3;

const TONE_DOT = {
  good: "bg-emerald-500",
  bad: "bg-red-500",
  warn: "bg-amber-500",
  info: "animate-pulse bg-sky-500",
  muted: "bg-muted-foreground/50",
} as const;

const WHO_SHORT: Record<HistoryItem["decidedBy"], string> = {
  rule: "rule",
  precedent: "as before",
  "decision-model": "pre-screen",
  model: "reviewer",
  you: "you",
  none: "",
};

/**
 * The short version: why the reviewer is on or off here, who reviews, the
 * thread switch and the last few requests (one waiting for you first). A
 * click on a request opens it in the Approvals tab of the side panel.
 */
function Details({ threadId, isExpanded }: ExperimentalThreadContextSegmentProps) {
  const { state, setMode } = useReviewState(threadId);
  const { history } = useThreadHistory(threadId, isExpanded);
  const panel = experimental_useAppPanel();
  const now = useNow();
  if (!isExpanded || state === null) return null;
  const items = history?.items ?? [];
  const open = items.filter((item) => item.status === "waiting" || item.status === "reviewing");
  const recent = [...open, ...items.filter((item) => !open.includes(item))].slice(0, RECENT_IN_SEGMENT);
  const openTab = (interactionId?: string) => {
    if (interactionId) focusApproval(threadId, interactionId);
    panel.openTab({ tab: APPROVALS_TAB, title: "Approvals" });
  };
  return (
    <div className="flex flex-col gap-1.5 px-3 pb-2 pt-1 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <span className="min-w-0 text-muted-foreground">
          {state.why} · <span className="text-foreground">{state.reviewer}</span>
        </span>
        <div role="radiogroup" aria-label="Reviewer for this thread" className="inline-flex shrink-0 items-center gap-1.5">
          <span className="text-muted-foreground">This thread</span>
          <span className="inline-flex rounded-md border border-border p-0.5">
            {MODES.map((mode) => {
              const selected = (state.override ?? "default") === mode.value;
              return (
                <button
                  key={mode.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setMode(mode.value)}
                  className={cn("rounded px-2 py-0.5", selected ? "bg-foreground/10 text-foreground" : "text-muted-foreground hover:text-foreground")}
                >
                  {mode.label}
                </button>
              );
            })}
          </span>
        </div>
      </div>
      {recent.length > 0 ? (
        <ul className="-mx-1 flex flex-col">
          {recent.map((item) => {
            const status = statusOf(item);
            const who = item.status === "allowed" || item.status === "denied" ? `${status.label.toLowerCase()} · ${WHO_SHORT[item.decidedBy]}` : status.label;
            return (
              <li key={item.interactionId}>
                <button
                  type="button"
                  onClick={() => openTab(item.interactionId)}
                  title={item.reason ?? item.headline}
                  className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-1 text-left hover:bg-state-hover"
                >
                  <span className={cn("size-2 shrink-0 rounded-full", TONE_DOT[status.tone])} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">{item.headline}</span>
                  <span className={cn("shrink-0", item.status === "waiting" ? "text-amber-500" : "text-muted-foreground")}>{who}</span>
                  <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground/70" title={new Date(item.at).toLocaleString()}>
                    {ago(item.at, now)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : history ? (
        <span className="text-muted-foreground">No approval requests in this thread yet.</span>
      ) : null}
      {items.length > 0 ? (
        <button
          type="button"
          onClick={() => openTab()}
          className="inline-flex items-center gap-1 self-start rounded px-1 py-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          {items.length > recent.length ? `All ${items.length} in history` : "Open history"}
          <Icon name="ArrowRight01" fallback="ArrowRight01" className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * Under the thread header, visible even while bb's approval card replaces the
 * composer: what the reviewer is checking now, or why it left the waiting
 * approval to you.
 */
function HeaderRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  const { state } = useReviewState(threadId);
  if (state === null) return null;
  if (state.reviewing) {
    return (
      <div className="flex min-w-0 items-center gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        <Icon name="SecurityCheck" fallback="Lock" className="size-3.5 shrink-0 animate-pulse" aria-hidden="true" />
        <span className="shrink-0">Reviewer is checking</span>
        <span className="truncate font-mono text-foreground">{state.reviewing.headline}</span>
        <span className="shrink-0">· {state.reviewer}</span>
      </div>
    );
  }
  if (state.waitingOnYou) {
    return (
      <div className="flex min-w-0 items-start gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        <Icon name="FileQuestion" fallback="Lock" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          <span className="text-foreground">Reviewer left this approval to you:</span> {state.waitingOnYou.reason}
        </span>
      </div>
    );
  }
  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({ id: "approval-reviewer", order: 50, component: HeaderRow });
  app.slots.settingsSection({
    id: "providers",
    title: "Where it reviews",
    description: "Turn the reviewer on per provider and permission mode. Full access is never reviewed.",
    component: ProvidersSection,
  });
  app.slots.settingsSection({
    id: "reviewer",
    title: "Who reviews",
    description: "Who judges the requests your rules do not decide, and an optional instant pre-screen.",
    component: ReviewerSection,
  });
  app.slots.settingsSection({
    id: "parallel",
    title: "Parallel reviews",
    description: "How many model reviews run at once when several threads and agents ask together.",
    component: ParallelSection,
  });
  app.slots.settingsSection({
    id: "rules",
    title: "Rules",
    description: "Checked before any model. Deny beats everything; a chained command is allowed only if every part is.",
    component: RulesSection,
  });
  app.slots.settingsSection({
    id: "advanced",
    title: "Advanced",
    component: AdvancedSection,
  });
  app.slots.experimental_tab({
    ...APPROVALS_TAB,
    title: "Approvals",
    icon: "SecurityCheck",
    tooltip: "Approval requests in this thread and who settled them",
    layout: "flush",
    component: ApprovalsTab,
  });
  app.slots.experimental_threadContextSegment({
    id: "approval-reviewer",
    title: "Approval reviewer",
    group: "3_approvalReviewer",
    summary: Summary,
    details: Details,
    useVisible: useSegmentVisible,
  });
});
