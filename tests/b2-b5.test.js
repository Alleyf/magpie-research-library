import test from "node:test";
import assert from "node:assert/strict";
import { addResource, canonicalizeUrl, normalize, parsePaste, parseShareText } from "../lib.js";

const repo = "https://github.com/owner/repo";
const docs = repo + "/tree/main/docs";
const file = repo + "/blob/main/docs/README.md";
const skillA = repo + "/tree/main/skills/a";
const skillB = repo + "/tree/main/skills/b";
const inbox = { id: 7, name: "待整理收件箱" };

test("GitHub root, sibling paths and branches stay distinct while repeat links deduplicate", () => {
  const lib = normalize({});
  const src = repo + "/tree/main/src";
  const urls = [
    repo, docs, docs + "/api", repo + "/tree/main/Docs", src, repo + "/tree/dev/docs",
    file, repo + "/blob/main/docs/api/README.md", skillA, skillB,
  ];
  const repeat = docs + "/?utm_source=copy#readme";
  assert.equal(canonicalizeUrl(repeat), docs);
  assert.equal(canonicalizeUrl(docs + "/"), docs);
  assert.notEqual(canonicalizeUrl(docs), canonicalizeUrl(repo + "/tree/dev/docs"));
  assert.equal(canonicalizeUrl(file), file);

  const entries = parsePaste([...urls, repeat].join("\n"), lib);
  assert.deepEqual(entries.map(e => [e.url, e.duplicate]), [
    ...urls.map(url => [url, false]), [docs, true],
  ]);

  for (const url of urls) {
    const added = addResource(lib, { url });
    assert.equal(added.created, true, `Unexpected duplicate for ${url}`);
    assert.equal(added.resource.url, url);
  }
  const original = lib.resources.find(r => r.url === docs);
  const duplicate = addResource(lib, { url: repeat });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.resource.url, docs);
  assert.equal(duplicate.resource.id, original.id);
  assert.equal(lib.resources.length, urls.length);

  const saved = normalize(lib);
  assert.deepEqual(new Set(saved.resources.map(r => r.url)), new Set(urls));
  const alias = addResource(saved, { url: "http://www.github.com/owner/repo/tree/main/docs" });
  assert.equal(alias.duplicate, true);
  assert.equal(alias.resource.id, original.id);

  const otherBranch = repo + "/blob/dev/docs/README.md";
  const tests = repo + "/tree/main/tests";
  const next = parsePaste([repo + ".git", repeat, file, otherBranch, tests].join("\n"), saved);
  assert.deepEqual(next.map(e => [e.url, e.duplicate]), [
    [repo, true], [docs, true], [file, true], [otherBranch, false], [tests, false],
  ]);

  const added = addResource(saved, { url: otherBranch + "?utm_source=copy" });
  assert.equal(added.created, true);
  assert.equal(added.resource.url, otherBranch);
  const main = addResource(saved, { url: file + "#L10" });
  assert.equal(main.duplicate, true);
  assert.equal(main.resource.url, file);
});

const collectionIdsByUrl = state => new Map(state.resources.map(r => [r.url, r.collectionId]));

test("explicit unclassified choices bypass the inbox and stay unassigned", () => {
  const project = { id: 9, name: "项目" };
  const lib = normalize({ collections: [inbox, project] });
  const automatic = addResource(lib, { url: file });
  assert.equal(automatic.resource.collection, inbox.name);

  const choices = [
    [repo, null],
    [docs, ""],
    [repo + "/tree/main/src", "未分类"],
  ];
  for (const [url, collection] of choices) {
    const added = addResource(lib, { url, collection });
    assert.equal(added.created, true);
    assert.equal(added.createdCollection, null);
    assert.equal(added.resource.collection, "未分类");
  }
  const assigned = addResource(lib, { url: skillA, collection: project.id });
  assert.equal(assigned.resource.collection, project.name);
  const expected = new Map([
    [file, inbox.id], [skillA, project.id], ...choices.map(([url]) => [url, null]),
  ]);
  assert.deepEqual(collectionIdsByUrl(lib), expected);
  assert.deepEqual(collectionIdsByUrl(normalize(lib)), expected);
  assert.deepEqual(lib.collections.map(c => c.name), [inbox.name, project.name]);
});

test("pasted links use the inbox only when the collection is omitted", () => {
  const lib = normalize({ collections: [inbox] });
  const sharedDocs = "Project documentation " + docs;
  assert.equal(parseShareText(sharedDocs, lib).collection, inbox.name);
  const unassigned = addResource(lib, { text: sharedDocs, collection: "" });
  assert.equal(unassigned.created, true);
  assert.equal(unassigned.createdCollection, null);
  assert.equal(unassigned.resource.collection, "未分类");
  const root = addResource(lib, { text: repo });
  assert.equal(root.created, true);
  addResource(lib, { text: file, collection: null });
  addResource(lib, { text: skillA, collection: "" });
  addResource(lib, { text: skillB });

  const guide = docs + "/guide";
  const sharedGuide = "Project guide " + guide;
  assert.equal(parseShareText(sharedGuide, lib).collection, inbox.name);
  const explicit = addResource(lib, { text: sharedGuide, collection: null });
  assert.equal(explicit.created, true);
  assert.equal(explicit.createdCollection, null);

  const expected = new Map([
    [repo, inbox.id], [docs, null], [file, null], [guide, null],
    [skillA, null], [skillB, inbox.id],
  ]);
  assert.deepEqual(collectionIdsByUrl(lib), expected);

  const saved = normalize(lib);
  const repeated = addResource(saved, { text: docs + "?utm_source=copy" });
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.resource.id, unassigned.resource.id);
  assert.equal(repeated.resource.collection, "未分类");
  assert.equal(saved.resources.length, expected.size);
  assert.deepEqual(collectionIdsByUrl(saved), expected);
});
