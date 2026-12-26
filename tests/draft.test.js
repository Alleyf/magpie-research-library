import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitChanges, loadState } from "../lib.js";
import { applyChanges, changesSince, rebase } from "../ui/changes.js";

test("rebase preserves local edits and locates a draft addition after an ID collision", () => {
  const base = {
    resources: [{ id: 1, uid: "shared", title: "Original", notes: "", collectionId: null }],
    collections: [], stages: [], edges: [],
  };
  const draft = structuredClone(base);
  draft.resources[0].title = "Local title";
  draft.resources[0].notes = "Unsaved notes";
  draft.resources.push({ id: 2, uid: "local", title: "Draft only", collectionId: null });
  draft.edges.push({ id: "link", from: 1, to: 2, kind: "reference" });

  const latest = structuredClone(base);
  latest.resources[0].title = "Remote title";
  latest.resources.push({ id: 2, uid: "remote", title: "Remote only", collectionId: null });

  const { merged, conflicts, remapped } = rebase(base, draft, latest);
  assert.deepEqual(conflicts, [
    { table: "resources", id: 1, key: "title", own: "Local title", other: "Remote title" },
  ]);
  const localId = remapped.get(2);
  assert.ok(Number.isSafeInteger(localId));
  assert.notEqual(localId, 2);
  assert.deepEqual(merged.resources.find(r => r.id === localId), { ...draft.resources[1], id: localId });
  assert.deepEqual(merged.resources.find(r => r.id === 2), latest.resources[1]);
  assert.equal(merged.edges[0].to, localId);
  assert.equal(draft.edges[0].to, 2);

  const pending = changesSince(latest, merged);
  assert.deepEqual(pending.resources.update, [{ id: 1, fields: [["notes", "Unsaved notes"]] }]);
  assert.deepEqual(applyChanges(latest, pending), merged);
});

test("a stale replacement commit leaves the original draft intact and available for recovery", t => {
  const root = mkdtempSync(join(tmpdir(), "magpie-draft-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR: root };
  const { library, revision } = loadState(env);
  const draft = structuredClone(library);
  draft.resources[0].notes = "Pending line one\nPending line two";
  draft.resources[0].tags.push("unsaved");
  const snapshot = structuredClone(draft);

  const remote = structuredClone(library);
  remote.resources[0].title = "Committed elsewhere";
  const saved = commitChanges({ revision, opId: "remote", changes: changesSince(library, remote) }, env);

  assert.throws(
    () => commitChanges({ revision, opId: "local", replace: true, changes: draft }, env),
    { status: 409, code: "REVISION_CONFLICT", expectedRevision: revision, actualRevision: saved.revision, opId: "local" },
  );
  assert.deepEqual(draft, snapshot);
  const latest = loadState(env);
  assert.equal(latest.revision, saved.revision);
  assert.deepEqual(latest.library.resources[0], remote.resources[0]);
  assert.deepEqual(applyChanges(library, changesSince(library, draft)), snapshot);
});
