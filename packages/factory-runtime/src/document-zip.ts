import {
  DocumentExtractionError,
  MAX_DECOMPRESSED_ENTRY_BYTES,
  MAX_EXTRACTED_TEXT_BYTES,
  MAX_ZIP_ENTRIES,
  crc32,
  decompressBounded
} from "./document-limits.js";

interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function findEndOfCentralDirectory(bytes: Buffer): number {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) {
      return i;
    }
  }
  return -1;
}

function requireBounds(bytes: Buffer, offset: number, length: number, label: string): void {
  if (offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new DocumentExtractionError(`${label}: truncated ZIP structure`);
  }
}

function readCentralDirectory(bytes: Buffer): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd === -1) {
    throw new DocumentExtractionError("missing ZIP end-of-central-directory record");
  }
  requireBounds(bytes, eocd, 22, "ZIP end-of-central-directory");
  if (bytes.readUInt16LE(eocd + 4) !== 0 || bytes.readUInt16LE(eocd + 6) !== 0 || bytes.readUInt16LE(eocd + 8) !== bytes.readUInt16LE(eocd + 10) || eocd + 22 + bytes.readUInt16LE(eocd + 20) !== bytes.length) throw new DocumentExtractionError("Unsupported split or malformed ZIP archive");
  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new DocumentExtractionError("ZIP64 containers are not supported");
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new DocumentExtractionError(`ZIP contains too many entries (limit ${MAX_ZIP_ENTRIES})`);
  }
  requireBounds(bytes, cdOffset, cdSize, "ZIP central directory");
  if (cdOffset + cdSize !== eocd) throw new DocumentExtractionError("Invalid ZIP central directory");
  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    requireBounds(bytes, pos, 46, "ZIP central directory entry");
    if (
      bytes[pos] !== 0x50 ||
      bytes[pos + 1] !== 0x4b ||
      bytes[pos + 2] !== 0x01 ||
      bytes[pos + 3] !== 0x02
    ) {
      throw new DocumentExtractionError("corrupted ZIP central directory signature");
    }
    const flags = bytes.readUInt16LE(pos + 8);
    const method = bytes.readUInt16LE(pos + 10);
    const crc = bytes.readUInt32LE(pos + 16);
    const compressedSize = bytes.readUInt32LE(pos + 20);
    const uncompressedSize = bytes.readUInt32LE(pos + 24);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const localOffset = bytes.readUInt32LE(pos + 42);
    requireBounds(bytes, pos + 46, nameLen, "ZIP entry name");
    let name = "";
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    } catch {
      throw new DocumentExtractionError("ZIP entry name is not valid UTF-8");
    }
    entries.push({ name, flags, method, crc, compressedSize, uncompressedSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
    if (pos > cdOffset + cdSize) {
      throw new DocumentExtractionError("corrupted ZIP central directory bounds");
    }
  }
  if (pos !== cdOffset + cdSize || new Set(entries.map(entry => entry.name)).size !== entries.length) throw new DocumentExtractionError("Invalid or duplicate ZIP entries");
  return entries;
}

async function readZipEntryBytes(bytes: Buffer, entry: ZipEntry, label: string): Promise<Buffer> {
  if (entry.uncompressedSize > MAX_DECOMPRESSED_ENTRY_BYTES) throw new DocumentExtractionError(label + ": decompressed output exceeds the size limit");
  if ((entry.flags & 0x1) !== 0) {
    throw new DocumentExtractionError(`${label}: encrypted ZIP entries are not supported`);
  }
  if (entry.compressedSize === 0xffffffff || entry.uncompressedSize === 0xffffffff) {
    throw new DocumentExtractionError(`${label}: ZIP64 entries are not supported`);
  }
  requireBounds(bytes, entry.localOffset, 30, `${label} local header`);
  if (
    bytes[entry.localOffset] !== 0x50 ||
    bytes[entry.localOffset + 1] !== 0x4b ||
    bytes[entry.localOffset + 2] !== 0x03 ||
    bytes[entry.localOffset + 3] !== 0x04
  ) {
    throw new DocumentExtractionError(`${label}: corrupted ZIP local header`);
  }
  const nameLen = bytes.readUInt16LE(entry.localOffset + 26);
  const extraLen = bytes.readUInt16LE(entry.localOffset + 28);
  requireBounds(bytes, entry.localOffset + 30, nameLen + extraLen, label + " local name");
  if (bytes.readUInt16LE(entry.localOffset + 6) !== entry.flags || bytes.readUInt16LE(entry.localOffset + 8) !== entry.method || bytes.subarray(entry.localOffset + 30, entry.localOffset + 30 + nameLen).toString("utf8") !== entry.name) throw new DocumentExtractionError(label + ": mismatched local header");
  const dataStart = entry.localOffset + 30 + nameLen + extraLen;
  requireBounds(bytes, dataStart, entry.compressedSize, `${label} compressed data`);
  const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  let data: Buffer;
  if (entry.method === 0) {
    data = Buffer.from(compressed);
  } else if (entry.method === 8) {
    data = await decompressBounded(compressed, {
      raw: true,
      maxBytes: MAX_DECOMPRESSED_ENTRY_BYTES,
      label
    });
  } else {
    throw new DocumentExtractionError(
      `${label}: unsupported ZIP compression method ${entry.method}`
    );
  }
  if (data.length !== entry.uncompressedSize) {
    throw new DocumentExtractionError(`${label}: decompressed size does not match the ZIP record`);
  }
  if (crc32(data) !== entry.crc) {
    throw new DocumentExtractionError(`${label}: CRC mismatch, the archive is corrupted`);
  }
  return data;
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlDocumentText(xml: string): string {
  const parts: string[] = [];
  let total = 0;
  const pattern =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>|<w:tab\s*\/>|<w:br\s*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const token = match[0];
    const text = match[1] !== undefined ? decodeXmlEntities(match[1]) : token.startsWith("<w:tab") ? "\t" : "\n";
    total += text.length;
    if (total > MAX_EXTRACTED_TEXT_BYTES) {
      throw new DocumentExtractionError("extracted DOCX text exceeds the size limit");
    }
    parts.push(text);
  }
  return parts.join("");
}

export async function extractDocxDocumentText(bytes: Buffer): Promise<string> {
  const entries = readCentralDirectory(bytes);
  const documentEntry = entries.find((entry) => entry.name === "word/document.xml");
  if (documentEntry === undefined) {
    throw new DocumentExtractionError("not a DOCX document: word/document.xml is missing");
  }
  const xmlBytes = await readZipEntryBytes(bytes, documentEntry, "word/document.xml");
  let xml: string;
  try {
    xml = new TextDecoder("utf-8", { fatal: true }).decode(xmlBytes);
  } catch {
    throw new DocumentExtractionError("word/document.xml is not valid UTF-8");
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || !/<w:document(?:\s|>)/.test(xml) || /<w:(?:altChunk|object|drawing|pict|del|ins|moveFrom|moveTo)(?:\s|\/?>)/.test(xml)) throw new DocumentExtractionError("DOCX contains unsupported embedded or revision content; export the accepted text first");
  const text = extractXmlDocumentText(xml).trim();
  if (!text || Buffer.byteLength(text, "utf8") > MAX_EXTRACTED_TEXT_BYTES) throw new DocumentExtractionError("DOCX has no usable text or exceeds the extracted text limit");
  return text;
}
