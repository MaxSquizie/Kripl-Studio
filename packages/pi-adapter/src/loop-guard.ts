import type { AgentEvent } from "@kripl/core";

/**
 * Model- and inference-server-independent loop protection.
 *
 * The guard observes the normalized agent event stream only (no model calls,
 * no server-side embeddings, no provider-specific features), so it behaves
 * identically for any local or remote model behind any OpenAI-compatible
 * server. Three independent detectors:
 *
 * - textual:   repeating token sequences (periodic repetition / repeated n-grams)
 *              -> forced reasoning termination (abort);
 * - semantic:  nearly identical reasoning phrased in different words
 *              (word-shingle Jaccard similarity) -> forced reasoning termination (abort);
 * - agentic:   repeated tool calls without task-state change (identical arguments
 *              and identical results) -> agent plan correction (steer message).
 *
 * Intervention policy: there is no hard per-turn budget. Instead the guard
 * watches the frequency of loop occurrences. Loops firing back-to-back (right
 * after a correction) mean the correction is not helping, so the guard pauses
 * itself; loops spaced out mean the agent made progress between loops, so the
 * correction is working and interventions keep flowing. See escalationStreak
 * and escalationIntervalMs.
 */

export type LoopKind = "textual" | "semantic" | "agentic";

export interface LoopGuardOptions {
  /** Master switch. Default: true. */
  enabled?: boolean;
  /** Stream channels monitored for reasoning loops. Default: ["thinking", "text"]. */
  channels?: Array<"thinking" | "text">;

  /** Rolling token buffer cap per stream block. Default: 4096. */
  textualMaxTokens?: number;
  /** Run textual checks every N new tokens. Default: 24. */
  textualCheckInterval?: number;
  /** Maximum period length for consecutive-repetition detection. Default: 64. */
  textualPeriodMax?: number;
  /** Consecutive pattern repetitions considered a loop. Default: 3. */
  textualRepeats?: number;
  /** N-gram size for repeated-n-gram detection. Default: 10. */
  textualNgramSize?: number;
  /** N-gram occurrences considered a loop. Default: 4. */
  textualNgramRepeats?: number;

  /** Word-shingle size for semantic similarity. Default: 3. */
  semanticShingleSize?: number;
  /** Jaccard similarity threshold considered a semantic loop. Default: 0.6. */
  semanticThreshold?: number;
  /** Minimum tokens for a reasoning segment to be compared. Default: 40. */
  semanticMinTokens?: number;
  /** Window size (tokens) used to compare long reasoning blocks. Default: 120. */
  semanticWindowTokens?: number;
  /** Number of past segments kept for semantic comparison. Default: 24. */
  semanticHistory?: number;

  /** Identical tool calls considered an agentic loop. Default: 3. */
  agenticRepeatThreshold?: number;
  /** Recent tool-call window size. Default: 12. */
  agenticWindow?: number;

  /**
   * Consecutive back-to-back interventions before the guard pauses itself.
   * Loops firing right after a correction mean the correction is not helping.
   * Default: 3.
   */
  escalationStreak?: number;
  /**
   * Maximum gap (ms) between two interventions that still counts as
   * "back-to-back". A larger gap means the agent made progress between loops,
   * so the correction is working and the streak resets. Default: 60000.
   */
  escalationIntervalMs?: number;
  /** Minimum delay between two interventions of the same kind, ms. Default: 5000. */
  cooldownMs?: number;
}

export type LoopGuardAction =
  | { kind: "abort-reasoning"; loop: LoopKind; detail: string }
  | { kind: "steer-correction"; loop: "agentic"; detail: string; message: string }
  | { kind: "limit-reached"; loop: LoopKind; detail: string };

interface ResolvedOptions {
  enabled: boolean;
  channels: Set<"thinking" | "text">;
  textualMaxTokens: number;
  textualCheckInterval: number;
  textualPeriodMax: number;
  textualRepeats: number;
  textualNgramSize: number;
  textualNgramRepeats: number;
  semanticShingleSize: number;
  semanticThreshold: number;
  semanticMinTokens: number;
  semanticWindowTokens: number;
  semanticHistory: number;
  agenticRepeatThreshold: number;
  agenticWindow: number;
  escalationStreak: number;
  escalationIntervalMs: number;
  cooldownMs: number;
}

function resolveOptions(options: LoopGuardOptions): ResolvedOptions {
  return {
    enabled: options.enabled ?? true,
    channels: new Set(options.channels ?? ["thinking", "text"]),
    textualMaxTokens: options.textualMaxTokens ?? 4096,
    textualCheckInterval: options.textualCheckInterval ?? 24,
    textualPeriodMax: options.textualPeriodMax ?? 64,
    textualRepeats: options.textualRepeats ?? 3,
    textualNgramSize: options.textualNgramSize ?? 10,
    textualNgramRepeats: options.textualNgramRepeats ?? 4,
    semanticShingleSize: options.semanticShingleSize ?? 3,
    semanticThreshold: options.semanticThreshold ?? 0.6,
    semanticMinTokens: options.semanticMinTokens ?? 40,
    semanticWindowTokens: options.semanticWindowTokens ?? 120,
    semanticHistory: options.semanticHistory ?? 24,
    agenticRepeatThreshold: options.agenticRepeatThreshold ?? 3,
    agenticWindow: options.agenticWindow ?? 12,
    escalationStreak: options.escalationStreak ?? 3,
    escalationIntervalMs: options.escalationIntervalMs ?? 60_000,
    cooldownMs: options.cooldownMs ?? 5000
  };
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function shingles(tokens: string[], size: number): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i + size <= tokens.length; i += 1) {
    set.add(tokens.slice(i, i + size).join(" "));
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const item of small) {
    if (large.has(item)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(",")}}`;
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function digest(value: unknown): string {
  const text = stableStringify(value);
  return fnv1a(text.length > 8192 ? text.slice(0, 8192) : text);
}

interface StreamBlock {
  tokens: string[];
  tokensSinceCheck: number;
}

interface SemanticSegment {
  shingles: Set<string>;
}

interface ToolCallState {
  name: string;
  /** Result digests recorded for this call key, newest last. */
  results: string[];
}

/**
 * True when the last `repeats * period` tokens consist of `repeats` copies
 * of the trailing `period`-token pattern.
 */
function hasPeriodicRepetition(tokens: string[], period: number, repeats: number): boolean {
  const len = tokens.length;
  if (len < period * repeats) return false;
  for (let j = 1; j < repeats; j += 1) {
    for (let k = 0; k < period; k += 1) {
      if (tokens[len - (j + 1) * period + k] !== tokens[len - period + k]) return false;
    }
  }
  return true;
}

/** Number of occurrences of the trailing n-gram inside the token buffer. */
function countTrailingNgram(tokens: string[], n: number): number {
  const len = tokens.length;
  if (len < n * 2) return 0;
  let count = 0;
  for (let i = 0; i + n <= len; i += 1) {
    let match = true;
    for (let k = 0; k < n; k += 1) {
      if (tokens[i + k] !== tokens[len - n + k]) {
        match = false;
        break;
      }
    }
    if (match) count += 1;
  }
  return count;
}

export class LoopGuard {
  private readonly options: ResolvedOptions;
  private readonly blocks = new Map<string, StreamBlock>();
  /** Semantic history spans turns on purpose: re-reasoning the same thing turn after turn is a loop. */
  private readonly semanticSegments: SemanticSegment[] = [];
  private readonly toolWindow: string[] = [];
  private readonly toolCalls = new Map<string, ToolCallState>();
  private readonly callKeys = new Map<string, string>();
  private readonly lastInterventionAt = new Map<LoopKind, number>();
  /** Timestamp of the most recent intervention of any kind (frequency analysis). */
  private lastInterventionTime: number | undefined;
  /** Consecutive back-to-back interventions; resets when a gap shows progress. */
  private rapidStreak = 0;
  /** Set once the guard pauses itself after repeated unhelpful corrections. */
  private escalated = false;

  constructor(options: LoopGuardOptions = {}) {
    this.options = resolveOptions(options);
  }

  /** Clear per-turn state (stream buffers, tool tracking, escalation analysis). */
  resetTurn(): void {
    this.blocks.clear();
    this.toolWindow.length = 0;
    this.toolCalls.clear();
    this.callKeys.clear();
    this.lastInterventionTime = undefined;
    this.rapidStreak = 0;
    this.escalated = false;
  }

  /** Clear everything, including the semantic history (new session). */
  reset(): void {
    this.resetTurn();
    this.semanticSegments.length = 0;
    this.lastInterventionAt.clear();
  }

  feed(event: AgentEvent): LoopGuardAction | undefined {
    const options = this.options;
    if (!options.enabled) return undefined;

    switch (event.type) {
      case "agent.turn":
        if (event.phase === "started") this.resetTurn();
        return undefined;

      case "agent.status":
        if (event.status === "stopped" || event.status === "error") this.resetTurn();
        return undefined;

      case "agent.stream": {
        if (!options.channels.has(event.channel)) return undefined;
        return this.feedStream(event);
      }

      case "agent.tool":
        return this.feedTool(event);

      default:
        return undefined;
    }
  }

  private feedStream(event: Extract<AgentEvent, { type: "agent.stream" }>): LoopGuardAction | undefined {
    const options = this.options;
    const key = `${event.channel}:${event.contentIndex}`;

    if (event.phase === "started") {
      this.blocks.set(key, { tokens: [], tokensSinceCheck: 0 });
      return undefined;
    }

    let block = this.blocks.get(key);
    if (!block) {
      block = { tokens: [], tokensSinceCheck: 0 };
      this.blocks.set(key, block);
    }

    if (event.phase === "delta") {
      const tokens = tokenize(event.delta);
      if (tokens.length === 0) return undefined;
      block.tokens.push(...tokens);
      if (block.tokens.length > options.textualMaxTokens) {
        block.tokens.splice(0, block.tokens.length - options.textualMaxTokens);
      }
      block.tokensSinceCheck += tokens.length;
      if (block.tokensSinceCheck < options.textualCheckInterval) return undefined;
      block.tokensSinceCheck = 0;
      return this.checkTextual(block.tokens);
    }

    // completed: use the authoritative full content, then run final checks.
    const tokens = tokenize(event.content);
    block.tokens = tokens.length > 0 ? tokens : block.tokens;
    block.tokensSinceCheck = 0;
    this.blocks.delete(key);

    const textual = this.checkTextual(block.tokens);
    if (textual) return textual;
    return this.checkSemantic(block.tokens);
  }

  private checkTextual(tokens: string[]): LoopGuardAction | undefined {
    const options = this.options;
    const len = tokens.length;
    if (len < options.textualRepeats) return undefined;

    const maxPeriod = Math.min(options.textualPeriodMax, Math.floor(len / options.textualRepeats));
    for (let period = 1; period <= maxPeriod; period += 1) {
      if (hasPeriodicRepetition(tokens, period, options.textualRepeats)) {
        return this.intervene("textual", `repeating token sequence detected (period ${String(period)} tokens, ${String(options.textualRepeats)}+ consecutive repetitions)`);
      }
    }

    const n = options.textualNgramSize;
    if (len >= n * options.textualNgramRepeats) {
      const occurrences = countTrailingNgram(tokens, n);
      if (occurrences >= options.textualNgramRepeats) {
        return this.intervene("textual", `repeating ${String(n)}-token sequence detected (${String(occurrences)} occurrences)`);
      }
    }

    return undefined;
  }

  private checkSemantic(tokens: string[]): LoopGuardAction | undefined {
    const options = this.options;
    if (tokens.length < options.semanticMinTokens) return undefined;

    const windowSize = options.semanticWindowTokens;
    const windows: string[][] = [];
    if (tokens.length <= windowSize) {
      windows.push(tokens);
    } else {
      for (let start = 0; start + windowSize <= tokens.length; start += windowSize) {
        windows.push(tokens.slice(start, start + windowSize));
      }
    }

    for (const window of windows) {
      const windowShingles = shingles(window, options.semanticShingleSize);
      for (const segment of this.semanticSegments) {
        const similarity = jaccard(windowShingles, segment.shingles);
        if (similarity >= options.semanticThreshold) {
          const action = this.intervene("semantic", `nearly identical reasoning detected (similarity ${similarity.toFixed(2)} with an earlier segment)`);
          if (action) return action;
        }
      }
      this.pushSemanticSegment(windowShingles);
    }

    return undefined;
  }

  private pushSemanticSegment(windowShingles: Set<string>): void {
    this.semanticSegments.push({ shingles: windowShingles });
    if (this.semanticSegments.length > this.options.semanticHistory) {
      this.semanticSegments.splice(0, this.semanticSegments.length - this.options.semanticHistory);
    }
  }

  private feedTool(event: Extract<AgentEvent, { type: "agent.tool" }>): LoopGuardAction | undefined {
    const options = this.options;

    if (event.phase === "started") {
      const key = `${event.name}\u0000${digest(event.payload)}`;
      this.callKeys.set(event.callId, key);

      let state = this.toolCalls.get(key);
      if (!state) {
        state = { name: event.name, results: [] };
        this.toolCalls.set(key, state);
      }

      this.toolWindow.push(key);
      if (this.toolWindow.length > options.agenticWindow) {
        this.toolWindow.splice(0, this.toolWindow.length - options.agenticWindow);
      }

      const occurrences = this.toolWindow.filter((item) => item === key).length;
      if (occurrences < options.agenticRepeatThreshold) return undefined;

      // Identical results (or identical failures) mean the task state is not changing.
      // Diverging results mean the call makes progress, so accumulation restarts.
      const results = state.results;
      if (results.length < options.agenticRepeatThreshold - 1) return undefined;
      const first = results[0];
      const allIdentical = results.every((item) => item === first);
      const allFailed = results.every((item) => item.startsWith("E:"));
      if (!allIdentical && !allFailed) {
        state.results = [];
        return undefined;
      }

      return this.intervene(
        "agentic",
        `tool "${event.name}" repeated ${String(occurrences)} times with identical arguments and identical results`,
        `Loop guard intervention: tool "${event.name}" has been called ${String(occurrences)} times with identical arguments and identical results — the task state is not changing. Stop repeating this call. Revise your plan: verify the current state (read the relevant files, list the directory), try a materially different approach, or report the blocker to the user instead of retrying.`
      );
    }

    if (event.phase === "completed" || event.phase === "failed") {
      const key = this.callKeys.get(event.callId);
      if (!key) return undefined;
      const state = this.toolCalls.get(key);
      if (!state) return undefined;
      state.results.push(`${event.phase === "failed" ? "E:" : "O:"}${digest(event.payload)}`);
      if (state.results.length > this.options.agenticRepeatThreshold + 1) {
        state.results.splice(0, state.results.length - (this.options.agenticRepeatThreshold + 1));
      }

      const occurrences = this.toolWindow.filter((item) => item === key).length;
      if (occurrences < options.agenticRepeatThreshold) return undefined;
      const results = state.results;
      if (results.length < options.agenticRepeatThreshold - 1) return undefined;
      const first = results[0];
      const allIdentical = results.every((item) => item === first);
      const allFailed = results.every((item) => item.startsWith("E:"));
      if (!allIdentical && !allFailed) {
        state.results = [];
        return undefined;
      }
      return this.intervene(
        "agentic",
        `tool "${event.name}" repeated ${String(occurrences)} times with identical arguments and identical results`,
        `Loop guard intervention: tool "${event.name}" has been called ${String(occurrences)} times with identical arguments and identical results — the task state is not changing. Stop repeating this call. Revise your plan: verify the current state (read the relevant files, list the directory), try a materially different approach, or report the blocker to the user instead of retrying.`
      );
    }

    return undefined;
  }

  private intervene(
    loop: LoopKind,
    detail: string,
    message?: string
  ): LoopGuardAction | undefined {
    const options = this.options;
    const now = Date.now();

    // Per-kind cooldown: never spam the same detector.
    const last = this.lastInterventionAt.get(loop);
    if (last !== undefined && now - last < options.cooldownMs) return undefined;

    // Once the guard has paused itself for this turn, stay silent.
    if (this.escalated) return undefined;

    // Frequency-based escalation (replaces the hard per-turn budget).
    // Loops firing back-to-back (gap below the threshold) mean the correction
    // is not helping; a larger gap means the agent made progress between loops,
    // so the correction is working and the streak resets.
    const gap =
      this.lastInterventionTime === undefined
        ? Number.POSITIVE_INFINITY
        : now - this.lastInterventionTime;
    this.rapidStreak = gap < options.escalationIntervalMs ? this.rapidStreak + 1 : 1;
    this.lastInterventionTime = now;

    if (this.rapidStreak >= options.escalationStreak) {
      this.escalated = true;
      return {
        kind: "limit-reached",
        loop,
        detail: `${detail}; loops keep recurring right after corrections`
      };
    }

    this.lastInterventionAt.set(loop, now);
    if (loop === "agentic") {
      return { kind: "steer-correction", loop, detail, message: message ?? detail };
    }
    return { kind: "abort-reasoning", loop, detail };
  }
}