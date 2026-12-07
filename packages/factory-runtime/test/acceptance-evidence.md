# Acceptance-chain evidence

This evidence file makes no build or test execution claim.

## packages/factory-runtime/test/acceptance.test.mjs

Test name — wrong-revision rejection:

```js
test("owner acceptance is rejected when the revision is not the sealed candidate", () => {
```

Test name — failed/unavailable-evidence rejection:

```js
test("owner acceptance is rejected on failed or unavailable evidence", () => {
```

Test name — missing passed command-check evidence:

```js
test("owner acceptance is rejected when a declared command check lacks passed evidence", () => {
```

Test name — successful recording when all command checks passed:

```js
test("owner acceptance is recorded when all command checks passed on the current candidate revision", () => {
```

## packages/factory-runtime/src/journal.ts

owner_acceptance_recorded event definition:

```ts
  | { kind: "owner_acceptance_recorded"; taskId: string; attemptId: string; revision: string }
```

applyEvent dispatch case:

```ts
    case "owner_acceptance_recorded":
      applyOwnerAcceptanceRecorded(next, event);
      break;
```

acceptances projection field in the fabric state type:

```ts
  acceptances: Record<string, OwnerAcceptance>;
```

acceptances projection initialization:

```ts
    acceptances: {},
```

acceptances projection update:

```ts
  state.acceptances[event.attemptId] = {
    taskId: task.node.id,
    attemptId: event.attemptId,
    revision: event.revision
  };
```

assertCurrentAttempt fencing call inside the acceptance case:

```ts
  assertCurrentAttempt(task, event.attemptId);
  const candidate = state.candidates[event.attemptId];
```

sealed-candidate revision equality check (event.revision vs the sealed candidate revision):

```ts
  if (!candidate || candidate.revision !== event.revision) {
    throw new FactoryJournalError(
      `owner acceptance revision does not match the sealed candidate for attempt "${event.attemptId}"`
    );
  }
```

fail-closed rejection when any evidence for the attempt is unavailable or failed:

```ts
  for (const record of state.evidence) {
    if (record.attemptId === event.attemptId && record.outcome !== "passed") {
      throw new FactoryJournalError(
        `evidence for check "${record.checkId}" on attempt "${event.attemptId}" is "${record.outcome}" and blocks acceptance`
      );
    }
  }
```

fail-closed rejection when any command-kind check in the task node lacks passed evidence bound to that exact revision:

```ts
  for (const checkId of task.node.checkIds) {
    const check = state.checks.find((definition) => definition.id === checkId);
    if (!check || check.kind !== "command") {
      continue;
    }
    const passed = state.evidence.some(
      (record) =>
        record.attemptId === event.attemptId &&
        record.checkId === checkId &&
        record.revision === event.revision &&
        record.outcome === "passed"
    );
    if (!passed) {
      throw new FactoryJournalError(
        `missing passed evidence for check "${checkId}" on attempt "${event.attemptId}"`
      );
    }
  }
```