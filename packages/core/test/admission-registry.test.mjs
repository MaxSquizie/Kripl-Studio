import assert from "node:assert/strict";
import test from "node:test";

import {
  AdmissionBudgetError,
  AdmissionError,
  InferenceAdmissionScheduler,
  ModelRegistry,
  ModelRegistryError
} from "../dist/index.js";

const localOnlyValidator = (serverUrl) => {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?(\/.*)?$/.test(serverUrl)) {
    throw new Error(`endpoint rejected: "${serverUrl}" is not a loopback URL`);
  }
  return serverUrl;
};

const localModel = { provider: "local-openai", id: "local-model", name: "Local Model", local: true };

test("capacity is enforced through the admission queue without bypass", () => {
  const scheduler = new InferenceAdmissionScheduler({
    servers: [{ id: "local-a", url: "http://127.0.0.1:8080", capacity: 1 }],
    validateEndpoint: localOnlyValidator
  });
  const first = scheduler.submit({ requestId: "r1", modelId: "m1", tokens: 4 });
  assert.equal(first.status, "admitted");
  assert.equal(first.serverId, "local-a");
  assert.equal(scheduler.submit({ requestId: "r2", modelId: "m1", tokens: 4 }).status, "waiting");
  assert.equal(scheduler.submit({ requestId: "r3", modelId: "m1" }).status, "waiting");
  let snap = scheduler.snapshot();
  assert.equal(snap.servers[0].free, 0);
  assert.deepEqual(snap.waiting.map((entry) => entry.requestId), ["r2", "r3"]);
  assert.equal(snap.reservedTokens, 4);

  scheduler.release("r1");
  snap = scheduler.snapshot();
  assert.deepEqual(snap.waiting.map((entry) => entry.requestId), ["r3"]);
  assert.equal(snap.servers[0].free, 0);
  assert.equal(snap.reservedTokens, 8);

  scheduler.release("r2");
  snap = scheduler.snapshot();
  assert.deepEqual(snap.waiting, []);
  assert.equal(snap.servers[0].free, 0);
  assert.equal(snap.reservedTokens, 4);

  scheduler.release("r3");
  snap = scheduler.snapshot();
  assert.equal(snap.servers[0].free, 1);
  assert.equal(snap.reservedTokens, 0);
});

test("requests never overflow a capacity-restricted model onto another server", () => {
  const scheduler = new InferenceAdmissionScheduler({
    servers: [
      { id: "local-a", url: "http://127.0.0.1:8080", capacity: 1, modelIds: ["m1"] },
      { id: "local-b", url: "http://127.0.0.1:8081", capacity: 1, modelIds: ["m2"] }
    ],
    validateEndpoint: localOnlyValidator
  });
  const first = scheduler.submit({ requestId: "r1", modelId: "m1" });
  assert.equal(first.serverId, "local-a");
  assert.equal(scheduler.submit({ requestId: "r2", modelId: "m1" }).status, "waiting");
  let snap = scheduler.snapshot();
  assert.deepEqual(
    snap.servers.map((server) => [server.id, server.free]),
    [["local-a", 0], ["local-b", 1]]
  );
  assert.deepEqual(snap.waiting.map((entry) => entry.requestId), ["r2"]);

  scheduler.release("r1");
  snap = scheduler.snapshot();
  assert.deepEqual(
    snap.servers.map((server) => [server.id, server.free]),
    [["local-a", 0], ["local-b", 1]]
  );
  assert.deepEqual(snap.waiting, []);

  scheduler.release("r2");
  assert.throws(
    () => scheduler.submit({ requestId: "r3", modelId: "m3" }),
    AdmissionError
  );
});

test("a pinned request waits and never resolves to another model or server", () => {
  const scheduler = new InferenceAdmissionScheduler({
    servers: [
      { id: "local-a", url: "http://127.0.0.1:8080", capacity: 1, modelIds: ["m1"] },
      { id: "local-b", url: "http://127.0.0.1:8081", capacity: 1 }
    ],
    validateEndpoint: localOnlyValidator
  });
  const pinnedRun = scheduler.submit({ requestId: "p1", modelId: "m1", serverId: "local-a", pinned: true, tokens: 1 });
  assert.equal(pinnedRun.status, "admitted");
  assert.equal(pinnedRun.serverId, "local-a");
  assert.equal(
    scheduler.submit({ requestId: "p2", modelId: "m1", serverId: "local-a", pinned: true, tokens: 1 }).status,
    "waiting"
  );
  const flexible = scheduler.submit({ requestId: "f1", modelId: "m1", tokens: 1 });
  assert.equal(flexible.status, "admitted");
  assert.equal(flexible.serverId, "local-b");

  let snap = scheduler.snapshot();
  assert.deepEqual(snap.waiting.map((entry) => entry.requestId), ["p2"]);
  assert.equal(snap.waiting[0].pinnedServerId, "local-a");
  assert.equal(snap.waiting[0].pinned, true);

  scheduler.release("f1");
  snap = scheduler.snapshot();
  assert.deepEqual(snap.waiting.map((entry) => entry.requestId), ["p2"]);
  assert.equal(snap.servers.find((server) => server.id === "local-b").free, 1);

  scheduler.release("p1");
  snap = scheduler.snapshot();
  assert.deepEqual(snap.waiting, []);
  assert.equal(snap.servers.find((server) => server.id === "local-a").free, 0);
  assert.equal(snap.servers.find((server) => server.id === "local-b").free, 1);

  scheduler.release("p2");
  assert.throws(
    () => scheduler.submit({ requestId: "p3", modelId: "m1", pinned: true }),
    AdmissionError
  );
  assert.throws(
    () => scheduler.submit({ requestId: "p4", modelId: "m2", serverId: "local-a", pinned: true }),
    AdmissionError
  );
});

test("registry rejects validator-rejected servers with no cloud fallback", () => {
  const registry = new ModelRegistry(localOnlyValidator);
  registry.register({
    role: "worker",
    name: "local-worker",
    model: localModel,
    serverUrl: "http://127.0.0.1:8090/v1"
  });
  assert.throws(
    () =>
      registry.register({
        role: "worker",
        name: "cloud-worker",
        model: { provider: "openai", id: "cloud-model", name: "Cloud Model", local: false },
        serverUrl: "https://api.example.com/v1"
      }),
    ModelRegistryError
  );

  const resolved = registry.resolve("worker");
  assert.deepEqual(resolved.map((entry) => entry.name), ["local-worker"]);
  assert.equal(resolved[0].serverUrl, "http://127.0.0.1:8090/v1");
  assert.ok(resolved.every((entry) => !entry.serverUrl.startsWith("https://")));

  assert.throws(() => registry.resolve("director"), ModelRegistryError);
});

test("registry and scheduler refuse everything without an endpoint validator", () => {
  const registry = new ModelRegistry();
  assert.throws(
    () =>
      registry.register({
        role: "worker",
        name: "worker-1",
        model: localModel,
        serverUrl: "http://127.0.0.1:8090/v1"
      }),
    ModelRegistryError
  );
  assert.throws(() => registry.list("worker"), ModelRegistryError);
  assert.throws(() => registry.resolve("worker"), ModelRegistryError);

  assert.throws(
    () =>
      new InferenceAdmissionScheduler({
        servers: [{ id: "local-a", url: "http://127.0.0.1:8080", capacity: 1 }]
      }),
    AdmissionError
  );
});

test("scheduler construction fails closed on validator-rejected servers", () => {
  assert.throws(
    () =>
      new InferenceAdmissionScheduler({
        servers: [
          { id: "local", url: "http://127.0.0.1:8080", capacity: 1 },
          { id: "remote", url: "https://api.example.com/v1", capacity: 4 }
        ],
        validateEndpoint: localOnlyValidator
      }),
    AdmissionError
  );
});

test("token budget exhaustion is refused explicitly", () => {
  const scheduler = new InferenceAdmissionScheduler({
    servers: [{ id: "local-a", url: "http://127.0.0.1:8080", capacity: 4 }],
    validateEndpoint: localOnlyValidator,
    tokenBudget: 100
  });
  const admitted = scheduler.submit({ requestId: "b1", modelId: "m1", tokens: 60 });
  assert.equal(admitted.status, "admitted");

  const overBudget = assert.throws(
    () => scheduler.submit({ requestId: "b2", modelId: "m1", tokens: 60 }),
    AdmissionBudgetError
  );
  assert.match(overBudget.message, /token budget exhausted/);

  assert.equal(scheduler.submit({ requestId: "b3", modelId: "m1", tokens: 40 }).status, "admitted");
  assert.throws(
    () => scheduler.submit({ requestId: "b4", modelId: "m1", tokens: 1 }),
    AdmissionBudgetError
  );

  scheduler.release("b1");
  scheduler.release("b3");
  assert.equal(scheduler.snapshot().reservedTokens, 0);
  assert.equal(scheduler.submit({ requestId: "b5", modelId: "m1", tokens: 100 }).status, "admitted");
  assert.equal(scheduler.snapshot().reservedTokens, 100);
  scheduler.release("b5");
});