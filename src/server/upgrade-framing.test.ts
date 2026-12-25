import { expect, test } from "bun:test";
import { createAnswerHeadScanner, createBodyFramingTracker, isWellFormedFieldLine, parseStatusCode, trimOws, withoutWellFormedConnectionFields } from "./upgrade-framing";

test("a Connection continuation with a control byte keeps the whole field", () => {
  expect(withoutWellFormedConnectionFields(["Connection: keep-alive", "  , up\u0000grade", "X-A: 1"])).toEqual(["Connection: keep-alive", "  , up\u0000grade", "X-A: 1"]);
  expect(withoutWellFormedConnectionFields(["Connection: keep-alive", "\t, up\u007fgrade"])).toEqual(["Connection: keep-alive", "\t, up\u007fgrade"]);
  expect(withoutWellFormedConnectionFields(["Connection: keep-alive", "  , upgrade \u00e9"])).toEqual([]);
});

test("only well-formed Connection fields are removed, with continuations that are themselves well formed", () => {
  expect(withoutWellFormedConnectionFields(["Connection: keep-alive", "  , upgrade", "X-A: 1"])).toEqual(["X-A: 1"]);
  // A malformed continuation keeps the whole field as it came.
  expect(withoutWellFormedConnectionFields(["Connection: keep-alive", "  , up\rgrade", "X-A: 1"])).toEqual(["Connection: keep-alive", "  , up\rgrade", "X-A: 1"]);
  // Malformed Connection lines, and continuations of other fields, stay.
  expect(withoutWellFormedConnectionFields(["Connection : close", "Connection: a\rb", "X-B: 1", " more"])).toEqual(["Connection : close", "Connection: a\rb", "X-B: 1", " more"]);
});

test("one line rule and one status-line rule serve framing and the boundary's decisions", () => {
  expect(isWellFormedFieldLine("Connection: close")).toBe(true);
  expect(isWellFormedFieldLine("Connection: keep\ralive")).toBe(false);
  expect(isWellFormedFieldLine("Connection : close")).toBe(false);
  expect(isWellFormedFieldLine(" close")).toBe(false);
  expect(parseStatusCode("HTTP/1.1 101 Switching Protocols")).toBe("101");
  expect(parseStatusCode("HTTP/1.1 204")).toBe("204");
  expect(parseStatusCode("HTTP/1.1 101 Switching\rProtocols")).toBeUndefined();
  expect(parseStatusCode("HTTP/1.1 1011")).toBeUndefined();
  expect(parseStatusCode("HTTP/2 101")).toBeUndefined();
  // Any HTTP/1 minor version, as the status-line rule says.
  expect(parseStatusCode("HTTP/1.2 404 Not Found")).toBe("404");
  expect(parseStatusCode("HTTP/1.10 404")).toBeUndefined();
});

/** Whether a whole chunked body, fed at once, is framed and complete. */
const chunkedBodyFramed = (body: string) => {
  const tracker = createBodyFramingTracker("GET", "404", ["Transfer-Encoding: chunked"])!;
  tracker.feed(Buffer.from(body, "latin1"));
  return tracker.framed && tracker.done;
};

/** Whether an answer with these header lines would be framed. */
const framed = (...lines: string[]) => framedAnswer("GET", "404", ...lines);
const framedAnswer = (method: string, status: string, ...lines: string[]) => createBodyFramingTracker(method, status, lines)?.framed ?? false;

test("framing stays exact up to 15 significant decimal and 13 significant hex digits, and falls back beyond", () => {
  // Bodies this long cannot be sent, so the trackers are asked directly.
  const contentLength = (value: string) => framed(`Content-Length: ${value}`);
  expect(contentLength("999999999999999")).toBe(true);
  expect(contentLength("000999999999999999")).toBe(true);
  expect(contentLength("1000000000000000")).toBe(false);
  const chunkSize = (size: string) => {
    const body = createBodyFramingTracker("GET", "404", ["Transfer-Encoding: chunked"])!;
    body.feed(Buffer.from(`${size}\r\n`));
    return body.framed;
  };
  expect(chunkSize("fffffffffffff")).toBe(true);
  expect(chunkSize("000fffffffffffff")).toBe(true);
  expect(chunkSize("10000000000000")).toBe(false);
});

test("a chunk not followed by CRLF stops the framing at its first stray byte, not at the next line end", () => {
  const tracker = createBodyFramingTracker("GET", "404", ["Transfer-Encoding: chunked"])!;
  tracker.feed(Buffer.from("5\r\nhelloX"));
  expect(tracker.framed).toBe(false);
  // A CR right after the data is still the start of its CRLF.
  const pending = createBodyFramingTracker("GET", "404", ["Transfer-Encoding: chunked"])!;
  pending.feed(Buffer.from("5\r\nhello\r"));
  expect(pending.framed).toBe(true);
});

test("the largest exact sizes are kept exactly: the body ends at exactly that many bytes", () => {
  // No body this long can be sent, so the trackers get stand-ins that have
  // only a length: within a body, both read just that. Reading a byte from
  // one means the tracker took it for framing, so it throws.
  const bytes = (length: number) => new Proxy({ length }, { get(target, property) {
    if (property === "length") return target.length;
    throw new Error(`the tracker read ${String(property)} of body bytes it should only have counted`);
  } }) as unknown as Buffer;
  const largestLength = 999_999_999_999_999; // 15 significant decimal digits
  const byLength = createBodyFramingTracker("GET", "404", [`Content-Length: 000${largestLength}`])!;
  expect(byLength.feed(bytes(largestLength - 1))).toBe(largestLength - 1);
  expect(byLength.done).toBe(false);
  // One byte more than the rest: exactly the last byte is taken, then done.
  expect(byLength.feed(bytes(2))).toBe(1);
  expect(byLength.done).toBe(true);
  const largestChunk = 0xf_ffff_ffff_ffff; // 13 significant hex digits
  const chunked = createBodyFramingTracker("GET", "404", ["Transfer-Encoding: chunked"])!;
  expect(chunked.feed(Buffer.from("000fffffffffffff\r\n"))).toBe(18);
  expect(chunked.feed(bytes(largestChunk - 1))).toBe(largestChunk - 1);
  expect(chunked.feed(bytes(1))).toBe(1);
  // The chunk is complete: its CRLF and the last chunk end the body.
  expect(chunked.feed(Buffer.from("\r\n0\r\n\r\ntail"))).toBe(7);
  expect(chunked.done).toBe(true);
});


test("a folded header line anywhere in the answer head breaks the framing, even for a bodyless answer", () => {
  expect(framed("Content-Length: 5")).toBe(true);
  expect(framedAnswer("HEAD", "404", "Content-Length: 5")).toBe(true);
  expect(framedAnswer("GET", "204")).toBe(true);
  // The fold wins over a bodyless method or status.
  expect(framedAnswer("HEAD", "404", "Content-Length: 5", " 0")).toBe(false);
  expect(framedAnswer("GET", "204", "X-Note: first", " second")).toBe(false);
  // A continuation of the framing field itself, and of an unrelated one.
  expect(framed("Content-Length: 5", " 0")).toBe(false);
  expect(framed("Transfer-Encoding: chunked", "\tgzip")).toBe(false);
  expect(framed("X-Note: first", " second", "Content-Length: 5")).toBe(false);
});

test("a bare CR or LF inside an answer header line breaks the framing", () => {
  expect(framed("X-Note: a\rb", "Content-Length: 5")).toBe(false);
  expect(framed("X-Note: a\nb", "Content-Length: 5")).toBe(false);
  expect(framed("Content-Length: 5\r")).toBe(false);
});

test("Content-Length is validated even beside a valid Transfer-Encoding", () => {
  // Valid together: Transfer-Encoding delimits.
  expect(framed("Transfer-Encoding: chunked", "Content-Length: 5")).toBe(true);
  // The body ends where the chunked framing ends, not at the declared length.
  const both = createBodyFramingTracker("GET", "404", ["Transfer-Encoding: chunked", "Content-Length: 5"])!;
  const chunkedBody = "a\r\n0123456789\r\n0\r\n\r\n";
  expect(both.feed(Buffer.from(chunkedBody.slice(0, 5)))).toBe(5);
  expect(both.done).toBe(false);
  expect(both.feed(Buffer.from(`${chunkedBody.slice(5)}tail`))).toBe(chunkedBody.length - 5);
  expect(both.done).toBe(true);
  // An invalid or duplicated length breaks the framing, bodyless or not.
  expect(framed("Transfer-Encoding: chunked", "Content-Length: abc")).toBe(false);
  expect(framed("Transfer-Encoding: chunked", "Content-Length: 5", "Content-Length: 5")).toBe(false);
  expect(framedAnswer("HEAD", "404", "Transfer-Encoding: chunked", "Content-Length: abc")).toBe(false);
  expect(framedAnswer("GET", "204", "Transfer-Encoding: chunked", "Content-Length: 1x")).toBe(false);
  expect(framedAnswer("GET", "304", "Transfer-Encoding: chunked", "Content-Length: 5", "Content-Length: 6")).toBe(false);
});

test("malformed framing breaks even a bodyless answer's framing", () => {
  // Well-formed framing on HEAD, 204 and 304 still means no body.
  expect(framedAnswer("HEAD", "404", "Content-Length: 5")).toBe(true);
  expect(framedAnswer("GET", "304", "Transfer-Encoding: chunked")).toBe(true);
  // Malformed values, as malformed names and folds already do, break it.
  expect(framedAnswer("HEAD", "404", "Content-Length: abc")).toBe(false);
  expect(framedAnswer("GET", "204", "Content-Length: 5", "Content-Length: 5")).toBe(false);
  expect(framedAnswer("GET", "304", "Transfer-Encoding: chunked, chunked")).toBe(false);
  expect(framedAnswer("HEAD", "404", "Transfer-Encoding: gzip\u00a0, chunked")).toBe(false);
});

test("whitespace in a chunk-size line is allowed only around ';' and '='", () => {
  const chunkedFramed = (sizeLine: string) => chunkedBodyFramed(`${sizeLine}\r\nhello\r\n0\r\n\r\n`);
  // BWS before the first ';', after ';', and around '='.
  expect(chunkedFramed("5 ;a")).toBe(true);
  expect(chunkedFramed("5\t; a = b ;c")).toBe(true);
  // BWS before CRLF, after a size, a name or a value, is not allowed.
  expect(chunkedFramed("5 ")).toBe(false);
  expect(chunkedFramed("5;a ")).toBe(false);
  expect(chunkedFramed("5;a=b\t")).toBe(false);
  expect(chunkedFramed("5;a=\"b\" ")).toBe(false);
});

test("chunk extensions need a token name, and trailers must be field lines", () => {
  expect(chunkedBodyFramed("5;name\r\nhello\r\n0\r\n\r\n")).toBe(true);
  expect(chunkedBodyFramed("5 ; a=1 ;b=\"x \\\" y\"\r\nhello\r\n0\r\nX-Trailer: 1\r\n\r\n")).toBe(true);
  // An empty extension, an extension without a name, a value missing after
  // `=`, an unterminated quoted value, and a trailer that is not a field.
  expect(chunkedBodyFramed("5;\r\nhello\r\n0\r\n\r\n")).toBe(false);
  expect(chunkedBodyFramed("5;=1\r\nhello\r\n0\r\n\r\n")).toBe(false);
  expect(chunkedBodyFramed("5;a=\r\nhello\r\n0\r\n\r\n")).toBe(false);
  expect(chunkedBodyFramed("5;a=\"x\r\nhello\r\n0\r\n\r\n")).toBe(false);
  expect(chunkedBodyFramed("5\r\nhello\r\n0\r\nnot a field\r\n\r\n")).toBe(false);
  expect(chunkedBodyFramed("5\r\nhello\r\n0\r\n folded: 1\r\n\r\n")).toBe(false);
});

test("a framing value with a long run of interior spaces is judged in linear time", () => {
  // 1 MiB of interior spaces, sixteen times what any head can hold (64 KiB).
  const spaces = " ".repeat(1024 * 1024);
  // The pass criterion: the trim reads each character at most once. It reads
  // them through String.prototype.charCodeAt, which the test counts.
  const realCharCodeAt = String.prototype.charCodeAt;
  let reads = 0;
  String.prototype.charCodeAt = function (this: string, index: number) { reads++; return realCharCodeAt.call(this, index); };
  try {
    for (const value of [`1${spaces}2`, `${spaces}5${spaces}`, spaces, ` \t5 ${spaces}6\t `]) {
      reads = 0;
      trimOws(value);
      expect(reads).toBeLessThanOrEqual(value.length + 2);
    }
  } finally { String.prototype.charCodeAt = realCharCodeAt; }
  expect(trimOws(` \t5 ${spaces}6\t `)).toBe(`5 ${spaces}6`);
  expect(trimOws(`${spaces}5${spaces}`)).toBe("5");
  // Through the tracker, with wall time as a loose guard only: a linear trim
  // takes milliseconds here, a quadratic one hours.
  const started = performance.now();
  expect(framed(`Content-Length: 1${spaces}2`)).toBe(false);
  expect(framed(`Transfer-Encoding: gzip${spaces}x, chunked`)).toBe(false);
  expect(framed(`Content-Length: ${spaces}5${spaces}`)).toBe(true);
  expect(performance.now() - started).toBeLessThan(2000);
});

test("field values allow only visible characters, obs-text, spaces and tabs, in head and trailers", () => {
  expect(isWellFormedFieldLine("X-A: visible \t text \u00e9")).toBe(true);
  expect(isWellFormedFieldLine("X-A: a\u0000b")).toBe(false);
  expect(isWellFormedFieldLine("X-A: a\u007fb")).toBe(false);
  expect(framed("X-A: a\u0000b", "Content-Length: 5")).toBe(false);
  expect(parseStatusCode("HTTP/1.1 404 Not\u0000Found")).toBeUndefined();
  const trailerFramed = (trailer: string) => chunkedBodyFramed(`5\r\nhello\r\n0\r\n${trailer}\r\n\r\n`);
  expect(trailerFramed("X-Trailer: fine\u00e9")).toBe(true);
  expect(trailerFramed("X-Trailer: a\u0000b")).toBe(false);
  expect(trailerFramed("X-Trailer: a\u007fb")).toBe(false);
});

test("a malformed header line in the answer head breaks the framing", () => {
  // Whitespace before the colon would otherwise hide a framing field.
  expect(framed("Transfer-Encoding : chunked", "Content-Length: 5")).toBe(false);
  expect(framed("Content-Length\t: 5")).toBe(false);
  // A line that is no field at all, and one with an empty name.
  expect(framed("not a field", "Content-Length: 5")).toBe(false);
  expect(framed(": 5", "Content-Length: 5")).toBe(false);
});

test("a transfer-coding list with any malformed or empty element breaks the framing", () => {
  expect(framed("Transfer-Encoding: gzip , chunked")).toBe(true);
  expect(framed("Transfer-Encoding: gzip", "Transfer-Encoding: chunked")).toBe(true);
  // A no-break space inside an earlier coding, and an empty element.
  expect(framed("Transfer-Encoding: gzip\u00a0, chunked")).toBe(false);
  expect(framed("Transfer-Encoding: gzip,, chunked")).toBe(false);
  // An empty Transfer-Encoding still governs: no fallback to Content-Length.
  expect(framed("Transfer-Encoding: ", "Content-Length: 5")).toBe(false);
  expect(framed("Transfer-Encoding: chunked;foo=bar")).toBe(false);
  // chunked may only be the last coding (RFC 9112 6.1).
  expect(framed("Transfer-Encoding: chunked, chunked")).toBe(false);
});

test("the answer-head scanner refuses a complete block past its limit that arrives in one read", () => {
  const scanner = createAnswerHeadScanner(32, () => {});
  expect(scanner.feed(Buffer.from(`HTTP/1.1 404 ${"x".repeat(32)}\r\n\r\nbody`))).toBe("overflow");
  // A block that fits, terminator included, is found in one read.
  const found = scanner.feed(Buffer.from("HTTP/1.1 404 Not\r\n\r\n"));
  expect(typeof found === "string" ? found : found.block.length).toBe(20);
});

test("the answer-head scanner stops at its limit: a huge read whose terminator lies past it overflows", () => {
  const limit = 64 * 1024;
  const huge = Buffer.from(`HTTP/1.1 404 Not Found\r\nX-Filler: ${"v".repeat(1024 * 1024)}\r\n\r\nbody`, "latin1");
  // Counts the bytes the scanner reads from the buffer.
  let bytesRead = 0;
  const counted = new Proxy(huge, { get(target, property) {
    if (typeof property === "string" && /^\d+$/.test(property)) bytesRead++;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } }) as Buffer;
  expect(createAnswerHeadScanner(limit, () => {}).feed(counted)).toBe("overflow");
  // It never looks past the limit for the terminator.
  expect(bytesRead).toBeLessThanOrEqual(limit);
  // The edges: a block ending exactly at the limit is found; one byte more
  // overflows, even within one read.
  const exact = `HTTP/1.1 404 ${"x".repeat(limit - 17)}\r\n\r\n`;
  expect(exact.length).toBe(limit);
  const found = createAnswerHeadScanner(limit, () => {}).feed(Buffer.from(`${exact}rest`, "latin1"));
  expect(typeof found === "string" ? found : found.block.length).toBe(limit);
  expect(createAnswerHeadScanner(limit, () => {}).feed(Buffer.from(`HTTP/1.1 404 ${"x".repeat(limit - 16)}\r\n\r\n`, "latin1"))).toBe("overflow");
  // Across reads, the budget is what the earlier reads left.
  const scanner = createAnswerHeadScanner(limit, () => {});
  expect(scanner.feed(Buffer.from(exact.slice(0, 1000), "latin1"))).toBe("pending");
  const rest = scanner.feed(Buffer.from(`${exact.slice(1000)}tail`, "latin1"));
  expect(typeof rest === "string" ? rest : rest.block.length).toBe(limit);
});

test("the answer-head scanner finds a block across reads and refuses one past its limit", () => {
  const lengths: number[] = [];
  const scanner = createAnswerHeadScanner(32, length => lengths.push(length));
  expect(scanner.feed(Buffer.from("HTTP/1.1 404 No\r"))).toBe("pending");
  const found = scanner.feed(Buffer.from("\n\r\nbody"));
  if (typeof found === "string") throw new Error(`expected a block, got ${found}`);
  expect(found.block.toString()).toBe("HTTP/1.1 404 No\r\n\r\n");
  expect(found.rest.toString()).toBe("body");
  expect(scanner.feed(Buffer.from("x".repeat(33)))).toBe("overflow");
  expect(lengths.at(-1)).toBe(0);
});
