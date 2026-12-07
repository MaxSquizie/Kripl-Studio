# Owner-side proof template for criteria 18-23 (fill-in, unexecuted)

Status at commit time: NOT EXECUTED. No command has been run for this
record and no criterion 18-23 result is claimed, passed or implied. Every
fill-in block below is intentionally empty.

## Single owner-side command

Run this one command from the repository root:

```text
node apps/desktop/verify-owner-proof.mjs
```

The runner is a plain Node script for the owner; it is never executed by
the factory. It runs the committed `@kripl/desktop` workspace `typecheck`,
`build` and `test` scripts (the root `build:packages` step first, because
the walkthrough tests import the built `@kripl/*` package outputs), prints
all command output verbatim without summarizing, then prints a
per-criterion evidence block for criteria 18-23 mapping each criterion to
the producing command result and the named walkthrough test. It exits
non-zero if any step fails or if any criterion 18-23 test line is not
found in the test output.

Copy the verbatim output produced by your run into the corresponding
block below. Do not edit, trim or paraphrase it.

---

## criterion-18

Named test: `criterion-18: typed factory IPC surface accepts only bounded enumerated commands, exposes no arbitrary command, path import or credentials, and renderer isolation options stay unchanged`
(`apps/desktop/test/factory-host-surface-walkthrough.test.mjs`)

Verbatim captured output (paste the full runner output here):

```text
```

Owner-side result (pass/fail, observed): ____________________

Date, owner: ____________________

---

## criterion-19

Named test: `criterion-19: fenced execution control fences stale ids, holds pause and stop to task boundaries and quarantines unconfirmed termination`
(`apps/desktop/test/factory-host-control-walkthrough.test.mjs`)

Verbatim captured output (paste the full runner output here):

```text
```

Owner-side result (pass/fail, observed): ____________________

Date, owner: ____________________

---

## criterion-20

Named test: `criterion-20: startup recovery reports interrupted runs, reconciles worktrees and integration intents and refuses dispatch until reconciliation completes`
(`apps/desktop/test/factory-host-control-walkthrough.test.mjs`)

Verbatim captured output (paste the full runner output here):

```text
```

Owner-side result (pass/fail, observed): ____________________

Date, owner: ____________________

---

## criterion-21

Named test: `criterion-21: owner-approved check registration requires native selection and full-invocation confirmation, fails closed on native-approval or policy denial and never executes model-supplied command text`
(`apps/desktop/test/factory-host-surface-walkthrough.test.mjs`)

Verbatim captured output (paste the full runner output here):

```text
```

Owner-side result (pass/fail, observed): ____________________

Date, owner: ____________________

---

## criterion-22

Named test: `criterion-22: handoff of an integrated candidate requires explicit owner confirmation, is path-scoped and never implicitly modifies the user checkout, merges to main or publishes`
(`apps/desktop/test/factory-host-surface-walkthrough.test.mjs`)

Verbatim captured output (paste the full runner output here):

```text
```

Owner-side result (pass/fail, observed): ____________________

Date, owner: ____________________

---

## criterion-23

Named test: `criterion-23: ordinary Agent start and send stay serialized through the shared admission and are unchanged alongside Factory inference`
(`apps/desktop/test/factory-host-surface-walkthrough.test.mjs`)

Verbatim captured output (paste the full runner output here):

```text
```

Owner-side result (pass/fail, observed): ____________________

Date, owner: ____________________