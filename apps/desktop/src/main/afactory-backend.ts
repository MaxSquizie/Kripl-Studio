import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AfactoryRequest, AfactoryResult, AfactoryTarget } from "../shared/afactory.js";

export const AF_BINARY = "/usr/local/bin/kripl-af";
const ACTIONS = ["doctor", "plan", "inspect", "run", "status", "cancel", "retry-gate", "continue", "report", "deliver"] as const;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
type CommandResult = { code: number; stdout: string; stderr: string };
export type AfactoryCommand = (distribution: string, executable: string, args: string[]) => Promise<CommandResult>;
type Confirm = (title: string, detail: string) => Promise<boolean>;

function ensure(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function text(value: unknown, max: number): string {
  ensure(typeof value === "string" && value.trim() && value.length <= max && !value.includes("\0"), "Invalid Afactory input");
  return value;
}

function path(value: unknown): string {
  const result = text(value, 4096);
  ensure(result.startsWith("/") && !/[\r\n]/.test(result) && !result.split("/").includes(".."), "Use an absolute Linux path without parent traversal");
  return result;
}

export function parseAfactoryRequest(value: unknown): AfactoryRequest {
  ensure(value && typeof value === "object" && !Array.isArray(value), "Invalid Afactory request");
  const input = value as Record<string, unknown>;
  const distribution = text(input.distribution, 80);
  const taskId = text(input.taskId, 80);
  ensure(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(distribution), "Invalid WSL distribution");
  ensure(/^[a-z][a-z0-9-]*$/.test(taskId), "Use a lowercase task ID with letters, digits and hyphens");
  ensure(ACTIONS.includes(input.action as AfactoryRequest["action"]), "Invalid Afactory action");
  const action = input.action as AfactoryRequest["action"];
  const target: AfactoryTarget = { distribution, taskId, repository: path(input.repository) };
  if (action === "plan") {
    const goal = text(input.goal, 65536);
    ensure(Array.isArray(input.acceptance) && input.acceptance.length > 0 && input.acceptance.length <= 32, "Supply one to 32 acceptance criteria");
    ensure(input.structuredAcceptance === undefined || typeof input.structuredAcceptance === "boolean", "Invalid structured acceptance option");
    const acceptance = input.acceptance.map(item => text(item, 4096));
    ensure(input.structuredAcceptance || goal.length + acceptance.join("\n").length + acceptance.length * 16 + 32 <= 65536, "Objective and criteria exceed the native goal limit");
    return { ...target, action, goal, acceptance, structuredAcceptance: input.structuredAcceptance === true };
  }
  if (action === "run") return { ...target, action, planId: text(input.planId, 256) };
  if (action === "continue") {
    const previousTaskId = text(input.previousTaskId, 80);
    ensure(/^[a-z][a-z0-9-]*$/.test(previousTaskId) && previousTaskId !== taskId, "Use a different existing task ID for continuation");
    return { ...target, action, previousTaskId };
  }
  if (action === "deliver") {
    const branch = text(input.branch, 100);
    ensure(/^af\/[a-z][a-z0-9-]*$/.test(branch), "Delivery branch must be af/<task-name>");
    return { ...target, action, branch, worktree: path(input.worktree) };
  }
  return { ...target, action };
}

export function wslCommand(distribution: string, executable: string, args: string[]): Promise<CommandResult> {
  ensure(process.platform === "win32", "Afactory preview requires Windows with WSL2");
  const root = process.env.SystemRoot;
  ensure(root, "Windows SystemRoot is unavailable");
  return new Promise((resolve, reject) => {
    const child = spawn(join(root, "System32", "wsl.exe"), ["--distribution", distribution, "--exec", executable, ...args], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let length = 0, oversized = false;
    let stderr = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length <= OUTPUT_LIMIT) chunks.push(chunk);
      else oversized = true;
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]).subarray(-65536); });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === null) { reject(new Error("WSL process ended without an exit code: " + signal + ". Inspect native task status before resuming.")); return; }
      if (oversized) { reject(new Error("Afactory output exceeded the display bound. Inspect native task status; the subprocess has exited.")); return; }
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), stderr: stderr.toString("utf8") });
    });
  });
}

function result(raw: CommandResult): AfactoryResult {
  let document: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(raw.stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) document = parsed as Record<string, unknown>;
  } catch {}
  return { exitCode: raw.code, document, diagnostic: raw.stderr.slice(-65536), ...(!document ? { output: raw.stdout.slice(0, 65536) } : {}) };
}

export class AfactoryBackend {
  private plans = new Map<string, string>();
  private active: string | null = null;
  constructor(private readonly root: string, private readonly invoke: AfactoryCommand, private readonly confirm: Confirm, private readonly exclusive: <T>(operation: () => Promise<T>) => Promise<T>) {}

  private key(target: AfactoryTarget): string {
    return JSON.stringify([target.distribution, target.repository, target.taskId]);
  }

  private command(target: AfactoryTarget, args: string[]): Promise<AfactoryResult> {
    return this.invoke(target.distribution, AF_BINARY, [...args, "--repo", target.repository, "--json"]).then(result);
  }

  private capture(key: string, value: AfactoryResult): AfactoryResult {
    if (value.exitCode === 0 && value.document?.schema === "af/task-inspection@25" && typeof value.document.plan_id === "string" && value.document.plan_id.length <= 256 && value.document.plan_id.length > 0) this.plans.set(key, value.document.plan_id);
    else this.plans.delete(key);
    return value;
  }

  async execute(value: unknown): Promise<AfactoryResult> {
    const request = parseAfactoryRequest(value);
    const key = this.key(request);
    if (request.action === "status" || request.action === "report") return this.command(request, ["task", request.action, request.taskId]);
    if (request.action === "cancel") {
      ensure(await this.confirm("Cancel Afactory task", "Request native cancellation of " + request.taskId + ". Its durable state remains available."), "Cancellation declined");
      return this.command(request, ["task", "cancel", request.taskId]);
    }
    ensure(!this.active, "Another Afactory operation is active");
    this.active = key;
    try {
      if (request.action === "doctor") return await this.command(request, ["doctor"]);
      if (request.action === "inspect") return this.capture(key, await this.command(request, ["task", "show", request.taskId]));
      if (request.action === "plan") {
        this.plans.delete(key);
        ensure(await this.confirm("Capture Afactory plan", "Repository: " + request.repository + "\nWSL: " + request.distribution + "\nAfactory uses its own trusted committed catalog and configured providers. It is an external engine, not subject to Kripl's local model, tool or network controls. Proceed only with a reviewed catalog, local Pi binding and appropriately isolated WSL environment."), "Planning declined");
        await mkdir(this.root, { recursive: true });
        const folder = await mkdtemp(join(this.root, "request-"));
        try {
          const taskFile = join(folder, "task.json");
          const acceptance = request.acceptance!.map((item, index) => ({ id: "criterion-" + (index + 1), text: item }));
          const goal = request.structuredAcceptance ? request.goal : request.goal + "\n\nAcceptance criteria:\n" + acceptance.map(item => item.id + ": " + item.text).join("\n");
          await writeFile(taskFile, JSON.stringify({ schema: "af.task-file/1", task_id: request.taskId, kind: "implement", goal, ...(request.structuredAcceptance ? { acceptance } : {}) }), { flag: "wx", mode: 0o600 });
          const converted = await this.invoke(request.distribution, "/usr/bin/wslpath", ["-a", "-u", taskFile]);
          ensure(converted.code === 0, "Could not map the task file into WSL: " + converted.stderr);
          const linuxFile = path(converted.stdout.trim());
          const planned = await this.exclusive(() => this.command(request, ["task", "plan", "--file", linuxFile]));
          return this.capture(key, planned);
        } finally { await rm(folder, { recursive: true, force: true }); }
      }
      if (request.action === "run") {
        const plan = this.plans.get(key);
        ensure(plan && plan === request.planId, "Capture and inspect this exact native plan first");
        ensure(await this.confirm("Execute Afactory plan", "Task: " + request.taskId + "\nPlan: " + plan + "\nThis authorizes the captured catalog's workers and checks in WSL. Inspect the plan, local provider bindings and isolation before continuing. Afactory owns limits and recovery."), "Execution declined");
        return await this.exclusive(() => this.command(request, ["task", "run", request.taskId, "--confirm-plan", plan]));
      }
      if (request.action === "retry-gate") {
        ensure(await this.confirm("Retry native gate", "Run the captured required checks again on the same candidate for " + request.taskId + "?"), "Gate retry declined");
        return await this.exclusive(() => this.command(request, ["task", "run", request.taskId, "--retry-gate"]));
      }
      if (request.action === "continue") {
        this.plans.delete(key);
        ensure(await this.confirm("Plan continuation from reviewed candidate", "New task: " + request.taskId + "\nPrior task: " + request.previousTaskId + "\nThe native runtime captures its previous candidate and findings, not a new unreviewed checkout. Inspect the resulting plan before running."), "Continuation declined");
        return this.capture(key, await this.exclusive(() => this.command(request, ["task", "run", request.taskId, "--from", request.previousTaskId!])));
      }
      ensure(request.action === "deliver", "Unsupported Afactory action");
      ensure(await this.confirm("Deliver verified Afactory result", "Create a local branch " + request.branch + " and worktree " + request.worktree + " from task " + request.taskId + ". Afactory must verify the result; nothing is pushed."), "Delivery declined");
      return await this.command(request, ["task", "deliver", request.taskId, "--branch", request.branch!, "--worktree", request.worktree!, "--confirm", request.taskId]);
    } finally { this.active = null; }
  }
}
