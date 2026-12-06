import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  DocumentExtractionError,
  type DocumentFormat
} from "./document-limits.js";
import { detectDocumentFormat, extractDocumentText, maxFileBytesForFormat } from "./document-detect.js";

export const MAX_STORE_DOCUMENTS = 256;
export const MAX_STORE_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_DOCUMENT_TEXT_TOTAL_BYTES = 256 * 1024;

const MAX_NAME_LENGTH = 512;
const MAX_ID_LENGTH = 256;
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const DOCUMENT_ROLES = ["requirement", "reference", "artifact"] as const;

export type DocumentRole = (typeof DOCUMENT_ROLES)[number];

export class DocumentStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentStoreError";
  }
}

export interface DocumentImportInput {
  id: string;
  name: string;
  role: DocumentRole;
  format: DocumentFormat;
  sourcePath: string;
}

export interface StoredDocumentRecord {
  id: string;
  name: string;
  role: DocumentRole;
  format: DocumentFormat;
  sourcePath: string;
  digest: string;
  byteLength: number;
  importedAt: number;
  textDigest: string | null;
}

interface DocumentManifest {
  version: 1;
  documents: StoredDocumentRecord[];
}

function isDocumentRole(value: unknown): value is DocumentRole {
  return typeof value === "string" && (DOCUMENT_ROLES as readonly string[]).includes(value);
}

function isDocumentFormat(value: unknown): value is DocumentFormat {
  return (
    typeof value === "string" && ["text", "pdf", "docx", "image"].includes(value)
  );
}

function validateRecord(value: unknown): StoredDocumentRecord {
  if (typeof value !== "object" || value === null) {
    throw new DocumentStoreError("document manifest contains a malformed record");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    !isDocumentRole(record.role) ||
    !isDocumentFormat(record.format) ||
    typeof record.sourcePath !== "string" ||
    typeof record.digest !== "string" ||
    !DIGEST_PATTERN.test(record.digest) ||
    typeof record.byteLength !== "number" ||
    !Number.isInteger(record.byteLength) ||
    record.byteLength < 0 ||
    typeof record.importedAt !== "number" ||
    !Number.isFinite(record.importedAt) ||
    !(record.textDigest === null || (typeof record.textDigest === "string" && DIGEST_PATTERN.test(record.textDigest)))
  ) {
    throw new DocumentStoreError("document manifest contains a malformed record");
  }
  return {
    id: record.id,
    name: record.name,
    role: record.role,
    format: record.format,
    sourcePath: record.sourcePath,
    digest: record.digest,
    byteLength: record.byteLength,
    importedAt: record.importedAt,
    textDigest: record.textDigest
  };
}

function validateImportInput(input: DocumentImportInput): void {
  if (
    typeof input.id !== "string" ||
    !DOCUMENT_ID_PATTERN.test(input.id) ||
    input.id.length > MAX_ID_LENGTH
  ) {
    throw new DocumentStoreError(
      `invalid document id "${String(input.id)}"`
    );
  }
  if (typeof input.name !== "string" || input.name.trim().length === 0 || input.name.length > MAX_NAME_LENGTH) {
    throw new DocumentStoreError(`document "${input.id}" requires a name of 1..${MAX_NAME_LENGTH} characters`);
  }
  if (!isDocumentRole(input.role)) {
    throw new DocumentStoreError(`document "${input.id}" has an unknown role`);
  }
  if (!isDocumentFormat(input.format)) {
    throw new DocumentStoreError(`document "${input.id}" has an unknown format`);
  }
  if (typeof input.sourcePath !== "string" || input.sourcePath.length === 0) {
    throw new DocumentStoreError(`document "${input.id}" requires a source path`);
  }
}

async function readFileBounded(sourcePath: string, maxBytes: number, label: string): Promise<Buffer> {
  const handle = await open(sourcePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new DocumentStoreError(`${label} is not a regular file`);
    }
    if (stat.size > maxBytes) {
      throw new DocumentStoreError(`${label} exceeds the ${maxBytes} byte limit`);
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset);
      if (bytesRead === 0) {
        throw new DocumentStoreError(`${label} changed while being read`);
      }
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

async function writeFileAtomic(target: string, data: Buffer): Promise<void> {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, target);
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export class FactoryDocumentStore {
  readonly root: string;

  private readonly maxDocuments: number;

  constructor(root: string, options: { maxDocuments?: number } = {}) {
    if (typeof root !== "string" || root.length === 0) {
      throw new DocumentStoreError("document store root must be a non-empty path");
    }
    const maxDocuments = options.maxDocuments ?? MAX_STORE_DOCUMENTS;
    if (!Number.isInteger(maxDocuments) || maxDocuments <= 0) {
      throw new DocumentStoreError("maxDocuments must be a positive integer");
    }
    this.root = path.resolve(root);
    this.maxDocuments = maxDocuments;
  }

  private manifestPath(): string {
    return path.join(this.root, "manifest.json");
  }

  private blobPath(digest: string): string {
    return path.join(this.root, `${digest}.bin`);
  }

  private textPath(digest: string): string {
    return path.join(this.root, `${digest}.txt`);
  }

  private async loadManifest(): Promise<DocumentManifest> {
    let raw: string;
    try {
      raw = await readFile(this.manifestPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, documents: [] };
      }
      throw new DocumentStoreError(`document manifest is unreadable: ${(error as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new DocumentStoreError("document manifest is corrupted");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { version?: unknown }).version !== 1 ||
      !Array.isArray((parsed as { documents?: unknown }).documents)
    ) {
      throw new DocumentStoreError("document manifest is corrupted");
    }
    const documents = ((parsed as { documents: unknown[] }).documents).map(validateRecord);
    const ids = new Set<string>();
    for (const record of documents) {
      if (ids.has(record.id)) {
        throw new DocumentStoreError(`document manifest contains duplicate id "${record.id}"`);
      }
      ids.add(record.id);
    }
    return { version: 1, documents };
  }

  private async saveManifest(manifest: DocumentManifest): Promise<void> {
    await writeFileAtomic(this.manifestPath(), Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
  }

  async listDocuments(): Promise<StoredDocumentRecord[]> {
    const manifest = await this.loadManifest();
    return manifest.documents.map((record) => ({ ...record }));
  }

  async importDocument(input: DocumentImportInput): Promise<StoredDocumentRecord> {
    validateImportInput(input);
    await mkdir(this.root, { recursive: true });
    const manifest = await this.loadManifest();
    const existing = manifest.documents.find((record) => record.id === input.id);
    if (manifest.documents.length >= this.maxDocuments && existing === undefined) {
      throw new DocumentStoreError(`document store limit of ${this.maxDocuments} documents reached`);
    }
    const maxBytes = maxFileBytesForFormat(input.format);
    const bytes = await readFileBounded(input.sourcePath, maxBytes, `document "${input.id}"`);
    const detected = detectDocumentFormat(bytes);
    if (detected === null) {
      throw new DocumentStoreError(
        `document "${input.id}" content is not a supported document format`
      );
    }
    if (detected !== input.format) {
      throw new DocumentStoreError(
        `document "${input.id}" declares format "${input.format}" but content is detected as "${detected}"`
      );
    }
    const digest = sha256(bytes);
    if (existing !== undefined) {
      if (existing.digest !== digest) {
        throw new DocumentStoreError(
          `document "${input.id}" is immutable and already bound to different content`
        );
      }
      if (
        existing.name !== input.name.trim() ||
        existing.role !== input.role ||
        existing.format !== input.format
      ) {
        throw new DocumentStoreError(`document "${input.id}" metadata conflicts with the stored record`);
      }
      return { ...existing };
    }
    const textByteTotal =
      manifest.documents
        .filter((record) => record.format === "text")
        .reduce((sum, record) => sum + record.byteLength, 0) +
      (input.format === "text" ? bytes.length : 0);
    if (textByteTotal > MAX_DOCUMENT_TEXT_TOTAL_BYTES) {
      throw new DocumentStoreError(
        `combined text document size exceeds the ${MAX_DOCUMENT_TEXT_TOTAL_BYTES} byte limit`
      );
    }
    const seen = new Set(manifest.documents.map((record) => record.digest));
    const newBlobBytes = seen.has(digest) ? 0 : bytes.length;
    const existingBlobBytes = manifest.documents.reduce((sum, record) => {
      if (record.digest === digest) return sum;
      return seen.has(record.digest) ? sum + record.byteLength : sum;
    }, 0);
    if (existingBlobBytes + newBlobBytes > MAX_STORE_TOTAL_BYTES) {
      throw new DocumentStoreError(
        `stored document content exceeds the ${MAX_STORE_TOTAL_BYTES} byte limit`
      );
    }
    let text: string | null = null;
    try {
      text = await extractDocumentText(input.format, bytes);
    } catch (error) {
      if (error instanceof DocumentExtractionError) throw error;
      throw new DocumentStoreError(
        `document "${input.id}" extraction failed: ${(error as Error).message}`
      );
    }
    const textDigest = text === null ? null : sha256(Buffer.from(text, "utf8"));
    if (!seen.has(digest)) {
      await writeFileAtomic(this.blobPath(digest), bytes);
    }
    if (textDigest !== null && text !== null) {
      const textTarget = this.textPath(textDigest);
      try {
        await readFile(textTarget);
      } catch {
        await writeFileAtomic(textTarget, Buffer.from(text, "utf8"));
      }
    }
    const record: StoredDocumentRecord = {
      id: input.id,
      name: input.name.trim(),
      role: input.role,
      format: input.format,
      sourcePath: input.sourcePath,
      digest,
      byteLength: bytes.length,
      importedAt: Date.now(),
      textDigest
    };
    manifest.documents.push(record);
    await this.saveManifest(manifest);
    return { ...record };
  }

  async readDocument(id: string): Promise<{ record: StoredDocumentRecord; text: string | null }> {
    const manifest = await this.loadManifest();
    const record = manifest.documents.find((candidate) => candidate.id === id);
    if (record === undefined) {
      throw new DocumentStoreError(`unknown document id "${id}"`);
    }
    let blob: Buffer;
    try {
      blob = await readFile(this.blobPath(record.digest));
    } catch {
      throw new DocumentStoreError(`stored content for document "${id}" is missing`);
    }
    if (blob.length !== record.byteLength || sha256(blob) !== record.digest) {
      throw new DocumentStoreError(`stored content integrity check failed for document "${id}"`);
    }
    if (record.textDigest === null) {
      return { record: { ...record }, text: null };
    }
    let textBytes: Buffer;
    try {
      textBytes = await readFile(this.textPath(record.textDigest));
    } catch {
      throw new DocumentStoreError(`extracted text for document "${id}" is missing`);
    }
    if (sha256(textBytes) !== record.textDigest) {
      throw new DocumentStoreError(`extracted text integrity check failed for document "${id}"`);
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(textBytes);
      return { record: { ...record }, text };
    } catch {
      throw new DocumentStoreError(`extracted text for document "${id}" is corrupted`);
    }
  }
}
