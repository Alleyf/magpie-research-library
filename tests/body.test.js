import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addResource, loadState, storeFile, updateStore } from "../lib.js";

function isolated() {
  const root = mkdtempSync(join(tmpdir(), "magpie-body-test-"));
  const env = { MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR: root };
  return { env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function persistedLibrary(env) {
  return JSON.parse(readFileSync(storeFile(env), "utf8")).library;
}

test("addResource preserves multiline note text with marker and code block", () => {
  const { env, cleanup } = isolated();
  const noteType = "\u7b14\u8bb0";
  const body = "\u3010\u6807\u9898\u3011\nfirst line\n\n```js\nconst value = 1;\n```\nlast line";
  const title = "body-test-note-title";
  try {
    const before = loadState(env);
    const result = updateStore(
      library => addResource(library, { type: noteType, title, text: body }),
      env,
      { revision: before.revision, opId: "body-note" },
    );
    assert.equal(result.created, true);
    const saved = persistedLibrary(env).resources.find(resource => resource.title === title);
    assert.ok(saved);
    assert.equal(saved.type, noteType);
    assert.equal(saved.url, "");
    assert.equal(saved.notes, body);
    assert.equal(saved.prompt, "");
    assert.equal(persistedLibrary(env).resources.filter(resource => resource.title === title).length, 1);
  } finally {
    cleanup();
  }
});

test("addResource uses text as the complete prompt body", () => {
  const { env, cleanup } = isolated();
  const promptType = "\u63d0\u793a\u8bcd";
  const body = "prompt first line\n\u3010\u63d0\u793a\u8bcd\u6807\u9898\u3011\n```text\nUse the exact body.\n```\nlast line";
  try {
    const before = loadState(env);
    const result = updateStore(
      library => addResource(library, { type: promptType, text: body }),
      env,
      { revision: before.revision, opId: "body-prompt" },
    );
    assert.equal(result.created, true);
    const saved = persistedLibrary(env).resources.find(resource => resource.prompt === body);
    assert.ok(saved);
    assert.equal(saved.type, promptType);
    assert.equal(saved.url, "");
    assert.equal(saved.notes, "");
    assert.equal(saved.prompt, body);
    assert.equal(persistedLibrary(env).resources.filter(resource => resource.prompt === body).length, 1);
  } finally {
    cleanup();
  }
});
