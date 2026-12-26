import test from "node:test";
import assert from "node:assert/strict";
import { filterResources, libraryStats, normalize, searchResources } from "../lib.js";

test("zero matches distinguish an empty library from a filter excluding all resources", () => {
  const empty = normalize({});
  const populated = normalize({ resources: [{ id: 1, type: "笔记", title: "实验记录" }] });
  const filters = [{ type: "论文" }, { query: "数据绘图" }];

  for (const search of [filterResources, searchResources]) {
    for (const filter of filters) {
      assert.deepEqual(search(empty, filter), []);
      assert.deepEqual(search(populated, filter), []);
      assert.equal(empty.resources.length, 0);
      assert.equal(populated.resources.length, 1);
    }
    assert.deepEqual(search(empty), []);
    assert.deepEqual(search(populated).map(r => r.id), [1]);
  }
  assert.equal(libraryStats(empty).total, 0);
  assert.equal(libraryStats(populated).total, 1);
});

test("page filters and Agent search match the same IDs across searchable fields", () => {
  const lib = normalize({
    stages: [{ id: "plot", name: "数据绘图" }],
    resources: [
      { id: 1, title: "散点图模板", stage: "plot" },
      { id: 2, title: "报告助手", type: "提示词", prompt: "按骨干级要求完成数据绘图" },
      { id: 3, title: "实验记录", type: "笔记", notes: "Plotting tips" },
      { id: 4, title: "图表工具", type: "GitHub 仓库", repoTopics: ["plotting"] },
    ],
  });
  const ids = hits => hits.map(r => r.id).sort((a, b) => a - b);
  for (const [query, expected] of [
    ["数据绘图", [1, 2]],
    ["stage:数据绘图", [1]],
    ["骨干级", [2]],
    ["数据绘图 散点图", [1]],
    ["数据绘图 实验记录", []],
    ["PLOTTING", [3, 4]],
    ["plotting type:笔记", [3]],
  ]) {
    const pageIds = ids(filterResources(lib, { query }));
    assert.deepEqual(pageIds, expected, query);
    assert.deepEqual(ids(searchResources(lib, { query })), pageIds, query);
  }
});
