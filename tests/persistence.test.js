import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitChanges, loadState, loadPrefs, prefsFile, savePrefs, storeFile, updateStore,
} from "../lib.js";

function isolated() {
  const root = mkdtempSync(join(tmpdir(), "magpie-research-library-test-"));
  const env = { MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR: root };
  return { env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function titleChange(state, title) {
  return {
    resources: {
      add: [], remove: [],
      update: [{ id: state.library.resources[0].id, fields: [["title", title]] }],
      order: null,
    },
  };
}

test("preference writes use a sidecar and keep content revision unchanged", () => {
  const { env, cleanup } = isolated();
  try {
    const before = loadState(env);
    const libraryBytes = readFileSync(storeFile(env), "utf8");
    savePrefs({ ui: { view: "list", selectedId: 1 }, settings: { timeoutSec: 30 } }, env);
    const after = loadState(env);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.library, before.library);
    assert.deepEqual(loadPrefs(env).ui, { view: "list", selectedId: 1 });
    assert.equal(readFileSync(storeFile(env), "utf8"), libraryBytes);
    assert.match(prefsFile(env), /prefs\.json$/);
    const contentCommit = commitChanges({
      revision: before.revision, opId: "agent-after-prefs", changes: titleChange(before, "agent-wins"),
    }, env);
    assert.notEqual(contentCommit.revision, before.revision);
    assert.equal(loadState(env).library.resources[0].title, "agent-wins");
  } finally {
    cleanup();
  }
});

test("commitChanges rejects a stale revision with locator metadata", () => {
  const { env, cleanup } = isolated();
  try {
    const before = loadState(env);
    assert.throws(
      () => commitChanges({ revision: "stale-revision", opId: "stale-op", changes: titleChange(before, "local") }, env),
      error => error.status === 409 && error.code === "REVISION_CONFLICT" &&
        error.expectedRevision === "stale-revision" && error.actualRevision === before.revision &&
        error.opId === "stale-op",
    );
    const after = loadState(env);
    assert.equal(after.revision, before.revision);
    assert.equal(after.library.resources[0].title, before.library.resources[0].title);
  } finally {
    cleanup();
  }
});

test("commitChanges treats a repeated opId as an idempotent replay", () => {
  const { env, cleanup } = isolated();
  try {
    const before = loadState(env);
    const first = commitChanges({
      revision: before.revision, opId: "same-op", changes: titleChange(before, "once"),
    }, env);
    const replay = commitChanges({
      revision: "old-and-wrong", opId: "same-op", changes: titleChange(before, "twice"),
    }, env);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.revision, first.revision);
    const after = loadState(env);
    assert.equal(after.library.resources[0].title, "once");
    assert.equal(after.revision, first.revision);
  } finally {
    cleanup();
  }
});

test("updateStore applies revision and opId checks when supplied", () => {
  const { env, cleanup } = isolated();
  try {
    const before = loadState(env);
    updateStore(lib => { lib.resources[0].title = "agent-change"; return { changed: true }; }, env, {
      revision: before.revision, opId: "agent-op",
    });
    const replay = updateStore(() => { throw new Error("replay must not call change"); }, {
      revision: "stale", opId: "agent-op",
    }, env);
    assert.equal(replay.duplicate, true);
    assert.throws(
      () => updateStore(() => undefined, env, { revision: "stale", opId: "other-op" }),
      error => error.status === 409 && error.code === "REVISION_CONFLICT" && error.opId === "other-op",
    );
  } finally {
    cleanup();
  }
});


test("loadState preserves invalid library.json and reports its path", () => {
  const home = mkdtempSync(join(tmpdir(), "magpie-research-library-home-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const file = storeFile(env);
  const invalid = "{ invalid json\n";
  mkdirSync(join(home, ".config", "magpie", "research-library"), { recursive: true });
  writeFileSync(file, invalid);
  try {
    assert.throws(
      () => loadState(env),
      error => error?.status === 503 && error.message.includes(file),
    );
    assert.equal(readFileSync(file, "utf8"), invalid);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
