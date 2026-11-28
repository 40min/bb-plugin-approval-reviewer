# Approval Reviewer for BB

Auto mode for every provider. When an agent in a BB thread asks for approval
(a command, a file write, a tool or MCP call, a permission grant), the
reviewer settles it the way Claude Code and Codex Auto do:

1. **Rules.** Your deny rules, then your allow rules: `command(git status)`,
   `tool(read_*)`, `mcp(github/*)`, `file(/tmp/*)`. A chained command runs
   only if every part is allowed; any denied part denies it; commands that
   hide execution (`$(...)`, backticks, `eval`) need an exact rule.
2. **Model.** A second model judges the request against your latest message:
   routine reversible work is allowed, destructive or unrequested work is
   denied, unclear work is left to you. By default it is Claude Haiku through
   BB's own Claude Code provider, run as a hidden, short-lived thread on the
   reviewed thread's machine, so it uses the sign-in BB already has (Account
   Pooler included) and needs no separate login. Any other BB provider and
   model works, and `claude -p`, `codex exec` or `agy -p` on the server are
   options too.
3. **You.** Anything the reviewer does not settle (no verdict, timeout, error,
   or "ask") stays a normal approval card.

A denial is explained to the agent in a message so it can pick a safer way.
Plan approvals and questions always stay with you.

## Where it runs

| Thread's permission mode | Reviewer |
| --- | --- |
| Full access | Never: nothing asks |
| A provider's own Auto | Off; opt in to review what that Auto still escalates |
| Accept edits | The thread's switch, then a per-provider override, then the default (on for providers without their own Auto) |

Switch it per thread from the **Reviewer** segment above the composer or with
`bb approval-reviewer on|off|default`. `bb approval-reviewer status` lists the
decisions and why each was made.

## Settings

| Setting | Default |
| --- | --- |
| Review by default | Providers without their own Auto |
| Also review what a provider's own Auto escalates | Off |
| Per-provider overrides | none (`providerId=on|off` per line) |
| Always allow | `git status`, `git diff`, `git log`, `ls`, `mcp(bb-bridge/*)` |
| Always deny | `sudo`, `rm -rf /`, `git push --force`, `git push -f` |
| Reviewer | A BB provider (hidden thread); or `claude -p`, `codex exec`, `agy -p` on the server; or off |
| Reviewer provider | `claude-code` (pick one other than the reviewed agent's) |
| Reviewer model | `claude-haiku-5-5` |
| Reviewer timeout | 60 s |

## Development

```sh
npm install
npm test
bb plugin build .
bb plugin install . --yes
```
