import { expect, test } from "bun:test";
import { finalAnswerHead } from "./raw-http";

test("finalAnswerHead skips informational answers, even ones with headers, to the final answer", () => {
  const text = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Length: 4\r\n\r\nbody";
  expect(finalAnswerHead(text)).toEqual({ statusLine: "HTTP/1.1 404 Not Found", status: 404, headerText: "Content-Length: 4", end: text.length - 4 });
});

test("finalAnswerHead reads a final answer without headers", () => {
  expect(finalAnswerHead("HTTP/1.1 404 Not Found\r\n\r\n")).toEqual({ statusLine: "HTTP/1.1 404 Not Found", status: 404, headerText: "", end: 26 });
});

test("finalAnswerHead takes a 101 as the final answer", () => {
  const text = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\ntunnel";
  expect(finalAnswerHead(text)).toMatchObject({ status: 101, headerText: "Upgrade: websocket", end: text.length - "tunnel".length });
});

test("finalAnswerHead waits for a complete final head", () => {
  expect(finalAnswerHead("HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Le")).toBeUndefined();
});
