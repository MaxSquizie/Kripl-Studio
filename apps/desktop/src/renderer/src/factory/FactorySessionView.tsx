import { useEffect, useMemo, useState } from "react";
import { CollapsibleDetails } from "../CollapsibleDetails";
import type {
  FactoryExecutionActivity,
  FactoryTokenReservationRecord,
  FactoryTurnActivity
} from "./factory-ipc";

const SESSION_POLL_MS = 3_000;

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString();
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function sessionKey(turn: FactoryTurnActivity): string {
  return `${turn.role}|${turn.modelId}|${turn.startedAt}`;
}

function collectTurns(activity: FactoryExecutionActivity): FactoryTurnActivity[] {
  const merged = new Map<string, FactoryTurnActivity>();
  const candidates = [...activity.activeTurns];
  if (activity.lastTurn !== null) candidates.push(activity.lastTurn);
  for (const turn of candidates) {
    const key = sessionKey(turn);
    const existing = merged.get(key);
    if (existing === undefined || (existing.phase === "running" && turn.phase !== "running")) {
      merged.set(key, turn);
    }
  }
  return [...merged.values()].sort((left, right) => right.startedAt - left.startedAt);
}

interface ContextFill {
  fraction: number | null;
  used: number | null;
  limit: number | null;
}

function contextFillOf(turn: FactoryTurnActivity): ContextFill {
  const limit =
    typeof turn.contextWindow === "number" && turn.contextWindow > 0 ? turn.contextWindow : null;
  const used =
    typeof turn.contextTokens === "number" && turn.contextTokens >= 0 ? turn.contextTokens : null;
  if (limit === null || used === null) return { fraction: null, used, limit };
  return { fraction: Math.min(1, used / limit), used, limit };
}

interface FactorySessionViewProps {
  runId: string | null;
}

export function FactorySessionView({ runId }: FactorySessionViewProps) {
  const [activity, setActivity] = useState<FactoryExecutionActivity | null>(null);
  const [error, setError] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  useEffect(() => {
    setActivity(null);
    setError("");
    setExpandedKey(null);
    if (runId === null) return;
    let cancelled = false;
    const poll = async (): Promise<void> => {
      try {
        const snapshot = await window.kripl.factoryExecutionActivity(runId);
        if (cancelled) return;
        setActivity(snapshot);
        setError("");
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), SESSION_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [runId]);

  const turns = useMemo(() => (activity === null ? [] : collectTurns(activity)), [activity]);
  const reservations = useMemo<FactoryTokenReservationRecord[]>(
    () => (activity === null ? [] : activity.reservations),
    [activity]
  );

  return (
    <CollapsibleDetails
      className="status-card session-card factory-session-card"
      bodyClassName="factory-session-body"
      summary={
        <span className="session-heading">
          <span className="eyebrow">Agent sessions</span>
          <span className="chevrons" aria-hidden="true">
            <svg className="chevron-down" width="14" height="9" viewBox="0 0 14 9" fill="none">
              <path d="M2 2.5l5 5 5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <svg className="chevron-up" width="14" height="9" viewBox="0 0 14 9" fill="none">
              <path d="M2 6.5l5-5 5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </span>
      }
    >
      {error !== "" && <p className="sidebar-note fabric-error">{error}</p>}
      {error === "" && runId === null && (
        <p className="sidebar-note">Select a fabric to watch its agent sessions.</p>
      )}
      {error === "" && runId !== null && activity === null && (
        <p className="sidebar-note">Loading sessions…</p>
      )}
      {error === "" && activity !== null && turns.length === 0 && reservations.length === 0 && (
        <p className="sidebar-note">No agent sessions yet.</p>
      )}
      {activity !== null && error === "" && (
        <>
          {turns.length > 0 && (
            <div className="factory-session-list">
              {turns.map((turn) => {
                const key = sessionKey(turn);
                const expanded = expandedKey === key;
                const fill = contextFillOf(turn);
                const usedTokens =
                  typeof turn.usedTokens === "number" && turn.usedTokens >= 0
                    ? turn.usedTokens
                    : null;
                const elapsed =
                  turn.finishedAt === null ? Date.now() - turn.startedAt : turn.finishedAt - turn.startedAt;
                return (
                  <div key={key} className={"factory-session-row" + (expanded ? " expanded" : "")}>
                    <button
                      type="button"
                      className="factory-session-open"
                      onClick={() => setExpandedKey(expanded ? null : key)}
                    >
                      <span className="factory-session-title">
                        <span className="factory-session-role">{turn.role}</span>
                        <span className="factory-session-model" title={turn.modelId}>
                          {turn.modelId}
                        </span>
                        <span className={"factory-session-phase " + turn.phase}>{turn.phase}</span>
                      </span>
                      <span className="factory-session-meta">
                        <span title={`started at ${formatClock(turn.startedAt)}`}>
                          {turn.phase === "running"
                            ? `running · ${formatDuration(elapsed)}`
                            : `${formatClock(turn.startedAt)} · ${formatDuration(elapsed)}`}
                        </span>
                        <span
                          title={
                            fill.limit === null
                              ? "context window not reported"
                              : `${formatTokens(fill.used ?? 0)} of ${formatTokens(fill.limit)}`
                          }
                        >
                          {fill.fraction === null
                            ? "context unknown"
                            : `context ${Math.round(fill.fraction * 100)}%`}
                          {" · "}
                          {usedTokens === null ? "tokens unknown" : `${formatTokens(usedTokens)} tokens`}
                        </span>
                      </span>
                      {fill.fraction !== null && (
                        <span className="factory-session-fill" aria-hidden="true">
                          <span
                            className={
                              "factory-session-fill-bar" +
                              (fill.fraction >= 0.9 ? " warn" : "")
                            }
                            style={{ width: `${Math.round(fill.fraction * 100)}%` }}
                          />
                        </span>
                      )}
                    </button>
                    {expanded && (
                      <div className="factory-session-detail">
                        <span>
                          started {formatClock(turn.startedAt)}
                          {turn.finishedAt === null ? "" : ` · finished ${formatClock(turn.finishedAt)}`}
                          {" · "}
                          {turn.phase === "running"
                            ? `${formatDuration(Date.now() - turn.startedAt)} elapsed`
                            : formatDuration(elapsed)}
                        </span>
                        <span title={turn.modelId}>{turn.modelId}</span>
                        <span>
                          {fill.limit === null
                            ? "context window not reported by the host"
                            : `context ${formatTokens(fill.used ?? 0)} / ${formatTokens(fill.limit)}`}
                          {" · "}
                          {usedTokens === null
                            ? "token usage unknown"
                            : `${formatTokens(usedTokens)} tokens used`}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {reservations.length > 0 && (
            <div className="factory-session-reservations">
              <span className="eyebrow">Reservations</span>
              <div className="factory-session-reservation-list">
                {reservations.map((reservation) => (
                  <div
                    key={reservation.attemptId}
                    className={
                      "factory-session-reservation" +
                      (reservation.status === "uncertain" ? " uncertain" : "")
                    }
                    title={`task ${reservation.taskId} · attempt ${reservation.attemptId} · ${reservation.reservedTokens} reserved`}
                  >
                    <span className="factory-session-reservation-task">
                      {reservation.taskId}
                      <span className="factory-session-reservation-attempt">
                        {reservation.attemptId}
                      </span>
                    </span>
                    <span className="factory-session-reservation-meta">
                      {formatTokens(reservation.reservedTokens)} reserved
                      {" · "}
                      {reservation.usedTokens === null ? "used unknown" : `${formatTokens(reservation.usedTokens)} used`}
                      {" · "}
                      {reservation.status}
                    </span>
                  </div>
                ))}
              </div>
              <span className="factory-session-totals">
                {formatTokens(activity.tokenUsage)} used
                {activity.tokenOverrun > 0 ? ` · overrun ${formatTokens(activity.tokenOverrun)}` : ""}
                {activity.quarantined ? " · quarantined" : ""}
              </span>
            </div>
          )}
        </>
      )}
    </CollapsibleDetails>
  );
}