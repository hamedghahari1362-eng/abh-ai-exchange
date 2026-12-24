# ARIA Agent Orchestrate | Pilot Rev.00
Status: proposed pilot; no model connection or automatic merge is enabled.
Purpose: reuse existing exchange repo for staging authorized, isolated agent deliverables; ABI RUN remains separate and unchanged. Preserve all existing branches and deliverables.
## Operating contract
- Aria assigns one task ID, approved ABI base SHA, acceptance tests, permitted files, and provider. Use the provider's authorized native client/API only. Consumer chat subscriptions do not imply API or CLI access.
- Each worker gets its own branch (e.g. orchestrate/gemini/TASK-ID) and local isolated worktree. Submit outputs only under orchestrate/workers/<provider>/<TASK-ID>/, plus a delivery manifest; do not modify any other lane, existing files, or CI workflow. Worker directories are conventions, not access control. A shared full-repo GitHub credential is NOT path-level isolation.
- Receipt: task ID, worker/model, base SHA, changed files, artifact SHA256, tests actually run and results, limitations, timestamp UTC, security/license review. No credentials, private customer data or raw AKC material.
- Aria independently checks scope, hashes, dependency contracts, and reproducible tests; Babak/CTO reviews architecture, security and integration. Only authorized maintainer imports reviewed changes to ABI RUN via separate PR. No direct merge, deploy, paid API, or automatic workflow execution in pilot.
- First test: two synthetic, non-confidential output packages, verify path scope and SHA, reject changed cross-lane paths. No ABI/ABH edits. Do not equate folders, generated code or synthetic tests with real provider connectivity.
- Do not retire or rename the existing repository until historical branches and integration dependencies are inventoried and CEO confirms the migration.

## Current control status
See [CONTROL-STATUS.md](CONTROL-STATUS.md) for verified provider access, pilot receipts and blockers.
