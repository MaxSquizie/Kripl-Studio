import type { FactoryCreateRequest, FactoryDocument, FactoryRunView } from "@kripl/core";
import { FactoryDocumentStore, FactoryGitWorkspace, FactoryRunCatalog, FactorySqliteStore, parseFactoryCreateRequest } from "@kripl/factory-runtime";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export interface FactoryDesktopServiceOptions {
  storageRoot: string;
  isKnownProject(path: string): boolean;
  pickDocuments(): Promise<string[]>;
}

const MAX_PENDING_DOCUMENTS = 128;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function identifier(value: unknown): string {
  ensure(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value), "Invalid factory identity");
  return value;
}

function purpose(value: unknown): FactoryDocument["purpose"] {
  ensure(value === "requirement" || value === "reference" || value === "artifact", "Invalid document purpose");
  return value;
}

export class FactoryDesktopService {
  private readonly documents: FactoryDocumentStore;
  private readonly catalog: FactoryRunCatalog;
  private readonly issued = new Map<string, FactoryDocument>();
  private queue: Promise<void> = Promise.resolve();

  private constructor(private readonly options: FactoryDesktopServiceOptions, private readonly store: FactorySqliteStore) {
    this.documents = new FactoryDocumentStore(join(options.storageRoot, "documents"));
    this.catalog = new FactoryRunCatalog(store, join(options.storageRoot, "workspaces"), this.documents);
  }

  static async open(options: FactoryDesktopServiceOptions): Promise<FactoryDesktopService> {
    await mkdir(options.storageRoot, { recursive: true, mode: 0o700 });
    return new FactoryDesktopService(options, new FactorySqliteStore(join(options.storageRoot, "factory.sqlite")));
  }

  close(): void {
    this.store.close();
  }

  list() {
    return this.catalog.list();
  }

  get(id: unknown): FactoryRunView {
    return this.catalog.get(identifier(id));
  }

  baseRevision(repositoryPath: unknown): Promise<string> {
    ensure(typeof repositoryPath === "string" && this.options.isKnownProject(repositoryPath), "Select a known project");
    return FactoryGitWorkspace.resolveBase(repositoryPath);
  }

  create(value: unknown): Promise<FactoryRunView> {
    return this.serial(async () => {
      const request: FactoryCreateRequest = parseFactoryCreateRequest(value);
      ensure(this.options.isKnownProject(request.repositoryPath), "Select a known project");
      ensure(request.coordinator.approvedCheckIds.length === 0, "Factory check approval is not connected yet");
      const documents = request.documents.map(document => {
        const issued = this.issued.get(document.id);
        ensure(issued && issued.digest === document.digest && issued.name === document.name && issued.purpose === document.purpose, "Select this document through the native file picker");
        return issued;
      });
      const result = await this.catalog.create({ ...request, documents });
      for (const document of documents) this.issued.delete(document.id);
      return result;
    });
  }

  pick(value: unknown): Promise<FactoryDocument[]> {
    return this.serial(async () => {
      const kind = purpose(value);
      const paths = await this.options.pickDocuments();
      ensure(paths.length <= 32, "Select at most 32 documents");
      ensure(paths.length + this.issued.size <= MAX_PENDING_DOCUMENTS, "Too many pending documents; restart the app to clear unassigned selections");
      const result: FactoryDocument[] = [];
      for (const path of paths) result.push(await this.documents.importText(path, kind));
      for (const document of result) this.issued.set(document.id, document);
      return structuredClone(result);
    });
  }

  read(runId: unknown, documentId: unknown) {
    return this.catalog.readDocument(identifier(runId), identifier(documentId));
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}
