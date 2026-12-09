// HTTP/1.1 framing for upgrade answers the media boundary relays: where an
// answer's header block ends, and where a refused answer's body ends. Pure
// parsing over bytes, with no sockets, so it is tested on its own.

/** Finds the end (CRLF CRLF) of an answer's header block across reads, keeping
 * at most `limit` bytes of it. `feed` returns the finished block and the bytes
 * after it, "pending" while it is unfinished, or "overflow" once it would
 * pass the limit; `onLength` reports how many bytes are kept. */
export function createAnswerHeadScanner(limit: number, onLength: (length: number) => void) {
  let chunks: Buffer[] = [], length = 0, terminatorBytesMatched = 0;
  const setLength = (next: number) => { length = next; onLength(next); };
  return {
    reset() { chunks = []; terminatorBytesMatched = 0; if (length) setLength(0); },
    /** The bytes of an unfinished block, which are then no longer kept. */
    takeUnfinished(): Buffer { const unfinished = Buffer.concat(chunks); this.reset(); return unfinished; },
    feed(data: Buffer): { block: Buffer; rest: Buffer } | "pending" | "overflow" {
      // The block, terminator included, must end within the budget the
      // earlier reads left, so the search never goes past it: a terminator
      // straddling the edge is matched from the bytes before it, which the
      // scanner remembers, and one that would end past it is overflow.
      const window = Math.min(data.length, limit - length);
      let end = -1;
      for (let k = 0; k < window; k++) {
        const byte = data[k]!;
        terminatorBytesMatched = byte === (terminatorBytesMatched % 2 === 0 ? 0x0d : 0x0a) ? terminatorBytesMatched + 1 : byte === 0x0d ? 1 : 0;
        if (terminatorBytesMatched === 4) { end = k + 1; break; }
      }
      if (end < 0 && data.length > window) { this.reset(); return "overflow"; }
      if (end < 0) { chunks.push(data); setLength(length + data.length); return "pending"; }
      const block = Buffer.concat([...chunks, data.subarray(0, end)]);
      this.reset();
      return { block, rest: data.subarray(end) };
    },
  };
}

/** Tracks where an HTTP/1.1 answer's body ends as its bytes pass through.
 * `feed` returns how many leading bytes of `data` belong to the body; `done`
 * turns true at its end; `framed` turns false once the framing is broken or
 * out of bounds, leaving the answer to end with the connection. */
export type BodyFramingTracker = { feed: (data: Buffer) => number; readonly done: boolean; readonly framed: boolean };

/** The characters of an HTTP token (RFC 9110 5.6.2): field names, transfer
 * codings and chunk extension names and values. Every token pattern below is
 * built from this one class, compiled once. */
const TOKEN_CLASS = "[!#$%&'*+.^_`|~0-9A-Za-z-]";
const TOKEN = new RegExp(`^${TOKEN_CLASS}+$`);
const TOKEN_CHAR = new RegExp(`^${TOKEN_CLASS}$`);
/** The one field-value byte rule (RFC 9110 5.5, RFC 9112 4): HTAB, SP, VCHAR
 * and obs-text, so no CR, LF, NUL or other control. Header values, their
 * continuation lines, trailer values, quoted chunk-extension values and the
 * status line's reason phrase are all judged by it. */
const isFieldValueByte = (byte: number) => byte === 0x09 || (byte >= 0x20 && byte !== 0x7f && byte <= 0xff);
const isFieldValueText = (text: string) => {
  for (let i = 0; i < text.length; i++) if (!isFieldValueByte(text.charCodeAt(i))) return false;
  return true;
};
/** Checks one field line byte by byte, whether it is stored (a header
 * line) or streamed (a chunked body's trailer line): a token name directly
 * before the colon, then only field-value bytes. `feedByte` returns false from
 * the first byte that breaks the rule; `complete` says whether the line seen
 * so far is a whole, well-formed field line. */
const createFieldLineCheck = () => {
  let part: "name" | "value" = "name", nameBytes = 0, ok = true;
  return {
    feedByte(byte: number): boolean {
      if (!ok) return false;
      if (part === "value") ok = isFieldValueByte(byte);
      else if (byte === 0x3a && nameBytes > 0) part = "value";
      else if (TOKEN_CHAR.test(String.fromCharCode(byte))) nameBytes++;
      else ok = false;
      return ok;
    },
    get complete() { return ok && part === "value"; },
  };
};
/** Whether a header line is well formed: a token name directly before the
 * colon, then only field-value characters. Framing, trailers and the
 * refusal's Connection rewrite all use this one rule (createFieldLineCheck). */
export const isWellFormedFieldLine = (line: string) => {
  const check = createFieldLineCheck();
  for (let i = 0; i < line.length; i++) if (!check.feedByte(line.charCodeAt(i))) return false;
  return check.complete;
};
/** Whether a line is a well-formed continuation (obs-fold): SP or HTAB, then
 * field-value characters. */
const isWellFormedContinuation = (line: string) => (line[0] === " " || line[0] === "\t") && isFieldValueText(line);

/** The status code of a well-formed status line (`HTTP/1.x SP 3DIGIT`, x
 * one digit, then optionally SP and a reason phrase of field-value
 * characters), or undefined. */
export const parseStatusCode = (line: string) => {
  const match = /^HTTP\/1\.\d (\d{3})(?: (.*))?$/s.exec(line);
  return match && isFieldValueText(match[2] ?? "") ? match[1] : undefined;
};

/** Header lines without their well-formed Connection fields. A field is the
 * line and its continuation lines; it is removed only if the line and every
 * continuation are well formed by the field-value byte rule. Anything else,
 * malformed Connection fields included, is kept as it came. */
export function withoutWellFormedConnectionFields(headerLines: string[]): string[] {
  const kept: string[] = [];
  for (let start = 0; start < headerLines.length;) {
    let end = start + 1;
    while (end < headerLines.length && /^[ \t]/.test(headerLines[end]!)) end++;
    const field = headerLines.slice(start, end);
    const removable = isWellFormedFieldLine(field[0]!) && /^connection:/i.test(field[0]!)
      && field.slice(1).every(isWellFormedContinuation);
    if (!removable) kept.push(...field);
    start = end;
  }
  return kept;
}

/** Strips HTTP optional whitespace (SP and HTAB) only, unlike `trim()`, by
 * scanning inward from both ends: linear, whatever runs of spaces the value
 * holds inside. */
export function trimOws(text: string): string {
  const isOws = (index: number) => { const code = text.charCodeAt(index); return code === 0x20 || code === 0x09; };
  let start = 0, end = text.length;
  while (start < end && isOws(start)) start++;
  while (end > start && isOws(end - 1)) end--;
  return text.slice(start, end);
}

/** The end of a final answer's body (RFC 9112 6.3). Malformed framing comes
 * first and always means the connection's close, which `undefined` stands
 * for. Otherwise: no body for a HEAD request or a 204/304; the chunked
 * framing when it is the last of a well-formed transfer-coding list; or a
 * single Content-Length of at most 15 significant digits (an exact number).
 * Anything else is delimited by the connection's close. */
export function createBodyFramingTracker(method: string | undefined, status: string, headerLines: string[]): BodyFramingTracker | undefined {
  // Malformed framing breaks the framing, even of an answer that would have
  // no body: a folded (obs-fold) line, which continues some field this
  // line-by-line reading would get wrong; a bare CR or LF inside a line; a
  // line that is not a token name directly followed by a colon, since
  // whitespace there could hide a framing field; and invalid
  // Transfer-Encoding or Content-Length values (below).
  if (!headerLines.every(isWellFormedFieldLine)) return undefined;
  const values = (name: string) => headerLines.flatMap(line => {
    const colon = line.indexOf(":");
    return line.slice(0, colon).toLowerCase() === name ? [trimOws(line.slice(colon + 1))] : [];
  });
  // Every listed coding must be a plain token (no parameters, no empty
  // element), with chunked only last.
  const transferEncodings = values("transfer-encoding");
  const codings = transferEncodings.join(",").split(",").map(coding => trimOws(coding).toLowerCase());
  if (transferEncodings.length && (!codings.every(coding => TOKEN.test(coding))
    || codings.slice(0, -1).includes("chunked"))) return undefined;
  // A Content-Length is validated even beside a Transfer-Encoding, which
  // still delimits the body when both are valid: a single run of digits.
  const lengths = values("content-length");
  const length = lengths.length === 1 ? /^0*(\d{0,15})$/.exec(lengths[0]!) : null;
  if (lengths.length && !(length && lengths[0] !== "")) return undefined;
  if (method === "HEAD" || status === "204" || status === "304") return fixedBodyEnd(0);
  if (transferEncodings.length) return codings.at(-1) === "chunked" ? chunkedBodyEnd() : undefined;
  return length ? fixedBodyEnd(Number(length[1] || "0")) : undefined;
}
function fixedBodyEnd(length: number): BodyFramingTracker {
  let remaining = length;
  return { get done() { return remaining === 0; }, framed: true,
    feed: data => { const taken = Math.min(remaining, data.length); remaining -= taken; return taken; } };
}
/** Chunk-size lines, chunk data with its CRLF, then trailer lines up to an
 * empty one, every line ended by CRLF. Lines are never stored; each byte
 * advances a small state machine, so extensions and trailers may be of any
 * length. A chunk size's hex digits are read, leading zeroes skipped and at
 * most 13 significant ones kept (an exact number). Extensions follow RFC 9112
 * 7.1.1: `;` then a token name, optionally `=` and a token or quoted-string
 * value; spaces or tabs are allowed only before a `;` and around `=`, so a
 * size line may not end in them. Trailer lines must be well-formed
 * field lines. Anything else (a bare LF, a CR not before LF, an empty or
 * nameless extension, a trailer that is no field line, a chunk not followed
 * by CRLF) stops the tracking, leaving the answer to end with the connection. */
function chunkedBodyEnd(): BodyFramingTracker {
  let state: "size" | "data" | "data-end" | "trailer" | "done" | "unframed" = "size";
  // Within a size line: the digits, spaces or tabs after them, then
  // extensions; within a trailer line: its name, then its value.
  let sizePart: "digits" | "space" | "before-name" | "name" | "after-name" | "before-value" | "token-value"
    | "quoted" | "quoted-escape" | "quoted-done" | "after-value" = "digits";
  let trailerLine = createFieldLineCheck();
  // The chunk size's hex digits after leading zeroes, and whether it had any.
  let significantHex = "", sawSizeDigit = false, lineHasBytes = false, remaining = 0, afterCr = false;
  const isToken = (char: string) => TOKEN_CHAR.test(char);
  const isBws = (char: string) => char === " " || char === "\t";
  const lineEnd = () => {
    if (state === "size") {
      // BWS is allowed only before a `;` or around `=` (RFC 9112 7.1.1), so a
      // line may not end in it.
      const sizeLineComplete = sawSizeDigit && ["digits", "name", "token-value", "quoted-done"].includes(sizePart);
      if (!sizeLineComplete) state = "unframed";
      else state = (remaining = significantHex === "" ? 0 : Number.parseInt(significantHex, 16)) === 0 ? "trailer" : "data";
    } else if (state === "data-end") state = "size";
    else if (!lineHasBytes) state = "done";
    else if (!trailerLine.complete) state = "unframed";
    sizePart = "digits"; trailerLine = createFieldLineCheck(); significantHex = ""; sawSizeDigit = false; lineHasBytes = false;
  };
  // After the size's digits or an extension value: spaces or tabs (staying
  // in `spaceState`), then only a `;`.
  const thenOnlySemicolon = <S extends "space" | "after-value">(spaceState: S) => (char: string) =>
    isBws(char) ? spaceState : char === ";" ? "before-name" as const : "unframed" as const;
  const afterSize = thenOnlySemicolon("space");
  // After an extension name: spaces or tabs, another `;`, or `=` and a value.
  const afterName = (char: string) => isBws(char) ? "after-name" as const : char === ";" ? "before-name" as const
    : char === "=" ? "before-value" as const : "unframed" as const;
  const afterValue = thenOnlySemicolon("after-value");
  const sizeByte = (byte: number) => {
    const char = String.fromCharCode(byte);
    const next = (() => {
      switch (sizePart) {
        case "digits":
          if (/[0-9a-fA-F]/.test(char)) {
            sawSizeDigit = true;
            if (significantHex !== "" || char !== "0") { significantHex += char; if (significantHex.length > 13) return "unframed"; }
            return "digits";
          }
          return sawSizeDigit ? afterSize(char) : "unframed";
        case "space": return afterSize(char);
        case "before-name": return isBws(char) ? "before-name" : isToken(char) ? "name" : "unframed";
        case "name": return isToken(char) ? "name" : afterName(char);
        case "after-name": return afterName(char);
        case "before-value": return isBws(char) ? "before-value" : char === "\"" ? "quoted" : isToken(char) ? "token-value" : "unframed";
        case "token-value": return isToken(char) ? "token-value" : afterValue(char);
        case "quoted":
          if (char === "\"") return "quoted-done";
          if (char === "\\") return "quoted-escape";
          return isFieldValueByte(byte) ? "quoted" : "unframed";
        case "quoted-escape": return isFieldValueByte(byte) ? "quoted" : "unframed";
        case "quoted-done": return afterValue(char);
        case "after-value": return afterValue(char);
      }
    })();
    if (next === "unframed") state = "unframed"; else sizePart = next;
  };
  const trailerByte = (byte: number) => { if (!trailerLine.feedByte(byte)) state = "unframed"; };
  return { get done() { return state === "done"; }, get framed() { return state !== "unframed"; }, feed: data => {
    let i = 0;
    while (i < data.length && state !== "done") {
      if (state === "unframed") return data.length;
      if (state === "data") {
        const taken = Math.min(remaining, data.length - i); i += taken; remaining -= taken;
        if (remaining === 0) state = "data-end";
        continue;
      }
      const byte = data[i++]!;
      if (afterCr) { afterCr = false; if (byte === 0x0a) lineEnd(); else state = "unframed"; continue; }
      if (byte === 0x0d) { afterCr = true; continue; }
      if (byte === 0x0a) { state = "unframed"; continue; }
      // Chunk data must be followed by CRLF at once: any other byte there
      // stops the framing now, not at the next line end.
      if (state === "data-end") { state = "unframed"; continue; }
      if (state === "size") sizeByte(byte);
      else if (state === "trailer") trailerByte(byte);
      lineHasBytes = true;
    }
    return i;
  } };
}
