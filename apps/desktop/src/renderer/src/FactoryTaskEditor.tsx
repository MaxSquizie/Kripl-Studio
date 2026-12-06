import type { FactoryConfiguredCheck, FactoryCriterion, FactoryTaskDefinition, FactoryTaskState } from "@kripl/core";
import { useState } from "react";

interface FactoryTaskEditorProps {
  initial: FactoryTaskDefinition;
  tasks: FactoryTaskState[];
  checks: FactoryConfiguredCheck[];
  disabled: boolean;
  onCancel(): void;
  onSave(task: FactoryTaskDefinition): void;
}

export function FactoryTaskEditor({ initial, tasks, checks, disabled, onCancel, onSave }: FactoryTaskEditorProps) {
  const [title, setTitle] = useState(initial.title);
  const [instruction, setInstruction] = useState(initial.instruction);
  const [paths, setPaths] = useState(initial.allowedPaths.join("\n"));
  const [dependencies, setDependencies] = useState(initial.dependencies);
  const [criteria, setCriteria] = useState<FactoryCriterion[]>(() => structuredClone(initial.criteria));
  const [attempts, setAttempts] = useState(String(initial.maxAttempts));

  function updateCriterion(id: string, update: Partial<FactoryCriterion>) {
    setCriteria(current => current.map(criterion => criterion.id === id ? { ...criterion, ...update } : criterion));
  }

  function addCriterion() {
    setCriteria(current => {
      let number = 1;
      while (current.some(criterion => criterion.id === "criterion-" + number)) number++;
      return [...current, { id: "criterion-" + number, description: "", proof: { kind: "manual" } }];
    });
  }

  const allowedPaths = paths.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  const maxAttempts = Number(attempts);
  const valid = title.trim() && instruction.trim() && allowedPaths.length > 0 && criteria.length > 0 &&
    criteria.every(criterion => { const proof = criterion.proof; return criterion.description.trim() && (proof.kind === "manual" || checks.some(check => check.id === proof.checkId)); }) &&
    Number.isSafeInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 5;

  return (
    <form className="factory-create factory-task-editor" onSubmit={event => {
      event.preventDefault();
      if (disabled || !valid) return;
      onSave({
        id: initial.id, title: title.trim(), instruction: instruction.trim(),
        allowedPaths: [...new Set(allowedPaths)], dependencies: [...new Set(dependencies)],
        criteria: criteria.map(criterion => ({ ...criterion, description: criterion.description.trim() })),
        maxAttempts
      });
    }}>
      <label>Title<input autoFocus required maxLength={512} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>Instruction<textarea required rows={4} maxLength={32768} value={instruction} onChange={event => setInstruction(event.target.value)} /></label>
      <label title="Use repository-relative files or directories with a trailing slash.">Write scope<textarea required rows={3} value={paths} placeholder={"src/\ntests/example.test.ts"} onChange={event => setPaths(event.target.value)} /></label>
      {tasks.some(task => task.definition.id !== initial.id) && <fieldset className="factory-dependency-list">
        <legend>Dependencies</legend>
        {tasks.filter(task => task.definition.id !== initial.id).map(task => <label key={task.definition.id}><input type="checkbox" checked={dependencies.includes(task.definition.id)} onChange={event => setDependencies(current => event.target.checked ? [...current, task.definition.id] : current.filter(id => id !== task.definition.id))}/>{task.definition.title}</label>)}
      </fieldset>}
      <div className="factory-heading"><span>Acceptance criteria</span><button type="button" className="icon-button" disabled={disabled || criteria.length >= 64} title="Add criterion" onClick={addCriterion}>+</button></div>
      {criteria.map(criterion => <div className="factory-criterion-editor" key={criterion.id}>
        <input aria-label="Criterion description" required maxLength={32768} value={criterion.description} placeholder="Expected result" onChange={event => updateCriterion(criterion.id, { description: event.target.value })}/>
        <select aria-label="Criterion proof" value={criterion.proof.kind === "check" ? criterion.proof.checkId : ""} onChange={event => updateCriterion(criterion.id, { proof: event.target.value ? { kind: "check", checkId: event.target.value } : { kind: "manual" } })}>
          <option value="">Manual</option>
          {checks.map(check => <option key={check.id} value={check.id}>{check.description}</option>)}
        </select>
        <button type="button" className="icon-button" disabled={criteria.length === 1} title="Remove criterion" onClick={() => setCriteria(current => current.filter(item => item.id !== criterion.id))}>×</button>
      </div>)}
      <label>Maximum attempts<input type="number" min="1" max="5" value={attempts} onChange={event => setAttempts(event.target.value)} /></label>
      <div className="factory-actions factory-form-actions"><button type="button" disabled={disabled} onClick={onCancel}>Cancel</button><button type="submit" className="factory-accent" disabled={disabled || !valid}>{tasks.length ? "Propose change" : "Create task"}</button></div>
    </form>
  );
}
