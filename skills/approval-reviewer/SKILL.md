---
name: approval-reviewer
description: Check or switch the Approval Reviewer, which approves or denies agents' permission requests automatically in threads whose provider has no Auto mode. Use when asked whether approvals in a thread are reviewed automatically, why a request was allowed or denied by the reviewer, or to turn the reviewer on or off for a thread.
---

# Approval Reviewer

The Approval Reviewer plugin settles agents' approval requests (commands,
file writes, tool and MCP calls, permission grants) the way Claude Code and
Codex Auto do: safe routine work is allowed, destructive or unrequested work
is denied with a reason sent to the agent, and anything unclear stays with the
user as a normal approval card. Plan approvals and questions always stay with
the user.

## When it is active

- Full access: never (nothing asks).
- A provider's own Auto (Antigravity, Claude Code, Codex): the provider decides
  first; the reviewer handles what that Auto escalates only if "Over its Auto"
  is on for that provider (settings, "Where it reviews").
- Ask and Accept edits: the thread's switch, else the provider's switch. By
  default providers with no Auto of their own are reviewed and the rest not.

## Commands

```sh
bb approval-reviewer status [--thread <id>] [--json]   # active?, why, recent decisions
bb approval-reviewer on|off|default [--thread <id>]    # per-thread switch
bb approval-reviewer check "<command>"                 # which rule decides a command
bb approval-reviewer reviewer [<provider>/<model> [<reasoning>] | same-as-thread | rules-only]
bb approval-reviewer fallback [add <provider>/<model> [<reasoning>] | remove <index|provider/model> | clear | reset] [--json]
bb approval-reviewer inspect [off|prefetch|hybrid] [--pre-screen skip|send|command-only] [--json]
bb approval-reviewer providers [<provider> manual|auto on|off | <provider> default]
                                                       # where each provider is reviewed
bb approval-reviewer pre-screen [off|<service> [<model>|default]] [--below 0.05]
bb approval-reviewer parallel [--total 4] [--per-thread 2] [--idle 15]   # reviews at once; idle cleanup
bb approval-reviewer history [--thread <id>] [--limit 30] [--json]       # every request, who settled it, why
```

Without `--thread` the current thread (`BB_THREAD_ID`) is used.

## How it decides

1. Rules from the plugin settings (Rules section): "Always deny" (never allowed), then "Deny
   unless I ask" (denied unless one of the user's own messages names the
   action, e.g. "run it with sudo"; then the model checks the request), then
   "Always allow". Rules are
   `command(<prefix>)`, `tool(<glob>)`, `mcp(<server>/<tool glob>)`,
   `file(<path glob>)`. A chained command (`&&`, `||`, `;`, `|`, background
   `&`, new line) is allowed only if every part is allowed and denied if any
   part is denied, also behind a path, `VAR=value` or a wrapper (`env`,
   `nohup`, `sudo`). Commands that hide execution (`$(...)`, backticks,
   `eval`) or write a file (`>`, `--output`) only match an exact rule; `2>&1` and
   `>/dev/null` do not count as writes.
2. Otherwise a second model judges the request against the user's latest
   message. By default that is Claude Haiku through BB's Claude Code provider,
   run as a hidden, short-lived thread titled "Approval review" on the
   reviewed thread's machine and deleted afterwards. The plugin's Reviewer
   settings (or `bb approval-reviewer reviewer`) pick another BB provider and
   model, the reviewed thread's own model, or rules only. You can also list up
   to 5 ordered fallback models (`bb approval-reviewer fallback` or "Fallback
   models" in settings): if the primary hits a rate limit, auth error, outage
   or timeout, the reviewer fails over to the next backup and pauses the failed
   target until its reset time (using Account Pooler's recovery time when a
   provider is routed through Account Pooler, so Account Pooler's own accounts
   are tried first).
   The model sees the user's latest message, the start of the first one, and
   from the others only sentences about this action or about permission, in
   English or Russian (synonyms such as push / пуш, delete / удал, deploy /
   деплой count)
   (about 6,000 characters in all), plus up to five earlier decisions on the
   same program or tool. Agent messages and tool output are never included.
   When a command runs a local script, Python module (`python -m pkg.mod`),
   `package.json` script, `Makefile` target or `just` recipe, the plugin
   deterministically pre-fetches the entrypoint code (inside the workspace or
   `/tmp`, never secrets/keys/binaries) as untrusted data for both pre-screen
   and reviewer. If the model still needs to read an imported workspace file,
   it may request one controlled `inspect` round (up to 3 workspace files,
   filtered by the plugin; the reviewer still has no direct tools).
   A request the user already allowed verbatim in this thread (same directory;
   for a tool, same arguments) is allowed again without the model ("by
   precedent"), except a "deny unless I ask" action. The policy part of the prompt is
   the "Reviewer instructions" field in the Advanced section.
   Reviewer threads are hidden, owned by the reviewed thread (archived and
   deleted with it), reused for up to 20 requests, and closed after the idle
   time in "Parallel reviews" (default 15 min). At most 4 model reviews run
   at once in all and 2 per thread (settings or `parallel`); the rest wait in
   order, and a request still waiting at the timeout is left to the user.
   Rules and the pre-screen never wait. An optional decision-model pre-screen (OpenRouter's
   decisions API, or Jev, Perplexity Decider, SubQ Snap or a custom
   Jev-compatible endpoint directly) may allow a request
   it rates clearly safe ("by decision-model"); it never denies.
3. A timeout, error or unreadable answer leaves the request to the user.

So an explicit permission works when the user types it in the thread, in any
message, and later messages override earlier ones. Messages sent by other
agents or threads do not count as the user's words.

## Traces

`bb approval-reviewer trace --thread <id>` (or `--all`) shows each recent
decision with its stages and timings; `stats --since 14d` summarizes them and
lists pre-screen probabilities split by the reviewer's verdict;
`export /abs/path.jsonl --since 30d` writes full traces (context sent, prompts,
the user's later decisions) on the BB server machine for analysis.

## If you are an agent and your request was denied

The reviewer sends you a message starting with "Approval Reviewer denied".
Do not retry the same action. Pick a safer approach, or stop and ask the user
to approve or run it.
