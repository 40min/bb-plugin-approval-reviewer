## What you get

When an agent stops to ask for approval, the reviewer answers for you the way Claude Code and Codex Auto do. Routine work that fits what you asked for runs. Destructive or unrequested work is denied, and the agent gets a message with the reason so it can pick a safer way. Anything unclear stays with you as the normal approval card.

It covers commands, file writes, tool and MCP calls, and permission grants. Plan approvals and the agent's questions always stay with you.

## How it decides

1. **Your rules.** Always deny (never, whatever you say), Deny unless I ask (such as `sudo` or a force push: denied unless you name that action in the thread, then checked by the model), then Always allow. Rules look like `command(git status)`, `tool(read_*)`, `mcp(github/*)` or `file(/tmp/*)`. A chained command (`&&`, `;`, `|`, a background `&` or a new line) runs only if every part is allowed, and any denied part denies it, even behind `env`, `nohup`, `sudo` or a full path. A command that hides execution, such as `$(...)` or `eval`, or writes a file with `>`, matches only an exact rule.
2. **A second model.** If no rule decides, a second model reads the request next to your latest message and answers allow, deny or ask. By default that is Claude Haiku through BB's Claude Code provider. Pick another one with BB's own provider and model picker, use the reviewed thread's own model, or turn the model step off. You can also configure up to 5 ordered fallback models for automatic failover when the primary hits limits or is unavailable (with Account Pooler accounts tried first for pooled providers). The review runs as a hidden thread on the same machine, uses the sign-in BB already has, and is deleted afterwards.
   The model reads your own words, not the agent's: your latest message, the start of your first one, and from the rest only the sentences about this action or about permission. When a command executes a local script, Python module, `package.json` script, `Makefile` or `just` target, the plugin safely pre-fetches the entrypoint code (never secrets or keys) and lets the reviewer request one controlled read-only inspect round for imported workspace files. It also sees your earlier Allow and Deny decisions on the same program in this thread, and a request you already allowed verbatim runs again without asking the model. A review costs about 500 to 1,500 tokens of prompt.
3. **You.** An "ask" answer, a timeout or an error leaves the card to you.

## Where it runs

- **Full access:** never, because nothing asks.
- **A provider's own Auto** (Antigravity, Claude Code, Codex): off by default, so the provider decides. You can opt in to review what that Auto still escalates.
- **Ask and Accept edits:** decided by the thread's switch, else the provider's switch, which is on by default for providers without an Auto mode of their own.

A row under the thread header shows what the reviewer is checking, and why it left a waiting approval to you. The **Reviewer** segment above the composer shows who reviews and every decision with its reason. You can switch it per thread there. `bb approval-reviewer status`, `on`, `off`, `default` and `check "<command>"` do the same from a terminal, for you or an agent.

## Speed

The reviewer thread stays warm between requests, so after the first review a decision takes about 3 to 5 seconds. With your own API key you can add a decision model as a pre-screen, through OpenRouter (one key for TypeSafe Jev, Perplexity Decider and dozens more) or directly: it allows clearly safe requests in about a tenth of a second and passes everything else to the reviewer model. It never denies.

## Requirements

The model step uses a provider you have in BB, Claude Code by default. Each review is one short turn on that provider's quota and takes a few seconds. The instructions that tell the model when to allow, deny or ask are editable. Rules alone cost nothing, and you can turn the model step off.
