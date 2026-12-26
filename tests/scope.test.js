import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeFile } from "../lib.js";

// Import the real tool registration without opening the plugin's HTTP port.
const serverUrl = new URL("../server.js", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url !== serverUrl) return nextLoad(url, context);
    return { format: "module", shortCircuit: true,
      source: "export const startService = () => new Promise(() => {});" };
  },
});
const { ResearchLibraryTools } = await import("../index.js?scope-test").finally(() => hooks.deregister());
const { tool } = await ResearchLibraryTools();

function useTempLibrary(t) {
  const key = "MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR";
  const previous = process.env[key];
  const dir = mkdtempSync(join(tmpdir(), "magpie-scope-"));
  process.env[key] = dir;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return storeFile({ [key]: dir });
}

async function prompt(args) {
  return JSON.parse(await tool.prompt.execute(args));
}

test("prompt reports the missing scope field without returning any library content", async t => {
  const file = useTempLibrary(t);
  const all = await prompt({ scope: "all" });
  assert.match(all.prompt, /PaperBanana/);

  const missingStage = { error: "请指定科研环节 stage" };
  assert.deepEqual(await prompt({ scope: "stage" }), missingStage);
  assert.deepEqual(await prompt({ scope: "stage", stage: "  " }), missingStage);
  assert.deepEqual(await prompt({ scope: "collection" }), { error: "请指定集合 collection" });

  // A library read failure must not mask the missing argument.
  writeFileSync(file, "{");
  assert.deepEqual(await prompt({ scope: "stage" }), missingStage);
});

test("stage prompt keeps only internal edges and omits the section with includeRelations=false", async t => {
  useTempLibrary(t);
  const args = { scope: "stage", stage: "数据绘图" };
  const full = await prompt(args);
  assert.match(full.prompt, /^## 资源关系$/m);
  assert.match(full.prompt, /semagram → PaperBanana/);
  // The seed has both an incoming and an outgoing edge across this stage boundary.
  assert.doesNotMatch(full.prompt, /CCFA-Skills|Texagent-aaai/);

  const brief = await prompt({ ...args, includeRelations: false });
  assert.match(brief.prompt, /## 数据绘图/);
  assert.match(brief.prompt, /\*\*semagram\*\*/);
  assert.match(brief.prompt, /\*\*PaperBanana\*\*/);
  assert.doesNotMatch(brief.prompt, /^## (?:资源)?关系| → | ⇄ |CCFA-Skills|Texagent-aaai/m);
});
