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

const NUMERIC_FIELDS: Array<{ key: NumericKey; label: string; hint: string; min: number; step: number }> = [
  { key: "semanticMinTokens", label: "Semantic min tokens", hint: "Reasoning shorter than this is never compared.", min: 1, step: 1 },
  { key: "textualNgramSize", label: "N-gram size", hint: "Length of the repeated token sequence.", min: 2, step: 1 },
  { key: "textualNgramRepeats", label: "N-gram repeats", hint: "Occurrences before a repeated sequence is a loop.", min: 1, step: 1 },
  { key: "textualRepeats", label: "Text repeats", hint: "Consecutive identical blocks before a loop.", min: 1, step: 1 },
  { key: "textualPeriodMax", label: "Period max", hint: "Longest repetition period considered.", min: 1, step: 1 },
  { key: "agenticRepeatThreshold", label: "Tool repeats", hint: "Identical tool calls before an agentic loop.", min: 1, step: 1 }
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
  const dirty = JSON.stringify(draft) !== JSON.stringify(cloneLoopGuard(settings.loopGuard));

  function setEnabled(next: boolean) {
    setDraft((current) => ({ ...current, enabled: next }));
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

        <details className="permission-settings">
          <summary>Advanced thresholds</summary>
          <div className="permission-settings-body loop-guard-grid">
            {NUMERIC_FIELDS.map((field) => (
              <label className="model-tuning-field" key={field.key}>
                <span>{field.label}</span>
                <input
                  type="number"
                  min={field.min}
                  step={field.step}
                  inputMode="numeric"
                  disabled={!enabled || saving}
                  value={draft[field.key] ?? ""}
                  placeholder={String(DEFAULTS[field.key])}
                  title={field.hint}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (!raw) setNumeric(field.key, undefined);
                    else {
                      const value = Number(raw);
                      if (Number.isSafeInteger(value) && value >= field.min) setNumeric(field.key, value);
                    }
                  }}
                />
                <small className="settings-hint">{field.hint}</small>
              </label>
            ))}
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

      {dirty && (
        <p className="settings-hint">
          Applied live to the running agent — your current task is not interrupted.
        </p>
      )}
    </div>
  );
});