# Kripl Factory

Status: implementation in progress; the first package is a domain foundation, not a runnable factory.

## Product boundaries

The shared shell is the existing green titlebar and matching left Explorer and right Agent/Factory headers. The right header contains only the two text mode choices, with a short moving green underline/wave and reduced-motion support. Sessions stays below it in Agent mode; Fabrics replaces Sessions in Factory mode. Projects stays below the mode-specific list. Agent and Factory have independent navigation, drafts, repositories and runtime identity; switching views never cancels work.

Factory left column: fixed, non-collapsible Agents and Changes sections. Agents has a plus action opening a compact flat creation menu (name, role, model, assignment, optional instructions). File rows open per-file diffs; no aggregate diff and no manual staging or commit duplication. Multiple worker revisions of a file remain distinguishable. The center is the objective, document references, task execution list/tree, verification and owner decisions, with a Director input at the bottom. It is not a combined transcript of model reasoning or inter-agent chatter. Individual sessions and task details are accessible on demand. Fabrics and Projects remain in the right column.

Use existing design tokens, thin separators, compact rows and text/icon actions. No decorative bubbles, giant buttons, gratuitous cards or duplicated labels, task counts or statuses. Hover/focus exposes supplementary details, never required actions or failures. Click opens content; right click opens relevant actions; plus creates. Use bounded subscriptions and lazy transcript/diff rendering.

## Runtime boundaries

The new @kripl/factory-runtime package depends only on @kripl/core and does not import Electron, React or Pi. The journal validates task graph additions and lifecycle events, fences stale attempts, binds evidence to revisions and refuses incomplete or unavailable checks. A task becomes dispatchable only after its dependencies are integrated. The journal remains a pure replayable domain component. FactorySqliteStore adds durable transactional storage using the built-in Node SQLite module, with schema version 1, WAL and FULL synchronization, parameterized statements and optimistic sequence checks. A bounded cache avoids replaying the complete journal on each command; a rollback invalidates the cache. Only trusted main-process services may use the store. Its inputs are trusted runtime events, not unvalidated model output. Evidence must eventually be generated and authenticated by trusted check/review adapters, not accepted from a worker.

The pool allocates capacity across explicitly configured model roles, capabilities and shared resource groups. Model availability must be established by the host. A pinned assignment waits rather than silently switching. Only existing loopback endpoints are allowed until explicit LAN policy and credential handling are implemented. The pool is not yet wired to actual inference requests. No cloud fallback.

Separate task worktrees, verified candidate revisions, independently generated proof results, fresh read-only judge sessions, and controlled integration are required before any agent can execute in the factory. Worktree isolation does not constitute a security sandbox. User checkout is never modified implicitly. No publication or automatic merge into main by default.

## Implementation stages

- [x] Domain contracts; event journal, graph validation, attempt fencing, candidate and integration evidence checks; basic capacity allocator.
- [x] Durable SQLite journal, initial schema migration, stale-writer rejection and token reservation/accounting.
- [x] Explicit interrupted-run recovery: pause, fail interrupted attempts, preserve uncertain reservations and prevent dispatch until reconciled.
- [ ] Host reconciliation: confirm process termination, inspect worktrees and integration intents, obtain authoritative usage or explicit owner reconciliation; wire recovery and storage into Electron.
- [ ] Worktree/snapshot host, permissions, trusted gate executor, manual approval evidence and integration transactions.
- [ ] Director planning adapter, role templates, validated structured output, bounded repair and actual worker/judge orchestration.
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
