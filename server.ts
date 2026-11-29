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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  parseRules,
  parseVerdict,
  defaultProviderScope,
  normalizeRule,
  type ProviderScope,
  reviewerActive,
  summarizeApproval,
  type Decision,
  type PermissionMode,
  type RequestSummary,
  type ThreadOverride,
} from "./core.ts";

const PLUGIN_ID = "approval-reviewer";
const CHANGED = "approval-reviewer:changed";
const REVIEWER_CHANGED = "approval-reviewer:reviewer";
const PROVIDERS_CHANGED = "approval-reviewer:providers";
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

const historyStepSchema = z.object({ stage: z.string(), result: z.string(), ms: z.number().nullable(), note: z.string().nullable() });
const historyItemSchema = z.object({
  interactionId: z.string(),
  at: z.number(),
  settledAt: z.number().nullable(),
  /** What the agent asked for: the command, tool, file change or permission. */
  kind: z.string(),
  headline: z.string(),
  cwd: z.string().nullable(),
  /** The agent's own stated reason, when it gave one. */
  agentReason: z.string().nullable(),
  status: z.enum(["allowed", "denied", "waiting", "reviewing", "cancelled"]),
  /** Who settled it: a rule, a precedent, the pre-screen, the reviewer model, or you. */
  decidedBy: z.enum(["rule", "precedent", "decision-model", "model", "you", "none"]),
  /** The reviewer's explanation (or which rule matched). */
  reason: z.string().nullable(),
  /** The reviewer passed it to you and you then decided. */
  leftToYou: z.boolean(),
  permissionMode: z.string().nullable(),
  totalMs: z.number().nullable(),
  preScreenP: z.number().nullable(),
  steps: z.array(historyStepSchema),
});
export type HistoryItem = z.infer<typeof historyItemSchema>;
const historySchema = z.object({ items: z.array(historyItemSchema), truncated: z.boolean() });
export type ThreadHistory = z.infer<typeof historySchema>;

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

const DEFAULT_RULES = {
  allowRules: "command(git status)\ncommand(git diff)\ncommand(git log)\ncommand(ls)\nmcp(bb-bridge/*)",
  guardedRules: "command(sudo)\ncommand(git push --force)\ncommand(git push -f)",
  denyRules: "command(rm -rf /)",
};

const preScreenServices = ["off", "openrouter", "typesafe-jev", "perplexity-decider", "subq-snap", "custom"] as const;

/** Everything the settings screen edits, kept in plugin kv (the key lives in a 0600 file). */
const configSchema = z.object({
  allowRules: z.string().max(20000).default(DEFAULT_RULES.allowRules),
  guardedRules: z.string().max(20000).default(DEFAULT_RULES.guardedRules),
  denyRules: z.string().max(20000).default(DEFAULT_RULES.denyRules),
  /** Empty means the built-in policy. */
  reviewerPolicy: z.string().max(8000, "Keep the instructions under 8000 characters").default(""),
  timeoutSeconds: z.number().int().min(10).max(300).default(60),
  preScreen: z
    .object({
      service: z.enum(preScreenServices).default("off"),
      /** Empty uses the service's default model. */
      model: z.string().max(200).default(""),
      url: z.string().max(500).default(""),
      allowBelow: z.number().min(0).max(0.5).default(0.05),
    })
    .default({ service: "off", model: "", url: "", allowBelow: 0.05 }),
  /** How many model reviews run at once, and how long an idle reviewer thread stays warm. */
  concurrency: z
    .object({
      total: z.number().int().min(1).max(12).default(4),
      perThread: z.number().int().min(1).max(4).default(2),
      /** 0 closes a reviewer thread right after it answers. */
      idleMinutes: z.number().int().min(0).max(240).default(15),
    })
    .default({ total: 4, perThread: 2, idleMinutes: 15 }),
});
export type ReviewerConfig = z.infer<typeof configSchema>;
const configPatchSchema = z.object({
  allowRules: z.string().max(20000).optional(),
  guardedRules: z.string().max(20000).optional(),
  denyRules: z.string().max(20000).optional(),
  reviewerPolicy: z.string().max(8000, "Keep the instructions under 8000 characters").optional(),
  timeoutSeconds: z.number().int().min(10).max(300).optional(),
  preScreen: z
    .object({
      service: z.enum(preScreenServices).optional(),
      model: z.string().max(200).optional(),
      url: z.string().max(500).optional(),
      allowBelow: z.number().min(0).max(0.5).optional(),
    })
    .optional(),
  concurrency: z
    .object({
      total: z.number().int().min(1).max(12).optional(),
      perThread: z.number().int().min(1).max(4).optional(),
      idleMinutes: z.number().int().min(0).max(240).optional(),
    })
    .optional(),
});
const CONFIG_KEY = "config";

const poolStatusSchema = z.object({
  /** Model reviews running now. */
  running: z.number(),
  /** Requests waiting for a free slot. */
  waiting: z.number(),
  /** Hidden reviewer threads kept warm (busy or idle). */
  warm: z.number(),
  /** Threads whose requests are running or waiting. */
  threads: z.number(),
});
export type PoolStatus = z.infer<typeof poolStatusSchema>;

const configStateSchema = z.object({
  config: configSchema,
  defaultPolicy: z.string(),
  keySet: z.boolean(),
  services: z.array(z.object({ id: z.string(), label: z.string(), defaultModel: z.string() })),
});
export type ConfigState = z.infer<typeof configStateSchema>;

const PROVIDERS_KEY = "providers";
const providerChoicesSchema = z.record(z.string(), z.object({ manual: z.boolean().optional(), auto: z.boolean().optional() }));

const providerRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  logoUrl: z.string().nullable(),
  hasAuto: z.boolean(),
  installed: z.boolean(),
  /** Reviewed in Ask and Accept edits. */
  manual: z.boolean(),
  /** Reviews what the provider's own Auto escalates. */
  auto: z.boolean(),
});
export type ProviderRow = z.infer<typeof providerRowSchema>;

const ruleCheckSchema = z.object({
  decision: z.enum(["allow", "deny", "guarded", "none"]),
  rule: z.string().nullable(),
});
export type RuleCheck = z.infer<typeof ruleCheckSchema>;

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
  providers_get: {
    input: z.null(),
    output: z.array(providerRowSchema),
  },
  provider_set: {
    input: z.object({ providerId: z.string().min(1), manual: z.boolean().optional(), auto: z.boolean().optional() }),
    output: z.array(providerRowSchema),
  },
  config_get: {
    input: z.null(),
    output: configStateSchema,
  },
  config_set: {
    input: configPatchSchema,
    output: configStateSchema,
  },
  key_set: {
    input: z.object({ key: z.string().max(4000).nullable() }),
    output: configStateSchema,
  },
  rule_check: {
    input: z.object({ command: z.string().min(1).max(2000) }),
    output: ruleCheckSchema,
  },
  pool_status: {
    input: z.null(),
    output: poolStatusSchema,
  },
  thread_history: {
    input: z.object({ threadId: z.string().min(1), limit: z.number().int().min(1).max(500).optional() }),
    output: historySchema,
  },
  rule_add: {
    input: z.object({ list: z.enum(["allowRules", "guardedRules", "denyRules"]), rule: z.string().min(1).max(500) }),
    output: z.object({ added: z.boolean(), rule: z.string() }),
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
  stage: "hard-deny" | "guarded" | "allow-rule" | "precedent" | "pre-screen" | "queue" | "reviewer";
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
  const CONFIG_CHANGED = "approval-reviewer:config";
  // The same file BB used for the old secret setting: <dataDir>/plugins/<id>/secrets/decisionApiKey, next to data.db.
  const keyFile = join(dirname(bb.storage.database().name), "secrets", "decisionApiKey");

  async function readConfig(): Promise<ReviewerConfig> {
    const parsed = configSchema.safeParse((await bb.storage.kv.get(CONFIG_KEY)) ?? {});
    return parsed.success ? parsed.data : configSchema.parse({});
  }

  function readKey(): string {
    try {
      return readFileSync(keyFile, "utf8").trim();
    } catch {
      return "";
    }
  }

  function writeKey(value: string | null) {
    if (value === null || value.trim() === "") {
      rmSync(keyFile, { force: true });
      return;
    }
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    writeFileSync(keyFile, value.trim(), { mode: 0o600 });
  }

  async function configState(): Promise<ConfigState> {
    return {
      config: await readConfig(),
      defaultPolicy: DEFAULT_REVIEW_POLICY,
      keySet: readKey() !== "",
      services: Object.entries(DECISION_PRESETS).map(([id, preset]) => ({ id, label: preset.label, defaultModel: preset.model })),
    };
  }

  async function updateConfig(patch: z.infer<typeof configPatchSchema>): Promise<ConfigState> {
    const current = await readConfig();
    const next = configSchema.parse({
      ...current,
      ...patch,
      preScreen: { ...current.preScreen, ...(patch.preScreen ?? {}) },
      concurrency: { ...current.concurrency, ...(patch.concurrency ?? {}) },
    });
    for (const key of ["allowRules", "guardedRules", "denyRules"] as const) {
      const { errors } = parseRules(next[key]);
      if (errors.length) throw new Error(`Not a rule: ${errors[0]}. Use command(…), tool(…), mcp(…) or file(…).`);
    }
    await bb.storage.kv.set(CONFIG_KEY, next);
    limits = next.concurrency;
    pump();
    void trimAll();
    bb.realtime.publish(CONFIG_CHANGED, null);
    return configState();
  }

  function checkRules(config: ReviewerConfig, line: string): RuleCheck {
    const request: RequestSummary = { kind: "command", headline: line, command: line, cwd: null, tool: null, paths: [], network: false, details: [] };
    const hard = matchingRule(request, parseRules(config.denyRules).rules);
    if (hard) return { decision: "deny", rule: hard.source };
    const guardedRule = matchingRule(request, parseRules(config.guardedRules).rules);
    if (guardedRule) return { decision: "guarded", rule: guardedRule.source };
    const result = applyRules(request, parseRules(config.allowRules).rules, []);
    if (result?.decision === "allow") return { decision: "allow", rule: result.rule.source };
    if (result?.decision === "deny") return { decision: "deny", rule: result.rule.source };
    return { decision: "none", rule: null };
  }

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
  let providerCache: { at: number; providers: ProviderSummary[] } | null = null;

  interface ProviderSummary {
    id: string;
    name: string;
    logoUrl: string | null;
    hasAuto: boolean;
  }

  async function listProviders(): Promise<ProviderSummary[]> {
    if (providerCache && Date.now() - providerCache.at < 60_000) return providerCache.providers;
    const providers = (await bb.sdk.providers.list()).map((provider) => ({
      id: provider.id,
      name: provider.displayName || provider.id,
      logoUrl: provider.logoUrl ?? null,
      hasAuto: (provider.capabilities?.permissionModes as readonly string[] | undefined)?.includes("auto") ?? false,
    }));
    providerCache = { at: Date.now(), providers };
    return providers;
  }

  async function providersWithAuto(): Promise<Set<string>> {
    return new Set((await listProviders()).filter((provider) => provider.hasAuto).map((provider) => provider.id));
  }

  async function readProviderChoices(): Promise<z.infer<typeof providerChoicesSchema>> {
    const parsed = providerChoicesSchema.safeParse(await bb.storage.kv.get(PROVIDERS_KEY));
    return parsed.success ? parsed.data : {};
  }

  function scopeOf(choices: z.infer<typeof providerChoicesSchema>, providerId: string, hasAuto: boolean): ProviderScope {
    const fallback = defaultProviderScope(hasAuto);
    const choice = choices[providerId] ?? {};
    return { manual: choice.manual ?? fallback.manual, auto: hasAuto ? (choice.auto ?? fallback.auto) : false };
  }

  async function providerRows(): Promise<ProviderRow[]> {
    const [choices, installed] = await Promise.all([readProviderChoices(), listProviders()]);
    const rows: ProviderRow[] = installed.map((provider) => ({ ...provider, installed: true, ...scopeOf(choices, provider.id, provider.hasAuto) }));
    // Choices for providers that are not installed now stay visible, so they can be cleared.
    for (const [id, choice] of Object.entries(choices)) {
      if (rows.some((row) => row.id === id)) continue;
      const hasAuto = choice.auto !== undefined;
      rows.push({ id, name: id, logoUrl: null, hasAuto, installed: false, ...scopeOf(choices, id, hasAuto) });
    }
    return rows;
  }

  async function setProviderScope(providerId: string, change: { manual?: boolean; auto?: boolean }): Promise<ProviderRow[]> {
    const choices = { ...(await readProviderChoices()) };
    choices[providerId] = { ...choices[providerId], ...change };
    await bb.storage.kv.set(PROVIDERS_KEY, choices);
    bb.realtime.publish(PROVIDERS_CHANGED, null);
    return providerRows();
  }

  async function forgetProvider(providerId: string): Promise<ProviderRow[]> {
    const choices = { ...(await readProviderChoices()) };
    delete choices[providerId];
    await bb.storage.kv.set(PROVIDERS_KEY, choices);
    bb.realtime.publish(PROVIDERS_CHANGED, null);
    return providerRows();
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
    if ("reviewing" in set) await trackReviewing(threadId, set.reviewing != null);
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
    const stored = await readStored(threadId);
    const hasAuto = (await providersWithAuto()).has(providerId);
    const verdict = reviewerActive({
      permissionMode,
      providerId,
      threadOverride: stored.override ?? null,
      provider: scopeOf(await readProviderChoices(), providerId, hasAuto),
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

  // -------------------------------------------------------------------------
  // Reviewer pool. Model reviews run in hidden threads BB owns, on the
  // reviewed thread's machine and checkout. Each reviewed thread keeps up to
  // `perThread` warm reviewer threads (so its requests run in parallel and
  // later ones skip the session start); at most `total` reviews run at once
  // across all threads, the rest wait in order. Time waiting counts toward the
  // timeout, after which the request is left to the user. A reviewer thread
  // is replaced after WARM_TURNS questions or a model change, closed after
  // `idleMinutes` without use, and goes away with the reviewed thread.

  interface PooledReviewer {
    threadId: string;
    ownerId: string;
    target: string;
    turns: number;
    lastUsedAt: number;
    busy: boolean;
  }
  const REVIEWERS_KEY = "reviewers";
  const REVIEWING_KEY = "reviewingThreads";
  const POOL_CHANGED = "approval-reviewer:pool";
  const pooledSchema = z.array(z.object({ threadId: z.string(), ownerId: z.string(), target: z.string(), turns: z.number(), lastUsedAt: z.number() }));
  const pool: PooledReviewer[] = [];
  let limits: ReviewerConfig["concurrency"] = configSchema.parse({}).concurrency;
  let running = 0;
  const runningByOwner = new Map<string, number>();
  interface Waiter {
    ownerId: string;
    grant: () => void;
  }
  const waiters: Waiter[] = [];
  const reviewingThreads = new Set<string>();

  function publishPool() {
    bb.realtime.publish(POOL_CHANGED, null);
  }

  function poolStatus(): PoolStatus {
    const owners = new Set([...runningByOwner.keys(), ...waiters.map((waiter) => waiter.ownerId)]);
    return { running, waiting: waiters.length, warm: pool.length, threads: owners.size };
  }

  async function savePool() {
    await bb.storage.kv.set(
      REVIEWERS_KEY,
      pool.map(({ busy: _busy, ...rest }) => rest),
    );
    publishPool();
  }

  async function trackReviewing(threadId: string, on: boolean) {
    const had = reviewingThreads.has(threadId);
    if (on === had) return;
    if (on) reviewingThreads.add(threadId);
    else reviewingThreads.delete(threadId);
    await bb.storage.kv.set(REVIEWING_KEY, [...reviewingThreads]).catch(() => {});
  }

  function canStart(ownerId: string): boolean {
    return running < limits.total && (runningByOwner.get(ownerId) ?? 0) < limits.perThread;
  }

  function take(ownerId: string) {
    running += 1;
    runningByOwner.set(ownerId, (runningByOwner.get(ownerId) ?? 0) + 1);
  }

  /** Starts every waiting request that fits now, oldest first; a thread at its own limit does not hold up others. */
  function pump() {
    for (let index = 0; index < waiters.length; ) {
      const waiter = waiters[index]!;
      if (canStart(waiter.ownerId)) {
        waiters.splice(index, 1);
        waiter.grant();
      } else {
        index += 1;
      }
    }
    publishPool();
  }

  class QueueTimeout extends Error {}

  /** Waits for a slot until `deadline`; returns its release. */
  function acquireSlot(ownerId: string, deadline: number): Promise<() => void> {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      running -= 1;
      const left = (runningByOwner.get(ownerId) ?? 1) - 1;
      if (left <= 0) runningByOwner.delete(ownerId);
      else runningByOwner.set(ownerId, left);
      pump();
    };
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        ownerId,
        grant: () => {
          clearTimeout(timer);
          take(ownerId);
          resolve(release);
        },
      };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index < 0) return;
        waiters.splice(index, 1);
        publishPool();
        reject(new QueueTimeout("no free reviewer in time"));
      }, Math.max(0, deadline - Date.now()));
      waiters.push(waiter);
      pump();
    });
  }

  async function dropReviewer(entry: PooledReviewer) {
    const index = pool.indexOf(entry);
    if (index >= 0) pool.splice(index, 1);
    await savePool();
    await disposeReviewer(entry.threadId);
  }

  /** Closes idle reviewers that are spent, on an old model, over the per-thread limit, or idle too long. */
  async function trim(ownerId: string | null, currentTarget: string | null = null) {
    const now = Date.now();
    const idleMs = limits.idleMinutes * 60_000;
    const owners = ownerId ? [ownerId] : [...new Set(pool.map((entry) => entry.ownerId))];
    for (const owner of owners) {
      const idle = pool
        .filter((entry) => entry.ownerId === owner && !entry.busy)
        .sort((left, right) => right.lastUsedAt - left.lastUsedAt);
      let kept = pool.filter((entry) => entry.ownerId === owner && entry.busy).length;
      for (const entry of idle) {
        const stale =
          entry.turns >= WARM_TURNS ||
          (currentTarget !== null && entry.target !== currentTarget) ||
          now - entry.lastUsedAt >= idleMs ||
          kept >= limits.perThread;
        if (stale) await dropReviewer(entry);
        else kept += 1;
      }
    }
  }

  async function trimAll() {
    await trim(null).catch((error: unknown) => bb.log.warn(`could not close idle reviewers: ${errorText(error)}`));
  }

  /** Threads reviewed by 0.1.4 and earlier keep one warm reviewer in their metadata; move it into the pool. */
  async function adoptLegacyReviewer(ownerId: string) {
    const legacy = (await readStored(ownerId)).warmReviewer;
    if (!legacy) return;
    await writeStored(ownerId, {}, ["warmReviewer"]);
    if (pool.some((entry) => entry.threadId === legacy.threadId)) return;
    pool.push({ threadId: legacy.threadId, ownerId, target: legacy.target, turns: legacy.turns, lastUsedAt: Date.now(), busy: false });
    await savePool();
  }

  async function askReviewer(entry: PooledReviewer, prompt: string, deadline: number, providerId: string, model: string | null, startedAt: number, trace: Trace) {
    const afterSeq = await lastSeq(entry.threadId);
    await bb.sdk.threads.send({
      threadId: entry.threadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: `${FOLLOW_UP_PREFIX}${prompt}${NO_TOOLS}`, mentions: [] }],
    });
    const answer = await waitForAnswer(entry.threadId, afterSeq, deadline, providerId);
    await logTimings(entry.threadId, providerId, model, "warm", startedAt, answer.turnStartedAt, Date.now(), afterSeq, trace);
    return answer.text;
  }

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
    const requestedAt = Date.now();
    const deadline = requestedAt + timeoutSeconds * 1000;
    await adoptLegacyReviewer(reviewed.id).catch(() => {});
    let release: () => void;
    try {
      release = await acquireSlot(reviewed.id, deadline);
    } catch (error) {
      if (!(error instanceof QueueTimeout)) throw error;
      trace.steps.push({ stage: "queue", result: "timeout", ms: Date.now() - requestedAt });
      throw new Error(`Every reviewer was busy for ${timeoutSeconds} s (too many reviews at once), so it is left to you.`);
    }
    const queuedMs = Date.now() - requestedAt;
    if (queuedMs >= 100) trace.steps.push({ stage: "queue", result: "waited", ms: queuedMs, detail: { running, waiting: waiters.length } });
    const target = `${providerId}|${model ?? ""}|${reasoningLevel ?? ""}`;
    try {
      const startedAt = Date.now();
      const warm = pool.find((entry) => entry.ownerId === reviewed.id && !entry.busy && entry.target === target && entry.turns < WARM_TURNS);
      if (warm) {
        warm.busy = true;
        try {
          const text = await askReviewer(warm, prompt, deadline, providerId, model, startedAt, trace);
          warm.turns += 1;
          warm.lastUsedAt = Date.now();
          await savePool();
          return text;
        } catch (error) {
          bb.log.warn(`warm reviewer failed, starting a new one: ${errorText(error)}`);
          await dropReviewer(warm);
          if (Date.now() >= deadline) throw error;
        } finally {
          warm.busy = false;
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
      const entry: PooledReviewer = { threadId: reviewer.id, ownerId: reviewed.id, target, turns: 0, lastUsedAt: Date.now(), busy: true };
      pool.push(entry);
      await savePool();
      try {
        const answer = await waitForAnswer(reviewer.id, 0, Date.now() + Math.max(1000, deadline - Date.now()), providerId);
        entry.turns = 1;
        entry.lastUsedAt = Date.now();
        await savePool();
        await logTimings(reviewer.id, providerId, model, "cold", startedAt, answer.turnStartedAt, Date.now(), 0, trace);
        return answer.text;
      } catch (error) {
        await dropReviewer(entry);
        throw error;
      } finally {
        entry.busy = false;
      }
    } finally {
      release();
      await trim(reviewed.id, target).catch(() => {});
    }
  }

  // On load: earlier reviewer threads are idle now; a "Reviewing…" left by a
  // review the reload cut short is cleared (its approval card stays with you).
  void (async () => {
    limits = (await readConfig()).concurrency;
    const stored = pooledSchema.safeParse(await bb.storage.kv.get(REVIEWERS_KEY));
    if (stored.success) pool.push(...stored.data.map((entry) => ({ ...entry, busy: false })));
    const stale = z.array(z.string()).safeParse(await bb.storage.kv.get(REVIEWING_KEY));
    await bb.storage.kv.set(REVIEWING_KEY, []).catch(() => {});
    for (const threadId of stale.success ? stale.data : []) {
      await bb.sdk.threads
        .updatePluginMetadata({ threadId, pluginId: PLUGIN_ID, set: { reviewing: null } })
        .then(() => bb.realtime.publish(CHANGED, { threadId }))
        .catch(() => {});
    }
    await trimAll();
  })().catch((error: unknown) => bb.log.warn(`reviewer pool start-up failed: ${errorText(error)}`));

  const sweep = setInterval(() => void trimAll(), 60_000);
  bb.onDispose(() => clearInterval(sweep));

  /**
   * Asks the configured decision model whether the request needs a person.
   * Returns an allow when it is confidently safe, otherwise null (the
   * reviewer model decides). Any failure also returns null.
   */
  async function preScreen(
    request: RequestSummary,
    user: ReturnType<typeof selectUserContext>,
    config: ReviewerConfig,
    trace: Trace,
  ): Promise<{ decision: Decision; by: ReviewRecord["by"]; reason: string } | null> {
    const preset = config.preScreen.service as DecisionPreset | "off";
    const apiKey = readKey();
    if (preset === "off" || !apiKey) return null;
    const defaults = preset === "custom" ? null : DECISION_PRESETS[preset];
    const url = preset === "custom" ? config.preScreen.url.trim() : defaults!.url;
    const model = config.preScreen.model.trim() || defaults?.model || "";
    if (!url || !model) return null;
    const startedAt = Date.now();
    const requestBody = buildDecisionRequest(model, request, user);
    trace.preScreenState = requestBody.state;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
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
        result: needsHuman === null ? "no-answer" : needsHuman < config.preScreen.allowBelow ? "allow" : "pass",
        ms,
        detail: { preset, model, status: response.status, needsHuman, threshold: config.preScreen.allowBelow, cost: cost?.cost ?? null, inputTokens: cost?.input_tokens ?? null },
      });
      if (needsHuman !== null && needsHuman < config.preScreen.allowBelow) {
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
    const config = await readConfig();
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
    }, config.reviewerPolicy.trim() || DEFAULT_REVIEW_POLICY);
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
    // Another request of this thread may still be under review; keep its "Reviewing…" then.
    const othersRunning = [...inFlight].filter((key) => key.startsWith(`${threadId}:`) && key !== `${threadId}:${entry.interactionId}`).length > 0;
    await writeStored(threadId, {
      counts,
      recent: [entry, ...(stored.recent ?? [])].slice(0, RECENT_LIMIT),
      reviewedIds: entry.decision === "ask" ? reviewedIds : [entry.interactionId, ...reviewedIds].slice(0, REVIEWED_IDS_LIMIT),
      ...(othersRunning ? {} : { reviewing: null }),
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

  function stepNote(step: TraceStep): string | null {
    const detail = (step.detail ?? {}) as Record<string, unknown>;
    if (step.stage === "pre-screen" && typeof detail.needsHuman === "number") return `p=${detail.needsHuman.toFixed(2)} vs ${detail.threshold}`;
    if (step.stage === "pre-screen" && typeof detail.error === "string") return detail.error;
    if (step.stage === "reviewer" && typeof detail.kind === "string") return `${detail.kind}${typeof detail.model === "string" ? ` · ${detail.model}` : ""}`;
    if (step.stage === "reviewer" && typeof detail.error === "string") return detail.error;
    if (step.stage === "queue" && typeof detail.waiting === "number") return `${detail.running} running, ${detail.waiting} waiting`;
    if (typeof detail.rule === "string") return detail.rule;
    return null;
  }

  /**
   * Every approval request of a thread, newest first: what the agent asked,
   * who settled it and why, with the reviewer's stages. Built from the
   * thread's interaction events (so requests you settled yourself are there
   * too) joined with this plugin's traces.
   */
  async function threadHistory(threadId: string, limit: number): Promise<ThreadHistory> {
    interface Seen {
      at: number;
      settledAt: number | null;
      status: string;
      resolution: unknown;
      payload: unknown;
    }
    const seen = new Map<string, Seen>();
    let beforeSeq: number | null = null;
    let pages = 0;
    let truncated = false;
    for (;;) {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["system/interaction/lifecycle"],
        order: "desc",
        limit: String(EVENT_PAGE),
        ...(beforeSeq !== null ? { beforeSeq: String(beforeSeq) } : {}),
      });
      for (const row of rows) {
        const interaction = (row.data as { interaction?: { id?: string; status?: string; resolution?: unknown; payload?: { kind?: string } } }).interaction;
        if (!interaction?.id || interaction.payload?.kind !== "approval") continue;
        const entry = seen.get(interaction.id);
        if (!entry) {
          seen.set(interaction.id, {
            at: row.createdAt,
            settledAt: interaction.status === "resolved" || interaction.status === "cancelled" || interaction.status === "expired" ? row.createdAt : null,
            status: interaction.status ?? "pending",
            resolution: interaction.resolution ?? null,
            payload: interaction.payload,
          });
        } else {
          entry.at = Math.min(entry.at, row.createdAt);
        }
      }
      pages += 1;
      if (rows.length < EVENT_PAGE) break;
      if (pages >= 40 || seen.size >= limit) {
        truncated = true;
        break;
      }
      beforeSeq = rows[rows.length - 1]!.seq;
    }
    const traces = new Map(selectTraces({ threadId, limit: 2000 }).map((row) => [row.interaction_id, row]));
    const stored = await readStored(threadId);
    const items: HistoryItem[] = [];
    for (const [interactionId, entry] of seen) {
      const request = summarizeApproval(entry.payload);
      const trace = traces.get(interactionId);
      const steps = trace ? (JSON.parse(trace.steps_json) as TraceStep[]) : [];
      const preScreen = steps.find((step) => step.stage === "pre-screen");
      const p = (preScreen?.detail as { needsHuman?: unknown } | undefined)?.needsHuman;
      const decision = (entry.resolution as { decision?: unknown } | null)?.decision;
      const resolved = entry.status === "resolved";
      const allowed = resolved && (decision === "allow_once" || decision === "allow_for_session" || decision === "accept");
      const pluginSettled = trace !== undefined && trace.decision !== "ask";
      const reviewingNow = stored.reviewing != null && !resolved && entry.status !== "cancelled" && entry.status !== "expired" && inFlight.has(`${threadId}:${interactionId}`);
      items.push({
        interactionId,
        at: entry.at,
        settledAt: entry.settledAt,
        kind: request?.kind ?? "other",
        headline: request?.headline ?? "Approval request",
        cwd: request?.cwd ?? null,
        agentReason: (entry.payload as { reason?: unknown } | null)?.reason && typeof (entry.payload as { reason?: unknown }).reason === "string" ? ((entry.payload as { reason: string }).reason) : null,
        status: resolved ? (allowed ? "allowed" : "denied") : entry.status === "cancelled" || entry.status === "expired" ? "cancelled" : reviewingNow ? "reviewing" : "waiting",
        decidedBy: !resolved ? "none" : pluginSettled ? (trace!.decided_by as HistoryItem["decidedBy"]) : "you",
        reason: trace?.reason ?? null,
        leftToYou: trace?.decision === "ask",
        permissionMode: trace?.permission_mode ?? null,
        totalMs: trace?.total_ms ?? null,
        preScreenP: typeof p === "number" ? p : null,
        steps: steps.map((step) => ({ stage: step.stage, result: step.result, ms: step.ms ?? null, note: stepNote(step) })),
      });
    }
    items.sort((left, right) => right.at - left.at);
    return { items: items.slice(0, limit), truncated: truncated || items.length > limit };
  }

  bb.rpc.register(rpcContract, {
    thread_state: ({ threadId }) => threadState(threadId),
    set_override: ({ threadId, mode }) => setOverride(threadId, mode),
    reviewer_get: () => readReviewerChoice(),
    reviewer_set: async (choice) => {
      await bb.storage.kv.set(REVIEWER_KEY, choice);
      bb.realtime.publish(REVIEWER_CHANGED, choice);
      return choice;
    },
    providers_get: () => providerRows(),
    provider_set: ({ providerId, manual, auto }) =>
      manual === undefined && auto === undefined ? forgetProvider(providerId) : setProviderScope(providerId, { manual, auto }),
    config_get: () => configState(),
    config_set: (patch) => updateConfig(patch),
    key_set: async ({ key }) => {
      writeKey(key);
      bb.realtime.publish(CONFIG_CHANGED, null);
      return configState();
    },
    rule_check: async ({ command }) => checkRules(await readConfig(), command.trim()),
    pool_status: () => poolStatus(),
    thread_history: ({ threadId, limit }) => threadHistory(threadId, limit ?? 200),
    rule_add: async ({ list, rule }) => {
      const line = normalizeRule(rule);
      const config = await readConfig();
      const lines = config[list].split(/\r?\n/).map((entry) => entry.trim());
      if (lines.includes(line)) return { added: false, rule: line };
      await updateConfig({ [list]: [config[list].replace(/\s+$/, ""), line].filter(Boolean).join("\n") });
      return { added: true, rule: line };
    },
  });

  const usage = [
    "Usage:",
    "  bb approval-reviewer status [--thread <id>] [--json]   Whether the reviewer is active here, why, and its recent decisions",
    "  bb approval-reviewer on|off|default [--thread <id>]    Turn it on or off for one thread, or follow the defaults",
    '  bb approval-reviewer check "<command>"                 Which rule, if any, decides a command',
    "  bb approval-reviewer reviewer [<provider>/<model> [<reasoning>] | same-as-thread | rules-only]",
    "                                                         Show or set who reviews, e.g. claude-code/claude-haiku-5-5 low",
    "  bb approval-reviewer providers [<provider> manual|auto on|off | <provider> default]",
    "                                                         Where each provider is reviewed: in Ask and Accept edits (manual), and over its own Auto",
    "  bb approval-reviewer history [--thread <id>] [--limit 30] [--json]   Every approval request of a thread: who settled it, why, how long",
    "  bb approval-reviewer parallel [--total 4] [--per-thread 2] [--idle 15]",
    "                                                         Show or set how many model reviews run at once, and when idle reviewer threads close (minutes; 0 = right away)",
    "  bb approval-reviewer pre-screen [off|<service> [<model>|default]] [--below 0.05]",
    "                                                         Show or set the decision-model pre-screen (openrouter, typesafe-jev, perplexity-decider, subq-snap, custom)",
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
      { name: "providers", summary: "Where each provider is reviewed: Ask and Accept edits, and over its own Auto", usage: "bb approval-reviewer providers [<provider> manual|auto on|off | <provider> default]" },
      { name: "history", summary: "Every approval request of a thread and who settled it", usage: "bb approval-reviewer history [--thread <id>] [--limit 30] [--json]" },
      { name: "parallel", summary: "Show or set parallel reviews and idle reviewer cleanup", usage: "bb approval-reviewer parallel [--total 4] [--per-thread 2] [--idle 15]" },
      { name: "pre-screen", summary: "Show or set the decision-model pre-screen", usage: "bb approval-reviewer pre-screen [off|<service> [<model>|default]] [--below 0.05]" },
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
          const result = checkRules(await readConfig(), line);
          const text = {
            allow: `allow by ${result.rule}`,
            deny: `deny by ${result.rule} (always)`,
            guarded: `deny by ${result.rule} unless the user asks for it in the thread; then the model decides`,
            none: "No rule matches; the model reviewer decides.",
          }[result.decision];
          return out(result, text);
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
          writeKey(value);
          bb.realtime.publish(CONFIG_CHANGED, null);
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
        case "providers": {
          const [providerId, where, value] = operands;
          let rows: ProviderRow[];
          if (providerId === undefined) rows = await providerRows();
          else if (where === "default" && value === undefined) rows = await forgetProvider(providerId);
          else if ((where === "manual" || where === "auto") && (value === "on" || value === "off")) {
            rows = await setProviderScope(providerId, { [where]: value === "on" });
          } else break;
          const lines = rows.map(
            (row) =>
              `  ${row.id.padEnd(20)} Ask/Accept edits: ${row.manual ? "on " : "off"}  Auto: ${row.hasAuto ? (row.auto ? "on" : "off") : "—"}${row.installed ? "" : "  (not installed)"}`,
          );
          return out(rows, lines.join("\n"));
        }
        case "history": {
          if (!threadId) return { exitCode: 1, stderr: "No thread: pass --thread <id> or run inside a bb thread." };
          const limitFlag = operands.indexOf("--limit");
          const limit = Math.min(500, Math.max(1, Number(limitFlag >= 0 ? operands[limitFlag + 1] : 30) || 30));
          const history = await threadHistory(threadId, limit);
          const lines = history.items.map((item) => {
            const who = item.decidedBy === "none" ? "" : ` by ${item.decidedBy}`;
            const ms = item.totalMs !== null && item.decidedBy !== "you" ? ` ${item.totalMs}ms` : "";
            const p = item.preScreenP !== null ? ` p=${item.preScreenP.toFixed(2)}` : "";
            return `${new Date(item.at).toISOString()}  ${item.status.padEnd(9)}${who}${ms}${p}${item.leftToYou ? " (passed to you)" : ""}  ${item.headline.slice(0, 120)}`;
          });
          return out(history, lines.length ? lines.join("\n") : "No approval requests in this thread.");
        }
        case "parallel": {
          const flag = (name: string) => {
            const index = operands.indexOf(name);
            return index >= 0 ? Number(operands[index + 1]) : undefined;
          };
          const patch = { total: flag("--total"), perThread: flag("--per-thread"), idleMinutes: flag("--idle") };
          const given = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
          if (Object.values(given).some((value) => !Number.isFinite(value))) break;
          const state = Object.keys(given).length ? await updateConfig({ concurrency: given }) : await configState();
          const limits = state.config.concurrency;
          const now = poolStatus();
          return out(
            { ...limits, ...now },
            [
              `At once: ${limits.total} in all, ${limits.perThread} per thread; idle reviewers close ${limits.idleMinutes === 0 ? "right after answering" : `after ${limits.idleMinutes} min`}`,
              `Now: ${now.running} reviewing, ${now.waiting} waiting, ${now.warm} reviewer threads warm`,
            ].join("\n"),
          );
        }
        case "pre-screen": {
          const [service, model] = operands.filter((operand, index) => !operand.startsWith("--") && operands[index - 1] !== "--below");
          const belowFlag = operands.indexOf("--below");
          const patch: z.infer<typeof configPatchSchema>["preScreen"] = {};
          if (service !== undefined) {
            if (!(preScreenServices as readonly string[]).includes(service)) break;
            patch.service = service as (typeof preScreenServices)[number];
            if (model !== undefined) patch.model = model === "default" ? "" : model;
          }
          if (belowFlag >= 0) patch.allowBelow = Number(operands[belowFlag + 1]);
          const state = Object.keys(patch).length ? await updateConfig({ preScreen: patch }) : await configState();
          const pre = state.config.preScreen;
          const label = pre.service === "off" ? "off" : `${pre.service} · ${pre.model || "default model"} · allow below ${pre.allowBelow}`;
          return out({ ...pre, keySet: state.keySet }, `Pre-screen: ${label}; key ${state.keySet ? "set" : "not set"}`);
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
