import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { FactoryGateEvidence, FactoryTaskDefinition, FactoryApprovedCheck, FactoryTaskState, FactoryCriticProbeRequest, FactoryCriticProbeEvidence } from "@kripl/core";
import type { FactoryGitWorkspace } from "./git-workspace.js";

const exec = promisify(execFile);
const MAX_OUTPUT = 512 * 1024;
const MAX_TIMEOUT = 30 * 60 * 1000;
const ENV_KEYS = new Set(["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "LANG", "LC_ALL"]);

export type { FactoryApprovedCheck } from "@kripl/core";

export interface FactoryCheckResult {
  checkId: string;
  status: "passed" | "failed" | "unavailable";
  durationMs: number;
  exitCode?: number;
  reason?: "not-approved" | "policy-denied" | "inspection-unavailable" | "process-error" | "inspection-changed" | "cleanup-failed";
  inspectionId?: string;
  stdout?: string;
  stderr?: string;
}

export interface FactoryGateReport {
  evidence: FactoryGateEvidence;
  checks: FactoryCheckResult[];
}

function validate(check: FactoryApprovedCheck): void {
  if (!check.id.trim() || !isAbsolute(check.executable) || check.executable.includes("\0") ||
      !Array.isArray(check.args) || !check.args.every(arg => typeof arg === "string" && !arg.includes("\0")) ||
      !Number.isSafeInteger(check.timeoutMs) || check.timeoutMs <= 0 || check.timeoutMs > MAX_TIMEOUT || (check.criticOnly !== undefined && typeof check.criticOnly !== "boolean") || (check.acceptsCriticInput !== undefined && typeof check.acceptsCriticInput !== "boolean") || (check.acceptsCriticInput && !check.criticOnly)) {
    throw new Error("Invalid approved check");
  }
}

function checkEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV_KEYS.has(key.toUpperCase())));
}

export class FactoryGateRunner {
  private readonly approved = new Map<string, FactoryApprovedCheck>();

  constructor(checks: readonly FactoryApprovedCheck[], private readonly canExecute: () => boolean = () => true) {
    for (const check of checks) {
      validate(check);
      if (this.approved.has(check.id)) throw new Error("Duplicate approved check ID");
      this.approved.set(check.id, structuredClone(check));
    }
  }

  async run(workspace: FactoryGitWorkspace, task: FactoryTaskDefinition, revision: string, approval?: FactoryTaskState["manualApproval"]): Promise<FactoryGateReport> {
    const results = new Map<string, FactoryCheckResult>();
    const evidence: FactoryGateEvidence = { revision, results: [] };
    const seen = new Set<string>();
    for (const criterion of task.criteria) {
      if (!criterion.id.trim() || seen.has(criterion.id)) throw new Error("Duplicate or empty criterion identity");
      seen.add(criterion.id);
    }
    for (const criterion of task.criteria) {
      if (criterion.proof.kind === "manual") {
        evidence.results.push({ criterionId: criterion.id, status: approval?.revision === revision && approval.criterionIds.includes(criterion.id) ? "passed" : "unavailable" });
        continue;
      }
      const checkId = criterion.proof.checkId;
      let result = results.get(checkId);
      if (!result) {
        const check = this.approved.get(checkId);
        result = check && !check.criticOnly ? (this.canExecute() ? await this.execute(workspace, revision, check) : { checkId, status: "unavailable", durationMs: 0, reason: "policy-denied" })
          : { checkId, status: "unavailable", durationMs: 0, reason: "not-approved" };
        results.set(checkId, result);
      }
      const diagnostic = result.status === "passed" ? undefined : [
        result.reason, result.exitCode === undefined ? undefined : "exit code " + result.exitCode,
        result.stderr ? "stderr: " + result.stderr.slice(-1000) : undefined,
        result.stdout ? "stdout: " + result.stdout.slice(-1000) : undefined
      ].filter(Boolean).join("\n").slice(0, 2048);
      evidence.results.push({ criterionId: criterion.id, status: result.status, ...(diagnostic ? { diagnostic } : {}) });
    }
    return { evidence, checks: [...results.values()] };
  }

  async runCriticProbe(workspace: FactoryGitWorkspace, revision: string, probe: FactoryCriticProbeRequest): Promise<FactoryCriticProbeEvidence> {
    const check = this.approved.get(probe.checkId);
    const unavailable = (reason: string): FactoryCriticProbeEvidence => ({ ...probe, status: "unavailable", durationMs: 0, reason });
    if (!check || !this.canExecute()) return unavailable("Unapproved or disabled check");
    if (probe.input !== undefined && (!check.acceptsCriticInput || typeof probe.input !== "string" || probe.input.length > 4096)) return unavailable("Input not authorized");
    if (!Number.isSafeInteger(probe.expectedExitCode) || probe.expectedExitCode < 0 || probe.expectedExitCode > 255 || (!check.acceptsCriticInput && probe.expectedExitCode !== 0)) return unavailable("Invalid expectation");
    const result = await this.execute(workspace, revision, check, { input: probe.input ?? "" });
    return { ...probe, status: result.status === "unavailable" ? "unavailable" : result.exitCode === probe.expectedExitCode ? "passed" : "failed", durationMs: result.durationMs, ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}), ...(result.stdout !== undefined ? { stdout: result.stdout } : {}), ...(result.stderr !== undefined ? { stderr: result.stderr } : {}), ...(result.reason ? { reason: result.reason } : {}) };
  }

  private async execute(workspace: FactoryGitWorkspace, revision: string, check: FactoryApprovedCheck, probe?: { input: string }): Promise<FactoryCheckResult> {
    const start = Date.now();
    const result: FactoryCheckResult = { checkId: check.id, status: "unavailable", durationMs: 0 };
    try {
      const inspection = await workspace.createInspection(revision);
      result.inspectionId = inspection.id;
      try {
        await workspace.assertInspectionClean(inspection.id);
      } catch {
        result.reason = "inspection-unavailable";
        return result;
      }
      if (!this.canExecute()) { result.reason = "policy-denied"; return result; }
      try {
        const execution = exec(check.executable, check.args, {
          cwd: inspection.path,
          env: checkEnvironment(),
          timeout: check.timeoutMs,
          maxBuffer: MAX_OUTPUT,
          windowsHide: true,
          shell: false
        });
        if (probe) {
          execution.child.stdin?.on("error", () => {});
          execution.child.stdin?.end(probe.input, "utf8");
        }
        const output = await execution;
        result.stdout = output.stdout.slice(-4096); result.stderr = output.stderr.slice(-4096);
        result.status = "passed";
        result.exitCode = 0;
      } catch (error) {
        const info = error as { code?: unknown; killed?: boolean; signal?: unknown; stdout?: unknown; stderr?: unknown };
        if (typeof info.stdout === "string") result.stdout = info.stdout.slice(-4096); if (typeof info.stderr === "string") result.stderr = info.stderr.slice(-4096);
        if (typeof info?.code === "number" && Number.isSafeInteger(info.code) && !info.killed && !info.signal) {
          result.status = "failed";
          result.exitCode = info.code;
        } else {
          result.reason = "process-error";
          return result;
        }
      }
      try {
        await workspace.assertInspectionClean(inspection.id);
      } catch {
        result.status = "unavailable";
        result.reason = "inspection-changed";
        return result;
      }
      if (result.status === "passed") {
        try {
          await workspace.removeInspection(inspection.id);
          delete result.inspectionId;
        } catch {
          result.status = "unavailable";
          result.reason = "cleanup-failed";
        }
      }
      return result;
    } catch {
      result.reason = "inspection-unavailable";
      return result;
    } finally {
      result.durationMs = Math.max(0, Date.now() - start);
    }
  }
}
