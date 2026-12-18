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
 *              -> recoverable correction (steer message);
 * - semantic:  nearly identical reasoning phrased in different words
 *              (word-shingle Jaccard similarity) -> recoverable correction (steer message);
 * - agentic:   repeated tool calls without task-state change (identical arguments
 *              and identical results) -> agent plan correction (steer message).
 *
 * Intervention policy: by default every intervention is a recoverable `steer`,
 * never an `abort`. In the Pi agent loop an abort surfaces as stopReason
 * "aborted" and terminates the whole run; a steer is queued and injected before
 * the next LLM call, so the agent is redirected out of the loop and keeps
 * working toward the goal. When the opt-in `hardBreak` option is enabled, a
 * detected loop instead triggers a "hard break": the current run is aborted and
 * a correction prompt is sent to continue the task. At most one hard break per
 * user turn; if the loop recurs afterwards the guard pauses. There is no hard
 * per-turn budget and no wall-clock timing. The guard watches the work done
 * between loop occurrences. Loops firing with little or no work in between mean
 * the correction is not helping, so the guard pauses itself; loops separated by
 * substantial work (distinct tool calls, non-repetitive reasoning) mean the
 * agent is making progress, so interventions keep flowing. See escalationStreak
 * and workProgressThreshold.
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
  /** N-gram size for repeated-n-gram detection. Default: 16. */
  textualNgramSize?: number;
  /** N-gram occurrences considered a loop. Default: 6. */
  textualNgramRepeats?: number;

  /** Word-shingle size for semantic similarity. Default: 3. */
  semanticShingleSize?: number;
  /** Jaccard similarity threshold considered a semantic loop. Default: 0.7. */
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
   * Consecutive interventions without meaningful progress before the guard
   * pauses itself. "Progress" is measured by work done between interventions,
   * not by wall-clock time (a fast model can loop several times in seconds
   * while still producing a lot of work in between).
   * Default: 3.
   */
  escalationStreak?: number;
  /**
   * Work units (distinct tool calls + non-repetitive reasoning blocks) that
   * must occur between two interventions for the streak to reset. Reaching
   * this means the correction is working (or the agent is exploring), so the
   * guard keeps intervening. Default: 3.
   */
  workProgressThreshold?: number;
  /** Minimum delay between two interventions of the same kind, ms. Default: 5000. */
  cooldownMs?: number;
  /**
   * Opt-in "hard break" mode. When true, a detected loop aborts the current
   * run and sends a correction prompt to continue the task, instead of a
   * recoverable steer. At most one hard break per user turn; if the loop
   * recurs afterwards the guard pauses. Default: false.
   */
  hardBreak?: boolean;
}

export type LoopGuardAction =
  | { kind: "steer-correction"; loop: LoopKind; detail: string; message: string }
  | { kind: "hard-break"; loop: LoopKind; detail: string; message: string }
  | { kind: "limit-reached"; loop: LoopKind; detail: string };

/**
 * Correction text sent to the agent when a loop is detected.
 *
 * By default it is delivered as a recoverable `steer` (queued and injected
 * before the next LLM call). In opt-in hard-break mode the same text is sent as
 * a fresh user `prompt` after aborting the current run.
 */
function steerMessageFor(loop: LoopKind): string {
  if (loop === "textual") {
    return (
      "Loop guard: your reasoning is repeating the same sequence of words. " +
      "This is a degenerative loop. Stop reasoning along the same lines and do not " +
      "re-emit the same content. Make a tool call that makes concrete progress toward " +
      "the task, or produce your final answer now."
    );
  }
  if (loop === "semantic") {
    return (
      "Loop guard: your reasoning is nearly identical to something you already said " +
      "earlier. This is a degenerative loop. Stop re-reasoning the same content. " +
      "Make a tool call that makes concrete progress toward the task, or produce your " +
      "final answer now."
    );
  }
  return (
    "Loop guard: you are repeating tool calls without changing the task state. " +
    "Revise your plan: verify the current state, try a materially different approach, " +
    "or report the blocker instead of retrying."
  );
}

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
  workProgressThreshold: number;
  cooldownMs: number;
  hardBreak: boolean;
}

function resolveOptions(options: LoopGuardOptions): ResolvedOptions {
  return {
    enabled: options.enabled ?? true,
    channels: new Set(options.channels ?? ["thinking", "text"]),
    textualMaxTokens: options.textualMaxTokens ?? 4096,
    textualCheckInterval: options.textualCheckInterval ?? 24,
    textualPeriodMax: options.textualPeriodMax ?? 64,
    textualRepeats: options.textualRepeats ?? 3,
    textualNgramSize: options.textualNgramSize ?? 16,
    textualNgramRepeats: options.textualNgramRepeats ?? 6,
    semanticShingleSize: options.semanticShingleSize ?? 3,
    semanticThreshold: options.semanticThreshold ?? 0.7,
    semanticMinTokens: options.semanticMinTokens ?? 40,
    semanticWindowTokens: options.semanticWindowTokens ?? 120,
    semanticHistory: options.semanticHistory ?? 24,
    agenticRepeatThreshold: options.agenticRepeatThreshold ?? 3,
    agenticWindow: options.agenticWindow ?? 12,
    escalationStreak: options.escalationStreak ?? 3,
    workProgressThreshold: options.workProgressThreshold ?? 3,
    cooldownMs: options.cooldownMs ?? 5000,
    hardBreak: options.hardBreak ?? false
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
  private options: ResolvedOptions;
  /** Last user-supplied options, kept so live updates merge instead of reset. */
  private rawOptions: LoopGuardOptions;
  private readonly blocks = new Map<string, StreamBlock>();
  /** Semantic history for the current turn only (cleared by resetTurn, see below). */
  private readonly semanticSegments: SemanticSegment[] = [];
  private readonly toolWindow: string[] = [];
  private readonly toolCalls = new Map<string, ToolCallState>();
  private readonly callKeys = new Map<string, string>();
  private readonly lastInterventionAt = new Map<LoopKind, number>();
  /** Distinct tool-call keys observed since the last intervention. */
  private readonly workKeys = new Set<string>();
  /** Work units (distinct tool calls + non-repetitive reasoning blocks) since the last intervention. */
  private workCount = 0;
  /** Consecutive interventions without meaningful progress; resets when work shows progress. */
  private rapidStreak = 0;
  /** Set once the guard pauses itself after repeated unhelpful corrections. */
  private escalated = false;
  /**
   * Set once a hard break (abort + correction prompt) has been issued for the
   * current user turn. Deliberately NOT cleared by resetTurn(): the hard
   * break's own correction prompt emits turn_start, which would otherwise
   * clear it and allow repeated aborts. Cleared only by resetHardBreak(),
   * called when a real user message arrives.
   */
  private hardBreakUsedThisTurn = false;

  constructor(options: LoopGuardOptions = {}) {
    this.rawOptions = { ...options };
    this.options = resolveOptions(this.rawOptions);
  }

  /**
   * Merge new user-supplied options into the guard and re-resolve them.
   * Applied live to a running guard; unspecified fields keep their current
   * values, and fields explicitly set to undefined fall back to defaults.
   */
  updateOptions(partial: LoopGuardOptions): void {
    this.rawOptions = { ...this.rawOptions, ...partial };
    this.options = resolveOptions(this.rawOptions);
  }

  /**
   * Clear per-turn state (stream buffers, tool tracking, escalation analysis)
   * and the semantic history. The semantic history is per-turn on purpose: a
   * regenerated answer legitimately re-reasons the same prompt, so comparing it
   * against the previous turn's reasoning would wrongly abort it.
   */
  resetTurn(): void {
    this.blocks.clear();
    this.semanticSegments.length = 0;
    this.toolWindow.length = 0;
    this.toolCalls.clear();
    this.callKeys.clear();
    this.workKeys.clear();
    this.workCount = 0;
    this.rapidStreak = 0;
    this.escalated = false;
  }

  /** Clear everything, including the semantic history (new session). */
  reset(): void {
    this.resetTurn();
    this.semanticSegments.length = 0;
    this.lastInterventionAt.clear();
    this.hardBreakUsedThisTurn = false;
  }

  /**
   * Clear the one-shot hard-break flag. Called when a real user message
   * arrives (PiAgentRuntime.send), not from resetTurn(), so the hard break's
   * own correction prompt does not re-arm it.
   */
  resetHardBreak(): void {
    this.hardBreakUsedThisTurn = false;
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
    const semantic = this.checkSemantic(block.tokens);
    if (semantic) return semantic;

    // The block finished without tripping a loop detector: the agent produced
    // non-repetitive reasoning, which counts as work toward the next streak.
    this.workCount += 1;
    return undefined;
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

      // A tool call with a key not seen since the last intervention is the
      // agent trying something different: count it as work.
      if (!this.workKeys.has(key)) {
        this.workKeys.add(key);
        this.workCount += 1;
      }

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

    // Opt-in hard break: abort the current run and send a correction prompt.
    // One-shot per user turn — if the loop recurs afterwards the guard pauses
    // instead of aborting again. The flag is not cleared by resetTurn() (the
    // correction prompt emits turn_start), only by resetHardBreak() on a real
    // user message.
    if (options.hardBreak) {
      if (this.hardBreakUsedThisTurn) {
        this.escalated = true;
        return {
          kind: "limit-reached",
          loop,
          detail: `${detail}; hard break already applied this turn`
        };
      }
      this.hardBreakUsedThisTurn = true;
      this.workKeys.clear();
      this.workCount = 0;
      this.lastInterventionAt.set(loop, now);
      return {
        kind: "hard-break",
        loop,
        detail,
        message: message ?? steerMessageFor(loop)
      };
    }

    // Work-based escalation (replaces both the hard budget and wall-clock
    // timing). Work done between two interventions — distinct tool calls and
    // non-repetitive reasoning blocks — means the correction is working (or
    // the agent is exploring), so the streak resets. Little or no work means
    // the agent is genuinely stuck, so the streak grows.
    this.rapidStreak =
      this.workCount >= options.workProgressThreshold ? 1 : this.rapidStreak + 1;

    if (this.rapidStreak >= options.escalationStreak) {
      this.escalated = true;
      return {
        kind: "limit-reached",
        loop,
        detail: `${detail}; loops keep recurring without meaningful progress`
      };
    }

    // Start a fresh work window for the next interval.
    this.workKeys.clear();
    this.workCount = 0;
    this.lastInterventionAt.set(loop, now);
    // Default intervention is a recoverable steer. We never abort: an abort
    // ends the whole Pi run (stopReason "aborted"), killing the task. A steer
    // is injected before the next LLM call, so the agent is redirected out of
    // the loop and continues working toward the goal.
    return {
      kind: "steer-correction",
      loop,
      detail,
      message: message ?? steerMessageFor(loop)
    };
  }
}