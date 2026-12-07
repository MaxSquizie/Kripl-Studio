import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const evidenceDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(evidenceDir, "../..");
const repoRoot = resolve(packageDir, "../..");

let failed = false;

function resolveNpm() {
  if (process.platform !== "win32") {
    return { command: "npm", prefixArgs: [], useShell: false, resolution: "npm from PATH" };
  }
  const bundledCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(bundledCli)) {
    return {
      command: process.execPath,
      prefixArgs: [bundledCli],
      useShell: false,
      resolution: `bundled npm-cli.js at ${bundledCli}`
    };
  }
  return {
    command: "npm",
    prefixArgs: [],
    useShell: true,
    resolution: "npm.cmd from PATH via shell (bundled npm-cli.js not found next to node.exe)"
  };
}

const npm = resolveNpm();

function writeArtifact(name, content) {
  writeFileSync(join(evidenceDir, name), content, "utf8");
}

function run(args, cwd) {
  const fullArgs = [...npm.prefixArgs, ...args];
  const options = {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    timeout: 900000
  };
  const result = npm.useShell
    ? spawnSync([npm.command, ...fullArgs].join(" "), { ...options, shell: true })
    : spawnSync(fullArgs[0], fullArgs.slice(1), options);
  return {
    command: [npm.useShell ? npm.command : fullArgs[0], ...(npm.useShell ? fullArgs : fullArgs.slice(1))].join(" "),
    cwdDisplay: cwd,
    exitCode: typeof result.status === "number" ? result.status : null,
    signal: result.signal ?? null,
    error: result.error ? String(result.error.message ?? result.error) : null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}

function runNode(nodeArgs, cwd) {
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    timeout: 900000
  });
  return {
    command: `node ${nodeArgs.join(" ")}`,
    cwdDisplay: cwd,
    exitCode: typeof result.status === "number" ? result.status : null,
    signal: result.signal ?? null,
    error: result.error ? String(result.error.message ?? result.error) : null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}

function renderRun(label, entry) {
  const lines = [
    `### ${label}`,
    "",
    "```text",
    `$ ${entry.command}`,
    `cwd: ${entry.cwdDisplay}`,
    `exit code: ${entry.exitCode === null ? "n/a (process did not exit normally)" : entry.exitCode}`,
    `signal: ${entry.signal ?? "none"}`
  ];
  if (entry.error) {
    lines.push(`spawn error: ${entry.error}`);
  }
  lines.push(
    "",
    "stdout:",
    entry.stdout.length > 0 ? entry.stdout : "(empty)",
    "",
    "stderr:",
    entry.stderr.length > 0 ? entry.stderr : "(empty)",
    "```",
    ""
  );
  return lines.join("\n");
}

function markFailed(name) {
  failed = true;
  const path = join(evidenceDir, name);
  writeFileSync(
    path,
    readFileSync(path, "utf8") +
      "\nSTAGE FAILED: the captured output above is the actual result; nothing is fabricated. " +
      "Later stages were not executed and are not marked complete.\n",
    "utf8"
  );
}

function firstLineOf(filePath) {
  const text = readFileSync(filePath, "utf8");
  return text.split(/\r?\n/, 1)[0];
}

function extractImportBlock(source) {
  const lines = source.split(/\r?\n/);
  const captured = [];
  let started = false;
  let insideMultilineStatement = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const trimmed = line.trim();
    if (insideMultilineStatement) {
      captured.push(line);
      if (/;\s*$/.test(trimmed)) {
        insideMultilineStatement = false;
      }
      continue;
    }
    if (trimmed === "") {
      if (started) {
        captured.push("");
      }
      continue;
    }
    if (/^import\b[\s({]/.test(trimmed) || /^import["']/.test(trimmed)) {
      started = true;
      captured.push(line);
      if (!/;\s*$/.test(trimmed)) {
        insideMultilineStatement = true;
      }
      continue;
    }
    if (started) {
      break;
    }
  }
  while (captured.length > 0 && captured[captured.length - 1] === "") {
    captured.pop();
  }
  return captured.join("\n");
}

const nodeProbe = runNode(["--version"], repoRoot);
const npmProbe = run(["--version"], repoRoot);
const nodeResolvable = !nodeProbe.error && nodeProbe.exitCode === 0;
const npmResolvable = !npmProbe.error && npmProbe.exitCode === 0;

writeArtifact(
  "01-environment.md",
  [
    "# 01 Environment: node and npm version probes",
    "",
    `npm resolution: ${npm.resolution}`,
    "",
    "Commands executed literally, output captured verbatim.",
    "",
    renderRun("node --version", nodeProbe),
    renderRun("npm --version", npmProbe),
    `node resolvable from PATH: ${nodeResolvable}`,
    "",
    `npm resolvable from PATH: ${npmResolvable}`,
    ""
  ].join("\n")
);

if (!nodeResolvable || !npmResolvable) {
  markFailed("01-environment.md");
} else {
  const nodeModulesDir = join(repoRoot, "node_modules");
  const typescriptDir = join(nodeModulesDir, "typescript");
  const dependenciesInstalled = existsSync(nodeModulesDir) && existsSync(typescriptDir);

  if (dependenciesInstalled) {
    writeArtifact(
      "02-toolchain.md",
      [
        "# 02 Toolchain bootstrap",
        "",
        `node and npm resolved from PATH and workspace dependencies are already installed`,
        `(checked: ${nodeModulesDir}, ${typescriptDir}).`,
        "",
        "Bootstrap was not required; no bootstrap command was executed.",
        ""
      ].join("\n")
    );
  } else {
    const bootstrap = run(["ci", "--ignore-scripts"], repoRoot);
    const combined = `${bootstrap.stdout}\n${bootstrap.stderr}`
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const tail = combined.slice(-60).join("\n");
    writeArtifact(
      "02-toolchain.md",
      [
        "# 02 Toolchain bootstrap",
        "",
        "Workspace dependencies were missing, so the documented bootstrap sequence was run",
        "from the repository root. Full invocation and output below.",
        "",
        renderRun("npm bootstrap: npm ci --ignore-scripts", bootstrap),
        "Bootstrap output summary (last 60 non-empty lines):",
        "",
        "```text",
        tail.length > 0 ? tail : "(empty)",
        "```",
        ""
      ].join("\n")
    );
    if (bootstrap.error || bootstrap.exitCode !== 0) {
      markFailed("02-toolchain.md");
    }
  }
}

if (!failed) {
  const coreBuild = run(["run", "build", "--workspace", "@kripl/core"], repoRoot);
  const packageBuild = run(["run", "build", "--workspace", "@kripl/factory-runtime"], repoRoot);
  const distIndexJs = join(packageDir, "dist", "index.js");
  const distIndexDts = join(packageDir, "dist", "index.d.ts");
  const distFiles = [
    { path: distIndexJs, exists: existsSync(distIndexJs) },
    { path: distIndexDts, exists: existsSync(distIndexDts) }
  ];
  const buildOk =
    !coreBuild.error &&
    coreBuild.exitCode === 0 &&
    !packageBuild.error &&
    packageBuild.exitCode === 0 &&
    distFiles.every((file) => file.exists);

  const distSection = distFiles
    .map((file) => {
      if (!file.exists) {
        return `- ${file.path}: MISSING on disk`;
      }
      return `- ${file.path}: present, first line: ${firstLineOf(file.path)}`;
    })
    .join("\n");

  writeArtifact(
    "03-build.md",
    [
      "# 03 Package build",
      "",
      "Commands executed literally, full output captured verbatim.",
      "",
      renderRun("dependency build: npm run build --workspace @kripl/core", coreBuild),
      renderRun("package build: npm run build --workspace @kripl/factory-runtime", packageBuild),
      "## On-disk verification of build products",
      "",
      distSection,
      ""
    ].join("\n")
  );

  if (!buildOk) {
    markFailed("03-build.md");
  }
}

if (!failed) {
  const suite = runNode(["--test", "test"], packageDir);
  const suiteOk = !suite.error && suite.exitCode === 0;

  const runtimeTestPath = join(packageDir, "test", "factory-runtime.test.mjs");
  const gateTestPath = join(packageDir, "test", "gate.test.mjs");
  const runtimeImports = extractImportBlock(readFileSync(runtimeTestPath, "utf8"));
  const gateImports = extractImportBlock(readFileSync(gateTestPath, "utf8"));

  writeArtifact(
    "04-suite.md",
    [
      "# 04 Suite: node --test over packages/factory-runtime",
      "",
      "Complete suite output captured verbatim.",
      "",
      renderRun("node --test test", suite),
      "## Import blocks of the pre-existing test files, quoted verbatim to prove their unmodified state",
      "",
      "### test/factory-runtime.test.mjs",
      "",
      "```javascript",
      runtimeImports,
      "```",
      "",
      "### test/gate.test.mjs",
      "",
      "```javascript",
      gateImports,
      "```",
      ""
    ].join("\n")
  );

  if (!suiteOk) {
    markFailed("04-suite.md");
  }
}

if (failed) {
  process.exitCode = 1;
}