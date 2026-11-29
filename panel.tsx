// Approvals tab in a thread's side panel: every approval request of the
// thread, who settled it and why, with the reviewer's stages. The segment
// above the composer keeps only a short summary and opens this tab.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { experimental_copyToClipboard, useRealtime, useRpc, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { HistoryItem, ThreadHistory, ThreadReviewState, rpcContract } from "./server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const CHANGED = "approval-reviewer:changed";

export const APPROVALS_TAB = { id: "approvals", context: { kind: "thread" as const }, availability: "action" as const };

export function useThreadHistory(threadId: string, enabled = true) {
  const rpc = useRpc<typeof rpcContract>();
  const [history, setHistory] = useState<ThreadHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    if (!enabled) return;
    rpc.call("thread_history", { threadId }).then(
      (next) => {
        setHistory(next);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, threadId, enabled]);
  useEffect(refetch, [refetch]);
  const live = enabled && (history?.items.some((item) => item.status === "waiting" || item.status === "reviewing") ?? false);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(refetch, 3000);
    return () => clearInterval(timer);
  }, [live, refetch]);
  useRealtime(CHANGED, (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) refetch();
  });
  return { history, error, refetch };
}

// ---------------------------------------------------------------------------
// Presentation helpers

type Tone = "good" | "bad" | "warn" | "info" | "muted";

const TONE_DOT: Record<Tone, string> = {
  good: "bg-emerald-500",
  bad: "bg-red-500",
  warn: "bg-amber-500",
  info: "bg-sky-500",
  muted: "bg-muted-foreground/50",
};

export function statusOf(item: HistoryItem): { label: string; tone: Tone } {
  switch (item.status) {
    case "allowed":
      return { label: "Allowed", tone: "good" };
    case "denied":
      return { label: "Denied", tone: "bad" };
    case "waiting":
      return { label: "Waiting for you", tone: "warn" };
    case "reviewing":
      return { label: "Reviewing…", tone: "info" };
    case "cancelled":
      return { label: "Cancelled", tone: "muted" };
  }
}

const DECIDED_BY: Record<HistoryItem["decidedBy"], string> = {
  rule: "by a rule",
  precedent: "as before in this thread",
  "decision-model": "by the pre-screen",
  model: "by the reviewer",
  you: "by you",
  none: "",
};

const STAGE_LABEL: Record<string, string> = {
  "hard-deny": "Always deny",
  guarded: "Deny unless I ask",
  "allow-rule": "Rule",
  precedent: "Allowed before",
  "pre-screen": "Pre-screen",
  queue: "Queue",
  reviewer: "Reviewer",
};

function seconds(ms: number | null): string | null {
  if (ms === null) return null;
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function dayLabel(at: number): string {
  const day = new Date(at);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return "Today";
  if (day.toDateString() === yesterday.toDateString()) return "Yesterday";
  return day.toLocaleDateString([], { day: "numeric", month: "long" });
}

/** "now", "4 min", "2 h", then the date; the exact time goes in a tooltip. */
export function ago(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
}

/** Re-renders every 30 s so relative times stay current. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

// The composer segment asks the tab to show one request. The tab may not be
// mounted yet, so the request is also kept until the tab reads it.
const FOCUS_EVENT = "approval-reviewer:focus";
let pendingFocus: { threadId: string; interactionId: string } | null = null;

export function focusApproval(threadId: string, interactionId: string) {
  pendingFocus = { threadId, interactionId };
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: pendingFocus }));
}

function useFocusRequest(threadId: string): [string | null, () => void] {
  const [focused, setFocused] = useState<string | null>(() => (pendingFocus?.threadId === threadId ? pendingFocus.interactionId : null));
  useEffect(() => {
    const onFocus = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId: string; interactionId: string }>).detail;
      if (detail.threadId === threadId) setFocused(detail.interactionId);
    };
    window.addEventListener(FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_EVENT, onFocus);
  }, [threadId]);
  const clear = useCallback(() => {
    if (pendingFocus?.threadId === threadId) pendingFocus = null;
    setFocused(null);
  }, [threadId]);
  return [focused, clear];
}

/** A command prefix worth turning into a rule: `git push`, `bb provider`; null for wrappers and chained commands. */
function suggestPrefix(command: string): string | null {
  if (/[|;&`<>]|\$\(/.test(command)) return null;
  const tokens = command.trim().split(/\s+/);
  const wrappers = new Set(["sh", "bash", "zsh", "env", "sudo", "python", "python3", "node", "npx", "eval", "xargs", "time", "exec"]);
  if (!tokens[0] || wrappers.has(tokens[0])) return null;
  const take = tokens[1] && !tokens[1].startsWith("-") ? 2 : 1;
  return tokens.slice(0, take).join(" ");
}

function Dot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", TONE_DOT[tone], pulse && "animate-pulse")} aria-hidden="true" />;
}

// ---------------------------------------------------------------------------
// The tab

type Filter = "all" | "waiting" | "plugin" | "you" | "denied";

const FILTERS: { value: Filter; label: string; match: (item: HistoryItem) => boolean }[] = [
  { value: "all", label: "All", match: () => true },
  { value: "waiting", label: "Open", match: (item) => item.status === "waiting" || item.status === "reviewing" },
  { value: "plugin", label: "Auto-settled", match: (item) => item.decidedBy !== "you" && item.decidedBy !== "none" },
  { value: "you", label: "By you", match: (item) => item.decidedBy === "you" },
  { value: "denied", label: "Denied", match: (item) => item.status === "denied" },
];

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
}

export function ApprovalsTab({ threadId }: ExperimentalThreadTabProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { history, error } = useThreadHistory(threadId);
  const [state, setState] = useState<ThreadReviewState | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [focused, clearFocus] = useFocusRequest(threadId);
  const now = useNow();
  useEffect(() => {
    if (focused === null) return;
    setFilter("all");
    setQuery("");
  }, [focused]);
  const loadState = useCallback(() => {
    rpc.call("thread_state", { threadId }).then(setState, () => setState(null));
  }, [rpc, threadId]);
  useEffect(loadState, [loadState]);
  useRealtime(CHANGED, (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) loadState();
  });

  const items = history?.items ?? [];
  const stats = useMemo(() => {
    const auto = items.filter((item) => item.decidedBy !== "you" && item.decidedBy !== "none");
    return {
      allowed: items.filter((item) => item.status === "allowed").length,
      denied: items.filter((item) => item.status === "denied").length,
      byYou: items.filter((item) => item.decidedBy === "you").length,
      auto: auto.length,
      median: median(auto.map((item) => item.totalMs).filter((ms): ms is number => ms !== null)),
    };
  }, [items]);
  const needle = query.trim().toLowerCase();
  const shown = items.filter(
    (item) =>
      FILTERS.find((entry) => entry.value === filter)!.match(item) &&
      (needle === "" || item.headline.toLowerCase().includes(needle) || (item.reason ?? "").toLowerCase().includes(needle)),
  );
  const groups = useMemo(() => {
    const byDay: { day: string; items: HistoryItem[] }[] = [];
    for (const item of shown) {
      const day = dayLabel(item.at);
      const last = byDay[byDay.length - 1];
      if (last?.day === day) last.items.push(item);
      else byDay.push({ day, items: [item] });
    }
    return byDay;
  }, [shown]);

  if (history === null) return <div className="p-4 text-sm text-muted-foreground">{error ?? "Loading…"}</div>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-3 border-b border-border px-4 pb-3 pt-3">
        {state ? (
          <div className="flex items-start gap-2 text-xs">
            <Icon
              name={state.active ? "SecurityCheck" : "SquareUnlock02"}
              fallback="Lock"
              className={cn("mt-px size-3.5 shrink-0", state.active ? "text-foreground" : "text-muted-foreground")}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="text-foreground">
                {state.active ? "Reviewer on" : "Reviewer off"} <span className="text-muted-foreground">· {state.reviewer}</span>
              </div>
              <div className="text-muted-foreground">{state.why}</div>
            </div>
          </div>
        ) : null}
        <div className="grid grid-cols-4 gap-2">
          <Stat label="Allowed" value={stats.allowed} />
          <Stat label="Denied" value={stats.denied} />
          <Stat label="By you" value={stats.byYou} />
          <Stat label="Auto, median" value={stats.median === null ? "—" : seconds(stats.median)!} />
        </div>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search commands and reasons"
          aria-label="Search approval requests"
          className="h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
        <div role="radiogroup" aria-label="Show" className="flex flex-wrap gap-1">
          {FILTERS.map((entry) => {
            const count = items.filter(entry.match).length;
            const selected = filter === entry.value;
            return (
              <button
                key={entry.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setFilter(entry.value)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-xs",
                  selected ? "border-foreground/40 bg-foreground/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {entry.label} <span className="tabular-nums opacity-60">{count}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {shown.length === 0 ? (
          <div className="px-2 py-8 text-center text-xs text-muted-foreground">
            {items.length === 0 ? "No approval requests in this thread yet." : "Nothing matches."}
          </div>
        ) : (
          groups.map((group) => (
            <section key={group.day} className="pt-3">
              <h4 className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">{group.day}</h4>
              <ul className="flex flex-col">
                {group.items.map((item) => (
                  <HistoryRow key={item.interactionId} item={item} now={now} focused={focused === item.interactionId} onFocused={clearFocus} />
                ))}
              </ul>
            </section>
          ))
        )}
        {history.truncated ? <div className="px-2 pt-3 text-center text-xs text-muted-foreground">Older requests are not shown.</div> : null}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="flex min-w-0 flex-col rounded-md border border-border px-2 py-1.5">
      <span className="truncate text-[11px] text-muted-foreground">{label}</span>
      <span className="text-sm tabular-nums text-foreground">{value}</span>
    </div>
  );
}

function HistoryRow({ item, now, focused, onFocused }: { item: HistoryItem; now: number; focused: boolean; onFocused: () => void }) {
  const [open, setOpen] = useState(item.status === "waiting");
  const [flash, setFlash] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    setFlash(true);
    ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    onFocused();
    const timer = setTimeout(() => setFlash(false), 1600);
    return () => clearTimeout(timer);
  }, [focused, onFocused]);
  const status = statusOf(item);
  const by = DECIDED_BY[item.decidedBy];
  const meta = [
    by ? `${status.label} ${by}` : status.label,
    item.leftToYou && item.decidedBy === "you" ? "reviewer passed it to you" : null,
    item.decidedBy !== "you" ? seconds(item.totalMs) : null,
  ].filter(Boolean);
  return (
    <li ref={ref} className={cn("rounded-md transition-colors duration-700", flash && "bg-foreground/10")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn("flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left hover:bg-state-hover", open && "bg-foreground/[0.04]")}
      >
        <span className="mt-1.5">
          <Dot tone={status.tone} pulse={item.status === "reviewing"} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn("font-mono text-xs text-foreground", open ? "break-all" : "line-clamp-2 break-all")}>{item.headline}</span>
          <span className="text-xs text-muted-foreground">{meta.join(" · ")}</span>
        </span>
        <span className="shrink-0 pt-px text-[11px] tabular-nums text-muted-foreground" title={new Date(item.at).toLocaleString()}>
          {ago(item.at, now)}
        </span>
      </button>
      {open ? <HistoryDetails item={item} /> : null}
    </li>
  );
}

/** Turn a request into a rule, so the next one like it is settled at once. */
function RuleShortcut({ item }: { item: HistoryItem }) {
  const rpc = useRpc<typeof rpcContract>();
  const [done, setDone] = useState<string | null>(null);
  const prefix = item.kind === "command" ? suggestPrefix(item.headline) : null;
  if (prefix === null || item.decidedBy === "rule") return null;
  const list = item.status === "denied" ? ("denyRules" as const) : ("allowRules" as const);
  const verb = list === "denyRules" ? "Always deny" : "Always allow";
  if (done) {
    return <span className="text-[11px] text-muted-foreground">Added {done} to {verb}.</span>;
  }
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 self-start rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
      onClick={() => {
        rpc.call("rule_add", { list, rule: prefix }).then(
          (result) => setDone(result.added ? result.rule : `${result.rule} (already there)`),
          () => setDone(null),
        );
      }}
      title={`Adds command(${prefix}) to ${verb} in the plugin settings`}
    >
      {verb} <span className="font-mono text-foreground">{prefix}</span>
    </button>
  );
}

function HistoryDetails({ item }: { item: HistoryItem }) {
  const reasonTitle =
    item.decidedBy === "model" || item.leftToYou ? "Reviewer's reasoning" : item.decidedBy === "decision-model" ? "Pre-screen" : item.decidedBy === "you" ? null : "Why";
  return (
    <div className="mb-1 ml-[1.375rem] mr-2 flex flex-col gap-2.5 border-l border-border pb-2 pl-3 pt-1 text-xs">
      {item.reason && reasonTitle ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-[11px] text-muted-foreground">{reasonTitle}</span>
          <span className="whitespace-pre-wrap text-foreground">{item.reason}</span>
        </div>
      ) : null}
      {item.agentReason ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-[11px] text-muted-foreground">Agent's reason</span>
          <span className="whitespace-pre-wrap text-foreground">{item.agentReason}</span>
        </div>
      ) : null}
      {item.steps.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-[11px] text-muted-foreground">Stages</span>
          <ol className="flex flex-col gap-1">
            {item.steps.map((step, index) => (
              <li key={index} className="flex items-baseline gap-2">
                <span className="w-24 shrink-0 text-muted-foreground">{STAGE_LABEL[step.stage] ?? step.stage}</span>
                <span className="min-w-0 flex-1 text-foreground">
                  {step.result}
                  {step.note ? <span className="text-muted-foreground"> · {step.note}</span> : null}
                </span>
                {step.ms !== null ? <span className="shrink-0 tabular-nums text-muted-foreground">{seconds(step.ms)}</span> : null}
              </li>
            ))}
          </ol>
        </div>
      ) : item.decidedBy === "you" && !item.leftToYou ? (
        <span className="text-muted-foreground">The reviewer was not on for this request, so it went straight to you.</span>
      ) : null}
      {item.status === "allowed" || item.status === "denied" ? <RuleShortcut item={item} /> : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span>{item.kind}</span>
        {item.permissionMode ? <span>mode: {item.permissionMode}</span> : null}
        {item.cwd ? <span className="truncate font-mono">{item.cwd}</span> : null}
        {item.settledAt ? <span>settled {clock(item.settledAt)}</span> : null}
        <button
          type="button"
          className="underline underline-offset-2 hover:text-foreground"
          onClick={() => void experimental_copyToClipboard({ text: item.headline })}
        >
          Copy
        </button>
      </div>
    </div>
  );
}
