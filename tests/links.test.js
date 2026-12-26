import test from "node:test";
import assert from "node:assert/strict";
import { parsePaste, parseShareText, canonicalizeUrl } from "../ui/resources.js";
import { findDuplicate } from "../lib.js";

test("single and batch GitHub parsing share URL, type, and duplicate key", () => {
  const raw = "https://github.com/example/research-repo.git?utm_source=copy";
  const single = parseShareText(raw);
  const batch = parsePaste(raw);

  assert.ok(single);
  assert.equal(batch.length, 1);
  assert.equal(single.url, canonicalizeUrl(raw));
  assert.equal(batch[0].url, single.url);
  assert.equal(single.type, "GitHub \u4ed3\u5e93");
  assert.equal(batch[0].type, single.type);

  const existing = { id: 1, url: canonicalizeUrl(raw), type: single.type, title: single.title };
  const library = { resources: [existing] };
  assert.equal(findDuplicate(library, { url: single.url }), existing);
  assert.equal(findDuplicate(library, { url: batch[0].url }), existing);
});

test("batch GitHub and arxiv links remain separate with their own titles", () => {
  const github = "https://github.com/example/research-repo";
  const arxiv = "https://arxiv.org/pdf/1706.03762.pdf?utm_source=copy";
  const drafts = parsePaste(`${github}\n${arxiv}`);

  assert.equal(drafts.length, 2);
  assert.deepEqual(drafts.map(draft => draft.url), [
    canonicalizeUrl(github),
    canonicalizeUrl(arxiv),
  ]);
  assert.deepEqual(drafts.map(draft => draft.type), ["GitHub \u4ed3\u5e93", "\u8bba\u6587"]);
  assert.deepEqual(drafts.map(draft => draft.title), ["research-repo", "arXiv:1706.03762"]);
  assert.notEqual(drafts[0].url, drafts[1].url);
});
