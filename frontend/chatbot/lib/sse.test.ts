import assert from "node:assert/strict";
import { test } from "node:test";
import { createSSEParser } from "./sse.ts";

function collect(chunks: string[]) {
  const out: string[] = [];
  const parser = createSSEParser((d) => out.push(d));
  chunks.forEach((c) => parser.push(c));
  parser.end();
  return out;
}

test("parses whole events", () => {
  assert.deepEqual(collect(['data: {"a":1}\n\ndata: {"b":2}\n\n']), [
    '{"a":1}',
    '{"b":2}',
  ]);
});

test("reassembles an event split across chunks", () => {
  assert.deepEqual(collect(['data: {"type":"to', 'ken","value":"hi"}\n', "\n"]), [
    '{"type":"token","value":"hi"}',
  ]);
});

test("handles CRLF and a trailing event without a blank line", () => {
  assert.deepEqual(collect(["data: one\r\n\r\ndata: two"]), ["one", "two"]);
});

test("ignores comments and non-data lines", () => {
  assert.deepEqual(collect([": keepalive\n\nevent: x\ndata: ok\n\n"]), ["ok"]);
});
