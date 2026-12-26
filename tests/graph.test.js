import test from "node:test";
import assert from "node:assert/strict";
import { addEdge, dedupeEdges, listGraph, removeEdge } from "../lib.js";

function graphLibrary() {
  return {
    resources: [
      { id: 1, title: "First", type: "Skill", url: "https://example.com/first" },
      { id: 2, title: "Second", type: "Skill", url: "https://example.com/second" },
      { id: 3, title: "Third", type: "Skill", url: "https://example.com/third" },
    ],
    stages: [],
    edges: [],
  };
}

test("dedupeEdges and listGraph expose one item for a repeated edge", () => {
  const lib = graphLibrary();
  const created = addEdge(lib, { from: 1, to: 2, kind: "flow", label: "first" });
  assert.equal(created.created, true);

  const duplicateAttempt = addEdge(lib, { from: 1, to: 2, kind: "flow", label: "duplicate" });
  assert.equal(duplicateAttempt.created, false);
  assert.equal(duplicateAttempt.duplicate, true);

  lib.edges.push({ ...created.edge, id: "manual-duplicate" });
  lib.edges = dedupeEdges(lib.edges);
  const graph = listGraph(lib);
  assert.equal(graph.edges.length, 1);
  assert.deepEqual(graph.edges[0], {
    id: created.edge.id,
    from: 1,
    fromTitle: "First",
    to: 2,
    toTitle: "Second",
    kind: "flow",
    kindName: "前后衔接",
    label: "first",
  });
});

test("removeEdge by endpoints and kind leaves other edges intact", () => {
  const lib = graphLibrary();
  addEdge(lib, { from: 1, to: 2, kind: "flow", label: "remove me" });
  addEdge(lib, { from: 1, to: 2, kind: "reference", label: "keep same endpoints" });
  addEdge(lib, { from: 1, to: 3, kind: "flow", label: "keep other endpoint" });

  const removed = removeEdge(lib, { from: 1, to: 2, kind: "flow" });
  assert.equal(removed.deleted, true);
  const graph = listGraph(lib);
  assert.equal(graph.edges.some(edge => edge.from === 1 && edge.to === 2 && edge.kind === "flow"), false);
  assert.deepEqual(
    graph.edges.map(edge => ({ from: edge.from, to: edge.to, kind: edge.kind, label: edge.label })),
    [
      { from: 1, to: 2, kind: "reference", label: "keep same endpoints" },
      { from: 1, to: 3, kind: "flow", label: "keep other endpoint" },
    ],
  );
});
