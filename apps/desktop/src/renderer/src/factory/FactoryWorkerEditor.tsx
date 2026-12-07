import { useMemo, useState } from "react";
import type {
  FactoryTaskSnapshot,
  FactoryWorkerRole,
  FactoryWorkerSnapshot
} from "./factory-ipc";

export interface FactoryWorkerDraft {
  id: string;
  name: string;
  role: FactoryWorkerRole;
  modelId: string;
  instructions: string | null;
  assignTaskId: string | null;
}

const EDITOR_ROLES: readonly FactoryWorkerRole[] = ["director", "worker", "judge"];

interface FactoryWorkerEditorProps {
  worker: FactoryWorkerSnapshot | null;
  tasks: FactoryTaskSnapshot[];
  models: string[];
  defaultModelId: string;
  busy: boolean;
  onSave(draft: FactoryWorkerDraft): Promise<void>;
  onClose(): void;
}

export function FactoryWorkerEditor({
  worker,
  tasks,
  models,
  defaultModelId,
  busy,
  onSave,
  onClose
}: FactoryWorkerEditorProps) {
  const initialAssignment = useMemo(
    () => (worker === null ? null : tasks.find((task) => task.assignedWorkerId === worker.id)?.id ?? null),
    [worker, tasks]
  );
  const [name, setName] = useState(worker?.name ?? "");
  const [role, setRole] = useState<FactoryWorkerRole>(worker?.role ?? "worker");
  const [modelId, setModelId] = useState(worker?.modelId ?? defaultModelId);
  const [instructions, setInstructions] = useState(worker?.instructions ?? "");
  const [assignTaskId, setAssignTaskId] = useState<string | null>(initialAssignment);
  const [error, setError] = useState("");

  const assignableTasks = useMemo(
    () => tasks.filter((task) => task.status === "queued" && task.attemptCount === 0),
    [tasks]
  );
  const modelOptions = useMemo(() => {
    const options = new Set(models.filter((model) => model.length > 0));
    if (worker?.modelId) options.add(worker.modelId);
    if (defaultModelId) options.add(defaultModelId);
    return [...options].sort();
  }, [models, worker, defaultModelId]);

  const assignmentEnabled = role === "worker";
  const canSave = name.trim().length > 0 && modelId.trim().length > 0 && !busy;

  async function submit() {
    if (!canSave) return;
    setError("");
    try {
      await onSave({
        id: worker?.id ?? crypto.randomUUID(),
        name: name.trim(),
        role,
        modelId: modelId.trim(),
        instructions: instructions.trim().length > 0 ? instructions : null,
        assignTaskId: assignmentEnabled ? assignTaskId : null
      });
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  return (
    <div className="factory-worker-editor">
      <label className="factory-editor-field">
        <span>Name</span>
        <input
          value={name}
          autoFocus
          spellCheck={false}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="factory-editor-field">
        <span>Role</span>
        <select
          value={role}
          onChange={(event) => {
            const next = event.target.value as FactoryWorkerRole;
            setRole(next);
            if (next !== "worker") setAssignTaskId(null);
          }}
        >
          {EDITOR_ROLES.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </label>
      <label className="factory-editor-field">
        <span>Model</span>
        <select value={modelId} onChange={(event) => setModelId(event.target.value)}>
          {modelOptions.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </label>
      <label className="factory-editor-toggle">
        <input
          type="checkbox"
          checked={assignmentEnabled && assignTaskId !== null}
          disabled={!assignmentEnabled || assignableTasks.length === 0}
          onChange={(event) => setAssignTaskId(event.target.checked ? assignableTasks[0]?.id ?? null : null)}
        />
        <span>Assign to task</span>
      </label>
      {assignmentEnabled && assignTaskId !== null && (
        <label className="factory-editor-field">
          <span>Task</span>
          <select
            value={assignTaskId}
            onChange={(event) => setAssignTaskId(event.target.value)}
          >
            {assignableTasks.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="factory-editor-field">
        <span>Specialization</span>
        <textarea
          value={instructions}
          rows={3}
          spellCheck={false}
          onChange={(event) => setInstructions(event.target.value)}
        />
      </label>
      {error && <p className="sidebar-note fabric-error">{error}</p>}
      <div className="factory-editor-actions">
        <button
          type="button"
          className="secondary-button compact"
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="button"
          className="secondary-button compact"
          disabled={!canSave}
          onClick={() => void submit()}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}