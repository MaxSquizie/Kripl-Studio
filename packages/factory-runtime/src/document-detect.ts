import {
  DocumentExtractionError,
  MAX_DOCX_FILE_BYTES,
  MAX_IMAGE_FILE_BYTES,
  MAX_PDF_FILE_BYTES,
  MAX_TEXT_FILE_BYTES,
  type DocumentFormat,
  type ImageFormat
} from "./document-limits.js";
import { extractPdfText } from "./document-pdf.js";
import { extractDocxDocumentText } from "./document-zip.js";

export function detectImageFormat(bytes: Buffer): ImageFormat | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (bytes.length >= 6) {
    const magic = bytes.subarray(0, 6).toString("latin1");
    if (magic === "GIF87a" || magic === "GIF89a") return "gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "bmp";
  }
  return null;
}

export function detectDocumentFormat(bytes: Buffer): DocumentFormat | null {
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("latin1") === "%PDF-") {
    return "pdf";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  ) {
    return "docx";
  }
  if (detectImageFormat(bytes) !== null) {
    return "image";
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "text";
  } catch {
    return null;
  }
}

export function maxFileBytesForFormat(format: DocumentFormat): number {
  switch (format) {
    case "text":
      return MAX_TEXT_FILE_BYTES;
    case "pdf":
      return MAX_PDF_FILE_BYTES;
    case "docx":
      return MAX_DOCX_FILE_BYTES;
    case "image":
      return MAX_IMAGE_FILE_BYTES;
  }
}

export async function extractDocumentText(
  format: DocumentFormat,
  bytes: Buffer
): Promise<string | null> {
  switch (format) {
    case "text": {
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new DocumentExtractionError("text document is not valid UTF-8");
      }
    }
    case "pdf":
      return extractPdfText(bytes);
    case "docx":
      return extractDocxDocumentText(bytes);
    case "image":
      return null;
  }
}
