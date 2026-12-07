import { useLayoutEffect, useRef, useState } from "react";

export type WorkspaceMode = "agent" | "factory";

const MODE_OPTIONS: ReadonlyArray<{ id: WorkspaceMode; label: string }> = [
  { id: "agent", label: "Agent" },
  { id: "factory", label: "Factory" }
];

interface ModeSwitchProps {
  mode: WorkspaceMode;
  onChange(mode: WorkspaceMode): void;
}

export function ModeSwitch({ mode, onChange }: ModeSwitchProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Partial<Record<WorkspaceMode, HTMLButtonElement | null>>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const track = trackRef.current;
    const active = optionRefs.current[mode];
    if (!track || !active) return;

    const measure = (): void => {
      const trackBox = track.getBoundingClientRect();
      const box = active.getBoundingClientRect();
      setIndicator({ left: box.left - trackBox.left, width: box.width });
    };
    measure();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(track);
      observer.observe(active);
    }
    return () => observer?.disconnect();
  }, [mode]);

  return (
    <div className="mode-switch" ref={trackRef} role="tablist" aria-label="Workspace mode">
      {MODE_OPTIONS.map((option) => (
        <button
          key={option.id}
          type="button"
          role="tab"
          aria-selected={mode === option.id}
          ref={(node) => {
            optionRefs.current[option.id] = node;
          }}
          className={"mode-switch-option" + (mode === option.id ? " active" : "")}
          onClick={() => {
            if (option.id !== mode) onChange(option.id);
          }}
        >
          {option.label}
        </button>
      ))}
      {indicator && (
        <span
          className="mode-switch-indicator"
          style={{ left: indicator.left, width: indicator.width }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}