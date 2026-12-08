import { DatabaseSync } from "node:sqlite";
import type { FactoryBudgetLimits, FactoryBudgetSettings, FactoryBudgetSnapshot, FactoryDefinition, FactoryEvent, FactoryEventRecord, FactoryStoredRun, FactoryTokenReservation, FactoryReservationRecord, FactoryIntegrationIntent, FactoryRunConfiguration, FactoryCandidateRecord } from "@kripl/core";
import { factoryAllowsUnlimitedBudget, FACTORY_MAX_TOKEN_LIMIT } from "@kripl/core";
import { FactoryTaskJournal, assertIntegrationEvidence } from "./task-journal.js";

const SCHEMA_VERSION = 7;
const CACHE_LIMIT = 16;
const MAX_TOKENS = FACTORY_MAX_TOKEN_LIMIT;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function tokens(value: number, allowZero = false): boolean {
  return Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value <= MAX_TOKENS;
}

function validId(value: string): boolean {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}

function decode<T>(value: unknown): T {
  ensure(typeof value === "string", "Invalid stored JSON");
  return JSON.parse(value) as T;
}

function integer(value: unknown): number {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, "Invalid stored integer");
  return value;
}

export class FactorySqliteStore {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, FactoryTaskJournal>();

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      this.transaction(() => {
        const version = integer(this.db.prepare("PRAGMA user_version").get()?.user_version);
        ensure(version <= SCHEMA_VERSION, "Unsupported factory database schema");
        if (version === 0) {
          this.db.exec(`
            CREATE TABLE factory_runs (
              id TEXT PRIMARY KEY NOT NULL,
              definition TEXT NOT NULL,
              head INTEGER NOT NULL DEFAULT 0 CHECK(head >= 0),
              total_limit INTEGER NOT NULL CHECK(total_limit > 0),
              task_limit INTEGER CHECK(task_limit > 0)
            ) STRICT;
            CREATE TABLE factory_events (
              run_id TEXT NOT NULL REFERENCES factory_runs(id),
              sequence INTEGER NOT NULL CHECK(sequence > 0),
              record TEXT NOT NULL,
              PRIMARY KEY(run_id, sequence)
            ) STRICT;
            CREATE TABLE token_reservations (
              run_id TEXT NOT NULL REFERENCES factory_runs(id),
              id TEXT NOT NULL,
              task_id TEXT,
              attempt_id TEXT,
              reserved INTEGER NOT NULL CHECK(reserved > 0),
              actual INTEGER CHECK(actual >= 0),
              state TEXT NOT NULL CHECK(state IN ('open', 'uncertain', 'settled')),
              CHECK((task_id IS NULL) = (attempt_id IS NULL)),
              CHECK((state = 'settled') = (actual IS NOT NULL)),
              PRIMARY KEY(run_id, id)
            ) STRICT;
            CREATE INDEX reservation_scope ON token_reservations(run_id, task_id);
            PRAGMA user_version = 1;
          `);
        }
        if (version < 2) {
          this.db.exec(`
            CREATE TABLE factory_integration_intents (
              run_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_runs(id),
              intent TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 2;
          `);
        }
        if (version < 3) {
          this.db.exec(`
            CREATE TABLE factory_run_configurations (
              run_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_runs(id),
              configuration TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 3;
          `);
        }
        if (version < 4) {
          if (!this.db.prepare("PRAGMA table_info(token_reservations)").all().some(row => row.name === "estimated")) this.db.exec("ALTER TABLE token_reservations ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0 CHECK(estimated IN (0, 1))");
          this.db.exec("PRAGMA user_version = 4");
        }
        if (version < 5) {
          if (!this.db.prepare("PRAGMA table_info(token_reservations)").all().some(row => row.name === "role")) this.db.exec("ALTER TABLE token_reservations ADD COLUMN role TEXT CHECK(role IS NULL OR role = 'critic')");
          this.db.exec("PRAGMA user_version = 5");
        }
        if (version < 6) {
          if (!this.db.prepare("PRAGMA table_info(factory_runs)").all().some(row => row.name === "unlimited_budget")) this.db.exec("ALTER TABLE factory_runs ADD COLUMN unlimited_budget INTEGER NOT NULL DEFAULT 0 CHECK(unlimited_budget IN (0, 1))");
          this.db.exec("PRAGMA user_version = 6");
        }
        if (version < 7) {
          const columns = this.db.prepare("PRAGMA table_info(token_reservations)").all();
          if (!columns.some(row => row.name === "agent_role")) this.db.exec("ALTER TABLE token_reservations ADD COLUMN agent_role TEXT CHECK(agent_role IS NULL OR agent_role IN ('director', 'worker', 'judge', 'researcher', 'critic'))");
          if (!columns.some(row => row.name === "model_id")) this.db.exec("ALTER TABLE token_reservations ADD COLUMN model_id TEXT");
          if (!this.db.prepare("PRAGMA table_info(factory_runs)").all().some(row => row.name === "last_outcome")) this.db.exec("ALTER TABLE factory_runs ADD COLUMN last_outcome TEXT");
          this.db.exec("PRAGMA user_version = 7");
        }
      });
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.cache.clear();
    this.db.close();
  }

  create(definition: FactoryDefinition, limits: FactoryBudgetLimits, configuration?: FactoryRunConfiguration): FactoryStoredRun {
    this.validateBudget({ limits, criticTokenBudget: configuration?.coordinator.criticTokenBudget ?? null }, configuration);
    const journal = new FactoryTaskJournal(definition);
    ensure(validId(definition.id), "Invalid run ID");
    return this.transaction(() => {
      this.db.prepare("INSERT INTO factory_runs(id, definition, total_limit, task_limit, unlimited_budget) VALUES (?, ?, ?, ?, ?)")
        .run(definition.id, JSON.stringify(journal.snapshot().definition), limits.totalTokens ?? 1, limits.perTaskTokens ?? null, limits.totalTokens === null ? 1 : 0);
      if (configuration) this.db.prepare("INSERT INTO factory_run_configurations(run_id, configuration) VALUES (?, ?)").run(definition.id, JSON.stringify(configuration));
      if (configuration?.coordinator.roles.critic) this.appendRecord(definition.id, journal, { type: "run.critic-enabled" }, Date.now());
      this.remember(definition.id, journal);
      return this.readRun(definition.id);
    });
  }

  get(runId: string): FactoryStoredRun {
    return this.transaction(() => this.readRun(runId), false);
  }

  recordOutcome(runId: string, expectedSequence: number, reason: string): void {
    this.transaction(() => {
      this.checkedJournal(runId, expectedSequence);
      this.db.prepare("UPDATE factory_runs SET last_outcome = ? WHERE id = ?").run(JSON.stringify({ sequence: expectedSequence, timestamp: Date.now(), reason: reason.slice(0, 2048) }), runId);
    });
  }

  report(runId: string): string {
    return this.transaction(() => {
      const row = this.runRow(runId);
      const journal = this.loadJournal(runId, row);
      const { snapshot, budget } = this.readRun(runId);
      const records = journal.events();
      const last = records.at(-1);
      const outcome = typeof row.last_outcome === "string" ? decode<{ sequence: number; timestamp: number; reason: string }>(row.last_outcome) : undefined;
      const tasks = snapshot.tasks;
      const retired = snapshot.retiredTasks ?? [];
      const counts = new Map<string, number>();
      for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
      const usage = this.db.prepare("SELECT COALESCE(agent_role, role, 'unknown') AS agent, COALESCE(model_id, 'unknown') AS model, COUNT(*) AS turns, COALESCE(SUM(CASE WHEN state = 'settled' THEN actual ELSE 0 END), 0) AS spent, COALESCE(SUM(CASE WHEN state = 'settled' AND estimated = 1 THEN actual ELSE 0 END), 0) AS estimated FROM token_reservations WHERE run_id = ? GROUP BY agent, model ORDER BY spent DESC").all(runId);
      const integrated = records.filter(record => record.event.type === "task.integrated");
      const checks = integrated.flatMap(record => {
        const event = record.event;
        if (event.type !== "task.integrated") return [];
        const task = tasks.find(item => item.definition.id === event.taskId);
        return event.gate.results.filter(result => task?.definition.criteria.some(criterion => criterion.id === result.criterionId && criterion.proof.kind === "check"));
      });
      const probe = snapshot.criticProduct?.probes ?? [];
      const revision = [...integrated].reverse().find(record => record.event.type === "task.integrated")?.event;
      const timestamp = (value: number | undefined) => value === undefined ? "Unknown" : new Date(value).toISOString();
      const number = (value: unknown) => integer(value).toLocaleString("en-US");
      const start = records.find(record => record.event.type === "run.started")?.timestamp ?? records[0]?.timestamp;
      const end = Math.max(last?.timestamp ?? 0, outcome?.timestamp ?? 0) || undefined;
      const lines = [
        "# Factory report: " + snapshot.definition.name,
        "Objective: " + snapshot.definition.objective,
        "Status: " + snapshot.phase + (outcome?.sequence === snapshot.sequence ? " — " + outcome.reason : ""),
        "Base: " + snapshot.definition.baseRevision,
        "Recorded result: " + (revision?.type === "task.integrated" ? revision.revision : snapshot.definition.baseRevision),
        "Started: " + timestamp(start) + " | Last recorded activity: " + timestamp(end),
        ...(start !== undefined && end !== undefined ? ["Recorded elapsed span: " + Math.max(0, Math.round((end - start) / 1000)) + " s (includes pauses)"] : []),
        this.readIntent(runId) ? "Warning: pending integration; actual Git head needs reconciliation." : "",
        "",
        "## Progress",
        tasks.length + " active plan tasks; " + retired.length + " replaced; " + integrated.length + " integrated events.",
        [...counts].map(([status, count]) => status + ": " + count).join(" | "),
        "Worker attempts: " + records.filter(record => record.event.type === "task.started").length,
        "Accepted plan revisions: " + records.filter(record => record.event.type === "plan.revision-accepted").length,
        "Rejected recovery proposals: " + records.filter(record => record.event.type === "task.graph-recovery-failed").length,
        "",
        "## Token accounting",
        "Charged: " + number(budget.spent) + " | Estimated: " + number(budget.estimated ?? 0) + " | Reserved: " + number(budget.reserved) + " | Uncertain: " + budget.uncertain,
        "Limit: " + (budget.limit === null ? "unlimited" : number(budget.limit)),
        ...usage.map(item => String(item.agent) + " / " + String(item.model) + ": " + number(item.spent) + " charged (" + number(item.estimated) + " estimated), " + number(item.turns) + " reservations"),
        "Historical reservations without attribution remain unknown.",
        "",
        "## Verification",
        "Executable criterion results on integrated tasks: " + checks.filter(result => result.status === "passed").length + " passed (not individual test counts).",
        "Final experiments: " + probe.filter(item => item.status === "passed").length + " passed, " + probe.filter(item => item.status === "failed").length + " failed, " + probe.filter(item => item.status === "unavailable").length + " unavailable.",
        "Final Judge: " + (snapshot.criticFinalJudge?.verdict ?? "not recorded"),
        ...(!probe.some(item => item.status === "passed") ? ["No successful final executable experiment recorded."] : []),
        ...(snapshot.criticProduct?.limitations ?? []).map(item => "Limitation: " + item),
        ...(snapshot.criticProduct?.findings ?? []).map(item => item.severity + ": " + item.title + " — " + item.evidence),
        ...(snapshot.criticFinalJudge?.findings ?? []).map(item => "Judge: " + item),
        ...(snapshot.criticDiagnostic ? ["Critic diagnostic: " + snapshot.criticDiagnostic] : []),
        ...(snapshot.criticPlanRelease ? ["Plan review release: " + snapshot.criticPlanRelease.reason] : []),
        ...(snapshot.criticPlan?.findings ?? []).map(item => "Plan finding (" + item.severity + ", not a verified product defect): " + item.title + " — " + item.evidence),
        "",
        "## Tasks",
        ...tasks.flatMap(task => [
          "- [" + task.status + "] " + task.definition.title + " (" + task.attempts + " attempts)" + (task.integrationRevision ? " · " + task.integrationRevision.slice(0, 12) : ""),
          ...task.definition.criteria.map(criterion => "  " + criterion.id + ": " + criterion.description + " — " + (task.gate?.results.find(result => result.criterionId === criterion.id)?.status ?? "not checked") + (criterion.proof.kind === "manual" ? " (manual/semantic, not an executed test)" : " (executable criterion)")),
          ...(task.reason ? ["  Reason: " + task.reason] : []),
          ...(task.recoveryDiagnostic ? ["  Recovery: " + task.recoveryDiagnostic] : []),
          ...(task.judge?.findings ?? []).map(item => "  Judge: " + item)
        ]),
        "",
        "## Replaced tasks",
        ...retired.map(item => "- " + item.task.definition.title + " → " + item.replacementIds.join(", ") + ": " + item.reason),
        "",
        "Generated from the durable journal and usage ledger; no model-generated statistics."
      ];
      return lines.join("\n");
    }, false);
  }

  configuration(runId: string): FactoryRunConfiguration | null {
    return this.transaction(() => {
      this.runRow(runId);
      const row = this.db.prepare("SELECT configuration FROM factory_run_configurations WHERE run_id = ?").get(runId);
      return row ? decode<FactoryRunConfiguration>(row.configuration) : null;
    }, false);
  }

  enableCritic(runId: string, expectedSequence: number): FactoryStoredRun {
    return this.transaction(() => {
      const journal = this.checkedJournal(runId, expectedSequence);
      this.ensureNoIntegration(runId);
      const budget = this.readBudget(runId);
      ensure(budget.reserved === 0 && budget.uncertain === 0, "Unsettled token reservations");
      const row = this.db.prepare("SELECT configuration FROM factory_run_configurations WHERE run_id = ?").get(runId);
      ensure(row, "Factory configuration missing");
      const config = decode<FactoryRunConfiguration>(row.configuration);
      const { modelId, reservationTokens, timeoutMs } = config.coordinator.roles.director;
      const settings = { reservationTokens, timeoutMs, ...(modelId ? { modelId } : {}) };
      config.coordinator.roles.critic = settings;
      if (budget.limit !== null) config.coordinator.criticTokenBudget = Math.min(budget.limit, Math.max(reservationTokens, Math.floor(budget.limit / 4)));
      else delete config.coordinator.criticTokenBudget;
      config.models = config.models.map(model => model.roles.includes("director") && model.capabilities.includes("tools") && !model.roles.includes("critic") ? { ...model, roles: [...model.roles, "critic" as const] } : model);
      ensure(config.models.some(model => model.roles.includes("critic") && (!settings.modelId || model.id === settings.modelId)), "No eligible Critic model");
      this.appendRecord(runId, journal, { type: "run.critic-enabled" }, Date.now());
      this.db.prepare("UPDATE factory_run_configurations SET configuration = ? WHERE run_id = ?").run(JSON.stringify(config), runId);
      return this.readRun(runId);
    });
  }

  private validateBudget(settings: FactoryBudgetSettings, configuration?: FactoryRunConfiguration): void {
    const { totalTokens, perTaskTokens } = settings.limits;
    const critic = settings.criticTokenBudget;
    ensure(totalTokens === null ? !!configuration && factoryAllowsUnlimitedBudget(configuration.models) : tokens(totalTokens), "Unlimited budget requires exclusively local models or a valid finite budget");
    ensure(perTaskTokens === undefined || (tokens(perTaskTokens) && (totalTokens === null || perTaskTokens <= totalTokens)), "Invalid task token limit");
    ensure(critic === null || (tokens(critic) && (totalTokens === null || critic <= totalTokens) && !!configuration?.coordinator.roles.critic), "Invalid Critic token limit");
    if (configuration) {
      const roles = configuration.coordinator.roles;
      ensure(totalTokens === null || Object.values(roles).every(role => role.reservationTokens <= totalTokens), "Role reservation exceeds total budget");
      ensure(perTaskTokens === undefined || (roles.worker.reservationTokens <= perTaskTokens && roles.judge.reservationTokens <= perTaskTokens), "Role reservation exceeds task budget");
      ensure(critic === null || critic >= roles.critic!.reservationTokens, "Critic budget below one reservation");
    }
  }

  updateBudget(runId: string, expectedSequence: number, settings: FactoryBudgetSettings): FactoryStoredRun {
    return this.transaction(() => {
      const journal = this.checkedJournal(runId, expectedSequence);
      this.ensureNoIntegration(runId);
      const run = this.readRun(runId);
      ensure(run.snapshot.phase !== "completed" && !run.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Factory must be idle and unfinished");
      ensure(run.budget.reserved === 0 && run.budget.uncertain === 0, "Unsettled token reservations");
      const row = this.db.prepare("SELECT configuration FROM factory_run_configurations WHERE run_id = ?").get(runId);
      const config = row ? decode<FactoryRunConfiguration>(row.configuration) : undefined;
      this.validateBudget(settings, config);
      const { totalTokens, perTaskTokens } = settings.limits;
      const critic = settings.criticTokenBudget;
      ensure(totalTokens === null || totalTokens >= run.budget.spent, "Total budget cannot be below charged usage");
      ensure(critic === null || critic >= (run.budget.criticSpent ?? 0), "Critic budget cannot be below charged usage");
      if (perTaskTokens !== undefined) {
        const active = new Set(run.snapshot.tasks.filter(task => task.status !== "integrated").map(task => task.definition.id));
        const rows = this.db.prepare("SELECT task_id, SUM(actual) AS spent FROM token_reservations WHERE run_id = ? AND state = 'settled' AND task_id IS NOT NULL GROUP BY task_id").all(runId);
        ensure(rows.every(row => !active.has(String(row.task_id)) || integer(row.spent) <= perTaskTokens), "Task budget cannot be below an unfinished task's charged usage");
      }
      const previous = { limits: run.limits, criticTokenBudget: config?.coordinator.criticTokenBudget ?? null };
      ensure(JSON.stringify(previous) !== JSON.stringify(settings), "Budget is unchanged");
      this.appendRecord(runId, journal, { type: "budget.changed", previous, next: structuredClone(settings) }, Date.now());
      this.db.prepare("UPDATE factory_runs SET total_limit = ?, task_limit = ?, unlimited_budget = ? WHERE id = ?").run(totalTokens ?? 1, perTaskTokens ?? null, totalTokens === null ? 1 : 0, runId);
      if (config) {
        if (critic === null) delete config.coordinator.criticTokenBudget;
        else config.coordinator.criticTokenBudget = critic;
        this.db.prepare("UPDATE factory_run_configurations SET configuration = ? WHERE run_id = ?").run(JSON.stringify(config), runId);
      }
      return this.readRun(runId);
    });
  }

  listIds(): string[] {
    return this.db.prepare("SELECT id FROM factory_runs ORDER BY rowid").all().map(row => {
      ensure(typeof row.id === "string", "Invalid stored run ID");
      return row.id;
    });
  }

  deleteRun(runId: string, expectedSequence: number): void {
    this.transaction(() => {
      const journal = this.checkedJournal(runId, expectedSequence);
      this.ensureNoIntegration(runId);
      ensure(!journal.snapshot().tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Active attempt requires reconciliation");
      const budget = this.readBudget(runId);
      ensure(budget.reserved === 0 && budget.uncertain === 0, "Unsettled token reservations");
      for (const table of ["factory_events", "token_reservations", "factory_run_configurations"]) {
        this.db.prepare("DELETE FROM " + table + " WHERE run_id = ?").run(runId);
      }
      ensure(this.db.prepare("DELETE FROM factory_runs WHERE id = ?").run(runId).changes === 1, "Unknown factory run");
      this.cache.delete(runId);
    });
  }

  listReservations(runId: string): FactoryReservationRecord[] {
    return this.transaction(() => {
      this.runRow(runId);
      return this.db.prepare("SELECT id, task_id, attempt_id, reserved, actual, state, estimated, role, agent_role, model_id FROM token_reservations WHERE run_id = ? ORDER BY rowid")
        .all(runId).map(row => {
          const { id, task_id, attempt_id, state } = row;
          ensure(typeof id === "string", "Invalid reservation identity");
          ensure(state === "open" || state === "uncertain" || state === "settled", "Invalid reservation state");
          ensure((task_id === null && attempt_id === null) ||
            (typeof task_id === "string" && typeof attempt_id === "string"), "Invalid reservation scope");
          ensure((state === "settled") === (row.actual !== null), "Invalid reservation usage");
          ensure(row.role === null || row.role === "critic", "Invalid reservation role");
          const role = row.agent_role ?? row.role;
          ensure(role === null || role === "director" || role === "worker" || role === "judge" || role === "researcher" || role === "critic", "Invalid agent role");
          const record: FactoryReservationRecord = { id, tokens: integer(row.reserved), state, ...(role === null ? {} : { role }), ...(typeof row.model_id === "string" ? { modelId: row.model_id } : {}) };
          if (typeof task_id === "string" && typeof attempt_id === "string") {
            record.attempt = { taskId: task_id, attemptId: attempt_id };
          }
          if (row.actual !== null) {
            if (row.estimated === 1) record.estimatedTokens = integer(row.actual);
            else record.actualTokens = integer(row.actual);
          }
          return record;
        });
    }, false);
  }

  append(runId: string, expectedSequence: number, event: FactoryEvent, timestamp = Date.now()): FactoryStoredRun {
    ensure(event.type !== "run.recovered", "Use recoverInterrupted");
    ensure(event.type !== "budget.changed", "Use updateBudget");
    ensure(event.type !== "task.integrated", "Use durable integration intent");
    return this.transaction(() => {
      const journal = this.checkedJournal(runId, expectedSequence);
      this.ensureNoIntegration(runId);
      if (event.type === "worker.saved" && event.worker.modelId !== undefined) {
        const row = this.db.prepare("SELECT configuration FROM factory_run_configurations WHERE run_id = ?").get(runId);
        const config = row ? decode<FactoryRunConfiguration>(row.configuration) : null;
        ensure(config?.models.some(model => model.id === event.worker.modelId && model.roles.includes("worker") && model.capabilities.includes("tools")), "Model is not eligible for worker");
      }
      if (event.type === "run.started" || event.type === "run.resumed" || event.type === "task.started" || event.type === "task.manual-approved") {
        const budget = this.readBudget(runId);
        ensure(budget.uncertain === 0 && (event.type === "task.started" || budget.reserved === 0), "Unreconciled token reservations");
      }
      if (event.type === "plan.revision-proposed" || event.type === "plan.revision-accepted" || event.type === "plan.reset") {
        const budget = this.readBudget(runId);
        ensure(budget.reserved === 0 && budget.uncertain === 0, "Unsettled token reservations");
      }
      if (event.type === "critic.audited" || event.type === "critic.final-judged" || event.type === "critic.probe-recorded" || event.type === "critic.plan-released") {
        const revision = event.type === "critic.audited" ? event.audit.revision : event.type === "critic.probe-recorded" || event.type === "critic.plan-released" ? event.revision : event.evidence.revision;
        ensure(revision === this.resultHead(journal), "Critic or Judge evidence is stale");
        ensure(this.readBudget(runId).reserved === 0, "Unsettled token reservations");
      }
      if (event.type === "run.completed") {
        ensure(this.readBudget(runId).reserved === 0, "Unsettled token reservations");
        const snapshot = journal.snapshot();
        if (snapshot.criticEnabled) ensure(snapshot.criticProduct?.revision === this.resultHead(journal), "Product audit revision is stale");
      }
      this.appendRecord(runId, journal, event, timestamp);
      return this.readRun(runId);
    });
  }

  recoverInterrupted(runId: string, expectedSequence: number, timestamp = Date.now(), ownerConfirmed = false): FactoryStoredRun {
    return this.transaction(() => {
      const journal = this.checkedJournal(runId, expectedSequence);
      this.ensureNoIntegration(runId);
      const phase = journal.snapshot().phase;
      if (phase === "running" || phase === "paused") {
        this.appendRecord(runId, journal, { type: "run.recovered", ...(ownerConfirmed ? { preserveCandidates: true as const } : {}) }, timestamp);
      }
      this.db.prepare("UPDATE token_reservations SET state = 'uncertain' WHERE run_id = ? AND state = 'open'").run(runId);
      if (ownerConfirmed) {
        ensure(!journal.snapshot().tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Active attempts remain after recovery");
        this.db.prepare("UPDATE token_reservations SET state = 'settled', actual = reserved, estimated = 1 WHERE run_id = ? AND state = 'uncertain'").run(runId);
      }
      return this.readRun(runId);
    });
  }

  reserve(runId: string, reservation: FactoryTokenReservation): FactoryBudgetSnapshot {
    ensure(validId(reservation.id) && tokens(reservation.tokens), "Invalid reservation");
    return this.transaction(() => {
      const run = this.readRun(runId);
      this.ensureNoIntegration(runId);
      ensure(run.snapshot.phase === "running" || ((run.snapshot.phase === "draft" || run.snapshot.phase === "paused") && !reservation.attempt), "Factory is not running");
      ensure(run.budget.uncertain === 0, "Unreconciled token reservations");
      const attempt = reservation.attempt;
      if (attempt) {
        const task = run.snapshot.tasks.find(t => t.definition.id === attempt.taskId);
        ensure(task && task.attemptId === attempt.attemptId && ["running", "submitted", "review", "verified"].includes(task.status), "Reservation does not match an active attempt");
        if (run.limits.perTaskTokens !== undefined) {
          const totals = this.readBudget(runId, attempt.taskId);
          ensure(totals.remaining === null || reservation.tokens <= totals.remaining, "Task token budget exhausted");
        }
      }
      ensure(run.budget.remaining === null || reservation.tokens <= run.budget.remaining, "Factory token budget exhausted");
      ensure(reservation.role === undefined || ["director", "worker", "judge", "researcher", "critic"].includes(reservation.role), "Invalid agent role");
      ensure(reservation.role !== "critic" || (!attempt && run.snapshot.criticEnabled), "Invalid Critic reservation");
      ensure(reservation.modelId === undefined || validId(reservation.modelId), "Invalid reservation model");
      if (reservation.role === "critic") {
        const row = this.db.prepare("SELECT configuration FROM factory_run_configurations WHERE run_id = ?").get(runId);
        const config = row ? decode<FactoryRunConfiguration>(row.configuration) : undefined;
        const cap = config?.coordinator.criticTokenBudget ?? run.budget.limit;
        ensure(cap === null || reservation.tokens <= cap - (run.budget.criticSpent ?? 0) - (run.budget.criticReserved ?? 0), "Critic token budget exhausted");
      }
      this.db.prepare("INSERT INTO token_reservations(run_id, id, task_id, attempt_id, reserved, state, role, agent_role, model_id) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)")
        .run(runId, reservation.id, attempt?.taskId ?? null, attempt?.attemptId ?? null, reservation.tokens, reservation.role === "critic" ? "critic" : null, reservation.role ?? null, reservation.modelId ?? null);
      return this.readBudget(runId);
    });
  }

  settle(runId: string, reservationId: string, actualTokens: number): FactoryBudgetSnapshot {
    ensure(tokens(actualTokens, true), "Invalid actual token usage");
    return this.transaction(() => {
      const row = this.db.prepare("SELECT state, actual, estimated FROM token_reservations WHERE run_id = ? AND id = ?").get(runId, reservationId);
      ensure(row, "Unknown reservation");
      if (row.state === "settled" && row.estimated !== 1) {
        ensure(row.actual === actualTokens, "Conflicting settlement");
      } else {
        this.db.prepare("UPDATE token_reservations SET state = 'settled', actual = ?, estimated = 0 WHERE run_id = ? AND id = ?")
          .run(actualTokens, runId, reservationId);
      }
      return this.readBudget(runId);
    });
  }

  settleEstimated(runId: string, reservationId: string, charge: number): FactoryBudgetSnapshot {
    ensure(tokens(charge), "Invalid estimated usage");
    return this.transaction(() => {
      const row = this.db.prepare("SELECT state, actual, reserved, estimated FROM token_reservations WHERE run_id = ? AND id = ?").get(runId, reservationId);
      ensure(row && charge >= integer(row.reserved), "Estimated charge is below the reservation");
      if (row.state === "settled") {
        ensure(row.estimated === 1 && row.actual === charge, "Conflicting estimated settlement");
      } else {
        this.db.prepare("UPDATE token_reservations SET state = 'settled', actual = ?, estimated = 1 WHERE run_id = ? AND id = ?").run(charge, runId, reservationId);
      }
      return this.readBudget(runId);
    });
  }

  settleIdleUncertainEstimates(runId: string): FactoryBudgetSnapshot {
    return this.transaction(() => {
      const run = this.readRun(runId);
      this.ensureNoIntegration(runId);
      ensure(run.snapshot.autoConfirmRequests === true && run.snapshot.autonomousAcceptance === true, "Automatic accounting is not authorized");
      ensure(!run.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)), "Active attempt requires reconciliation");
      ensure(!this.db.prepare("SELECT 1 FROM token_reservations WHERE run_id = ? AND state = 'open'").get(runId), "Open reservations require host reconciliation");
      this.db.prepare("UPDATE token_reservations SET state = 'settled', actual = reserved, estimated = 1 WHERE run_id = ? AND state = 'uncertain'").run(runId);
      return this.readBudget(runId);
    });
  }

  markUncertain(runId: string, reservationId: string): FactoryBudgetSnapshot {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT state FROM token_reservations WHERE run_id = ? AND id = ?").get(runId, reservationId);
      ensure(row && row.state !== "settled", "Reservation cannot be marked uncertain");
      this.db.prepare("UPDATE token_reservations SET state = 'uncertain' WHERE run_id = ? AND id = ?").run(runId, reservationId);
      return this.readBudget(runId);
    });
  }

  submittedCandidates(runId: string): FactoryCandidateRecord[] {
    return this.transaction(() => {
      const journal = this.loadJournal(runId, this.runRow(runId));
      const snapshot = journal.snapshot();
      const definitions = new Map([...snapshot.tasks, ...(snapshot.retiredTasks ?? []).map(item => item.task)].map(task => [task.definition.id, task.definition]));
      const workers = new Map<string, string>();
      const candidates: FactoryCandidateRecord[] = [];
      for (const { event } of journal.events()) {
        if (event.type === "task.started") workers.set(event.attemptId, event.workerId);
        if (event.type === "task.submitted") {
          const task = definitions.get(event.taskId);
          const workerId = workers.get(event.attemptId);
          ensure(task && workerId, "Missing candidate provenance");
          candidates.push({ taskId: event.taskId, attemptId: event.attemptId, workerId, revision: event.revision, allowedPaths: [...task.allowedPaths] });
        }
      }
      return candidates;
    }, false);
  }

  expectedResultRevision(runId: string): string {
    return this.transaction(() => {
      const journal = this.loadJournal(runId, this.runRow(runId));
      return this.resultHead(journal);
    }, false);
  }

  private resultHead(journal: FactoryTaskJournal): string {
    const latest = journal.events().filter(record => record.event.type === "task.integrated").at(-1)?.event;
    return latest?.type === "task.integrated" ? latest.revision : journal.snapshot().definition.baseRevision;
  }

  pendingIntegration(runId: string): FactoryIntegrationIntent | null {
    return this.transaction(() => {
      this.runRow(runId);
      return this.readIntent(runId);
    }, false);
  }

  prepareIntegration(runId: string, expectedSequence: number, intent: FactoryIntegrationIntent): void {
    this.transaction(() => {
      const journal = this.checkedJournal(runId, expectedSequence);
      this.ensureNoIntegration(runId);
      const snapshot = journal.snapshot();
      ensure(snapshot.phase === "running", "Factory is not running");
      const previous = this.resultHead(journal);
      ensure(intent.previousRevision === previous && intent.event.revision !== previous, "Integration base mismatch");
      const event = intent.event;
      ensure(event.type === "task.integrated", "Invalid integration event");
      const task = snapshot.tasks.find(item => item.definition.id === event.taskId);
      ensure(task && task.attemptId === event.attemptId, "Integration attempt mismatch");
      assertIntegrationEvidence(task, event.revision, event.gate, event.judge);
      ensure(this.readBudget(runId).reserved === 0, "Unsettled token reservations");
      this.db.prepare("INSERT INTO factory_integration_intents(run_id, intent) VALUES (?, ?)").run(runId, JSON.stringify(intent));
    });
  }

  reconcileIntegration(runId: string, observedRevision: string, timestamp = Date.now()): FactoryStoredRun {
    return this.transaction(() => {
      const intent = this.readIntent(runId);
      ensure(intent, "No pending integration");
      const journal = this.loadJournal(runId, this.runRow(runId));
      if (observedRevision === intent.event.revision) {
        this.appendRecord(runId, journal, intent.event, timestamp);
      } else if (observedRevision === intent.previousRevision) {
        this.appendRecord(runId, journal, { type: "task.held", taskId: intent.event.taskId, attemptId: intent.event.attemptId, reason: "Integration did not advance; retry after reconciliation" }, timestamp);
      } else {
        throw new Error("Unexpected integration head; manual reconciliation required");
      }
      this.db.prepare("DELETE FROM factory_integration_intents WHERE run_id = ?").run(runId);
      return this.readRun(runId);
    });
  }

  private readIntent(runId: string): FactoryIntegrationIntent | null {
    const row = this.db.prepare("SELECT intent FROM factory_integration_intents WHERE run_id = ?").get(runId);
    return row ? decode<FactoryIntegrationIntent>(row.intent) : null;
  }

  private ensureNoIntegration(runId: string): void {
    ensure(!this.readIntent(runId), "Pending Git integration requires reconciliation");
  }

  private readRun(runId: string): FactoryStoredRun {
    const row = this.runRow(runId);
    const journal = this.loadJournal(runId, row);
    const limits = this.limits(row);
    return { snapshot: journal.snapshot(), limits, budget: this.readBudget(runId) };
  }

  private runRow(runId: string) {
    const row = this.db.prepare("SELECT definition, head, total_limit, task_limit, unlimited_budget, last_outcome FROM factory_runs WHERE id = ?").get(runId);
    ensure(row, "Unknown factory");
    return row;
  }

  private limits(row: ReturnType<FactorySqliteStore["runRow"]>): FactoryBudgetLimits {
    const totalTokens = integer(row.unlimited_budget) === 1 ? null : integer(row.total_limit);
    const perTaskTokens = row.task_limit === null ? undefined : integer(row.task_limit);
    return { totalTokens, ...(perTaskTokens === undefined ? {} : { perTaskTokens }) };
  }

  private readBudget(runId: string, taskId?: string): FactoryBudgetSnapshot {
    const limits = this.limits(this.runRow(runId));
    const limit = taskId === undefined ? limits.totalTokens : limits.perTaskTokens ?? limits.totalTokens;
    const sql = `SELECT
      COALESCE(SUM(CASE WHEN state = 'settled' THEN actual ELSE 0 END), 0) AS spent,
      COALESCE(SUM(CASE WHEN state = 'settled' AND estimated = 1 THEN actual ELSE 0 END), 0) AS estimated,
      COALESCE(SUM(CASE WHEN state = 'settled' AND role = 'critic' THEN actual ELSE 0 END), 0) AS critic_spent,
      COALESCE(SUM(CASE WHEN state <> 'settled' AND role = 'critic' THEN reserved ELSE 0 END), 0) AS critic_reserved,
      COALESCE(SUM(CASE WHEN state <> 'settled' THEN reserved ELSE 0 END), 0) AS reserved,
      COUNT(CASE WHEN state = 'uncertain' THEN 1 END) AS uncertain
      FROM token_reservations WHERE run_id = ?`;
    const row = taskId === undefined
      ? this.db.prepare(sql).get(runId)
      : this.db.prepare(sql + " AND task_id = ?").get(runId, taskId);
    ensure(row, "Missing budget aggregate");
    const spent = integer(row.spent);
    const reserved = integer(row.reserved);
    ensure(Number.isSafeInteger(spent + reserved), "Token accounting overflow");
    const estimated = integer(row.estimated);
    const criticSpent = integer(row.critic_spent);
    const criticReserved = integer(row.critic_reserved);
    return { limit, spent, ...(estimated ? { estimated } : {}), ...(criticSpent ? { criticSpent } : {}), ...(criticReserved ? { criticReserved } : {}), reserved, uncertain: integer(row.uncertain), remaining: limit === null ? null : Math.max(0, limit - spent - reserved) };
  }

  private checkedJournal(runId: string, expectedSequence: number): FactoryTaskJournal {
    const row = this.runRow(runId);
    ensure(integer(row.head) === expectedSequence, "Stale factory sequence");
    return this.loadJournal(runId, row);
  }

  private loadJournal(runId: string, row: ReturnType<FactorySqliteStore["runRow"]>): FactoryTaskJournal {
    const head = integer(row.head);
    const cached = this.cache.get(runId);
    if (cached?.sequence === head) {
      this.remember(runId, cached);
      return cached;
    }
    const definition = decode<FactoryDefinition>(row.definition);
    ensure(definition.id === runId, "Stored factory identity mismatch");
    const records = this.db.prepare("SELECT sequence, record FROM factory_events WHERE run_id = ? ORDER BY sequence")
      .all(runId).map(item => {
        const record = decode<FactoryEventRecord>(item.record);
        ensure(record.sequence === item.sequence, "Stored sequence mismatch");
        return record;
      });
    const journal = FactoryTaskJournal.replay(definition, records);
    ensure(journal.sequence === head, "Stored journal head mismatch");
    this.remember(runId, journal);
    return journal;
  }

  private appendRecord(runId: string, journal: FactoryTaskJournal, event: FactoryEvent, timestamp: number): void {
    const record = journal.append(event, timestamp);
    this.db.prepare("INSERT INTO factory_events(run_id, sequence, record) VALUES (?, ?, ?)")
      .run(runId, record.sequence, JSON.stringify(record));
    const result = this.db.prepare("UPDATE factory_runs SET head = ? WHERE id = ? AND head = ?")
      .run(record.sequence, runId, record.sequence - 1);
    ensure(result.changes === 1, "Stale factory sequence");
  }

  private remember(runId: string, journal: FactoryTaskJournal): void {
    this.cache.delete(runId);
    this.cache.set(runId, journal);
    if (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private transaction<T>(operation: () => T, write = true): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.cache.clear();
      try {
        this.db.exec("ROLLBACK");
      } catch {
        this.db.close();
      }
      throw error;
    }
  }
}
