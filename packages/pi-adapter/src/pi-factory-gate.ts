import type { PermissionPolicy } from "@kripl/core";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface PiFactoryAccess {
  access: "read-only" | "worker" | "no-tools";
  allowedPaths: string[];
}

const EXTENSION_SOURCE = String.raw`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const configPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "kripl-factory-access.json");

function deny(reason: string) {
  return { block: true as const, reason };
}

function safePart(part: string): boolean {
  const lower = part.toLowerCase();
  return part.length > 0 && part !== "." && part !== ".." &&
    !/[\\:\x00-\x1f\x7f<>|?*"]/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) &&
    ![".git", ".pi", ".agents", ".ssh", "node_modules"].includes(lower) &&
    lower !== ".env" && !lower.startsWith(".env.");
}

function safeTarget(cwd: string, value: string): string | null {
  if (!value || value.startsWith("@") || value.startsWith("~") || value.includes("\0")) return null;
  const root = realpathSync(cwd);
  const target = resolve(root, value);
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return null;
  if (!rel) return "";
  const parts = rel.split(sep);
  if (!parts.every(safePart)) return null;
  let current = root;
  for (const part of parts) {
    current = resolve(current, part);
    try {
      if (lstatSync(current).isSymbolicLink() || relative(current, realpathSync(current))) return null;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") break;
      return null;
    }
  }
  return parts.join("/");
}

export default function(pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    try {
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      if (config?.version !== 1 || !Array.isArray(config.allowedPaths) ||
          (!["read-only", "worker", "no-tools"].includes(config.access))) return deny("Invalid factory policy");
      if (config.access === "no-tools") return deny("Tools disabled for plan repair");
      const reading = event.toolName === "read" || event.toolName === "ls";
      const writing = event.toolName === "write" || event.toolName === "edit";
      if (!reading && !(writing && config.access === "worker")) return deny("Tool unavailable in factory role");
      const input = event.input as Record<string, unknown>;
      const raw = typeof input.path === "string" ? input.path : event.toolName === "ls" ? "." : "";
      const path = safeTarget(ctx.cwd, raw);
      if (path === null || (writing && !path)) return deny("Path unavailable in factory role");
      if (writing && !config.allowedPaths.some((scope: unknown) =>
        typeof scope === "string" && (scope.endsWith("/") ? path.startsWith(scope) : path === scope))) return deny("Path outside task write scope");
      const scope = reading ? "filesystem.read.workspace" : "filesystem.write.workspace";
      const effect = config.policy?.rules?.[scope] ?? "ask";
      if (effect === "allow") return undefined;
      if (effect !== "ask" || !ctx.hasUI) return deny("Blocked by owner policy");
      const confirmed = await ctx.ui.confirm("Factory permission", (reading ? "Read " : "Write ") + path);
      return confirmed ? undefined : deny("Blocked by owner");
    } catch {
      return deny("Factory policy could not be evaluated");
    }
  });
}
`;

export async function writePiFactoryGate(agentDir: string, access: PiFactoryAccess, policy: PermissionPolicy): Promise<void> {
  if (!["read-only", "worker", "no-tools"].includes(access.access) ||
      !Array.isArray(access.allowedPaths) ||
      !access.allowedPaths.every(path => typeof path === "string" && path.length > 0)) throw new Error("Invalid factory access");
  const directory = join(agentDir, "extensions");
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(join(agentDir, "kripl-factory-access.json"), JSON.stringify({ version: 1, ...access, policy }), { encoding: "utf8", mode: 0o600 }),
    writeFile(join(directory, "kripl-factory-access.ts"), EXTENSION_SOURCE, { encoding: "utf8", mode: 0o600 })
  ]);
}
