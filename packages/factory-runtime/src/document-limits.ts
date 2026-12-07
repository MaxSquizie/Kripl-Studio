import { inflateRaw } from "node:zlib";
import { promisify } from "node:util";

export const MAX_DOCX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_DECOMPRESSED_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_EXTRACTED_TEXT_BYTES = 128 * 1024;
export const MAX_ZIP_ENTRIES = 4096;

export class DocumentExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentExtractionError";
  }
}

const inflate = promisify(inflateRaw);

export async function decompressBounded(data: Buffer, options: { raw: boolean; maxBytes: number; label: string }): Promise<Buffer> {
  if (!options.raw) throw new DocumentExtractionError("Unsupported compression");
  try {
    return await inflate(data, { maxOutputLength: options.maxBytes });
  } catch {
    throw new DocumentExtractionError(options.label + ": corrupt or oversized compressed data");
  }
}

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
