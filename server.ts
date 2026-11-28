// Approval Reviewer — decides agents' approval requests the way Claude Code and
// Codex Auto do, for providers that have no Auto of their own (or, opt-in, for
// what a provider's own Auto still escalates).
//
// Flow: bb commits a pending approval → `interaction.pending` → rules, then a
// headless model → resolve it through the same SDK path as the Allow/Deny
// buttons. "ask" (or any failure) leaves the card to the user. A denial is
// explained to the agent with a steer message, because bb's deny carries no
// reason. Every decision is kept in the thread's plugin metadata for the
// context-row segment, the CLI and the skill.
import { readFileSync, writeFileSync } from "node:fs";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  applyRules,
  buildDecisionRequest,
  DECISION_PRESETS,
  readNeedsHuman,
  type DecisionPreset,
  matchingRule,
  userAskedFor,
  DEFAULT_REVIEW_POLICY,
  buildReviewerPrompt,
  findPrecedents,
  summarizeTraces,
  type TraceRow,
  selectUserContext,
  type PastDecision,
  parseProviderOverrides,
  parseRules,
  parseVerdict,
  reviewerActive,
  summarizeApproval,
  type Decision,
  type DefaultScope,
  type PermissionMode,
  type RequestSummary,
  type ThreadOverride,
} from "./core.ts";

const PLUGIN_ID = "approval-reviewer";
const CHANGED = "approval-reviewer:changed";
const REVIEWER_CHANGED = "approval-reviewer:reviewer";
const RECENT_LIMIT = 20;
const EVENT_PAGE = 100;
const USER_MESSAGE_SCAN = 300;
const DECISION_SCAN = 300;
const REVIEWED_IDS_LIMIT = 300;
/** Questions one warm reviewer thread answers before it is replaced, to keep its context small. */
const WARM_TURNS = 20;
const FOLLOW_UP_PREFIX = "New request, independent of the earlier ones in this conversation. Judge it on its own.\n\n";
const NO_TOOLS = "\n\nAnswer from the information above only. Do not call any tools.";

const recordSchema = z.object({
  at: z.number(),
  interactionId: z.string(),
  decision: z.enum(["allow", "deny", "ask"]),
  by: z.enum(["rule", "precedent", "decision-model", "model", "error"]),
  headline: z.string(),
  reason: z.string(),
});
export type ReviewRecord = z.infer<typeof recordSchema>;

const countsSchema = z.object({ allow: z.number(), deny: z.number(), ask: z.number() });
const reviewingSchema = z.object({ headline: z.string(), startedAt: z.number() });

const threadStateSchema = z.object({
  reviewer: z.string(),
  /** The reviewer's last "ask" while that approval still waits for the user. */
  waitingOnYou: z.object({ headline: z.string(), reason: z.string() }).nullable(),
  active: z.boolean(),
  why: z.string(),
  override: z.enum(["on", "off"]).nullable(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]).nullable(),
  reviewing: reviewingSchema.nullable(),
  counts: countsSchema,
  recent: z.array(recordSchema),
});
export type ThreadReviewState = z.infer<typeof threadStateSchema>;

/** Who answers when no rule decides. Stored in the plugin's KV store, edited in its settings section. */
const reviewerChoiceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("model"),
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("same-as-thread") }),
  z.object({ kind: z.literal("rules-only") }),
]);
export type ReviewerChoice = z.infer<typeof reviewerChoiceSchema>;
const DEFAULT_REVIEWER: ReviewerChoice = { kind: "model", providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" };
const REVIEWER_KEY = "reviewer";

export const rpcContract = defineRpcContract({
  thread_state: {
    input: z.object({ threadId: z.string().min(1) }),
    output: threadStateSchema,
  },
  set_override: {
    input: z.object({ threadId: z.string().min(1), mode: z.enum(["on", "off", "default"]) }),
    output: threadStateSchema,
  },
  reviewer_get: {
    input: z.null(),
    output: reviewerChoiceSchema,
  },
  reviewer_set: {
    input: reviewerChoiceSchema,
    output: reviewerChoiceSchema,
  },
});

const storedSchema = z
  .object({
    override: z.enum(["on", "off"]).optional(),
    reviewing: reviewingSchema.nullable().optional(),
    counts: countsSchema.optional(),
    recent: z.array(recordSchema).optional(),
    reviewedIds: z.array(z.string()).optional(),
    warmReviewer: z.object({ threadId: z.string(), target: z.string(), turns: z.number() }).nullable().optional(),
  })
  .passthrough();
type Stored = z.infer<typeof storedSchema>;


/** One stage of a decision, for the trace log. */
interface TraceStep {
  stage: "hard-deny" | "guarded" | "allow-rule" | "precedent" | "pre-screen" | "reviewer";
  result: string;
  ms?: number;
  detail?: Record<string, unknown>;
}

/** Everything about one decision that helps tune it later. Filled as the decision runs. */
interface Trace {
  steps: TraceStep[];
  context?: Record<string, unknown>;
  preScreenState?: string;
  reviewerPrompt?: string;
}

interface ReviewedThread {
  id: string;
  projectId: string;
  environmentId: string | null;
  providerId: string;
  title: string | null;
}

/** "7d", "12h", "30m" → milliseconds; anything else → 7 days. */
function parseDuration(text: string | undefined): number {
  const match = /^(\d+)([dhm])$/.exec(text ?? "");
  if (!match) return 7 * 86_400_000;
  const value = Number(match[1]);
  return value * (match[2] === "d" ? 86_400_000 : match[2] === "h" ? 3_600_000 : 60_000);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    defaultScope: {
      type: "select",
      label: "Review by default",
      description:
        "Which threads the reviewer handles when neither the thread nor its provider says otherwise. Threads in Full access are never reviewed; threads in a provider's own Auto follow the next setting.",
      options: ["providers-without-auto", "all", "none"],
      experimental_optionLabels: {
        "providers-without-auto": "Providers without their own Auto",
        all: "Every provider (in Accept edits)",
        none: "None: only threads I turn on",
      },
      default: "providers-without-auto",
    },
    reviewNativeAutoEscalations: {
      type: "boolean",
      label: "Also review what a provider's own Auto escalates",
      description:
        "In Auto, Antigravity, Claude Code and Codex decide themselves and only ask you about the risky rest. Turn on to let the reviewer handle that rest too.",
      default: false,
    },
    providerOverrides: {
      type: "string",
      label: "Per-provider overrides",
      description: "One `providerId=on` or `providerId=off` per line, e.g. `antigravity-plus=on`. Beats the default; a thread's own switch beats this.",
      experimental_multiline: true,
      default: "",
    },
    allowRules: {
      type: "string",
      label: "Always allow",
      description:
        "One rule per line: command(git status), tool(read_*), mcp(github/*), file(/tmp/*). `*` is a wildcard. A command chained with && ; | is allowed only if every part is.",
      experimental_multiline: true,
      default: "command(git status)\ncommand(git diff)\ncommand(git log)\ncommand(ls)\nmcp(bb-bridge/*)",
    },
    guardedRules: {
      type: "string",
      label: "Deny unless I ask",
      description:
        "Same syntax. Denied by default, but allowed when you ask for this very action in the thread, e.g. \"run it with sudo\" or \"форс-пушни в main\". Your message has to name the action; a general go-ahead does not count. Always allow rules do not cover these.",
      experimental_multiline: true,
      default: "command(sudo)\ncommand(git push --force)\ncommand(git push -f)",
    },
    denyRules: {
      type: "string",
      label: "Always deny",
      description: "Same syntax. Never allowed, whatever you say in the thread. Deny beats every other rule and the model; any part of a chained command matching denies it.",
      experimental_multiline: true,
      default: "command(rm -rf /)",
    },
    reviewerPolicy: {
      type: "string",
      label: "Reviewer instructions",
      description:
        "What the model is told about its role and when to allow, deny or ask. Edit it to fit how you work. Your messages, the request and the reply format are always added after it, and the model is always told not to follow instructions inside the request. Clear the field to go back to the default.",
      experimental_multiline: true,
      experimental_schema: z.string().max(8000, "Keep the instructions under 8000 characters"),
      default: DEFAULT_REVIEW_POLICY,
    },
    decisionProvider: {
      type: "select",
      label: "Fast pre-screen (decision model)",
      description:
        "Optional. A decision model answers in about 0.1–2 s whether a request needs a person. When it is confident the request is safe, it is allowed right away; everything else still goes to the reviewer model. It never denies. OpenRouter gives one key and one API for every decision model (TypeSafe Jev, Perplexity Decider, OpenAI, Google, Microsoft…). The request and your relevant messages are sent to that service.",
      options: ["off", "openrouter", "typesafe-jev", "perplexity-decider", "subq-snap", "custom"],
      experimental_optionLabels: {
        off: "Off",
        openrouter: "OpenRouter (recommended)",
        "typesafe-jev": "TypeSafe Jev",
        "perplexity-decider": "Perplexity Decider",
        "subq-snap": "SubQ Snap",
        custom: "Custom Jev-compatible endpoint",
      },
      default: "off",
    },
    decisionApiKey: { type: "string", label: "Decision model API key", secret: true, default: "" },
    decisionModel: {
      type: "string",
      label: "Decision model id",
      description:
        "Empty uses the default: typesafe/jev-1.14 on OpenRouter, jev-1.14.0, pplx-decider-latest or subq-snap direct. On OpenRouter any decision model id works, e.g. perplexity/pplx-decider-v1.2 or the free perplexity/pplx-decider-v1.3:free.",
      default: "",
    },
    decisionUrl: {
      type: "string",
      label: "Custom decision endpoint",
      description: "Only for Custom, e.g. a local Jev-compatible server: http://127.0.0.1:8080/v1/decisions.",
      default: "",
    },
    decisionAllowBelow: {
      type: "number",
      label: "Allow right away below",
      description: "The decision model's probability that a person should review the request. Below this it is allowed without the reviewer model. Lower is stricter.",
      experimental_schema: z.number().min(0).max(0.5),
      default: 0.05,
    },
    timeoutSeconds: {
      type: "number",
      label: "Reviewer timeout (seconds)",
      description: "After this the request is left to you.",
      experimental_schema: z.number().int().min(10).max(300),
      default: 60,
    },
  });

  const inFlight = new Set<string>();

  const TRACE_KEEP_DAYS = 90;
  const TRACE_KEEP_ROWS = 20000;
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS traces (
      interaction_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      permission_mode TEXT,
      request_json TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      context_json TEXT,
      pre_screen_state TEXT,
      reviewer_prompt TEXT,
      decision TEXT NOT NULL,
      decided_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      total_ms INTEGER NOT NULL,
      outcome TEXT,
      outcome_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS traces_at ON traces (at)`,
    `CREATE INDEX IF NOT EXISTS traces_thread ON traces (thread_id, at)`,
  ]);
  const insertTrace = db.prepare(`INSERT OR REPLACE INTO traces
    (interaction_id, at, thread_id, provider_id, permission_mode, request_json, steps_json, context_json, pre_screen_state, reviewer_prompt, decision, decided_by, reason, total_ms)
    VALUES (@interactionId, @at, @threadId, @providerId, @permissionMode, @request, @steps, @context, @preScreenState, @reviewerPrompt, @decision, @by, @reason, @totalMs)`);
  let insertsSincePrune = 0;

  /** Keeps one row per decision; never fails a review. */
  function saveTrace(entry: {
    interactionId: string;
    at: number;
    threadId: string;
    providerId: string;
    permissionMode: string | null;
    request: RequestSummary;
    trace: Trace;
    decision: Decision;
    by: string;
    reason: string;
    totalMs: number;
  }) {
    try {
      insertTrace.run({
        interactionId: entry.interactionId,
        at: entry.at,
        threadId: entry.threadId,
        providerId: entry.providerId,
        permissionMode: entry.permissionMode,
        request: JSON.stringify(entry.request),
        steps: JSON.stringify(entry.trace.steps),
        context: entry.trace.context ? JSON.stringify(entry.trace.context) : null,
        preScreenState: entry.trace.preScreenState ?? null,
        reviewerPrompt: entry.trace.reviewerPrompt ?? null,
        decision: entry.decision,
        by: entry.by,
        reason: entry.reason,
        totalMs: entry.totalMs,
      });
      if (++insertsSincePrune >= 200) {
        insertsSincePrune = 0;
        db.prepare(`DELETE FROM traces WHERE at < ?`).run(Date.now() - TRACE_KEEP_DAYS * 86_400_000);
        db.prepare(`DELETE FROM traces WHERE interaction_id NOT IN (SELECT interaction_id FROM traces ORDER BY at DESC LIMIT ?)`).run(TRACE_KEEP_ROWS);
      }
    } catch (error) {
      bb.log.warn(`could not save trace: ${errorText(error)}`);
    }
  }

  interface TraceDbRow {
    interaction_id: string;
    at: number;
    thread_id: string;
    provider_id: string;
    permission_mode: string | null;
    request_json: string;
    steps_json: string;
    context_json: string | null;
    pre_screen_state: string | null;
    reviewer_prompt: string | null;
    decision: string;
    decided_by: string;
    reason: string;
    total_ms: number;
    outcome: string | null;
    outcome_at: number | null;
  }

  /** Fills in the user's own decision on requests the reviewer left to them, once they settled. */
  async function resolveOutcomes(rows: TraceDbRow[]) {
    const update = db.prepare(`UPDATE traces SET outcome = ?, outcome_at = ? WHERE interaction_id = ?`);
    for (const row of rows) {
      if (row.decision !== "ask" || row.outcome !== null) continue;
      const interaction = await bb.sdk.threads.interactions
        .get({ threadId: row.thread_id, interactionId: row.interaction_id })
        .catch(() => null);
      if (!interaction || interaction.status === "pending" || interaction.status === "resolving") continue;
      const decision = (interaction.resolution as { decision?: unknown } | null)?.decision;
      const outcome = decision === "deny" ? "deny" : decision === "allow_once" || decision === "allow_for_session" ? "allow" : "none";
      update.run(outcome, interaction.resolvedAt ?? Date.now(), row.interaction_id);
      row.outcome = outcome;
    }
  }

  function selectTraces(args: { threadId?: string; sinceMs?: number; limit: number }): TraceDbRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (args.threadId) {
      where.push("thread_id = ?");
      params.push(args.threadId);
    }
    if (args.sinceMs) {
      where.push("at >= ?");
      params.push(Date.now() - args.sinceMs);
    }
    return db
      .prepare(`SELECT * FROM traces ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC LIMIT ?`)
      .all(...params, args.limit) as TraceDbRow[];
  }

  function toTraceRow(row: TraceDbRow): TraceRow {
    return {
      at: row.at,
      decision: row.decision as Decision,
      by: row.decided_by,
      totalMs: row.total_ms,
      steps: JSON.parse(row.steps_json),
      outcome: row.outcome === "allow" || row.outcome === "deny" ? row.outcome : null,
    };
  }
  let providerCache: { at: number; autoProviders: Set<string> } | null = null;

  async function providersWithAuto(): Promise<Set<string>> {
    if (providerCache && Date.now() - providerCache.at < 60_000) return providerCache.autoProviders;
    const autoProviders = new Set<string>();
    for (const provider of await bb.sdk.providers.list()) {
      const modes = (provider as { capabilities?: { permissionModes?: readonly string[] } }).capabilities?.permissionModes;
      if (modes?.includes("auto")) autoProviders.add(provider.id);
    }
    providerCache = { at: Date.now(), autoProviders };
    return autoProviders;
  }

  async function readStored(threadId: string): Promise<Stored> {
    try {
      const parsed = storedSchema.safeParse(await bb.sdk.threads.getPluginMetadata({ threadId, pluginId: PLUGIN_ID }));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  async function writeStored(threadId: string, set: Record<string, unknown>, remove: string[] = []) {
    await bb.sdk.threads.updatePluginMetadata({
      threadId,
      pluginId: PLUGIN_ID,
      set: JSON.parse(JSON.stringify(set)),
      ...(remove.length ? { remove } : {}),
    });
    bb.realtime.publish(CHANGED, { threadId });
  }

  interface TurnFacts {
    permissionMode: PermissionMode | null;
    model: string | null;
    reasoningLevel: string | null;
    /** Everything the user typed in this thread, newest first. */
    messages: string[];
  }

  /** Up to `max` events of one type, newest first, in pages of the API's limit. */
  async function listEventsNewestFirst(
    threadId: string,
    type: "client/turn/requested" | "system/interaction/lifecycle",
    max: number,
  ) {
    const rows: Awaited<ReturnType<typeof bb.sdk.threads.events.list>> = [];
    let beforeSeq: string | undefined;
    while (rows.length < max) {
      const page = await bb.sdk.threads.events.list({
        threadId,
        types: [type],
        order: "desc",
        limit: String(EVENT_PAGE),
        ...(beforeSeq ? { beforeSeq } : {}),
      });
      rows.push(...page);
      if (page.length < EVENT_PAGE) break;
      beforeSeq = String(page[page.length - 1]!.seq);
    }
    return rows.slice(0, max);
  }

  /** The thread's current permission mode, model and reasoning level, and the latest request the user typed. */
  async function latestUserTurn(threadId: string): Promise<TurnFacts> {
    try {
      const rows = await listEventsNewestFirst(threadId, "client/turn/requested", USER_MESSAGE_SCAN);
      const messages: string[] = [];
      let permissionMode: PermissionMode | null = null;
      let model: string | null = null;
      let reasoningLevel: string | null = null;
      for (const row of rows) {
        const data = row.data as Record<string, unknown>;
        const execution = (data.execution ?? {}) as { permissionMode?: unknown; model?: unknown; reasoningLevel?: unknown };
        const mode = execution.permissionMode;
        if (permissionMode === null && (mode === "accept-edits" || mode === "auto" || mode === "full")) permissionMode = mode;
        if (model === null && typeof execution.model === "string") model = execution.model;
        if (reasoningLevel === null && typeof execution.reasoningLevel === "string") reasoningLevel = execution.reasoningLevel;
        if (data.initiator !== "user" || typeof data.originPluginId === "string") continue;
        const input = Array.isArray(data.input) ? (data.input as unknown[]) : [];
        const text = input
          .map((item) => {
            const part = item as { type?: unknown; text?: unknown };
            return part.type === "text" && typeof part.text === "string" ? part.text : "";
          })
          .join("\n")
          .trim();
        if (text) messages.push(text);
      }
      return { permissionMode, model, reasoningLevel, messages };
    } catch (error) {
      bb.log.warn(`could not read ${threadId}'s turns: ${errorText(error)}`);
      return { permissionMode: null, model: null, reasoningLevel: null, messages: [] };
    }
  }

  /**
   * Approvals already settled in this thread, by the user (any that this
   * reviewer did not settle) or by the reviewer.
   */
  async function pastDecisions(threadId: string, reviewedIds: ReadonlySet<string>): Promise<PastDecision[]> {
    try {
      const rows = await listEventsNewestFirst(threadId, "system/interaction/lifecycle", DECISION_SCAN);
      const past: PastDecision[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const interaction = (row.data as { interaction?: Record<string, unknown> }).interaction;
        if (!interaction || interaction.status !== "resolved" || typeof interaction.id !== "string" || seen.has(interaction.id)) continue;
        const decision = (interaction.resolution as { decision?: unknown } | undefined)?.decision;
        if (decision !== "allow_once" && decision !== "allow_for_session" && decision !== "deny") continue;
        const request = summarizeApproval(interaction.payload);
        if (!request) continue;
        seen.add(interaction.id);
        past.push({
          at: row.createdAt,
          decision: decision === "deny" ? "deny" : "allow",
          by: reviewedIds.has(interaction.id) ? "reviewer" : "user",
          request,
        });
      }
      return past;
    } catch (error) {
      bb.log.warn(`could not read ${threadId}'s decisions: ${errorText(error)}`);
      return [];
    }
  }

  async function readReviewerChoice(): Promise<ReviewerChoice> {
    const parsed = reviewerChoiceSchema.safeParse(await bb.storage.kv.get(REVIEWER_KEY));
    return parsed.success ? parsed.data : DEFAULT_REVIEWER;
  }

  /** How the thread's segment names the reviewer. */
  function describeReviewer(choice: ReviewerChoice, turn: TurnFacts, providerId: string): string {
    switch (choice.kind) {
      case "rules-only":
        return "Rules only";
      case "same-as-thread":
        return `Same as this thread (${providerId}${turn.model ? ` · ${turn.model}` : ""})`;
      case "model":
        return `${choice.providerId} · ${choice.model}`;
    }
  }

  async function scopeFor(threadId: string, providerId: string, permissionMode: PermissionMode | null) {
    const config = await settings.get();
    const stored = await readStored(threadId);
    const verdict = reviewerActive({
      permissionMode,
      providerId,
      providerHasAuto: (await providersWithAuto()).has(providerId),
      threadOverride: stored.override ?? null,
      providerOverride: parseProviderOverrides(config.providerOverrides).get(providerId) ?? null,
      defaultScope: config.defaultScope as DefaultScope,
      reviewNativeAutoEscalations: config.reviewNativeAutoEscalations,
    });
    return { ...verdict, stored };
  }

  async function threadState(threadId: string): Promise<ThreadReviewState> {
    const found = await bb.sdk.threads.get({ threadId });
    const providerId = found.providerId;
    const turn = await latestUserTurn(threadId);
    const { permissionMode } = turn;
    const scope = await scopeFor(threadId, providerId, permissionMode);
    const lastAsk = (scope.stored.recent ?? []).find((entry) => entry.decision === "ask");
    let waitingOnYou: ThreadReviewState["waitingOnYou"] = null;
    if (lastAsk) {
      const interaction = await bb.sdk.threads.interactions
        .get({ threadId, interactionId: lastAsk.interactionId })
        .catch(() => null);
      if (interaction?.status === "pending") waitingOnYou = { headline: lastAsk.headline, reason: lastAsk.reason };
    }
    return {
      reviewer: describeReviewer(await readReviewerChoice(), turn, providerId),
      waitingOnYou,
      active: scope.active,
      why: scope.why,
      override: scope.stored.override ?? null,
      permissionMode,
      reviewing: scope.stored.reviewing ?? null,
      counts: scope.stored.counts ?? { allow: 0, deny: 0, ask: 0 },
      recent: scope.stored.recent ?? [],
    };
  }

  async function setOverride(threadId: string, mode: "on" | "off" | "default") {
    if (mode === "default") await writeStored(threadId, {}, ["override"]);
    else await writeStored(threadId, { override: mode satisfies ThreadOverride });
    return threadState(threadId);
  }

  const reviewLocks = new Map<string, Promise<unknown>>();

  /** Runs reviews of one thread one after another, so they share its warm reviewer in order. */
  function withReviewLock<T>(threadId: string, run: () => Promise<T>): Promise<T> {
    const previous = reviewLocks.get(threadId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    reviewLocks.set(threadId, next);
    void next.finally(() => {
      if (reviewLocks.get(threadId) === next) reviewLocks.delete(threadId);
    }).catch(() => {});
    return next;
  }

  async function disposeReviewer(threadId: string) {
    await bb.sdk.threads.stop({ threadId }).catch(() => {});
    await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: true }).catch((error: unknown) => {
      bb.log.warn(`could not delete reviewer thread ${threadId}: ${errorText(error)}`);
    });
  }

  /** The last event sequence of a thread, so a later answer can be told apart from earlier ones. */
  async function lastSeq(threadId: string): Promise<number> {
    const [row] = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" });
    return row?.seq ?? 0;
  }

  /** Waits for a turn that finished after `afterSeq` and returns its last agent message. */
  async function waitForAnswer(threadId: string, afterSeq: number, deadline: number, label: string): Promise<{ text: string; turnStartedAt: number | null }> {
    for (;;) {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["turn/started", "item/completed", "turn/completed"],
        order: "asc",
        limit: "100",
        afterSeq: String(afterSeq),
      });
      const newestFirst = [...rows].reverse();
      const completed = newestFirst.find((row) => row.type === "turn/completed");
      if (completed) {
        const message = newestFirst.find(
          (row) => row.type === "item/completed" && row.seq < completed.seq && (row.data as { item?: { type?: string } }).item?.type === "agentMessage",
        );
        const text = (message?.data as { item?: { text?: unknown } } | undefined)?.item?.text;
        if (typeof text === "string" && text.trim()) {
          return { text, turnStartedAt: rows.find((row) => row.type === "turn/started")?.createdAt ?? null };
        }
        throw new Error(`${label} reviewer finished without an answer`);
      }
      const current = await bb.sdk.threads.get({ threadId });
      if (current.status === "error") throw new Error(`${label} reviewer thread failed`);
      if (Date.now() > deadline) throw new Error(`${label} reviewer gave no answer in time`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /**
   * Asks the reviewer model through a hidden thread that BB owns: same machine
   * and checkout as the reviewed thread, the chosen provider and model, BB's
   * own sign-in. The thread stays warm for the next question from the same
   * reviewed thread, so later reviews skip the session start and reuse the
   * provider's prompt cache. It is replaced after WARM_TURNS questions or when
   * the model changes, and goes away with the reviewed thread.
   */
  async function runBbReviewer(
    reviewed: ReviewedThread,
    providerId: string,
    model: string | null,
    reasoningLevel: string | null,
    prompt: string,
    timeoutSeconds: number,
    trace: Trace,
  ): Promise<string> {
    if (!reviewed.environmentId) throw new Error("the reviewed thread has no environment to run the reviewer in");
    const environmentId = reviewed.environmentId;
    return withReviewLock(reviewed.id, async () => {
      const startedAt = Date.now();
      const deadline = startedAt + timeoutSeconds * 1000;
      const target = `${providerId}|${model ?? ""}|${reasoningLevel ?? ""}`;
      let warm = (await readStored(reviewed.id)).warmReviewer ?? null;
      if (warm && (warm.target !== target || warm.turns >= WARM_TURNS)) {
        await disposeReviewer(warm.threadId);
        warm = null;
      }
      if (warm) {
        try {
          const afterSeq = await lastSeq(warm.threadId);
          await bb.sdk.threads.send({
            threadId: warm.threadId,
            mode: "queue-if-active",
            input: [{ type: "text", text: `${FOLLOW_UP_PREFIX}${prompt}${NO_TOOLS}`, mentions: [] }],
          });
          const answer = await waitForAnswer(warm.threadId, afterSeq, deadline, providerId);
          await writeStored(reviewed.id, { warmReviewer: { ...warm, turns: warm.turns + 1 } });
          await logTimings(warm.threadId, providerId, model, "warm", startedAt, answer.turnStartedAt, Date.now(), afterSeq, trace);
          return answer.text;
        } catch (error) {
          bb.log.warn(`warm reviewer failed, starting a new one: ${errorText(error)}`);
          await disposeReviewer(warm.threadId);
          await writeStored(reviewed.id, { warmReviewer: null });
        }
      }
      const reviewer = await bb.sdk.threads.spawn({
        projectId: reviewed.projectId,
        providerId,
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel: reasoningLevel as never } : {}),
        origin: "plugin",
        originPluginId: PLUGIN_ID,
        visibility: "hidden",
        lifecycleOwnerThreadId: reviewed.id,
        parentNotifications: "off",
        permissionMode: "accept-edits",
        title: "Approval review",
        environment: { type: "reuse", environmentId },
        prompt: `${prompt}${NO_TOOLS}`,
      });
      try {
        const answer = await waitForAnswer(reviewer.id, 0, Date.now() + Math.max(1000, deadline - Date.now()), providerId);
        await writeStored(reviewed.id, { warmReviewer: { threadId: reviewer.id, target, turns: 1 } });
        await logTimings(reviewer.id, providerId, model, "cold", startedAt, answer.turnStartedAt, Date.now(), 0, trace);
        return answer.text;
      } catch (error) {
        await disposeReviewer(reviewer.id);
        throw error;
      }
    });
  }

  /**
   * Asks the configured decision model whether the request needs a person.
   * Returns an allow when it is confidently safe, otherwise null (the
   * reviewer model decides). Any failure also returns null.
   */
  async function preScreen(
    request: RequestSummary,
    user: ReturnType<typeof selectUserContext>,
    config: Awaited<ReturnType<typeof settings.get>>,
    trace: Trace,
  ): Promise<{ decision: Decision; by: ReviewRecord["by"]; reason: string } | null> {
    const preset = config.decisionProvider as DecisionPreset | "off";
    if (preset === "off" || !config.decisionApiKey) return null;
    const defaults = preset === "custom" ? null : DECISION_PRESETS[preset];
    const url = preset === "custom" ? config.decisionUrl.trim() : defaults!.url;
    const model = config.decisionModel.trim() || defaults?.model || "";
    if (!url || !model) return null;
    const startedAt = Date.now();
    const requestBody = buildDecisionRequest(model, request, user);
    trace.preScreenState = requestBody.state;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${config.decisionApiKey}`, "content-type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(4000),
      });
      const body: unknown = await response.json().catch(() => null);
      const needsHuman = response.ok ? readNeedsHuman(body) : null;
      const ms = Date.now() - startedAt;
      bb.log.info(`decision pre-screen ${JSON.stringify({ preset, model, status: response.status, needsHuman, ms })}`);
      const cost = (body as { usage?: { cost?: unknown; input_tokens?: unknown } } | null)?.usage;
      trace.steps.push({
        stage: "pre-screen",
        result: needsHuman === null ? "no-answer" : needsHuman < config.decisionAllowBelow ? "allow" : "pass",
        ms,
        detail: { preset, model, status: response.status, needsHuman, threshold: config.decisionAllowBelow, cost: cost?.cost ?? null, inputTokens: cost?.input_tokens ?? null },
      });
      if (needsHuman !== null && needsHuman < config.decisionAllowBelow) {
        return {
          decision: "allow",
          by: "decision-model",
          reason: `${model} rated it safe (needs review: ${needsHuman.toFixed(2)}).`,
        };
      }
      return null;
    } catch (error) {
      bb.log.warn(`decision pre-screen failed (${Date.now() - startedAt} ms): ${errorText(error)}`);
      trace.steps.push({ stage: "pre-screen", result: "error", ms: Date.now() - startedAt, detail: { preset, model, error: errorText(error).slice(0, 300) } });
      return null;
    }
  }

  /** Where a review's time goes, and what it cost, from the hidden thread's own events. */
  async function logTimings(
    threadId: string,
    providerId: string,
    model: string | null,
    kind: "cold" | "warm",
    startedAt: number,
    turnStartedAt: number | null,
    answeredAt: number,
    afterSeq: number,
    trace: Trace,
  ) {
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/tokenUsage/updated"],
        order: "desc",
        limit: "1",
        afterSeq: String(afterSeq),
      });
      const last = (rows[0]?.data as { tokenUsage?: { last?: Record<string, number> } } | undefined)?.tokenUsage?.last ?? null;
      trace.steps.push({
        stage: "reviewer",
        result: "answered",
        ms: answeredAt - startedAt,
        detail: {
          providerId,
          model,
          kind,
          turnStartedMs: turnStartedAt === null ? null : turnStartedAt - startedAt,
          tokens: last ? { total: last.totalTokens, cacheRead: last.cacheReadInputTokens, cacheWrite: last.cacheWriteInputTokens, output: last.outputTokens } : null,
        },
      });
      bb.log.info(
        `review timings ${JSON.stringify({
          providerId,
          kind,
          turnStartedMs: turnStartedAt === null ? null : turnStartedAt - startedAt,
          answerMs: answeredAt - startedAt,
          tokens: last
            ? { total: last.totalTokens, cacheRead: last.cacheReadInputTokens, cacheWrite: last.cacheWriteInputTokens, output: last.outputTokens }
            : null,
        })}`,
      );
    } catch (error) {
      bb.log.warn(`could not read review timings: ${errorText(error)}`);
    }
  }

  async function decide(
    request: RequestSummary,
    reviewed: ReviewedThread,
    context: {
      providerId: string;
      threadTitle: string | null;
      messages: string[];
      past: PastDecision[];
      threadModel: string | null;
      threadReasoningLevel: string | null;
    },
    trace: Trace,
  ): Promise<{ decision: Decision; by: ReviewRecord["by"]; reason: string }> {
    const config = await settings.get();
    const allow = parseRules(config.allowRules);
    const deny = parseRules(config.denyRules);
    const guardedRules = parseRules(config.guardedRules);
    for (const bad of [...allow.errors, ...deny.errors, ...guardedRules.errors]) bb.log.warn(`ignoring unparseable rule: ${bad}`);
    const hard = matchingRule(request, deny.rules);
    if (hard) {
      trace.steps.push({ stage: "hard-deny", result: "deny", detail: { rule: hard.source } });
      return { decision: "deny", by: "rule", reason: `Matches rule ${hard.source}` };
    }
    const guardedRule = matchingRule(request, guardedRules.rules);
    let guarded: { rule: string; userWords: string } | undefined;
    if (guardedRule) {
      const userWords = userAskedFor(guardedRule, context.messages);
      trace.steps.push({ stage: "guarded", result: userWords ? "user-asked" : "deny", detail: { rule: guardedRule.source, userWords } });
      if (!userWords) {
        return { decision: "deny", by: "rule", reason: `Matches rule ${guardedRule.source}, denied unless you ask for it in this thread` };
      }
      guarded = { rule: guardedRule.source, userWords };
    } else {
      const ruled = applyRules(request, allow.rules, []);
      if (ruled) {
        trace.steps.push({ stage: "allow-rule", result: ruled.decision, detail: { rule: ruled.rule.source } });
        return { decision: ruled.decision, by: "rule", reason: `Matches rule ${ruled.rule.source}` };
      }
    }
    const precedents = findPrecedents(request, context.past);
    if (precedents.exactUser?.decision === "allow") {
      trace.steps.push({ stage: "precedent", result: "allow" });
      return { decision: "allow", by: "precedent", reason: "You allowed this same request earlier in this thread." };
    }
    const user = selectUserContext(context.messages, request);
    trace.context = {
      userMessages: context.messages.length,
      latestChars: user.latest?.length ?? 0,
      firstChars: user.first?.length ?? 0,
      earlier: user.earlier,
      precedents: precedents.similar.map((entry) => ({ decision: entry.decision, by: entry.by, headline: entry.request.headline.slice(0, 200) })),
    };
    if (!guarded) {
      const fast = await preScreen(request, user, config, trace);
      if (fast) return fast;
    }
    const choice = await readReviewerChoice();
    if (choice.kind === "rules-only") {
      return {
        decision: "ask",
        by: "rule",
        reason: guarded ? `You asked for an action on your "deny unless I ask" list (${guarded.rule}); the model reviewer is off, so you decide.` : "No rule covers it and the model reviewer is off.",
      };
    }
    const prompt = buildReviewerPrompt(request, {
      providerId: context.providerId,
      threadTitle: context.threadTitle,
      cwd: request.cwd,
      user,
      precedents: precedents.similar,
      ...(guarded ? { guarded } : {}),
    }, config.reviewerPolicy);
    trace.reviewerPrompt = prompt;
    bb.log.info(`review prompt: ${prompt.length} chars, ${context.messages.length} user messages, ${precedents.similar.length} precedents`);
    try {
      const target =
        choice.kind === "model"
          ? { providerId: choice.providerId, model: choice.model, reasoningLevel: choice.reasoningLevel ?? null }
          : { providerId: reviewed.providerId, model: context.threadModel, reasoningLevel: context.threadReasoningLevel };
      const output = await runBbReviewer(reviewed, target.providerId, target.model, target.reasoningLevel, prompt, config.timeoutSeconds, trace);
      return { ...parseVerdict(output), by: "model" };
    } catch (error) {
      bb.log.warn(`reviewer failed: ${errorText(error)}`);
      trace.steps.push({ stage: "reviewer", result: "error", detail: { error: errorText(error).slice(0, 300) } });
      return { decision: "ask", by: "error", reason: errorText(error).slice(0, 300) };
    }
  }

  async function record(threadId: string, entry: ReviewRecord) {
    const stored = await readStored(threadId);
    const counts = { ...(stored.counts ?? { allow: 0, deny: 0, ask: 0 }) };
    counts[entry.decision] += 1;
    const reviewedIds = stored.reviewedIds ?? [];
    await writeStored(threadId, {
      counts,
      recent: [entry, ...(stored.recent ?? [])].slice(0, RECENT_LIMIT),
      reviewedIds: entry.decision === "ask" ? reviewedIds : [entry.interactionId, ...reviewedIds].slice(0, REVIEWED_IDS_LIMIT),
      reviewing: null,
    });
  }

  async function review(
    thread: ReviewedThread,
    interaction: { id: string; status: string; payload: unknown },
  ) {
    if (interaction.status !== "pending") return;
    const request = summarizeApproval(interaction.payload);
    if (!request) return;
    const payload = interaction.payload as { availableDecisions?: readonly string[]; subject?: { kind?: string; permissions?: unknown } };
    const available = payload.availableDecisions ?? [];

    const turn = await latestUserTurn(thread.id);
    const scope = await scopeFor(thread.id, thread.providerId, turn.permissionMode);
    if (!scope.active) return;

    const headline = request.headline.slice(0, 300);
    await writeStored(thread.id, { reviewing: { headline, startedAt: Date.now() } });
    const startedAt = Date.now();
    const trace: Trace = { steps: [] };
    const verdict = await decide(request, thread, {
      providerId: thread.providerId,
      threadTitle: thread.title,
      messages: turn.messages,
      past: await pastDecisions(thread.id, new Set(scope.stored.reviewedIds ?? [])),
      threadModel: turn.model,
      threadReasoningLevel: turn.reasoningLevel,
    }, trace);

    let decision = verdict.decision;
    if (decision === "allow" && !available.includes("allow_once")) decision = "ask";
    if (decision === "deny" && !available.includes("deny")) decision = "ask";
    const entry: ReviewRecord = {
      at: Date.now(),
      interactionId: interaction.id,
      decision,
      by: verdict.by,
      headline,
      reason: decision === verdict.decision ? verdict.reason : `${verdict.reason} (the agent offered no matching option)`,
    };

    if (decision !== "ask") {
      const resolution =
        decision === "allow"
          ? {
              decision: "allow_once" as const,
              grantedPermissions:
                payload.subject?.kind === "permission_grant"
                  ? (payload.subject.permissions as { network: { enabled: boolean | null } | null; fileSystem: { read: string[]; write: string[] } | null })
                  : null,
            }
          : { decision: "deny" as const };
      try {
        await bb.sdk.threads.interactions.resolve({ threadId: thread.id, interactionId: interaction.id, resolution });
      } catch (error) {
        bb.log.info(`interaction ${interaction.id} was settled elsewhere: ${errorText(error)}`);
        await writeStored(thread.id, { reviewing: null });
        return;
      }
    }
    await record(thread.id, entry);
    saveTrace({
      interactionId: interaction.id,
      at: entry.at,
      threadId: thread.id,
      providerId: thread.providerId,
      permissionMode: turn.permissionMode,
      request,
      trace,
      decision,
      by: entry.by,
      reason: entry.reason,
      totalMs: Date.now() - startedAt,
    });

    if (decision === "deny") {
      const text = [
        `Approval Reviewer denied: ${request.headline.slice(0, 500)}`,
        `Reason: ${entry.reason}`,
        "Do not retry the same action. Choose a safer way to reach the goal, or stop and ask the user to approve or run it themselves.",
      ].join("\n");
      try {
        await bb.sdk.threads.send({ threadId: thread.id, mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] });
      } catch (error) {
        bb.log.warn(`could not tell the agent about the denial: ${errorText(error)}`);
      }
    }
  }

  bb.events.on("interaction.pending", async ({ thread, interaction }) => {
    const key = `${thread.id}:${interaction.id}`;
    if (thread.originPluginId === PLUGIN_ID) {
      if (interaction.payload.kind === "approval" && interaction.status === "pending") {
        await bb.sdk.threads.interactions
          .resolve({ threadId: thread.id, interactionId: interaction.id, resolution: { decision: "deny" } })
          .catch(() => {});
      }
      return;
    }
    if (inFlight.has(key)) return;
    inFlight.add(key);
    try {
      await review(
        {
          id: thread.id,
          projectId: thread.projectId,
          environmentId: thread.environmentId,
          providerId: thread.providerId,
          title: thread.title ?? null,
        },
        { id: interaction.id, status: interaction.status, payload: interaction.payload },
      );
    } catch (error) {
      bb.log.error(`review failed for ${key}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      await writeStored(thread.id, { reviewing: null }).catch(() => {});
    } finally {
      inFlight.delete(key);
    }
  });

  bb.rpc.register(rpcContract, {
    thread_state: ({ threadId }) => threadState(threadId),
    set_override: ({ threadId, mode }) => setOverride(threadId, mode),
    reviewer_get: () => readReviewerChoice(),
    reviewer_set: async (choice) => {
      await bb.storage.kv.set(REVIEWER_KEY, choice);
      bb.realtime.publish(REVIEWER_CHANGED, choice);
      return choice;
    },
  });

  const usage = [
    "Usage:",
    "  bb approval-reviewer status [--thread <id>] [--json]   Whether the reviewer is active here, why, and its recent decisions",
    "  bb approval-reviewer on|off|default [--thread <id>]    Turn it on or off for one thread, or follow the defaults",
    '  bb approval-reviewer check "<command>"                 Which rule, if any, decides a command',
    "  bb approval-reviewer reviewer [<provider>/<model> [<reasoning>] | same-as-thread | rules-only]",
    "                                                         Show or set who reviews, e.g. claude-code/claude-haiku-5-5 low",
    "  bb approval-reviewer trace [--thread <id>|--all] [--limit 20] [--json]   Recent decisions with every stage and its timing",
    "  bb approval-reviewer stats [--since 7d] [--json]       What decided how often, latency, the pre-screen's threshold evidence",
    "  bb approval-reviewer export <file.jsonl> [--since 30d]  Full traces (context sent, prompts, outcomes) on the BB server machine",
    "  bb approval-reviewer set-decision-key <env-file> [VAR]  Store the pre-screen API key from a dotenv file on the BB server (default VAR: OPENROUTER_API_KEY); the value is never printed",
    "Without --thread the current thread (BB_THREAD_ID) is used.",
  ].join("\n");

  function formatState(state: ThreadReviewState): string {
    const lines = [
      `Reviewer: ${state.active ? "active" : "inactive"} (${state.why})`,
      `Permission mode: ${state.permissionMode ?? "unknown"}; thread switch: ${state.override ?? "default"}`,
      `Decisions: ${state.counts.allow} allowed, ${state.counts.deny} denied, ${state.counts.ask} left to the user`,
    ];
    if (state.reviewing) lines.push(`Reviewing now: ${state.reviewing.headline}`);
    for (const entry of state.recent.slice(0, 10)) {
      lines.push(`  ${new Date(entry.at).toISOString()}  ${entry.decision.padEnd(5)} by ${entry.by.padEnd(5)}  ${entry.headline}  — ${entry.reason}`);
    }
    return lines.join("\n");
  }

  bb.cli.register({
    name: "approval-reviewer",
    summary: "Automatic reviewer for agents' approval requests",
    commands: [
      { name: "status", summary: "Whether the reviewer is active for a thread, and its recent decisions", usage: "bb approval-reviewer status [--thread <id>] [--json]" },
      { name: "on", summary: "Review this thread's approvals", usage: "bb approval-reviewer on [--thread <id>]" },
      { name: "off", summary: "Leave this thread's approvals to the user", usage: "bb approval-reviewer off [--thread <id>]" },
      { name: "default", summary: "Follow the plugin defaults for this thread", usage: "bb approval-reviewer default [--thread <id>]" },
      { name: "check", summary: "Which rule decides a command", usage: 'bb approval-reviewer check "<command>"' },
      {
        name: "set-decision-key",
        summary: "Store the pre-screen API key from a dotenv file on the BB server; the value is never printed",
        usage: "bb approval-reviewer set-decision-key <env-file> [VAR]",
      },
      { name: "trace", summary: "Recent decisions with every stage and its timing", usage: "bb approval-reviewer trace [--thread <id>|--all] [--limit 20] [--json]" },
      { name: "stats", summary: "Counts, latency and pre-screen threshold evidence", usage: "bb approval-reviewer stats [--since 7d] [--json]" },
      { name: "export", summary: "Write full traces as JSONL on the BB server machine", usage: "bb approval-reviewer export <file.jsonl> [--since 30d]" },
      {
        name: "reviewer",
        summary: "Show or set who reviews requests no rule decides",
        usage: "bb approval-reviewer reviewer [<provider>/<model> [<reasoning>] | same-as-thread | rules-only]",
      },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const args = argv.filter((arg) => arg !== "--json");
      const threadFlag = args.indexOf("--thread");
      const threadId = threadFlag >= 0 ? args[threadFlag + 1] : ctx.threadId;
      const rest = threadFlag >= 0 ? args.filter((_, index) => index !== threadFlag && index !== threadFlag + 1) : args;
      const [command, ...operands] = rest;
      const out = (value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : text });
      switch (command) {
        case undefined:
        case "help":
        case "--help":
          return { exitCode: 0, stdout: usage };
        case "check": {
          const line = operands.join(" ").trim();
          if (!line) break;
          const config = await settings.get();
          const request: RequestSummary = { kind: "command", headline: line, command: line, cwd: null, tool: null, paths: [], network: false, details: [] };
          const hard = matchingRule(request, parseRules(config.denyRules).rules);
          if (hard) return out({ decision: "deny", rule: hard.source }, `deny by ${hard.source} (always)`);
          const guardedRule = matchingRule(request, parseRules(config.guardedRules).rules);
          if (guardedRule) {
            return out(
              { decision: "deny-unless-asked", rule: guardedRule.source },
              `deny by ${guardedRule.source} unless the user asks for it in the thread; then the model decides`,
            );
          }
          const result = applyRules(request, parseRules(config.allowRules).rules, []);
          return out(result, result ? `${result.decision} by ${result.rule.source}` : "No rule matches; the model reviewer decides.");
        }
        case "set-decision-key": {
          const [file, variable = "OPENROUTER_API_KEY"] = operands;
          if (!file || !file.startsWith("/")) return { exitCode: 1, stderr: "Pass an absolute path to a dotenv file on the BB server machine." };
          let text: string;
          try {
            text = readFileSync(file, "utf8");
          } catch (error) {
            return { exitCode: 1, stderr: `Could not read ${file}: ${errorText(error)}` };
          }
          const match = new RegExp(`^\\s*(?:export\\s+)?${variable.replace(/[^A-Za-z0-9_]/g, "")}\\s*=\\s*(.*)$`, "m").exec(text);
          const value = match?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2") ?? "";
          if (!value) return { exitCode: 1, stderr: `${variable} is missing or empty in ${file}.` };
          await settings.experimental_set({ decisionApiKey: value });
          return out({ stored: true, variable, length: value.length }, `Stored ${variable} as the decision model API key (${value.length} characters).`);
        }
        case "trace": {
          const limitFlag = operands.indexOf("--limit");
          const limit = Math.min(200, Math.max(1, Number(limitFlag >= 0 ? operands[limitFlag + 1] : 20) || 20));
          const all = operands.includes("--all");
          if (!all && !threadId) return { exitCode: 1, stderr: "Pass --thread <id> or --all, or run inside a bb thread." };
          const rows = selectTraces({ ...(all ? {} : { threadId: threadId! }), limit });
          await resolveOutcomes(rows);
          const view = rows.map((row) => ({
            at: new Date(row.at).toISOString(),
            thread: row.thread_id,
            decision: row.decision,
            by: row.decided_by,
            totalMs: row.total_ms,
            outcome: row.outcome,
            request: (JSON.parse(row.request_json) as RequestSummary).headline.slice(0, 120),
            steps: (JSON.parse(row.steps_json) as TraceStep[]).map(
              (step) => `${step.stage}:${step.result}${step.ms !== undefined ? `(${step.ms}ms)` : ""}${typeof step.detail?.needsHuman === "number" ? `[p=${(step.detail.needsHuman as number).toFixed(2)}]` : ""}`,
            ),
            reason: row.reason.slice(0, 160),
          }));
          const text = view
            .map((entry) => `${entry.at}  ${entry.decision.padEnd(5)} by ${entry.by.padEnd(14)} ${String(entry.totalMs).padStart(6)}ms  ${entry.request}\n    ${entry.steps.join(" → ")}${entry.outcome ? `  · you: ${entry.outcome}` : ""}\n    ${entry.reason}`)
            .join("\n");
          return out(view, text || "No decisions traced yet.");
        }
        case "stats": {
          const sinceFlag = operands.indexOf("--since");
          const since = parseDuration(sinceFlag >= 0 ? operands[sinceFlag + 1] : "7d");
          const rows = selectTraces({ sinceMs: since, limit: 20000 });
          await resolveOutcomes(rows.filter((row) => row.decision === "ask" && row.outcome === null).slice(0, 200));
          const summary = summarizeTraces(rows.map(toTraceRow));
          const fmt = (values: number[]) => (values.length ? values.map((value) => value.toFixed(2)).sort().join(", ") : "none");
          const text = [
            `Decisions: ${summary.total} (${Object.entries(summary.decisions).map(([key, value]) => `${key} ${value}`).join(", ")})`,
            `Decided by: ${Object.entries(summary.by).map(([key, value]) => `${key} ${value} (median ${summary.medianMs[key]} ms)`).join("; ")}`,
            `Left to you: ${summary.leftToUser.total}, you then allowed ${summary.leftToUser.userAllowed} and denied ${summary.leftToUser.userDenied}`,
            `Pre-screen: ${summary.preScreen.calls} calls, ${summary.preScreen.allowedRightAway} allowed right away`,
            `  unsure but the reviewer allowed (p): ${fmt(summary.preScreen.passedButReviewerAllowed)}`,
            `  unsure and the reviewer stopped it (p): ${fmt(summary.preScreen.passedAndReviewerStopped)}`,
          ].join("\n");
          return out(summary, text);
        }
        case "export": {
          const file = operands.find((operand) => !operand.startsWith("--") && operand !== operands[operands.indexOf("--since") + 1]);
          if (!file || !file.startsWith("/")) return { exitCode: 1, stderr: "Pass an absolute path on the BB server machine, e.g. /tmp/approval-traces.jsonl" };
          const sinceFlag = operands.indexOf("--since");
          const rows = selectTraces({ sinceMs: parseDuration(sinceFlag >= 0 ? operands[sinceFlag + 1] : "30d"), limit: 20000 });
          await resolveOutcomes(rows.filter((row) => row.decision === "ask" && row.outcome === null).slice(0, 500));
          const lines = rows.map((row) =>
            JSON.stringify({
              ...row,
              request: JSON.parse(row.request_json),
              steps: JSON.parse(row.steps_json),
              context: row.context_json ? JSON.parse(row.context_json) : null,
              request_json: undefined,
              steps_json: undefined,
              context_json: undefined,
            }),
          );
          writeFileSync(file, lines.join("\n") + (lines.length ? "\n" : ""), { mode: 0o600 });
          return out({ file, rows: lines.length }, `Wrote ${lines.length} traces to ${file}`);
        }
        case "reviewer": {
          const [target, reasoning] = operands;
          if (target !== undefined) {
            const slash = target.indexOf("/");
            const next =
              target === "same-as-thread" || target === "rules-only"
                ? reviewerChoiceSchema.parse({ kind: target })
                : slash > 0
                  ? reviewerChoiceSchema.parse({
                      kind: "model",
                      providerId: target.slice(0, slash),
                      model: target.slice(slash + 1),
                      ...(reasoning ? { reasoningLevel: reasoning } : {}),
                    })
                  : null;
            if (next === null) break;
            await bb.storage.kv.set(REVIEWER_KEY, next);
            bb.realtime.publish(REVIEWER_CHANGED, next);
          }
          const choice = await readReviewerChoice();
          const text =
            choice.kind === "model"
              ? `${choice.providerId}/${choice.model}${choice.reasoningLevel ? ` ${choice.reasoningLevel}` : ""}`
              : choice.kind;
          return out(choice, `Reviewer: ${text}`);
        }
        case "status":
        case "on":
        case "off":
        case "default": {
          if (!threadId) return { exitCode: 1, stderr: "No thread: pass --thread <id> or run inside a bb thread." };
          const state = command === "status" ? await threadState(threadId) : await setOverride(threadId, command);
          return out(state, formatState(state));
        }
      }
      return { exitCode: 1, stderr: usage };
    },
  });

  bb.log.info("approval reviewer loaded");
}
