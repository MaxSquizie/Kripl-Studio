import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

const npmCli = process.argv[2];
if (!npmCli || !isAbsolute(npmCli) || !statSync(npmCli).isFile()) throw new Error("Provide an absolute path to the trusted npm-cli.js");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
if (pkg.name !== "kripl-studio" || !pkg.scripts?.test || !pkg.scripts?.typecheck || !pkg.scripts?.build) throw new Error("Expected the Kripl Studio repository root");
if (!statSync("package-lock.json").isFile()) throw new Error("Missing package-lock.json");

for (const args of [
  ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
  ["test"],
  ["run", "typecheck"],
  ["run", "build"]
]) {
  console.log("\nFactory verification: npm " + args.join(" "));
  const result = spawnSync(process.execPath, [npmCli, ...args], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true, shell: false, env: { ...process.env, CI: "true" } });
  if (result.error) throw result.error;
  if (result.signal || result.status !== 0) process.exit(result.status || 1);
}
console.log("Factory verification passed: dependency install, tests, typecheck, build.");
