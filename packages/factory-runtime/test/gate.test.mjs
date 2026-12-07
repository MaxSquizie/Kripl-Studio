import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { GateError, GateRunner } from "../dist/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout;
}

async function pathExists(path) {
  return access(path).then(
    () => true,
    () => false
  );
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), `kripl-gate-${randomBytes(6).toString("hex")}-`));
  const repositoryPath = join(root, "repo");
  const inspectionRoot = join(root, "inspection");
  await mkdir(repositoryPath, { recursive: true });
  await git(repositoryPath, ["init", "--initial-branch=main"]);
  await git(repositoryPath, ["config", "user.name", "Gate Test"]);
  await git(repositoryPath, ["config", "user.email", "gate-test@kripl.local"]);
  await git(repositoryPath, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repositoryPath, "seed.txt"), "seed\n");
  await git(repositoryPath, ["add", "seed.txt"]);
  await git(repositoryPath, ["commit", "-m", "seed"]);
  const revision = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
  return { root, repositoryPath, inspectionRoot, revision };
}

async function withGate(options, fn) {
  const fixture = await createFixture();
  try {
    const gate = await GateRunner.create({
      repositoryPath: fixture.repositoryPath,
      inspectionRoot: fixture.inspectionRoot,
      ...options
    });
    await fn(gate, fixture);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

function nodeArgv(script) {
  return [process.execPath, "-e", script];
}

function request(revision, checkId) {
  return { taskId: "t1", attemptId: "t1#1", checkId, revision };
}

test("approved commands require absolute executable paths and pass on a clean checkout", async () => {
  await withGate({}, async (gate, fixture) => {
    assert.throws(
      () => gate.registerCommand({ id: "relative", description: "Relative", argv: ["node", "-e", ""] }),
      (error) => error instanceof GateError && /absolute executable path/i.test(error.message)
    );

    gate.registerCommand({ id: "ok", description: "Exit zero", argv: nodeArgv("") });
    assert.deepEqual(gate.registeredCheckIds(), ["ok"]);
    assert.throws(
      () => gate.registerCommand({ id: "ok", description: "Duplicate", argv: nodeArgv("") }),
      /immutable/i
    );

    const result = await gate.run(request(fixture.revision, "ok"));
    assert.equal(result.outcome, "passed");
    assert.equal(result.checkId, "ok");
    assert.equal(result.revision, fixture.revision);
  });
});

test("unknown check ids and model-supplied command strings never execute and resolve to unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    const marker = join(fixture.root, "marker.txt");
    gate.registerCommand({
      id: "touch-marker",
      description: "Writes a marker file",
      argv: nodeArgv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`)
    });

    const unknown = await gate.run(request(fixture.revision, "ghost-check"));
    assert.equal(unknown.outcome, "unavailable");
    assert.match(unknown.detail, /unknown check id/i);

    const commandString = await gate.run(request(fixture.revision, 'node -e require("child_process").execSync("calc")'));
    assert.equal(commandString.outcome, "unavailable");
    assert.match(commandString.detail, /unknown check id/i);

    assert.equal(await pathExists(marker), false);

    const controlled = await gate.run(request(fixture.revision, "touch-marker"));
    assert.equal(controlled.outcome, "passed");
    assert.equal(await pathExists(marker), true);
  });
});

test("a timed-out check resolves to unavailable with a bounded wait", async () => {
  await withGate({ defaultTimeoutMs: 400 }, async (gate, fixture) => {
    gate.registerCommand({
      id: "slow",
      description: "Sleeps far longer than the timeout",
      argv: nodeArgv("setTimeout(() => undefined, 20000)")
    });
    const result = await gate.run(request(fixture.revision, "slow"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /timed out/i);
  });
});

test("a missing executable resolves to unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    const missing = join(fixture.root, "no-such-executable.exe");
    gate.registerCommand({ id: "missing", description: "Missing executable", argv: [missing] });
    const result = await gate.run(request(fixture.revision, "missing"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /not available/i);
  });
});

test("oversized check output resolves to unavailable", async () => {
  await withGate({ maxOutputBytes: 128 }, async (gate, fixture) => {
    gate.registerCommand({
      id: "noisy",
      description: "Prints far more than the bounded buffer",
      argv: nodeArgv('process.stdout.write("x".repeat(8192))')
    });
    const result = await gate.run(request(fixture.revision, "noisy"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /bounded buffer/i);
  });
});

test("a check that mutates the inspection checkout resolves to unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    gate.registerCommand({
      id: "mutator",
      description: "Writes a file into the checkout",
      argv: nodeArgv('require("node:fs").writeFileSync("dirty.txt", "x")')
    });
    const result = await gate.run(request(fixture.revision, "mutator"));
    assert.equal(result.outcome, "unavailable");
    assert.match(result.detail, /mutated/i);
  });
});

test("a nonzero process exit resolves to failed rather than unavailable", async () => {
  await withGate({}, async (gate, fixture) => {
    gate.registerCommand({ id: "exit3", description: "Exits with code 3", argv: nodeArgv("process.exit(3)") });
    const result = await gate.run(request(fixture.revision, "exit3"));
    assert.equal(result.outcome, "failed");
    assert.match(result.detail, /code 3/);
  });
});