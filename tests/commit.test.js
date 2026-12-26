import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitChanges, loadState, storeFile } from "../lib.js";

function isolated() {
  const root = mkdtempSync(join(tmpdir(), "magpie-commit-test-"));
  const env = { MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR: root };
  return { env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function addResource(id, title) {
  return {
    resources: {
      add: [{ id, title, type: "Skill", url: "https://example.com/" + id }],
      remove: [],
      update: [],
      order: null,
    },
  };
}

function titleChange(state, title) {
  return {
    resources: {
      add: [],
      remove: [],
      update: [{ id: state.library.resources[0].id, fields: [["title", title]] }],
      order: null,
    },
  };
}

test("replaying a commitChanges opId is idempotent", () => {
  const { env, cleanup } = isolated();
  try {
    const before = loadState(env);
    const opId = "commit-once";
    const changes = addResource(900001, "added once");
    const first = commitChanges({ revision: before.revision, opId, changes }, env);
    const bytesAfterFirst = readFileSync(storeFile(env), "utf8");

    const replay = commitChanges({ revision: "stale-revision", opId, changes }, env);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.revision, first.revision);
    assert.equal(replay.opId, opId);
    assert.equal(readFileSync(storeFile(env), "utf8"), bytesAfterFirst);

    const after = loadState(env);
    assert.equal(after.revision, first.revision);
    assert.equal(after.library.resources.filter(resource => resource.id === 900001).length, 1);
    assert.equal(after.library.resources.length, before.library.resources.length + 1);
  } finally {
    cleanup();
  }
});

test("commitChanges rejects a stale revision without changing disk content", () => {
  const { env, cleanup } = isolated();
  try {
    const before = loadState(env);
    const first = commitChanges({
      revision: before.revision,
      opId: "fresh-commit",
      changes: titleChange(before, "fresh title"),
    }, env);
    const bytesAfterFirst = readFileSync(storeFile(env), "utf8");

    assert.throws(
      () => commitChanges({
        revision: before.revision,
        opId: "stale-commit",
        changes: titleChange(before, "stale title"),
      }, env),
      error => error?.status === 409 &&
        error.code === "REVISION_CONFLICT" &&
        error.expectedRevision === before.revision &&
        error.actualRevision === first.revision &&
        error.opId === "stale-commit",
    );
    assert.equal(readFileSync(storeFile(env), "utf8"), bytesAfterFirst);
    const after = loadState(env);
    assert.equal(after.revision, first.revision);
    assert.equal(after.library.resources[0].title, "fresh title");
  } finally {
    cleanup();
  }
});
