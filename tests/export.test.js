import test from "node:test";
import assert from "node:assert/strict";
import { buildAgentPrompt, filterResources, loadSeed, toMarkdown } from "../lib.js";

test("collection Markdown contains only the selected resources and their internal edge", () => {
  const lib = loadSeed();
  const collection = "实验工程";
  const resources = filterResources(lib, { collection });
  const from = resources.find(r => r.id === 31);
  const to = resources.find(r => r.id === 32);
  assert.equal(resources.length, 2);
  assert.ok(from && to);

  const markdown = toMarkdown({ ...lib, resources });
  const agent = buildAgentPrompt(lib, { scope: "collection", collection });
  assert.deepEqual(markdown.match(/^## .+$/gm), ["## 实验工程", "## 关系"]);
  assert.ok(agent.includes("资源总数：2。"));

  for (const text of [markdown, agent]) {
    const [body, relations] = text.split(/^## (?:资源)?关系$/m);
    const entries = body.split("\n").filter(line => line.startsWith("- "));
    assert.equal(entries.length, 2);
    for (const r of resources) assert.ok(entries.some(line => line.includes(r.title)));
    // The seed also links #32 to #12 outside this collection.
    assert.deepEqual(relations.split("\n").filter(line => line.startsWith("- ")), [
      `- ${from.title} → ${to.title}（前后衔接）`,
    ]);
  }
});

test("hiding prompt bodies keeps keyword matches, titles, summaries and counts", () => {
  const lib = loadSeed();
  const matches = filterResources(lib, { query: "模块" });
  assert.equal(matches.length, 4);
  const options = { ids: matches.map(r => r.id), includeUnused: true };
  const full = buildAgentPrompt(lib, options);
  const brief = buildAgentPrompt(lib, { ...options, includePrompts: false });

  assert.deepEqual(brief.match(/^## .+$/gm), ["## 选题调研（1 项）", "## 方案设计（3 项）", "## 资源关系"]);
  assert.ok(brief.includes("资源总数：4。"));
  assert.equal(brief.match(/^- \*\*/gm).length, 4);
  for (const r of matches) {
    assert.ok(brief.includes(`- **${r.title}**`));
    if (r.summary) assert.ok(brief.includes(`用途：${r.summary}`));
    assert.ok(r.prompt);
    for (const line of r.prompt.split("\n").filter(Boolean)) {
      assert.ok(full.includes(line));
      assert.ok(!brief.includes(line), `Leaked body from ${r.title}`);
    }
  }
  assert.equal(brief.split("## 资源关系")[1], full.split("## 资源关系")[1]);
});
