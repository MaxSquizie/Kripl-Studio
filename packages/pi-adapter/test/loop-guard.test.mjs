import assert from "node:assert/strict";
import test from "node:test";

import { LoopGuard } from "../dist/loop-guard.js";
import { PiAgentRuntime } from "../dist/pi-agent-runtime.js";
import { PiRpcProcess } from "../dist/rpc-process.js";

const delta = (channel, contentIndex, text) => ({
  type: "agent.stream",
  channel,
  phase: "delta",
  contentIndex,
  delta: text
});
const completed = (channel, contentIndex, content) => ({
  type: "agent.stream",
  channel,
  phase: "completed",
  contentIndex,
  content
});

// Feeds `n` distinct tool calls, each a new work unit for the guard.
let workSeq = 0;
const addWork = (guard, n) => {
  for (let i = 0; i < n; i += 1) {
    workSeq += 1;
    guard.feed({
      type: "agent.tool",
      phase: "started",
      callId: `work-${String(workSeq)}`,
      name: "read",
      payload: { path: `work-file-${String(workSeq)}.txt` }
    });
  }
};

// --- textual ---------------------------------------------------------------

test("textual loop: periodic token repetition steers a correction", () => {
  const guard = new LoopGuard();
  const unit = "alpha beta gamma delta epsilon";
  let action;
  for (let i = 0; i < 6; i += 1) {
    action = guard.feed(delta("thinking", 0, `${unit} `)) ?? action;
  }
  assert.equal(action?.kind, "steer-correction");
  assert.equal(action.loop, "textual");
  assert.match(action.message, /Loop guard/);
});

test("textual loop: repeated non-consecutive n-gram steers a correction", () => {
  const guard = new LoopGuard();
  // 16-token phrase (matches the default textualNgramSize) repeated 6 times
  // (matches the default textualNgramRepeats), separated by distinct fillers so
  // the repeats are non-consecutive.
  const phrase = "the quick brown fox jumps over the lazy dog near the river bank today and tomorrow";
  const fillers = [
    "zzz one two three",
    "yyy four five six",
    "xxx seven eight nine",
    "www ten eleven twelve",
    "vvv thirteen fourteen fifteen"
  ];
  let text = "";
  for (let i = 0; i < 6; i += 1) {
    text += `${phrase} `;
    if (i < 5) text += `${fillers[i]} `;
  }
  const action = guard.feed(delta("thinking", 0, text));
  assert.equal(action?.kind, "steer-correction");
  assert.equal(action.loop, "textual");
});

test("no textual loop on diverse reasoning", () => {
  const guard = new LoopGuard();
  const sentences = [
    "First I will inspect the repository layout to understand the module boundaries.",
    "Then I should read the configuration schema and compare it with the runtime defaults.",
    "After that I can plan a minimal patch and identify the tests that cover it.",
    "Finally I will run the test suite and review the diff before reporting back."
  ];
  let action;
  for (const sentence of sentences) {
    action = guard.feed(delta("thinking", 0, `${sentence} `)) ?? action;
  }
  assert.equal(action, undefined);
});

// --- semantic --------------------------------------------------------------

const SEMANTIC_FIRST =
  "I need to carefully examine the configuration file to understand how the settings are loaded at startup and then I should verify the database connection before making any changes to the application code because a broken connection would invalidate every test result.";
const SEMANTIC_PARAPHRASE =
  "I need to carefully inspect the configuration file to understand how the settings are loaded at startup and then I will verify the database connection before making any changes to the application code because a broken connection would invalidate every test result.";
const SEMANTIC_DIFFERENT =
  "The deployment pipeline failed during the packaging stage so I will investigate the build logs and check whether the dependency resolution step produced any warnings about incompatible package versions in the lockfile.";

test("semantic loop: paraphrased near-identical reasoning steers a correction", () => {
  const guard = new LoopGuard();
  assert.equal(guard.feed(completed("thinking", 0, SEMANTIC_FIRST)), undefined);
  const action = guard.feed(completed("thinking", 1, SEMANTIC_PARAPHRASE));
  assert.equal(action?.kind, "steer-correction");
  assert.equal(action.loop, "semantic");
  assert.match(action.message, /Loop guard/);
});

test("semantic history is per-turn: a regenerated paraphrase is not flagged", () => {
  const guard = new LoopGuard();
  guard.feed(completed("thinking", 0, SEMANTIC_FIRST));
  // A new turn clears the semantic history on purpose: a regenerated answer
  // legitimately re-reasons the same prompt, so it must not be compared
  // against the previous turn's segments.
  guard.feed({ type: "agent.turn", phase: "started" });
  guard.feed({ type: "agent.turn", phase: "completed" });
  const action = guard.feed(completed("thinking", 0, SEMANTIC_PARAPHRASE));
  assert.equal(action, undefined);
});

test("no semantic loop on genuinely different reasoning", () => {
  const guard = new LoopGuard();
  guard.feed(completed("thinking", 0, SEMANTIC_FIRST));
  const action = guard.feed(completed("thinking", 1, SEMANTIC_DIFFERENT));
  assert.equal(action, undefined);
});

// --- agentic ---------------------------------------------------------------

const toolStarted = (callId, name, payload) => ({
  type: "agent.tool",
  phase: "started",
  callId,
  name,
  payload
});
const toolCompleted = (callId, name, payload) => ({
  type: "agent.tool",
  phase: "completed",
  callId,
  name,
  payload
});

test("agentic loop: identical tool calls without state change trigger plan correction", () => {
  const guard = new LoopGuard();
  let action;
  for (let i = 0; i < 3; i += 1) {
    action = guard.feed(toolStarted(`c${i}`, "read", { path: "src/app.ts" })) ?? action;
    action = guard.feed(toolCompleted(`c${i}`, "read", { content: "same content" })) ?? action;
  }
  assert.equal(action?.kind, "steer-correction");
  assert.equal(action.loop, "agentic");
  assert.match(action.message, /read/);
});

test("agentic loop: repeated identical failures trigger plan correction", () => {
  const guard = new LoopGuard();
  let action;
  for (let i = 0; i < 3; i += 1) {
    action = guard.feed(toolStarted(`c${i}`, "web_open", { url: "https://example.com/doc" })) ?? action;
    action = guard.feed({
      type: "agent.tool",
      phase: "failed",
      callId: `c${i}`,
      name: "web_open",
      payload: { error: "timeout" }
    }) ?? action;
  }
  assert.equal(action?.kind, "steer-correction");
});

test("agentic: identical calls with changing results are progress, not a loop", () => {
  const guard = new LoopGuard();
  let action;
  for (let i = 0; i < 4; i += 1) {
    action = guard.feed(toolStarted(`c${i}`, "bash", { command: "npm test" })) ?? action;
    action = guard.feed(toolCompleted(`c${i}`, "bash", { output: `run ${i}` })) ?? action;
  }
  assert.equal(action, undefined);
});

test("agentic: different arguments are different calls", () => {
  const guard = new LoopGuard();
  let action;
  for (let i = 0; i < 4; i += 1) {
    action = guard.feed(toolStarted(`c${i}`, "read", { path: `file${i}.txt` })) ?? action;
    action = guard.feed(toolCompleted(`c${i}`, "read", { content: `content ${i}` })) ?? action;
  }
  assert.equal(action, undefined);
});

test("agentic counter resets on turn start", () => {
  const guard = new LoopGuard();
  for (let i = 0; i < 2; i += 1) {
    guard.feed(toolStarted(`c${i}`, "read", { path: "x.txt" }));
    guard.feed(toolCompleted(`c${i}`, "read", { content: "same" }));
  }
  guard.feed({ type: "agent.turn", phase: "started" });
  const action = guard.feed(toolStarted("c9", "read", { path: "x.txt" }));
  assert.equal(action, undefined);
});

// --- enforcement policy ----------------------------------------------------

test("loops without work escalate after the streak and then stay silent", () => {
  const guard = new LoopGuard({ escalationStreak: 2, workProgressThreshold: 3, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "steer-correction");

  // No work between the two loops: the streak grows and the guard escalates.
  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second?.kind, "limit-reached");
  assert.match(second.detail, /loops keep recurring without meaningful progress/);

  let third;
  for (let i = 0; i < 6; i += 1) third = guard.feed(delta("thinking", 2, `${unit} `)) ?? third;
  assert.equal(third, undefined);
});

test("loops with tool work in between reset the streak and keep correcting", () => {
  const guard = new LoopGuard({ escalationStreak: 2, workProgressThreshold: 2, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "steer-correction");

  // The agent does real work between loops, so the streak resets.
  addWork(guard, 2);
  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second?.kind, "steer-correction");

  addWork(guard, 2);
  let third;
  for (let i = 0; i < 6; i += 1) third = guard.feed(delta("thinking", 2, `${unit} `)) ?? third;
  assert.equal(third?.kind, "steer-correction");
});

test("non-repetitive reasoning blocks count as work", () => {
  const guard = new LoopGuard({ escalationStreak: 2, workProgressThreshold: 2, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "steer-correction");

  // Two distinct reasoning blocks complete without tripping a detector: work.
  guard.feed(completed("thinking", 5, "I inspected the database schema and found the users table is missing an index on the email column."));
  guard.feed(completed("thinking", 6, "Next I will review the authentication middleware to understand how tokens are validated on each request."));

  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second?.kind, "steer-correction");
});

test("escalation state resets on a new turn", () => {
  const guard = new LoopGuard({ escalationStreak: 2, workProgressThreshold: 3, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "steer-correction");
  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second?.kind, "limit-reached");

  guard.feed({ type: "agent.turn", phase: "started" });
  let third;
  for (let i = 0; i < 6; i += 1) third = guard.feed(delta("thinking", 0, `${unit} `)) ?? third;
  assert.equal(third?.kind, "steer-correction");
});

test("cooldown suppresses rapid repeat interventions of the same kind", () => {
  const guard = new LoopGuard({ cooldownMs: 60_000 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "steer-correction");

  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second, undefined);
});

test("guard can be disabled", () => {
  const guard = new LoopGuard({ enabled: false });
  const unit = "alpha beta gamma delta epsilon";
  let action;
  for (let i = 0; i < 6; i += 1) action = guard.feed(delta("thinking", 0, `${unit} `)) ?? action;
  assert.equal(action, undefined);
});

// --- hard break -------------------------------------------------------------

test("hard break: first loop returns a hard-break action", () => {
  const guard = new LoopGuard({ hardBreak: true, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";
  let action;
  for (let i = 0; i < 6; i += 1) action = guard.feed(delta("thinking", 0, `${unit} `)) ?? action;
  assert.equal(action?.kind, "hard-break");
  assert.equal(action.loop, "textual");
  assert.match(action.message, /Loop guard/);
});

test("hard break: one-shot per turn, a recurring loop pauses instead", () => {
  const guard = new LoopGuard({ hardBreak: true, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "hard-break");

  // The hard break's own correction prompt emits turn_start, which calls
  // resetTurn() but must NOT re-arm the one-shot flag.
  guard.feed({ type: "agent.turn", phase: "started" });

  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second?.kind, "limit-reached");
  assert.match(second.detail, /hard break already applied this turn/);
});

test("hard break: resetHardBreak re-arms the one-shot flag", () => {
  const guard = new LoopGuard({ hardBreak: true, cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";

  let first;
  for (let i = 0; i < 6; i += 1) first = guard.feed(delta("thinking", 0, `${unit} `)) ?? first;
  assert.equal(first?.kind, "hard-break");

  // A real user message re-arms the hard break.
  guard.resetHardBreak();

  let second;
  for (let i = 0; i < 6; i += 1) second = guard.feed(delta("thinking", 1, `${unit} `)) ?? second;
  assert.equal(second?.kind, "hard-break");
});

test("hard break disabled keeps the recoverable steer", () => {
  const guard = new LoopGuard({ cooldownMs: 0 });
  const unit = "alpha beta gamma delta epsilon";
  let action;
  for (let i = 0; i < 6; i += 1) action = guard.feed(delta("thinking", 0, `${unit} `)) ?? action;
  assert.equal(action?.kind, "steer-correction");
});

// --- runtime integration ---------------------------------------------------

function runtimeOptions(overrides = {}) {
  return {
    agentDir: "C:/Kripl/pi-agent",
    localModel: { baseUrl: "http://127.0.0.1:1234/v1", modelId: "test-local" },
    ...overrides
  };
}

test("runtime steers a correction (never aborts) when the textual loop guard fires", async (t) => {
  const commands = [];
  t.mock.method(PiRpcProcess.prototype, "send", async (command) => {
    commands.push(command);
    return { success: true };
  });

  const agent = new PiAgentRuntime(runtimeOptions());
  const notifications = [];
  agent.subscribe((event) => {
    if (event.type === "agent.notification") notifications.push(event);
  });

  const unit = "alpha beta gamma delta epsilon";
  for (let i = 0; i < 6; i += 1) {
    agent["handlePiEvent"]({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: `${unit} ` }
    });
  }

  // The intervention must be a recoverable steer, never an abort: an abort ends
  // the whole Pi run and would kill the task.
  const steer = commands.find((command) => command.type === "steer");
  assert.ok(steer, "expected a steer command");
  assert.match(steer.message, /Loop guard/);
  assert.ok(!commands.some((command) => command.type === "abort"), "must not abort the run");
  assert.ok(notifications.some((notification) => /loop guard/i.test(notification.message)));
});

test("runtime steers a plan correction when the agentic loop guard fires", async (t) => {
  const commands = [];
  t.mock.method(PiRpcProcess.prototype, "send", async (command) => {
    commands.push(command);
    return { success: true };
  });

  const agent = new PiAgentRuntime(runtimeOptions());
  const notifications = [];
  agent.subscribe((event) => {
    if (event.type === "agent.notification") notifications.push(event);
  });

  for (let i = 0; i < 3; i += 1) {
    agent["handlePiEvent"]({
      type: "tool_execution_start",
      toolCallId: `c${i}`,
      toolName: "read",
      args: { path: "src/app.ts" }
    });
    agent["handlePiEvent"]({
      type: "tool_execution_end",
      toolCallId: `c${i}`,
      toolName: "read",
      result: { content: "same content" },
      isError: false
    });
  }

  const steer = commands.find((command) => command.type === "steer");
  assert.ok(steer, "expected a steer command");
  assert.match(steer.message, /read/);
  assert.ok(notifications.some((notification) => /loop guard/i.test(notification.message)));
});

test("runtime does not intervene when the loop guard is disabled", async (t) => {
  const commands = [];
  t.mock.method(PiRpcProcess.prototype, "send", async (command) => {
    commands.push(command);
    return { success: true };
  });

  const agent = new PiAgentRuntime(runtimeOptions({ loopGuard: false }));
  const unit = "alpha beta gamma delta epsilon";
  for (let i = 0; i < 6; i += 1) {
    agent["handlePiEvent"]({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: `${unit} ` }
    });
  }

  assert.ok(!commands.some((command) => command.type === "abort"));
  assert.ok(!commands.some((command) => command.type === "steer"));
});

test("runtime hard break aborts then prompts when the loop guard fires", async (t) => {
  const commands = [];
  t.mock.method(PiRpcProcess.prototype, "send", async (command) => {
    commands.push(command);
    return { success: true };
  });

  const agent = new PiAgentRuntime(runtimeOptions({ loopGuard: { hardBreak: true } }));
  const notifications = [];
  agent.subscribe((event) => {
    if (event.type === "agent.notification") notifications.push(event);
  });

  const unit = "alpha beta gamma delta epsilon";
  for (let i = 0; i < 6; i += 1) {
    agent["handlePiEvent"]({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: `${unit} ` }
    });
  }

  // The correction prompt is chained after the abort resolves, so flush the
  // microtask queue before asserting.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const abortIndex = commands.findIndex((command) => command.type === "abort");
  const promptIndex = commands.findIndex((command) => command.type === "prompt");
  assert.ok(abortIndex >= 0, "expected an abort command");
  assert.ok(promptIndex >= 0, "expected a prompt command");
  assert.ok(abortIndex < promptIndex, "abort must come before the correction prompt");
  assert.match(commands[promptIndex].message, /Loop guard/);
  assert.ok(!commands.some((command) => command.type === "steer"), "hard break must not steer");
  assert.ok(notifications.some((notification) => /loop guard/i.test(notification.message)));
});