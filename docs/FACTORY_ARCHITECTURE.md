# Kripl Factory

Status: implementation in progress; the first package is a domain foundation, not a runnable factory.

## Product boundaries

The shared shell is the existing green titlebar and matching left Explorer and right Agent/Factory headers. The right header contains only the two text mode choices, with a short moving green underline/wave and reduced-motion support. Sessions stays below it in Agent mode; Fabrics replaces Sessions in Factory mode. Projects stays below the mode-specific list. Agent and Factory have independent navigation, drafts, repositories and runtime identity; switching views never cancels work.

Factory left column: fixed, non-collapsible Agents and Changes sections. Agents has a plus action opening a compact flat creation menu (name, role, model, assignment, optional instructions). File rows open per-file diffs; no aggregate diff and no manual staging or commit duplication. Multiple worker revisions of a file remain distinguishable. The center is the objective, document references, task execution list/tree, verification and owner decisions, with a Director input at the bottom. It is not a combined transcript of model reasoning or inter-agent chatter. Individual sessions and task details are accessible on demand. Fabrics and Projects remain in the right column.

Use existing design tokens, thin separators, compact rows and text/icon actions. No decorative bubbles, giant buttons, gratuitous cards or duplicated labels, task counts or statuses. Hover/focus exposes supplementary details, never required actions or failures. Click opens content; right click opens relevant actions; plus creates. Use bounded subscriptions and lazy transcript/diff rendering.

## Runtime boundaries

The new @kripl/factory-runtime package depends only on @kripl/core and does not import Electron, React or Pi. The journal validates task graph additions and lifecycle events, fences stale attempts, binds evidence to revisions and refuses incomplete or unavailable checks. A task becomes dispatchable only after its dependencies are integrated. The journal remains a pure replayable domain component. FactorySqliteStore adds durable transactional storage using the built-in Node SQLite module, with schema version 2, WAL and FULL synchronization, parameterized statements and optimistic sequence checks. A bounded cache avoids replaying the complete journal on each command; a rollback invalidates the cache. Only trusted main-process services may use the store. Its inputs are trusted runtime events, not unvalidated model output. Evidence must eventually be generated and authenticated by trusted check/review adapters, not accepted from a worker.

The pool allocates capacity across explicitly configured model roles, capabilities and shared resource groups. Model availability must be established by the host. A pinned assignment waits rather than silently switching. Only existing loopback endpoints are allowed until explicit LAN policy and credential handling are implemented. The pool is not yet wired to actual inference requests. No cloud fallback.

The Git workspace host clones committed source into a private repository without shared object links or an origin remote; it creates detached attempt worktrees and seals candidates into commits. It rejects changed worker HEADs, edits outside the task scope, and symlink/submodule changes. Separate inspection worktrees can detect tracked or nonignored untracked mutations. Integration uses Git merge-tree to produce a new candidate revision without changing the result ref; conflicts leave that ref unchanged. Promotion requires verification evidence on the new revision and uses update-ref with the expected previous head. This is a low-level trusted-host API: host startup journal/ref reconciliation, read-only permission enforcement, worker termination and worktree recovery remain necessary before connecting real agents. Uncommitted source changes are intentionally excluded; failed and unfinished worktrees are retained rather than deleted automatically. Requires Git 2.38 or newer for merge-tree --write-tree. Worktree isolation does not constitute a security sandbox. User checkout is never modified implicitly. No publication or automatic merge into main by default.

## Implementation stages

- [x] Domain contracts; event journal, graph validation, attempt fencing, candidate and integration evidence checks; basic capacity allocator.
- [x] Durable SQLite journal, initial schema migration, stale-writer rejection and token reservation/accounting.
- [x] Explicit interrupted-run recovery: pause, fail interrupted attempts, preserve uncertain reservations and prevent dispatch until reconciled.
- [ ] Host reconciliation: confirm process termination, inspect worktrees and integration intents, obtain authoritative usage or explicit owner reconciliation; wire recovery and storage into Electron.
- [x] Private Git clone, separate attempt and inspection worktrees, candidate sealing, path-scoped per-file diffs, conflict-safe integration preparation and revision-bound CAS promotion.
- [x] Approved-command Gate: fresh inspections per check, bounded output and timeout, deduplicated check IDs, fail-closed evidence and mutation detection.
- [x] Durable integration intent and observed-ref reconciliation; schema v1-to-v2 migration.
- [ ] Host lifecycle, worktree reopen/cleanup, permission enforcement, descendant process supervision and manual approval evidence.
- [x] Versioned role instructions, strict plan/review JSON contracts, graph/scope/check-ID validation, generic fresh-session AgentRuntime turn executor.
- [x] Sequential coordinator: autonomous/plan-first/strict-plan initiation, bounded JSON repairs, worker dispatch, independent gate and judge, re-verification of integration, retry feedback, shared model lease and token reservation lifecycle.
- [ ] Real Pi host, role permission enforcement, dynamic plan edits, manual agent assignment and parallel execution.
- [ ] Model registry, shared inference admission with Agent, explicit LAN policy and provider capability verification.
- [ ] Document import, immutable content references, extraction and retrieval.
- [ ] Typed IPC and separate Factory workspace, shared shell, creation and configuration menus.
- [ ] Mocked end-to-end flows, Windows UI validation, real local model evaluation and regression testing.

Manual proof criteria currently remain held; the owner approval flow is intentionally not simulated. Draft approval, strict-plan revisions, cancellation of active processes and crash recovery orchestration require host services. The store's recovery entrypoint must only be invoked after the exclusive host has ensured previous workers are no longer executing. It does not kill processes, verify filesystem state or guess usage. Known overrun is recorded rather than discarded; new reservations stop when the budget is exhausted. An uncertain reservation blocks new work until settled from authoritative evidence. Reservation is a pre-dispatch accounting control, not a hard inference cutoff.

## References

- [Afactory architecture](https://github.com/PakhomovAlexander/afactory/blob/main/docs/architecture.md): typed pipeline, immutable evidence, bounded worker attempts.
- [Hivemill runner](https://github.com/volekerb/hivemill/blob/main/docs/option-b-runner.md): executor, deterministic gate and independent judge instead of a long agent hierarchy.
- [Rex](https://www.superlogical.com/updates/rex-available-to-everyone): session management and observability.
- [Git worktree](https://git-scm.com/docs/git-worktree): distinct working tree and index.

- [Node SQLite API](https://nodejs.org/download/release/v22.13.0/docs/api/sqlite.html): built-in database without another native dependency (experimental in Node 22).
- [SQLite transactions](https://www.sqlite.org/lang_transaction.html) and [WAL synchronization](https://www.sqlite.org/pragma.html#pragma_synchronous): transactional writer admission and durable commits.

- [Git merge-tree](https://git-scm.com/docs/git-merge-tree), [update-ref](https://git-scm.com/docs/git-update-ref), [clone](https://git-scm.com/docs/git-clone): separate integration preview, expected-head ref update, and independent object storage.

The Gate runner accepts only a host-defined registry of absolute executable paths and argument arrays; model output can refer to approved check IDs but cannot supply arbitrary commands. It runs each distinct check in an independent inspection checkout, uses a minimal inherited environment, and treats timeout, missing executable, excessive output, unknown check IDs, manual criteria or a dirty inspection as unavailable rather than passed. Nonzero process exit is failed. Raw process logs are not exposed yet. The gate is not a security sandbox: executing project tests is executing project code. Host confirmation, isolated process-tree supervision on Windows, immutable check authority and cleanup/recovery policy must be integrated before agents can dispatch these checks. Commands that need a shell must explicitly use an approved interpreter; no implicit shell execution.

The role templates and strict JSON parsers are independent of Pi. Plan output is treated as untrusted: unknown fields/check IDs, invalid paths, cycles, missing criteria and excessive attempt limits are rejected. Judge output cannot choose its own revision or identity. FactoryAgentTurnExecutor uses the existing AgentRuntime interface and waits for a running-to-ready transition plus a final assistant response. It requests a fresh session and role-specific access from its host, reports missing usage as unknown, fails closed on interaction or timeout and reports disposal errors. The host must enforce access and guarantee cancellation/termination (including descendants); the adapter itself is not a sandbox and is not wired to the desktop yet.

Integration promotion is now split by a durable SQLite intent: validate the task, evidence and previous journal head; persist intent; promote the Git ref with CAS; reconcile against the observed Git ref. The store rejects competing lifecycle mutations and reservations while an intent is pending. Reconciliation appends the integrated event only if the ref equals the intended revision, holds the task if it is still at the previous revision, or refuses an unexpected head. This API assumes an exclusive trusted host, not arbitrary concurrent direct Git writers. Startup must reopen the repository and read its actual ref before invoking reconciliation.

FactoryCoordinator connects the store, workspace, gate, model pool and generic AgentRuntime executor. It runs one task at a time under an exclusive host, waits for verified dependencies, preserves rejection feedback across bounded retries, and never claims integration without the observed ref. Plan-first waits for approval; strict-plan requires an owner plan. Unknown usage or termination blocks subsequent work, manual criteria stay held, and the coordinator does not silently continue after conflict or unavailable verification. The end-to-end test fixture uses actual temporary Git repositories and SQLite plus deterministic fake AgentRuntime sessions. No real Pi host, permissions routing, hard token cutoff, durable agent session mapping, or UI integration is implemented yet.
