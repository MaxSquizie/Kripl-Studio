import type { FactoryAgentActivity, FactoryAutonomy, FactoryCheckInput, FactoryChangedFile, FactoryDesktopCommand, FactoryDocument, FactoryRunSummary, FactoryRunView, FactoryTaskDefinition, FactoryWorkerInput, FactoryWorkerProfile, LocalModelSelection, WorkspaceDescriptor, FactoryBudgetSettings } from "@kripl/core";
import { factoryTaskAttemptLimit, factoryAllowsUnlimitedBudget, FACTORY_MAX_TOKEN_LIMIT } from "@kripl/core";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ExplorerHeader } from "./ExplorerHeader";
import { DiffContent } from "./WorkspaceContent";
import { FactoryTaskEditor } from "./FactoryTaskEditor";
import { AfactoryWorkspace } from "./AfactoryWorkspace";

interface FactoryWorkspaceProps {
  active: boolean;
  workspace: WorkspaceDescriptor | null;
  model: LocalModelSelection | null;
  projects: ReactNode;
  onOpenSettings(): void;
  onOpenWorkspace(): void;
  onShowShortcuts(): void;
}

function canApproveCandidate(task: import("@kripl/core").FactoryTaskState): boolean {
  const ids = task.definition.criteria.filter(c => c.proof.kind === "manual").map(c => c.id);
  return task.status === "held" && Boolean(task.candidateRevision && task.attemptId && task.gate?.revision === task.candidateRevision && ids.length && task.gate?.results.every(r => r.status === "passed" || (r.status === "unavailable" && ids.includes(r.criterionId))));
}

type Detail = { title: string; kind: "diff" | "text" | "activity"; text: string; taskId?: string; agentId?: string };
type CheckEditor = { description: string; executable: string; args: string; timeout: string; criticOnly: boolean; acceptsCriticInput: boolean; requiredAtCompletion: boolean };
type WorkerEditor = { id?: string; name: string; assignment: FactoryWorkerInput["assignment"]; modelId: string; instructions: string };
type BudgetEditor = { total: string; perTask: string; critic: string };
type Draft = { name: string; objective: string; autonomy: FactoryAutonomy; budget: string; criticBudget: string; reservation: string; slots: string; timeout: string; documents: FactoryDocument[] };
const emptyDraft = (): Draft => ({ name: "", objective: "", autonomy: "plan-first", budget: "", criticBudget: "", reservation: "8000", slots: "1", timeout: "20", documents: [] });
const statusSymbols: Record<string, string> = { integrated: "✓", verified: "✓", running: "●", submitted: "◉", review: "◉", held: "!", failed: "!", rejected: "!", cancelled: "×", queued: "○", draft: "○", paused: "Ⅱ", completed: "✓", stopped: "×" };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function activityLabel(activity: FactoryAgentActivity): string {
  const age = Math.max(0, Math.floor((Date.now() - (activity.lastProgressAt ?? activity.startedAt)) / 1000));
  const label = activity.phase !== "running" ? activity.phase : activity.stage === "tool" ? activity.currentTool ?? "Tool" : activity.stage ?? "Waiting";
  return label + " · " + age + "s" + (age >= 60 ? " without progress" : " since event");
}

function Status({ value }: { value: string }) {
  return <span className={"factory-status status-" + value} title={value} aria-label={value}>{statusSymbols[value] ?? "○"}</span>;
}

export function FactoryWorkspace(props: FactoryWorkspaceProps) {
  const [engine, setEngine] = useState<"native" | "afactory">("native");
  return <>
    <NativeFactoryWorkspace {...props} active={props.active && engine === "native"} onSwitchBackend={() => setEngine("afactory")}/>
    <AfactoryWorkspace active={props.active && engine === "afactory"} onBack={() => setEngine("native")}/>
  </>;
}

function NativeFactoryWorkspace({ active, workspace, model, projects, onOpenSettings, onOpenWorkspace, onShowShortcuts, onSwitchBackend }: FactoryWorkspaceProps & { onSwitchBackend(): void }) {
  const [runs, setRuns] = useState<FactoryRunSummary[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [view, setView] = useState<FactoryRunView | null>(null);
  const [changes, setChanges] = useState<FactoryChangedFile[]>([]);
  const [workerFilter, setWorkerFilter] = useState("");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [creating, setCreating] = useState(false);
  const [fabricMenu, setFabricMenu] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [ownerPlan, setOwnerPlan] = useState("");
  const [directorRequest, setDirectorRequest] = useState("");
  const [workerEditor, setWorkerEditor] = useState<WorkerEditor | null>(null);
  const [checkEditor, setCheckEditor] = useState<CheckEditor | null>(null);
  const [budgetEditor, setBudgetEditor] = useState<BudgetEditor | null>(null);
  const [taskEditor, setTaskEditor] = useState<FactoryTaskDefinition | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const operation = useRef(false);
  const selectionVersion = useRef(0);
  const detailVersion = useRef(0);
  const selectedRef = useRef("");
  const workspacePath = workspace?.path;

  async function refreshList() {
    const list = (await window.kripl.listFactoryRuns()).filter(run => run.repositoryPath === workspacePath);
    setRuns(list);
    return list;
  }

  async function loadRun(id: string) {
    const version = ++selectionVersion.current;
    const next = await window.kripl.getFactoryRun(id);
    if (version !== selectionVersion.current || selectedRef.current !== id) return;
    setView(current => current && current.run.snapshot.definition.id === id && current.run.snapshot.sequence > next.run.snapshot.sequence ? current : next);
    const files = await window.kripl.listFactoryChanges(id);
    if (version === selectionVersion.current && selectedRef.current === id) setChanges(files);
  }

  function selectRun(id: string) {
    selectedRef.current = id;
    selectionVersion.current++;
    detailVersion.current++;
    setSelectedId(id);
    setView(null);
    setChanges([]);
    setWorkerFilter("");
    setDirectorRequest("");
    setWorkerEditor(null);
    setCheckEditor(null);
    setBudgetEditor(null);
    setTaskEditor(null);
    setDetail(null);
    setCreating(false);
    setFabricMenu(null);
    setReason("");
    setError("");
    if (id) void loadRun(id).catch(error => { if (selectedRef.current === id) setError(message(error)); });
  }

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void window.kripl.listFactoryRuns().then(items => {
      if (cancelled) return;
      const list = items.filter(item => item.repositoryPath === workspacePath);
      setRuns(list);
      const id = selectedRef.current;
      if (!id && list[0]) selectRun(list[0].id);
      else if (id) void loadRun(id).catch(error => { if (!cancelled) setError(message(error)); });
    }).catch(error => { if (!cancelled) setError(message(error)); });
    return () => { cancelled = true; };
  }, [active, workspacePath]);

  useEffect(() => {
    if (!active || (!busy && !view?.execution) || !selectedId) return;
    let cancelled = false;
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void window.kripl.getFactoryRun(selectedId).then(next => {
        if (!cancelled && selectedRef.current === selectedId) {
          setView(current => current && current.run.snapshot.sequence > next.run.snapshot.sequence ? current : next);
          setRuns(current => current.map(item => item.id === selectedId && item.sequence <= next.run.snapshot.sequence ? { ...item, phase: next.run.snapshot.phase, sequence: next.run.snapshot.sequence, recoveryRequired: next.recoveryRequired } : item));
        }
      }).catch(() => undefined).finally(() => { pending = false; });
    }, 750);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [active, busy, selectedId, view?.execution?.id]);

  async function execute(label: string, action: () => Promise<void>) {
    if (operation.current) return;
    operation.current = true;
    setBusy(label);
    setError("");
    try { await action(); } catch (error) { setError(message(error)); } finally { operation.current = false; setBusy(""); }
  }

  async function create() {
    if (!workspace?.gitRepository || !model || !draft.name.trim() || !draft.objective.trim()) return;
    await execute("Creating", async () => {
      const totalTokens = draft.budget.trim() ? Number(draft.budget) : null;
      const reservationTokens = Number(draft.reservation);
      if (!Number.isSafeInteger(reservationTokens) || reservationTokens <= 0 || reservationTokens > FACTORY_MAX_TOKEN_LIMIT || (totalTokens !== null && (!Number.isSafeInteger(totalTokens) || totalTokens < reservationTokens || totalTokens > FACTORY_MAX_TOKEN_LIMIT))) throw new Error("Enter valid token limits");
      const criticTokenBudget = draft.criticBudget.trim() ? Number(draft.criticBudget) : undefined;
      if (criticTokenBudget !== undefined && (!Number.isSafeInteger(criticTokenBudget) || criticTokenBudget < reservationTokens || criticTokenBudget > (totalTokens ?? FACTORY_MAX_TOKEN_LIMIT))) throw new Error("Critic budget must be between one reservation and the total budget");
      const baseRevision = await window.kripl.getFactoryBaseRevision(workspace.path);
      const slots = Number(draft.slots);
      if (!Number.isSafeInteger(slots) || slots < 1 || slots > 8) throw new Error("Parallel slots must be between 1 and 8");
      const timeoutMs = Number(draft.timeout) * 60000;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 60000 || timeoutMs > 1800000) throw new Error("Turn timeout must be between 1 and 30 minutes");
      const role = { modelId: "local", reservationTokens, timeoutMs };
      const next = await window.kripl.createFactoryRun({
        name: draft.name.trim(), objective: draft.objective.trim(), repositoryPath: workspace.path, baseRevision, autonomy: draft.autonomy, documents: draft.documents,
        limits: { totalTokens },
        models: [{ id: "local", connection: model, resourceGroup: "local", maxConcurrent: slots, roles: ["director", "worker", "judge", "critic"], capabilities: ["tools"] }],
        resourceGroups: [{ id: "local", maxConcurrent: slots }],
        coordinator: { approvedCheckIds: [], ...(criticTokenBudget === undefined ? {} : { criticTokenBudget }), maxPlanRepairs: 1, maxParallelWorkers: slots, stagedPlanning: true, roles: { director: role, worker: role, judge: role, critic: role } }
      });
      setDraft(emptyDraft());
      await refreshList();
      selectRun(next.run.snapshot.definition.id);
    });
  }

  function command(kind: FactoryDesktopCommand["kind"], extra?: { budget: FactoryBudgetSettings } | { check: FactoryCheckInput } | { checkId: string } | { enabled: boolean } | { taskId: string; workerId?: string | null; attemptId?: string; revision?: string } | { text: string } | { workerId?: string; worker: FactoryWorkerInput }) {
    if (!view) return;
    const id = view.run.snapshot.definition.id;
    const expectedSequence = view.run.snapshot.sequence;
    const request = { kind, expectedSequence, ...extra } as FactoryDesktopCommand;
    void execute(kind, async () => {
      const result = await window.kripl.commandFactoryRun(id, request);
      if (result.deleted) {
        const list = await refreshList();
        if (selectedRef.current === id) selectRun(list[0]?.id ?? "");
        if (result.reason) setError(result.reason);
        return;
      }
      if (selectedRef.current === id) {
        setView(result.view);
        setReason(result.reason ?? "");
        if (result.report) { detailVersion.current++; setDetail({ title: "Factory report", kind: "text", text: result.report }); }
        if (kind === "owner-plan") setOwnerPlan("");
        if ((kind === "owner-plan" || kind === "owner-revision") && !result.reason) setTaskEditor(null);
        if ((kind === "replan" || kind === "owner-revision") && !result.reason) setDirectorRequest("");
        if (kind === "save-worker") setWorkerEditor(null);
        if (kind === "approve-check" && !result.reason) setCheckEditor(null);
        if (kind === "update-budget" && !result.reason) setBudgetEditor(null);
      }
      await refreshList();
      if (selectedRef.current === id) await loadRun(id);
    });
  }

  function saveBudget() {
    if (!budgetEditor || !view?.configuration) return;
    const read = (text: string) => text.trim() ? Number(text) : null;
    const totalTokens = read(budgetEditor.total);
    const perTaskTokens = read(budgetEditor.perTask);
    const criticTokenBudget = read(budgetEditor.critic);
    if ([totalTokens, perTaskTokens, criticTokenBudget].some(value => value !== null && (!Number.isSafeInteger(value) || value <= 0 || value > FACTORY_MAX_TOKEN_LIMIT))) { setError("Enter positive whole token limits or leave optional limits blank."); return; }
    if (totalTokens === null && !factoryAllowsUnlimitedBudget(view.configuration.models)) { setError("Only local models allow unlimited budget."); return; }
    if (!window.confirm("Change the fabric's token limits? Previous usage, task history and integrated changes are retained. The new limits apply to future turns.")) return;
    command("update-budget", { budget: { limits: { totalTokens, ...(perTaskTokens === null ? {} : { perTaskTokens }) }, criticTokenBudget } });
  }

  function saveCheck() {
    if (!checkEditor) return;
    const timeoutMs = Number(checkEditor.timeout) * 1000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1800000 || !checkEditor.description.trim() || !checkEditor.executable) {
      setError("Enter a description, executable and valid timeout.");
      return;
    }
    const args = checkEditor.args.length ? checkEditor.args.split(/\r?\n/).filter(line => line.length > 0) : [];
    command("approve-check", { check: { description: checkEditor.description.trim(), executable: checkEditor.executable, args, timeoutMs, ...(checkEditor.criticOnly ? { criticOnly: true } : {}), ...(checkEditor.acceptsCriticInput ? { acceptsCriticInput: true } : {}), ...(checkEditor.requiredAtCompletion ? { requiredAtCompletion: true } : {}) } });
  }

  function respondConfirmation(confirmed: boolean) {
    const live = view?.execution;
    const id = selectedRef.current;
    if (!live?.interaction) return;
    void window.kripl.respondFactoryInteraction(id, live.id, live.interaction.id, confirmed).then(next => {
      if (selectedRef.current === id) setView(current => current && (current.run.snapshot.sequence > next.run.snapshot.sequence || current.execution?.id !== live.id) ? current : next);
    }).catch(error => { if (selectedRef.current === id) setError(message(error)); });
  }

  function controlExecution(control: "pause" | "stop") {
    const live = view?.execution;
    const id = selectedRef.current;
    if (!live || live.kind !== "run") return;
    void window.kripl.requestFactoryControl(id, live.id, control).then(next => {
      if (selectedRef.current === id) setView(current => current && (current.run.snapshot.sequence > next.run.snapshot.sequence || current.execution?.id !== live.id) ? current : next);
    }).catch(error => { if (selectedRef.current === id) setError(message(error)); });
  }

  function editWorker(worker?: FactoryWorkerProfile) {
    const names = new Set((view?.workers ?? []).map(item => item.name.toLowerCase()));
    let n = 2;
    while (names.has(("Worker " + n).toLowerCase())) n++;
    setWorkerEditor(worker ? {
      id: worker.id, name: worker.name, assignment: worker.assignment, modelId: worker.modelId ?? "", instructions: worker.additionalInstructions ?? ""
    } : { name: "Worker " + n, assignment: "automatic", modelId: "", instructions: "" });
  }

  function saveWorker() {
    if (!workerEditor?.name.trim()) return;
    const worker: FactoryWorkerInput = {
      name: workerEditor.name.trim(), assignment: workerEditor.assignment,
      ...(workerEditor.modelId ? { modelId: workerEditor.modelId } : {}),
      ...(workerEditor.instructions.trim() ? { additionalInstructions: workerEditor.instructions } : {})
    };
    command("save-worker", { ...(workerEditor.id ? { workerId: workerEditor.id } : {}), worker });
  }

  function approveCandidate(task: import("@kripl/core").FactoryTaskState) {
    if (!canApproveCandidate(task) || !task.attemptId || !task.candidateRevision) return;
    if (!window.confirm("Confirm that you inspected the candidate changes and that these manual criteria are satisfied:\n\n" + task.definition.criteria.filter(c => c.proof.kind === "manual").map(c => c.description).join("\n") + "\n\nRevision: " + task.candidateRevision + "\nThe Judge and automated checks still apply. Click Run afterwards.")) return;
    command("approve-candidate", { taskId: task.definition.id, attemptId: task.attemptId, revision: task.candidateRevision });
  }

  function editTask(task?: FactoryTaskDefinition) {
    if (!snapshot) return;
    let number = 1;
    while (snapshot.tasks.some(item => item.definition.id === "task-" + number) || snapshot.retiredTasks?.some(item => item.task.definition.id === "task-" + number)) number++;
    detailVersion.current++;
    setDetail(null);
    setTaskEditor(task ? structuredClone(task) : {
      id: "task-" + number, title: "", instruction: "", dependencies: [], allowedPaths: [],
      criteria: [{ id: "criterion-1", description: "", proof: { kind: "manual" } }], maxAttempts: 2
    });
  }

  function openDiff(file: FactoryChangedFile) {
    setTaskEditor(null);
    const id = selectedRef.current;
    const version = ++detailVersion.current;
    void window.kripl.getFactoryFileDiff(id, file.attemptId, file.path).then(text => {
      if (selectedRef.current === id && version === detailVersion.current) setDetail({ title: file.path, kind: "diff", text });
    }).catch(error => { if (selectedRef.current === id && version === detailVersion.current) setError(message(error)); });
  }

  function openDocument(document: FactoryDocument) {
    setTaskEditor(null);
    const id = selectedRef.current;
    const version = ++detailVersion.current;
    void window.kripl.readFactoryDocument(id, document.id).then(result => {
      if (selectedRef.current === id && version === detailVersion.current) setDetail({ title: document.name, kind: "text", text: result.text });
    }).catch(error => { if (selectedRef.current === id && version === detailVersion.current) setError(message(error)); });
  }

  const snapshot = view?.run.snapshot;
  const phase = snapshot?.phase;
  const execution = view?.execution;
  const activities = execution?.activities ?? (execution?.activity ? [execution.activity] : []);
  const activity = activities.find(item => item.role !== "worker");
  const detailActivity = activities.find(item => item.agentId === detail?.agentId);
  function openActivity(item: FactoryAgentActivity, name: string) {
    detailVersion.current++;
    setTaskEditor(null);
    setDetail({ title: name, kind: "activity", text: item.responseTail ?? "", agentId: item.agentId });
  }
  const disabled = Boolean(busy || execution || view?.recoveryRequired);
  const pendingRevision = snapshot?.pendingPlanRevision;
  const fullAuto = snapshot?.autoConfirmRequests === true && snapshot.autonomousAcceptance === true;
  const autoRevision = fullAuto && snapshot?.definition.autonomy !== "strict-plan";
  const editableChecks = Boolean(snapshot && !disabled && ((phase === "draft" && !snapshot.tasks.length) || (snapshot.criticEnabled && ["draft", "running", "paused"].includes(phase ?? "") && !pendingRevision && !snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)))));
  const workers = [...new Set(changes.map(change => change.workerId))];
  const roster = view?.workers ?? [];
  const editableWorkers = Boolean(snapshot && !creating && !disabled && phase !== "completed" && phase !== "stopped" && !snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)));
  const editableTasks = editableWorkers && !pendingRevision && view?.run.budget.reserved === 0 && view?.run.budget.uncertain === 0;
  const workerName = (id: string) => roster.find(worker => worker.id === id)?.name ?? "Worker " + id.slice(-6);
  const detailTask = snapshot?.tasks.find(task => task.definition.id === detail?.taskId);
  const roleTooltip = (role: "director" | "judge" | "critic") => [config?.models.find(item => item.id === (activity?.role === role ? activity.modelId : config?.coordinator.roles[role]?.modelId))?.connection.modelId ?? "Automatic", activity?.role === role ? activityLabel(activity) : ""].filter(Boolean).join(" · ");
  const visibleChanges = changes.filter(change => !workerFilter || change.workerId === workerFilter);
  const config = view?.configuration;
  const canEditBudget = Boolean(config && snapshot && phase !== "completed" && !disabled && view?.run.budget.reserved === 0 && view?.run.budget.uncertain === 0 && !snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)));
  const localBudget = Boolean(config && factoryAllowsUnlimitedBudget(config.models));
  const taskName = (id: string) => snapshot?.tasks.find(task => task.definition.id === id)?.definition.title ?? snapshot?.retiredTasks?.find(item => item.task.definition.id === id)?.task.definition.title ?? id;

  return (
    <div className="workspace factory-workspace" hidden={!active}>
      <aside className="sidebar factory-left">
        <ExplorerHeader workspace={workspace} onRefresh={() => void execute("Refreshing", async () => { await refreshList(); if (selectedRef.current) await loadRun(selectedRef.current); })} onOpenWorkspace={onOpenWorkspace} onOpenSettings={onOpenSettings} onShowShortcuts={onShowShortcuts} />
        <button type="button" className="factory-row" onClick={onSwitchBackend}>Backend: Kripl · switch to Afactory</button>
        <section className="factory-section">
          <div className="factory-heading"><span>Agents</span><button className="icon-button" title="Add agent" disabled={!editableWorkers} onClick={() => workerEditor ? setWorkerEditor(null) : editWorker()}>+</button></div>
          <div className="factory-scroll">
            {config ? <>
              <button type="button" className="factory-row" title={roleTooltip("director")} disabled={activity?.role !== "director"} onClick={() => { if (activity?.role === "director") openActivity(activity, "Director"); }}><span className={"factory-role-mark" + (activity?.role === "director" ? " factory-agent-working" : "")}>D</span><span>Director</span>{activity?.role === "director" && <span className="factory-activity-label">{activityLabel(activity)}</span>}</button>
              {roster.map(worker => {
                const isDefault = worker.id === "worker-default";
                const workerActivity = activities.find(item => item.agentId === worker.id);
                const modelId = workerActivity ? workerActivity.modelId : isDefault ? config.coordinator.roles.worker.modelId : worker.modelId;
                const assigned = config.models.find(item => item.id === modelId);
                const running = Boolean(workerActivity);
                const tooltip = [assigned?.connection.modelId ?? "Automatic model", worker.assignment === "manual" ? "Manual assignment only" : "Automatic assignment", workerActivity ? activityLabel(workerActivity) : "", worker.additionalInstructions ?? ""].filter(Boolean).join("\n");
                return <button key={worker.id} type="button" className="factory-row" title={tooltip} disabled={!workerActivity && (isDefault || !editableWorkers)} onClick={() => workerActivity ? openActivity(workerActivity, worker.name) : editWorker(worker)}><span className={"factory-role-mark" + (running ? " factory-agent-working" : "")}>W</span><span>{worker.name}</span>{workerActivity && <span className="factory-activity-label">{activityLabel(workerActivity)}</span>}{worker.assignment === "manual" && <span className="factory-worker-id" title="Manual assignment">M</span>}</button>;
              })}
              <button type="button" className="factory-row" title={roleTooltip("judge")} disabled={activity?.role !== "judge"} onClick={() => { if (activity?.role === "judge") openActivity(activity, "Judge"); }}><span className={"factory-role-mark" + (activity?.role === "judge" ? " factory-agent-working" : "")}>J</span><span>Judge</span>{activity?.role === "judge" && <span className="factory-activity-label">{activityLabel(activity)}</span>}</button>
              {snapshot?.criticEnabled ? <button type="button" className="factory-row" title={roleTooltip("critic")} disabled={activity?.role !== "critic" && !snapshot.criticProduct && !snapshot.criticPlan} onClick={() => { if (activity?.role === "critic") openActivity(activity, "Critic"); else { detailVersion.current++; setDetail({ title: "Critic audit", kind: "text", text: JSON.stringify({ plan: snapshot.criticPlan, product: snapshot.criticProduct, finalJudge: snapshot.criticFinalJudge, diagnostic: snapshot.criticDiagnostic }, null, 2) }); } }}><span className={"factory-role-mark" + (activity?.role === "critic" ? " factory-agent-working" : "")}>C</span><span>Critic</span>{activity?.role === "critic" && <span className="factory-activity-label">{activityLabel(activity)}</span>}</button> : <button type="button" className="factory-row" disabled={!editableWorkers || Boolean(view?.run.budget.reserved || view?.run.budget.uncertain)} onClick={() => command("enable-critic")}><span className="factory-role-mark">C</span><span>Enable Critic</span></button>}
              {workerEditor && <form className="factory-worker-editor" onSubmit={event => { event.preventDefault(); saveWorker(); }}>
                <label>Name<input autoFocus required maxLength={80} value={workerEditor.name} onChange={event => setWorkerEditor(current => current && ({ ...current, name: event.target.value }))}/></label>
                <label>Role<span>Worker</span></label>
                <label>Model<select value={workerEditor.modelId} onChange={event => setWorkerEditor(current => current && ({ ...current, modelId: event.target.value }))}><option value="">Automatic</option>{config.models.filter(item => item.roles.includes("worker") && item.capabilities.includes("tools")).map(item => <option key={item.id} value={item.id}>{item.connection.modelId}</option>)}</select></label>
                <label className="factory-worker-checkbox"><input type="checkbox" checked={workerEditor.assignment === "automatic"} onChange={event => setWorkerEditor(current => current && ({ ...current, assignment: event.target.checked ? "automatic" : "manual" }))}/>Automatic assignment</label>
                <textarea aria-label="Custom instructions" placeholder="Custom instructions (optional)" rows={3} maxLength={32768} value={workerEditor.instructions} onChange={event => setWorkerEditor(current => current && ({ ...current, instructions: event.target.value }))}/>
                <div className="factory-actions factory-form-actions"><button type="button" onClick={() => setWorkerEditor(null)}>Cancel</button><button type="submit" className="factory-accent" disabled={!editableWorkers || !workerEditor.name.trim()}>{workerEditor.id ? "Save" : "Create"}</button></div>
              </form>}
            </> : <p className="sidebar-note">No fabric selected.</p>}
          </div>
        </section>
        <section className="factory-section">
          <div className="factory-heading"><span>Changes</span>{workers.length > 1 && <select aria-label="Filter changes by worker" value={workerFilter} onChange={event => setWorkerFilter(event.target.value)}><option value="">All agents</option>{workers.map(id => <option key={id} value={id}>{workerName(id)}</option>)}</select>}</div>
          <div className="factory-scroll">
            {visibleChanges.length === 0 && <p className="sidebar-note">No submitted changes.</p>}
            {visibleChanges.map(file => <button key={file.attemptId + ":" + file.path} type="button" className={"change-row status-" + file.status} title={file.path + "\n" + taskName(file.taskId) + " · " + workerName(file.workerId) + "\n" + file.revision} onClick={() => openDiff(file)}><span className="change-status">{file.status[0]!.toUpperCase()}</span><span className="change-path">{file.path}</span>{workers.length > 1 && <span className="factory-worker-id" title={workerName(file.workerId)}>{workers.indexOf(file.workerId) + 1}</span>}</button>)}
          </div>
        </section>
      </aside>

      <main className="factory-center">
        <header className="factory-toolbar">
          <span className="factory-toolbar-title">{detail ? detail.title : creating ? "New fabric" : taskEditor ? (snapshot?.tasks.some(task => task.definition.id === taskEditor.id) ? "Edit task" : "New task") : snapshot?.definition.name ?? "Factory"}</span>
          {detail ? <div className="factory-actions">{editableTasks && detailTask?.status === "queued" && detailTask.attempts === 0 && <button onClick={() => editTask(detailTask.definition)}>Edit task</button>}{detail.title === "Factory report" && <button onClick={() => void navigator.clipboard.writeText(detail.text).catch(error => setError(message(error)))}>Copy report</button>}<button className="icon-button" title="Close detail" onClick={() => { detailVersion.current++; setDetail(null); }}>×</button></div> : snapshot && !creating && !taskEditor && <div className="factory-actions">
            {phase !== "completed" && (view?.recoveryRequired || /lock|reconcil|recover/i.test(error || reason)) && <button type="button" disabled={Boolean(busy || execution)} onClick={() => command("recover")}>Recover</button>}
            <button type="button" disabled={Boolean(busy || execution)} onClick={() => command("report")}>Report</button>
            <button type="button" disabled={Boolean(busy || execution) || !snapshot.tasks.some(task => task.status === "integrated")} title="Export integrated history without changing the source project" onClick={() => command("export-result")}>Export</button>
            {(busy || execution) && <span className="factory-busy" title={execution?.control ? "Waiting for current task to finish" : undefined}>{execution?.control === "pause" ? "Pausing" : execution?.control === "stop" ? "Stopping" : execution?.kind === "run" ? "Running" : busy || execution?.kind}…</span>}
            {phase === "draft" && snapshot.tasks.length === 0 && snapshot.definition.autonomy !== "strict-plan" && <button disabled={disabled || Boolean(checkEditor)} onClick={() => command(snapshot.definition.autonomy === "autonomous" ? "run" : "plan")}>{snapshot.definition.autonomy === "autonomous" ? "Run" : "Plan"}</button>}
            {phase === "draft" && snapshot.tasks.length > 0 && <button disabled={disabled || Boolean(pendingRevision)} onClick={() => command("approve")}>Approve plan</button>}
            {(phase === "running" || execution?.kind === "run") && <>{execution?.kind !== "run" && <button disabled={disabled || Boolean(pendingRevision && !autoRevision)} onClick={() => command("run")}>Run</button>}<button disabled={execution?.kind === "run" ? Boolean(execution.control) : disabled} title="Pause after current task" onClick={() => execution?.kind === "run" ? controlExecution("pause") : command("pause")}>Ⅱ</button></>}
            {(phase === "paused" || phase === "stopped") && <button disabled={disabled || Boolean(pendingRevision && phase !== "stopped" && !autoRevision)} onClick={() => command("resume")}>Resume</button>}
            {phase && !["completed", "stopped"].includes(phase) && <button disabled={execution?.kind === "run" ? execution.control === "stop" : disabled} title="Stop fabric after current task; resume is available" onClick={() => { if (window.confirm("Stop this fabric?")) { if (execution?.kind === "run") controlExecution("stop"); else command("stop"); } }}>■</button>}
          </div>}
        </header>
        {error && <div className="factory-warning" role="alert">{error}</div>}
        {execution?.interaction && <section className="factory-confirmation" role="alert"><div><strong>{execution.interaction.title}</strong><p>{execution.interaction.message}</p></div><div className="factory-actions"><button onClick={() => respondConfirmation(false)}>Deny</button><button className="factory-accent" onClick={() => respondConfirmation(true)}>Allow</button></div></section>}
        {detail ? <div className="factory-scroll factory-detail">{detailTask?.status === "queued" && <div className="factory-assignment"><label>Assignee<select disabled={!editableWorkers} value={detailTask.assignedWorkerId ?? ""} onChange={event => command("assign-worker", { taskId: detailTask.definition.id, workerId: event.target.value || null })}><option value="">Automatic</option>{roster.map(worker => <option key={worker.id} value={worker.id}>{worker.name}</option>)}</select></label></div>}{detail.kind === "activity" ? <><div className="file-metadata"><span>{detailActivity ? activityLabel(detailActivity) : "Turn ended"}</span>{detailActivity && <><span>{(detailActivity.generatedChars ?? 0).toLocaleString()} generated chars</span><span>{(detailActivity.reportedTokens ?? 0).toLocaleString()} reported tokens</span></>}</div><pre className="code-view">{detailActivity?.responseTail || detail.text || (detailActivity ? "Waiting for response text…" : "No response captured in this view.")}</pre></> : detail.kind === "diff" ? <DiffContent patch={detail.text} /> : <pre className="code-view">{detail.text}</pre>}</div> : creating ? (
          <form className="factory-create" onSubmit={event => { event.preventDefault(); void create(); }}>
            <label>Name<input autoFocus required value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} /></label>
            <label>Objective<textarea required rows={7} value={draft.objective} onChange={event => setDraft(current => ({ ...current, objective: event.target.value }))} /></label>
            <label>Mode<select value={draft.autonomy} onChange={event => setDraft(current => ({ ...current, autonomy: event.target.value as FactoryAutonomy }))}><option value="plan-first">Plan first</option><option value="autonomous">Autonomous</option><option value="strict-plan">Strict plan</option></select></label>
            <label>Critic token budget<input type="number" min="1" placeholder={draft.budget.trim() ? "25% of total (auto)" : "Unlimited"} value={draft.criticBudget} onChange={event => setDraft(current => ({ ...current, criticBudget: event.target.value }))}/></label>
            <div className="factory-form-row"><label>Token budget<input type="number" min="1" placeholder="Unlimited (local)" value={draft.budget} onChange={event => setDraft(current => ({ ...current, budget: event.target.value }))} /></label><label>Reservation / turn<input type="number" min="1" value={draft.reservation} onChange={event => setDraft(current => ({ ...current, reservation: event.target.value }))} /></label></div>
            <label>Turn timeout (minutes)<input type="number" min="1" max="30" value={draft.timeout} onChange={event => setDraft(current => ({ ...current, timeout: event.target.value }))}/></label>
            <label title="Set only if your server supports concurrent inference; parallel workers require Auto-confirm and additional automatic workers.">Parallel slots<input type="number" min="1" max="8" value={draft.slots} onChange={event => setDraft(current => ({ ...current, slots: event.target.value }))}/></label>
            <label>Model<span className="factory-model-text">{model?.modelId ?? "Connect a local model in Settings"}</span></label>
            <div className="factory-heading"><span>Documents</span><button type="button" disabled={Boolean(busy)} onClick={() => void execute("Importing", async () => { const docs = await window.kripl.pickFactoryDocuments("requirement"); setDraft(current => ({ ...current, documents: [...current.documents, ...docs] })); })}>+ Requirement</button><button type="button" disabled={Boolean(busy)} onClick={() => void execute("Importing", async () => { const docs = await window.kripl.pickFactoryDocuments("reference"); setDraft(current => ({ ...current, documents: [...current.documents, ...docs] })); })}>+ Reference</button></div>
            {draft.documents.map(doc => <div className="factory-row" key={doc.id}><span title={doc.purpose}>{doc.name}</span><button type="button" className="icon-button" title="Remove document" onClick={() => setDraft(current => ({ ...current, documents: current.documents.filter(item => item.id !== doc.id) }))}>×</button></div>)}
            <div className="factory-actions factory-form-actions"><button type="button" disabled={Boolean(busy)} onClick={() => setCreating(false)}>Cancel</button><button type="submit" className="factory-accent" disabled={Boolean(busy || !model || !workspace?.gitRepository)}>Create</button></div>
          </form>
        ) : taskEditor && snapshot ? <FactoryTaskEditor key={taskEditor.id} initial={taskEditor} tasks={snapshot.tasks} checks={(snapshot.checks ?? []).filter(check => !check.criticOnly)} disabled={!editableTasks} onCancel={() => setTaskEditor(null)} onSave={task => command(snapshot.tasks.length ? "owner-revision" : "owner-plan", { text: JSON.stringify({ tasks: [task] }) })}/> : snapshot && view ? (
          <div className="factory-scroll factory-execution">
            <section className="factory-objective"><p>{snapshot.definition.objective}</p>
              <div className="factory-documents">{snapshot.definition.documents.map(doc => <button key={doc.id} title={doc.purpose + " · " + doc.digest} onClick={() => openDocument(doc)}>{doc.name}</button>)}</div>
            </section>
            <section className="factory-revision">
              <div className="factory-heading"><span>Token budget</span><button type="button" className="factory-text-action" disabled={!canEditBudget} onClick={() => setBudgetEditor(current => current ? null : { total: view.run.limits.totalTokens === null ? "" : String(view.run.limits.totalTokens), perTask: view.run.limits.perTaskTokens === undefined ? "" : String(view.run.limits.perTaskTokens), critic: config?.coordinator.criticTokenBudget === undefined ? "" : String(config.coordinator.criticTokenBudget) })}>Edit</button></div>
              {budgetEditor && canEditBudget && <form className="factory-check-editor" onSubmit={event => { event.preventDefault(); saveBudget(); }}>
                <label>Total tokens<input type="number" min="1" max={FACTORY_MAX_TOKEN_LIMIT} required={!localBudget} placeholder={localBudget ? "Unlimited (local)" : "Required"} value={budgetEditor.total} onChange={event => setBudgetEditor(current => current && ({ ...current, total: event.target.value }))}/></label>
                <label>Per-task tokens<input type="number" min="1" max={FACTORY_MAX_TOKEN_LIMIT} placeholder="No separate limit" value={budgetEditor.perTask} onChange={event => setBudgetEditor(current => current && ({ ...current, perTask: event.target.value }))}/></label>
                {snapshot.criticEnabled && <label>Critic tokens<input type="number" min="1" max={FACTORY_MAX_TOKEN_LIMIT} placeholder="Share total budget" value={budgetEditor.critic} onChange={event => setBudgetEditor(current => current && ({ ...current, critic: event.target.value }))}/></label>}
                <p className="sidebar-note">Usage already charged will not be reset. Apply limits and resume the existing fabric.</p>
                <div className="factory-actions factory-form-actions"><button type="button" onClick={() => setBudgetEditor(null)}>Cancel</button><button type="submit" className="factory-accent">Apply budget</button></div>
              </form>}
            </section>
            <section className="factory-checks">
              <div className="factory-heading"><span>Checks</span>{editableChecks && <button className="icon-button" title="Approve a verification or Critic command" onClick={() => setCheckEditor(current => current ? null : { description: "", executable: "", args: "", timeout: "120", criticOnly: phase !== "draft" || snapshot.tasks.length > 0, acceptsCriticInput: false, requiredAtCompletion: false })}>+</button>}</div>
              {!(snapshot.checks ?? []).length && <p className="sidebar-note">{snapshot.autonomousAcceptance ? "No approved checks. Judge will assess semantic criteria; tests are not verified." : "No approved checks. Manual acceptance will require attention."}</p>}
              {(snapshot.checks ?? []).map(check => <div className="factory-row factory-check-row" key={check.id} title={check.executable + "\n" + JSON.stringify(check.args) + "\n" + check.timeoutMs / 1000 + " s"}><span>{check.description}{check.criticOnly ? " · Critic" : ""}{check.acceptsCriticInput ? " · stdin" : ""}{check.requiredAtCompletion ? " · required final" : ""}</span>{phase === "draft" && snapshot.tasks.length === 0 && <button className="icon-button" title="Remove approved check" disabled={!editableChecks} onClick={() => command("remove-check", { checkId: check.id })}>×</button>}</div>)}
              {checkEditor && editableChecks && <form className="factory-check-editor" onSubmit={event => { event.preventDefault(); saveCheck(); }}>
                <label>Description<input required maxLength={512} value={checkEditor.description} onChange={event => setCheckEditor(current => current && ({ ...current, description: event.target.value }))}/></label>
                <label>Executable<div className="factory-check-path"><span title={checkEditor.executable}>{checkEditor.executable || "Not selected"}</span><button type="button" className="factory-text-action" onClick={() => void execute("Selecting executable", async () => { const executable = await window.kripl.pickFactoryCheckExecutable(); if (executable) setCheckEditor(current => current && ({ ...current, executable })); })}>Browse…</button></div></label>
                <label>Arguments (one per line)<textarea rows={3} value={checkEditor.args} onChange={event => setCheckEditor(current => current && ({ ...current, args: event.target.value }))}/></label>
                <label className="factory-worker-checkbox"><input type="checkbox" checked={checkEditor.criticOnly} disabled={phase !== "draft" || snapshot.tasks.length > 0} onChange={event => setCheckEditor(current => current && ({ ...current, criticOnly: event.target.checked, acceptsCriticInput: event.target.checked && current.acceptsCriticInput }))}/>Critic-only experiment</label>
                {snapshot.criticEnabled && <label className="factory-worker-checkbox"><input type="checkbox" checked={checkEditor.requiredAtCompletion} disabled={checkEditor.acceptsCriticInput} onChange={event => setCheckEditor(current => current && ({ ...current, requiredAtCompletion: event.target.checked }))}/>Required final check (blocks completion)</label>}
                {checkEditor.criticOnly && <label className="factory-worker-checkbox"><input type="checkbox" checked={checkEditor.acceptsCriticInput} disabled={checkEditor.requiredAtCompletion} onChange={event => setCheckEditor(current => current && ({ ...current, acceptsCriticInput: event.target.checked }))}/>Allow generated test data on stdin (trusted input driver only)</label>}
                <label>Timeout (seconds)<input type="number" min="1" max="1800" value={checkEditor.timeout} onChange={event => setCheckEditor(current => current && ({ ...current, timeout: event.target.value }))}/></label>
                <div className="factory-actions factory-form-actions"><button type="button" onClick={() => setCheckEditor(null)}>Cancel</button><button type="submit" className="factory-accent" disabled={!checkEditor.description.trim() || !checkEditor.executable}>Approve</button></div>
              </form>}
            </section>
            {snapshot.criticEnabled && !(snapshot.checks ?? []).some(check => check.requiredAtCompletion) && <p className="sidebar-note">No required final executable checks. Register a build or test command before unattended development.</p>}
            {view.recoveryRequired && <p className="factory-warning">Interrupted fabric. Recovery required before execution.</p>}
            {reason && <p className="factory-warning" role="status">{reason}</p>}
            {snapshot.criticEnabled && <section className="factory-revision"><div className="factory-heading"><span>Critic · quality audit</span><button className="factory-text-action" onClick={() => { detailVersion.current++; setDetail({ title: "Critic evidence", kind: "text", text: JSON.stringify({ plan: snapshot.criticPlan, product: snapshot.criticProduct, finalJudge: snapshot.criticFinalJudge, planRelease: snapshot.criticPlanRelease, attempts: snapshot.criticAttempts, repairs: snapshot.criticRepairs, diagnostic: snapshot.criticDiagnostic }, null, 2) }); }}>Evidence</button></div><p>Critic budget: {(view.run.budget.criticSpent ?? 0).toLocaleString()} / {(config?.coordinator.criticTokenBudget ?? view.run.budget.limit)?.toLocaleString() ?? "∞"} tokens</p><p>Plan: {snapshot.criticPlanRelease ? "Released for execution · " : ""}{snapshot.criticPlan ? snapshot.criticPlan.findings.filter(f => f.severity === "blocking").length + " blocking findings" : "Pending"} · Product: {snapshot.criticProduct ? snapshot.criticProduct.probes.filter(p => p.status !== "unavailable").length + " measured experiments, " + snapshot.criticProduct.probes.filter(p => p.status === "failed").length + " failed" : "Pending"} · Final Judge: {snapshot.criticFinalJudge?.verdict ?? "Pending"}</p>{snapshot.criticProduct?.limitations.map((item, index) => <p className="sidebar-note" key={index}>{item}</p>)}{snapshot.criticDiagnostic && <p className="factory-warning">{snapshot.criticDiagnostic}</p>}</section>}
            <section>
              <div className="factory-heading"><span>Tasks</span><button className="icon-button" title="Add task" disabled={!editableTasks} onClick={() => editTask()}>+</button></div>
              {snapshot.tasks.length === 0 && <p className="sidebar-note">No plan yet.</p>}
              {snapshot.tasks.map(task => <div className="factory-task" key={task.definition.id}>
                <button className="factory-row factory-task-open" title={task.status + (task.assignedWorkerId ? " · " + workerName(task.assignedWorkerId) : "") + " · attempts " + task.attempts + "/" + factoryTaskAttemptLimit(task) + (task.definition.dependencies.length ? "\nDepends on: " + task.definition.dependencies.map(taskName).join(", ") : "")} onClick={() => { detailVersion.current++; setDetail({ title: task.definition.title, kind: "text", taskId: task.definition.id, text: [task.definition.instruction, "Write scope: " + task.definition.allowedPaths.join(", "), "Acceptance criteria:", ...task.definition.criteria.map(c => "• " + c.description + " (" + (task.gate?.results.find(r => r.criterionId === c.id)?.status ?? "pending") + ")"), ...(task.judge?.semanticProofs ?? []).map(p => "Judge · " + p.criterionId + ": " + p.rationale), ...(task.judge?.findings ?? []), task.reason ?? "", ...(task.workerDiagnostic ? ["Worker: " + task.workerDiagnostic] : []), ...(task.recoveryDiagnostic ? ["Recovery: " + task.recoveryDiagnostic] : []), ...(task.reviewDiagnostic ? ["Judge validation: " + task.reviewDiagnostic.error, task.reviewDiagnostic.response] : [])].join("\n\n") }); }}><Status value={task.status}/><span>{task.definition.title}</span></button>
                {canApproveCandidate(task) && !fullAuto && phase === "running" && <button className="factory-text-action" disabled={disabled || Boolean(task.manualApproval)} onClick={() => approveCandidate(task)}>{task.manualApproval ? "Approved · Run" : snapshot.autonomousAcceptance ? "Approve manually" : "Approve candidate"}</button>}
                {["held", "failed", "rejected"].includes(task.status) && task.attempts < factoryTaskAttemptLimit(task) && phase === "running" && <button className="factory-text-action" disabled={disabled} onClick={() => { if (!canApproveCandidate(task) || window.confirm("Discard the current candidate and spend another Worker attempt?")) command("retry", { taskId: task.definition.id }); }}>Retry</button>}
              </div>)}
            </section>
            {Boolean(snapshot.retiredTasks?.length) && <section className="factory-revision"><div className="factory-heading"><span>Replaced tasks · {snapshot.retiredTasks?.length}</span></div>{snapshot.retiredTasks?.map(item => <button key={item.task.definition.id} className="factory-row" title={item.reason} onClick={() => { detailVersion.current++; setDetail({ title: "Replaced · " + item.task.definition.title, kind: "text", text: JSON.stringify(item, null, 2) }); }}><span title="Replaced">↪</span><span>{item.task.definition.title} · {item.replacementIds.length} replacement tasks</span></button>)}</section>}
            {snapshot.phase === "draft" && snapshot.tasks.length === 0 && (snapshot.planDiscovery || snapshot.lastPlanDiagnostic) && <div className="factory-heading"><span>Planning</span><button className="factory-text-action" disabled={disabled || view.run.budget.uncertain > 0 || view.run.budget.reserved > 0} onClick={() => { if (window.confirm("Discard saved discovery and rejected plan? Spent token budget is not restored.")) command("reset-planning"); }}>Start fresh</button></div>}
            {snapshot.planDiscovery && snapshot.tasks.length === 0 && <div className="factory-heading"><span>Repository review saved</span><button className="factory-text-action" onClick={() => { detailVersion.current++; setDetail({ title: "Director discovery", kind: "text", text: snapshot.planDiscovery!.summary }); }}>View</button></div>}
            {snapshot.lastPlanDiagnostic && <section className="factory-revision">
              <div className="factory-heading"><span>Director · rejected plan</span><button className="factory-text-action" onClick={() => { const diagnostic = snapshot.lastPlanDiagnostic!; detailVersion.current++; setDetail({ title: "Director response", kind: "text", text: diagnostic.error + "\n\n" + diagnostic.response }); }}>View response</button></div>
              <p>{snapshot.lastPlanDiagnostic.error}</p>
              <p className="sidebar-note">Attempt {snapshot.lastPlanDiagnostic.attempt} · {snapshot.lastPlanDiagnostic.tokens?.toLocaleString() ?? "Unknown"} tokens</p>
            </section>}
            {pendingRevision && <section className="factory-revision">
              <div className="factory-heading"><span>Proposed plan revision</span></div>
              <p>{pendingRevision.request}</p>{pendingRevision.replacement && <p>Replace {taskName(pendingRevision.replacement.taskId)} → {pendingRevision.replacement.completionTaskId}: {pendingRevision.replacement.reason}</p>}
              {pendingRevision.tasks.map(task => <button key={task.id} className="factory-row" onClick={() => { detailVersion.current++; setDetail({ title: task.title, kind: "text", text: JSON.stringify(task, null, 2) }); }}><span>{snapshot.tasks.some(item => item.definition.id === task.id) ? "M" : "A"}</span><span>{task.title}</span></button>)}
              <div className="factory-actions factory-form-actions"><button disabled={disabled} onClick={() => command("discard-revision")}>Discard</button><button className="factory-accent" disabled={disabled} onClick={() => command("apply-revision")}>Apply revision</button></div>
            </section>}
            {phase === "draft" && snapshot.definition.autonomy === "strict-plan" && snapshot.tasks.length === 0 && <section className="factory-owner-plan"><label>Owner plan (JSON)<textarea rows={7} value={ownerPlan} onChange={event => setOwnerPlan(event.target.value)} /></label><button className="factory-text-action" disabled={disabled || !ownerPlan.trim()} onClick={() => command("owner-plan", { text: ownerPlan })}>Submit plan</button></section>}
          </div>
        ) : <div className="factory-empty"><p>{workspace?.gitRepository ? "Create or select a fabric." : "Open a Git project to use Factory."}</p></div>}
        {snapshot && !creating && !detail && !taskEditor && snapshot.tasks.length > 0 && phase !== "completed" && phase !== "stopped" && !pendingRevision && <form className="factory-director-input" onSubmit={event => { event.preventDefault(); command(snapshot.definition.autonomy === "strict-plan" ? "owner-revision" : "replan", { text: directorRequest }); }}>
          <textarea aria-label="Revise plan" rows={2} placeholder={snapshot.definition.autonomy === "strict-plan" ? "Owner plan revision (JSON)" : "Ask Director to revise the plan…"} value={directorRequest} maxLength={snapshot.definition.autonomy === "strict-plan" ? 524288 : 32768} onChange={event => setDirectorRequest(event.target.value)} />
          <button type="submit" className="factory-text-action" disabled={disabled || !directorRequest.trim()}>Revise</button>
        </form>}
        {snapshot && view && !creating && !detail && !taskEditor && <footer className="factory-resources" title={"Charged: " + view.run.budget.spent + " · Estimated: " + (view.run.budget.estimated ?? 0) + " · Reserved: " + view.run.budget.reserved + " · Remaining: " + (view.run.budget.remaining ?? "Unlimited") + " · Uncertain reservations: " + view.run.budget.uncertain}><span>{view.run.budget.spent.toLocaleString()} / {view.run.budget.limit?.toLocaleString() ?? "∞"} tokens{view.run.budget.estimated ? " (est. " + view.run.budget.estimated.toLocaleString() + ")" : ""}</span>{view.run.budget.limit !== null && <span className="factory-resource-track"><i style={{ width: Math.min(100, (view.run.budget.spent + view.run.budget.reserved) / view.run.budget.limit * 100) + "%" }}/></span>}{view.run.budget.uncertain > 0 && <span className="factory-warning-inline">Usage unresolved</span>}<label className="factory-auto-confirm" title="Automatically allow workspace read/write requests within task scope and decline remaining interactions without waiting. Explicit denials and acceptance checks remain enforced. Keeps the computer awake during execution."><input type="checkbox" checked={snapshot.autoConfirmRequests === true} disabled={disabled || phase === "completed" || phase === "stopped"} onChange={event => { if (!event.target.checked || window.confirm("Allow routine workspace requests automatically, decline other interactions without waiting, and keep the computer awake? Explicit denials and acceptance checks still apply.")) command("auto-confirm", { enabled: event.target.checked }); }}/>Auto-confirm requests</label><label className="factory-auto-confirm" title="Allow independent Judge to assess criteria without approved executable checks. With Auto-confirm, recover held/failed tasks and estimate missing usage after confirmed termination. Failed or unavailable automated checks never count as passed."><input type="checkbox" checked={snapshot.autonomousAcceptance === true} disabled={disabled || phase === "completed" || phase === "stopped"} onChange={event => { if (!event.target.checked || window.confirm("Allow Judge to assess criteria by code and artifact inspection instead of owner approval? With Auto-confirm, automatic recovery may charge explicitly labeled estimated usage. This is not a substitute for running tests.")) command("autonomous-acceptance", { enabled: event.target.checked }); }}/>Autonomous acceptance</label></footer>}
      </main>

      <aside className="session-rail factory-right">
        <section className="factory-fabrics">
          <div className="factory-heading"><span>Fabrics</span><button className="icon-button" title="New fabric" disabled={Boolean(busy || execution || !workspace?.gitRepository)} onClick={() => { detailVersion.current++; setDetail(null); setWorkerEditor(null); setCheckEditor(null); setTaskEditor(null); setCreating(true); setError(""); }}>+</button></div>
          {runs.length === 0 && <p className="sidebar-note">No fabrics for this project.</p>}
          <div className="factory-scroll">{runs.map(run => <div key={run.id}><button className={"factory-row factory-run-row" + (selectedId === run.id && !creating ? " selected" : "")} disabled={Boolean(busy || execution)} onClick={() => selectRun(run.id)} onContextMenu={event => { event.preventDefault(); if (busy || execution) return; if (selectedRef.current !== run.id) selectRun(run.id); setFabricMenu(run.id); }} title={run.name + " · " + run.phase + (run.recoveryRequired ? " · Recovery required" : "")}><Status value={run.phase}/><span>{run.name}</span></button>{selectedId === run.id && !creating && <div className="factory-run-actions"><button type="button" className="factory-text-action" disabled={Boolean(busy || execution)} onClick={() => setFabricMenu(fabricMenu === run.id ? null : run.id)} title="Fabric actions">…</button>{fabricMenu === run.id && <button type="button" className="factory-text-action" disabled={!view || Boolean(busy || execution)} onClick={() => { setFabricMenu(null); command("delete"); }}>Delete fabric</button>}</div>}</div>)}</div>
        </section>
        {projects}
      </aside>
    </div>
  );
}
