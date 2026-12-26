import test from "node:test";
import assert from "node:assert/strict";
import { currentParseEntries } from "../ui/c2-guard.js";

test("accepts AI entries for the same input and parse version", () => {
  const entries = [{ raw: "原输入A", ai: { title: "建议标题" } }];
  const draft = { key: "|原输入A", version: 1, entries };
  assert.equal(currentParseEntries(draft, "|原输入A", 1), entries);
});

test("withholds old AI entries after editing, switching type or retrying the same input", () => {
  const entries = [{ raw: "原输入A", ai: { title: "旧标题" } }];
  const draft = { key: "|原输入A", version: 1, entries };
  assert.equal(currentParseEntries(draft, "|新输入B", 2), null);
  assert.equal(currentParseEntries(draft, "|新输入B", 1), null);
  assert.equal(currentParseEntries(draft, "提示词|原输入A", 1), null);
  assert.equal(currentParseEntries(draft, "|原输入A", 2), null);
});

test("a matching input and version accept only a completed, nonempty draft", () => {
  const request = { key: "|A", version: 2 };
  const entries = [{ raw: "A", ai: { title: "A title" } }];
  for (const pending of [null, []]) {
    assert.equal(currentParseEntries({ ...request, entries: pending }, "|A", 2), null);
  }
  assert.equal(currentParseEntries({ ...request, entries }, "|A", 2), entries);
});

test("a late response cannot supply suggestions after an edit, panel close or stop", () => {
  const request = { key: "|A", version: 1, entries: [{ raw: "A", ai: { title: "Old" } }] };
  const active = { hidden: false, stopped: false };
  assert.equal(currentParseEntries(request, "|B", 1, active), null);
  assert.equal(currentParseEntries(request, "|A", 1, { hidden: true }), null);
  assert.equal(currentParseEntries(request, "|A", 1, { stopped: true }), null);
});
