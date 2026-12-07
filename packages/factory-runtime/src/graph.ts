import type { CheckDefinition, JudgeVerdict, RoleName, RoleSettings, TaskNode } from "./types.ts";
import { ROLE_NAMES } from "./types.ts";

export const MAX_TASK_ATTEMPTS = 10;

export const MAX_REVIEW_FINDINGS = 64;

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export class DomainValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainValidationError";
  }
}

export function isNormalizedRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || /^[a-zA-Z]:/.test(path)) {
    return false;
  }
  return path.split(/[\\/]/).every((part) => part.length > 0 && part !== "." && part !== "..");
}

function requireNonEmptyString(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainValidationError(`${label} must be a non-empty string`);
  }
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new DomainValidationError(`${label} must be a positive integer`);
  }
}

function requireUniqueStrings(values: string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new DomainValidationError(`${label} must not contain duplicates`);
  }
}

export function validateCheckDefinition(check: CheckDefinition): void {
  if (!ID_PATTERN.test(check.id)) {
    throw new DomainValidationError(`invalid check id "${check.id}"`);
  }
  requireNonEmptyString(check.description, `check "${check.id}" description`);
  if (check.kind === "command") {
    if (
      !Array.isArray(check.argv) ||
      check.argv.length === 0 ||
      check.argv.some((arg) => typeof arg !== "string" || arg.length === 0)
    ) {
      throw new DomainValidationError(`command check "${check.id}" requires a non-empty argv`);
    }
    requirePositiveInteger(check.timeoutMs ?? 0, `command check "${check.id}" timeoutMs`);
  } else if (check.kind === "manual") {
    if (check.argv !== undefined || check.timeoutMs !== undefined) {
      throw new DomainValidationError(`manual check "${check.id}" must not carry a command invocation`);
    }
  } else {
    throw new DomainValidationError(`unknown check kind for "${check.id}"`);
  }
}

export function validateRoleSettings(role: RoleSettings): void {
  if (!ROLE_NAMES.includes(role.role as RoleName)) {
    throw new DomainValidationError(`unknown role name "${role.role}"`);
  }
  requireNonEmptyString(role.modelId, `role "${role.role}" modelId`);
  requirePositiveInteger(role.maxTokensPerTurn, `role "${role.role}" maxTokensPerTurn`);
  if (!Number.isInteger(role.maxAttempts) || role.maxAttempts < 1 || role.maxAttempts > MAX_TASK_ATTEMPTS) {
    throw new DomainValidationError(
      `role "${role.role}" maxAttempts must be between 1 and ${MAX_TASK_ATTEMPTS}`
    );
  }
  requirePositiveInteger(role.timeoutMs, `role "${role.role}" timeoutMs`);
}

export function validateTaskNode(task: TaskNode, knownCheckIds: ReadonlySet<string>): void {
  if (!ID_PATTERN.test(task.id)) {
    throw new DomainValidationError(`invalid task id "${task.id}"`);
  }
  requireNonEmptyString(task.title, `task "${task.id}" title`);
  requireNonEmptyString(task.instruction, `task "${task.id}" instruction`);
  if (!Array.isArray(task.writeScope) || task.writeScope.length === 0) {
    throw new DomainValidationError(`task "${task.id}" requires a non-empty write scope`);
  }
  if (task.writeScope.some((path) => !isNormalizedRelativePath(path))) {
    throw new DomainValidationError(`task "${task.id}" has a non-relative or unnormalized write scope path`);
  }
  requireUniqueStrings(task.writeScope, `task "${task.id}" writeScope`);
  if (task.dependsOn.includes(task.id)) {
    throw new DomainValidationError(`task "${task.id}" must not depend on itself`);
  }
  requireUniqueStrings(task.dependsOn, `task "${task.id}" dependsOn`);
  requireUniqueStrings(task.checkIds, `task "${task.id}" checkIds`);
  for (const checkId of task.checkIds) {
    if (!knownCheckIds.has(checkId)) {
      throw new DomainValidationError(`task "${task.id}" references unknown check id "${checkId}"`);
    }
  }
  if (!Number.isInteger(task.maxAttempts) || task.maxAttempts < 1 || task.maxAttempts > MAX_TASK_ATTEMPTS) {
    throw new DomainValidationError(
      `task "${task.id}" maxAttempts must be between 1 and ${MAX_TASK_ATTEMPTS}`
    );
  }
}

export function validateJudgeReviewFields(verdict: unknown, findings: unknown): asserts verdict is JudgeVerdict {
  if (verdict !== "accept" && verdict !== "reject") {
    throw new DomainValidationError("judge review verdict must be \"accept\" or \"reject\"");
  }
  if (!Array.isArray(findings)) {
    throw new DomainValidationError("judge review findings must be an array");
  }
  if (findings.length > MAX_REVIEW_FINDINGS) {
    throw new DomainValidationError(`judge review findings must not exceed ${MAX_REVIEW_FINDINGS} entries`);
  }
  for (const finding of findings) {
    if (typeof finding !== "string") {
      throw new DomainValidationError("judge review findings must contain only strings");
    }
  }
}

export function validateDependencyGraph(nodes: readonly TaskNode[]): void {
  const byId = new Map<string, TaskNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw new DomainValidationError(`duplicate task id "${node.id}"`);
    }
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) {
        throw new DomainValidationError(`task "${node.id}" depends on unknown task "${dependency}"`);
      }
    }
  }
  const marks = new Map<string, "visiting" | "done">();
  const visit = (id: string): void => {
    const mark = marks.get(id);
    if (mark === "done") {
      return;
    }
    if (mark === "visiting") {
      throw new DomainValidationError(`task dependency cycle detected at "${id}"`);
    }
    marks.set(id, "visiting");
    const node = byId.get(id);
    if (node !== undefined) {
      for (const dependency of node.dependsOn) {
        visit(dependency);
      }
    }
    marks.set(id, "done");
  };
  for (const id of byId.keys()) {
    visit(id);
  }
}