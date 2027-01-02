import path from "node:path";

import { isUncontained, openContainedFile } from "./contained-file";
import { languageForName } from "./languages";
import type { DocumentKind } from "../shared/types";
import { mediaKind } from "../shared/media";

const ADDITIONAL_TEXT_EXTENSIONS = new Set([
  ".txt",
  ".log",
  ".csv",
  ".tsv",
  ".env",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
  ".npmrc",
  ".nvmrc",
  ".lock",
  ".vue",
  ".svelte",
  ".astro",
]);

const TEXT_FILENAMES = new Set([
  "makefile",
  "dockerfile",
  "license",
  "license.txt",
  "readme",
  "changelog",
  "authors",
  "contributors",
  "copying",
  "notice",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".env",
  ".prettierrc",
  ".eslintrc",
  ".npmrc",
  ".nvmrc",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tiff",
  ".tif",
  ".svg",
  ".avif",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".zip",
  ".gz",
  ".tar",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".o",
  ".a",
  ".class",
  ".jar",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".mov",
  ".wav",
  ".ogg",
  ".flac",
  ".aac",
  ".webm",
  ".avi",
  ".mkv",
  ".flv",
  ".m4a",
  ".m4v",
  ".bin",
  ".dat",
  ".db",
  ".sqlite",
  ".sqlite3",
]);

const SNIFF_BYTES = 8192;
const NON_PRINTABLE_THRESHOLD = 0.3;

export function isMarkdownPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

// Note: GitHub also registers `.asc` for AsciiDoc, but `.asc` is overwhelmingly
// used for PGP ASCII-armored content (release signatures, public keys), and the
// AsciiDoc community itself recommends against `.asc` for AsciiDoc files. uatu
// deliberately excludes it.
export function isAsciidocPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".adoc") || lower.endsWith(".asciidoc");
}

// `.svg` is not HTML: it stays on the binary image path (an inert `<img>`).
export function isHtmlPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const dotIndex = lower.lastIndexOf(".");
  return dotIndex <= 0 ? "" : lower.slice(dotIndex);
}

function isKnownText(name: string): boolean {
  const lower = name.toLowerCase();
  if (TEXT_FILENAMES.has(lower)) {
    return true;
  }

  const ext = extensionOf(lower);
  if (!ext) {
    return false;
  }

  if (ADDITIONAL_TEXT_EXTENSIONS.has(ext)) {
    return true;
  }

  return languageForName(lower) !== undefined;
}

function isKnownBinary(name: string): boolean {
  const ext = extensionOf(name);
  return ext.length > 0 && BINARY_EXTENSIONS.has(ext);
}

export function classifyFileName(fileName: string): DocumentKind | null {
  if (mediaKind(fileName)) return "binary";
  if (isMarkdownPath(fileName)) {
    return "markdown";
  }

  if (isAsciidocPath(fileName)) {
    return "asciidoc";
  }

  if (isHtmlPath(fileName)) {
    return "html";
  }

  if (isKnownText(fileName)) {
    return "text";
  }

  if (isKnownBinary(fileName)) {
    return "binary";
  }

  return null;
}

// A single-file root trusts its parent. Directory scans pass the watch root
// so the sniff also checks every intervening directory.
export async function classifyFile(absolutePath: string, name?: string, rootPath = path.dirname(absolutePath)): Promise<DocumentKind> {
  return classifyFileName(name ?? path.basename(absolutePath)) ?? await sniffBinary(absolutePath, rootPath);
}

async function sniffBinary(absolutePath: string, rootPath: string): Promise<DocumentKind> {
  let handle;
  try {
    ({ handle } = await openContainedFile(rootPath, absolutePath));
  } catch (error) {
    if (isUncontained(error)) throw error;
    return "binary";
  }

  try {
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
    return sniffBinaryBytes(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// The same sniff over bytes already in memory (a blob read from Git for a
// pull request's file view): only the first SNIFF_BYTES are looked at.
export function sniffBinaryBytes(bytes: Uint8Array): "text" | "binary" {
  const length = Math.min(bytes.length, SNIFF_BYTES);
  if (length === 0) {
    return "text";
  }

  let nonPrintable = 0;
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[i]!;
    if (byte === 0) {
      return "binary";
    }

    const isAllowedControl = byte === 0x09 || byte === 0x0a || byte === 0x0d;
    const isLowControl = byte < 0x20 && !isAllowedControl;
    const isDel = byte === 0x7f;
    if (isLowControl || isDel) {
      nonPrintable += 1;
    }
  }

  return nonPrintable / length > NON_PRINTABLE_THRESHOLD ? "binary" : "text";
}

// Classifies a file whose bytes are in memory: by name first, then by sniff.
export function classifyBytes(fileName: string, bytes: Uint8Array): DocumentKind {
  return classifyFileName(fileName) ?? sniffBinaryBytes(bytes);
}
