import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

import type { FabricState } from "./journal.ts";
import { applyEvent, emptyFabricState } from "./journal.ts";
import type { FactoryEvent } from "./journal.ts";
import { validateCheckDefinition, validateRoleSettings } from "./graph.ts";
import type { CheckDefinition, IntegrationIntent, RoleSettings } from "./types.ts";
import { ROLE_NAMES } from "./types.ts";

export const FACTORY_STORE_SCHEMA_VERSION = 3;

const PROJECTION_CACHE_LIMIT = 4;
const MAX_LIST_LIMIT = 500;
const MAX_NAME_LENGTH = 512;
const MAX_OBJECTIVE_LENGTH = 65_536;
const MAX_ID_LENGTH = 256;
const MAX_PATH_LENGTH = 32_768;

export class FactoryStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryStoreError";
  }
}

export class StaleSequenceError extends FactoryStoreError {
  readonly currentSequence: number;

  constructor(currentSequence: number) {
    super(`stale journal sequence: current sequence is ${currentSequence}`);
    this.name = "StaleSequenceError";
    this.currentSequence = currentSequence;
  }
}

export interface RunCreationRequest {
  id: string;
  name: string;
  objective: string;
  totalTokenBudget: number;
  maxSteps: number;
  workspaceRoot: string;
  repositoryPath: string;
  resultRef: string;
  roles: RoleSettings[];
  checks: CheckDefinition[];
}

export interface PublicRunEntry {
  id: string;
  name: string;
  objective: string;
  totalTokenBudget: number;
  maxSteps: number;
  draft: boolean;
  interrupted: boolean;
}

export interface RunBinding {
  workspaceRoot: string;
  repositoryPath: string;
  resultRef: string;
  roles: RoleSettings[];
  checks: CheckDefinition[];
}

export interface TokenReservationRecord {
  attemptId: string;
  taskId: string;
  reservedTokens: number;
  usedTokens: number | null;
  status: "reserved" | "settled" | "uncertain";
}

export interface DurableIntegrationIntent extends IntegrationIntent {
  observedRevision: string | null;
}

export type IntegrationReconciliation = "integrated" | "held";

const SCHEMA_V1 = [
  `CREATE TABLE runs (
     run_id TEXT PRIMARY KEY NOT NULL,
     name TEXT NOT NULL,
     objective TEXT NOT NULL,
     total_token_budget INTEGER NOT NULL,
     max_steps INTEGER NOT NULL,
     workspace_root TEXT NOT NULL,
     repository_path TEXT NOT NULL,
     result_ref TEXT NOT NULL,
     roles_json TEXT NOT NULL,
     checks_json TEXT NOT NULL,
     draft INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL
   )`
];

const SCHEMA_V2 = [
  `CREATE TABLE events (
     sequence INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL REFERENCES runs(run_id),
     event_json TEXT NOT NULL
   )`,
  `CREATE INDEX events_run_sequence ON events (run_id, sequence)`,
  `CREATE TABLE token_reservations (
     run_id TEXT NOT NULL REFERENCES runs(run_id),
     attempt_id TEXT PRIMARY KEY NOT NULL,
     task_id TEXT NOT NULL,
     reserved_tokens INTEGER NOT NULL,
     used_tokens INTEGER,
     status TEXT NOT NULL
   )`,
  `CREATE TABLE integration_intents (
     run_id TEXT NOT NULL REFERENCES runs(run_id),
     task_id TEXT NOT NULL,
     attempt_id TEXT NOT NULL,
     candidate_revision TEXT NOT NULL,
     previous_revision TEXT NOT NULL,
     observed_revision TEXT,
     reconciled INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (run_id, task_id)
   )`
];

const SCHEMA_V3 = [
  `ALTER TABLE runs ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0`
];

type Row = Record<string, unknown>;

function asNumber(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  throw new FactoryStoreError(`unexpected database value "${String(value)}"`);
}

function asText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  throw new FactoryStoreError(`unexpected database value "${String(value)}"`);
}

function requireText(record: Row, key: string, label: string, maxLength: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new FactoryStoreError(`run creation request ${label} must be a non-empty bounded string`);
  }
  return value;
}

function requirePositiveInteger(record: Row, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new FactoryStoreError(`run creation request ${label} must be a positive integer`);
  }
  return value;
}

function normalizeRole(value: unknown, index: number): RoleSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FactoryStoreError(`run creation request role at index ${index} must be an object`);
  }
  const record = value as Row;
  const role = requireText(record, "role", `role at index ${index}`, 32);
  if (!ROLE_NAMES.includes(role as RoleSettings["role"])) {
    throw new FactoryStoreError(`run creation request role at index ${index} is unknown`);
  }
  const settings: RoleSettings = {
    role: role as RoleSettings["role"],
    modelId: requireText(record, "modelId", `role "${role}" modelId`, MAX_ID_LENGTH),
    maxTokensPerTurn: requirePositiveInteger(record, "maxTokensPerTurn", `role "${role}" maxTokensPerTurn`),
    maxAttempts: requirePositiveInteger(record, "maxAttempts", `role "${role}" maxAttempts`),
    timeoutMs: requirePositiveInteger(record, "timeoutMs", `role "${role}" timeoutMs`)
  };
  try {
    validateRoleSettings(settings);
  } catch (error) {
    throw new FactoryStoreError(error instanceof Error ? error.message : String(error));
  }
  return settings;
}

function normalizeCheck(value: unknown, index: number): CheckDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FactoryStoreError(`run creation request check at index ${index} must be an object`);
  }
  const record = value as Row;
  const check: CheckDefinition = {
    id: requireText(record, "id", `check at index ${index} id`, MAX_ID_LENGTH),
    description: requireText(record, "description", `check at index ${index} description`, MAX_OBJECTIVE_LENGTH),
    kind: record["kind"] === "manual" ? "manual" : "command"
  };
  if (record["kind"] !== "manual" && record["kind"] !== "command") {
    throw new FactoryStoreError(`run creation request check at index ${index} has an unknown kind`);
  }
  if (Array.isArray(record["argv"])) {
    check.argv = (record["argv"] as unknown[]).map((arg) => String(arg));
  }
  if (typeof record["timeoutMs"] === "number") {
    check.timeoutMs = record["timeoutMs"] as number;
  }
  try {
    validateCheckDefinition(check);
  } catch (error) {
    throw new FactoryStoreError(error instanceof Error ? error.message : String(error));
  }
  return check;
}

function normalizeRunCreationRequest(value: unknown): RunCreationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FactoryStoreError("run creation request must be an object");
  }
  const record = value as Row;
  if (!Array.isArray(record["roles"]) || (record["roles"] as unknown[]).length === 0) {
    throw new FactoryStoreError("run creation request requires at least one role");
  }
  const roles: RoleSettings[] = (record["roles"] as unknown[]).map(normalizeRole);
  const seenRoles = new Set<string>();
  for (const role of roles) {
    if (seenRoles.has(role.role)) {
      throw new FactoryStoreError(`duplicate role "${role.role}" in run creation request`);
    }
    seenRoles.add(role.role);
  }
  const checks: CheckDefinition[] = Array.isArray(record["checks"])
    ? (record["checks"] as unknown[]).map(normalizeCheck)
    : [];
  const seenChecks = new Set<string>();
  for (const check of checks) {
    if (seenChecks.has(check.id)) {
      throw new FactoryStoreError(`duplicate check id "${check.id}" in run creation request`);
    }
    seenChecks.add(check.id);
  }
  return {
    id: requireText(record, "id", "id", MAX_ID_LENGTH),
    name: requireText(record, "name", "name", MAX_NAME_LENGTH),
    objective: requireText(record, "objective", "objective", MAX_OBJECTIVE_LENGTH),
    totalTokenBudget: requirePositiveInteger(record, "totalTokenBudget", "totalTokenBudget"),
    maxSteps: requirePositiveInteger(record, "maxSteps", "maxSteps"),
    workspaceRoot: requireText(record, "workspaceRoot", "workspaceRoot", MAX_PATH_LENGTH),
    repositoryPath: requireText(record, "repositoryPath", "repositoryPath", MAX_PATH_LENGTH),
    resultRef: requireText(record, "resultRef", "resultRef", MAX_ID_LENGTH),
    roles,
    checks
  };
}

export class FactorySqliteStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly projectionCache = new Map<string, { sequence: number; state: FabricState }>();
  private closed = false;

  constructor(filePath: string) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new FactoryStoreError("database path must be a non-empty string");
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec(`PRAGMA journal_mode = WAL`);
    this.db.exec(`PRAGMA synchronous = FULL`);
    this.db.exec(`PRAGMA foreign_keys = ON`);
    try {
      this.transaction(() => this.migrate());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  static open(filePath: string): FactorySqliteStore {
    return new FactorySqliteStore(filePath);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.projectionCache.clear();
    this.statements.clear();
    this.db.close();
  }

  get schemaVersion(): number {
    const row = this.stmt(`SELECT version FROM schema_meta ORDER BY version DESC LIMIT 1`).get() as Row | undefined;
    return row === undefined ? 0 : asNumber(row["version"]);
  }

  private stmt(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing) return existing;
    const statement = this.db.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }

  private migrate(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)`);
    const row = this.stmt(`SELECT version FROM schema_meta ORDER BY version DESC LIMIT 1`).get() as Row | undefined;
    let version = row === undefined ? 0 : asNumber(row["version"]);
    if (row === undefined) {
      this.stmt(`INSERT INTO schema_meta (version) VALUES (?)`).run(0);
    }
    if (version > FACTORY_STORE_SCHEMA_VERSION) {
      throw new FactoryStoreError(
        `database schema version ${version} is newer than the supported version ${FACTORY_STORE_SCHEMA_VERSION}`
      );
    }
    if (version === 0) {
      for (const statement of SCHEMA_V1) {
        this.db.exec(statement);
      }
      version = 1;
      this.stmt(`UPDATE schema_meta SET version = ?`).run(version);
    }
    if (version === 1) {
      for (const statement of SCHEMA_V2) {
        this.db.exec(statement);
      }
      version = 2;
      this.stmt(`UPDATE schema_meta SET version = ?`).run(version);
    }
    if (version === 2) {
      for (const statement of SCHEMA_V3) {
        this.db.exec(statement);
      }
      version = 3;
      this.stmt(`UPDATE schema_meta SET version = ?`).run(version);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new FactoryStoreError("store is closed");
    }
  }

  private transaction<T>(action: () => T): T {
    this.assertOpen();
    this.db.exec(`BEGIN IMMEDIATE`);
    try {
      const result = action();
      this.db.exec(`COMMIT`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK`);
      this.projectionCache.clear();
      throw error;
    }
  }

  private requireRun(runId: string): void {
    const row = this.stmt(`SELECT run_id FROM runs WHERE run_id = ?`).get(runId) as Row | undefined;
    if (row === undefined) {
      throw new FactoryStoreError(`unknown run "${runId}"`);
    }
  }

  private runSequence(runId: string): number {
    const row = this.stmt(
      `SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events WHERE run_id = ?`
    ).get(runId) as Row | undefined;
    return row === undefined ? 0 : asNumber(row["sequence"]);
  }

  sequence(runId: string): number {
    this.assertOpen();
    this.requireRun(runId);
    return this.runSequence(runId);
  }

  private projectRun(runId: string): { sequence: number; state: FabricState } {
    const sequence = this.runSequence(runId);
    const key = `${runId}\u0000${sequence}`;
    const cached = this.projectionCache.get(key);
    if (cached !== undefined) {
      this.projectionCache.delete(key);
      this.projectionCache.set(key, cached);
      return cached;
    }
    const rows = this.stmt(
      `SELECT event_json FROM events WHERE run_id = ? ORDER BY sequence`
    ).all(runId) as Row[];
    let state = emptyFabricState();
    for (const row of rows) {
      const text = asText(row["event_json"]);
      if (text === null) {
        throw new FactoryStoreError("journal event is missing");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new FactoryStoreError("journal event is not valid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("kind" in parsed)) {
        throw new FactoryStoreError("journal event is missing its kind");
      }
      state = applyEvent(state, parsed as FactoryEvent);
    }
    const entry = { sequence, state };
    this.projectionCache.set(key, entry);
    while (this.projectionCache.size > PROJECTION_CACHE_LIMIT) {
      const oldest = this.projectionCache.keys().next();
      if (oldest.done === true) break;
      this.projectionCache.delete(oldest.value);
    }
    return entry;
  }

  state(runId: string): FabricState {
    this.assertOpen();
    this.requireRun(runId);
    return structuredClone(this.projectRun(runId).state);
  }

  private appendWithinTransaction(runId: string, events: readonly FactoryEvent[], expectedSequence: number): number {
    this.requireRun(runId);
    const current = this.runSequence(runId);
    if (current !== expectedSequence) {
      throw new StaleSequenceError(current);
    }
    const { state } = this.projectRun(runId);
    let next = state;
    for (const event of events) {
      try {
        next = applyEvent(next, event);
      } catch (error) {
        throw new FactoryStoreError(error instanceof Error ? error.message : String(error));
      }
    }
    const insert = this.stmt(`INSERT INTO events (run_id, event_json) VALUES (?, ?)`);
    for (const event of events) {
      insert.run(runId, JSON.stringify(event));
    }
    return this.runSequence(runId);
  }

  append(runId: string, events: readonly FactoryEvent[], expectedSequence: number): number {
    if (!Array.isArray(events) || events.length === 0) {
      throw new FactoryStoreError("append requires at least one event");
    }
    if (!Number.isInteger(expectedSequence) || expectedSequence < 0) {
      throw new FactoryStoreError("expectedSequence must be a non-negative integer");
    }
    return this.transaction(() => this.appendWithinTransaction(runId, events, expectedSequence));
  }

  private publicEntry(runId: string): PublicRunEntry {
    const row = this.stmt(
      `SELECT name, objective, total_token_budget, max_steps, draft, interrupted
       FROM runs WHERE run_id = ?`
    ).get(runId) as Row | undefined;
    if (row === undefined) {
      throw new FactoryStoreError(`unknown run "${runId}"`);
    }
    return {
      id: runId,
      name: asText(row["name"]) ?? "",
      objective: asText(row["objective"]) ?? "",
      totalTokenBudget: asNumber(row["total_token_budget"]),
      maxSteps: asNumber(row["max_steps"]),
      draft: asNumber(row["draft"]) === 1,
      interrupted: asNumber(row["interrupted"]) === 1
    };
  }

  createRunDraft(request: unknown): PublicRunEntry {
    const normalized = normalizeRunCreationRequest(request);
    return this.transaction(() => {
      const existing = this.stmt(`SELECT run_id FROM runs WHERE run_id = ?`).get(normalized.id) as Row | undefined;
      if (existing !== undefined) {
        throw new FactoryStoreError(`run "${normalized.id}" already exists`);
      }
      this.stmt(
        `INSERT INTO runs (
           run_id, name, objective, total_token_budget, max_steps,
           workspace_root, repository_path, result_ref, roles_json, checks_json, draft, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(
        normalized.id,
        normalized.name,
        normalized.objective,
        normalized.totalTokenBudget,
        normalized.maxSteps,
        normalized.workspaceRoot,
        normalized.repositoryPath,
        normalized.resultRef,
        JSON.stringify(normalized.roles),
        JSON.stringify(normalized.checks),
        Date.now()
      );
      return this.publicEntry(normalized.id);
    });
  }

  listRuns(): PublicRunEntry[] {
    this.assertOpen();
    const rows = this.stmt(
      `SELECT run_id FROM runs ORDER BY created_at DESC, run_id ASC LIMIT ?`
    ).all(MAX_LIST_LIMIT) as Row[];
    return rows.map((row) => this.publicEntry(asText(row["run_id"]) ?? ""));
  }

  markRunCreated(runId: string): void {
    this.transaction(() => {
      this.requireRun(runId);
      this.stmt(`UPDATE runs SET draft = 0 WHERE run_id = ?`).run(runId);
    });
  }

  markRunInterrupted(runId: string): void {
    this.transaction(() => {
      this.requireRun(runId);
      this.stmt(`UPDATE runs SET interrupted = 1 WHERE run_id = ?`).run(runId);
    });
  }

  clearRunInterrupted(runId: string): void {
    this.transaction(() => {
      this.requireRun(runId);
      this.stmt(`UPDATE runs SET interrupted = 0 WHERE run_id = ?`).run(runId);
    });
  }

  getRunBinding(runId: string): RunBinding {
    this.assertOpen();
    this.requireRun(runId);
    const row = this.stmt(
      `SELECT workspace_root, repository_path, result_ref, roles_json, checks_json
       FROM runs WHERE run_id = ?`
    ).get(runId) as Row | undefined;
    if (row === undefined) {
      throw new FactoryStoreError(`unknown run "${runId}"`);
    }
    return {
      workspaceRoot: asText(row["workspace_root"]) ?? "",
      repositoryPath: asText(row["repository_path"]) ?? "",
      resultRef: asText(row["result_ref"]) ?? "",
      roles: JSON.parse(asText(row["roles_json"]) ?? "[]") as RoleSettings[],
      checks: JSON.parse(asText(row["checks_json"]) ?? "[]") as CheckDefinition[]
    };
  }

  private reservationRow(runId: string, attemptId: string): { taskId: string; reserved: number; used: number | null; status: string } {
    const row = this.stmt(
      `SELECT task_id, reserved_tokens, used_tokens, status
       FROM token_reservations WHERE run_id = ? AND attempt_id = ?`
    ).get(runId, attemptId) as Row | undefined;
    if (row === undefined) {
      throw new FactoryStoreError(`unknown reservation "${attemptId}" for run "${runId}"`);
    }
    return {
      taskId: asText(row["task_id"]) ?? "",
      reserved: asNumber(row["reserved_tokens"]),
      used: row["used_tokens"] === null || row["used_tokens"] === undefined ? null : asNumber(row["used_tokens"]),
      status: asText(row["status"]) ?? ""
    };
  }

  listReservations(runId: string): TokenReservationRecord[] {
    this.assertOpen();
    this.requireRun(runId);
    const rows = this.stmt(
      `SELECT attempt_id, task_id, reserved_tokens, used_tokens, status
       FROM token_reservations WHERE run_id = ? ORDER BY attempt_id LIMIT ?`
    ).all(runId, MAX_LIST_LIMIT) as Row[];
    return rows.map((row) => ({
      attemptId: asText(row["attempt_id"]) ?? "",
      taskId: asText(row["task_id"]) ?? "",
      reservedTokens: asNumber(row["reserved_tokens"]),
      usedTokens: row["used_tokens"] === null || row["used_tokens"] === undefined ? null : asNumber(row["used_tokens"]),
      status: (asText(row["status"]) ?? "reserved") as TokenReservationRecord["status"]
    }));
  }

  private recordUsage(runId: string, taskId: string, attemptId: string, tokens: number): void {
    const { state } = this.projectRun(runId);
    const budget = state.config === null ? 0 : state.config.totalTokenBudget;
    const projected = state.tokenUsage + tokens;
    const overrun = projected - budget;
    const event: FactoryEvent =
      overrun > 0
        ? { kind: "token_overrun_recorded", taskId, attemptId, tokens, overrun }
        : { kind: "token_usage_recorded", taskId, attemptId, tokens };
    this.appendWithinTransaction(runId, [event], this.runSequence(runId));
  }

  reserveTokens(runId: string, taskId: string, attemptId: string, tokens: number): void {
    if (!Number.isInteger(tokens) || tokens <= 0) {
      throw new FactoryStoreError("token reservation must be a positive integer");
    }
    this.transaction(() => {
      this.requireRun(runId);
      const duplicate = this.stmt(
        `SELECT attempt_id FROM token_reservations WHERE run_id = ? AND attempt_id = ?`
      ).get(runId, attemptId) as Row | undefined;
      if (duplicate !== undefined) {
        throw new FactoryStoreError(`reservation "${attemptId}" already exists for run "${runId}"`);
      }
      const pendingIntent = this.stmt(
        `SELECT task_id FROM integration_intents WHERE run_id = ? AND reconciled = 0 LIMIT 1`
      ).get(runId) as Row | undefined;
      if (pendingIntent !== undefined) {
        throw new FactoryStoreError(
          `an integration intent is pending for run "${runId}" until it is reconciled`
        );
      }
      const uncertain = this.stmt(
        `SELECT attempt_id FROM token_reservations WHERE run_id = ? AND status = 'uncertain' LIMIT 1`
      ).get(runId) as Row | undefined;
      if (uncertain !== undefined) {
        throw new FactoryStoreError(
          `reservation "${asText(uncertain["attempt_id"]) ?? ""}" is uncertain and blocks new work until reconciled`
        );
      }
      const { state } = this.projectRun(runId);
      const reservedRow = this.stmt(
        `SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_reservations
         WHERE run_id = ? AND status = 'reserved'`
      ).get(runId) as Row | undefined;
      const reserved = reservedRow === undefined ? 0 : asNumber(reservedRow["total"]);
      if (state.tokenUsage + reserved + tokens > (state.config?.totalTokenBudget ?? 0)) {
        throw new FactoryStoreError(`token reservation for "${attemptId}" would exceed the run budget`);
      }
      this.stmt(
        `INSERT INTO token_reservations (run_id, attempt_id, task_id, reserved_tokens, used_tokens, status)
         VALUES (?, ?, ?, ?, NULL, 'reserved')`
      ).run(runId, attemptId, taskId, tokens);
    });
  }

  settleReservation(runId: string, attemptId: string, usedTokens: number): TokenReservationRecord {
    if (!Number.isInteger(usedTokens) || usedTokens < 0) {
      throw new FactoryStoreError("settled token usage must be a non-negative integer");
    }
    return this.transaction(() => {
      this.requireRun(runId);
      const reservation = this.reservationRow(runId, attemptId);
      if (reservation.status !== "reserved") {
        throw new FactoryStoreError(`reservation "${attemptId}" is "${reservation.status}", not reserved`);
      }
      this.stmt(`UPDATE token_reservations SET status = 'settled', used_tokens = ? WHERE run_id = ? AND attempt_id = ?`).run(
        usedTokens,
        runId,
        attemptId
      );
      this.recordUsage(runId, reservation.taskId, attemptId, usedTokens);
      return this.reservationRecord(runId, attemptId);
    });
  }

  markReservationUncertain(runId: string, attemptId: string): TokenReservationRecord {
    return this.transaction(() => {
      this.requireRun(runId);
      const reservation = this.reservationRow(runId, attemptId);
      if (reservation.status !== "reserved") {
        throw new FactoryStoreError(`reservation "${attemptId}" is "${reservation.status}", not reserved`);
      }
      this.stmt(`UPDATE token_reservations SET status = 'uncertain' WHERE run_id = ? AND attempt_id = ?`).run(
        runId,
        attemptId
      );
      return this.reservationRecord(runId, attemptId);
    });
  }

  reconcileReservation(runId: string, attemptId: string, authoritativeTokens: number): TokenReservationRecord {
    if (!Number.isInteger(authoritativeTokens) || authoritativeTokens < 0) {
      throw new FactoryStoreError("reconciled token usage must be a non-negative integer");
    }
    return this.transaction(() => {
      this.requireRun(runId);
      const reservation = this.reservationRow(runId, attemptId);
      if (reservation.status !== "uncertain") {
        throw new FactoryStoreError(`reservation "${attemptId}" is "${reservation.status}", not uncertain`);
      }
      this.stmt(
        `UPDATE token_reservations SET status = 'settled', used_tokens = ? WHERE run_id = ? AND attempt_id = ?`
      ).run(authoritativeTokens, runId, attemptId);
      this.recordUsage(runId, reservation.taskId, attemptId, authoritativeTokens);
      return this.reservationRecord(runId, attemptId);
    });
  }

  private reservationRecord(runId: string, attemptId: string): TokenReservationRecord {
    const reservation = this.reservationRow(runId, attemptId);
    return {
      attemptId,
      taskId: reservation.taskId,
      reservedTokens: reservation.reserved,
      usedTokens: reservation.used,
      status: reservation.status as TokenReservationRecord["status"]
    };
  }

  recordIntegrationIntent(
    runId: string,
    intent: IntegrationIntent,
    expectedSequence: number
  ): number {
    if (!Number.isInteger(expectedSequence) || expectedSequence < 0) {
      throw new FactoryStoreError("expectedSequence must be a non-negative integer");
    }
    if (!intent || typeof intent.taskId !== "string" || intent.taskId.trim().length === 0) {
      throw new FactoryStoreError("integration intent requires a non-empty taskId");
    }
    return this.transaction(() => {
      const sequence = this.appendWithinTransaction(runId, [{ kind: "integration_intent_recorded", intent }], expectedSequence);
      this.stmt(
        `INSERT INTO integration_intents (
           run_id, task_id, attempt_id, candidate_revision, previous_revision, observed_revision, reconciled
         ) VALUES (?, ?, ?, ?, ?, NULL, 0)`
      ).run(runId, intent.taskId, intent.attemptId, intent.candidateRevision, intent.previousRevision);
      return sequence;
    });
  }

  observeIntegrationRef(runId: string, taskId: string, observedRevision: string): void {
    if (typeof observedRevision !== "string" || observedRevision.trim().length === 0) {
      throw new FactoryStoreError("observed revision must be a non-empty string");
    }
    this.transaction(() => {
      this.requireRun(runId);
      const row = this.stmt(
        `SELECT task_id FROM integration_intents WHERE run_id = ? AND task_id = ? AND reconciled = 0`
      ).get(runId, taskId) as Row | undefined;
      if (row === undefined) {
        throw new FactoryStoreError(`no pending integration intent for task "${taskId}" in run "${runId}"`);
      }
      this.stmt(
        `UPDATE integration_intents SET observed_revision = ? WHERE run_id = ? AND task_id = ? AND reconciled = 0`
      ).run(observedRevision, runId, taskId);
    });
  }

  reconcileIntegration(runId: string, taskId: string): IntegrationReconciliation {
    return this.transaction(() => {
      this.requireRun(runId);
      const row = this.stmt(
        `SELECT attempt_id, candidate_revision, previous_revision, observed_revision
         FROM integration_intents WHERE run_id = ? AND task_id = ? AND reconciled = 0`
      ).get(runId, taskId) as Row | undefined;
      if (row === undefined) {
        throw new FactoryStoreError(`no pending integration intent for task "${taskId}" in run "${runId}"`);
      }
      const observed = asText(row["observed_revision"]);
      if (observed === null) {
        throw new FactoryStoreError(`integration intent for task "${taskId}" has no observed revision yet`);
      }
      const candidateRevision = asText(row["candidate_revision"]) ?? "";
      const previousRevision = asText(row["previous_revision"]) ?? "";
      if (observed === candidateRevision) {
        const attemptId = asText(row["attempt_id"]) ?? "";
        const event: FactoryEvent = {
          kind: "integration_completed",
          taskId,
          attemptId,
          revision: candidateRevision
        };
        this.appendWithinTransaction(runId, [event], this.runSequence(runId));
        this.stmt(
          `UPDATE integration_intents SET reconciled = 1 WHERE run_id = ? AND task_id = ? AND reconciled = 0`
        ).run(runId, taskId);
        return "integrated";
      }
      if (observed === previousRevision) {
        return "held";
      }
      throw new FactoryStoreError(
        `unexpected observed revision "${observed}" for integration of task "${taskId}" in run "${runId}"`
      );
    });
  }

  listPendingIntents(runId: string): DurableIntegrationIntent[] {
    this.assertOpen();
    this.requireRun(runId);
    const rows = this.stmt(
      `SELECT task_id, attempt_id, candidate_revision, previous_revision, observed_revision
       FROM integration_intents WHERE run_id = ? AND reconciled = 0 ORDER BY task_id LIMIT ?`
    ).all(runId, MAX_LIST_LIMIT) as Row[];
    return rows.map((row) => ({
      taskId: asText(row["task_id"]) ?? "",
      attemptId: asText(row["attempt_id"]) ?? "",
      candidateRevision: asText(row["candidate_revision"]) ?? "",
      previousRevision: asText(row["previous_revision"]) ?? "",
      observedRevision: asText(row["observed_revision"])
    }));
  }
}