# Adjudication record: Factory renderer criteria 24-27 (task-r5-final-v2)

This record adjudicates criteria 24-27 against the committed tree by static
inspection. It cites committed files only and claims no executed typecheck,
build or test results. It modifies no existing acceptance artifact, evidence
file, criterion or test, and weakens nothing.

## Resolution of the previously flagged conflict (criterion 24 wording vs implementation)

The prior flag that mode switching could conflict with "switching modes never
cancels or hides running work" is resolved by the committed mounted-hidden
implementation, which is exactly what FACTORY_ARCHITECTURE.md prescribes
("the Agent workspace remains mounted when hidden"):

- `apps/desktop/src/renderer/src/App.tsx` renders every pane unconditionally
  inside `mode-pane` wrappers and toggles only a class: the Factory column
  (`FactoryColumn`), the Agent sidebar (`WorkspaceSidebar`), the Agent center
  (`WorkspaceTabs` + conversation/composer or `WorkspaceContent`) each get
  `className={"mode-pane" + (mode === ... ? "" : " mode-hidden")}`, and the
  right rail keeps the Sessions card and the Fabrics card (`FabricsPanel` +
  `FactorySessionView`) mounted side by side under one `ModeSwitch`. The main
  column also always mounts `FactoryCenter` in its own `mode-pane`.
- `apps/desktop/src/renderer/src/styles.css` defines `.mode-pane { display:
  contents; }` and `.mode-hidden { display: none; }` — hiding is pure CSS
  visibility; no pane is ever unmounted by a mode change, so renderer state
  (transcripts, drafts, selections) and running work survive switching, and
  Pi agent execution lives in the main process regardless.

## Resolution of the prior test-gate failure (criterion-18 walkthrough expectation)

The repaired expectation lives in `apps/desktop/test/factory-host-surface-walkthrough.test.mjs`
(`FACTORY_CHANNELS`, the repaired criterion-18 test): it deep-equals the
`kripl:factory-*` channel set extracted from
`apps/desktop/src/preload/index.ts` and `apps/desktop/src/main/index.ts`
against the committed 24-entry list (including
`kripl:factory-propose-owner-plan-revision`, `kripl:factory-upsert-worker`,
`kripl:factory-assign-worker`, `kripl:factory-runs`, `kripl:factory-checks`,
`kripl:factory-documents`, `kripl:factory-candidates`,
`kripl:factory-candidate-diff`, `kripl:factory-activity`,
`kripl:factory-owner-decisions`). Both committed IPC tables contain exactly
these 24 factory channels and no others, so the test expectation matches the
current tree. The criterion-18 name template in
`apps/desktop/verify-owner-proof.mjs` is character-identical to the committed
`test(...)` name. The "fourteen channels" statement in the earlier
`apps/desktop/src/main/factory-host/owner-criteria-18-23-adjudication.md`
described the tree of that task and is superseded by the repaired expectation;
that file is not modified here.

## Criterion 24 — independent navigation/drafts, mode switch never cancels work, Agent workspace intact

- Mounted-hidden switching: `apps/desktop/src/renderer/src/App.tsx`
  (`mode-pane`/`mode-hidden` panes for `FactoryColumn`, `WorkspaceSidebar`,
  Agent conversation/`WorkspaceContent`, `FactoryCenter`, Sessions card,
  Fabrics card) plus `apps/desktop/src/renderer/src/styles.css`
  (`.mode-pane`, `.mode-hidden`) as detailed above.
- Independent navigation state: mode is persisted as `kripl.workspaceMode`
  and the fabric selection as `kripl.factory.selectedRun` in `App.tsx`,
  separate from the Agent workspace bindings (`kripl.lastBindings`);
  `FabricsPanel.tsx` lists runs including drafts (`run.draft` in `runMeta`),
  so Agent sessions and Fabrics are independent lists with independent
  selections under the shared `ModeSwitch`
  (`apps/desktop/src/renderer/src/factory/ModeSwitch.tsx`).
- The Agent workspace subtree is never conditionally unmounted anywhere in
  `App.tsx`; switching views only flips CSS visibility.

## Criterion 25 — owner acceptance, crash recovery and plan-revision prompts driven by real main-process state

- All prompt data arrives via typed IPC only: `FactoryCenter.refresh` in
  `apps/desktop/src/renderer/src/factory/FactoryCenter.tsx` calls
  `factoryOwnerDecisions`, `factoryExecutionActivity` and
  `factoryRecoveryStatus`; the renderer keeps no local model of run state.
- The "Owner decisions" section renders only when
  `decisions.pendingPlanRevision !== null`,
  `decisions.acceptanceHoldTasks.length > 0` or
  `decisions.uncertainReservations.length > 0` (`hasOwnerPrompts`), and the
  "Crash recovery" section only when `recovery.interruptedRuns.length > 0`.
  These snapshots come from `FactoryHostService.getOwnerDecisions` and
  `scanInterruptedRuns` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts` over the
  durable store and `FactoryStartupRecovery.scan`
  (`apps/desktop/src/main/factory-host/startup-recovery.ts`).
- Actions route through the existing typed commands only, each fenced with
  `runId`/`executionId`/`expectedSequence` by `FactoryCenter.runCommand`:
  `factoryAcceptTask` (acceptance hold), `factoryAcceptPlanRevision`
  (plan revision, which only exists after a `replan_proposed` event is
  journaled), `factoryRecoverRun` (interrupted or quarantined runs only;
  the host refuses otherwise). Handlers validate inputs in
  `apps/desktop/src/main/index.ts` before reaching the host service.
- No fabricated status or telemetry: execution meta derives from
  `FactoryExecutionActivity`, whose turn records are appended only by
  `PiAgentTurnHost.runTurn` around a real `PiFactoryAgentHost.runTurn`
  invocation in `apps/desktop/src/main/factory-host/factory-host-service.ts`;
  unknown values render as absent, never synthesized. The full chain is
  already adjudicated in `apps/desktop/src/main/factory-host/center-view-plan-revision-adjudication.md`
  (criteria 8r4a/8r4b), which this record does not modify.

## Criterion 26 — session view shows actual model, role, phase and context/resource consumption

- `apps/desktop/src/renderer/src/factory/FactorySessionView.tsx` consumes
  `FactoryExecutionActivity` via a bounded 3 s polling loop
  (`SESSION_POLL_MS`, with `cancelled` cleanup), and renders per turn:
  `role`, `modelId`, `phase` (`running | completed | failed`), the context
  fill from `contextFillOf` over `turn.contextTokens` / `turn.contextWindow`
  and `turn.usedTokens`, plus reservation rows
  (`reservedTokens`/`usedTokens`/`status`) and totals. Missing values render
  as "context unknown" / "tokens unknown" / "context window not reported by
  the host", never as invented numbers. Expanded per-session detail is lazy
  (`expandedKey`); file diffs use the shared lazy `DiffContent` in
  `FactoryColumn.tsx` fetched per selection.
- The recorded values originate from real Pi turn usage:
  `PiAgentTurnHost.runTurn` in
  `apps/desktop/src/main/factory-host/factory-host-service.ts` sets
  `usedTokens` from `usage.inputTokens + usage.outputTokens` and
  `contextTokens` from `usage.contextTokens` of the `FactoryAgentTurnUsage`
  returned by `PiFactoryAgentHost`; `collectUsage` in
  `packages/pi-adapter/src/factory-agent-host.ts` fills that usage from
  `message.usage.input/output` observed on real Pi `message_end` events over
  the RPC subscription. `contextWindow` is validated (positive finite) in
  the `FactoryHostService` constructor. The renderer contract
  `FactoryTurnActivity` in
  `apps/desktop/src/renderer/src/factory/factory-ipc.ts` mirrors the host
  interface one-for-one.

## Criterion 27 — minimal, token-consistent interface

- `apps/desktop/src/renderer/src/styles.css` declares the single `:root`
  design-token set; every factory renderer rule inspected
  (`.mode-switch*`, `.factory-session-*`, `.factory-prompt-row`,
  `.factory-task-*`, `.factory-director*`, `.fabric-*`, `.factory-*-editor`)
  is expressed purely with `var(--…)` tokens and shared compact controls
  (`.icon-button`, `.secondary-button`, `.send-button`, `.eyebrow`,
  `.sidebar-note`), with thin separators and compact rows and no decorative
  bubbles or duplicated labels in the inspected factory components
  (`App.tsx`, `ModeSwitch.tsx`, `FabricsPanel.tsx`, `FactoryColumn.tsx`,
  `FactoryCenter.tsx`, `FactorySessionView.tsx`, `FactoryWorkerEditor.tsx`).
- The mode switch implements the prescribed text-only choice with the moving
  green underline/wave (`.mode-switch-indicator`,
  `@keyframes mode-switch-wave`) and a `prefers-reduced-motion` fallback,
  matching FACTORY_ARCHITECTURE.md.
- Explicitly not claimed here: `npm run typecheck`, `npm run build` and
  `npm test` were not executed as part of producing this record. They are
  owner-side manual verification steps for criterion 27 and for gate health;
  the owner runs them (e.g. via `node apps/desktop/verify-owner-proof.mjs`,
  whose steps are `npm run build:packages`, desktop `typecheck`, `build` and
  `test`) and the pass/fail outcome is established solely by that execution.

## Decision

ACCEPT at the source level: criteria 24-27 each map to specific committed
artifacts cited above; the previously flagged criterion-24 conflict is
resolved by the mounted-hidden implementation and the prior test-gate failure
by the repaired criterion-18 walkthrough expectation, both consistent with
the committed tree. All four criteria remain manual proof criteria.

## Limitations

- Static adjudication only; no tests, typecheck or build were run and none is
  claimed.
- `contextWindow` is not configured by the current desktop lifecycle
  (`apps/desktop/src/main/factory-host/lifecycle.ts` constructs
  `FactoryHostService` without it), so context fill renders as unknown until
  a host supplies it; this is rendered honestly, not fabricated, and flagged
  here rather than silently resolved.