import test from "node:test";
import assert from "node:assert/strict";
import { findQuoteItems } from "./highlight.ts";

const items = ["Termination for cause requires a", " documented material breach and a", "cure period of fourteen (14) days.", "Fees are $48,000."];

test("matches a quote that spans several text items", () => {
  assert.deepEqual(findQuoteItems(items, "requires a documented material breach and a cure period"), [0, 1, 2]);
});

test("ignores punctuation and case differences", () => {
  assert.deepEqual(findQuoteItems(items, "fees are “$48,000”"), [3]);
});

test("falls back to the opening words when the end of the quote differs", () => {
  assert.deepEqual(findQuoteItems(items, "Termination for cause requires a documented material breach, then other words"), [0, 1]);
});

test("returns nothing when the quote is absent", () => {
  assert.deepEqual(findQuoteItems(items, "something completely different here"), []);
});
