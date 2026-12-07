# 11 Acceptance closure: adjudication record

Task: task-5z2-accept-final-v1

This record is the thin final adjudication for the two acceptance criteria
`acc-acceptance-core-1` and `acc-acceptance-core-2`. It cites
`test/execution-evidence/10-acc-clause-map.md` (the clause-to-artifact
cross-reference) for all verbatim quotes and does not re-quote that record
exhaustively. It adjudicates statically from the committed artifacts only.
No criterion is claimed passed, no unexecuted command output is presented as
executed, and no pre-existing evidence artifact is modified.

## acc-acceptance-core-1: element-by-element adjudication

The clause requires `owner_acceptance_recorded` to be a journaled event with
an applyEvent case and projection, validated fail-closed. Each element maps
to the `packages/factory-runtime/src/journal.ts` constructs listed in
`10-acc-clause-map.md` section (d), and each guard is exercised by the
acceptance test names quoted in section (a).

1. Journaled event kind.

   Element: the event kind in the `FactoryEvent` union, quoted in
   `10-acc-clause-map.md` (d) as the `owner_acceptance_recorded` member
   carrying `taskId`, `attemptId` and `revision`.

2. applyEvent case.

   Element: the dispatch case quoted in section (d), routing the event to
   `applyOwnerAcceptanceRecorded`.

3. Projection.

   Element: the `acceptances: Record<string, OwnerAcceptance>` field
   declaration in `FabricState` and the `state.acceptances[event.attemptId] =
   { ... }` projection at the end of `applyOwnerAcceptanceRecorded`, both
   quoted in section (d). The projection binds the recorded acceptance to the
   event's own task, attempt and revision.

4. Fail-closed binding to the current attempt and sealed candidate revision.

   Elements: the revision-binding guard quoted in section (d) that throws
   when the event revision does not equal the sealed candidate revision for
   the attempt, keyed by `event.attemptId` (the current-attempt fence).
   Proved by the test named in section (a):
   "owner acceptance is rejected when the revision is not the sealed candidate".

5. Rejection on unavailable or failed evidence.

   Element: the guard quoted in section (d) that throws when any recorded
   evidence for the same attempt has an outcome other than "passed".
   Proved by the test named in section (a):
   "owner acceptance is rejected on failed or unavailable evidence".

6. Rejection when any command-kind check lacks passed evidence bound to that
   revision.

   Elements: the `if (!check || check.kind !== "command") { continue; }`
   guard establishing the command-kind restriction and the `if (!passed)`
   guard that throws for a declared command check without passed evidence,
   both quoted in section (d). Proved by the test named in section (a):
   "owner acceptance is rejected when a declared command check lacks passed evidence".

Conclusion for acc-acceptance-core-1: every element of the clause is present
in `packages/factory-runtime/src/journal.ts` at the locations listed in the
cross-reference, and the three guards are covered by the three rejection test
names quoted in section (a). This is a static adjudication only. The
criterion carries proof kind `manual`, and no manual/owner acceptance proof
has been recorded on this revision, so acc-acceptance-core-1 is not marked
satisfied here.

## acc-acceptance-core-2: test-name to scenario adjudication

The clause has two portions: the new `acceptance.test.mjs` test coverage, and
the execution portion (package build producing `dist/` and the full package
test suite passing with results reported).

### Test coverage portion

The four test names quoted verbatim in `10-acc-clause-map.md` section (a),
all in `packages/factory-runtime/test/acceptance.test.mjs`, map to the
scenarios as follows:

1. "owner acceptance is rejected when the revision is not the sealed candidate"
   proves the wrong-revision rejection scenario: an acceptance event whose
   revision differs from the sealed candidate revision is rejected, and no
   acceptance is projected into `state.acceptances`.

2. "owner acceptance is rejected on failed or unavailable evidence" proves the
   failed-evidence and unavailable-evidence rejection scenarios: acceptance is
   refused while any evidence record for the attempt has a non-passed outcome.

3. "owner acceptance is rejected when a declared command check lacks passed
   evidence" proves the missing-command-check-evidence rejection scenario:
   acceptance is refused while any declared command-kind check of the task has
   no passed evidence on the attempt.

4. "owner acceptance is recorded when all command checks passed on the current
   candidate revision" proves the recorded-acceptance scenario: with all
   command checks passed on the current candidate revision, the acceptance is
   recorded and projected into `state.acceptances`, while the manual criterion
   contributes no evidence requirement.

This together establishes the first portion of the clause at the source level:
the required test file exists and its named tests target exactly the three
rejection scenarios and the recorded-acceptance scenario.

### Execution portion: pending owner-side execution

The second portion of the clause — the package build producing `dist/` and
the full package test suite, including unchanged pre-existing test files,
passing with results reported — remains pending owner-side execution. It is
not established here and is not claimed.

Per `10-acc-clause-map.md` section (c), `blocker.md` and `01-environment.md`
record that no build or suite execution has occurred in the generating
session: the restricted factory Worker session exposes only `read`, `ls`,
`write` and `edit` tools with no process-execution capability, and this run
has zero registered approved check IDs. The existing `03-build.md` and
`04-suite.md` artifacts therefore record the absence of a build or suite run.

Resolution path, per `10-acc-clause-map.md` section (e) and
`07-final-adjudication-handoff.md`: the owner runs the already-committed
command from the repository root:

```text
node packages/factory-runtime/test/execution-evidence/collect.mjs
```

That command regenerates `01-environment.md`, `02-toolchain.md`, `03-build.md`
and `04-suite.md` from real process output and exits non-zero on any stage
failure. Only after that execution and commit does the execution portion of
acc-acceptance-core-2 become adjudicable.

Conclusion for acc-acceptance-core-2: the test-coverage portion is proven at
the source level by the four named tests mapped above; the build-and-suite
execution portion remains pending owner-side execution of `collect.mjs` and
is claimed nowhere in this record. The criterion is not marked satisfied.

## Non-claims

- No acceptance criterion is marked passed or satisfied by this record.
- No build, test suite, Git or Node execution was performed while writing
  this record; nothing unexecuted is presented as executed.
- No pre-existing evidence artifact was modified; this record is the only new
  file, within `packages/factory-runtime/test/execution-evidence/`.
