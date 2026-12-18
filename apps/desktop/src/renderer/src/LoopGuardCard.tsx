import type { DesktopRuntimeSettings, LoopGuardSettings } from "@kripl/core";
import { memo, useEffect, useId, useState } from "react";

// Guard defaults, shown as placeholders so an empty field reads as "default".
const DEFAULTS = {
  semanticThreshold: 0.7,
  semanticMinTokens: 40,
  textualNgramSize: 16,
  textualNgramRepeats: 6,
  textualRepeats: 3,
  textualPeriodMax: 64,
  agenticRepeatThreshold: 3
} as const;

type NumericKey = keyof typeof DEFAULTS;

// Advanced knobs are rendered as compact sliders (label + value on one line, the
// track below) so the whole set fits inside the settings window without clipping.
// The explanatory hint lives in the tooltip (title) to save vertical space.
const SLIDER_FIELDS: Array<{ key: NumericKey; label: string; hint: string; min: number; max: number; step: number }> = [
  { key: "semanticMinTokens", label: "Semantic min tokens", hint: "Reasoning shorter than this is never compared.", min: 1, max: 200, step: 1 },
  { key: "textualNgramSize", label: "N-gram size", hint: "Length of the repeated token sequence.", min: 2, max: 64, step: 1 },
  { key: "textualNgramRepeats", label: "N-gram repeats", hint: "Occurrences before a repeated sequence is a loop.", min: 1, max: 20, step: 1 },
  { key: "textualRepeats", label: "Text repeats", hint: "Consecutive identical blocks before a loop.", min: 1, max: 12, step: 1 },
  { key: "textualPeriodMax", label: "Period max", hint: "Longest repetition period considered.", min: 1, max: 256, step: 1 },
  { key: "agenticRepeatThreshold", label: "Tool repeats", hint: "Identical tool calls before an agentic loop.", min: 1, max: 12, step: 1 }
];

function cloneLoopGuard(settings: LoopGuardSettings | undefined): LoopGuardSettings {
  return settings ? { ...settings } : {};
}

export const LoopGuardCard = memo(function LoopGuardCard({
  settings,
  onApply
}: {
  settings: DesktopRuntimeSettings;
  onApply(next: LoopGuardSettings): Promise<void>;
}) {
  const [draft, setDraft] = useState<LoopGuardSettings>(() => cloneLoopGuard(settings.loopGuard));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const thresholdId = useId();

  useEffect(() => {
    setDraft(cloneLoopGuard(settings.loopGuard));
    setError("");
  }, [settings.loopGuard]);

  const enabled = draft.enabled ?? true;
  const hardBreak = draft.hardBreak ?? false;
  const dirty = JSON.stringify(draft) !== JSON.stringify(cloneLoopGuard(settings.loopGuard));

  function setEnabled(next: boolean) {
    setDraft((current) => ({ ...current, enabled: next }));
  }

  function setHardBreak(next: boolean) {
    setDraft((current) => ({ ...current, hardBreak: next }));
  }

  function setThreshold(value: number) {
    setDraft((current) => ({ ...current, semanticThreshold: value }));
  }

  function setNumeric(key: NumericKey, value: number | undefined) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function apply() {
    setSaving(true);
    setError("");
    try {
      await onApply({ ...draft });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }

  const threshold = draft.semanticThreshold ?? DEFAULTS.semanticThreshold;

  return (
    <div className="settings-embedded loop-guard-card">
      <div className="permission-settings-body loop-guard-body">
        <div className="model-tuning-field loop-guard-enable">
          <span>Loop guard</span>
          <div className="temperature-row">
            <input
              type="checkbox"
              id={`${thresholdId}-enabled`}
              checked={enabled}
              disabled={saving}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <label htmlFor={`${thresholdId}-enabled`}>
              {enabled ? "On — stops runaway reasoning" : "Off — never intervenes"}
            </label>
          </div>
        </div>

        <div className="model-tuning-field loop-guard-enable">
          <span>Hard break on loop</span>
          <div className="temperature-row">
            <input
              type="checkbox"
              id={`${thresholdId}-hardbreak`}
              checked={hardBreak}
              disabled={!enabled || saving}
              onChange={(event) => setHardBreak(event.target.checked)}
            />
            <label htmlFor={`${thresholdId}-hardbreak`}>
              {hardBreak
                ? "On — interrupt the run once, then continue with a correction"
                : "Off — steer the agent out of the loop (recoverable)"}
            </label>
          </div>
          <p className="settings-hint">
            Hard break aborts the stuck run a single time per turn, then sends a correction prompt so the agent finishes the task. Off by default; the recoverable steer is gentler.
          </p>
        </div>

        <div className="model-tuning-field">
          <span>Semantic similarity threshold</span>
          <div className="temperature-row">
            <input
              type="range"
              id={thresholdId}
              aria-label="Semantic similarity threshold"
              min={0.5}
              max={1}
              step={0.01}
              disabled={!enabled || saving}
              value={threshold}
              onChange={(event) => setThreshold(Number(event.target.value))}
            />
            <span className="temperature-value">{threshold.toFixed(2)}</span>
          </div>
          <p className="settings-hint">
            Higher = less sensitive. Raise it if the guard stops reasoning that is only rephrased, not looped.
          </p>
        </div>

        <details className="permission-settings loop-guard-advanced">
          <summary>Advanced thresholds</summary>
          <div className="permission-settings-body loop-guard-grid">
            {SLIDER_FIELDS.map((field) => {
              const value = draft[field.key] ?? DEFAULTS[field.key];
              return (
                <div className="model-tuning-field loop-guard-adv-field" key={field.key}>
                  <div className="loop-guard-adv-head">
                    <span>{field.label}</span>
                    <span className="temperature-value">{value}</span>
                  </div>
                  <input
                    type="range"
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    disabled={!enabled || saving}
                    value={value}
                    title={field.hint}
                    aria-label={`${field.label} (default ${DEFAULTS[field.key]})`}
                    onChange={(event) => setNumeric(field.key, Number(event.target.value))}
                  />
                </div>
              );
            })}
          </div>
        </details>
      </div>

      {error && <p className="probe-result error" role="alert">{error}</p>}

      <div className="settings-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={!dirty || saving}
          onClick={() => {
            setDraft(cloneLoopGuard(settings.loopGuard));
            setError("");
          }}
        >
          Reset
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={!dirty || saving}
          onClick={() => void apply()}
        >
          {saving ? "Applying…" : "Apply loop guard"}
        </button>
      </div>

      {dirty ? (
        <p className="settings-hint">
          Applied live to the running agent — your current task is not interrupted.
        </p>
      ) : (
        <p className="settings-hint">
          Change a setting above to enable Apply. Applied settings are saved and take effect live.
        </p>
      )}
    </div>
  );
});