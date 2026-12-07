import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const compiled = buildSync({
  stdin: {
    contents: `
      export { reconfigureAdmission, runAdmitted } from "../src/main/admission";
      export { runFactoryInferenceTurn, factoryAdmissionSnapshot } from "../src/main/factory-execution";
    `,
    resolveDir: fileURLToPath(new URL("../test", import.meta.url)),
    loader: "ts"
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  logLevel: "silent"
}).outputFiles[0].text;
const admissionModule = { exports: {} };
new Function("require", "module", "exports", compiled)(createRequire(import.meta.url), admissionModule, admissionModule.exports);
const {
  reconfigureAdmission,
  runAdmitted,
  runFactoryInferenceTurn,
  factoryAdmissionSnapshot
} = admissionModule.exports;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const createDeferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const stubReply = {
  model: "local-model",
  choices: [{ message: { content: "stub-response" } }],
  usage: { prompt_tokens: 3, completion_tokens: 2 }
};

function startStubServer(gate) {
  const state = { requestCount: 0, inFlight: 0, maxInFlight: 0 };
  const server = http.createServer((req, res) => {
    state.requestCount += 1;
    state.inFlight += 1;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;
    void gate.promise.then(() => {
      const body = JSON.stringify(stubReply);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      state.inFlight -= 1;
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, state, port: server.address().port });
    });
  });
}

function stopStubServer(server) {
  server.close();
  server.closeAllConnections();
}

const messages = [{ role: "user", content: "factory task" }];

test("capacity-1 shared scheduler serializes concurrent factory turns and is shared with Agent inference", async () => {
  const gate = createDeferred();
  const { server, state, port } = await startStubServer(gate);
  try {
    reconfigureAdmission(`http://127.0.0.1:${port}/v1`, "local-model");

    const first = runFactoryInferenceTurn({ requestId: "factory-turn-1", modelId: "local-model", messages });
    await delay(80);
    assert.equal(state.requestCount, 1);
    assert.equal(factoryAdmissionSnapshot().servers[0].free, 0);

    const second = runFactoryInferenceTurn({ requestId: "factory-turn-2", modelId: "local-model", messages });
    await delay(80);
    assert.equal(state.requestCount, 1);
    const held = factoryAdmissionSnapshot();
    assert.equal(held.servers[0].free, 0);
    assert.equal(held.waiting.length, 1);
    assert.equal(held.waiting[0].requestId, "factory-turn-2");

    gate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.content, "stub-response");
    assert.equal(secondResult.content, "stub-response");
    assert.equal(state.requestCount, 2);
    assert.equal(state.maxInFlight, 1);

    const agentGate = createDeferred();
    const agentTurn = runAdmitted("local-model", async () => {
      await agentGate.promise;
      return "agent";
    });
    await delay(50);
    const factory = runFactoryInferenceTurn({ requestId: "factory-turn-3", modelId: "local-model", messages });
    await delay(80);
    assert.equal(state.requestCount, 2);
    assert.equal(factoryAdmissionSnapshot().waiting.length, 1);
    agentGate.resolve();
    const agentResult = await agentTurn;
    const factoryResult = await factory;
    assert.equal(agentResult, "agent");
    assert.equal(factoryResult.content, "stub-response");
    assert.equal(state.requestCount, 3);

    const busyHold = createDeferred();
    gate.promise = busyHold.promise;
    const busyTurn = runFactoryInferenceTurn({ requestId: "factory-turn-4", modelId: "local-model", messages });
    await delay(80);
    assert.equal(state.requestCount, 4);
    assert.equal(factoryAdmissionSnapshot().servers[0].free, 0);

    const blockedAgent = runAdmitted("local-model", async () => "agent-2");
    await delay(80);
    assert.equal(state.requestCount, 4);
    const blocked = factoryAdmissionSnapshot();
    assert.equal(blocked.servers[0].free, 0);
    assert.equal(blocked.waiting.length, 1);
    assert.equal(blocked.waiting[0].requestId.startsWith("desktop-inference-"), true);

    busyHold.resolve();
    const busyResult = await busyTurn;
    assert.equal(busyResult.content, "stub-response");
    const blockedAgentResult = await blockedAgent;
    assert.equal(blockedAgentResult, "agent-2");

    const snapshot = factoryAdmissionSnapshot();
    assert.equal(snapshot.servers[0].free, 1);
    assert.deepEqual(snapshot.waiting, []);
    assert.equal(snapshot.reservedTokens, 0);
  } finally {
    stopStubServer(server);
  }
});

test("admission refusals never reach the stub endpoint", async () => {
  const gate = createDeferred();
  const { server, state, port } = await startStubServer(gate);
  try {
    reconfigureAdmission(`http://127.0.0.1:${port}/v1`, "local-model", 100);

    await assert.rejects(
      () => runFactoryInferenceTurn({
        requestId: "factory-turn-budget",
        modelId: "local-model",
        messages,
        tokens: 500
      }),
      /token budget exhausted/
    );
    assert.equal(state.requestCount, 0);

    await assert.rejects(
      () => runFactoryInferenceTurn({
        requestId: "factory-turn-unhosted",
        modelId: "other-model",
        messages
      }),
      /no admission server hosts model/
    );
    assert.equal(state.requestCount, 0);

    const snapshot = factoryAdmissionSnapshot();
    assert.equal(snapshot.tokenBudget, 100);
    assert.equal(snapshot.reservedTokens, 0);
    assert.equal(snapshot.servers[0].free, 1);
    assert.deepEqual(snapshot.waiting, []);
  } finally {
    stopStubServer(server);
  }
});