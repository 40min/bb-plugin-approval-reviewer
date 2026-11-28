// Approval Reviewer frontend: a segment in the context row above a thread's
// composer (is the reviewer on here, who reviews, what it decided, a per-thread
// switch) and a settings section that picks the reviewer model from BB's providers.
import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
  type ExperimentalProviderModelPickerValue,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadHeaderRowProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import type { ReviewRecord, ReviewerChoice, ThreadReviewState, rpcContract } from "./server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const CHANGED = "approval-reviewer:changed";
const REVIEWER_CHANGED = "approval-reviewer:reviewer";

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
      <div className="text-xs text-muted-foreground">
        Reviewer: <span className="text-foreground">{state.reviewer}</span>
      </div>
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

type ChoiceKind = ReviewerChoice["kind"];

const CHOICES: { kind: ChoiceKind; title: string; detail: string }[] = [
  {
    kind: "model",
    title: "A separate model",
    detail: "A second model checks the agent. Pick one from another provider, so the agent's model does not judge itself.",
  },
  {
    kind: "same-as-thread",
    title: "The thread's own model",
    detail: "The provider and model the reviewed thread runs on. One less provider to sign in to, but the model judges its own agent.",
  },
  {
    kind: "rules-only",
    title: "Rules only",
    detail: "No model. Requests your rules do not decide stay with you.",
  },
];

const FALLBACK_MODEL: ExperimentalProviderModelPickerValue = {
  providerId: "claude-code",
  model: "claude-haiku-5-5",
  reasoningLevel: "low",
};

function ReviewerSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [choice, setChoice] = useState<ReviewerChoice | null>(null);
  const [lastModel, setLastModel] = useState<ExperimentalProviderModelPickerValue>(FALLBACK_MODEL);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    rpc.call("reviewer_get", null).then(
      (next) => {
        setChoice(next);
        if (next.kind === "model") {
          setLastModel({
            providerId: next.providerId,
            model: next.model,
            reasoningLevel: (next.reasoningLevel ?? "low") as ExperimentalProviderModelPickerValue["reasoningLevel"],
          });
        }
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(REVIEWER_CHANGED, load);

  const save = useCallback(
    (next: ReviewerChoice) => {
      setChoice(next);
      rpc.call("reviewer_set", next).then(
        () => setError(null),
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );

  const pick = (kind: ChoiceKind) => {
    if (kind === "model") {
      save({ kind, providerId: lastModel.providerId, model: lastModel.model, reasoningLevel: lastModel.reasoningLevel });
    } else {
      save({ kind });
    }
  };

  if (choice === null) return <div className="text-sm text-muted-foreground">{error ?? "Loading…"}</div>;

  return (
    <div className="flex flex-col gap-3">
      <div role="radiogroup" aria-label="Who reviews" className="grid gap-2 sm:grid-cols-3">
        {CHOICES.map((option) => {
          const selected = choice.kind === option.kind;
          return (
            <button
              key={option.kind}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => pick(option.kind)}
              className={cn(
                "flex flex-col gap-1 rounded-lg border p-3 text-left",
                selected ? "border-foreground/50 bg-foreground/5" : "border-border hover:border-foreground/30",
              )}
            >
              <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                <span
                  className={cn(
                    "size-3.5 shrink-0 rounded-full border",
                    selected ? "border-foreground bg-foreground shadow-[inset_0_0_0_2px_var(--background,white)]" : "border-muted-foreground",
                  )}
                  aria-hidden="true"
                />
                {option.title}
              </span>
              <span className="text-xs text-muted-foreground">{option.detail}</span>
            </button>
          );
        })}
      </div>
      {choice.kind === "model" ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm text-muted-foreground">Reviewer model</span>
          <ProviderModelPicker
            value={lastModel}
            onChange={(next) => {
              setLastModel(next);
              save({ kind: "model", providerId: next.providerId, model: next.model, reasoningLevel: next.reasoningLevel });
            }}
          />
        </div>
      ) : null}
      <div className="text-xs text-muted-foreground">
        The model runs as a hidden, short-lived thread on the reviewed thread's machine, with the sign-in BB already has for that
        provider, and is deleted after it answers. Each review is one short turn on that provider's quota.
      </div>
      {error ? <div className="text-xs text-destructive">{error}</div> : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({ id: "approval-reviewer", order: 50, component: HeaderRow });
  app.slots.settingsSection({
    id: "reviewer",
    title: "Reviewer",
    description: "Who judges the requests your rules do not decide.",
    component: ReviewerSettings,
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
