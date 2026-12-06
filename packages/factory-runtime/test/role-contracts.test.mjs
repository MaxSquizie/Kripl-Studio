import assert from "node:assert/strict";
import test from "node:test";
import { parseFactoryPlan, parseJudgeVerdict, roleInstruction, directorPrompt, FactoryAgentTurnExecutor } from "../dist/index.js";

const definition = { id: "run", name: "Run", repositoryPath: "C:/project", baseRevision: "a".repeat(40), objective: "Implement feature", autonomy: "plan-first", documents: [] };
const task = (id, dependencies = []) => ({ id, title: id, instruction: "Implement " + id, dependencies, allowedPaths: ["src/"], criteria: [{ id: "c", description: "Test", proof: { kind: "check", checkId: "test" } }], maxAttempts: 2 });
const plan = tasks => JSON.stringify({ tasks });

test("structured plan validates dependencies and approved checks", () => {
  const tasks = [task("a"), task("b", ["a"])];
  assert.deepEqual(parseFactoryPlan(plan(tasks), definition, ["test"]), tasks);
  assert.throws(() => parseFactoryPlan(plan(tasks), definition, []), /Unknown approved/);
  assert.throws(() => parseFactoryPlan(plan([task("a", ["b"]), task("b", ["a"])]), definition, ["test"]), /cycle/);
  assert.throws(() => parseFactoryPlan(plan([task("a", ["x"])]), definition, ["test"]), /Unknown dependency/);
});

test("plan rejects unsafe scope and unrecognized fields", () => {
  for (const path of ["../out", "/root", "src/.git/config", "C:/path", "src\\file", "src/NUL"]) {
    assert.throws(() => parseFactoryPlan(plan([{ ...task("a"), allowedPaths: [path] }]), definition, ["test"]), /write scope/);
  }
  assert.throws(() => parseFactoryPlan(plan([{ ...task("a"), command: "something" }]), definition, ["test"]), /fields/);
  assert.throws(() => parseFactoryPlan(plan([{ ...task("a"), maxAttempts: 50 }]), definition, ["test"]), /attempt count/);
  assert.throws(() => parseFactoryPlan("Here is a plan: " + plan([task("a")]), definition, ["test"]));
});

test("judge verdict is bound to host identity and revision", () => {
  const revision = "b".repeat(40);
  assert.deepEqual(parseJudgeVerdict('{"verdict":"reject","findings":["Defect"]}', revision, "judge"), { revision, judgeId: "judge", verdict: "reject", findings: ["Defect"] });
  assert.throws(() => parseJudgeVerdict('{"verdict":"accept","findings":["Defect"]}', revision, "judge"), /unresolved/);
  assert.throws(() => parseJudgeVerdict('{"verdict":"hold","findings":[]}', revision, "judge"), /explain/);
  assert.throws(() => parseJudgeVerdict('{"verdict":"accept","findings":[],"revision":"other"}', revision, "judge"), /fields/);
  assert.match(roleInstruction("judge", "Check API behavior"), /Never modify files/);
  assert.match(directorPrompt(definition, ["test"]), /Implement feature/);
});

function runtime(mode = "normal") {
  let listener = () => {};
  let sent = false;
  let disposed = false;
  const emit = event => listener(event);
  return {
    id: "mock",
    async start() { emit({ type: "agent.status", status: "ready" }); },
    async send() {
      sent = true;
      if (mode === "hang") return;
      emit({ type: "agent.status", status: "running" });
      if (mode === "interaction") {
        emit({ type: "agent.interaction", request: { id: "i", kind: "confirm", title: "Permission" } });
        return;
      }
      if (mode === "telemetry") {
        emit({ type: "agent.stream", channel: "thinking", phase: "delta", contentIndex: 0, delta: "hidden thinking" });
        emit({ type: "agent.stream", channel: "text", phase: "delta", contentIndex: 1, delta: "result" });
        emit({ type: "agent.tool", phase: "started", callId: "call", name: "read" });
        emit({ type: "agent.tool", phase: "completed", callId: "call", name: "read" });
      }
      emit({ type: "agent.usage", totalTokens: 10 });
      emit({ type: "agent.usage", ...(mode === "unknown" ? {} : { totalTokens: 5 }) });
      emit({ type: "agent.status", status: "ready" });
    },
    async respondToInteraction(response) {
      assert.deepEqual(response, { id: "i", confirmed: true });
      emit({ type: "agent.usage", totalTokens: 7 });
      emit({ type: "agent.status", status: "ready" });
    },
    async getSessionSnapshot() { return { sessionId: "s", messageCount: sent ? 2 : 0, messages: sent ? [{ role: "user", text: "prompt" }, { role: "assistant", text: "result" }] : [] }; },
    async dispose() { disposed = true; if (mode === "dispose-fail") throw Error("not terminated"); },
    subscribe(fn) { listener = fn; return () => { listener = () => {}; }; },
    get disposed() { return disposed; }
  };
}
const request = { agentId: "judge", role: "judge", model: { id: "local", connection: { endpoint: "http://127.0.0.1:1234/v1", modelId: "local" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["judge"], capabilities: ["tools"] }, workspacePath: "C:/workspace", prompt: "review", timeoutMs: 1000 };

test("turn waits for settled status and collects per-message usage", async () => {
  const agent = runtime();
  const runner = new FactoryAgentTurnExecutor({ async create(launch) {
    assert.equal(launch.access, "read-only");
    assert.match(launch.systemInstruction, /Never modify files/);
    return agent;
  } });
  assert.deepEqual(await runner.run(request), { status: "completed", text: "result", totalTokens: 15, terminated: true });
  assert.equal(agent.disposed, true);
});

test("unknown usage, permission requests, timeout and unconfirmed termination fail closed", async () => {
  for (const mode of ["unknown", "interaction", "hang", "dispose-fail"]) {
    const agent = runtime(mode);
    const runner = new FactoryAgentTurnExecutor({ async create() { return agent; } });
    const result = await runner.run({ ...request, timeoutMs: mode === "hang" ? 20 : 1000 });
    assert.equal(result.totalTokens, null);
    assert.equal(result.observedTokens, mode === "unknown" ? 10 : mode === "dispose-fail" ? 15 : undefined);
    assert.equal(result.status, mode === "unknown" ? "completed" : mode === "interaction" ? "blocked" : "failed");
    assert.equal(result.terminated, mode !== "dispose-fail");
  }
});

test("owner confirmation resumes the same agent turn", async () => {
  const agent = runtime("interaction");
  const runner = new FactoryAgentTurnExecutor({ async create() { return agent; } }, undefined, async (question, signal) => {
    assert.equal(question.id, "i");
    assert.equal(signal.aborted, false);
    return true;
  });
  assert.deepEqual(await runner.run(request), { status: "completed", text: "result", totalTokens: 7, terminated: true });
});

test("expired owner request cannot respond to a disposed agent", async () => {
  const agent = runtime("interaction");
  let resolve;
  let signal;
  let responded = false;
  agent.respondToInteraction = async () => { responded = true; };
  const runner = new FactoryAgentTurnExecutor({ async create() { return agent; } }, undefined, (_question, abortSignal) => {
    signal = abortSignal;
    return new Promise(done => { resolve = done; });
  });
  const result = await runner.run({ ...request, timeoutMs: 30 });
  assert.equal(result.status, "failed");
  assert.equal(result.terminated, true);
  assert.equal(signal.aborted, true);
  resolve(true);
  await new Promise(done => setImmediate(done));
  assert.equal(responded, false);
});

test("live activity reflects actual stream and tool events, without exposing thinking text", async () => {
  const observations = [];
  const agent = runtime("telemetry");
  const executor = new FactoryAgentTurnExecutor({ async create() { return agent; } }, (activity, id) => {
    assert.equal(id, request.agentId);
    observations.push(activity);
  });
  assert.equal((await executor.run(request)).status, "completed");
  const tool = observations.find(activity => activity?.currentTool === "read");
  assert.equal(tool.stage, "tool");
  assert.equal(tool.responseTail, "result");
  assert.equal(tool.generatedChars, "hidden thinkingresult".length);
  assert.ok(tool.lastProgressAt >= tool.startedAt);
  assert.ok(observations.some(activity => activity?.reportedTokens === 15));
  assert.ok(!JSON.stringify(observations).includes("hidden thinking"));
  assert.equal(observations.at(-1), null);
});
