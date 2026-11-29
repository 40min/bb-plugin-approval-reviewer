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
import type { ConfigState, ProviderRow, ReviewerChoice, ReviewerConfig, RuleCheck, rpcContract } from "./server";
import { normalizeRule } from "./core";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const REVIEWER_CHANGED = "approval-reviewer:reviewer";
const PROVIDERS_CHANGED = "approval-reviewer:providers";
const CONFIG_CHANGED = "approval-reviewer:config";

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
    (patch: Partial<Omit<ReviewerConfig, "preScreen">> & { preScreen?: Partial<ReviewerConfig["preScreen"]> }) => {
      setState((current) =>
        current && {
          ...current,
          config: { ...current.config, ...patch, preScreen: { ...current.config.preScreen, ...(patch.preScreen ?? {}) } },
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
          </div>
        ) : null}
        {choice.kind !== "rules-only" ? (
          <p className="text-xs text-muted-foreground">
            Runs as a hidden, short-lived thread with the sign-in BB already has for that provider: one short turn on its quota per review.
          </p>
        ) : null}
        <ErrorLine error={error} />
      </div>
      {choice.kind !== "rules-only" ? <PreScreen /> : null}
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
                <Icon name="Tick02" fallback="Tick02" className="size-3.5 text-foreground" aria-hidden="true" />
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
          <Field
            label={`Allow instantly when the chance it needs you is below ${Math.round(pre.allowBelow * 100)}%`}
            hint="Lower is stricter: fewer requests skip the reviewer."
          >
            <ThresholdSlider value={pre.allowBelow} onSave={(allowBelow) => save({ preScreen: { allowBelow } })} />
          </Field>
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

function ThresholdSlider({ value, onSave }: { value: number; onSave: (value: number) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <input
      type="range"
      min={0}
      max={0.3}
      step={0.01}
      value={draft}
      aria-label="Pre-screen threshold"
      className="h-8 w-full accent-foreground"
      onChange={(event) => setDraft(Number(event.target.value))}
      onPointerUp={() => draft !== value && onSave(draft)}
      onKeyUp={() => draft !== value && onSave(draft)}
    />
  );
}

// ---------------------------------------------------------------------------
// Rules

type RuleAction = "allowRules" | "guardedRules" | "denyRules";

const ACTIONS: { value: RuleAction; label: string; tone: string }[] = [
  { value: "allowRules", label: "Always allow", tone: "bg-emerald-500" },
  { value: "guardedRules", label: "Only when I ask", tone: "bg-amber-500" },
  { value: "denyRules", label: "Always deny", tone: "bg-red-500" },
];

const ACTION_HELP: Record<RuleAction, string> = {
  allowRules: "Runs without asking.",
  guardedRules: "Denied unless your own message in the thread names this action, e.g. “run it with sudo”.",
  denyRules: "Never runs, whatever you say.",
};

interface RuleRow {
  action: RuleAction;
  rule: string;
}

function splitRules(config: ReviewerConfig): RuleRow[] {
  const rows: RuleRow[] = [];
  for (const action of ["denyRules", "guardedRules", "allowRules"] as const) {
    for (const line of config[action].split(/\r?\n/)) {
      const rule = line.trim();
      if (rule && !rule.startsWith("#")) rows.push({ action, rule });
    }
  }
  return rows;
}

function joinRules(rows: RuleRow[]): Pick<ReviewerConfig, RuleAction> {
  const pick = (action: RuleAction) =>
    rows
      .filter((row) => row.action === action)
      .map((row) => row.rule)
      .join("\n");
  return { allowRules: pick("allowRules"), guardedRules: pick("guardedRules"), denyRules: pick("denyRules") };
}

/** `command(git status)` → kind "command", target "git status". */
function describeRule(rule: string): { kind: string; target: string } {
  const match = /^(command|tool|mcp|file)\((.*)\)$/.exec(rule);
  return match ? { kind: match[1]!, target: match[2]! } : { kind: "?", target: rule };
}

export function RulesSection() {
  const { state, error, save } = useConfig();
  const [draft, setDraft] = useState("");
  const [draftAction, setDraftAction] = useState<RuleAction>("allowRules");
  const rows = useMemo(() => (state ? splitRules(state.config) : []), [state]);

  if (state === null) return <div className="text-sm text-muted-foreground">{error ?? "Loading…"}</div>;

  const commit = (next: RuleRow[]) => void save(joinRules(next));
  const add = () => {
    const rule = normalizeRule(draft);
    if (!rule) return;
    commit([...rows.filter((row) => row.rule !== rule), { action: draftAction, rule }]);
    setDraft("");
  };

  return (
    <div className="flex flex-col gap-3">
      <ul className="divide-y divide-border rounded-lg border border-border">
        {rows.length === 0 ? <li className="px-3 py-2.5 text-xs text-muted-foreground">No rules: the reviewer decides everything.</li> : null}
        {rows.map((row, index) => {
          const { kind, target } = describeRule(row.rule);
          return (
            <li key={`${row.action}:${row.rule}`} className="flex items-center gap-2 px-3 py-1.5">
              <span className={cn("size-2 shrink-0 rounded-full", ACTIONS.find((action) => action.value === row.action)!.tone)} aria-hidden="true" />
              <span className="w-16 shrink-0 text-xs text-muted-foreground">{kind}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={row.rule}>
                {target}
              </span>
              <Select
                label={`Action for ${row.rule}`}
                value={row.action}
                options={ACTIONS}
                className="h-7 text-xs"
                onChange={(action) => commit(rows.map((other, otherIndex) => (otherIndex === index ? { ...other, action } : other)))}
              />
              <button
                type="button"
                aria-label={`Remove ${row.rule}`}
                className="rounded p-1 text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                onClick={() => commit(rows.filter((_, otherIndex) => otherIndex !== index))}
              >
                <Icon name="Cancel01" fallback="Cancel01" className="size-3.5" aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="git status, tool(read_*), mcp(github/*), file(/tmp/*)"
          className="h-8 min-w-48 flex-1 font-mono text-xs"
        />
        <Select label="Action for the new rule" value={draftAction} options={ACTIONS} onChange={setDraftAction} />
        <Button type="submit" size="sm" variant="outline" disabled={!draft.trim()}>
          Add
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">
        {ACTIONS.find((action) => action.value === draftAction)!.label}: {ACTION_HELP[draftAction]} A plain command is a prefix:{" "}
        <span className="font-mono">git push</span> also matches <span className="font-mono">git push origin main</span>. <span className="font-mono">*</span> is a
        wildcard.
      </p>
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
        <Icon name={open ? "ArrowDown01" : "ArrowRight01"} fallback="ArrowRight01" className="size-3.5" aria-hidden="true" />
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
