# Reviewer privacy: agreed scope and implementation plan

The provider and worker are trusted participants that can make mistakes. This
change reduces unnecessary disclosure to the reviewer and plugin storage; it does
not isolate Codex or defend the BB management API against a malicious worker.

## Accepted behavior

- Execute the original approval operation unchanged. Build a separate review view.
- Mask recognizable credentials before reviewer/pre-screen transmission and before
  writing plugin traces or review history. Cover common assignments, authorization
  headers, URL credentials, and recognizable token/key forms without claiming all
  private information can be detected. The whole value of an `Authorization:`
  header is masked as one unit, whatever scheme word follows it, quoted or not;
  `Bearer` and `Basic` keep masking their token as before. Masking is best-effort
  pattern matching, not a detector for all private data. Sanitize before clipping,
  including scripts.
- Replace unconditional full first/latest user messages with bounded relevant
  action/permission excerpts, retaining chronological grants and later refusals.
  Omit thread titles and unnecessary free-form context. Missing material facts mean
  ask, never inferred permission. An always-allow rule is the user's own standing
  decision: a matching request is allowed without these checks, and only always-deny
  and deny-unless-I-ask rules take precedence. Preserve useful action semantics.
- On paths not settled by rules, a later short cancellation or withdrawal ("Stop.",
  "Cancel that.", «Стоп.», «Отмена.», "I revoke my permission." / «Отзываю
  разрешение.») makes an earlier allowance unusable: no same-request or file-change
  cache replay and no pre-screen allow. The request goes to the reviewer model,
  which receives the cancellation, or stays with the user when no model answers.
  A newer action-specific message resumes normal assessment; an action-specific
  stop ("Stop the test server") cancels nothing else.
- Use the same literal shell-body parsing for rules and inspection: `sh`, `bash`,
  `zsh` and `dash` with `-c`, `-lc` or `-cl`, including standard absolute
  shell paths. A rule-based allow must cover every inner command; deny and
  guarded rules also see nested bodies. Dynamic bodies, extra arguments/options and unsupported
  syntax ask unless an existing exact always-allow rule names the original
  command; deny and guarded rules retain precedence. Execute the original
  operation unchanged.
- Keep bounded inspection of scripts referenced by the command, including concrete
  /tmp bundle scripts. Do not grant the reviewer arbitrary /tmp reads or recursively
  inspect neighboring files. Preserve sensitive-file/binary checks. The inspection
  covers the command forms listed here and nothing more: direct scripts,
  `python`/`python -m`, node and other script runners including executable preload
  files (`--require`, `-r`, `--import`, `--loader`, space and `=value` forms),
  package scripts, `make` targets and `just` recipes. At most 3 scripts are read;
  a fourth target is reported and asks. Relative targets — and the package
  scripts, make targets, just recipes and python modules they name — are
  resolved against a plain `cd <directory> &&` earlier in the same command.
  A child shell inherits that directory; its own `cd` changes only its body,
  not following parent-shell targets. If that effective location cannot be
  established (including `cd -`), the inspection is incomplete and asks. A make or
  just recipe cut at the 40-line bound is marked, not silently cut, and counts as
  incomplete. Missing, blocked, truncated or redacted material script information
  must not auto-allow through the model, the pre-screen or a same-request shortcut.
- Keep current provider integration, rules, and permission transport. Do not add
  providers, infrastructure, dependencies, isolation or management-API controls.

## Implementation and verification

1. Implement small reusable privacy helpers in core.ts (or one focused module) and
   apply them in server.ts to all outgoing review paths, inspect follow-ups,
   plugin persistence, and output surfaces that can echo credentials.
2. Keep trace schema compatible, writing minimized/sanitized values. Do not erase
   old traces or claim changes to BB event/native-provider histories.
3. Add independently authored synthetic regressions for credential handling,
   unrelated-message omission, grants/refusals, unchanged original requests,
   command-referenced temporary scripts, insufficient data and trace serialization.
4. Run `npm test` and `./node_modules/.bin/tsc --noEmit` without installing new
   dependencies. Review the complete diff independently, then reconcile this doc
   and README with actual behavior and limitations.

The key failure scenarios are losing a later refusal during context selection,
replaying an earlier allowance after the user cancelled it, leaking a credential
through a secondary sink (reason/error/inspect/pre-screen), and allowing an
opaque bundle script. Verification must cover those outcomes. Regex masking has
false negatives. A file can change between review and execution. Normal provider
context/tools and BB/native histories remain outside this change.

No production plugin installation, native-profile changes, service changes,
commit, push or PR are authorized by this implementation plan. A live synthetic
integration trial is a separate operator-approved step; deterministic regression
checks do not establish live model decision quality.
