import assert from "node:assert/strict";
import test from "node:test";

import {
  reconfigureAdmission,
  runAdmitted,
  sharedAdmissionScheduler
} from "../src/main/admission.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("capacity-1 admission serializes concurrent runAdmitted calls", async () => {
  reconfigureAdmission("http://127.0.0.1:8321/v1", "local-model");
  const scheduler = sharedAdmissionScheduler();
  assert.equal(scheduler.snapshot().servers.length, 1);
  assert.equal(scheduler.snapshot().servers[0].capacity, 1);

  const events = [];
  let releaseFirst;
  const firstHeld = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const first = runAdmitted("local-model", async () => {
    events.push("first:start");
    await firstHeld;
    events.push("first:end");
    return "first";
  });
  await delay(80);
  assert.deepEqual(events, ["first:start"]);
  assert.equal(scheduler.snapshot().servers[0].free, 0);

  const second = runAdmitted("local-model", async () => {
    events.push("second:start");
    return "second";
  });
  await delay(80);
  assert.deepEqual(events, ["first:start"]);
  assert.equal(scheduler.snapshot().waiting.length, 1);

  releaseFirst();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult, "first");
  assert.equal(secondResult, "second");
  assert.deepEqual(events, ["first:start", "first:end", "second:start"]);

  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.servers[0].free, 1);
  assert.deepEqual(snapshot.waiting, []);
});

test("a request for a model no server hosts fails without executing", async () => {
  let executed = false;
  await assert.rejects(
    () =>
      runAdmitted("unhosted-model", async () => {
        executed = true;
      }),
    /no admission server hosts model/
  );
  assert.equal(executed, false);

  const snapshot = sharedAdmissionScheduler().snapshot();
  assert.equal(snapshot.servers[0].free, 1);
  assert.deepEqual(snapshot.waiting, []);
});

test("a failing admitted function propagates and releases the lease", async () => {
  await assert.rejects(
    () =>
      runAdmitted("local-model", async () => {
        throw new Error("turn failed");
      }),
    /turn failed/
  );

  const snapshot = sharedAdmissionScheduler().snapshot();
  assert.equal(snapshot.servers[0].free, 1);
  assert.deepEqual(snapshot.waiting, []);
});