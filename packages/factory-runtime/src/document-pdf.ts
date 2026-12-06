import {
  DocumentExtractionError,
  MAX_EXTRACTED_TEXT_BYTES,
  MAX_PDF_STREAMS,
  MAX_PDF_STREAM_DECODED_BYTES,
  decompressBounded
} from "./document-limits.js";

const STREAM_PATTERN = /(?:^|[^A-Za-z0-9])stream[ \t\r\n]+/g;
const NUMBER_PATTERN = /[-+]?(?:\d+\.?\d*|\.\d+)/y;
const KEYWORD_PATTERN = /[A-Za-z'"*][A-Za-z'"*0-9_]*/y;
const INLINE_IMAGE_END_PATTERN = /(?:\s|^)EI(?=\s|$)/y;

const TEXT_FILTERS = new Set(["FlateDecode", "ASCIIHexDecode", "RunLengthDecode"]);
const IMAGE_FILTERS = new Set([
  "DCTDecode",
  "JPXDecode",
  "JBIG2Decode",
  "CCITTFaxDecode",
  "A85Decode",
  "AHxDecode"
]);

function hexDigitValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  return -1;
}

function decodeAsciiHexStream(data: Buffer, label: string): Buffer {
  const out: number[] = [];
  let nibble = -1;
  for (const byte of data) {
    if (byte === 0x3e) break;
    const value = hexDigitValue(byte);
    if (value === -1) continue;
    if (nibble === -1) {
      nibble = value;
    } else {
      out.push((nibble << 4) | value);
      nibble = -1;
    }
  }
  if (nibble !== -1) out.push(nibble << 4);
  if (out.length > MAX_PDF_STREAM_DECODED_BYTES) {
    throw new DocumentExtractionError(`${label}: decoded stream exceeds the size limit`);
  }
  return Buffer.from(out);
}

function decodeRunLengthStream(data: Buffer, label: string): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const control = data[i]!;
    i += 1;
    if (control === 128) break;
    if (control < 128) {
      const count = control + 1;
      if (i + count > data.length) {
        throw new DocumentExtractionError(`${label}: truncated RunLengthDecode stream`);
      }
      for (let j = 0; j < count; j += 1) out.push(data[i + j]!);
      i += count;
    } else {
      if (i >= data.length) {
        throw new DocumentExtractionError(`${label}: truncated RunLengthDecode stream`);
      }
      const value = data[i]!;
      i += 1;
      const count = 257 - control;
      for (let j = 0; j < count; j += 1) out.push(value);
    }
    if (out.length > MAX_PDF_STREAM_DECODED_BYTES) {
      throw new DocumentExtractionError(`${label}: decoded stream exceeds the size limit`);
    }
  }
  return Buffer.from(out);
}

function parseLiteralString(content: string, start: number): { value: Buffer; end: number } {
  const bytes: number[] = [];
  let i = start + 1;
  let depth = 1;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "\\") {
      const esc = content[i + 1];
      i += 2;
      if (esc === undefined) break;
      if (esc === "n") bytes.push(0x0a);
      else if (esc === "r") bytes.push(0x0d);
      else if (esc === "t") bytes.push(0x09);
      else if (esc === "b") bytes.push(0x08);
      else if (esc === "f") bytes.push(0x0c);
      else if (esc === "\n") {
        continue;
      } else if (esc === "\r") {
        if (content[i] === "\n") i += 1;
        continue;
      } else if (esc >= "0" && esc <= "7") {
        let octal = esc;
        while (
          octal.length < 3 &&
          content[i] !== undefined &&
          content[i]! >= "0" &&
          content[i]! <= "7"
        ) {
          octal += content[i];
          i += 1;
        }
        bytes.push(parseInt(octal, 8) & 0xff);
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
      }
      continue;
    }
    if (ch === "(") {
      depth += 1;
      bytes.push(0x28);
      i += 1;
      continue;
    }
    if (ch === ")") {
      i += 1;
      depth -= 1;
      if (depth === 0) return { value: Buffer.from(bytes), end: i };
      bytes.push(0x29);
      continue;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }
  throw new DocumentExtractionError("unterminated literal string in PDF content stream");
}

interface PendingItem {
  kind: "str" | "num" | "arr";
  text?: string;
  number?: number;
  items?: PendingItem[];
}

function normalizePdfText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractTextOperators(content: string): string {
  const out: string[] = [];
  let length = 0;
  const emit = (value: string): void => {
    if (value.length === 0) return;
    length += value.length;
    if (length > MAX_EXTRACTED_TEXT_BYTES) {
      throw new DocumentExtractionError("extracted PDF text exceeds the size limit");
    }
    out.push(value);
  };
  let pending: PendingItem[] = [];
  let inArray = false;
  let arrayItems: PendingItem[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "%") {
      while (i < content.length && content[i] !== "\n" && content[i] !== "\r") i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\u0000") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      const parsed = parseLiteralString(content, i);
      i = parsed.end;
      const text = parsed.value.toString("latin1");
      if (inArray) arrayItems.push({ kind: "str", text });
      else pending.push({ kind: "str", text });
      continue;
    }
    if (ch === "<" && content[i + 1] === "<") {
      const close = content.indexOf(">>", i + 2);
      i = close === -1 ? content.length : close + 2;
      continue;
    }
    if (ch === "<") {
      const close = content.indexOf(">", i + 1);
      if (close === -1) {
        throw new DocumentExtractionError("unterminated hex string in PDF content stream");
      }
      const hex = content.slice(i + 1, close).replace(/[^0-9a-fA-F]/g, "");
      const padded = hex.length % 2 === 0 ? hex : `${hex}0`;
      const text = Buffer.from(padded, "hex").toString("latin1");
      i = close + 1;
      if (inArray) arrayItems.push({ kind: "str", text });
      else pending.push({ kind: "str", text });
      continue;
    }
    if (ch === ">") {
      i += 1;
      continue;
    }
    if (ch === "/") {
      i += 1;
      while (i < content.length && !/[\s()[\]{}<>/%]/.test(content[i]!)) i += 1;
      continue;
    }
    if (ch === "[") {
      if (inArray) {
        throw new DocumentExtractionError("nested arrays in PDF content stream");
      }
      inArray = true;
      arrayItems = [];
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (!inArray) {
        i += 1;
        continue;
      }
      inArray = false;
      pending.push({ kind: "arr", items: arrayItems });
      arrayItems = [];
      i += 1;
      continue;
    }
    NUMBER_PATTERN.lastIndex = i;
    const numberMatch = NUMBER_PATTERN.exec(content);
    if (numberMatch !== null) {
      const value = Number.parseFloat(numberMatch[0]);
      i += numberMatch[0].length;
      if (Number.isFinite(value)) {
        if (inArray) arrayItems.push({ kind: "num", number: value });
        else pending.push({ kind: "num", number: value });
      }
      continue;
    }
    KEYWORD_PATTERN.lastIndex = i;
    const keywordMatch = KEYWORD_PATTERN.exec(content);
    if (keywordMatch !== null) {
      const keyword = keywordMatch[0];
      i += keyword.length;
      if (keyword === "BI") {
        INLINE_IMAGE_END_PATTERN.lastIndex = i;
        const endMatch = INLINE_IMAGE_END_PATTERN.exec(content);
        i = endMatch === null ? content.length : endMatch.index + endMatch[0].length;
        continue;
      }
      if (inArray) {
        pending = [];
        continue;
      }
      const strings = pending.filter((item) => item.kind === "str").map((item) => item.text!);
      const numbers = pending.filter((item) => item.kind === "num").map((item) => item.number!);
      if (keyword === "Tj") {
        for (const text of strings) emit(text);
      } else if (keyword === "TJ") {
        for (const item of pending) {
          if (item.kind !== "arr" || item.items === undefined) continue;
          for (const sub of item.items) {
            if (sub.kind === "str" && sub.text !== undefined) emit(sub.text);
          }
        }
      } else if (keyword === "'" || keyword === "\"") {
        emit("\n");
        for (const text of strings) emit(text);
      } else if (keyword === "T*" || keyword === "ET" || keyword === "BT") {
        emit("\n");
      } else if (keyword === "Td" || keyword === "TD") {
        const ty = numbers.length >= 2 ? numbers[numbers.length - 2] : undefined;
        if (ty !== undefined && ty < 0) emit("\n");
      }
      pending = [];
      continue;
    }
    i += 1;
  }
  return out.join("");
}

function findEndStream(content: string, from: number): number {
  let idx = content.indexOf("endstream", from);
  while (idx !== -1) {
    const before = idx > 0 ? content.charCodeAt(idx - 1) : -1;
    if (before === 10 || before === 13) return idx;
    idx = content.indexOf("endstream", idx + 1);
  }
  return -1;
}

function parseStreamFilters(dict: string): string[] {
  const arrayMatch = /\/Filter\s*\[([^\]]*)\]/.exec(dict);
  if (arrayMatch !== null) {
    const names: string[] = [];
    const namePattern = /\/([A-Za-z0-9_]+)/g;
    let match: RegExpExecArray | null;
    while ((match = namePattern.exec(arrayMatch[1]!)) !== null) {
      names.push(match[1]);
    }
    return names;
  }
  const singleMatch = /\/Filter\s*\/([A-Za-z0-9_]+)/.exec(dict);
  return singleMatch === null ? [] : [singleMatch[1]!];
}

export async function extractPdfText(bytes: Buffer): Promise<string> {
  const content = bytes.toString("latin1");
  if (!content.startsWith("%PDF-")) {
    throw new DocumentExtractionError("file is not a PDF document");
  }
  if (!content.includes("%%EOF")) {
    throw new DocumentExtractionError("PDF is truncated: end-of-file marker is missing");
  }
  const sections: string[] = [];
  let streamCount = 0;
  STREAM_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STREAM_PATTERN.exec(content)) !== null) {
    const dataStart = match.index + match[0].length;
    const endIdx = findEndStream(content, dataStart);
    if (endIdx === -1) {
      throw new DocumentExtractionError("PDF is truncated: a stream is missing its end marker");
    }
    let dataEnd = endIdx;
    while (dataEnd > dataStart) {
      const ch = content[dataEnd - 1];
      if (ch === "\r" || ch === "\n") dataEnd -= 1;
      else break;
    }
    const dictStart = content.lastIndexOf("<<", match.index);
    if (dictStart === -1) {
      throw new DocumentExtractionError("malformed PDF: stream dictionary is missing");
    }
    const dict = content.slice(dictStart, match.index);
    const isImage = /\/Subtype\s*\/Image/.test(dict);
    const isNonTextObject =
      /\/Type\s*\/(XRef|Metadata|ObjStm)/.test(dict) || /\/FontFile[23]?\b/.test(dict);
    streamCount += 1;
    if (streamCount > MAX_PDF_STREAMS) {
      throw new DocumentExtractionError(`PDF contains too many streams (limit ${MAX_PDF_STREAMS})`);
    }
    if (isImage || isNonTextObject) continue;
    const predictor = /\/Predictor\s+(\d+)/.exec(dict);
    if (predictor !== null && predictor[1] !== "1") {
      throw new DocumentExtractionError(
        `unsupported PDF stream predictor ${predictor[1]}`
      );
    }
    const filters = parseStreamFilters(dict);
    for (const filter of filters) {
      if (!TEXT_FILTERS.has(filter) && !IMAGE_FILTERS.has(filter)) {
        throw new DocumentExtractionError(`unsupported PDF stream filter "${filter}"`);
      }
    }
    if (filters.some((filter) => IMAGE_FILTERS.has(filter))) {
      if (filters.length > 1) {
        throw new DocumentExtractionError("mixed text/image PDF stream filters are not supported");
      }
      continue;
    }
    let data = bytes.subarray(dataStart, dataEnd);
    for (let f = 0; f < filters.length; f += 1) {
      const filter = filters[f]!;
      if (filter === "FlateDecode") {
        data = await decompressBounded(Buffer.from(data), {
          raw: false,
          maxBytes: MAX_PDF_STREAM_DECODED_BYTES,
          label: "PDF stream"
        });
      } else if (filter === "ASCIIHexDecode") {
        data = decodeAsciiHexStream(data, "PDF stream");
      } else if (filter === "RunLengthDecode") {
        data = decodeRunLengthStream(data, "PDF stream");
      }
    }
    sections.push(extractTextOperators(data.toString("latin1")));
  }
  return normalizePdfText(sections.join("\n"));
}
