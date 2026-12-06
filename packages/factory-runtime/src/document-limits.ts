import { createInflate, createInflateRaw } from "node:zlib";

export const MAX_TEXT_FILE_BYTES = 128 * 1024;
export const MAX_PDF_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_DOCX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_DECOMPRESSED_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_EXTRACTED_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_PDF_STREAM_DECODED_BYTES = 4 * 1024 * 1024;
export const MAX_PDF_STREAMS = 4096;
export const MAX_ZIP_ENTRIES = 4096;

export type DocumentFormat = "text" | "pdf" | "docx" | "image";

export type ImageFormat = "png" | "jpeg" | "gif" | "webp" | "bmp";

export class DocumentFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentFormatError";
  }
}

export class DocumentExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentExtractionError";
  }
}

export async function decompressBounded(
  data: Buffer,
  options: { raw: boolean; maxBytes: number; label: string }
): Promise<Buffer> {
  const stream = options.raw ? createInflateRaw() : createInflate();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const part = chunk as Buffer;
      total += part.length;
      if (total > options.maxBytes) {
        stream.destroy();
        throw new DocumentExtractionError(
          `${options.label}: decompressed output exceeds the ${options.maxBytes} byte limit`
        );
      }
      chunks.push(part);
    }
  } catch (error) {
    stream.destroy();
    if (error instanceof DocumentExtractionError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new DocumentExtractionError(`${options.label}: corrupted compressed data (${detail})`);
  }
  return Buffer.concat(chunks, total);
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
