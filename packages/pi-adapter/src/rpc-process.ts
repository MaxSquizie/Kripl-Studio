import type { LocalModelServer, NetworkMode, ToolBridgeConnection } from "@kripl/core";
import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { KRIPL_LOCAL_MODEL_API_KEY_ENV } from "./pi-local-config.js";

type JsonRecord = Record<string, unknown>;

interface PendingRequest {
  resolve(value: JsonRecord): void;
  reject(error: Error): void;
}

export interface PiRpcStartOptions {
  agentDir: string;
  sessionDir?: string;
  networkMode?: NetworkMode;
  toolBridge?: ToolBridgeConnection;
  localModelServer?: LocalModelServer;
  localModelApiKey?: string;
  factoryAccess?: "read-only" | "worker" | "no-tools";
}

const rpcEntryPath = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));

const CLOUD_MODEL_PROVIDER_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANT_LING_API_KEY",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_BASE_URL",
  "AZURE_OPENAI_RESOURCE_NAME",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_GATEWAY_ID",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "MISTRAL_API_KEY",
  "OPENCODE_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "BASETEN_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY"
] as const;

export function createPiEnvironment(options: PiRpcStartOptions): NodeJS.ProcessEnv {
  const apiKey = options.localModelApiKey?.trim();
  if (apiKey && (apiKey.length > 8192 || /[^\x21-\x7e]/.test(apiKey))) {
    throw new Error("Local model API key is invalid.");
  }
  const factoryEnvironmentKeys = new Set(["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL"]);
  const environment: NodeJS.ProcessEnv = options.factoryAccess
    ? Object.fromEntries(Object.entries(process.env).filter(([key]) => factoryEnvironmentKeys.has(key.toUpperCase())))
    : { ...process.env };

  for (const key of CLOUD_MODEL_PROVIDER_ENV_KEYS) {
    delete environment[key];
  }

  environment.ELECTRON_RUN_AS_NODE = "1";
  environment.PI_TELEMETRY = "0";
  environment.PI_SKIP_VERSION_CHECK = "1";
  environment.PI_CODING_AGENT_DIR = options.agentDir;
  environment.KRIPL_NETWORK_MODE = options.factoryAccess ? "offline" : options.networkMode ?? "online";
  environment.KRIPL_LOCAL_MODEL_SERVER = options.localModelServer ?? "lm-studio";
  environment[KRIPL_LOCAL_MODEL_API_KEY_ENV] = apiKey || (options.localModelServer === "unsloth" ? "not-needed" : "kripl-local");

  if (options.toolBridge && !options.factoryAccess) {
    environment.KRIPL_TOOL_BRIDGE_URL = options.toolBridge.baseUrl;
    environment.KRIPL_TOOL_BRIDGE_TOKEN = options.toolBridge.token;
  } else {
    delete environment.KRIPL_TOOL_BRIDGE_URL;
    delete environment.KRIPL_TOOL_BRIDGE_TOKEN;
  }

  if (options.networkMode === "offline" || options.factoryAccess) {
    environment.PI_OFFLINE = "1";
  } else {
    delete environment.PI_OFFLINE;
  }

  if (options.sessionDir) {
    environment.PI_CODING_AGENT_SESSION_DIR = options.sessionDir;
  } else {
    delete environment.PI_CODING_AGENT_SESSION_DIR;
  }

  return environment;
}

export function piRpcArguments(options: PiRpcStartOptions): string[] {
  if (!options.factoryAccess) return [rpcEntryPath];
  const tools = options.factoryAccess === "worker" ? "read,ls,write,edit" : "read,ls";
  const extensions = ["kripl-local-compat.ts", "kripl-model-tuning.ts", "kripl-factory-access.ts"];
  return [rpcEntryPath, "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--offline", ...(options.factoryAccess === "no-tools" ? ["--no-tools"] : ["--tools", tools]), ...extensions.flatMap(name => ["-e", resolve(options.agentDir, "extensions", name)])];
}

export class PiRpcProcess {
  private child: ChildProcessWithoutNullStreams | undefined;
  private disposal: Promise<void> | undefined;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(event: JsonRecord) => void>();

  get running(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  start(cwd: string, options: PiRpcStartOptions): void {
    if (this.child || this.disposal) {
      throw new Error("Pi RPC process is already running.");
    }

    this.stdoutBuffer = "";
    this.stderrBuffer = "";

    this.child = spawn(process.execPath, piRpcArguments(options), {
      cwd,
      env: createPiEnvironment(options),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = `${this.stderrBuffer}${chunk}`.slice(-64 * 1024);
    });

    this.child.once("error", (error) => this.handleExit(error));
    this.child.once("exit", (code, signal) => {
      this.handleExit(
        new Error(
          `Pi RPC process exited (code=${String(code)}, signal=${String(signal)}). ${this.stderrBuffer}`.trim()
        )
      );
    });
  }

  subscribe(listener: (event: JsonRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(command: JsonRecord): Promise<JsonRecord> {
    const child = this.child;
    if (!child || !this.running) {
      return Promise.reject(new Error("Pi RPC process is not running."));
    }

    const id = typeof command.id === "string" ? command.id : `kripl_${randomUUID()}`;

    return new Promise<JsonRecord>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ ...command, id })}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  sendOneWay(message: JsonRecord): Promise<void> {
    const child = this.child;
    if (!child || !this.running) {
      return Promise.reject(new Error("Pi RPC process is not running."));
    }

    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    const pending = this.terminate();
    this.disposal = pending;
    const clear = () => { if (this.disposal === pending) this.disposal = undefined; };
    void pending.then(clear, clear);
    return pending;
  }

  private async terminate(): Promise<void> {
    const child = this.child;
    for (const [id, request] of this.pending) {
      this.pending.delete(id);
      request.reject(new Error("Pi RPC process was disposed."));
    }
    if (!child) return;
    if (child.pid === undefined) { this.child = undefined; return; }
    const pid = child.pid;
    const alive = () => child.exitCode === null && child.signalCode === null;
    const groupExists = () => {
      try { process.kill(-pid, 0); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    };
    const wait = async (predicate: () => boolean, timeout: number) => {
      const deadline = Date.now() + timeout;
      while (predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      return !predicate();
    };
    if (process.platform === "win32") {
      if (alive()) {
        const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? process.env.WINDIR;
        if (!systemRoot) throw new Error("Cannot locate Windows taskkill; process termination unconfirmed");
        try {
          await promisify(execFile)(resolve(systemRoot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
        } catch {
          throw new Error("Pi RPC process tree termination was not confirmed.");
        }
        if (!await wait(alive, 5000)) throw new Error("Pi RPC process termination was not confirmed.");
      }
    } else {
      const active = () => alive() || groupExists();
      const signal = (value: NodeJS.Signals) => {
        try { process.kill(-pid, value); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      };
      if (active()) {
        signal("SIGTERM");
        if (!await wait(active, 3000)) {
          signal("SIGKILL");
          if (!await wait(active, 5000)) throw new Error("Pi RPC process group termination was not confirmed.");
        }
      }
    }
    if (this.child === child) this.child = undefined;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;

    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;

      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);

      if (!line.trim()) continue;

      let parsed: JsonRecord;
      try {
        parsed = JSON.parse(line) as JsonRecord;
      } catch {
        continue;
      }

      if (parsed.type === "response" && typeof parsed.id === "string") {
        const request = this.pending.get(parsed.id);
        if (request) {
          this.pending.delete(parsed.id);
          request.resolve(parsed);
        }
        continue;
      }

      for (const listener of this.listeners) listener(parsed);
    }
  }

  private handleExit(error: Error): void {
    for (const [id, request] of this.pending) {
      this.pending.delete(id);
      request.reject(error);
    }
  }
}
