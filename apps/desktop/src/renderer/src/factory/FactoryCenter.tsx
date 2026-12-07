import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  FactoryApprovedCheckRecord,
  FactoryDocumentListing,
  FactoryExecutionActivity,
  FactoryExecutionCommand,
  FactoryOwnerDecisionSnapshot,
  FactoryPlanningMode,
  FactoryRecoveryScan,
  FactoryRunSnapshot,
  FactoryTaskSnapshot
} from "./factory-ipc";

const FACTORY_POLL_MS = 3_000;
const MAX_TASK_ATTEMPTS = 10;
const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const PLANNING_MODES: readonly FactoryPlanningMode[] = ["autonomous", "plan-first", "strict-plan"];
const DIRECTOR_COMMAND_HINT =
  "run [steps] · step [task] · retry <task> · pause · resume · stop · accept <task> · plan <autonomous|plan-first|strict-plan>";

type DirectorAction =
  | { kind: "run"; stepBound: number | undefined }
  | { kind: "step"; taskId: string | undefined }
  | { kind: "retry"; taskId: string }
  | { kind: "control"; request: "pause" | "resume" | "stop" }
  | { kind: "accept"; taskId: string }
  | { kind: "plan"; mode: FactoryPlanningMode };

interface TaskEditorDraft {
  id: string;
  title: string;
  instruction: string;
  writeScope: string;
  dependsOn: string;
  checkIds: string;
  maxAttempts: string;
}

interface ParsedTaskDraft {
  id: string;
  title: string;
  instruction: string;
  writeScope: string[];
  dependsOn: string[];
  checkIds: string[];
  maxAttempts: number;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function splitList(value: string): string[] {
  return [...new Set(value.split(/[,\n]/).map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
}

function parsePositiveInt(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function parseDirectorCommand(text: string): DirectorAction {
  const [head = "", ...rest] = text.trim().split(/\s+/);
  switch (head.toLowerCase()) {
    case "run": {
      if (rest.length > 1) {
        throw new Error('run accepts at most one step bound');
      }
      const [stepBound] = rest;
      return {
        kind: "run",
        stepBound:
          stepBound === undefined ? undefined : parsePositiveInt(stepBound, "step bound")
      };
    }
    case "step": {
      if (rest.length > 1) {
        throw new Error("step accepts at most one task id");
      }
      const [taskId] = rest;
      return { kind: "step", taskId };
    }
    case "retry": {
      const [taskId] = rest;
      if (rest.length !== 1 || taskId === undefined) {
        throw new Error("retry requires exactly one task id");
      }
      return { kind: "retry", taskId };
    }
    case "pause":
    case "resume":
    case "stop": {
      if (rest.length > 0) {
        throw new Error(`${head} does not take arguments`);
      }
      return { kind: "control", request: head.toLowerCase() as "pause" | "resume" | "stop" };
    }
    case "accept": {
      const [taskId] = rest;
      if (rest.length !== 1 || taskId === undefined) {
        throw new Error("accept requires exactly one task id");
      }
      return { kind: "accept", taskId };
    }
    case "plan": {
      const [mode] = rest;
      if (mode === undefined || !PLANNING_MODES.includes(mode as FactoryPlanningMode)) {
        throw new Error(`plan requires one mode: ${PLANNING_MODES.join(", ")}`);
      }
      return { kind: "plan", mode: mode as FactoryPlanningMode };
    }
    default:
      throw new Error(`unknown director command "${head}"; available: ${DIRECTOR_COMMAND_HINT}`);
  }
}

function parseTaskDraft(draft: TaskEditorDraft, knownTaskIds: string[]): ParsedTaskDraft {
  const id = draft.id.trim();
  if (!IDENTIFIER_PATTERN.test(id)) {
    throw new Error("task id must match ^[a-z0-9][a-z0-9._-]*$");
  }
  if (knownTaskIds.includes(id)) {
    throw new Error(`task id "${id}" is already used in this run`);
  }
  const title = draft.title.trim();
  if (title.length === 0) {
    throw new Error("task title is required");
  }
  const instruction = draft.instruction.trim();
  if (instruction.length === 0) {
    throw new Error("task instruction is required");
  }
  const writeScope = splitList(draft.writeScope);
  if (writeScope.length === 0) {
    throw new Error("write scope requires at least one repository-relative path");
  }
  const dependsOn = splitList(draft.dependsOn);
  for (const dependency of dependsOn) {
    if (!knownTaskIds.includes(dependency)) {
      throw new Error(`dependsOn references unknown task "${dependency}"`);
    }
  }
  const maxAttempts = Number(draft.maxAttempts.trim());
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_TASK_ATTEMPTS) {
    throw new Error(`max attempts must be an integer between 1 and ${MAX_TASK_ATTEMPTS}`);
  }
  return {
    id,
    title,
    instruction,
    writeScope,
    dependsOn,
    checkIds: splitList(draft.checkIds),
    maxAttempts
  };
}

function taskIsEditable(task: FactoryTaskSnapshot): boolean {
  return task.status === "queued" && task.attemptCount === 0 && task.currentAttemptId === null;
}

interface FactoryTaskEditorProps {
  task: FactoryTaskSnapshot | null;
  knownTaskIds: string[];
  busy: boolean;
  onClose(): void;
  onSubmit(task: ParsedTaskDraft): void;
}

function FactoryTaskEditor({ task, knownTaskIds, busy, onClose, onSubmit }: FactoryTaskEditorProps) {
  const [draft, setDraft] = useState<TaskEditorDraft>({
    id: task?.id ?? "",
    title: task?.title ?? "",
    instruction: task?.instruction ?? "",
    writeScope: (task?.writeScope ?? []).join("\n"),
    dependsOn: (task?.dependsOn ?? []).join(", "),
    checkIds: (task?.checkIds ?? []).join(", "),
    maxAttempts: String(task?.maxAttempts ?? 3)
  });
  const [editorError, setEditorError] = useState("");

  const change = (patch: Partial<TaskEditorDraft>): void => {
    setDraft((current) => ({ ...current, ...patch }));
  };

  const submit = (): void => {
    try {
      onSubmit(parseTaskDraft(draft, knownTaskIds));
    } catch (caught) {
      setEditorError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <div className="factory-center-editor">
      <div className="factory-editor-grid">
        <label className="factory-editor-field">
          <span>Task id</span>
          <input
            value={draft.id}
            disabled={task !== null}
            placeholder="task-1"
            onChange={(event) => change({ id: event.target.value })}
          />
        </label>
        <label className="factory-editor-field">
          <span>Max attempts</span>
          <input
            value={draft.maxAttempts}
            onChange={(event) => change({ maxAttempts: event.target.value })}
          />
        </label>
      </div>
      <label className="factory-editor-field">
        <span>Title</span>
        <input value={draft.title} onChange={(event) => change({ title: event.target.value })} />
      </label>
      <label className="factory-editor-field">
        <span>Instruction</span>
        <textarea
          value={draft.instruction}
          onChange={(event) => change({ instruction: event.target.value })}
        />
      </label>
      <label className="factory-editor-field">
        <span>Write scope (one path per line)</span>
        <textarea
          value={draft.writeScope}
          onChange={(event) => change({ writeScope: event.target.value })}
        />
      </label>
      <div className="factory-editor-grid">
        <label className="factory-editor-field">
          <span>Depends on (comma-separated ids)</span>
          <input
            value={draft.dependsOn}
            onChange={(event) => change({ dependsOn: event.target.value })}
          />
        </label>
        <label className="factory-editor-field">
          <span>Checks (comma-separated ids)</span>
          <input
            value={draft.checkIds}
            onChange={(event) => change({ checkIds: event.target.value })}
          />
        </label>
      </div>
      {editorError && <p className="factory-center-editor-error">{editorError}</p>}
      <div className="factory-editor-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={submit}
        >
          {task === null ? "Submit plan task" : "Propose revision"}
        </button>
      </div>
    </div>
  );
}

interface FactoryCheckEditorProps {
  busy: boolean;
  onClose(): void;
  onSubmit(request: {
    checkId: string;
    argv: string[];
    description: string;
    timeoutMs: number;
  }): void;
}

function FactoryCheckEditor({ busy, onClose, onSubmit }: FactoryCheckEditorProps) {
  const [checkId, setCheckId] = useState("");
  const [executable, setExecutable] = useState("");
  const [args, setArgs] = useState("");
  const [description, setDescription] = useState("");
  const [timeoutMs, setTimeoutMs] = useState("60000");
  const [editorError, setEditorError] = useState("");

  const submit = (): void => {
    const id = checkId.trim();
    if (!IDENTIFIER_PATTERN.test(id)) {
      setEditorError("check id must match ^[a-z0-9][a-z0-9._-]*$");
      return;
    }
    const program = executable.trim();
    if (program.length === 0) {
      setEditorError("the check executable path is required");
      return;
    }
    const text = description.trim();
    if (text.length === 0) {
      setEditorError("the check description is required");
      return;
    }
    try {
      onSubmit({
        checkId: id,
        argv: [program, ...args.trim().split(/\s+/).filter((entry) => entry.length > 0)],
        description: text,
        timeoutMs: parsePositiveInt(timeoutMs.trim(), "timeoutMs")
      });
    } catch (caught) {
      setEditorError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <div className="factory-center-editor">
      <div className="factory-editor-grid">
        <label className="factory-editor-field">
          <span>Check id</span>
          <input value={checkId} placeholder="gate-unit" onChange={(event) => setCheckId(event.target.value)} />
        </label>
        <label className="factory-editor-field">
          <span>Timeout (ms)</span>
          <input value={timeoutMs} onChange={(event) => setTimeoutMs(event.target.value)} />
        </label>
      </div>
      <label className="factory-editor-field">
        <span>Executable (absolute path)</span>
        <input
          value={executable}
          placeholder="C:\\tools\\verify.cmd"
          onChange={(event) => setExecutable(event.target.value)}
        />
      </label>
      <label className="factory-editor-field">
        <span>Arguments (space-separated)</span>
        <input value={args} onChange={(event) => setArgs(event.target.value)} />
      </label>
      <label className="factory-editor-field">
        <span>Description</span>
        <textarea value={description} onChange={(event) => setDescription(event.target.value)} />
      </label>
      <p className="factory-center-editor-hint">
        Approval opens a native executable picker and a full-invocation confirmation; the picked
        executable must match the path above or the approval fails closed.
      </p>
      {editorError && <p className="factory-center-editor-error">{editorError}</p>}
      <div className="factory-editor-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="secondary-button" disabled={busy} onClick={submit}>
          Register check
        </button>
      </div>
    </div>
  );
}

interface FactoryCenterProps {
  runId: string | null;
}

export function FactoryCenter({ runId }: FactoryCenterProps) {
  const [runs, setRuns] = useState<FactoryRunSnapshot[]>([]);
  const [documents, setDocuments] = useState<FactoryDocumentListing[]>([]);
  const [checks, setChecks] = useState<FactoryApprovedCheckRecord[]>([]);
  const [decisions, setDecisions] = useState<FactoryOwnerDecisionSnapshot | null>(null);
  const [activity, setActivity] = useState<FactoryExecutionActivity | null>(null);
  const [recovery, setRecovery] = useState<FactoryRecoveryScan | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [command, setCommand] = useState("");
  const [taskEditor, setTaskEditor] = useState<{ taskId: string | null } | null>(null);
  const [checkEditorOpen, setCheckEditorOpen] = useState(false);

  const run = useMemo(
    () => runs.find((candidate) => candidate.id === runId) ?? null,
    [runs, runId]
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (runId === null) {
      setRuns([]);
      setDocuments([]);
      setChecks([]);
      setDecisions(null);
      setActivity(null);
      return;
    }
    try {
      const [nextRuns, nextDocuments, nextChecks, nextDecisions, nextActivity, nextRecovery] =
        await Promise.all([
          window.kripl.factoryListRuns(),
          window.kripl.factoryListDocuments(runId),
          window.kripl.factoryListApprovedChecks(runId),
          window.kripl.factoryOwnerDecisions(runId),
          window.kripl.factoryExecutionActivity(runId),
          window.kripl.factoryRecoveryStatus()
        ]);
      setRuns(nextRuns);
      setDocuments(nextDocuments);
      setChecks(nextChecks);
      setDecisions(nextDecisions);
      setActivity(nextActivity);
      setRecovery(nextRecovery);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [runId]);

  useEffect(() => {
    setTaskEditor(null);
    setCheckEditorOpen(false);
    setCommand("");
    void refresh();
    const timer = window.setInterval(() => void refresh(), FACTORY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const runCommand = useCallback(
    async (
      key: string,
      action: (ref: FactoryExecutionCommand) => Promise<string>
    ): Promise<boolean> => {
      if (runId === null) return false;
      setBusy(key);
      try {
        const nextRuns = await window.kripl.factoryListRuns();
        const current = nextRuns.find((candidate) => candidate.id === runId);
        if (current === undefined) {
          throw new Error(`run "${runId}" is no longer listed`);
        }
        const nextActivity = await window.kripl.factoryExecutionActivity(runId);
        let executionId = nextActivity.executionId;
        let ownedExecution = false;
        if (executionId === null) {
          const started = await window.kripl.factoryStartExecution(runId);
          executionId = started.executionId;
          ownedExecution = true;
        }
        try {
          setNote(await action({ runId, executionId, expectedSequence: current.sequence }));
          setError("");
        } finally {
          if (ownedExecution) {
            await window.kripl.factoryEndExecution(executionId);
          }
        }
        await refresh();
        return true;
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
        return false;
      } finally {
        setBusy(null);
      }
    },
    [refresh, runId]
  );

  const sendDirectorCommand = useCallback((): void => {
    const text = command.trim();
    if (text.length === 0 || busy !== null || runId === null) return;
    let action: DirectorAction;
    try {
      action = parseDirectorCommand(text);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    void runCommand("composer", async (ref) => {
      switch (action.kind) {
        case "run": {
          const result =
            action.stepBound === undefined
              ? await window.kripl.factoryRun(ref)
              : await window.kripl.factoryRun({ ...ref, stepBound: action.stepBound });
          return `run stopped (${result.stopReason}) after ${result.stepsExecuted} step(s)`;
        }
        case "step": {
          const result =
            action.taskId === undefined
              ? await window.kripl.factoryStep(ref)
              : await window.kripl.factoryStep({ ...ref, taskId: action.taskId });
          return `task "${result.taskId}" reached phase ${result.phase} (${result.taskStatus})`;
        }
        case "retry": {
          const result = await window.kripl.factoryRetry({ ...ref, taskId: action.taskId });
          return `retry of task "${result.taskId}" reached phase ${result.phase} (${result.taskStatus})`;
        }
        case "control": {
          const snapshot = await window.kripl.factoryControl({ ...ref, request: action.request });
          return `execution ${snapshot.state}${snapshot.quarantined ? " (quarantined)" : ""}`;
        }
        case "accept": {
          const result = await window.kripl.factoryAcceptTask({ ...ref, taskId: action.taskId });
          return `task "${result.taskId}" accepted at revision ${result.revision}`;
        }
        case "plan": {
          const initiation = await window.kripl.factoryPlan({ ...ref, mode: action.mode });
          return `planning initiated in ${initiation.mode} mode`;
        }
      }
    }).then((ok) => {
      if (ok) setCommand("");
    });
  }, [busy, command, runCommand, runId]);

  const submitTaskEditor = useCallback(
    (task: ParsedTaskDraft): void => {
      if (run === null) return;
      const plan = {
        role: "director",
        tasks: [
          {
            id: task.id,
            title: task.title,
            instruction: task.instruction,
            writeScope: task.writeScope,
            dependsOn: task.dependsOn,
            checkIds: task.checkIds,
            maxAttempts: task.maxAttempts
          }
        ]
      };
      const firstSubmission = run.tasks.length === 0;
      void runCommand("task-editor", async (ref) => {
        if (firstSubmission) {
          const result = await window.kripl.factorySubmitOwnerPlan({ ...ref, plan });
          return `plan submitted for task(s): ${result.taskIds.join(", ")}`;
        }
        const result = await window.kripl.factoryProposeOwnerPlanRevision({ ...ref, plan });
        return `plan revision proposed for task(s): ${result.taskIds.join(", ")}`;
      }).then((ok) => {
        if (ok) setTaskEditor(null);
      });
    },
    [run, runCommand]
  );

  const registerCheck = useCallback(
    (request: { checkId: string; argv: string[]; description: string; timeoutMs: number }): void => {
      void runCommand("check-editor", async (ref) => {
        const result = await window.kripl.factoryRegisterCheck({ ...ref, ...request });
        return `check "${result.check.id}" approved at ${new Date(result.approvedAt).toLocaleString()}`;
      }).then((ok) => {
        if (ok) setCheckEditorOpen(false);
      });
    },
    [runCommand]
  );

  const acceptTask = useCallback(
    (taskId: string): void => {
      void runCommand(`accept:${taskId}`, async (ref) => {
        const result = await window.kripl.factoryAcceptTask({ ...ref, taskId });
        return `task "${result.taskId}" accepted at revision ${result.revision}`;
      });
    },
    [runCommand]
  );

  const acceptPlanRevision = useCallback((): void => {
    void runCommand("accept-revision", async (ref) => {
      const result = await window.kripl.factoryAcceptPlanRevision(ref);
      return `plan revision accepted for task(s): ${result.acceptedTaskIds.join(", ")}`;
    });
  }, [runCommand]);

  const recoverRun = useCallback(
    (targetRunId: string): void => {
      setBusy(`recover:${targetRunId}`);
      void window.kripl
        .factoryRecoverRun(targetRunId)
        .then((result) => {
          if (result.blockers.length > 0) {
            setError(`recovery of run "${targetRunId}" is blocked: ${result.blockers.join("; ")}`);
          } else {
            setNote(`run "${targetRunId}" recovered`);
            setError("");
          }
          return refresh();
        })
        .catch((caught: unknown) => {
          setError(caught instanceof Error ? caught.message : String(caught));
        })
        .finally(() => setBusy(null));
    },
    [refresh]
  );

  const taskRows = useMemo(() => {
    if (run === null) return [];
    const byId = new Map(run.tasks.map((task) => [task.id, task]));
    const depthOf = (taskId: string, seen: ReadonlySet<string>): number => {
      if (seen.has(taskId)) return 0;
      const task = byId.get(taskId);
      if (task === undefined) return 0;
      let depth = 0;
      for (const dependency of task.dependsOn) {
        if (!byId.has(dependency)) continue;
        depth = Math.max(depth, depthOf(dependency, new Set([...seen, taskId])) + 1);
      }
      return depth;
    };
    return run.tasks.map((task) => ({ task, depth: depthOf(task.id, new Set()) }));
  }, [run]);

  const editingTask =
    taskEditor === null || taskEditor.taskId === null
      ? null
      : run?.tasks.find((task) => task.id === taskEditor.taskId) ?? null;
  const heldTaskIds = new Set((decisions?.acceptanceHoldTasks ?? []).map((hold) => hold.taskId));
  const hasOwnerPrompts =
    decisions !== null &&
    (decisions.pendingPlanRevision !== null ||
      decisions.acceptanceHoldTasks.length > 0 ||
      decisions.uncertainReservations.length > 0);

  return (
    <section className="factory-center">
      <div className="factory-center-body">
        {run === null ? (
          <p className="factory-empty-note">
            {error !== ""
              ? error
              : runId === null
                ? "Create or select a fabric in the panel on the left."
                : "Loading the selected fabric…"}
          </p>
        ) : (
          <>
            <section className="factory-center-section">
              <span className="eyebrow">Objective</span>
              <p className="factory-objective">{run.objective}</p>
              <div className="factory-section-heading">
                <span className="eyebrow">Documents</span>
                <span className="factory-run-meta">
                  {run.name} · sequence {run.sequence}
                  {run.planned ? " · planned" : " · unplanned"}
                  {activity?.control === "paused" ? " · paused" : ""}
                  {run.tokenOverrun > 0 ? ` · overrun ${run.tokenOverrun}` : ""}
                </span>
              </div>
              {documents.length === 0 ? (
                <p className="factory-empty-note">No documents imported for this run yet.</p>
              ) : (
                <div className="factory-center-rows">
                  {documents.map((document: FactoryDocumentListing) => (
                    <div key={document.id} className="factory-doc-row">
                      <span className="factory-doc-name" title={`${document.id} · ${document.digest}`}>
                        {document.name}
                      </span>
                      <span className="factory-doc-meta">
                        {document.role} · {document.format} ·{" "}
                        {formatBytes(document.byteLength)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {hasOwnerPrompts && decisions !== null && (
              <section className="factory-center-section">
                <span className="eyebrow">Owner decisions</span>
                <div className="factory-center-rows">
                  {decisions.pendingPlanRevision !== null && (
                    <div className="factory-prompt-row">
                      <span>
                        Plan revision pending for task(s):{" "}
                        {decisions.pendingPlanRevision.taskIds.join(", ")}
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={busy !== null}
                        onClick={acceptPlanRevision}
                      >
                        Accept revision
                      </button>
                    </div>
                  )}
                  {decisions.acceptanceHoldTasks.map((hold) => (
                    <div key={hold.taskId} className="factory-prompt-row">
                      <span>
                        acceptance hold on task &quot;{hold.taskId}&quot; (revision{" "}
                        {hold.revision})
                        {hold.manualCheckIds.length > 0
                          ? ` · manual checks: ${hold.manualCheckIds.join(", ")}`
                          : ""}
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={busy !== null}
                        onClick={() => acceptTask(hold.taskId)}
                      >
                        Accept task
                      </button>
                    </div>
                  ))}
                  {decisions.uncertainReservations.map((reservation) => (
                    <div key={reservation.attemptId} className="factory-prompt-row danger">
                      <span>
                        token reservation for task &quot;{reservation.taskId}&quot; is uncertain
                        ({reservation.usedTokens ?? reservation.reservedTokens} tokens reserved)
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {recovery !== null && recovery.interruptedRuns.length > 0 && (
              <section className="factory-center-section">
                <span className="eyebrow">Crash recovery</span>
                <div className="factory-center-rows">
                  {recovery.interruptedRuns.map((interrupted) => (
                    <div key={interrupted.runId} className="factory-prompt-row">
                      <span>
                        run &quot;{interrupted.name}&quot; was interrupted
                        {interrupted.runId === runId ? " (selected)" : ""}
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={busy !== null}
                        onClick={() => recoverRun(interrupted.runId)}
                      >
                        {busy === `recover:${interrupted.runId}` ? "Recovering…" : "Recover"}
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {!run.planned && (
              <section className="factory-center-section">
                <div className="factory-section-heading">
                  <span className="eyebrow">Approved checks</span>
                  <button
                    type="button"
                    className="icon-button"
                    title="Register an approved check"
                    disabled={busy !== null}
                    onClick={() => setCheckEditorOpen((current) => !current)}
                  >
                    +
                  </button>
                </div>
                <p className="factory-center-editor-hint">
                  The approved-check registry is immutable once planning starts. Initiate planning
                  with the director command &quot;plan &lt;mode&gt;&quot; first.
                </p>
                {checks.map((record) => (
                  <div key={record.check.id} className="factory-doc-row">
                    <span className="factory-doc-name" title={record.check.description}>
                      {record.check.id}
                    </span>
                    <span className="factory-doc-meta">
                      {(record.check.argv ?? []).join(" ")} · {record.check.timeoutMs ?? 0} ms
                    </span>
                  </div>
                ))}
                {checkEditorOpen && (
                  <FactoryCheckEditor
                    busy={busy !== null}
                    onClose={() => setCheckEditorOpen(false)}
                    onSubmit={registerCheck}
                  />
                )}
              </section>
            )}

            <section className="factory-center-section">
              <div className="factory-section-heading">
                <span className="eyebrow">Tasks</span>
                <button
                  type="button"
                  className="icon-button"
                  title={
                    run.tasks.length === 0
                      ? "Add the first plan task"
                      : "Add a task via a pending plan revision"
                  }
                  disabled={busy !== null}
                  onClick={() => setTaskEditor({ taskId: null })}
                >
                  +
                </button>
              </div>
              {!run.planned && (
                <p className="factory-center-editor-hint">
                  The run has no plan yet; submitting a plan task is accepted only after
                  &quot;plan &lt;mode&gt;&quot; initiates planning.
                </p>
              )}
              {taskRows.length === 0 && taskEditor === null && (
                <p className="factory-empty-note">No tasks yet.</p>
              )}
              <div className="factory-center-rows">
                {taskRows.map(({ task, depth }) => (
                  <div key={task.id}>
                    <div className="factory-task-row" style={{ marginLeft: depth * 14 }}>
                      <div className="factory-task-main">
                        <span className="factory-task-name" title={task.instruction}>
                          {task.title}
                        </span>
                        <span className="factory-task-info">
                          {task.id} · {task.status} · {task.attemptCount}/{task.maxAttempts} attempts
                          {task.assignedWorkerId !== null
                            ? ` · ${run.workers.find((worker) => worker.id === task.assignedWorkerId)?.name ?? task.assignedWorkerId}`
                            : ""}
                          {task.checkIds.length > 0 ? ` · checks: ${task.checkIds.join(", ")}` : ""}
                          {task.dependsOn.length > 0
                            ? ` · depends: ${task.dependsOn.join(", ")}`
                            : ""}
                          {task.writeScope.length > 0
                            ? ` · scope: ${task.writeScope.join(", ")}`
                            : ""}
                        </span>
                      </div>
                      <div className="factory-task-side">
                        {heldTaskIds.has(task.id) && <span className="factory-task-badge">hold</span>}
                        <span className={"factory-task-badge " + task.status}>{task.status}</span>
                        {taskIsEditable(task) && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={busy !== null}
                            onClick={() =>
                              setTaskEditor(
                                taskEditor?.taskId === task.id ? null : { taskId: task.id }
                              )
                            }
                          >
                            Edit
                          </button>
                        )}
                      </div>
                    </div>
                    {taskEditor?.taskId === task.id && editingTask !== null && (
                      <FactoryTaskEditor
                        task={editingTask}
                        knownTaskIds={run.tasks
                          .filter((candidate) => candidate.id !== task.id)
                          .map((candidate) => candidate.id)}
                        busy={busy !== null}
                        onClose={() => setTaskEditor(null)}
                        onSubmit={(parsed) => submitTaskEditor(parsed)}
                      />
                    )}
                  </div>
                ))}
              </div>
              {taskEditor?.taskId === null && (
                <FactoryTaskEditor
                  task={null}
                  knownTaskIds={run.tasks.map((candidate) => candidate.id)}
                  busy={busy !== null}
                  onClose={() => setTaskEditor(null)}
                  onSubmit={(parsed) => submitTaskEditor(parsed)}
                />
              )}
            </section>
          </>
        )}
      </div>

      <div className="factory-director">
        {busy !== null && <p className="factory-director-note">Working… ({busy})</p>}
        {error !== "" && <p className="factory-director-error">{error}</p>}
        {note !== "" && busy === null && <p className="factory-director-note">{note}</p>}
        <div className="factory-director-row">
          <input
            value={command}
            disabled={runId === null}
            placeholder="Director command…"
            onChange={(event) => setCommand(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                sendDirectorCommand();
              }
            }}
          />
          <button
            type="button"
            className="send-button"
            title="Send director command (Enter)"
            disabled={runId === null || busy !== null || command.trim().length === 0}
            onClick={sendDirectorCommand}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M12 19V5m0 0L6 11m6-6l6 6"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
        <span className="factory-director-hint">{DIRECTOR_COMMAND_HINT}</span>
      </div>
    </section>
  );
}