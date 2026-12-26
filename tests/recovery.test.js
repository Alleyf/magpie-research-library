import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listBackups, loadState, restoreBackup, storeFile } from "../lib.js";

function recordWithTitle(title) {
  return {
    version: 1,
    library: {
      resources: [{ id: 1, title, type: "Skill", url: "https://example.com/" }],
      collections: [],
      stages: [],
      edges: [],
    },
  };
}

function isolatedHome() {
  const home = mkdtempSync(join(tmpdir(), "magpie-recovery-test-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const directory = join(env.XDG_CONFIG_HOME, "magpie", "research-library");
  mkdirSync(directory, { recursive: true });
  return { env, home, directory };
}

test("lists and restores a valid backup using the current file token", () => {
  const { env, home, directory } = isolatedHome();
  const file = storeFile(env);
  const backupName = "library-1700000000000-00000000-0000-0000-0000-000000000001.json";
  const current = JSON.stringify(recordWithTitle("current"), null, 2) + "\n";
  const backup = JSON.stringify(recordWithTitle("from backup"), null, 2) + "\n";
  try {
    writeFileSync(file, current);
    mkdirSync(join(directory, "backups"), { recursive: true });
    writeFileSync(join(directory, "backups", backupName), backup);

    const listed = listBackups(env);
    assert.equal(listed.token.length, 64);
    assert.deepEqual(listed.backups, [{
      name: backupName,
      time: 1700000000000,
      resources: 1,
      edges: 0,
    }]);
    assert.throws(
      () => restoreBackup({ token: "wrong-token", name: backupName }, env),
      error => error?.status === 409,
    );

    const restored = restoreBackup({ token: listed.token, name: backupName }, env);
    assert.equal(typeof restored.revision, "string");
    const state = loadState(env);
    assert.equal(state.source, "library.json");
    assert.equal(state.library.resources[0].title, "from backup");
    assert.equal(existsSync(file), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("loadState preserves invalid library.json and reports a readable recovery error", () => {
  const { env, home } = isolatedHome();
  const file = storeFile(env);
  const invalid = "{ invalid json\n";
  try {
    writeFileSync(file, invalid);
    assert.throws(
      () => loadState(env),
      error => error?.status === 503 &&
        error.message.includes(file) &&
        error.message.includes("\u5df2\u4fdd\u62a4\u539f\u6587\u4ef6"),
    );
    assert.equal(existsSync(file), true);
    assert.equal(readFileSync(file, "utf8"), invalid);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
