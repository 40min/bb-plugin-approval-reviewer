# Approval Reviewer

Auto mode for every provider. When an agent asks for approval, the reviewer
checks your allow and deny rules, then asks a second model (Claude Haiku
through BB by default, or any provider you pick) whether the action fits what
you asked for. Safe routine work runs, destructive or
unrequested work is denied and the agent is told why, and anything unclear
stays with you as a normal approval card.

- On by default for providers without their own Auto; switch it per thread
  from the context row above the composer or with `bb approval-reviewer`.
- Leaves Full access and a provider's own Auto alone unless you opt in.
- Every decision is listed on the thread with who made it and why.
