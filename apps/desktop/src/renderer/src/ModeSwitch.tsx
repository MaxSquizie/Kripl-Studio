export type StudioMode = "agent" | "factory";

export function ModeSwitch({ mode, onChange }: { mode: StudioMode; onChange(mode: StudioMode): void }) {
  return (
    <div className={"panel-heading studio-mode " + mode} role="group" aria-label="Studio mode">
      <button type="button" aria-pressed={mode === "agent"} onClick={() => onChange("agent")}>Agent</button>
      <button type="button" aria-pressed={mode === "factory"} onClick={() => onChange("factory")}>Factory</button>
      <svg className="studio-mode-wave" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
        <path d="M1 4 C22 4 25 1 50 1 S78 4 99 4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    </div>
  );
}
