import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { FactorySqliteStore } from "@kripl/factory-runtime";
import { FactoryHostService } from "./factory-host-service.js";

export const FACTORY_HOST_DIRECTORY = "factory";
export const FACTORY_DATABASE_FILENAME = "factory.sqlite";
export const FACTORY_AGENT_DIRECTORY = "pi-agent";

export function factoryHostDirectory(userDataDir: string): string {
  return join(userDataDir, FACTORY_HOST_DIRECTORY);
}

export function factoryDatabasePath(userDataDir: string): string {
  return join(factoryHostDirectory(userDataDir), FACTORY_DATABASE_FILENAME);
}

export interface FactoryShutdownMarkReport {
  markedRunIds: string[];
  failure: string | null;
}

export interface FactoryHostLifecycle {
  readonly service: FactoryHostService | null;
  readonly startupFailure: string | null;
  markNonFinishedRunsInterrupted(): FactoryShutdownMarkReport;
  dispose(): Promise<void>;
}

function runIsFinished(store: FactorySqliteStore, runId: string): boolean {
  try {
    const state = store.state(runId);
    const tasks = Object.values(state.tasks);
    return (
      state.config !== null &&
      tasks.length > 0 &&
      tasks.every((task) => task.status === "integrated")
    );
  } catch {
    return false;
  }
}

export function markNonFinishedRunsInterrupted(
  databasePath: string
): FactoryShutdownMarkReport {
  const markedRunIds: string[] = [];
  let failure: string | null = null;
  try {
    const store = FactorySqliteStore.open(databasePath);
    try {
      for (const run of store.listRuns()) {
        if (run.draft || run.interrupted) {
          continue;
        }
        if (runIsFinished(store, run.id)) {
          continue;
        }
        try {
          store.markRunInterrupted(run.id);
          markedRunIds.push(run.id);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
      }
    } finally {
      store.close();
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  return { markedRunIds, failure };
}

export function startFactoryHostLifecycle(userDataDir: string): FactoryHostLifecycle {
  const databasePath = factoryDatabasePath(userDataDir);
  let service: FactoryHostService | null = null;
  let startupFailure: string | null = null;
  try {
    mkdirSync(dirname(databasePath), { recursive: true });
    service = new FactoryHostService({
      databasePath,
      agentDir: join(userDataDir, FACTORY_AGENT_DIRECTORY)
    });
  } catch (error) {
    startupFailure = error instanceof Error ? error.message : String(error);
  }
  return {
    get service(): FactoryHostService | null {
      return service;
    },
    get startupFailure(): string | null {
      return startupFailure;
    },
    markNonFinishedRunsInterrupted(): FactoryShutdownMarkReport {
      return markNonFinishedRunsInterrupted(databasePath);
    },
    async dispose(): Promise<void> {
      if (service !== null) {
        await service.dispose();
      }
    }
  };
}