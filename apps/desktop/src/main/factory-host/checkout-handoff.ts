import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import { isNormalizedRelativePath } from "@kripl/factory-runtime";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  LC_ALL: "C",
  TERM: "dumb"
};
const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_BUFFER_BYTES = 32 * 1024 * 1024;

export class CheckoutHandoffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutHandoffError";
  }
}

function runGitText(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, windowsHide: true, encoding: "utf8", env: GIT_ENV, timeout: GIT_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePromise(stdout);
      }
    );
  });
}

function runGitBinary(args: readonly string[], cwd: string): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        windowsHide: true,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
        env: GIT_ENV,
        timeout: GIT_TIMEOUT_MS
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePromise(stdout);
      }
    );
  });
}

export async function assertGitWorktree(checkoutPath: string): Promise<string> {
  if (typeof checkoutPath !== "string" || checkoutPath.trim().length === 0) {
    throw new CheckoutHandoffError("a checkout path is required for the handoff");
  }
  const resolved = resolve(checkoutPath);
  let output = "";
  try {
    output = (await runGitText(["rev-parse", "--is-inside-work-tree"], resolved)).trim();
  } catch {
    throw new CheckoutHandoffError(`"${resolved}" is not a Git working tree`);
  }
  if (output !== "true") {
    throw new CheckoutHandoffError(`"${resolved}" is not a Git working tree`);
  }
  return resolved;
}

export async function dirtyCheckoutFiles(
  checkoutPath: string,
  files: readonly string[]
): Promise<string[]> {
  if (files.length === 0) {
    return [];
  }
  let output = "";
  try {
    output = await runGitText(
      ["status", "--porcelain", "--untracked-files=all", "--", ...files],
      checkoutPath
    );
  } catch (error) {
    throw new CheckoutHandoffError(
      `failed to inspect the checkout status: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const dirty: string[] = [];
  for (const line of output.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const pathPart = line.slice(3);
    const arrow = pathPart.lastIndexOf(" -> ");
    dirty.push(arrow >= 0 ? pathPart.slice(arrow + 4) : pathPart);
  }
  return dirty;
}

async function revisionFileExists(
  repositoryPath: string,
  revision: string,
  file: string
): Promise<boolean> {
  try {
    await runGitText(["cat-file", "-e", `${revision}:${file}`], repositoryPath);
    return true;
  } catch {
    return false;
  }
}

export interface CheckoutHandoffCopyResult {
  copied: string[];
  skipped: string[];
}

export async function copyFilesIntoCheckout(
  checkoutPath: string,
  repositoryPath: string,
  revision: string,
  files: readonly string[]
): Promise<CheckoutHandoffCopyResult> {
  const copied: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (!isNormalizedRelativePath(file)) {
      throw new CheckoutHandoffError(`candidate file "${file}" is not a normalized relative path`);
    }
    if (!(await revisionFileExists(repositoryPath, revision, file))) {
      skipped.push(file);
      continue;
    }
    const content = await runGitBinary(["show", `${revision}:${file}`], repositoryPath);
    const target = resolve(checkoutPath, file);
    const rel = relative(checkoutPath, target);
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
      throw new CheckoutHandoffError(`refusing to hand off "${file}" outside the checkout`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    copied.push(file);
  }
  return { copied, skipped };
}