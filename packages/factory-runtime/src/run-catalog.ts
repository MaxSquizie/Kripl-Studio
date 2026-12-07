import type { FactoryAutonomy, FactoryCreateRequest, FactoryDocument, FactoryModelProfile, FactoryResourceGroup, FactoryRole, FactoryRoleSettings, FactoryRunConfiguration, FactoryRunSummary, FactoryRunView } from "@kripl/core";
import { factoryAllowsUnlimitedBudget, FACTORY_MAX_TOKEN_LIMIT } from "@kripl/core";
import { randomUUID } from "node:crypto";
import { normalizeLocalOpenAIBaseUrl } from "@kripl/local-openai-provider";
import { dirname, basename, isAbsolute, join, relative, sep } from "node:path";
import { realpath, rm } from "node:fs/promises";
import { FactoryDocumentStore } from "./document-store.js";
import { FactoryGitWorkspace } from "./git-workspace.js";
import { FactoryModelPool } from "./model-pool.js";
import { factoryWorkers } from "./task-journal.js";
import type { FactorySqliteStore } from "./sqlite-store.js";

const ROLES = ["director", "worker", "judge", "researcher", "critic"] as const;
const CAPABILITIES = ["tools", "images", "structured-output"] as const;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function record(value: unknown): Record<string, unknown> {
  ensure(value && typeof value === "object" && !Array.isArray(value), "Expected configuration object");
  return value as Record<string, unknown>;
}

function str(value: unknown, max: number): string {
  ensure(typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\0"), "Invalid configuration text");
  return value;
}

function identifier(value: unknown): string {
  const text = str(value, 128);
  ensure(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(text), "Invalid configuration identifier");
  return text;
}

function integer(value: unknown, min: number, max: number): number {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max, "Invalid configuration limit");
  return value;
}

function list(value: unknown, max: number): unknown[] {
  ensure(Array.isArray(value) && value.length <= max, "Invalid configuration list");
  return value;
}

function roleSettings(value: unknown, models: FactoryModelProfile[], role: FactoryRole): FactoryRoleSettings {
  const config = record(value);
  const modelId = config.modelId === undefined ? undefined : identifier(config.modelId);
  ensure(models.some(model => (!modelId || model.id === modelId) && model.roles.includes(role) && model.capabilities.includes("tools")), "No eligible model for " + role);
  return {
    ...(modelId ? { modelId } : {}),
    reservationTokens: integer(config.reservationTokens, 1, 1_000_000_000_000),
    timeoutMs: integer(config.timeoutMs, 1, 30 * 60 * 1000),
    ...(config.additionalInstructions === undefined ? {} : { additionalInstructions: str(config.additionalInstructions, 32768) })
  };
}

export function parseFactoryCreateRequest(value: unknown): FactoryCreateRequest {
  const request = record(value);
  const repositoryPath = str(request.repositoryPath, 32768);
  ensure(isAbsolute(repositoryPath), "Repository path must be absolute");
  const baseRevision = str(request.baseRevision, 64);
  ensure(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseRevision), "Expected exact base revision");
  ensure(request.autonomy === "autonomous" || request.autonomy === "plan-first" || request.autonomy === "strict-plan", "Invalid autonomy");
  const documents: FactoryDocument[] = list(request.documents, 32).map(value => {
    const item = record(value);
    const hash = str(item.digest, 64);
    ensure(/^[a-f0-9]{64}$/.test(hash), "Invalid document digest");
    ensure(item.purpose === "requirement" || item.purpose === "reference" || item.purpose === "artifact", "Invalid document purpose");
    return { id: identifier(item.id), name: str(item.name, 512), digest: hash, purpose: item.purpose };
  });
  const limits = record(request.limits);
  const totalTokens = limits.totalTokens === null ? null : integer(limits.totalTokens, 1, FACTORY_MAX_TOKEN_LIMIT);
  const perTaskTokens = limits.perTaskTokens === undefined ? undefined : integer(limits.perTaskTokens, 1, totalTokens ?? FACTORY_MAX_TOKEN_LIMIT);
  const models: FactoryModelProfile[] = list(request.models, 32).map(value => {
    const model = record(value);
    const connection = record(model.connection);
    ensure(connection.server === undefined || connection.server === "lm-studio" || connection.server === "unsloth", "Invalid model server");
    const endpoint = normalizeLocalOpenAIBaseUrl(str(connection.endpoint, 2048));
    const roles = list(model.roles, ROLES.length).map(role => {
      ensure(ROLES.includes(role as typeof ROLES[number]), "Invalid model role");
      return role as typeof ROLES[number];
    });
    const capabilities = list(model.capabilities, CAPABILITIES.length).map(capability => {
      ensure(CAPABILITIES.includes(capability as typeof CAPABILITIES[number]), "Invalid model capability");
      return capability as typeof CAPABILITIES[number];
    });
    ensure(new Set(roles).size === roles.length && new Set(capabilities).size === capabilities.length, "Duplicate role or capability");
    return {
      id: identifier(model.id), connection: { endpoint: endpoint.replace(/\/+$/, ""), modelId: str(connection.modelId, 512), server: connection.server === "unsloth" ? "unsloth" : "lm-studio" },
      resourceGroup: identifier(model.resourceGroup), maxConcurrent: integer(model.maxConcurrent, 1, 32), roles, capabilities
    };
  });
  const resourceGroups: FactoryResourceGroup[] = list(request.resourceGroups, 32).map(value => {
    const group = record(value);
    return { id: identifier(group.id), maxConcurrent: integer(group.maxConcurrent, 1, 32) };
  });
  new FactoryModelPool(models, resourceGroups);
  ensure(totalTokens !== null || factoryAllowsUnlimitedBudget(models), "Unlimited budget requires exclusively local models");
  const coordinator = record(request.coordinator);
  ensure(coordinator.stagedPlanning === undefined || typeof coordinator.stagedPlanning === "boolean", "Invalid staged planning setting");
  const roles = record(coordinator.roles);
  const approvedCheckIds = list(coordinator.approvedCheckIds, 128).map(identifier);
  ensure(new Set(approvedCheckIds).size === approvedCheckIds.length, "Duplicate approved check ID");
  ensure(coordinator.criticTokenBudget === undefined || roles.critic !== undefined, "Critic budget requires a Critic role");
  const roleConfigs = {
    director: roleSettings(roles.director, models, "director"),
    worker: roleSettings(roles.worker, models, "worker"),
    judge: roleSettings(roles.judge, models, "judge"),
    ...(roles.critic === undefined ? {} : { critic: roleSettings(roles.critic, models, "critic") })
  };
  const defaultCriticBudget = totalTokens === null || !roleConfigs.critic ? undefined : Math.min(totalTokens, Math.max(roleConfigs.critic.reservationTokens, Math.floor(totalTokens / 4)));
  const criticLimit = coordinator.criticTokenBudget ?? defaultCriticBudget;
  const criticTokenBudget = roleConfigs.critic && criticLimit !== undefined ? integer(criticLimit, roleConfigs.critic.reservationTokens, totalTokens ?? FACTORY_MAX_TOKEN_LIMIT) : undefined;
  ensure((totalTokens === null || Object.values(roleConfigs).every(role => role.reservationTokens <= totalTokens)) &&
    (perTaskTokens === undefined || roleConfigs.worker.reservationTokens <= perTaskTokens && roleConfigs.judge.reservationTokens <= perTaskTokens), "Role reservation exceeds budget");
  return {
    name: str(request.name, 256), repositoryPath, baseRevision, objective: str(request.objective, 65536), autonomy: request.autonomy as FactoryAutonomy,
    documents, limits: { totalTokens, ...(perTaskTokens === undefined ? {} : { perTaskTokens }) },
    models, resourceGroups,
    coordinator: { approvedCheckIds, roles: roleConfigs, ...(criticTokenBudget === undefined ? {} : { criticTokenBudget }), maxPlanRepairs: integer(coordinator.maxPlanRepairs, 0, 3), ...(typeof coordinator.stagedPlanning === "boolean" ? { stagedPlanning: coordinator.stagedPlanning } : {}), ...(coordinator.maxParallelWorkers === undefined ? {} : { maxParallelWorkers: integer(coordinator.maxParallelWorkers, 1, 8) }) }
  };
}

export class FactoryRunCatalog {
  private readonly recovered = new Set<string>();

  constructor(
    private readonly store: FactorySqliteStore,
    private readonly storageRoot: string,
    private readonly documents: FactoryDocumentStore
  ) {}

  async create(value: unknown): Promise<FactoryRunView> {
    const request = parseFactoryCreateRequest(value);
    await this.documents.context(request.documents);
    const workspace = await FactoryGitWorkspace.create(request.repositoryPath, this.storageRoot, request.baseRevision);
    const id = randomUUID();
    const configuration: FactoryRunConfiguration = {
      workspaceRoot: workspace.root, models: request.models, resourceGroups: request.resourceGroups, coordinator: request.coordinator
    };
    this.store.create({
      id, name: request.name, repositoryPath: request.repositoryPath, baseRevision: request.baseRevision,
      objective: request.objective, autonomy: request.autonomy, documents: request.documents
    }, request.limits, configuration);
    this.recovered.add(id);
    return this.get(id);
  }

  get(id: string): FactoryRunView {
    const run = this.store.get(id);
    const config = this.store.configuration(id);
    const idleHeld = run.snapshot.tasks.some(task => task.status === "held" && task.candidateRevision) && !run.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)) && run.budget.reserved === 0 && run.budget.uncertain === 0 && !this.store.pendingIntegration(id);
    const idleAuto = run.snapshot.autoConfirmRequests === true && run.snapshot.autonomousAcceptance === true && !run.snapshot.tasks.some(task => ["running", "submitted", "review", "verified"].includes(task.status)) && !this.store.pendingIntegration(id) && (run.budget.reserved === 0 || (run.budget.uncertain > 0 && this.store.listReservations(id).every(reservation => reservation.state !== "open")));
    return {
      run,
      workers: factoryWorkers(run.snapshot),
      configuration: config ? { models: config.models, resourceGroups: config.resourceGroups, coordinator: config.coordinator } : null,
      recoveryRequired: !config || (!this.recovered.has(id) && !idleHeld && !idleAuto && (run.snapshot.phase === "running" || run.snapshot.phase === "paused" || run.budget.reserved > 0 || Boolean(this.store.pendingIntegration(id))))
    };
  }

  list(): FactoryRunSummary[] {
    return this.store.listIds().map(id => {
      const view = this.get(id);
      const { definition, phase, sequence } = view.run.snapshot;
      return { id, name: definition.name, repositoryPath: definition.repositoryPath, phase, sequence, recoveryRequired: view.recoveryRequired };
    });
  }

  async openWorkspace(id: string): Promise<FactoryGitWorkspace> {
    const view = this.get(id);
    ensure(!view.recoveryRequired, "Factory requires explicit host recovery");
    const config = this.store.configuration(id);
    ensure(config, "Factory configuration missing");
    const workspace = await FactoryGitWorkspace.reopen(config.workspaceRoot, this.storageRoot, view.run.snapshot.definition.baseRevision);
    ensure(await workspace.resultRevision() === this.store.expectedResultRevision(id), "Factory Git head requires reconciliation");
    this.recovered.add(id);
    return workspace;
  }

  async recover(id: string, expectedSequence: number): Promise<FactoryRunView> {
    const view = this.get(id);
    ensure(view.run.snapshot.sequence === expectedSequence, "Stale factory sequence");
    const workspace = await this.openReadWorkspace(id);
    const head = await workspace.resultRevision();
    const intent = this.store.pendingIntegration(id);
    if (intent) {
      ensure(head === intent.previousRevision || head === intent.event.revision, "Unexpected Git head; manual reconciliation required");
      this.store.reconcileIntegration(id, head);
    }
    ensure(head === this.store.expectedResultRevision(id), "Factory Git head requires reconciliation");
    const current = this.store.get(id);
    this.store.recoverInterrupted(id, current.snapshot.sequence, Date.now(), true);
    this.recovered.add(id);
    return this.get(id);
  }

  async exportResult(id: string, expectedSequence: number, destination: string): Promise<string> {
    const view = this.get(id);
    ensure(view.run.snapshot.sequence === expectedSequence, "Stale factory sequence");
    ensure(!this.store.pendingIntegration(id), "Pending integration requires reconciliation");
    const workspace = await this.openReadWorkspace(id);
    const source = await realpath(view.run.snapshot.definition.repositoryPath).catch(() => view.run.snapshot.definition.repositoryPath);
    const parent = await realpath(dirname(destination));
    const rel = relative(source, join(parent, basename(destination)));
    ensure(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel), "Export destination must be outside the source checkout");
    return workspace.exportResultBundle(destination, this.store.expectedResultRevision(id));
  }

  async delete(id: string, expectedSequence: number): Promise<string | undefined> {
    const view = this.get(id);
    const workspace = await this.openReadWorkspace(id);
    const source = await realpath(view.run.snapshot.definition.repositoryPath).catch(() => view.run.snapshot.definition.repositoryPath);
    const rel = relative(workspace.root, source);
    ensure(rel && (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)), "Source project overlaps factory storage");
    ensure(await workspace.resultRevision() === this.store.expectedResultRevision(id), "Factory Git head requires reconciliation");
    this.store.deleteRun(id, expectedSequence);
    this.recovered.delete(id);
    try { await rm(workspace.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch { return "Factory removed; private workspace cleanup failed: " + workspace.root; }
    return undefined;
  }

  private async openReadWorkspace(id: string): Promise<FactoryGitWorkspace> {
    const run = this.store.get(id);
    const config = this.store.configuration(id);
    ensure(config, "Factory configuration missing");
    return FactoryGitWorkspace.reopen(config.workspaceRoot, this.storageRoot, run.snapshot.definition.baseRevision);
  }

  async listChanges(id: string) {
    const candidates = this.store.submittedCandidates(id);
    if (!candidates.length) return [];
    const workspace = await this.openReadWorkspace(id);
    const result = [];
    for (const candidate of candidates) result.push(...await workspace.recordedChanges(candidate));
    return result;
  }

  async fileDiff(id: string, attemptId: string, path: string) {
    const candidate = this.store.submittedCandidates(id).find(item => item.attemptId === attemptId);
    ensure(candidate, "Unknown submitted attempt");
    return (await this.openReadWorkspace(id)).recordedDiff(candidate, path);
  }

  async readDocument(runId: string, documentId: string) {
    const document = this.store.get(runId).snapshot.definition.documents.find(item => item.id === documentId);
    ensure(document, "Unknown factory document");
    return this.documents.read(document);
  }
}
