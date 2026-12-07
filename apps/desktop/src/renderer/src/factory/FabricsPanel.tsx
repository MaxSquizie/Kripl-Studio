import { useCallback, useEffect, useRef, useState } from "react";
import { CollapsibleDetails } from "../CollapsibleDetails";
import type {
  FactoryCandidateDiff,
  FactoryCandidateSnapshot,
  FactoryExecutionActivity,
  FactoryOwnerDecisionSnapshot,
  FactoryRunSnapshot,
  FactoryTaskSnapshot
} from "./factory-ipc";

const FACTORY_MODE_KEY = "kripl.factory.selectedRun";
const ACTIVITY_POLL_MS = 3_000;

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

function taskProgress(run: FactoryRunSnapshot): string {
  if (run.tasks.length === 0) return "unplanned";
  const integrated = run.tasks.filter((task) => task.status === "integrated").length;
  return `${integrated}/${run.tasks.length} tasks`;
}

function runMeta(run: FactoryRunSnapshot): string {
  const parts: string[] = [];
  if (run.draft) parts.push("draft");
  if (run.interrupted) parts.push("interrupted");
  if (run.planned) parts.push(taskProgress(run));
  parts.push(`${formatTokens(run.tokenUsage)} / ${formatTokens(run.totalTokenBudget)} tokens`);
  return parts.join(" · ");
}

interface DiffSelection {
  attemptId: string;
  path: string;
}

function persistSelectedRun(runId: string | null): void {
  try {
    if (runId) localStorage.setItem(FACTORY_MODE_KEY, runId);
    else localStorage.removeItem(FACTORY_MODE_KEY);
  } catch {
    void 0;
  }
}

export function FabricsPanel() {
  const [runs, setRuns] = useState<FactoryRunSnapshot[] | null>(null);
  const [error, setError] = useState("");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(FACTORY_MODE_KEY);
    } catch {
      return null;
    }
  });
  const [activity, setActivity] = useState<FactoryExecutionActivity | null>(null);
  const [decisions, setDecisions] = useState<FactoryOwnerDecisionSnapshot | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<FactoryCandidateSnapshot[]>([]);
  const [diff, setDiff] = useState<FactoryCandidateDiff | null>(null);
  const [diffSelection, setDiffSelection] = useState<DiffSelection | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await window.kripl.factoryListRuns();
      if (!mountedRef.current) return;
      setRuns(next);
      setError("");
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), ACTIVITY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const selectedRun = runs?.find((run) => run.id === selectedRunId) ?? null;

  useEffect(() => {
    setActivity(null);
    setDecisions(null);
    setSelectedTaskId(null);
    setCandidates([]);
    setDiff(null);
    setDiffSelection(null);
    if (!selectedRunId) return;
    let cancelled = false;
    void window.kripl
      .factoryExecutionActivity(selectedRunId)
      .then((snapshot) => {
        if (!cancelled && mountedRef.current) setActivity(snapshot);
      })
      .catch(() => undefined);
    void window.kripl
      .factoryOwnerDecisions(selectedRunId)
      .then((snapshot) => {
        if (!cancelled && mountedRef.current) setDecisions(snapshot);
      })
      .catch(() => undefined);
    void window.kripl
      .factoryListCandidates(selectedRunId)
      .then((list) => {
        if (!cancelled && mountedRef.current) setCandidates(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selectedRunId, selectedRun?.sequence]);

  const selectRun = useCallback((runId: string) => {
    const next = selectedRunId === runId ? null : runId;
    setSelectedRunId(next);
    persistSelectedRun(next);
  }, [selectedRunId]);

  const openFileDiff = useCallback((runId: string, candidate: FactoryCandidateSnapshot, path: string) => {
    setDiffSelection({ attemptId: candidate.attemptId, path });
    setDiff(null);
    void window.kripl
      .factoryCandidateDiff({
        runId,
        attemptId: candidate.attemptId,
        path
      })
      .then((result) => {
        if (!mountedRef.current) return;
        setDiff(result);
      })
      .catch(() => {
        if (mountedRef.current) setDiffSelection(null);
      });
  }, []);

  const renderTask = (run: FactoryRunSnapshot, task: FactoryTaskSnapshot) => {
    const taskCandidates = candidates.filter((candidate) => candidate.taskId === task.id);
    const expanded = selectedTaskId === task.id;
    return (
      <div key={task.id} className="fabric-task-row">
        <button
          type="button"
          className={"fabric-task-open" + (expanded ? " expanded" : "")}
          title={task.instruction}
          onClick={() => setSelectedTaskId(expanded ? null : task.id)}
        >
          <span className="fabric-task-title">{task.title}</span>
          <span className="fabric-task-meta">
            {task.status}
            {task.attemptCount > 0 ? ` · ${task.attemptCount}/${task.maxAttempts} attempts` : ""}
          </span>
        </button>
        {expanded &&
          taskCandidates.map((candidate) => (
            <div key={candidate.attemptId} className="fabric-candidate">
              <div className="fabric-candidate-meta" title={candidate.revision}>
                {candidate.files.length} files
              </div>
              {candidate.files.map((path) => (
                <button
                  key={path}
                  type="button"
                  className={
                    "fabric-diff-file" +
                    (diffSelection?.attemptId === candidate.attemptId &&
                    diffSelection.path === path
                      ? " active"
                      : "")
                  }
                  title={path}
                  onClick={() => openFileDiff(selectedRun.id, candidate, path)}
                >
                  {path}
                </button>
              ))}
            </div>
          ))}
      </div>
    );
  };

  return (
    <CollapsibleDetails
      className="status-card fabrics-card"
      bodyClassName="fabrics-body"
      defaultOpen
      summary={
        <span className="session-heading">
          <span className="eyebrow">Fabrics</span>
          <span className="session-heading-actions">
            <button
              className="icon-button"
              type="button"
              title="Refresh fabrics"
              onClick={(event) => {
                event.preventDefault();
                void refresh();
              }}
            >
              ↻
            </button>
            <span className="chevrons" aria-hidden="true">
              <svg className="chevron-down" width="14" height="9" viewBox="0 0 14 9" fill="none">
                <path d="M2 2.5l5 5 5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <svg className="chevron-up" width="14" height="9" viewBox="0 0 14 9" fill="none">
                <path d="M2 6.5l5-5 5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          </span>
        </span>
      }
    >
      {error && <p className="sidebar-note fabric-error">{error}</p>}
      {!error && runs !== null && runs.length === 0 && (
        <p className="sidebar-note">No fabrics yet.</p>
      )}
      {runs === null && !error && <p className="sidebar-note">Loading fabrics…</p>}
      <div className="fabric-list">
        {(runs ?? []).map((run) => (
          <div
            key={run.id}
            className={
              "fabric-row" +
              (selectedRunId === run.id ? " active" : "") +
              (run.interrupted ? " interrupted" : "")
            }
          >
            <button
              type="button"
              className="fabric-open"
              onClick={() => selectRun(run.id)}
              title={run.objective}
            >
              <span className="fabric-name">{run.name}</span>
              <span className="fabric-meta">{runMeta(run)}</span>
            </button>
          </div>
        ))}
      </div>

      {selectedRun && (
        <div className="fabric-detail">
          {activity && activity.control && (
            <p className="sidebar-note">
              {activity.control}
              {activity.activeTurns.length > 0
                ? ` · ${activity.activeTurns.map((turn) => turn.role).join(", ")} running`
                : ""}
              {activity.quarantined ? " · quarantined" : ""}
            </p>
          )}
          {decisions?.pendingPlanRevision && (
            <p className="sidebar-note">
              Plan revision pending: {decisions.pendingPlanRevision.taskIds.join(", ")}
            </p>
          )}
          {decisions && decisions.acceptanceHoldTasks.length > 0 && (
            <p className="sidebar-note">
              Acceptance hold: {decisions.acceptanceHoldTasks.map((task) => task.taskId).join(", ")}
            </p>
          )}
          {decisions && decisions.uncertainReservations.length > 0 && (
            <p className="sidebar-note fabric-error">
              {decisions.uncertainReservations.length} uncertain reservation(s) block new work.
            </p>
          )}
          {selectedRun.tasks.length === 0 ? (
            <p className="sidebar-note">No plan yet.</p>
          ) : (
            <div className="fabric-tasks">
              {selectedRun.tasks.map((task) => renderTask(selectedRun, task))}
            </div>
          )}
          {diffSelection && (
            <div className="fabric-diff-panel">
              <div className="fabric-diff-header" title={diffSelection.path}>
                {diffSelection.path}
              </div>
              {diff ? (
                <pre className="fabric-diff-body">{diff.diff}</pre>
              ) : (
                <p className="sidebar-note">Loading diff…</p>
              )}
            </div>
          )}
        </div>
      )}
    </CollapsibleDetails>
  );
}