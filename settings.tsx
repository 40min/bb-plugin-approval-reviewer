// Approval Reviewer settings screen. BB renders a plugin's declared settings as
// plain fields above its sections, so the plugin declares none and edits its
// config here, in four sections: where it reviews, who reviews, rules, advanced.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import type { ConfigState, CooldownInfo, FallbackReviewer, PoolStatus, ProviderRow, ReviewerChoice, ReviewerConfig, RuleCheck, rpcContract } from "./server";
import { normalizeRule, poolModelFamily } from "./core";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const REVIEWER_CHANGED = "approval-reviewer:reviewer";
const PROVIDERS_CHANGED = "approval-reviewer:providers";
const CONFIG_CHANGED = "approval-reviewer:config";
const POOL_CHANGED = "approval-reviewer:pool";
const COOLDOWNS_CHANGED = "approval-reviewer:cooldowns";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// ---------------------------------------------------------------------------
// Small controls

function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-40",
        checked ? "border-foreground/60 bg-foreground" : "border-border bg-foreground/10",
      )}
    >
      <span
        className={cn(
          "inline-block size-3.5 rounded-full shadow transition-transform",
          checked ? "translate-x-[18px] bg-background" : "translate-x-[2px] bg-muted-foreground",
        )}
      />
    </button>
  );
}

function Select<T extends string>({ value, options, onChange, label, className }: { value: T; options: { value: T; label: string }[]; onChange: (value: T) => void; label: string; className?: string }) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as T)}
      className={cn("h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", className)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
      {hint ? <span className="text-xs text-muted-foreground/80">{hint}</span> : null}
    </label>
  );
}

function ErrorLine({ error }: { error: string | null }) {
  return error ? (
    <div className="text-xs text-destructive" role="alert">
      {error}
    </div>
  ) : null;
}

// ---------------------------------------------------------------------------
// Shared config state

function useConfig() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<ConfigState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    rpc.call("config_get", null).then(setState, (cause: unknown) => setError(errorText(cause)));
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(CONFIG_CHANGED, load);

  const save = useCallback(
    (
      patch: Partial<Omit<ReviewerConfig, "preScreen" | "concurrency" | "scriptInspect">> & {
        preScreen?: Partial<ReviewerConfig["preScreen"]>;
        concurrency?: Partial<ReviewerConfig["concurrency"]>;
        scriptInspect?: Partial<ReviewerConfig["scriptInspect"]>;
      },
    ) => {
      setState((current) =>
        current && {
          ...current,
          config: {
            ...current.config,
            ...patch,
            scriptInspect: { ...current.config.scriptInspect, ...(patch.scriptInspect ?? {}) },
            preScreen: { ...current.config.preScreen, ...(patch.preScreen ?? {}) },
            concurrency: { ...current.config.concurrency, ...(patch.concurrency ?? {}) },
          },
        },
      );
      return rpc.call("config_set", patch).then(
        (next) => {
          setState(next);
          setError(null);
        },
        (cause: unknown) => {
          setError(errorText(cause));
          load();
        },
      );
    },
    [rpc, load],
  );

  const setKey = useCallback(
    (key: string | null) =>
      rpc.call("key_set", { key }).then(
        (next) => {
          setState(next);
          setError(null);
        },
        (cause: unknown) => setError(errorText(cause)),
      ),
    [rpc],
  );

  return { state, error, save, setKey };
}

// ---------------------------------------------------------------------------
// Where it reviews

export function ProvidersSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, setRows] = useState<ProviderRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    rpc.call("providers_get", null).then(setRows, (cause: unknown) => setError(errorText(cause)));
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(PROVIDERS_CHANGED, load);

  const set = (providerId: string, change: { manual?: boolean; auto?: boolean }) => {
    setRows((current) => current && current.map((row) => (row.id === providerId ? { ...row, ...change } : row)));
    rpc.call("provider_set", { providerId, ...change }).then(setRows, (cause: unknown) => {
      setError(errorText(cause));
      load();
    });
  };
  const forget = (providerId: string) => {
    rpc.call("provider_set", { providerId }).then(setRows, (cause: unknown) => setError(errorText(cause)));
  };

  if (rows === null) return <div className="text-sm text-muted-foreground">{error ?? "Loading…"}</div>;

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-lg border border-border">
        <div className="grid grid-cols-[1fr_7rem_5rem] items-center gap-2 border-b border-border bg-foreground/[0.03] px-3 py-1.5 text-xs text-muted-foreground">
          <span>Provider</span>
          <span className="text-center" title="Permission modes where the agent asks you before acting">
            Ask · Accept edits
          </span>
          <span className="text-center" title="The provider's own Auto decides first; the reviewer settles what it would ask you about">
            Over its Auto
          </span>
        </div>
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <li key={row.id} className="grid grid-cols-[1fr_7rem_5rem] items-center gap-2 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2.5">
                {row.logoUrl ? (
                  <img src={row.logoUrl} alt="" className="size-5 shrink-0 rounded" />
                ) : (
                  <span className="flex size-5 shrink-0 items-center justify-center rounded bg-foreground/10 text-[10px] uppercase text-muted-foreground">
                    {row.name.slice(0, 1)}
                  </span>
                )}
                <div className="flex min-w-0 flex-col">
                  <span className={cn("truncate text-sm", row.installed ? "text-foreground" : "text-muted-foreground")}>{row.name}</span>
                  {row.installed ? null : (
                    <span className="text-xs text-muted-foreground">
                      Not installed ·{" "}
                      <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => forget(row.id)}>
                        forget
                      </button>
                    </span>
                  )}
                </div>
              </div>
              <div className="flex justify-center">
                <Switch label={`Review ${row.name} in Ask and Accept edits`} checked={row.manual} onChange={(manual) => set(row.id, { manual })} />
              </div>
              <div className="flex justify-center">
                {row.hasAuto ? (
                  <Switch label={`Review what ${row.name}'s Auto escalates`} checked={row.auto} onChange={(auto) => set(row.id, { auto })} />
                ) : (
                  <span className="text-xs text-muted-foreground/60" title="This provider has no Auto of its own">
                    —
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
      <p className="text-xs text-muted-foreground">
        <span className="text-foreground">Over its Auto</span>: the provider's own Auto still decides first; the reviewer settles what it would
        otherwise ask you about. Any thread can be switched on or off from the reviewer chip above its composer.
      </p>
      <ErrorLine error={error} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Who reviews

type ChoiceKind = ReviewerChoice["kind"];

const CHOICES: { kind: ChoiceKind; title: string; detail: string }[] = [
  { kind: "model", title: "A separate model", detail: "Best: a model from another provider, so the agent's model does not judge itself." },
  { kind: "same-as-thread", title: "The thread's own model", detail: "One less provider to sign in to, but the model judges its own agent." },
  { kind: "rules-only", title: "Rules only", detail: "No model. What your rules do not decide stays with you." },
];

const FALLBACK_MODEL: ExperimentalProviderModelPickerValue = { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" };
const SECONDARY_FALLBACK_MODEL: FallbackReviewer = { providerId: "codex", model: "gpt-5.4-mini", reasoningLevel: "low" };
const MAX_FALLBACKS = 5;

function formatRemaining(until: number, now: number): string {
  const sec = Math.max(1, Math.ceil((until - now) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const rem = min % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

function matchingCooldown(cooldowns: readonly CooldownInfo[], providerId: string, model: string): CooldownInfo | null {
  return (
    cooldowns.find(
      (entry) =>
        entry.providerId === providerId &&
        (entry.model === null ||
          entry.model === model ||
          (entry.routedByPool && poolModelFamily(entry.model) === poolModelFamily(model))),
    ) ?? null
  );
}

function useCooldowns() {
  const rpc = useRpc<typeof rpcContract>();
  const [cooldowns, setCooldowns] = useState<CooldownInfo[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const load = useCallback(() => {
    rpc.call("cooldowns_get", null).then(
      (next) => {
        setCooldowns(next);
        setNow(Date.now());
      },
      () => {},
    );
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(COOLDOWNS_CHANGED, load);
  useEffect(() => {
    if (cooldowns.length === 0) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (cooldowns.some((entry) => entry.until <= current)) load();
    }, 15_000);
    return () => clearInterval(timer);
  }, [cooldowns, load]);
  const reset = useCallback(
    (key?: string) => {
      rpc.call("cooldowns_reset", key ? { key } : null).then(
        (next) => {
          setCooldowns(next);
          setNow(Date.now());
        },
        () => {},
      );
    },
    [rpc],
  );
  return { cooldowns, now, reset };
}

function CooldownBadge({ entry, now, onReset }: { entry: CooldownInfo; now: number; onReset: (key: string) => void }) {
  return (
    <span
      title={`${entry.reason}${entry.routedByPool ? " (Account Pooler)" : ""}`}
      className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-600 dark:text-amber-400"
    >
      <span>
        paused · {entry.kind} · {formatRemaining(entry.until, now)}
      </span>
      <button
        type="button"
        onClick={() => onReset(entry.key)}
        className="underline underline-offset-2 hover:text-foreground"
        title="Clear pause and try this model again on the next review"
      >
        retry
      </button>
    </span>
  );
}

/** Known decision models per service, offered as suggestions; any id can be typed. */
const MODEL_SUGGESTIONS: Record<string, string[]> = {
  openrouter: ["typesafe/jev-1.14", "perplexity/pplx-decider-v1.3:free", "perplexity/pplx-decider-v1.2"],
  "typesafe-jev": ["jev-1.14.0"],
  "perplexity-decider": ["pplx-decider-latest"],
  "subq-snap": ["subq-snap"],
};

export function ReviewerSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [choice, setChoice] = useState<ReviewerChoice | null>(null);
  const [lastModel, setLastModel] = useState<ExperimentalProviderModelPickerValue>(FALLBACK_MODEL);
  const [error, setError] = useState<string | null>(null);
  const { cooldowns, now, reset } = useCooldowns();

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
      (cause: unknown) => setError(errorText(cause)),
    );
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(REVIEWER_CHANGED, load);

  const save = (next: ReviewerChoice) => {
    setChoice(next);
    rpc.call("reviewer_set", next).then(
      () => setError(null),
      (cause: unknown) => setError(errorText(cause)),
    );
  };

  if (choice === null) return <div className="text-sm text-muted-foreground">{error ?? "Loading…"}</div>;

  const primaryCooldown = choice.kind === "model" ? matchingCooldown(cooldowns, choice.providerId, choice.model) : null;

  return (
    <div className="flex flex-col gap-4">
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
                onClick={() =>
                  save(
                    option.kind === "model"
                      ? { kind: "model", providerId: lastModel.providerId, model: lastModel.model, reasoningLevel: lastModel.reasoningLevel }
                      : { kind: option.kind },
                  )
                }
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
            <span className="text-sm text-muted-foreground">Model</span>
            <ProviderModelPicker
              value={lastModel}
              onChange={(next) => {
                setLastModel(next);
                save({ kind: "model", providerId: next.providerId, model: next.model, reasoningLevel: next.reasoningLevel });
              }}
            />
            {primaryCooldown ? <CooldownBadge entry={primaryCooldown} now={now} onReset={reset} /> : null}
          </div>
        ) : null}
        {choice.kind !== "rules-only" ? (
          <p className="text-xs text-muted-foreground">
            Runs as a hidden, short-lived thread with the sign-in BB already has for that provider: one short turn on its quota per review.
          </p>
        ) : null}
        <ErrorLine error={error} />
      </div>
      {choice.kind !== "rules-only" ? (
        <FallbackModels primary={choice.kind === "model" ? choice : null} cooldowns={cooldowns} now={now} onResetCooldown={reset} />
      ) : null}
      {choice.kind !== "rules-only" ? <ScriptInspection /> : null}
      {choice.kind !== "rules-only" ? <PreScreen /> : null}
    </div>
  );
}

const SCRIPT_INSPECT_MODES: { value: ReviewerConfig["scriptInspect"]["mode"]; label: string; hint: string }[] = [
  { value: "off", label: "Off", hint: "The reviewer sees only the command string, never local files." },
  { value: "prefetch", label: "Pre-fetch only", hint: "Pre-fetches the script, Python module, package.json script or Makefile target into the prompt. Always 1 turn." },
  { value: "hybrid", label: "Pre-fetch + inspect", hint: "Pre-fetches the entrypoint and lets the reviewer request 1 safe read-only round for up to 3 imported workspace files." },
];

const PRESCREEN_SCRIPT_OPTIONS: { value: ReviewerConfig["scriptInspect"]["preScreen"]; label: string }[] = [
  { value: "skip", label: "Skip pre-screen for scripts (keep code local)" },
  { value: "send", label: "Send script snippet to pre-screen" },
  { value: "command-only", label: "Pre-screen command line only (no code)" },
];

function ScriptInspection() {
  const { state, error, save } = useConfig();
  if (state === null) return null;
  const si = state.config.scriptInspect;
  const selectedMode = SCRIPT_INSPECT_MODES.find((entry) => entry.value === si.mode) ?? SCRIPT_INSPECT_MODES[2]!;
  const preScreenOn = state.config.preScreen.service !== "off";

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Icon name="FileText" className="size-3.5" aria-hidden="true" />
            Script inspection
          </span>
          <span className="text-xs text-muted-foreground">
            Lets the reviewer see what a local script actually does before approving it. Secrets (.env, keys, credentials) and binaries are always blocked.
          </span>
        </div>
        <div role="radiogroup" aria-label="Script inspection mode" className="inline-flex shrink-0 rounded-md border border-border p-0.5">
          {SCRIPT_INSPECT_MODES.map((option) => {
            const selected = si.mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => void save({ scriptInspect: { mode: option.value } })}
                className={cn(
                  "rounded px-2.5 py-1 text-xs whitespace-nowrap",
                  selected ? "bg-foreground/10 text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
      <span className="text-xs text-muted-foreground/80">{selectedMode.hint}</span>
      {preScreenOn ? (
        <Field
          label="External pre-screen privacy (for commands running local scripts)"
          hint="Skip keeps your local script code off OpenRouter / external pre-screen and avoids approving unseen scripts blindly."
        >
          <Select
            label="External pre-screen on scripts"
            value={si.preScreen}
            options={PRESCREEN_SCRIPT_OPTIONS}
            onChange={(next) => void save({ scriptInspect: { preScreen: next } })}
          />
        </Field>
      ) : null}
      <ErrorLine error={error} />
    </div>
  );
}

function FallbackModels({
  primary,
  cooldowns,
  now,
  onResetCooldown,
}: {
  primary: { providerId: string; model: string } | null;
  cooldowns: readonly CooldownInfo[];
  now: number;
  onResetCooldown: (key?: string) => void;
}) {
  const { state, error, save } = useConfig();
  if (state === null) return null;
  const fallbacks = state.config.fallbackReviewers;

  const commit = (next: FallbackReviewer[]) => {
    void save({ fallbackReviewers: next });
  };

  const add = () => {
    if (fallbacks.length >= MAX_FALLBACKS) return;
    const candidate: FallbackReviewer =
      primary?.providerId === "claude-code" && !fallbacks.some((entry) => entry.providerId === "codex")
        ? SECONDARY_FALLBACK_MODEL
        : { providerId: FALLBACK_MODEL.providerId, model: FALLBACK_MODEL.model, reasoningLevel: FALLBACK_MODEL.reasoningLevel };
    commit([...fallbacks, candidate]);
  };

  const update = (index: number, next: ExperimentalProviderModelPickerValue) => {
    const copy = [...fallbacks];
    copy[index] = {
      providerId: next.providerId,
      model: next.model,
      ...(next.reasoningLevel ? { reasoningLevel: next.reasoningLevel } : {}),
    };
    commit(copy);
  };

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= fallbacks.length) return;
    const copy = [...fallbacks];
    [copy[index], copy[target]] = [copy[target]!, copy[index]!];
    commit(copy);
  };

  const remove = (index: number) => {
    commit(fallbacks.filter((_, idx) => idx !== index));
  };

  const rowButton =
    "inline-flex size-7 items-center justify-center rounded border border-border text-xs text-muted-foreground hover:bg-foreground/10 hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent";

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-3">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium text-foreground">Fallback models</span>
          <span className="text-xs text-muted-foreground">
            Tried in order when the primary model hits rate limits or is unavailable. If Account Pooler routes a provider, its accounts are
            tried first.
          </span>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={fallbacks.length >= MAX_FALLBACKS} onClick={add}>
          Add fallback
        </Button>
      </div>
      {fallbacks.length > 0 ? (
        <ol className="flex flex-col gap-2">
          {fallbacks.map((item, index) => {
            const paused = matchingCooldown(cooldowns, item.providerId, item.model);
            return (
              <li key={`${index}-${item.providerId}-${item.model}`} className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-foreground/[0.02] px-2.5 py-2">
                <span className="w-5 shrink-0 text-xs tabular-nums text-muted-foreground">{index + 1}.</span>
                <div className="min-w-0 flex-1">
                  <ProviderModelPicker
                    value={{
                      providerId: item.providerId,
                      model: item.model,
                      reasoningLevel: (item.reasoningLevel ?? "low") as ExperimentalProviderModelPickerValue["reasoningLevel"],
                    }}
                    onChange={(next) => update(index, next)}
                  />
                </div>
                {paused ? <CooldownBadge entry={paused} now={now} onReset={onResetCooldown} /> : null}
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={`Move fallback ${index + 1} up`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                    className={rowButton}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`Move fallback ${index + 1} down`}
                    disabled={index === fallbacks.length - 1}
                    onClick={() => move(index, 1)}
                    className={rowButton}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove fallback ${index + 1}`}
                    onClick={() => remove(index)}
                    className={rowButton}
                  >
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
      {cooldowns.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
          <span>
            {cooldowns.length} {cooldowns.length === 1 ? "model is" : "models are"} currently paused after an error or limit.
          </span>
          <button
            type="button"
            onClick={() => onResetCooldown()}
            className="underline underline-offset-2 hover:text-foreground"
          >
            Reset all pauses
          </button>
        </div>
      ) : null}
      <ErrorLine error={error} />
    </div>
  );
}

function PreScreen() {
  const { state, error, save, setKey } = useConfig();
  const [lastService, setLastService] = useState("openrouter");
  const [keyDraft, setKeyDraft] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);

  if (state === null) return null;
  const pre = state.config.preScreen;
  const on = pre.service !== "off";
  const service = state.services.find((entry) => entry.id === pre.service);
  const suggestions = MODEL_SUGGESTIONS[pre.service] ?? [];
  const showKeyInput = !state.keySet || replacingKey;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-3">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Icon name="Zap" className="size-3.5" aria-hidden="true" />
            Instant pre-screen
          </span>
          <span className="text-xs text-muted-foreground">
            A decision model allows clearly safe requests in under a second, before the reviewer. It never denies. The request and your
            relevant messages are sent to the service you pick.
          </span>
        </div>
        <Switch
          label="Instant pre-screen"
          checked={on}
          onChange={(next) => {
            if (!next) setLastService(pre.service);
            save({ preScreen: { service: (next ? lastService : "off") as ReviewerConfig["preScreen"]["service"] } });
          }}
        />
      </div>
      {on ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Service">
            <Select
              label="Pre-screen service"
              value={pre.service}
              options={[
                ...state.services.map((entry) => ({ value: entry.id, label: entry.id === "openrouter" ? `${entry.label} (one key for every model)` : entry.label })),
                { value: "custom", label: "Custom endpoint" },
              ]}
              onChange={(next) => save({ preScreen: { service: next as ReviewerConfig["preScreen"]["service"], model: "" } })}
            />
          </Field>
          <Field label="Model">
            <ModelInput
              value={pre.model}
              placeholder={service?.defaultModel ?? "model id"}
              suggestions={suggestions}
              onSave={(model) => save({ preScreen: { model } })}
            />
          </Field>
          {pre.service === "custom" ? (
            <Field label="Endpoint" hint="A Jev-compatible decisions URL.">
              <DraftInput value={pre.url} placeholder="http://127.0.0.1:8080/v1/decisions" onSave={(url) => save({ preScreen: { url } })} />
            </Field>
          ) : null}
          <Field label="API key">
            {showKeyInput ? (
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!keyDraft.trim()) return;
                  void setKey(keyDraft).then(() => {
                    setKeyDraft("");
                    setReplacingKey(false);
                  });
                }}
              >
                <Input type="password" value={keyDraft} onChange={(event) => setKeyDraft(event.target.value)} placeholder="Paste the key" className="h-8" />
                <Button type="submit" size="sm" variant="outline" disabled={!keyDraft.trim()}>
                  Save
                </Button>
                {replacingKey ? (
                  <Button type="button" size="sm" variant="ghost" onClick={() => setReplacingKey(false)}>
                    Cancel
                  </Button>
                ) : null}
              </form>
            ) : (
              <div className="flex h-8 items-center gap-2 text-sm">
                <Icon name="Check" fallback="Check" className="size-3.5 text-foreground" aria-hidden="true" />
                <span className="text-foreground">Saved</span>
                <span className="text-muted-foreground">·</span>
                <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setReplacingKey(true)}>
                  Replace
                </button>
                <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => void setKey(null)}>
                  Remove
                </button>
              </div>
            )}
          </Field>
          <div className="sm:col-span-2">
            <ThresholdControl value={pre.allowBelow} onSave={(allowBelow) => save({ preScreen: { allowBelow } })} />
          </div>
        </div>
      ) : null}
      {on && !state.keySet ? <div className="text-xs text-muted-foreground">Add a key to turn the pre-screen on; until then every request goes to the reviewer.</div> : null}
      <ErrorLine error={error} />
    </div>
  );
}

/** A text input that saves on blur or Enter. */
function DraftInput({ value, placeholder, onSave, list }: { value: string; placeholder?: string; onSave: (value: string) => void; list?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft.trim() !== value) onSave(draft.trim());
  };
  return (
    <Input
      value={draft}
      placeholder={placeholder}
      list={list}
      className="h-8 font-mono text-xs"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

function ModelInput({ value, placeholder, suggestions, onSave }: { value: string; placeholder: string; suggestions: string[]; onSave: (value: string) => void }) {
  const id = useMemo(() => `approval-reviewer-models-${Math.random().toString(36).slice(2)}`, []);
  return (
    <>
      <DraftInput value={value} placeholder={`${placeholder} (default)`} onSave={onSave} list={id} />
      <datalist id={id}>
        {suggestions.map((suggestion) => (
          <option key={suggestion} value={suggestion} />
        ))}
      </datalist>
    </>
  );
}

const THRESHOLD_PRESETS = [
  { value: 0.05, label: "Strict" },
  { value: 0.1, label: "Balanced" },
  { value: 0.2, label: "Fast" },
];
const THRESHOLD_MAX = 0.3;

/** A styled range: filled track up to the value, round thumb, same look in WebKit and Firefox. */
function RangeInput({ value, min, max, step, label, onChange, onCommit }: { value: number; min: number; max: number; step: number; label: string; onChange: (value: number) => void; onCommit: () => void }) {
  const percent = ((value - min) / (max - min)) * 100;
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      aria-label={label}
      onChange={(event) => onChange(Number(event.target.value))}
      onPointerUp={onCommit}
      onKeyUp={onCommit}
      onBlur={onCommit}
      style={{
        background: `linear-gradient(to right, var(--foreground) 0%, var(--foreground) ${percent}%, color-mix(in oklab, var(--foreground) 15%, transparent) ${percent}%, color-mix(in oklab, var(--foreground) 15%, transparent) 100%)`,
      }}
      className={cn(
        "h-1.5 w-full cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        "[&::-webkit-slider-runnable-track]:h-1.5 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-transparent",
        "[&::-webkit-slider-thumb]:-mt-[5px] [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-background [&::-webkit-slider-thumb]:bg-foreground [&::-webkit-slider-thumb]:shadow",
        "[&::-moz-range-track]:h-1.5 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-transparent",
        "[&::-moz-range-thumb]:size-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-background [&::-moz-range-thumb]:bg-foreground",
      )}
    />
  );
}

function ThresholdControl({ value, onSave }: { value: number; onSave: (value: number) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = (next = draft) => {
    const rounded = Math.round(next * 100) / 100;
    if (rounded !== value) onSave(rounded);
  };
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          Allow instantly when the chance it needs you is below{" "}
          <span className="font-medium tabular-nums text-foreground">{Math.round(draft * 100)}%</span>
        </span>
        <div role="radiogroup" aria-label="Threshold presets" className="inline-flex rounded-md border border-border p-0.5">
          {THRESHOLD_PRESETS.map((preset) => {
            const selected = Math.abs(draft - preset.value) < 0.001;
            return (
              <button
                key={preset.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => {
                  setDraft(preset.value);
                  commit(preset.value);
                }}
                className={cn(
                  "rounded px-2 py-0.5 text-xs whitespace-nowrap",
                  selected ? "bg-foreground/10 text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {preset.label} <span className="tabular-nums opacity-70">{Math.round(preset.value * 100)}%</span>
              </button>
            );
          })}
        </div>
      </div>
      <RangeInput value={draft} min={0} max={THRESHOLD_MAX} step={0.01} label="Pre-screen threshold" onChange={setDraft} onCommit={() => commit()} />
      <div className="flex justify-between text-[10px] tabular-nums text-muted-foreground/70">
        <span>0% · never skip the reviewer</span>
        <span>{Math.round(THRESHOLD_MAX * 100)}%</span>
      </div>
      <span className="text-xs text-muted-foreground/80">Lower is stricter: fewer requests skip the reviewer. Anything unsure still goes to the reviewer; the pre-screen never denies.</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rules

type RuleAction = "allowRules" | "guardedRules" | "denyRules";

const RULE_FIELDS: { key: RuleAction; label: string; tone: string; description: string }[] = [
  {
    key: "allowRules",
    label: "Always allow",
    tone: "bg-emerald-500",
    description: "Runs without asking. A command chained with && ; | & or a new line is allowed only if every part is; one that writes a file with > needs an exact rule.",
  },
  {
    key: "guardedRules",
    label: "Deny unless I ask",
    tone: "bg-amber-500",
    description:
      "Denied by default, but allowed when you ask for this very action in the thread, e.g. “run it with sudo” or “форс-пушни в main”. A general go-ahead does not count; Always allow does not cover these.",
  },
  {
    key: "denyRules",
    label: "Always deny",
    tone: "bg-red-500",
    description: "Never allowed, whatever you say in the thread. Deny beats every other rule and the model.",
  },
];

/** One rule per line; a line without a kind is a command prefix. Comments (#) and blank lines are kept. */
function normalizeRuleText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      return trimmed === "" || trimmed.startsWith("#") ? line.trimEnd() : normalizeRule(trimmed);
    })
    .join("\n")
    .replace(/\n+$/, "");
}

function RuleField({ field, value, onSave }: { field: (typeof RULE_FIELDS)[number]; value: string; onSave: (value: string) => Promise<unknown> }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const rows = Math.min(14, Math.max(3, draft.split("\n").length + 1));
  return (
    <div className="flex flex-col gap-1.5">
      <span className="flex items-center gap-2 text-sm text-foreground">
        <span className={cn("size-2 shrink-0 rounded-full", field.tone)} aria-hidden="true" />
        {field.label}
      </span>
      <span className="text-xs text-muted-foreground">{field.description}</span>
      <textarea
        aria-label={field.label}
        value={draft}
        rows={rows}
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          const next = normalizeRuleText(draft);
          if (next !== value) void onSave(next);
          else setDraft(value);
        }}
        className="w-full rounded-md border border-input bg-transparent p-2 font-mono text-xs leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
    </div>
  );
}

export function RulesSection() {
  const { state, error, save } = useConfig();
  if (state === null) return <div className="text-sm text-muted-foreground">{error ?? "Loading…"}</div>;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-muted-foreground">
        One rule per line: <span className="font-mono">command(git status)</span>, <span className="font-mono">tool(read_*)</span>,{" "}
        <span className="font-mono">mcp(github/*)</span>, <span className="font-mono">file(/tmp/*)</span>. A command is a prefix and{" "}
        <span className="font-mono">*</span> is a wildcard; a bare line such as <span className="font-mono">git log</span> becomes{" "}
        <span className="font-mono">command(git log)</span>. Saved when you leave the field.
      </p>
      {RULE_FIELDS.map((field) => (
        <RuleField key={field.key} field={field} value={state.config[field.key]} onSave={(value) => save({ [field.key]: value })} />
      ))}
      <RuleTester />
      <ErrorLine error={error} />
    </div>
  );
}

const CHECK_TEXT: Record<RuleCheck["decision"], { text: string; tone: string }> = {
  allow: { text: "Allowed by", tone: "bg-emerald-500" },
  guarded: { text: "Denied unless you ask, by", tone: "bg-amber-500" },
  deny: { text: "Always denied by", tone: "bg-red-500" },
  none: { text: "No rule matches: the reviewer decides", tone: "bg-muted-foreground" },
};

function RuleTester() {
  const rpc = useRpc<typeof rpcContract>();
  const [command, setCommand] = useState("");
  const [result, setResult] = useState<RuleCheck | null>(null);
  const latest = useRef(0);
  const [rulesVersion, setRulesVersion] = useState(0);
  useRealtime(CONFIG_CHANGED, () => setRulesVersion((version) => version + 1));

  useEffect(() => {
    const line = command.trim();
    if (!line) {
      setResult(null);
      return;
    }
    const ticket = ++latest.current;
    const timer = setTimeout(() => {
      rpc.call("rule_check", { command: line }).then(
        (next) => ticket === latest.current && setResult(next),
        () => ticket === latest.current && setResult(null),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [rpc, command, rulesVersion]);

  const shown = result ? CHECK_TEXT[result.decision] : null;
  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-foreground/[0.03] p-2.5">
      <Input
        value={command}
        onChange={(event) => setCommand(event.target.value)}
        placeholder="Try a command, e.g. git push -f origin main"
        aria-label="Try a command against the rules"
        className="h-8 font-mono text-xs"
      />
      {shown ? (
        <div className="flex items-center gap-2 px-1 text-xs">
          <span className={cn("size-2 shrink-0 rounded-full", shown.tone)} aria-hidden="true" />
          <span className="text-muted-foreground">{shown.text}</span>
          {result?.rule ? <span className="font-mono text-foreground">{result.rule}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Parallel reviews

function Stepper({ value, min, max, label, onChange }: { value: number; min: number; max: number; label: string; onChange: (value: number) => void }) {
  const button = "flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent";
  return (
    <div role="group" aria-label={label} className="inline-flex shrink-0 items-center rounded-md border border-border p-0.5">
      <button type="button" aria-label={`Fewer: ${label}`} className={button} disabled={value <= min} onClick={() => onChange(value - 1)}>
        −
      </button>
      <span className="w-7 text-center text-sm tabular-nums text-foreground" aria-live="polite">
        {value}
      </span>
      <button type="button" aria-label={`More: ${label}`} className={button} disabled={value >= max} onClick={() => onChange(value + 1)}>
        +
      </button>
    </div>
  );
}

function SettingRow({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4 px-3 py-2.5">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground">{hint}</span>
      </div>
      {children}
    </div>
  );
}

const IDLE_OPTIONS = [
  { value: "0", label: "Right after it answers" },
  { value: "5", label: "After 5 min" },
  { value: "15", label: "After 15 min" },
  { value: "30", label: "After 30 min" },
  { value: "60", label: "After 1 hour" },
  { value: "240", label: "After 4 hours" },
];

function usePoolStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<PoolStatus | null>(null);
  const load = useCallback(() => {
    rpc.call("pool_status", null).then(setStatus, () => setStatus(null));
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(POOL_CHANGED, load);
  return status;
}

export function ParallelSection() {
  const { state, error, save } = useConfig();
  const status = usePoolStatus();
  if (state === null) return <div className="text-sm text-muted-foreground">{error ?? "Loading…"}</div>;
  const limits = state.config.concurrency;
  const idleValue = IDLE_OPTIONS.some((option) => option.value === String(limits.idleMinutes)) ? String(limits.idleMinutes) : "15";
  return (
    <div className="flex flex-col gap-2">
      <div className="divide-y divide-border rounded-lg border border-border">
        <SettingRow title="Reviews at once" hint="Across all threads and agents. Each running review is a turn on the reviewer provider's quota; the rest wait in order.">
          <Stepper label="Reviews at once" value={limits.total} min={1} max={12} onChange={(total) => void save({ concurrency: { total, perThread: Math.min(limits.perThread, total) } })} />
        </SettingRow>
        <SettingRow title="Per thread" hint="Requests from one thread checked side by side, each in its own reviewer. 1 checks them strictly in order.">
          <Stepper label="Reviews at once per thread" value={limits.perThread} min={1} max={Math.min(4, limits.total)} onChange={(perThread) => void save({ concurrency: { perThread } })} />
        </SettingRow>
        <SettingRow title="Close an idle reviewer" hint="A warm reviewer skips the session start on the next request. Idle ones use no tokens but keep a session loaded.">
          <Select
            label="Close an idle reviewer"
            value={idleValue}
            options={IDLE_OPTIONS}
            onChange={(next) => void save({ concurrency: { idleMinutes: Number(next) } })}
          />
        </SettingRow>
      </div>
      {status ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", status.running > 0 ? "animate-pulse bg-emerald-500" : "bg-muted-foreground/50")} aria-hidden="true" />
            Now: <span className="tabular-nums text-foreground">{status.running}</span> reviewing
          </span>
          <span>
            <span className="tabular-nums text-foreground">{status.waiting}</span> waiting
          </span>
          <span>
            <span className="tabular-nums text-foreground">{status.warm}</span> reviewer {status.warm === 1 ? "thread" : "threads"} warm
          </span>
        </div>
      ) : null}
      <p className="px-1 text-xs text-muted-foreground">
        Waiting counts toward the timeout in Advanced; a request still waiting then is left to you. Rules and the pre-screen never wait.
      </p>
      <ErrorLine error={error} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Advanced

export function AdvancedSection() {
  const { state, error, save } = useConfig();
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState("");
  const custom = state ? state.config.reviewerPolicy.trim() !== "" && state.config.reviewerPolicy !== state.defaultPolicy : false;
  useEffect(() => {
    if (state) setPolicy(state.config.reviewerPolicy.trim() || state.defaultPolicy);
  }, [state?.config.reviewerPolicy, state?.defaultPolicy]);

  if (state === null) return null;

  return (
    <div className="flex flex-col gap-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-foreground"
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} fallback="ChevronRight" className="size-3.5" aria-hidden="true" />
        Reviewer instructions and timeout
        {custom ? <span className="rounded bg-foreground/10 px-1.5 py-0.5 text-[10px] text-foreground">custom instructions</span> : null}
      </button>
      {open ? (
        <div className="flex flex-col gap-3">
          <Field
            label="Reviewer instructions"
            hint="What the model is told about its role. Your messages, the request and the reply format are always added after it, with a guard against instructions inside the request."
          >
            <textarea
              value={policy}
              onChange={(event) => setPolicy(event.target.value)}
              onBlur={() => {
                const next = policy.trim() === state.defaultPolicy.trim() ? "" : policy;
                if (next !== state.config.reviewerPolicy) void save({ reviewerPolicy: next });
              }}
              rows={10}
              className="w-full rounded-md border border-input bg-transparent p-2 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </Field>
          {custom ? (
            <Button type="button" size="sm" variant="outline" className="self-start" onClick={() => void save({ reviewerPolicy: "" })}>
              Reset to default
            </Button>
          ) : null}
          <Field label="Give up after (seconds)" hint="A request the reviewer has not answered by then is left to you.">
            <Input
              type="number"
              min={10}
              max={300}
              defaultValue={state.config.timeoutSeconds}
              key={state.config.timeoutSeconds}
              className="h-8 w-24"
              onBlur={(event) => {
                const next = Math.round(Number(event.target.value));
                if (Number.isFinite(next) && next !== state.config.timeoutSeconds) void save({ timeoutSeconds: Math.min(300, Math.max(10, next)) });
              }}
            />
          </Field>
        </div>
      ) : null}
      <ErrorLine error={error} />
    </div>
  );
}
