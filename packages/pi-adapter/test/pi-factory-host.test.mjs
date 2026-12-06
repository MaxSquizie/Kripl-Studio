import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiFactoryAgentHost, piRpcArguments, createPiEnvironment } from "../dist/index.js";

const policy = { version: 1, rules: { "filesystem.read.workspace": "allow", "filesystem.write.workspace": "allow" } };

function response(res, delta, reason) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write("data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] }) + "\n\n");
  res.write("data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: reason }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }) + "\n\n");
  res.end("data: [DONE]\n\n");
}

test("factory RPC arguments and environment opt into restricted mode without affecting normal Agent", () => {
  const standard = piRpcArguments({ agentDir: "agent" });
  assert.equal(standard.length, 1);
  const args = piRpcArguments({ agentDir: "agent", factoryAccess: "read-only" });
  assert.ok(args.includes("--no-approve"));
  assert.ok(args.includes("--no-extensions"));
  assert.ok(args.includes("--no-context-files"));
  assert.equal(args[args.indexOf("--tools") + 1], "read,ls");
  const workerArgs = piRpcArguments({ agentDir: "agent", factoryAccess: "worker" });
  assert.equal(workerArgs[workerArgs.indexOf("--tools") + 1], "read,ls,write,edit");
  const repairArgs = piRpcArguments({ agentDir: "agent", factoryAccess: "no-tools" });
  assert.ok(repairArgs.includes("--no-tools"));
  assert.ok(!repairArgs.includes("--tools"));
  const env = createPiEnvironment({ agentDir: "agent", factoryAccess: "worker", toolBridge: { baseUrl: "http://localhost", token: "secret" } });
  assert.equal(env.PI_OFFLINE, "1");
  assert.equal(env.KRIPL_TOOL_BRIDGE_TOKEN, undefined);
});

test("auto-confirmed real Pi worker can write only assigned paths and Judge has read-only tools", { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "kripl-pi-factory-"));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, ".pi", "extensions"), { recursive: true });
  await writeFile(join(workspace, ".pi", "extensions", "untrusted.ts"), "throw new Error('Untrusted project extension must not run')");
  await writeFile(join(workspace, "allowed.txt"), "old");
  await writeFile(join(workspace, "denied.txt"), "untouched");
  const requests = [];
  const failures = [];
  let mode = "worker";
  let index = 0;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      requests.push(body);
      const names = (body.tools ?? []).map(tool => tool.function.name).sort();
      assert.deepEqual(names, mode === "worker" ? ["edit", "ls", "read", "write"] : mode === "judge" ? ["ls", "read"] : []);
      assert.ok(JSON.stringify(body.messages).includes("Factory role instruction"));
      index++;
      if (mode === "worker" && index <= 2) {
        const path = index === 1 ? "denied.txt" : "allowed.txt";
        response(res, { tool_calls: [{ index: 0, id: "call-" + index, type: "function", function: { name: "write", arguments: JSON.stringify({ path, content: "updated" }) } }] }, "tool_calls");
      } else {
        if (mode === "worker") {
          assert.ok(JSON.stringify(body.messages).includes("Path outside task write scope"));
        }
        response(res, { content: "Done" }, "stop");
      }
    } catch (error) {
      failures.push(error);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Fixture failed" } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = new PiFactoryAgentHost({ storageRoot: join(root, "sessions"), permissionPolicy: { ...policy, rules: { ...policy.rules, "filesystem.write.workspace": "ask" } }, autoConfirmRequests: true });
  const model = { id: "fixture", connection: { endpoint: "http://127.0.0.1:" + server.address().port + "/v1", modelId: "fixture" }, resourceGroup: "gpu", maxConcurrent: 1, roles: ["worker", "judge", "director"], capabilities: ["tools"] };
  const agents = [];
  t.after(async () => {
    for (const agent of agents) await agent.dispose();
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function run(role, access, allowedPaths) {
    const agent = await host.create({ agentId: role, role, access, allowedPaths, model, systemInstruction: "Factory role instruction" });
    agents.push(agent);
    let running = false;
    let unsub;
    let abort;
    const settled = new Promise((resolve, reject) => {
      unsub = agent.subscribe(event => {
        if (event.type !== "agent.status") return;
        if (event.status === "running") running = true;
        if (running && event.status === "ready") resolve();
        if (event.status === "error") reject(new Error(event.message));
      });
      abort = () => reject(new Error("Fixture aborted"));
      t.signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.all([agent.start({ workspacePath: workspace }).then(() => agent.send({ text: "Perform assigned task" })), settled]);
      const snapshot = await agent.getSessionSnapshot();
      assert.equal(snapshot.messages.at(-1)?.text, "Done");
    } finally {
      unsub();
      t.signal.removeEventListener("abort", abort);
      await agent.dispose();
    }
  }
  await run("worker", "worker", ["allowed.txt"]);
  assert.equal(await readFile(join(workspace, "denied.txt"), "utf8"), "untouched");
  assert.equal(await readFile(join(workspace, "allowed.txt"), "utf8"), "updated");
  mode = "judge";
  index = 0;
  await run("judge", "read-only", []);
  mode = "repair";
  await run("director", "no-tools", []);
  assert.deepEqual(failures, []);
  assert.equal(requests.length, 5);
});
