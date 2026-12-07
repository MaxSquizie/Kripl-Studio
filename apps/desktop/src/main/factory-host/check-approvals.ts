import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { validateCheckDefinition } from "@kripl/factory-runtime";
import type { CheckDefinition } from "@kripl/factory-runtime";

export const APPROVED_CHECKS_FILENAME = "approved-checks.jsonl";

export interface ApprovedCheckRecord {
  check: CheckDefinition;
  approvedAt: number;
}

export class CheckApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckApprovalError";
  }
}

export function approvedChecksPath(workspaceRoot: string): string {
  return join(workspaceRoot, APPROVED_CHECKS_FILENAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRecord(line: string, lineNumber: number): ApprovedCheckRecord | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new CheckApprovalError(`approved check journal line ${lineNumber} is not valid JSON`);
  }
  if (!isRecord(parsed) || !isRecord(parsed["check"]) || typeof parsed["approvedAt"] !== "number") {
    throw new CheckApprovalError(`approved check journal line ${lineNumber} has an invalid shape`);
  }
  const raw = parsed["check"] as Record<string, unknown>;
  const check: CheckDefinition = {
    id: typeof raw["id"] === "string" ? (raw["id"] as string) : "",
    description: typeof raw["description"] === "string" ? (raw["description"] as string) : "",
    kind: raw["kind"] === "manual" ? "manual" : "command"
  };
  if (Array.isArray(raw["argv"])) {
    check.argv = (raw["argv"] as unknown[]).map((entry) => String(entry));
  }
  if (typeof raw["timeoutMs"] === "number") {
    check.timeoutMs = raw["timeoutMs"] as number;
  }
  try {
    validateCheckDefinition(check);
  } catch (error) {
    throw new CheckApprovalError(
      `approved check journal line ${lineNumber} is invalid: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return { check, approvedAt: parsed["approvedAt"] as number };
}

export async function readApprovedChecks(workspaceRoot: string): Promise<ApprovedCheckRecord[]> {
  let content: string;
  try {
    content = await readFile(approvedChecksPath(workspaceRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const records: ApprovedCheckRecord[] = [];
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const record = parseRecord(lines[index] ?? "", index + 1);
    if (record !== null) {
      records.push(record);
    }
  }
  return records;
}

export async function appendApprovedCheck(
  workspaceRoot: string,
  record: ApprovedCheckRecord
): Promise<void> {
  try {
    validateCheckDefinition(record.check);
  } catch (error) {
    throw new CheckApprovalError(
      error instanceof Error ? error.message : String(error)
    );
  }
  await mkdir(workspaceRoot, { recursive: true });
  await appendFile(approvedChecksPath(workspaceRoot), `${JSON.stringify(record)}\n`, "utf8");
}