import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { InferenceAdmissionScheduler } from "@kripl/core";

import { LocalOpenAIProvider } from "../dist/index.js";

const localOnlyValidator = (serverUrl) => {
  if (!/^http:\/\/127\.0\.0\.1(:\d{1,5})?(\/.*)?$/.test(serverUrl)) {
    throw new Error(`endpoint rejected: "${serverUrl}" is not a loopback URL`);
  }
  return serverUrl;
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chatPayload(model) {
  return {
    model,
    choices: [{ message: { role: "assistant", content: `reply:${model}` } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 }
  };
}

async function withChatServer(run, { gateFirst = true } = {}) {
  let chatCount = 0;
  let firstArrived;
  let releaseFirst;
  const firstArrivedPromise = new Promise((resolve) => {
    firstArrived = resolve;
  });
  const firstGatePromise = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const server = createServer((request, response) => {
    if (request.url === "/v1/chat/completions") {
      chatCount += 1;
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const payload = JSON.parse(body);
        const finish = () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(chatPayload(payload.model)));
        };
        if (chatCount === 1 && gateFirst) {
          firstArrived(payload.model);
          firstGatePromise.then(finish);
        } else {
          finish();
        }
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    await run({ origin, firstArrivedPromise, releaseFirst, chatCount: () => chatCount });
  } finally {
    releaseFirst();
    server.close();
    await once(server, "close");
  }
}

test("a request over capacity waits instead of executing", async () => {
  await withChatServer(async ({ origin, firstArrivedPromise, releaseFirst, chatCount }) => {
    const scheduler = new InferenceAdmissionScheduler({
      servers: [{ id: "local-a", url: origin, capacity: 1 }],
      validateEndpoint: localOnlyValidator
    });
    const provider = new LocalOpenAIProvider({
      baseUrl: origin,
      requestTimeoutMs: 10_000,
      admission: scheduler
    });

    const first = provider.send({
      requestId: "req-1",
      modelId: "local-model",
      messages: [{ role: "user", content: "hello" }],
      tokens: 4
    });
    await firstArrivedPromise;
    assert.equal(chatCount(), 1);
    assert.equal(scheduler.snapshot().servers[0].free, 0);

    const second = provider.send({
      requestId: "req-2",
      modelId: "local-model",
      messages: [{ role: "user", content: "hello" }],
      tokens: 4
    });
    await delay(100);
    assert.equal(chatCount(), 1);
    assert.deepEqual(
      scheduler.snapshot().waiting.map((entry) => entry.requestId),
      ["req-2"]
    );

    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.content, "reply:local-model");
    assert.equal(secondResult.content, "reply:local-model");
    assert.equal(chatCount(), 2);

    const snapshot = scheduler.snapshot();
    assert.equal(snapshot.servers[0].free, 1);
    assert.deepEqual(snapshot.waiting, []);
    assert.equal(snapshot.reservedTokens, 0);
  });
});

test("a refused admission fails the request without reaching the endpoint", async () => {
  await withChatServer(async ({ origin, chatCount }) => {
    const scheduler = new InferenceAdmissionScheduler({
      servers: [{ id: "local-a", url: origin, capacity: 1 }],
      validateEndpoint: localOnlyValidator,
      tokenBudget: 0
    });
    const provider = new LocalOpenAIProvider({
      baseUrl: origin,
      requestTimeoutMs: 10_000,
      admission: scheduler
    });

    await assert.rejects(
      () =>
        provider.send({
          requestId: "req-budget",
          modelId: "local-model",
          messages: [{ role: "user", content: "hello" }],
          tokens: 5
        }),
      /token budget/
    );
    assert.equal(chatCount(), 0);
  });
});

test("an unhosted model fails admission instead of executing", async () => {
  await withChatServer(async ({ origin, chatCount }) => {
    const scheduler = new InferenceAdmissionScheduler({
      servers: [
        { id: "local-a", url: origin, capacity: 1, modelIds: ["other-model"] }
      ],
      validateEndpoint: localOnlyValidator
    });
    const provider = new LocalOpenAIProvider({
      baseUrl: origin,
      requestTimeoutMs: 10_000,
      admission: scheduler
    });

    await assert.rejects(
      () =>
        provider.send({
          requestId: "req-unhosted",
          modelId: "local-model",
          messages: [{ role: "user", content: "hello" }]
        }),
      /no admission server hosts model/
    );
    assert.equal(chatCount(), 0);
  });
});

test("send executes directly when no scheduler is configured", async () => {
  await withChatServer(
    async ({ origin }) => {
      const provider = new LocalOpenAIProvider({
        baseUrl: origin,
        requestTimeoutMs: 10_000
      });

      const result = await provider.send({
        requestId: "req-plain",
        modelId: "local-model",
        messages: [{ role: "user", content: "hello" }]
      });
      assert.equal(result.modelId, "local-model");
      assert.equal(result.content, "reply:local-model");
      assert.equal(result.inputTokens, 3);
      assert.equal(result.outputTokens, 2);
    },
    { gateFirst: false }
  );
});

test("the constructor rejects an admission object without the scheduler interface", () => {
  assert.throws(
    () => new LocalOpenAIProvider({ baseUrl: "http://127.0.0.1:1234", admission: {} }),
    /submit, release and snapshot/
  );
  const provider = new LocalOpenAIProvider({ baseUrl: "http://127.0.0.1:1234" });
  assert.equal(provider.send.length, 1);
});