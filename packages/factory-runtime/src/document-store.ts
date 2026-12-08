import type { FactoryDocument, FactoryDocumentText } from "@kripl/core";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, lstat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { MAX_DOCX_FILE_BYTES } from "./document-limits.js";
import { extractDocxDocumentText } from "./document-zip.js";

export const FACTORY_DOCUMENT_LIMIT = 128 * 1024;
export const FACTORY_DOCUMENT_CONTEXT_LIMIT = 256 * 1024;
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".csv", ".tsv", ".xml", ".ini", ".log", ".py", ".ts", ".tsx", ".js", ".jsx", ".c", ".h", ".cpp", ".rs", ".go", ".java", ".sql"]);
const PURPOSES = new Set(["requirement", "reference", "artifact"]);

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function decode(bytes: Buffer): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  ensure(!text.includes("\0"), "Binary document is not supported");
  return text;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class FactoryDocumentStore {
  constructor(private readonly root: string) {}

  async importText(path: string, purpose: FactoryDocument["purpose"]): Promise<FactoryDocument> {
    ensure(PURPOSES.has(purpose), "Invalid document purpose");
    const name = basename(path);
    const extension = extname(name).toLowerCase();
    ensure(TEXT_EXTENSIONS.has(extension) || extension === ".docx", "Only UTF-8 text and supported DOCX documents are accepted");
    const source = await this.readBounded(path, extension === ".docx" ? MAX_DOCX_FILE_BYTES : FACTORY_DOCUMENT_LIMIT);
    const bytes = extension === ".docx" ? Buffer.from(await extractDocxDocumentText(source), "utf8") : source;
    ensure(bytes.length <= FACTORY_DOCUMENT_LIMIT, "Extracted document exceeds size limit");
    decode(bytes);
    const hash = digest(bytes);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const target = join(this.root, hash);
    try {
      const file = await open(target, "wx", 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const saved = await this.readBounded(target);
    ensure(digest(saved) === hash, "Document content does not match digest");
    return { id: randomUUID(), name, digest: hash, purpose };
  }

  async read(document: FactoryDocument): Promise<FactoryDocumentText> {
    ensure(/^[a-f0-9]{64}$/.test(document.digest) && PURPOSES.has(document.purpose), "Invalid document reference");
    const bytes = await this.readBounded(join(this.root, document.digest));
    ensure(digest(bytes) === document.digest, "Document content does not match digest");
    return { document: structuredClone(document), text: decode(bytes) };
  }

  async context(documents: readonly FactoryDocument[]): Promise<FactoryDocumentText[]> {
    ensure(documents.length <= 32, "Too many factory documents");
    const result: FactoryDocumentText[] = [];
    let size = 0;
    for (const document of documents) {
      const entry = await this.read(document);
      size += Buffer.byteLength(entry.text, "utf8");
      ensure(size <= FACTORY_DOCUMENT_CONTEXT_LIMIT, "Combined document context exceeds limit");
      result.push(entry);
    }
    return result;
  }

  private async readBounded(path: string, limit = FACTORY_DOCUMENT_LIMIT): Promise<Buffer> {
    const info = await lstat(path);
    ensure(info.isFile() && !info.isSymbolicLink() && info.size <= limit, "Document must be a regular file within size limit");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      ensure(stat.isFile() && stat.size <= limit, "Document must be a regular file within size limit");
      const data = Buffer.alloc(limit + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      ensure(offset <= limit, "Document exceeds size limit");
      return data.subarray(0, offset);
    } finally {
      await file.close();
    }
  }
}
