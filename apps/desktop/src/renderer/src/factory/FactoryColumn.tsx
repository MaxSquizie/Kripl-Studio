import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DiffContent } from "../WorkspaceContent";
import { FactoryWorkerEditor, type FactoryWorkerDraft } from "./FactoryWorkerEditor";
import type {
  FactoryCandidateDiff,
  FactoryCandidateSnapshot,
  FactoryRunSnapshot,
  FactoryTaskSnapshot,
  FactoryWorkerSnapshot
} from "./factory-ipc";

const FACTORY_POLL_MS = 3_000;

interface ChangeRow {
  candidate: FactoryCandidateSnapshot;
  path: string;
}

interface DiffSelection {
  attemptId: string;
  path: string;
}

interface FactoryColumnProps {
  runId: string | null;
  models: string[];
}

export function FactoryColumn({ runId, models }: FactoryColumnProps) {
  const [run, setRun] = useState<FactoryRunSnapshot | null>(null);
  const [candidates, setCandidates] = useState<FactoryCandidateSnapshot[]>([]);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<{ worker: FactoryWorkerSnapshot | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<DiffSelection | null>(null);
  const [diff, setDiff] = useState<FactoryCandidateDiff | null>(null);
  const [diffError, setDiffError] = useState("");
  const mountedRef = useRef(true);
  const diffRequestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (runId === null) {
      setRun(null);
      setCandidates([]);
      return;
    }
    try {
      const runs = await window.kripl.factoryListRuns();
      const next = runs.find((candidate) => candidate.id === runId) ?? null;
      const nextCandidates = await window.kripl.factoryListCandidates(runId);
      if (!mountedRef.current) return;
      setRun(next);
      setCandidates(nextCandidates);
      setError("");
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [runId]);

  useEffect(() => {
    setEditor(null);
    setSelection(null);
    setDiff(null);
    setDiffError("");
    void refresh();
    if (runId === null) return;
    const timer = window.setInterval(() => void refresh(), FACTORY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh, runId]);

  const changeRows = useMemo(() => {
    const rows: ChangeRow[] = [];
    for (const candidate of candidates) {
      for (const path of candidate.files) {
        rows.push({ candidate, path });
      }
    }
    rows.sort((left, right) =>
      left.path === right.path
        ? left.candidate.attemptId.localeCompare(right.candidate.attemptId)
        : left.path.localeCompare(right.path)
    );
    return rows;
  }, [candidates]);

  const taskTitle = useCallback(
    (taskId: string): string => run?.tasks.find((task: FactoryTaskSnapshot) => task.id === taskId)?.title ?? taskId,
    [run]
  );

  const saveWorker = useCallback(
    async (draft: FactoryWorkerDraft): Promise<void> => {
      if (run === null) {
        throw new Error("select a fabric before editing workers");
      }
      const runs = await window.kripl.factoryListRuns();
      const current = runs.find((candidate) => candidate.id === run.id);
      if (current === undefined) {
        throw new Error(`run "${run.id}" is no longer listed`);
      }
      const activity = await window.kripl.factoryExecutionActivity(run.id);
      let executionId = activity.executionId;
      let ownedExecution = false;
      if (executionId === null) {
        const started = await window.kripl.factoryStartExecution(run.id);
        executionId = started.executionId;
        ownedExecution = true;
      }
      try {
        let sequence = current.sequence;
        const upserted = await window.kripl.factoryUpsertWorker({
          runId: run.id,
          executionId,
          expectedSequence: sequence,
          profile: {
            id: draft.id,
            name: draft.name,
            role: draft.role,
            modelId: draft.modelId,
            instructions: draft.instructions
          }
        });
        sequence = upserted.sequence;
        const previousTask = current.tasks.find((task) => task.assignedWorkerId === draft.id);
        if (previousTask !== undefined && previousTask.id !== draft.assignTaskId) {
          const removed = await window.kripl.factoryAssignWorker({
            runId: run.id,
            executionId,
            expectedSequence: sequence,
            taskId: previousTask.id,
            workerId: null
          });
          sequence = removed.sequence;
        }
        if (draft.assignTaskId !== null) {
          const assigned = await window.kripl.factoryAssignWorker({
            runId: run.id,
            executionId,
            expectedSequence: sequence,
            taskId: draft.assignTaskId,
            workerId: draft.id
          });
          sequence = assigned.sequence;
        }
      } finally {
        if (ownedExecution) {
          await window.kripl.factoryEndExecution(executionId);
        }
      }
      await refresh();
    },
    [refresh, run]
  );

  const openDiff = useCallback(
    (row: ChangeRow) => {
      if (run === null) return;
      const requestId = ++diffRequestRef.current;
      setSelection({ attemptId: row.candidate.attemptId, path: row.path });
      setDiff(null);
      setDiffError("");
      void window.kripl
        .factoryCandidateDiff({
          runId: run.id,
          attemptId: row.candidate.attemptId,
          path: row.path
        })
        .then((result) => {
          if (!mountedRef.current || diffRequestRef.current !== requestId) return;
          setDiff(result);
        })
        .catch((caught: unknown) => {
          if (!mountedRef.current || diffRequestRef.current !== requestId) return;
          setDiffError(caught instanceof Error ? caught.message : String(caught));
        });
    },
    [run]
  );

  const workerRoleModel = run?.roles.find((role) => role.role === "worker")?.modelId ?? "";
  const defaultModelId = models[0] ?? workerRoleModel;

  return (
    <aside className="sidebar factory-column">
      <section className="factory-section factory-agents-section">
        <header className="factory-section-header">
          <span className="eyebrow">Agents</span>
          <button
            className="icon-button"
            type="button"
            title="New worker"
            disabled={run === null}
            onClick={() => setEditor({ worker: null })}
          >
            +
          </button>
        </header>
        <div className="factory-section-body">
          {error && <p className="sidebar-note fabric-error">{error}</p>}
          {run === null && !error && (
            <p className="sidebar-note">Select a fabric to manage its agents.</p>
          )}
          {editor !== null && run !== null && (
            <FactoryWorkerEditor
              worker={editor.worker}
              tasks={run.tasks}
              models={models}
              defaultModelId={defaultModelId}
              busy={busy}
              onSave={async (draft) => {
                setBusy(true);
                try {
                  await saveWorker(draft);
                } finally {
                  if (mountedRef.current) setBusy(false);
                }
              }}
              onClose={() => setEditor(null)}
            />
          )}
          {run !== null && run.workers.length === 0 && editor === null && (
            <p className="sidebar-note">No custom workers yet.</p>
          )}
          <div className="factory-agent-list">
            {(run?.workers ?? []).map((worker) => {
              const assignedTask =
                run === null ? undefined : run.tasks.find((task) => task.assignedWorkerId === worker.id);
              return (
                <button
                  key={worker.id}
                  type="button"
                  className="factory-agent-row"
                  title={
                    assignedTask !== undefined
                      ? `assigned to ${taskTitle(assignedTask.id)}`
                      : `${worker.role} · ${worker.modelId}`
                  }
                  onClick={() => setEditor({ worker })}
                >
                  <span className="factory-agent-name">{worker.name}</span>
                  <span className="factory-agent-meta">
                    {worker.role} · {worker.modelId}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="factory-section factory-changes-section">
        <header className="factory-section-header">
          <span className="eyebrow">Changes</span>
        </header>
        <div className="factory-section-body">
          {run !== null && candidates.length === 0 && (
            <p className="sidebar-note">No sealed candidates yet.</p>
          )}
          <div className="factory-change-list">
            {changeRows.map((row) => {
              const active =
                selection?.attemptId === row.candidate.attemptId && selection.path === row.path;
              return (
                <button
                  key={`${row.candidate.attemptId}:${row.path}`}
                  type="button"
                  className={"factory-change-row" + (active ? " active" : "")}
                  title={`${row.candidate.workerName} · ${row.candidate.revision}`}
                  onClick={() => openDiff(row)}
                >
                  <span className="factory-change-path">{row.path}</span>
                  <span className="factory-change-worker">{row.candidate.workerName}</span>
                </button>
              );
            })}
          </div>
          {selection !== null && (
            <div className="factory-diff-view">
              <div className="factory-diff-view-header" title={selection.path}>
                <span className="factory-diff-view-path">{selection.path}</span>
                <span className="factory-diff-view-worker">
                  {candidates.find((candidate) => candidate.attemptId === selection.attemptId)
                    ?.workerName ?? ""}
                </span>
              </div>
              {diffError && <p className="sidebar-note fabric-error">{diffError}</p>}
              {diff !== null && !diffError && (
                <div className="factory-diff-view-body">
                  <DiffContent patch={diff.diff} />
                </div>
              )}
              {diff === null && !diffError && <p className="sidebar-note">Loading diff…</p>}
            </div>
          )}
        </div>
      </section>
    </aside>
  );
}