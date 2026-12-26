import test from "node:test";
import assert from "node:assert/strict";
import { extractJson } from "../ai.js";

test("extractJson keeps quoted braces and escaped quotes inside a fenced parse response", () => {
  const expected = {
    items: [
      { i: 0, title: '标题 "A}B"', summary: "保留原文中的 ] 和 }" },
      { i: 1, title: "第二条" },
    ],
  };
  const reply = [
    "解析结果如下",
    "```json",
    JSON.stringify(expected),
    "```",
    '附注 {"count":2}',
  ].join("\n");

  assert.deepEqual(extractJson(reply), expected);
});
