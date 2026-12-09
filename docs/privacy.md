# Reviewer privacy: agreed scope and implementation plan

The provider and worker are trusted participants that can make mistakes. This
change reduces unnecessary disclosure to the reviewer and plugin storage; it does
not isolate Codex or defend the BB management API against a malicious worker.

## Accepted behavior

- Execute the original approval operation unchanged. Build a separate review view.
- Mask recognizable credentials before reviewer/pre-screen transmission and before
  writing plugin traces or review history. Cover common assignments, authorization
  headers, URL credentials, and recognizable token/key forms without claiming all
  private information can be detected. Sanitize before clipping, including scripts.
- Replace unconditional full first/latest user messages with bounded relevant
  action/permission excerpts, retaining chronological grants and later refusals.
  Omit thread titles and unnecessary free-form context. Missing material facts mean
  ask, never inferred permission. An always-allow rule is the user's own standing
  decision: a matching request is allowed without these checks, and only always-deny
  and deny-unless-I-ask rules take precedence. Preserve useful action semantics.
- Keep bounded inspection of scripts referenced by the command, including concrete
  /tmp bundle scripts. Do not grant the reviewer arbitrary /tmp reads or recursively
  inspect neighboring files. Preserve sensitive-file/binary checks. Missing,
  blocked, truncated or redacted material script information must not auto-allow
  through the model, the pre-screen or a same-request shortcut.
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
4. Run npm test and relevant available type/build checks without installing new
   dependencies. Review the complete diff independently, then reconcile this doc
   and README with actual behavior and limitations.

The key failure scenarios are losing a later refusal during context selection,
leaking a credential through a secondary sink (reason/error/inspect/pre-screen),
and allowing an opaque bundle script. Verification must cover those outcomes.
Regex masking has false negatives. A file can change between review and execution.
Normal provider context/tools and BB/native histories remain outside this change.

No production plugin installation, native-profile changes, service changes,
commit, push or PR are authorized by this implementation plan. A live synthetic
integration trial is a separate operator-approved step; deterministic regression
checks do not establish live model decision quality.
