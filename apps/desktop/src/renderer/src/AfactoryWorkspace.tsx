import { useState, useEffect, useRef } from "react";
import type { AfactoryAction, AfactoryResult, AfactoryTarget } from "../../shared/afactory";

const initial = (): AfactoryTarget => {
  try {
    const stored = JSON.parse(localStorage.getItem("kripl-afactory-target") ?? "{}");
    return { distribution: typeof stored.distribution === "string" ? stored.distribution : "Ubuntu", repository: typeof stored.repository === "string" ? stored.repository : "", taskId: typeof stored.taskId === "string" ? stored.taskId : "kripl-task" };
  } catch { return { distribution: "Ubuntu", repository: "", taskId: "kripl-task" }; }
};

export function AfactoryWorkspace({ active, onBack }: { active: boolean; onBack(): void }) {
  const [target, setTarget] = useState(initial);
  const [goal, setGoal] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [structuredAcceptance, setStructuredAcceptance] = useState(false);
  const [branch, setBranch] = useState("");
  const [worktree, setWorktree] = useState("");
  const [previousTaskId, setPreviousTaskId] = useState("");
  const [planId, setPlanId] = useState("");
  const [response, setResponse] = useState<AfactoryResult | null>(null);
  const [status, setStatus] = useState<AfactoryResult | null>(null);
  const [busy, setBusy] = useState<AfactoryAction | "">("");
  const [error, setError] = useState("");
  const pending = useRef(false);
  const reading = useRef(false);

  useEffect(() => { localStorage.setItem("kripl-afactory-target", JSON.stringify(target)); setPlanId(""); setStatus(null); setResponse(null); }, [target]);
  async function refresh() {
    if (reading.current || !target.repository) return;
    reading.current = true;
    try { setStatus(await window.kripl.afactory({ ...target, action: "status" })); }
    catch (failure) { setError(String(failure)); }
    finally { reading.current = false; }
  }
  useEffect(() => {
    if (!active || (busy !== "run" && busy !== "retry-gate")) return;
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [active, busy, target]);

  async function act(action: AfactoryAction) {
    if (action === "cancel") {
      try { setResponse(await window.kripl.afactory({ ...target, action })); await refresh(); } catch (failure) { setError(String(failure)); }
      return;
    }
    if (pending.current) return;
    pending.current = true;
    setBusy(action); setError("");
    if (action === "plan" || action === "inspect" || action === "continue") setPlanId("");
    try {
      const value = await window.kripl.afactory({ ...target, action, ...(action === "plan" ? { goal, acceptance: acceptance.split("\n").map(item => item.trim()).filter(Boolean), structuredAcceptance } : {}), ...(action === "run" ? { planId } : {}), ...(action === "deliver" ? { branch, worktree } : {}), ...(action === "continue" ? { previousTaskId } : {}) });
      setResponse(value);
      if (["plan", "inspect", "continue"].includes(action) && value.exitCode === 0 && value.document?.schema === "af/task-inspection@25" && typeof value.document.plan_id === "string") setPlanId(value.document.plan_id);
      if (action === "status") setStatus(value);
      if (action === "run" || action === "retry-gate") await refresh();
    } catch (failure) { setError(String(failure)); }
    finally { pending.current = false; setBusy(""); }
  }
  const enabled = !!target.repository.trim() && !!target.taskId.trim() && !!target.distribution.trim();
  const update = (key: keyof AfactoryTarget, value: string) => setTarget(current => ({ ...current, [key]: value }));
  return <div className="workspace factory-workspace" hidden={!active} style={active ? { display: "flex", flexDirection: "column", padding: 18, gap: 12, overflow: "auto" } : undefined}>
    <div className="factory-heading"><span>Afactory · Experimental WSL2 backend</span><button type="button" onClick={onBack}>Kripl native</button></div>
    <p className="sidebar-note">Native afactory runtime. Requires the pinned kripl-af binary, a committed .af catalog and an explicitly configured local Pi provider inside WSL. External execution follows that catalog, not Kripl permissions. No automatic provider or policy changes.</p>
    <div className="factory-check-editor">
      <label>WSL distribution<input value={target.distribution} disabled={!!busy} onChange={event => update("distribution", event.target.value)}/></label>
      <label>Linux repository path<input placeholder="/home/user/project" value={target.repository} disabled={!!busy} onChange={event => update("repository", event.target.value)}/></label>
      <label>Task ID<input value={target.taskId} disabled={!!busy} onChange={event => update("taskId", event.target.value)}/></label>
      <label>Objective<textarea rows={5} value={goal} disabled={!!busy} onChange={event => { setGoal(event.target.value); setPlanId(""); }}/></label>
      <label>Acceptance criteria (one per line)<textarea rows={4} value={acceptance} disabled={!!busy} onChange={event => { setAcceptance(event.target.value); setPlanId(""); }}/></label>
      <label className="factory-worker-checkbox"><input type="checkbox" checked={structuredAcceptance} disabled={!!busy} onChange={event => { setStructuredAcceptance(event.target.checked); setPlanId(""); }}/>Structured native acceptance (only for pipelines with acceptance input)</label>
    </div>
    <div className="factory-actions">
      <button disabled={!enabled || !!busy} onClick={() => void act("doctor")}>Doctor</button>
      <button disabled={!enabled || !!busy || !goal.trim() || !acceptance.trim()} onClick={() => void act("plan")}>Capture plan</button>
      <button disabled={!enabled || !!busy} onClick={() => void act("inspect")}>Inspect saved task</button>
      <button className="factory-accent" disabled={!enabled || !!busy || !planId} onClick={() => void act("run")}>Run / resume</button>
      <button disabled={!enabled || !!busy} onClick={() => void act("status")}>Status</button>
      <button disabled={!enabled || (!!busy && busy !== "run" && busy !== "retry-gate")} onClick={() => void act("cancel")}>Cancel task</button>
      <button disabled={!enabled || !!busy} onClick={() => void act("retry-gate")}>Retry gate</button>
      <button disabled={!enabled || !!busy} onClick={() => void act("report")}>Report</button>
    </div>
    <div className="factory-check-editor">
      <label>Continue from previous task<input placeholder="prior-task-id" value={previousTaskId} disabled={!!busy} onChange={event => setPreviousTaskId(event.target.value)}/></label>
      <button disabled={!enabled || !!busy || !previousTaskId || previousTaskId === target.taskId} onClick={() => void act("continue")}>Capture continuation</button>
      <label>Delivery branch<input placeholder="af/kripl-task" value={branch} disabled={!!busy} onChange={event => setBranch(event.target.value)}/></label>
      <label>New Linux worktree<input placeholder="/home/user/result" value={worktree} disabled={!!busy} onChange={event => setWorktree(event.target.value)}/></label>
      <button disabled={!enabled || !!busy || !branch || !worktree} onClick={() => void act("deliver")}>Deliver verified result</button>
    </div>
    {busy && <p className="sidebar-note">Afactory: {busy}. Native task limits and recovery apply.</p>}
    {error && <p className="factory-warning">{error}</p>}
    {status && <><div className="factory-heading">Live native status · exit {status.exitCode}</div><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 240, overflow: "auto" }}>{JSON.stringify(status.document ?? status.output, null, 2)}{"\n"}{status.diagnostic}</pre></>}
    {response && <><div className="factory-heading"><span>Native response · exit {response.exitCode}</span><button onClick={() => void navigator.clipboard.writeText(JSON.stringify(response, null, 2))}>Copy</button></div><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", flex: "1 0 240px", overflow: "auto" }}>{JSON.stringify(response.document ?? response.output, null, 2)}{"\n"}{response.diagnostic}</pre></>}
  </div>;
}
