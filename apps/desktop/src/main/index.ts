import type { AgentEvent, AttachedFile, AgentInteractionResponse, AgentSessionInfo, AgentSessionSearchHit, AgentSessionSnapshot, AgentSessionSummary, AgentStatus, BrowserHistoryEntry, BrowserState, ContextInspectorSnapshot, DesktopBootstrapState, DesktopRuntimeSettings, DesktopUiState, LocalModelCredentialStatus, LocalModelSelection, LoopGuardSettings, MemoryItem, RecentProject, TerminalEvent, TerminalSessionInfo, WorkspaceChange, WorkspaceCommitResult, WorkspaceDescriptor, WorkspaceDiff, WorkspaceEntry, WorkspaceFilePreview, WorkspaceFileSearchResult, WorkspaceGitStatus, WorkspaceTextSearchResult } from "@kripl/core";
import { JsonDesktopStateStore } from "@kripl/app-state";
import { InspectableContextRuntime } from "@kripl/context-runtime";
import { LocalOpenAIProvider } from "@kripl/local-openai-provider";
import { effectivePermissionPolicy, parsePermissionPolicy, resolvePermissionEffect } from "@kripl/permissions";
import {
  normalizePiSessionMessages,
  PiAgentRuntime,
  PiFactoryAgentHost,
  PiSessionCatalog
} from "@kripl/pi-adapter";
import { PtyTerminalRuntime } from "@kripl/terminal";
import { LocalWorkspaceRuntime } from "@kripl/workspace";
import { app, BrowserWindow, crashReporter, dialog, ipcMain, nativeImage, powerSaveBlocker, safeStorage, screen, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserRuntime } from "./browser-runtime.js";
import { ToolBridgeServer } from "./tool-bridge.js";
import { LocalModelCredentialStore, localModelConnectionKey, parseLocalModelConnection } from "./local-model-credentials.js";
import { generateLocalSessionTitle as generateSessionTitle, resolveLocalModel, type ConnectedLocalModel } from "./local-model-requests.js";
import { AgentOperationQueue } from "./agent-operation-queue.js";
import { FactoryDesktopService } from "./factory-ipc.js";

const currentDir = dirname(fileURLToPath(import.meta.url));

// KRIPL_USER_DATA lets developers run an isolated instance (own profile,
// own Pi sessions) next to the installed one. Must be set before any
// userData access, including the crash reporter below.
if (process.env.KRIPL_USER_DATA && isAbsolute(process.env.KRIPL_USER_DATA)) {
  app.setPath("userData", process.env.KRIPL_USER_DATA);
}

// Write minidumps for renderer/GPU crashes to <userData>/Crashpad so a
// field crash can be analyzed instead of guessed at. No upload: local only.
crashReporter.start({ uploadToServer: false, productName: "Kripl Studio" });

// Append one diagnostics line from the main process (agent lifecycle, IPC
// timings). Renderer lines arrive via kripl:diag-log into the same file.
function diagMain(line: string): void {
  appendFile(
    join(app.getPath("userData"), "diagnostics.log"),
    `[${new Date().toISOString()}] [main] ${line}\n`
  ).catch(() => undefined);
}

const IPC = {
  factoryList: "kripl:factory-list",
  factoryGet: "kripl:factory-get",
  factoryBase: "kripl:factory-base",
  factoryCreate: "kripl:factory-create",
  factoryPickDocuments: "kripl:factory-pick-documents",
  factoryReadDocument: "kripl:factory-read-document",
  factoryCommand: "kripl:factory-command",
  factoryChanges: "kripl:factory-changes",
  factoryFileDiff: "kripl:factory-file-diff",
  factoryControl: "kripl:factory-control",
  factoryInteraction: "kripl:factory-interaction",
  factoryPickCheck: "kripl:factory-pick-check",
  appInfo: "kripl:app-info",
  pickWorkspace: "kripl:pick-workspace",
  desktopBootstrap: "kripl:desktop-bootstrap",
  openRecentProject: "kripl:open-recent-project",
  trayMenuAction: "kripl:tray-menu-action",
  rendererError: "kripl:renderer-error",
  forgetRecentProject: "kripl:forget-recent-project",
  saveDesktopUi: "kripl:save-desktop-ui",
  saveRuntimeSettings: "kripl:save-runtime-settings",
  applyLoopGuardSettings: "kripl:apply-loop-guard-settings",
  contextGetSnapshot: "kripl:context-get-snapshot",
  contextRetrieveMemory: "kripl:context-retrieve-memory",
  contextSnapshot: "kripl:context-snapshot",
  workspaceList: "kripl:workspace-list",
  workspaceReadFile: "kripl:workspace-read-file",
  workspaceWriteFile: "kripl:workspace-write-file",
  workspaceSearchFiles: "kripl:workspace-search-files",
  workspaceSearchText: "kripl:workspace-search-text",
  workspaceChanges: "kripl:workspace-changes",
  workspaceDiff: "kripl:workspace-diff",
  workspaceStage: "kripl:workspace-stage",
  workspaceUnstage: "kripl:workspace-unstage",
  workspaceRevert: "kripl:workspace-revert",
  workspaceGitStatus: "kripl:workspace-git-status",
  workspaceCommit: "kripl:workspace-commit",
  probeLocalModels: "kripl:probe-local-models",
  localModelCredentialStatus: "kripl:local-model-credential-status",
  localModelApiKey: "kripl:local-model-api-key",
  diagLog: "kripl:diag-log",
  agentSessions: "kripl:agent-sessions",
  agentStart: "kripl:agent-start",
  agentAttach: "kripl:agent-attach",
  agentDeleteSession: "kripl:agent-delete-session",
  agentLiveSessions: "kripl:agent-live-sessions",
  agentLiveChanged: "kripl:agent-live-changed",
  agentSessionInfo: "kripl:agent-session-info",
  agentSessionSnapshot: "kripl:agent-session-snapshot",
  agentExportSession: "kripl:agent-export-session",
  agentSearchSessions: "kripl:agent-search-sessions",
  agentSend: "kripl:agent-send",
  pickAttachFiles: "kripl:pick-attach-files",
  agentAttachFiles: "kripl:agent-attach-files",
  pasteAgentFiles: "kripl:paste-agent-files",
  attachPreview: "kripl:attach-preview",
  agentAbort: "kripl:agent-abort",
  agentStop: "kripl:agent-stop",
  agentRespondInteraction: "kripl:agent-respond-interaction",
  agentEvent: "kripl:agent-event",
  browserGetState: "kripl:browser-get-state",
  browserSetVisible: "kripl:browser-set-visible",
  browserState: "kripl:browser-state",
  browserGetHistory: "kripl:browser-get-history",
  browserNavigate: "kripl:browser-navigate",
  browserHistory: "kripl:browser-history",
  agentRenameSession: "kripl:agent-rename-session",
  agentSessionsChanged: "kripl:agent-sessions-changed",
  terminalGetState: "kripl:terminal-get-state",
  terminalStart: "kripl:terminal-start",
  terminalWrite: "kripl:terminal-write",
  terminalResize: "kripl:terminal-resize",
  terminalKill: "kripl:terminal-kill",
  terminalPanelVisible: "kripl:terminal-panel-visible",
  terminalEvent: "kripl:terminal-event"
} as const;

interface AgentStartRequest extends LocalModelSelection {
  sessionPath?: string;
}

interface ActiveLocalModel extends ConnectedLocalModel {
  credentialsChanged?: boolean;
}

interface ActionResult {
  ok: boolean;
  error?: string;
}

let activeAgent: PiAgentRuntime | undefined;
let activeAgentUnsubscribe: (() => void) | undefined;
let activeAgentStatus: AgentStatus = "idle";
let activeAgentModel: ActiveLocalModel | undefined;
// Workspace the active agent runs in (for live-project indicators).
let activeAgentWorkspace: string | undefined;

// Parked agents keep running in the background while the user works with a
// different chat or project. Keyed by runtime id.
interface BackgroundAgentSlot {
  agent: PiAgentRuntime;
  model?: ActiveLocalModel;
  // Workspace the run belongs to (may differ after a project switch).
  workspacePath?: string;
  status: AgentStatus;
  unsubscribe: () => void;
}
const backgroundAgents = new Map<number, BackgroundAgentSlot>();

// Stable id per runtime so the renderer can ignore events from other agents.
let nextAgentId = 1;
const agentIds = new Map<PiAgentRuntime, number>();
const agentDirectories = new WeakMap<PiAgentRuntime, string>();
const agentOperations = new AgentOperationQueue();
let factoryInferenceBusy = false;
let factoryInferenceQuarantined = false;
let titleInferenceCount = 0;
const ordinaryTurns = new Set<PiAgentRuntime>();
const disposingAgents = new Set<PiAgentRuntime>();

function factoryInferenceUnavailable(): boolean {
  return factoryInferenceBusy || factoryInferenceQuarantined;
}

async function withFactoryInference<T>(operation: () => Promise<T>, keepAwake = false): Promise<T> {
  await agentOperations.run(async () => {
    const statusBusy = (status: AgentStatus) => status !== "ready" && status !== "idle" && status !== "stopped";
    if (factoryInferenceUnavailable() || isQuitting || titleInferenceCount || ordinaryTurns.size || disposingAgents.size ||
        (activeAgent && statusBusy(activeAgentStatus)) || [...backgroundAgents.values()].some(slot => statusBusy(slot.status))) {
      throw new Error("Inference is busy or requires reconciliation. Finish existing Agent work first.");
    }
    factoryInferenceBusy = true;
  });
  let blocker: number | undefined;
  try {
    if (keepAwake) blocker = powerSaveBlocker.start("prevent-app-suspension");
    return await operation();
  } finally {
    try { if (blocker !== undefined) powerSaveBlocker.stop(blocker); } finally { factoryInferenceBusy = false; }
  }
}
function agentIdOf(agent: PiAgentRuntime): number {
  let id = agentIds.get(agent);
  if (id === undefined) {
    id = nextAgentId++;
    agentIds.set(agent, id);
  }
  return id;
}

async function liveSessionFile(agent: PiAgentRuntime): Promise<string | null> {
  try {
    const info = await agent.getSessionInfo();
    return info.sessionFile ?? null;
  } catch {
    return null;
  }
}
let browserRuntime: BrowserRuntime | undefined;
let toolBridgeServer: ToolBridgeServer | undefined;
let browserUnsubscribe: (() => void) | undefined;
let terminalUnsubscribe: (() => void) | undefined;
let contextUnsubscribe: (() => void) | undefined;
let lastBrowserContextKey = "";
const contextRuntime = new InspectableContextRuntime({ maxEvents: 120 });
const workspaceRuntime = new LocalWorkspaceRuntime();
const terminalRuntime = new PtyTerminalRuntime();
let desktopStateStore: JsonDesktopStateStore | undefined;
let localModelCredentials: LocalModelCredentialStore | undefined;
let factoryService: Promise<FactoryDesktopService> | undefined;

function requireFactoryService(): Promise<FactoryDesktopService> {
  return factoryService ??= FactoryDesktopService.open({
    storageRoot: join(app.getPath("userData"), "factory"),
    isKnownProject: path => workspaceRuntime.descriptor()?.path === path || requireDesktopStateStore().snapshot().recentProjects.some(project => project.path === path),
    pickCheckExecutable: async () => {
      const result = await dialog.showOpenDialog({ title: "Select a verification executable", properties: ["openFile"], ...(process.platform === "win32" ? { filters: [{ name: "Executables", extensions: ["exe"] }] } : {}) });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    approveDelete: async name => {
      const result = await dialog.showMessageBox({ type: "warning", title: "Delete fabric", message: "Delete " + name + "?", detail: "This permanently removes the fabric journal, candidates and private result repository. The original project is not changed. Export any needed results first.", buttons: ["Cancel", "Delete"], defaultId: 0, cancelId: 0, noLink: true });
      return result.response === 1;
    },
    approveCheck: async (check, repositoryPath) => {
      const result = await dialog.showMessageBox({
        type: "warning", title: "Approve factory verification command", message: check.description,
        detail: "Project: " + repositoryPath + "\nExecutable: " + check.executable + "\nArguments: " + JSON.stringify(check.args) + "\nTimeout: " + check.timeoutMs / 1000 + " s\n\nThis executes project code on the local computer, not in an OS sandbox. Only approve trusted checks. " + (check.criticOnly ? "The Critic may run this command on disposable product snapshots." : "The command may run automatically on candidate and integration snapshots, including Critic review.") + (check.acceptsCriticInput ? "\nThe Critic may generate adversarial data on stdin. Approve only a trusted test driver that treats stdin as data, not code, and uses disposable resources." : ""),
        buttons: ["Cancel", "Approve command"], defaultId: 0, cancelId: 0, noLink: true
      });
      return result.response === 1;
    },
    execution: {
      checkExecutionAllowed: () => {
        const policy = requireDesktopStateStore().snapshot().runtime.permissions;
        return resolvePermissionEffect(policy, "shell.safe") !== "deny" && resolvePermissionEffect(policy, "shell.dangerous") !== "deny";
      },
      probeModel: async model => {
        await resolveLocalModel(model.connection, model.connection.modelId, requireLocalModelCredentials());
        return true;
      },
      createHost: (runId, autoConfirmRequests) => new PiFactoryAgentHost({
        autoConfirmRequests,
        storageRoot: join(app.getPath("userData"), "factory", "sessions", runId),
        permissionPolicy: requireDesktopStateStore().snapshot().runtime.permissions,
        resolveApiKey: connection => requireLocalModelCredentials().get(connection)
      }),
      withInference: withFactoryInference,
      onUnconfirmedTermination: () => { factoryInferenceQuarantined = true; }
    },
    pickDocuments: async () => {
      const result = await dialog.showOpenDialog({ title: "Attach factory documents", properties: ["openFile", "multiSelections"], filters: [{ name: "Text documents", extensions: ["txt", "md", "json", "jsonl", "yaml", "yml", "toml", "csv", "tsv", "xml", "ini", "log", "py", "ts", "tsx", "js", "jsx", "c", "h", "cpp", "rs", "go", "java", "sql"] }] });
      return result.canceled ? [] : result.filePaths;
    }
  }).catch(error => { factoryService = undefined; throw error; });
}

function requireLocalModelCredentials(): LocalModelCredentialStore {
  return localModelCredentials ??= new LocalModelCredentialStore(
    join(app.getPath("userData"), "local-model-credentials.json"),
    {
      available: async () => {
        if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
        return process.platform !== "linux" || (
          safeStorage.isEncryptionAvailable() &&
          ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(safeStorage.getSelectedStorageBackend())
        );
      },
      encrypt: (value) => safeStorage.encryptStringAsync(value),
      decrypt: async (value) => (await safeStorage.decryptStringAsync(value)).result
    }
  );
}

function agentConnectionDetails(model: ActiveLocalModel | undefined): {
  model?: LocalModelSelection;
  credentialsChanged?: boolean;
} {
  return model ? {
    model: { server: model.server, endpoint: model.endpoint, modelId: model.modelId },
    credentialsChanged: model.credentialsChanged === true
  } : {};
}

async function disposeAgentRuntime(agent: PiAgentRuntime): Promise<void> {
  disposingAgents.add(agent);
  try {
    await agent.dispose();
    ordinaryTurns.delete(agent);
  } finally {
    disposingAgents.delete(agent);
  }
  const directory = agentDirectories.get(agent);
  if (directory) {
    agentDirectories.delete(agent);
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}


function emptyBrowserState(): BrowserState {
  return {
    visible: false,
    loading: false,
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false
  };
}

function actionError(error: unknown): ActionResult {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error)
  };
}

function recordWorkspaceOpened(workspace: WorkspaceDescriptor): void {
  void contextRuntime.record({
    type: "workspace.opened",
    path: workspace.path,
    name: workspace.name,
    gitRepository: workspace.gitRepository
  });
}

function recordBrowserState(state: BrowserState): void {
  const key = [state.visible, state.url, state.title].join("|");
  if (key === lastBrowserContextKey) return;
  lastBrowserContextKey = key;
  void contextRuntime.record({
    type: "browser.state",
    visible: state.visible,
    loading: state.loading,
    url: state.url,
    title: state.title
  });
}

function initializeContextForwarding(window: BrowserWindow): void {
  contextUnsubscribe?.();
  contextUnsubscribe = contextRuntime.subscribe((snapshot) => {
    if (!window.webContents.isDestroyed()) {
      window.webContents.send(IPC.contextSnapshot, snapshot);
    }
  });
}

function requireDesktopStateStore(): JsonDesktopStateStore {
  if (!desktopStateStore) throw new Error("Desktop state store is not initialized.");
  return desktopStateStore;
}

function piSessionDir(): string {
  return join(app.getPath("userData"), "pi-sessions");
}

function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function validatedSessionPath(
  workspacePath: string,
  requestedPath: string | undefined
): Promise<string | undefined> {
  if (!requestedPath) return undefined;
  if (requestedPath.length > 32_768) throw new Error("Session path is too long.");

  const requestedKey = pathKey(requestedPath);
  const sessions = await listWorkspaceSessions(workspacePath);
  const matched = sessions.find((session) => pathKey(session.path) === requestedKey);
  if (!matched) {
    throw new Error("Selected Pi session does not belong to the active workspace.");
  }
  return matched.path;
}

/** Which agents are alive right now (active + parked in the background). */
async function listLiveAgents(): Promise<
  Array<{ sessionPath?: string; workspacePath?: string; running: boolean }>
> {
  const entries: Array<{
    agent: PiAgentRuntime;
    status: AgentStatus;
    workspacePath?: string;
  }> = [];
  if (activeAgent) {
    entries.push({
      agent: activeAgent,
      status: activeAgentStatus,
      ...(activeAgentWorkspace ? { workspacePath: activeAgentWorkspace } : {})
    });
  }
  for (const slot of backgroundAgents.values()) {
    entries.push({
      agent: slot.agent,
      status: slot.status,
      ...(slot.workspacePath ? { workspacePath: slot.workspacePath } : {})
    });
  }

  const live: Array<{ sessionPath?: string; workspacePath?: string; running: boolean }> = [];
  for (const entry of entries) {
    const running = entry.status === "running" || entry.status === "stopping";
    if (!running) continue;
    const file = await liveSessionFile(entry.agent);
    live.push({
      ...(file ? { sessionPath: file } : {}),
      ...(entry.workspacePath ? { workspacePath: entry.workspacePath } : {}),
      running
    });
  }
  return live;
}

function broadcastLiveAgents(): void {
  void listLiveAgents()
    .then((live) => broadcastToWindow(IPC.agentLiveChanged, live))
    .catch(() => {});
}

function broadcastToWindow(channel: string, payload: unknown): void {
  const window = BrowserWindow.getAllWindows()[0];
  if (window && !window.webContents.isDestroyed()) {
    window.webContents.send(channel, payload);
  }
}

// --- Browser usage history (persisted, best-effort) -------------------------

function browserHistoryPath(): string {
  return join(app.getPath("userData"), "browser-history.json");
}

async function loadBrowserHistory(): Promise<BrowserHistoryEntry[]> {
  try {
    const parsed = JSON.parse(await readFile(browserHistoryPath(), "utf8")) as {
      version?: unknown;
      entries?: unknown;
    };
    if (!Array.isArray(parsed.entries)) return [];
    return (parsed.entries as Array<Record<string, unknown>>)
      .filter(
        (item) =>
          item && typeof item.url === "string" && typeof item.at === "number"
      )
      .map((item) => ({
        url: item.url as string,
        title: typeof item.title === "string" ? item.title : "",
        at: item.at as number
      }))
      .slice(0, 10);
  } catch {
    return [];
  }
}

let lastRecordedBrowserUrl = "";

async function recordBrowserUsage(state: BrowserState): Promise<void> {
  if (!state.url || state.url === "about:blank" || state.url === lastRecordedBrowserUrl) return;
  lastRecordedBrowserUrl = state.url;
  const entries = await loadBrowserHistory();
  const next = [
    { url: state.url, title: state.title, at: Date.now() },
    ...entries.filter((entry) => entry.url !== state.url)
  ].slice(0, 10);
  try {
    await writeFile(browserHistoryPath(), JSON.stringify({ version: 1, entries: next }), "utf8");
  } catch {
    // History is best-effort and must not break the browser.
  }
  broadcastToWindow(IPC.browserHistory, next);
}

// --- Session names (sidecar store; Pi's own name wins when present) --------

function sessionNamesPath(): string {
  return join(app.getPath("userData"), "session-names.json");
}

async function loadSessionNames(): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(sessionNamesPath(), "utf8")) as { names?: unknown };
    if (!parsed.names || typeof parsed.names !== "object" || Array.isArray(parsed.names)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.names as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) result[key] = value.trim();
    }
    return result;
  } catch {
    return {};
  }
}

async function saveSessionNames(names: Record<string, string>): Promise<void> {
  await writeFile(sessionNamesPath(), JSON.stringify({ version: 1, names }), "utf8");
}

let sessionCatalog: PiSessionCatalog | undefined;

async function listWorkspaceSessions(workspacePath: string): Promise<AgentSessionSummary[]> {
  const [sessions, names] = await Promise.all([
    (sessionCatalog ??= new PiSessionCatalog(piSessionDir())).list(workspacePath),
    loadSessionNames()
  ]);
  return sessions.map((session) => {
    const custom = names[pathKey(session.path)];
    return custom ? { ...session, name: custom } : session;
  });
}

const namingAgents = new WeakSet<PiAgentRuntime>();

async function autoNameActiveSession(): Promise<void> {
  const agent = activeAgent;
  const model = activeAgentModel;
  if (!agent || !model || namingAgents.has(agent)) return;

  // Several tool turns can finish before the title request has returned.
  namingAgents.add(agent);
  try {
    const info = await agent.getSessionInfo();
    const sessionFile = info.sessionFile;
    if (!sessionFile) return;

    const names = await loadSessionNames();
    if (names[pathKey(sessionFile)]) return; // already named (custom or auto)

    const snapshot = await agent.getSessionSnapshot();
    const firstUser = snapshot.messages.find((message) => message.role === "user");
    const text = firstUser?.text ?? "";
    if (!text.trim()) return;

    if (factoryInferenceUnavailable()) return;
    titleInferenceCount++;
    let title: string | undefined;
    try {
      title = await generateSessionTitle(model, text);
    } finally {
      titleInferenceCount--;
    }
    if (!title) return;

    names[pathKey(sessionFile)] = title;
    await saveSessionNames(names).catch(() => {});
    try {
      await agent.setSessionName?.(title);
    } catch {
      // Pi sync is best-effort; the sidecar store already has the name.
    }
    broadcastToWindow(IPC.agentSessionsChanged, undefined);
  } catch {
    // Auto-naming must never break the agent run.
  } finally {
    namingAgents.delete(agent);
  }
}

async function rememberActiveAgentSession(): Promise<void> {
  const agent = activeAgent;
  const workspace = workspaceRuntime.descriptor();
  if (!agent || !workspace) return;

  try {
    const session = await agent.getSessionInfo();
    if (!session.sessionFile) return;
    const info = await stat(session.sessionFile);
    if (!info.isFile()) return;
    await requireDesktopStateStore().rememberSession(workspace.path, session.sessionFile);
  } catch {
    // Session persistence is best-effort and must not break agent execution.
  }
}

function isDesktopUiState(value: unknown): value is DesktopUiState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!record.workspaceView || typeof record.workspaceView !== "object" || Array.isArray(record.workspaceView)) {
    return false;
  }
  if (!Array.isArray(record.expandedDirectories)) return false;
  const view = record.workspaceView as Record<string, unknown>;
  if (view.type !== "agent" && view.type !== "file" && view.type !== "diff") return false;
  if ((view.type === "file" || view.type === "diff") && typeof view.path !== "string") return false;
  return record.expandedDirectories.every((item) => typeof item === "string");
}

function parseLoopGuardSettings(value: unknown): LoopGuardSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Loop guard settings must be an object.");
  }
  const record = value as Record<string, unknown>;

  const int = (key: string, min: number): number | undefined => {
    const raw = record[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min) {
      throw new Error(`Invalid loop guard setting: ${key}.`);
    }
    return raw;
  };

  const enabled = record.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new Error("Invalid loop guard setting: enabled.");
  }
  const hardBreak = record.hardBreak;
  if (hardBreak !== undefined && typeof hardBreak !== "boolean") {
    throw new Error("Invalid loop guard setting: hardBreak.");
  }
  const semanticThreshold = record.semanticThreshold;
  if (semanticThreshold !== undefined &&
      (typeof semanticThreshold !== "number" || !Number.isFinite(semanticThreshold) ||
       semanticThreshold < 0 || semanticThreshold > 1)) {
    throw new Error("Invalid loop guard setting: semanticThreshold.");
  }

  const textualRepeats = int("textualRepeats", 1);
  const textualPeriodMax = int("textualPeriodMax", 1);
  const textualNgramSize = int("textualNgramSize", 2);
  const textualNgramRepeats = int("textualNgramRepeats", 1);
  const semanticMinTokens = int("semanticMinTokens", 1);
  const agenticRepeatThreshold = int("agenticRepeatThreshold", 1);

  const settings: LoopGuardSettings = {
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(typeof hardBreak === "boolean" ? { hardBreak } : {}),
    ...(textualRepeats !== undefined ? { textualRepeats } : {}),
    ...(textualPeriodMax !== undefined ? { textualPeriodMax } : {}),
    ...(textualNgramSize !== undefined ? { textualNgramSize } : {}),
    ...(textualNgramRepeats !== undefined ? { textualNgramRepeats } : {}),
    ...(typeof semanticThreshold === "number" ? { semanticThreshold } : {}),
    ...(semanticMinTokens !== undefined ? { semanticMinTokens } : {}),
    ...(agenticRepeatThreshold !== undefined ? { agenticRepeatThreshold } : {})
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function parseDesktopRuntimeSettings(value: unknown): DesktopRuntimeSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Runtime settings must be an object.");
  }

  const record = value as Record<string, unknown>;
  if (
    record.networkMode !== "online" &&
    record.networkMode !== "restricted" &&
    record.networkMode !== "offline"
  ) {
    throw new Error("Invalid network mode.");
  }
  if (record.modelRouting !== "local-only") {
    throw new Error("Only local model routing is currently supported.");
  }

  const tuning = record.modelTuning as Record<string, unknown> | undefined;
  if (
    tuning &&
    typeof tuning === "object" &&
    !Array.isArray(tuning) &&
    ((tuning.systemPrompt !== undefined && (typeof tuning.systemPrompt !== "string" || tuning.systemPrompt.length > 65_536)) ||
      (tuning.temperature !== undefined &&
        (typeof tuning.temperature !== "number" ||
          !Number.isFinite(tuning.temperature) ||
          tuning.temperature < 0 ||
          tuning.temperature > 2)))
  ) {
    throw new Error("Invalid model tuning settings.");
  }

  const systemPrompt =
    tuning && typeof tuning.systemPrompt === "string" && tuning.systemPrompt.trim()
      ? tuning.systemPrompt
      : undefined;
  const temperature =
    tuning && typeof tuning.temperature === "number" && Number.isFinite(tuning.temperature)
      ? Math.round(tuning.temperature * 100) / 100
      : undefined;

  const loopGuard = parseLoopGuardSettings(record.loopGuard);

  return {
    networkMode: record.networkMode,
    modelRouting: "local-only",
    permissions: parsePermissionPolicy(record.permissions),
    ...(systemPrompt !== undefined || temperature !== undefined
      ? { modelTuning: { ...(systemPrompt !== undefined ? { systemPrompt } : {}), ...(temperature !== undefined ? { temperature } : {}) } }
      : {}),
    ...(loopGuard !== undefined ? { loopGuard } : {})
  };
}

async function openWorkspacePath(
  path: string,
  options: { resetUi: boolean; remember: boolean }
): Promise<WorkspaceDescriptor> {
  const info = await stat(path);
  if (!info.isDirectory()) {
    throw new Error("Workspace path is not a directory.");
  }

  // A running agent keeps working in the background after a project switch.
  parkActiveAgentInBackground();
  await terminalRuntime.kill();

  const descriptor = await workspaceRuntime.open(path);
  const store = requireDesktopStateStore();

  if (options.remember) {
    await store.rememberWorkspace(descriptor);
  }
  if (options.resetUi) {
    await store.setUiState({
      workspaceView: { type: "agent" },
      expandedDirectories: []
    });
  }

  recordWorkspaceOpened(descriptor);
  return descriptor;
}

async function restoreLastWorkspace(): Promise<void> {
  const store = requireDesktopStateStore();
  const state = await store.load();
  if (!state.lastWorkspacePath) return;

  try {
    const descriptor = await workspaceRuntime.open(state.lastWorkspacePath);
    recordWorkspaceOpened(descriptor);
  } catch {
    await store.clearLastWorkspace();
  }
}

function isAgentStartRequest(value: unknown): value is AgentStartRequest {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.endpoint === "string" &&
    record.endpoint.length > 0 &&
    record.endpoint.length <= 2_048 &&
    (record.server === undefined || record.server === "lm-studio" || record.server === "unsloth") &&
    typeof record.modelId === "string" &&
    record.modelId.length > 0 &&
    record.modelId.length <= 512 &&
    (record.sessionPath === undefined ||
      (typeof record.sessionPath === "string" &&
        record.sessionPath.length > 0 &&
        record.sessionPath.length <= 32_768))
  );
}

async function disposeActiveAgent(): Promise<void> {
  const agent = activeAgent;
  if (agent) {
    await rememberActiveAgentSession();
  }
  activeAgent = undefined;
  activeAgentModel = undefined;
  activeAgentWorkspace = undefined;
  activeAgentUnsubscribe?.();
  activeAgentUnsubscribe = undefined;
  activeAgentStatus = "stopped";

  if (agent) {
    agentIds.delete(agent);
    await disposeAgentRuntime(agent);
  }
  broadcastLiveAgents();
}

function disposeBackgroundAgent(id: number): void {
  const slot = backgroundAgents.get(id);
  if (!slot) return;
  backgroundAgents.delete(id);
  slot.unsubscribe();
  agentIds.delete(slot.agent);
  void disposeAgentRuntime(slot.agent).catch(() => {});
  broadcastLiveAgents();
}

function disposeAllAgents(): Promise<void> {
  for (const id of [...backgroundAgents.keys()]) disposeBackgroundAgent(id);
  return disposeActiveAgent();
}

function forwardAgentEvent(
  target: Electron.WebContents | null,
  event: AgentEvent,
  agentId?: number
): void {
  void contextRuntime.record(event);
  if (event.type === "agent.status" && (event.status === "ready" || event.status === "stopped")) {
    for (const agent of ordinaryTurns) {
      if (agentIds.get(agent) === agentId) ordinaryTurns.delete(agent);
    }
  }

  // Parked runtimes have their own status handler. Their events may be
  // forwarded to the renderer, but must not change the foreground status.
  const isActiveEvent = agentId === undefined ||
    (activeAgent !== undefined && agentIds.get(activeAgent) === agentId);
  if (event.type === "agent.status" && isActiveEvent) {
    const previous = activeAgentStatus;
    activeAgentStatus = event.status;
    if (event.status === "ready") {
      void rememberActiveAgentSession();
    }
    if (previous !== event.status) broadcastLiveAgents();
  }

  if (event.type === "agent.raw" || !target || target.isDestroyed()) return;
  // Tag with the runtime id so the renderer can drop background-agent events.
  target.send(IPC.agentEvent, agentId !== undefined ? { ...event, agentId } : event);
}

/** Park the active agent so it keeps running while another chat is open. */
function parkActiveAgentInBackground(): void {
  const agent = activeAgent;
  if (!agent) return;
  const id = agentIdOf(agent);
  backgroundAgents.delete(id); // re-park replaces a stale slot
  void rememberActiveAgentSession();
  activeAgentUnsubscribe?.();
  activeAgentUnsubscribe = undefined;
  const parkedWorkspace = workspaceRuntime.descriptor();
  const slot: BackgroundAgentSlot = {
    agent,
    ...(activeAgentModel ? { model: activeAgentModel } : {}),
    ...(parkedWorkspace?.path ? { workspacePath: parkedWorkspace.path } : {}),
    status: activeAgentStatus,
    unsubscribe: () => {}
  };
  slot.unsubscribe = agent.subscribe((event) => {
    if (event.type === "agent.status") {
      const previous = slot.status;
      slot.status = event.status;
      if (event.status === "ready" || event.status === "stopped") {
        void rememberBackgroundSession(slot);
        broadcastToWindow(IPC.agentSessionsChanged, undefined);
      }
      if (previous !== event.status) broadcastLiveAgents();
    }
    forwardAgentEvent(eventSender(), event, id);
  });
  backgroundAgents.set(id, slot);

  activeAgent = undefined;
  activeAgentModel = undefined;
  activeAgentWorkspace = undefined;
  activeAgentStatus = "idle";
}

async function rememberBackgroundSession(slot: BackgroundAgentSlot): Promise<void> {
  const workspacePath = slot.workspacePath ?? workspaceRuntime.descriptor()?.path;
  if (!workspacePath) return;
  try {
    const file = await liveSessionFile(slot.agent);
    if (!file) return;
    const info = await stat(file);
    if (!info.isFile()) return;
    await requireDesktopStateStore().rememberSession(workspacePath, file);
  } catch {
    // Best-effort; must not break the background run.
  }
}

/** Promote a parked agent back to active. Returns false when unknown. */
function promoteBackgroundAgent(id: number): boolean {
  const slot = backgroundAgents.get(id);
  if (!slot) return false;
  if (activeAgent && agentIdOf(activeAgent) !== id) {
    parkActiveAgentInBackground();
  }
  backgroundAgents.delete(id);
  slot.unsubscribe();

  activeAgent = slot.agent;
  if (slot.model) activeAgentModel = slot.model;
  activeAgentWorkspace = slot.workspacePath;
  activeAgentStatus = slot.status === "stopped" ? "ready" : slot.status;
  activeAgentUnsubscribe?.();
  activeAgentUnsubscribe = slot.agent.subscribe((event) => {
    forwardAgentEvent(eventSender(), event, id);
    if (event.type === "agent.turn" && event.phase === "completed") {
      void autoNameActiveSession();
    }
  });
  broadcastLiveAgents();
  return true;
}

function eventSender(): Electron.WebContents | null {
  const window = BrowserWindow.getAllWindows()[0];
  if (window && !window.webContents.isDestroyed()) return window.webContents;
  return null;
}

function initializeTerminalForwarding(window: BrowserWindow): void {
  terminalUnsubscribe?.();
  terminalUnsubscribe = terminalRuntime.subscribe((event: TerminalEvent) => {
    if (event.type === "terminal.exit") {
      const current = terminalRuntime.state();
      void contextRuntime.record({
        type: "terminal.session",
        status: "exited",
        ...(current?.cwd ? { cwd: current.cwd } : {}),
        ...(current?.shell ? { shell: current.shell } : {}),
        exitCode: event.exitCode
      });
    }

    if (!window.webContents.isDestroyed()) {
      window.webContents.send(IPC.terminalEvent, event);
    }
  });
}

async function initializeBrowserRuntime(window: BrowserWindow): Promise<void> {
  browserUnsubscribe?.();
  browserUnsubscribe = undefined;

  browserRuntime?.dispose();
  browserRuntime = undefined;

  if (toolBridgeServer) {
    await toolBridgeServer.dispose();
    toolBridgeServer = undefined;
  }

  const runtime = new BrowserRuntime(window);
  runtime.setNetworkMode(requireDesktopStateStore().snapshot().runtime.networkMode);
  const bridge = new ToolBridgeServer(runtime);
  await bridge.start();

  browserRuntime = runtime;
  toolBridgeServer = bridge;
  browserUnsubscribe = runtime.subscribe((state) => {
    recordBrowserState(state);
    void recordBrowserUsage(state);
    if (!window.webContents.isDestroyed()) {
      window.webContents.send(IPC.browserState, state);
    }
  });
}

// GitHub Releases feed for the packaged app (dev builds skip updates).
function initializeAutoUpdates(): void {
  if (!app.isPackaged) return;
  try {
    autoUpdater.autoDownload = true;
    autoUpdater.on("error", (error) => {
      console.warn("[updater]", error);
    });
    autoUpdater.on("update-downloaded", () => {
      const choice = dialog.showMessageBoxSync({
        type: "info",
        title: "Kripl Studio",
        message: "A new version of Kripl Studio is ready to install.",
        detail: "Restart now to apply the update?",
        buttons: ["Restart", "Later"],
        defaultId: 0,
        cancelId: 1
      });
      if (choice === 0) autoUpdater.quitAndInstall();
    });
    void autoUpdater.checkForUpdates();
  } catch (error) {
    console.warn("[updater] init failed:", error);
  }
}

// Closing the window hides it to the tray; only an explicit quit destroys it.
let isQuitting = false;
let tray: Tray | null = null;

function showMainWindow(): void {
  const existing = BrowserWindow.getAllWindows()[0];
  if (existing) {
    if (!existing.isVisible()) existing.show();
    existing.focus();
    return;
  }
  const nextWindow = createWindow();
  registerWindowControls(nextWindow);
  void initializeBrowserRuntime(nextWindow);
  initializeTerminalForwarding(nextWindow);
  initializeContextForwarding(nextWindow);
}

// The native Win32 context menu cannot be themed, so the tray action menu
// is a small frameless renderer window styled like the rest of the app.
let trayMenuWindow: BrowserWindow | null = null;

function showTrayMenu(x: number, y: number): void {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    trayMenuWindow.close();
    trayMenuWindow = null;
  }

  const width = 190;
  const height = 100;
  const display = screen.getDisplayNearestPoint({ x, y });
  const area = display.workArea;
  const menuX = Math.min(Math.max(area.x + 4, x - width + 8), area.x + area.width - width - 4);
  const menuY = Math.min(y + 6, area.y + area.height - height - 4);

  const win = new BrowserWindow({
    width,
    height,
    x: menuX,
    y: menuY,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: join(currentDir, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  trayMenuWindow = win;

  if (process.env.ELECTRON_RENDERER_URL) {
    const separator = process.env.ELECTRON_RENDERER_URL.includes("?") ? "&" : "?";
    void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${separator}tray-menu=1`);
  } else {
    void win.loadFile(join(currentDir, "../renderer/index.html"), {
      query: { "tray-menu": "1" }
    });
  }

  const shownAt = Date.now();
  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });
  // Clicking anywhere else dismisses the menu. Ignore the first blur right
  // after show — Windows can fire one spuriously and eat the whole menu.
  win.on("blur", () => {
    if (win.isDestroyed() || Date.now() - shownAt < 250) return;
    win.close();
  });
  win.on("closed", () => {
    trayMenuWindow = null;
  });
}

function createTray(): void {
  if (tray) return;
  const icon = nativeImage.createFromPath(
    join(app.getAppPath(), "resources", "tray-icon.png")
  );
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("Kripl Studio");

  // Left click restores the window; right click opens the themed action menu.
  // Windows delivers a right press as "right-click" (and sometimes also as
  // "click" with button=right), so both events are handled.
  const openMenuAtCursor = (): void => {
    const point = screen.getCursorScreenPoint();
    showTrayMenu(point.x, point.y);
  };
  tray.on("click", (event) => {
    // Electron types this as KeyboardEvent; the real payload carries
    // button ("left" | "right") and a screen position.
    const click = event as unknown as {
      button?: number | string;
      position?: { x: number; y: number };
    };
    if (click.button === "right" || click.button === 1) openMenuAtCursor();
    else showMainWindow();
  });
  tray.on("right-click", openMenuAtCursor);
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: "#0d1014",
    title: "Kripl Studio",
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(currentDir, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // Close hides to the tray; a real quit (tray menu / OS) still works.
  window.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      window.hide();
    }
  });

  // A dead renderer leaves only the bare window background on screen (the
  // blank dark window users see). Log why it died and bring the UI back —
  // unless we are in a crash loop, in which case reloading just re-triggers
  // whatever killed us (e.g. auto-resuming a huge session) forever.
  const recentCrashTimes: number[] = [];
  window.webContents.on("render-process-gone", (_event, details) => {
    const now = Date.now();
    recentCrashTimes.push(now);
    while (
      recentCrashTimes.length > 0 &&
      now - recentCrashTimes[0]! > 90_000
    ) {
      recentCrashTimes.shift();
    }
    const storm = recentCrashTimes.length >= 3;
    diagMain(
      `RENDERER GONE reason=${details.reason} exitCode=${details.exitCode}${storm ? " (crash loop — auto-reload suppressed)" : ""}`
    );
    const entry = `\n=== ${new Date().toISOString()} ===\nRenderer process gone: reason=${details.reason} exitCode=${details.exitCode}${storm ? " (crash loop — auto-reload suppressed)" : ""}\n`;
    appendFile(join(app.getPath("userData"), "renderer-errors.log"), entry).catch(
      () => undefined
    );
    if (isQuitting || window.isDestroyed() || storm) return;
    void (
      process.env.ELECTRON_RENDERER_URL
        ? window.loadURL(process.env.ELECTRON_RENDERER_URL)
        : window.loadFile(join(currentDir, "../renderer/index.html"))
    );
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(join(currentDir, "../renderer/index.html"));
  }

  return window;
}

// --- Window controls (frameless titlebar) -----------------------------------

const IPC_WINDOW = {
  minimize: "kripl:window-minimize",
  toggleMaximize: "kripl:window-toggle-maximize",
  close: "kripl:window-close",
  maximized: "kripl:window-maximized"
} as const;

function registerWindowControls(window: BrowserWindow): void {
  ipcMain.handle(IPC_WINDOW.minimize, () => window.minimize());
  ipcMain.handle(IPC_WINDOW.toggleMaximize, () => {
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle(IPC_WINDOW.close, () => window.close());

  const sendState = (maximized: boolean): void => {
    if (!window.isDestroyed()) window.webContents.send(IPC_WINDOW.maximized, maximized);
  };
  window.on("maximize", () => sendState(true));
  window.on("unmaximize", () => sendState(false));
}

function registerIpc(): void {
  ipcMain.handle(IPC.factoryList, async () => (await requireFactoryService()).list());
  ipcMain.handle(IPC.factoryGet, async (_event, id: unknown) => (await requireFactoryService()).get(id));
  ipcMain.handle(IPC.factoryBase, async (_event, path: unknown) => (await requireFactoryService()).baseRevision(path));
  ipcMain.handle(IPC.factoryCreate, async (_event, request: unknown) => (await requireFactoryService()).create(request));
  ipcMain.handle(IPC.factoryPickDocuments, async (_event, purpose: unknown) => (await requireFactoryService()).pick(purpose));
  ipcMain.handle(IPC.factoryReadDocument, async (_event, runId: unknown, documentId: unknown) => (await requireFactoryService()).read(runId, documentId));
  ipcMain.handle(IPC.factoryChanges, async (_event, runId: unknown) => (await requireFactoryService()).listChanges(runId));
  ipcMain.handle(IPC.factoryFileDiff, async (_event, runId: unknown, attemptId: unknown, path: unknown) => (await requireFactoryService()).fileDiff(runId, attemptId, path));
  ipcMain.handle(IPC.factoryPickCheck, async () => (await requireFactoryService()).pickCheckExecutable());
  ipcMain.handle(IPC.factoryInteraction, async (_event, runId: unknown, executionId: unknown, requestId: unknown, confirmed: unknown) => (await requireFactoryService()).respondInteraction(runId, executionId, requestId, confirmed));
  ipcMain.handle(IPC.factoryControl, async (_event, runId: unknown, executionId: unknown, control: unknown) => (await requireFactoryService()).requestControl(runId, executionId, control));
  ipcMain.handle(IPC.factoryCommand, async (_event, runId: unknown, command: unknown) => (await requireFactoryService()).command(runId, command));

  // Actions from the themed tray menu window.
  ipcMain.handle(IPC.trayMenuAction, (_event, action: unknown): void => {
    if (action === "show") showMainWindow();
    else if (action === "quit") {
      isQuitting = true;
      app.quit();
    }
    const win = trayMenuWindow;
    if (win && !win.isDestroyed()) win.close();
  });

  // Renderer crash trace for installed builds (see ErrorBoundary / main.tsx).
  ipcMain.handle(IPC.rendererError, (_event, text: unknown): void => {
    if (typeof text !== "string" || !text.trim()) return;
    const entry = `\n=== ${new Date().toISOString()} ===\n${text.slice(0, 20_000)}\n`;
    appendFile(join(app.getPath("userData"), "renderer-errors.log"), entry).catch(
      () => undefined
    );
  });

  // Free-form diagnostics from both main and renderer (chat-open tracing,
  // long-task freezes, ...). One line per call, capped to keep the file sane.
  ipcMain.handle(IPC.diagLog, (_event, line: unknown): void => {
    if (typeof line !== "string" || !line.trim()) return;
    appendFile(
      join(app.getPath("userData"), "diagnostics.log"),
      line.slice(0, 2_000) + "\n"
    ).catch(() => undefined);
  });

  ipcMain.handle(IPC.appInfo, () => {
    const runtime = requireDesktopStateStore().snapshot().runtime;
    return {
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      networkMode: runtime.networkMode,
      modelRouting: runtime.modelRouting
    };
  });

  ipcMain.handle(IPC.desktopBootstrap, (): DesktopBootstrapState => {
    const store = requireDesktopStateStore();
    const state = store.snapshot();
    const workspace = workspaceRuntime.descriptor();
    const lastSessionPath = workspace ? store.lastSessionFor(workspace.path) : undefined;
    return {
      workspace,
      recentProjects: state.recentProjects,
      ...(lastSessionPath ? { lastSessionPath } : {}),
      ui: state.ui,
      runtime: state.runtime
    };
  });

  ipcMain.handle(IPC.pickWorkspace, async (): Promise<WorkspaceDescriptor | null> => {
    const result = await dialog.showOpenDialog({
      title: "Open project",
      properties: ["openDirectory"]
    });

    if (result.canceled || result.filePaths.length === 0) return null;
    const selected = result.filePaths[0];
    if (!selected) return null;

    return openWorkspacePath(selected, { resetUi: true, remember: true });
  });

  ipcMain.handle(
    IPC.openRecentProject,
    async (_event, path: unknown): Promise<WorkspaceDescriptor> => {
      if (typeof path !== "string" || !path || path.length > 32_768) {
        throw new Error("Invalid recent project path.");
      }

      const store = requireDesktopStateStore();
      if (!store.hasRecentProject(path)) {
        throw new Error("Project is not present in Kripl Studio recent projects.");
      }

      return openWorkspacePath(path, { resetUi: true, remember: true });
    }
  );

  ipcMain.handle(
    IPC.forgetRecentProject,
    async (_event, path: unknown): Promise<RecentProject[]> => {
      if (typeof path !== "string" || !path || path.length > 32_768) {
        throw new Error("Invalid recent project path.");
      }

      const store = requireDesktopStateStore();
      if (!store.hasRecentProject(path)) {
        return store.snapshot().recentProjects;
      }

      await store.forgetRecentProject(path);
      return store.snapshot().recentProjects;
    }
  );

  ipcMain.handle(IPC.saveDesktopUi, async (_event, ui: unknown): Promise<void> => {
    if (!isDesktopUiState(ui)) {
      throw new Error("Invalid desktop UI state.");
    }
    await requireDesktopStateStore().setUiState(ui);
  });

  ipcMain.handle(IPC.contextGetSnapshot, (): ContextInspectorSnapshot => {
    return contextRuntime.snapshot();
  });

  ipcMain.handle(
    IPC.contextRetrieveMemory,
    async (_event, query: unknown): Promise<MemoryItem[]> => {
      if (typeof query !== "string" || query.length > 100_000) {
        throw new Error("Invalid memory query.");
      }
      const workspace = workspaceRuntime.descriptor();
      return contextRuntime.retrieveMemory(
        query,
        workspace?.path,
        8
      );
    }
  );

  ipcMain.handle(
    IPC.saveRuntimeSettings,
    async (_event, value: unknown): Promise<DesktopRuntimeSettings> => {
      const runtime = parseDesktopRuntimeSettings(value);

      // Runtime settings affect every agent, including background ones.
      await disposeAllAgents();
      await requireDesktopStateStore().setRuntimeSettings(runtime);
      browserRuntime?.setNetworkMode(runtime.networkMode);

      return requireDesktopStateStore().snapshot().runtime;
    }
  );

  // Loop-guard tuning is applied live: it updates running agents in place and
  // never disposes them, so the active task is not interrupted.
  ipcMain.handle(
    IPC.applyLoopGuardSettings,
    async (_event, value: unknown): Promise<DesktopRuntimeSettings> => {
      const loopGuard = parseLoopGuardSettings(value);
      const store = requireDesktopStateStore();
      const current = store.snapshot().runtime;
      await store.setRuntimeSettings(
        loopGuard !== undefined ? { ...current, loopGuard } : current
      );

      if (loopGuard !== undefined) {
        if (activeAgent) activeAgent.setLoopGuardOptions(loopGuard);
        for (const slot of backgroundAgents.values()) {
          slot.agent.setLoopGuardOptions(loopGuard);
        }
      }

      return store.snapshot().runtime;
    }
  );

  ipcMain.handle(IPC.workspaceList, async (_event, path: unknown): Promise<WorkspaceEntry[]> => {
    if (path !== undefined && typeof path !== "string") {
      throw new Error("Workspace directory path must be a string.");
    }
    if (typeof path === "string" && path.length > 32_768) {
      throw new Error("Workspace directory path is too long.");
    }
    return workspaceRuntime.list(typeof path === "string" ? path : "");
  });

  ipcMain.handle(
    IPC.workspaceReadFile,
    async (_event, path: unknown): Promise<WorkspaceFilePreview> => {
      if (typeof path !== "string" || !path || path.length > 32_768) {
        throw new Error("Invalid workspace file path.");
      }
      const preview = await workspaceRuntime.readFile(path);
      void contextRuntime.record({
        type: "workspace.file.opened",
        path: preview.path,
        sizeBytes: preview.size,
        binary: preview.binary
      });
      return preview;
    }
  );

  ipcMain.handle(
    IPC.workspaceWriteFile,
    async (_event, path: unknown, content: unknown): Promise<WorkspaceFilePreview> => {
      if (typeof path !== "string" || !path || path.length > 32_768) {
        throw new Error("Invalid workspace file path.");
      }
      if (typeof content !== "string" || content.length > 2_500_000) {
        throw new Error("Invalid workspace file content.");
      }

      const preview = await workspaceRuntime.writeFile(path, content);
      void contextRuntime.record({
        type: "workspace.file.opened",
        path: preview.path,
        sizeBytes: preview.size,
        binary: preview.binary
      });
      return preview;
    }
  );

  ipcMain.handle(
    IPC.workspaceSearchFiles,
    async (_event, query: unknown, limit: unknown): Promise<WorkspaceFileSearchResult[]> => {
      if (typeof query !== "string" || query.length > 512) {
        throw new Error("Invalid workspace file search query.");
      }
      if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) {
        throw new Error("Invalid workspace file search limit.");
      }
      return workspaceRuntime.searchFiles(query, typeof limit === "number" ? limit : undefined);
    }
  );

  ipcMain.handle(
    IPC.workspaceSearchText,
    async (_event, query: unknown, limit: unknown): Promise<WorkspaceTextSearchResult[]> => {
      if (typeof query !== "string" || query.length > 512) {
        throw new Error("Invalid workspace text search query.");
      }
      if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) {
        throw new Error("Invalid workspace text search limit.");
      }
      return workspaceRuntime.searchText(query, typeof limit === "number" ? limit : undefined);
    }
  );

  ipcMain.handle(IPC.workspaceChanges, async (): Promise<WorkspaceChange[]> => {
    return workspaceRuntime.getChanges();
  });

  ipcMain.handle(IPC.workspaceDiff, async (_event, path: unknown): Promise<WorkspaceDiff> => {
    if (typeof path !== "string" || !path || path.length > 32_768) {
      throw new Error("Invalid workspace diff path.");
    }
    const diff = await workspaceRuntime.getDiff(path);
    void contextRuntime.record({
      type: "workspace.diff.opened",
      path: diff.path
    });
    return diff;
  });

  ipcMain.handle(IPC.workspaceStage, async (_event, path: unknown): Promise<void> => {
    if (typeof path !== "string" || !path || path.length > 32_768) {
      throw new Error("Invalid workspace change path.");
    }
    await workspaceRuntime.stage(path);
  });

  ipcMain.handle(IPC.workspaceUnstage, async (_event, path: unknown): Promise<void> => {
    if (typeof path !== "string" || !path || path.length > 32_768) {
      throw new Error("Invalid workspace change path.");
    }
    await workspaceRuntime.unstage(path);
  });

  ipcMain.handle(IPC.workspaceRevert, async (_event, path: unknown): Promise<void> => {
    if (typeof path !== "string" || !path || path.length > 32_768) {
      throw new Error("Invalid workspace change path.");
    }
    await workspaceRuntime.revert(path);
  });

  ipcMain.handle(IPC.workspaceGitStatus, async (): Promise<WorkspaceGitStatus | null> => {
    const workspace = workspaceRuntime.descriptor();
    if (!workspace?.gitRepository) return null;
    return workspaceRuntime.getGitStatus();
  });

  ipcMain.handle(
    IPC.workspaceCommit,
    async (_event, message: unknown): Promise<WorkspaceCommitResult> => {
      if (typeof message !== "string" || !message.trim() || message.length > 10_000) {
        throw new Error("Invalid Git commit message.");
      }
      return workspaceRuntime.commit(message);
    }
  );

  ipcMain.handle(IPC.agentSessions, async (): Promise<AgentSessionSummary[]> => {
    const workspace = workspaceRuntime.descriptor();
    if (!workspace) return [];
    return listWorkspaceSessions(workspace.path);
  });

  ipcMain.handle(IPC.agentSessionInfo, async (): Promise<AgentSessionInfo | null> => {
    const agent = activeAgent;
    if (!agent) return null;
    const info = await agent.getSessionInfo();
    return activeAgent === agent ? info : null;
  });

  ipcMain.handle(IPC.agentSessionSnapshot, async (): Promise<AgentSessionSnapshot | null> => {
    const agent = activeAgent;
    if (!agent) return null;
    const t0 = Date.now();
    try {
      const snapshot = await agent.getSessionSnapshot();
      diagMain(
        `snapshot done in ${Date.now() - t0}ms messages=${snapshot?.messageCount ?? 0}`
      );
      return activeAgent === agent ? snapshot : null;
    } catch (error) {
      diagMain(`snapshot failed after ${Date.now() - t0}ms: ${String(error)}`);
      throw error;
    }
  });

  // Export any session file (JSONL) as normalized messages for Markdown export.
  ipcMain.handle(
    IPC.agentExportSession,
    async (_event, sessionPath: unknown): Promise<AgentSessionSnapshot | null> => {
      if (
        typeof sessionPath !== "string" ||
        !sessionPath.endsWith(".jsonl") ||
        sessionPath.length > 4096
      ) {
        return null;
      }
      try {
        const raw = await readFile(sessionPath, "utf8");
        const records: unknown[] = [];
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          let entry: unknown;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const record = entry as { type?: unknown; message?: unknown } | null;
          if (
            record &&
            typeof record === "object" &&
            record.type === "message" &&
            record.message &&
            typeof record.message === "object"
          ) {
            records.push(record.message);
          }
        }
        const messages = normalizePiSessionMessages(records).slice(0, 500);
        return {
          sessionId: basename(sessionPath, ".jsonl"),
          messageCount: messages.length,
          messages
        };
      } catch {
        return null;
      }
    }
  );

  // Full-text search across the workspace's saved chats.
  ipcMain.handle(
    IPC.agentSearchSessions,
    async (_event, query: unknown): Promise<AgentSessionSearchHit[]> => {
      const workspace = workspaceRuntime.descriptor();
      if (!workspace || typeof query !== "string") return [];
      const needle = query.trim().toLowerCase();
      if (needle.length < 2) return [];

      const sessions = await listWorkspaceSessions(workspace.path);
      const hits: AgentSessionSearchHit[] = [];
      for (const session of sessions.slice(0, 50)) {
        let raw: string;
        try {
          raw = await readFile(session.path, "utf8");
        } catch {
          continue;
        }
        const records: unknown[] = [];
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          let entry: unknown;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const record = entry as { type?: unknown; message?: unknown } | null;
          if (
            record &&
            typeof record === "object" &&
            record.type === "message" &&
            record.message &&
            typeof record.message === "object"
          ) {
            records.push(record.message);
          }
        }

        let matches = 0;
        for (const message of normalizePiSessionMessages(records)) {
          const index = message.text.toLowerCase().indexOf(needle);
          if (index < 0) continue;
          matches += 1;
          const start = Math.max(0, index - 60);
          const end = Math.min(message.text.length, index + needle.length + 120);
          hits.push({
            sessionPath: session.path,
            ...(session.name ? { sessionName: session.name } : {}),
            role: message.role,
            snippet:
              (start > 0 ? "…" : "") +
              message.text.slice(start, end).replace(/\s+/g, " ") +
              (end < message.text.length ? "…" : "")
          });
          if (matches >= 3) break;
        }
        if (hits.length >= 24) break;
      }
      return hits;
    }
  );

  ipcMain.handle(IPC.localModelCredentialStatus, async (_event, value: unknown): Promise<LocalModelCredentialStatus> => {
    try {
      return await requireLocalModelCredentials().status(parseLocalModelConnection(value));
    } catch (error) {
      return { ...actionError(error), hasApiKey: false, persistent: false };
    }
  });

  ipcMain.handle(IPC.localModelApiKey, async (_event, value: unknown, apiKey: unknown): Promise<LocalModelCredentialStatus> => {
    try {
      const connection = parseLocalModelConnection(value);
      if (typeof apiKey !== "string") throw new Error("Invalid API key.");
      const credentials = requireLocalModelCredentials();
      const result = await credentials.set(connection, apiKey);
      const storedKey = await credentials.get(connection);
      const id = localModelConnectionKey(connection);
      const models = [activeAgentModel, ...[...backgroundAgents.values()].map((slot) => slot.model)];
      for (const model of models) {
        if (model && localModelConnectionKey(model) === id) {
          model.credentialsChanged = model.apiKey !== storedKey;
        }
      }
      return result;
    } catch (error) {
      return { ...actionError(error), hasApiKey: false, persistent: false };
    }
  });

  ipcMain.handle(IPC.probeLocalModels, async (_event, value: unknown) => {
    let endpoint = "";
    try {
      const connection = parseLocalModelConnection(value);
      endpoint = connection.endpoint;
      const apiKey = await requireLocalModelCredentials().get(connection);
      const provider = new LocalOpenAIProvider({
        baseUrl: endpoint,
        server: connection.server,
        ...(apiKey ? { apiKey } : {})
      });
      const models = await provider.listModels();
      return { ok: true, endpoint: provider.baseUrl, models };
    } catch (error) {
      return { ...actionError(error), endpoint, models: [] };
    }
  });

  ipcMain.handle(
    IPC.agentStart,
    async (
      event,
      request: unknown
    ): Promise<ActionResult & { agentId?: number; status?: AgentStatus }> => agentOperations.run(async () => {
    if (factoryInferenceUnavailable()) return { ok: false, error: "Factory is using inference or requires reconciliation." };
    if (!isAgentStartRequest(request)) {
      return { ok: false, error: "Invalid agent start request." };
    }

    let startedAgent: PiAgentRuntime | undefined;
    try {
      const workspace = workspaceRuntime.descriptor();
      if (!workspace) {
        throw new Error("Open a workspace before starting the agent.");
      }
      const localModel = await resolveLocalModel(request, request.modelId, requireLocalModelCredentials());
      const sessionPath = await validatedSessionPath(workspace.path, request.sessionPath);

      // A running agent keeps working in the background unless we are
      // restarting its own session (clean restart is expected then).
      if (activeAgent) {
        const currentFile = await liveSessionFile(activeAgent);
        const sameSession =
          Boolean(currentFile && request.sessionPath) &&
          currentFile === request.sessionPath;
        if (sameSession) {
          await disposeActiveAgent();
        } else {
          parkActiveAgentInBackground();
        }
      }

      const toolBridge = toolBridgeServer?.getConnection();
      if (!toolBridge) {
        throw new Error("Kripl browser tool bridge is not ready.");
      }

      const runtimeSettings = requireDesktopStateStore().snapshot().runtime;
      const permissionPolicy = effectivePermissionPolicy(
        runtimeSettings.permissions,
        runtimeSettings.networkMode
      );

      const runtimeRoot = join(app.getPath("userData"), "pi-runtimes");
      await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
      const agentDir = await mkdtemp(join(runtimeRoot, "agent-"));
      const agent = new PiAgentRuntime({
        agentDir,
        sessionDir: piSessionDir(),
        localModel: {
          baseUrl: localModel.endpoint,
          modelId: localModel.modelId,
          server: localModel.server,
          ...(localModel.apiKey ? { apiKey: localModel.apiKey } : {}),
          ...(runtimeSettings.modelTuning?.temperature !== undefined
            ? { temperature: runtimeSettings.modelTuning.temperature }
            : {})
        },
        ...(runtimeSettings.modelTuning?.systemPrompt
          ? { modelSystemPrompt: runtimeSettings.modelTuning.systemPrompt }
          : {}),
        ...(runtimeSettings.loopGuard ? { loopGuard: runtimeSettings.loopGuard } : {}),
        networkMode: runtimeSettings.networkMode,
        permissionPolicy,
        toolBridge
      });

      startedAgent = agent;
      agentDirectories.set(agent, agentDir);
      const credentialsChanged = localModel.apiKey !== await requireLocalModelCredentials().get(localModel);
      activeAgent = agent;
      activeAgentModel = { ...localModel, credentialsChanged };
      activeAgentWorkspace = workspace.path;
      activeAgentStatus = "starting";
      const agentId = agentIdOf(agent);
      activeAgentUnsubscribe = agent.subscribe((agentEvent) => {
        forwardAgentEvent(event.sender, agentEvent, agentId);
        if (agentEvent.type === "agent.turn" && agentEvent.phase === "completed") {
          void autoNameActiveSession();
        }
      });

      const tStart = Date.now();
      diagMain(
        `agent.start begin session=${sessionPath ? basename(sessionPath) : "<new>"} workspace=${workspace.path}`
      );
      await agent.start({
        workspacePath: workspace.path,
        ...(sessionPath ? { sessionPath } : {})
      });
      diagMain(`agent.start done in ${Date.now() - tStart}ms`);
      await rememberActiveAgentSession();
      return { ok: true, agentId };
    } catch (error) {
      if (startedAgent && activeAgent === startedAgent) await disposeActiveAgent();
      else if (startedAgent) await disposeAgentRuntime(startedAgent);
      return actionError(error);
    }
  }));

  // Rebind the UI to an agent that is still running in the background.
  ipcMain.handle(
    IPC.agentAttach,
    async (
      _event,
      sessionPath: unknown
    ): Promise<ActionResult & { agentId?: number; status?: AgentStatus; model?: LocalModelSelection; credentialsChanged?: boolean }> => agentOperations.run(async () => {
      if (typeof sessionPath !== "string" || !sessionPath) {
        return { ok: false, error: "Invalid session path." };
      }
      const t0 = Date.now();
      diagMain(`attach start ${basename(sessionPath)}`);
      const activeFile = activeAgent ? await liveSessionFile(activeAgent) : null;
      if (activeAgent && activeFile === sessionPath) {
        diagMain(`attach hit active in ${Date.now() - t0}ms`);
        return { ok: true, agentId: agentIdOf(activeAgent), status: activeAgentStatus, ...agentConnectionDetails(activeAgentModel) };
      }
      for (const [id, slot] of [...backgroundAgents.entries()]) {
        const file = await liveSessionFile(slot.agent);
        if (file !== sessionPath) continue;
        promoteBackgroundAgent(id);
        diagMain(`attach hit background id=${id} in ${Date.now() - t0}ms`);
        return { ok: true, agentId: id, status: activeAgentStatus, ...agentConnectionDetails(activeAgentModel) };
      }
      diagMain(
        `attach miss (no runtime) in ${Date.now() - t0}ms — renderer will start a fresh agent`
      );
      return { ok: false, error: "No running agent for this chat." };
    })
  );

  ipcMain.handle(IPC.agentLiveSessions, async (): Promise<
    Array<{ sessionPath?: string; running: boolean }>
  > => {
    try {
      return await listLiveAgents();
    } catch {
      return [];
    }
  });

  // Delete a saved chat file (and its name entry), stopping any live runtime.
  ipcMain.handle(IPC.agentDeleteSession, async (_event, sessionPath: unknown): Promise<ActionResult> => {
    if (typeof sessionPath !== "string" || !sessionPath) {
      return { ok: false, error: "Invalid session path." };
    }
    try {
      if (activeAgent && (await liveSessionFile(activeAgent)) === sessionPath) {
        await disposeActiveAgent();
      }
      for (const [id, slot] of [...backgroundAgents.entries()]) {
        if ((await liveSessionFile(slot.agent)) === sessionPath) disposeBackgroundAgent(id);
      }
      await unlink(sessionPath).catch(() => {});
      const names = await loadSessionNames();
      const key = pathKey(sessionPath);
      if (names[key]) {
        delete names[key];
        await saveSessionNames(names);
      }
      broadcastToWindow(IPC.agentSessionsChanged, undefined);
      return { ok: true };
    } catch (error) {
      return actionError(error);
    }
  });

  ipcMain.handle(IPC.agentSend, async (_event, message: unknown): Promise<ActionResult> => agentOperations.run(async () => {
    if (factoryInferenceUnavailable()) return { ok: false, error: "Factory is using inference or requires reconciliation." };
    if (typeof message !== "string" || !message.trim() || message.length > 1_000_000) {
      return { ok: false, error: "Invalid agent message." };
    }
    if (!activeAgent) {
      return { ok: false, error: "Pi agent is not started." };
    }
    if (activeAgentStatus !== "ready") {
      return { ok: false, error: `Pi agent is not ready (status: ${activeAgentStatus}).` };
    }
    if (activeAgentModel?.credentialsChanged) {
      return { ok: false, error: "The API key changed. Reconnect this chat to use the updated key." };
    }

    const sendingAgent = activeAgent;
    ordinaryTurns.add(sendingAgent);
    try {
      const workspace = workspaceRuntime.descriptor();
      await contextRuntime.record({
        type: "user.message",
        text: message,
        ...(workspace?.path ? { workspacePath: workspace.path } : {})
      });
      await sendingAgent.send({ text: message });
      return { ok: true };
    } catch (error) {
      return actionError(error);
    }
  }));

  const ATTACH_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);
  const ATTACH_ARCHIVE_EXTS = new Set([".zip", ".rar", ".7z", ".tar", ".gz", ".tgz", ".bz2", ".xz"]);
  const ATTACH_TEXT_EXTS = new Set([
    ".txt", ".md", ".json", ".jsonl", ".csv", ".tsv", ".log",
    ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".",
    ".py", ".kt", ".kts", ".java", ".c", ".h", ".cpp", ".hpp", ".cs",
    ".rs", ".go", ".rb", ".php", ".sh", ".bat", ".ps1", ".yml", ".yaml",
    ".toml", ".ini", ".xml", ".html", ".css", ".scss", ".sql", ".tex"
  ]);

  function classifyAttachment(name: string): "image" | "archive" | "text" | "binary" {
    const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
    if (ATTACH_IMAGE_EXTS.has(ext)) return "image";
    if (ATTACH_ARCHIVE_EXTS.has(ext)) return "archive";
    if (ATTACH_TEXT_EXTS.has(ext)) return "text";
    return "binary";
  }

  ipcMain.handle(IPC.pickAttachFiles, async (event): Promise<string[]> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(window!, {
      title: "Attach files to the chat",
      properties: ["openFile", "multiSelections"]
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle(
    IPC.agentAttachFiles,
    async (_event, paths: unknown): Promise<ActionResult & { files?: AttachedFile[] }> => {
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 10) {
        return { ok: false, error: "Select between 1 and 10 files." };
      }

      const workspace = workspaceRuntime.descriptor();
      const destDir = workspace
        ? join(workspace.path, ".kripl", "attachments")
        : join(app.getPath("userData"), "attachments");
      await mkdir(destDir, { recursive: true });

      const files: AttachedFile[] = [];
      for (const value of paths) {
        if (typeof value !== "string" || !value.trim()) continue;
        const source = resolve(value);
        try {
          const info = await stat(source);
          if (!info.isFile() || info.size > 50 * 1024 * 1024) {
            files.push({
              name: source.slice(source.lastIndexOf("\\") + 1),
              path: source,
              sizeBytes: info.size,
              kind: classifyAttachment(source),
              error: "File is not a regular file or exceeds 50 MB."
            });
            continue;
          }

          const baseName = source.slice(source.lastIndexOf("\\") + 1);
          const destPath = join(destDir, `${Date.now()}-${files.length}-${baseName}`);
          await copyFile(source, destPath);

          const file: AttachedFile = {
            name: baseName,
            path: destPath,
            sizeBytes: info.size,
            kind: classifyAttachment(baseName)
          };
          if (file.kind === "text" && info.size <= 200_000) {
            const content = await readFile(destPath, "utf8");
            file.preview =
              content.length > 100_000 ? content.slice(0, 100_000) + "\n…[truncated]" : content;
          }
          files.push(file);
        } catch (error) {
          files.push({
            name: source,
            path: source,
            sizeBytes: 0,
            kind: "binary",
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }

      return { ok: true, files };
    }
  );

  ipcMain.handle(
    IPC.pasteAgentFiles,
    async (_event, items: unknown): Promise<ActionResult & { files?: AttachedFile[] }> => {
      if (!Array.isArray(items) || items.length === 0 || items.length > 10) {
        return { ok: false, error: "Paste between 1 and 10 files." };
      }

      const workspace = workspaceRuntime.descriptor();
      const destDir = workspace
        ? join(workspace.path, ".kripl", "attachments")
        : join(app.getPath("userData"), "attachments");
      await mkdir(destDir, { recursive: true });

      const files: AttachedFile[] = [];
      for (const value of items) {
        if (!value || typeof value !== "object") continue;
        const record = value as Record<string, unknown>;
        const rawName = typeof record.name === "string" && record.name.trim()
          ? record.name
          : `pasted-${Date.now()}`;
        const safeName = rawName.replace(/^[^\\\/]*[\\\//]/, "").replace(/[\\/:*?"<>|]/g, "_");

        try {
          if (typeof record.dataBase64 !== "string") throw new Error("No clipboard payload.");
          const data = Buffer.from(record.dataBase64, "base64");
          if (data.byteLength === 0 || data.byteLength > 50 * 1024 * 1024) {
            throw new Error("Clipboard payload is empty or exceeds 50 MB.");
          }

          const destPath = join(destDir, `${Date.now()}-${files.length}-${safeName}`);
          await writeFile(destPath, data);

          const file: AttachedFile = {
            name: safeName,
            path: destPath,
            sizeBytes: data.byteLength,
            kind: classifyAttachment(safeName)
          };
          if (file.kind === "text" && data.byteLength <= 200_000) {
            const content = await readFile(destPath, "utf8");
            file.preview =
              content.length > 100_000 ? content.slice(0, 100_000) + "\n…[truncated]" : content;
          }
          files.push(file);
        } catch (error) {
          files.push({
            name: safeName,
            path: "",
            sizeBytes: 0,
            kind: "binary",
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }

      return { ok: true, files };
    }
  );

  const ATTACH_PREVIEW_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf"
  };

  ipcMain.handle(
    IPC.attachPreview,
    async (_event, path: unknown): Promise<ActionResult & { mime?: string; dataUrl?: string }> => {
      if (typeof path !== "string" || !path.trim()) {
        return { ok: false, error: "Invalid attachment path." };
      }

      // Previews are only served for files inside the Kripl attachment store.
      const allowedDirs = [join(app.getPath("userData"), "attachments")];
      const workspace = workspaceRuntime.descriptor();
      if (workspace) allowedDirs.push(join(workspace.path, ".kripl", "attachments"));

      const resolved = resolve(path);
      const insideStore = allowedDirs.some((dir) => {
        const rel = relative(dir, resolved);
        return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
      });
      if (!insideStore) {
        return { ok: false, error: "Path is outside the attachment store." };
      }

      const ext = resolved.slice(resolved.lastIndexOf(".")).toLowerCase();
      const mime = ATTACH_PREVIEW_MIME[ext];
      if (!mime) {
        return { ok: false, error: "No preview available for this file type." };
      }

      try {
        const info = await stat(resolved);
        if (info.size > 10 * 1024 * 1024) {
          return { ok: false, error: "File exceeds the 10 MB preview limit." };
        }
        const data = await readFile(resolved);
        return { ok: true, mime, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );

  ipcMain.handle(IPC.agentAbort, async (): Promise<ActionResult> => {
    if (!activeAgent) return { ok: true };

    try {
      await activeAgent.stop();
      return { ok: true };
    } catch (error) {
      return actionError(error);
    }
  });


  ipcMain.handle(
    IPC.agentRespondInteraction,
    async (_event, response: unknown): Promise<ActionResult> => {
      if (!activeAgent) return { ok: false, error: "Pi agent is not started." };
      if (!response || typeof response !== "object") {
        return { ok: false, error: "Invalid agent interaction response." };
      }

      const record = response as Record<string, unknown>;
      if (typeof record.id !== "string" || !record.id) {
        return { ok: false, error: "Agent interaction response id is required." };
      }

      const normalized: AgentInteractionResponse = {
        id: record.id,
        ...(typeof record.confirmed === "boolean" ? { confirmed: record.confirmed } : {}),
        ...(typeof record.value === "string" ? { value: record.value } : {}),
        ...(record.cancelled === true ? { cancelled: true } : {})
      };

      try {
        await activeAgent.respondToInteraction(normalized);
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    }
  );



  ipcMain.handle(IPC.terminalGetState, (): TerminalSessionInfo | null => {
    return terminalRuntime.state();
  });

  ipcMain.handle(
    IPC.terminalStart,
    async (_event, request: unknown): Promise<TerminalSessionInfo> => {
      const workspace = workspaceRuntime.descriptor();
      if (!workspace) throw new Error("Open a workspace before starting the terminal.");

      let cols: number | undefined;
      let rows: number | undefined;

      if (request !== undefined) {
        if (!request || typeof request !== "object") {
          throw new Error("Invalid terminal start request.");
        }
        const record = request as Record<string, unknown>;
        if (record.cols !== undefined) {
          if (typeof record.cols !== "number" || !Number.isFinite(record.cols)) {
            throw new Error("Terminal cols must be a finite number.");
          }
          cols = record.cols;
        }
        if (record.rows !== undefined) {
          if (typeof record.rows !== "number" || !Number.isFinite(record.rows)) {
            throw new Error("Terminal rows must be a finite number.");
          }
          rows = record.rows;
        }
      }

      const session = await terminalRuntime.start({
        cwd: workspace.path,
        ...(cols === undefined ? {} : { cols }),
        ...(rows === undefined ? {} : { rows })
      });
      void contextRuntime.record({
        type: "terminal.session",
        status: session.status,
        cwd: session.cwd,
        shell: session.shell
      });
      return session;
    }
  );

  ipcMain.handle(IPC.terminalWrite, async (_event, data: unknown): Promise<void> => {
    if (typeof data !== "string" || data.length > 64 * 1024) {
      throw new Error("Invalid terminal input.");
    }
    await terminalRuntime.write(data);
  });

  ipcMain.handle(
    IPC.terminalResize,
    async (_event, cols: unknown, rows: unknown): Promise<void> => {
      if (
        typeof cols !== "number" ||
        !Number.isFinite(cols) ||
        typeof rows !== "number" ||
        !Number.isFinite(rows)
      ) {
        throw new Error("Terminal dimensions must be finite numbers.");
      }
      await terminalRuntime.resize(cols, rows);
    }
  );

  ipcMain.handle(IPC.terminalKill, async (): Promise<void> => {
    await terminalRuntime.kill();
  });

  ipcMain.handle(IPC.terminalPanelVisible, (_event, visible: unknown): void => {
    if (typeof visible !== "boolean") {
      throw new Error("Terminal panel visibility must be a boolean.");
    }
    browserRuntime?.setBottomInset(visible ? 260 : 0);
  });

  ipcMain.handle(IPC.browserGetHistory, async (): Promise<BrowserHistoryEntry[]> => {
    return loadBrowserHistory();
  });

  ipcMain.handle(
    IPC.agentRenameSession,
    async (_event, request: unknown): Promise<ActionResult> => {
      if (
        !request ||
        typeof request !== "object" ||
        typeof (request as Record<string, unknown>).sessionPath !== "string"
      ) {
        return { ok: false, error: "Invalid rename request." };
      }

      const sessionPath = (request as Record<string, unknown>).sessionPath as string;
      const name =
        typeof (request as Record<string, unknown>).name === "string"
          ? ((request as Record<string, unknown>).name as string).trim()
          : "";

      if (sessionPath.length > 32_768 || name.length > 120) {
        return { ok: false, error: "Session path or name is too long." };
      }

      try {
        const workspace = workspaceRuntime.descriptor();
        if (!workspace) throw new Error("Open a workspace first.");

        const sessions = await listWorkspaceSessions(workspace.path);
        const matched = sessions.find((session) => pathKey(session.path) === pathKey(sessionPath));
        if (!matched) {
          throw new Error("Selected Pi session does not belong to the active workspace.");
        }

        const names = await loadSessionNames();
        const key = pathKey(matched.path);
        if (name) names[key] = name;
        else delete names[key];
        await saveSessionNames(names);

        // Keep Pi's own session selector in sync for the live session.
        try {
          const agent = activeAgent;
          if (agent?.setSessionName) {
            const info = await agent.getSessionInfo();
            if (info.sessionFile && pathKey(info.sessionFile) === key) {
              if (name) await agent.setSessionName(name);
            }
          }
        } catch {
          // Pi sync is best-effort; the sidecar store already has the name.
        }

        broadcastToWindow(IPC.agentSessionsChanged, undefined);
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    }
  );

  ipcMain.handle(IPC.browserGetState, (): BrowserState => {
    return browserRuntime?.getState() ?? emptyBrowserState();
  });

  ipcMain.handle(IPC.browserNavigate, async (_event, url: unknown): Promise<BrowserState> => {
    const runtime = browserRuntime;
    if (!runtime) throw new Error("Browser is not initialized.");
    return runtime.navigate(typeof url === "string" ? url : "");
  });

  ipcMain.handle(IPC.browserSetVisible, (_event, visible: unknown): BrowserState => {
    if (typeof visible !== "boolean") {
      throw new Error("Browser visibility must be a boolean.");
    }
    return browserRuntime?.setVisible(visible) ?? emptyBrowserState();
  });

  ipcMain.handle(IPC.agentStop, async (): Promise<ActionResult> => {
    try {
      await disposeActiveAgent();
      return { ok: true };
    } catch (error) {
      return actionError(error);
    }
  });
}

void app.whenReady().then(async () => {
  desktopStateStore = new JsonDesktopStateStore(
    join(app.getPath("userData"), "desktop-state.json")
  );
  await contextRuntime.initialize();
  await restoreLastWorkspace();

  registerIpc();
  createTray();
  initializeAutoUpdates();
  const window = createWindow();
  registerWindowControls(window);
  await initializeBrowserRuntime(window);
  initializeTerminalForwarding(window);
  initializeContextForwarding(window);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const nextWindow = createWindow();
      registerWindowControls(nextWindow);
      void initializeBrowserRuntime(nextWindow);
      initializeTerminalForwarding(nextWindow);
      initializeContextForwarding(nextWindow);
    }
  });
});

// GPU/zygote deaths blank the window without a render-process-gone event.
app.on("child-process-gone", (_event, details) => {
  const entry = `\n=== ${new Date().toISOString()} ===\nChild process gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}\n`;
  appendFile(join(app.getPath("userData"), "renderer-errors.log"), entry).catch(
    () => undefined
  );
});

app.on("before-quit", (event) => {
  if (factoryInferenceBusy) {
    event.preventDefault();
    isQuitting = false;
    return;
  }
  isQuitting = true;
  browserUnsubscribe?.();
  browserUnsubscribe = undefined;
  terminalUnsubscribe?.();
  terminalUnsubscribe = undefined;
  contextUnsubscribe?.();
  contextUnsubscribe = undefined;
  browserRuntime?.dispose();
  browserRuntime = undefined;
  void toolBridgeServer?.dispose();
  toolBridgeServer = undefined;
  void contextRuntime.dispose();
  void terminalRuntime.dispose();
  void workspaceRuntime.dispose();
  void disposeAllAgents();
});

// With the tray, closing the last window keeps the agent alive in the
// background; only an explicit quit terminates the process.
app.on("window-all-closed", () => {
  if (isQuitting || process.platform === "darwin") app.quit();
});
