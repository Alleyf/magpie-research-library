import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  libraryStats, listLibrary, loadState, searchResources, storeFile,
} from "../lib.js";

test("an empty library returns empty search and listing resources with zero stats", () => {
  const empty = { resources: [], collections: [], stages: [], edges: [] };
  assert.deepEqual(searchResources(empty, { query: "anything" }), []);
  assert.deepEqual(listLibrary(empty).resources, []);
  assert.equal(libraryStats(empty).total, 0);
});

test("searching seeded data matches the keyword without changing the revision", () => {
  const root = mkdtempSync(join(tmpdir(), "magpie-search-test-"));
  const env = { MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR: root };
  try {
    const before = loadState(env);
    const beforeBytes = readFileSync(storeFile(env), "utf8");
    const target = before.library.resources.find(resource =>
      resource.url === "https://github.com/mikutyan4/P-Accept",
    );
    assert.ok(target);

    const results = searchResources(before.library, { query: "P-Accept" });
    assert.deepEqual(results.map(resource => resource.id), [target.id]);
    assert.equal(results[0].title, target.title);

    const after = loadState(env);
    assert.equal(after.revision, before.revision);
    assert.equal(readFileSync(storeFile(env), "utf8"), beforeBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
