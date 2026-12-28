// Core logic for the research-library magpie plugin.
// No @opencode-ai/plugin import here, so this file is unit-testable with plain node.
// Single source of truth: options.library inside ~/.config/magpie/plugins.json
// (the same options the page plugin reads/writes via magpie.options).
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

// v0.7.8：去掉「待评估」（23/24 条都是它，没信息量）；空状态 = 不标。
export const STATUSES = ["在用", "已收藏", "已弃用"];
// v0.5.0: 资源类型集中定义，页面与工具共用同一份清单（含新增「提示词」）。
export const RESOURCE_TYPES = ["Skill", "提示词", "GitHub 仓库", "推特", "抖音", "小红书", "B站", "微信公众号", "知乎", "论文", "笔记", "其他"];
export const EDGE_KINDS = {
  flow: "前后衔接", replace: "并列替换", combine: "配合组合", reference: "参考启发",
};
export const DEFAULT_STAGES = [
  { id: "stage-survey", name: "选题调研", order: 0, color: "#3f5a7a" },
  { id: "stage-design", name: "方案设计", order: 1, color: "#6b5b95" },
  { id: "stage-experiment", name: "实验实现", order: 2, color: "#4d7a52" },
  { id: "stage-figure", name: "数据绘图", order: 3, color: "#4d7a74" },
  { id: "stage-writing", name: "论文写作", order: 4, color: "#8a6d3b" },
  { id: "stage-polish", name: "润色投稿", order: 5, color: "#a35b32" },
];
export const COLLECTION_COLORS = ["#8a6d3b", "#4d7a52", "#3f5a7a", "#7a4d63", "#a35b32", "#4d7a74", "#6b5b95", "#7a7468"];

export function configDir(env = process.env) {
  if (env.MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR) return env.MAGPIE_RESEARCH_LIBRARY_CONFIG_DIR;
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "magpie");
}

export function loadSeed() {
  return JSON.parse(readFileSync(join(HERE, "data", "seed.json"), "utf8"));
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function findEntry(plugins) {
  if (!Array.isArray(plugins)) return null;
  return (
    plugins.find((p) => typeof p?.spec === "string" && p.spec.includes("research-library")) ||
    plugins.find((p) => p?.options?.library?.resources) ||
    null
  );
}

// Fill missing `icon` data URIs from the seed (matched by canonical URL, then id).
// Mutates lib; returns how many icons were backfilled. This migrates libraries
// saved by v0.1.0, which had no icons.
export function backfillIcons(lib, seed = null) {
  let s = seed;
  if (!s) {
    try { s = loadSeed(); } catch { return 0; }
  }
  const byUrl = new Map();
  const byId = new Map();
  for (const r of s.resources || []) {
    if (!r.icon) continue;
    byUrl.set(canonicalizeUrl(r.url), r.icon);
    byId.set(r.id, r.icon);
  }
  let n = 0;
  for (const r of lib.resources || []) {
    if (r.icon) continue;
    const icon = byUrl.get(canonicalizeUrl(r.url)) || byId.get(r.id);
    if (icon) { r.icon = icon; n++; }
  }
  return n;
}

// v0.7.0: the library lives in its own file — the plugin service serves it, the
// page writes it through that service, and the agent tools write it here. One
// file, one truth. magpie's plugins.json (options.library) is only a migration
// source now: magpie keeps options in memory while running, so writing there
// while the app is open loses whichever side writes second.
export function storeFile(env = process.env) {
  return join(configDir(env), "research-library", "library.json");
}

function readStore(env) {
  const hit = readJson(storeFile(env));
  if (hit && hit.library && Array.isArray(hit.library.resources)) {
    return { library: hit.library, ui: hit.ui || null, settings: hit.settings || null };
  }
  // tolerate a bare library file (hand-edited, or exported by hand)
  if (hit && Array.isArray(hit.resources)) return { library: hit, ui: null, settings: null };
  return null;
}

// Returns { library, ui, settings, source } where source is
// "library.json" | "plugins.json" (migrated) | "fallback-file" | "seed".
export function loadState(env = process.env) {
  const dir = configDir(env);
  const own = readStore(env);
  if (own) {
    const library = normalize(own.library);
    migrateLibrary(library);
    backfillIcons(library);
    return { library, ui: own.ui, settings: own.settings, source: "library.json" };
  }
  const pluginsFile = readJson(join(dir, "plugins.json"));
  const entry = pluginsFile ? findEntry(pluginsFile.plugins) : null;
  if (entry?.options?.library?.resources) {
    const library = normalize(entry.options.library);
    migrateLibrary(library);
    backfillIcons(library);
    const ui = entry.options.ui || null;
    const settings = entry.options.settings || null;
    // migrate once, in place: from now on the plugin owns this file
    try { saveState(library, ui, env, settings); } catch { /* read-only disk: keep serving */ }
    return { library, ui, settings, source: "plugins.json" };
  }
  const fallback = readJson(join(dir, "research-library.json"));
  if (fallback?.resources) {
    const library = normalize(fallback);
    migrateLibrary(library);
    backfillIcons(library);
    return { library, ui: null, settings: null, source: "fallback-file" };
  }
  return { library: loadSeed(), ui: null, settings: null, source: "seed" };
}

// Writes library (and optional ui / settings) back. Returns the store file name.
// `saveState(library)` still works; the second argument may also be an env object.
export function saveState(library, ui, env = process.env, settings) {
  if (typeof ui === "string" || (ui && typeof ui === "object" && (ui.HOME || ui.XDG_CONFIG_HOME) && !ui.mode && !ui.view && !ui.sort)) {
    // called as saveState(library, env)
    env = ui;
    ui = undefined;
  }
  backfillIcons(library);
  const file = storeFile(env);
  mkdirSync(dirname(file), { recursive: true });
  let prev = {};
  try { prev = readJson(file) || {}; } catch { prev = {}; }
  const next = {
    ...prev,
    version: 1,
    savedAt: new Date().toISOString(),
    library,
    ui: ui === undefined ? (prev.ui || null) : ui,
    settings: settings === undefined ? (prev.settings || null) : settings,
  };
  atomicWrite(file, JSON.stringify(next, null, 2) + "\n");
  return "library.json";
}

// Reading just the small preference blob (ui + ai settings) without touching
// the library: the service stores the AI model choice there.
export function loadPrefs(env = process.env) {
  const hit = readStore(env);
  return { ui: hit?.ui || null, settings: hit?.settings || null };
}

export function savePrefs(patch, env = process.env) {
  const file = storeFile(env);
  mkdirSync(dirname(file), { recursive: true });
  let prev = {};
  try { prev = readJson(file) || {}; } catch { prev = {}; }
  const next = {
    ...prev,
    version: 1,
    ui: patch.ui === undefined ? (prev.ui || null) : patch.ui,
    settings: { ...(prev.settings || {}), ...(patch.settings || {}) },
  };
  atomicWrite(file, JSON.stringify(next, null, 2) + "\n");
  return next.settings;
}

function atomicWrite(path, text) {
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

export function normalize(lib) {
  const collections = (Array.isArray(lib?.collections) ? lib.collections : []).map((c) => ({
    id: c.id, name: String(c.name || ""), description: c.description || "",
    color: c.color || "", icon: c.icon || "",
  }));
  const resources = (Array.isArray(lib?.resources) ? lib.resources : []).map((r) => {
    // v0.8.7：一个资源可以同时属于多个科研环节（拓扑图里跨泳道出现）。
    // r.stages 是真相源，r.stage 保留为「主环节」= stages[0]，老代码与 agent 工具继续可用。
    const stageList = Array.isArray(r.stages) && r.stages.length
      ? r.stages.filter((x) => typeof x === "string" && x)
      : (r.stage ? [r.stage] : []);
    return {
    ...r,
    collectionId: r.collectionId ?? null,
    stage: stageList[0] ?? (r.stage ?? null),
    stages: stageList,
    nodeOrder: typeof r.nodeOrder === "number" ? r.nodeOrder : null,
    tags: Array.isArray(r.tags) ? r.tags : [],
    pinned: !!r.pinned,
    useCount: r.useCount || 0,
    lastUsedAt: r.lastUsedAt || null,
    updatedAt: r.updatedAt || r.createdAt || null,
    shareCode: r.shareCode || "",
    // v0.5.0 rich metadata
    stars: typeof r.stars === "number" ? r.stars : null,
    starsAt: r.starsAt || null,
    starsSource: r.starsSource || null, // "github" = exact, "shields" = approximate
    skillName: r.skillName || "",
    metaAt: r.metaAt || null,
    prompt: r.prompt || "", // 提示词正文（类型=提示词）
    repoMeta: r.repoMeta || null, // v0.6.0 GitHub 仓库元信息（description/topics/language）
    repoTopics: Array.isArray(r.repoTopics) ? r.repoTopics : [], // 仓库自带 topics（作者原词，与用户标签分开）
    pendingEnrich: !!r.pendingEnrich, // v0.6.0 页面沙箱无网络，等待 agent 侧补全
    };
  });
  const stages = Array.isArray(lib?.stages)
    ? lib.stages.map((s, i) => ({
        id: s.id, name: String(s.name || ""), order: typeof s.order === "number" ? s.order : i,
        color: s.color || "",
      })).sort((a, b) => a.order - b.order)
    : undefined;
  const edges = Array.isArray(lib?.edges)
    ? lib.edges.filter((e) => e && e.from != null && e.to != null).map((e) => ({
        id: e.id, from: e.from, to: e.to,
        kind: EDGE_KINDS[e.kind] ? e.kind : "flow", label: e.label || "",
      }))
    : undefined;
  return { version: 1, collections, resources, stages, edges };
}

// Migrations (idempotent): remove empty built-in 「TKGR 课题」; ensure
// workflow stages + per-resource stage + seed edges for pre-v0.4 libraries.
// User stages/edges are never overwritten: seeding only fills what is absent
// (edges only when the field itself is missing, so deleting all edges sticks).
export function migrateLibrary(lib, seed = null) {
  let changed = 0;
  lib.collections = lib.collections.filter((c) => {
    const drop = c.name === "TKGR 课题" &&
      !lib.resources.some((r) => r.collectionId === c.id);
    if (drop) changed++;
    return !drop;
  });
  let s = seed;
  if (!s) { try { s = loadSeed(); } catch { s = null; } }
  if (!Array.isArray(lib.stages)) {
    lib.stages = JSON.parse(JSON.stringify(s?.stages || DEFAULT_STAGES));
    changed++;
  }
  const stageIds = new Set(lib.stages.map((x) => x.id));
  const seedStageByUrl = new Map(), seedStageById = new Map();
  for (const r of s?.resources || []) {
    if (!r.stage) continue;
    if (r.url) seedStageByUrl.set(canonicalizeUrl(r.url), r.stage);
    seedStageById.set(r.id, r.stage);
  }
  for (const r of lib.resources) {
    // 多环节：先按 stages 收敛到合法环节，再回写主环节 stage
    const list = (Array.isArray(r.stages) ? r.stages : []).filter((x) => stageIds.has(x));
    if (!list.length && r.stage && stageIds.has(r.stage)) list.push(r.stage);
    if (!list.length) {
      const fromSeed = (r.url && seedStageByUrl.get(canonicalizeUrl(r.url))) || seedStageById.get(r.id);
      const inferred = (fromSeed && stageIds.has(fromSeed)) ? fromSeed : inferStage(lib, r);
      if (inferred) list.push(inferred);
    }
    if (JSON.stringify(list) !== JSON.stringify(r.stages)) { r.stages = list; changed++; }
    const primary = list[0] ?? null;
    if (r.stage !== primary) { r.stage = primary; changed++; }
  }
  if (!Array.isArray(lib.edges)) {
    lib.edges = seedEdgesFor(lib, s);
    changed++;
  } else {
    const ids = new Set(lib.resources.map((r) => r.id));
    const before = lib.edges.length;
    lib.edges = dedupeEdges(lib.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to));
    if (lib.edges.length !== before) changed++;
  }
  return changed;
}

function seedEdgesFor(lib, seed) {
  if (!seed?.edges?.length) return [];
  const byUrl = new Map(lib.resources.filter((r) => r.url).map((r) => [canonicalizeUrl(r.url), r.id]));
  const seedById = new Map((seed.resources || []).map((r) => [r.id, r]));
  const out = [];
  for (const e of seed.edges) {
    const mapEnd = (seedId) => {
      const sr = seedById.get(seedId);
      if (sr?.url && byUrl.has(canonicalizeUrl(sr.url))) return byUrl.get(canonicalizeUrl(sr.url));
      return lib.resources.some((r) => r.id === seedId) ? seedId : null;
    };
    const from = mapEnd(e.from), to = mapEnd(e.to);
    if (from != null && to != null && from !== to) {
      out.push({ id: "e" + (out.length + 1), from, to, kind: e.kind, label: e.label || "" });
    }
  }
  return dedupeEdges(out);
}

export function dedupeEdges(edges) {
  const seen = new Set();
  return edges.filter((e) => {
    const key = e.kind === "replace"
      ? [Math.min(e.from, e.to), Math.max(e.from, e.to), e.kind].join("|")
      : [e.from, e.to, e.kind].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Guess a workflow stage from tags/title when migrating or adding.
export function inferStage(lib, r) {
  const text = [...(r.tags || []), r.title || "", r.summary || ""].join(" ");
  const rules = [
    [/绘图|matplotlib|示意图|配图|矢量/, "数据绘图"],
    [/润色|降AIGC|投稿|审稿回复/, "润色投稿"],
    [/论文|成稿|写作|摘要|引言|最佳论文/, "论文写作"],
    [/科研方法|导师|文献|选题|调研/, "选题调研"],
    [/实验|训练|代码|复现|环境/, "实验实现"],
    [/方案|设计|方法/, "方案设计"],
  ];
  for (const [re, name] of rules) {
    if (re.test(text)) {
      const st = (lib.stages || []).find((x) => x.name === name);
      if (st) return st.id;
    }
  }
  return null;
}

export function stageName(lib, id) {
  return (lib.stages || []).find((x) => x.id === id)?.name || "未归类";
}

function resolveStage(lib, input, { create = true } = {}) {
  if (input === undefined || input === null || input === "" || input === "未归类") {
    return { stage: null, createdStage: null };
  }
  const st = (lib.stages || []).find((x) => x.name === input || x.id === input);
  if (st) return { stage: st.id, createdStage: null };
  if (create && typeof input === "string" && input.trim()) {
    const made = createStage(lib, { name: input });
    if (made.stage) return { stage: made.stage.id, createdStage: made.stage.name };
  }
  return { stage: null, createdStage: null };
}

// --- URL handling -----------------------------------------------------------

export function canonicalizeUrl(raw) {
  let s = String(raw || "").trim();
  // Accept pasted share text: take the first URL-looking token.
  const m = s.match(/https?:\/\/[^\s"'<>]+/);
  if (m) s = m[0];
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return s;
  }
  u.protocol = "https:";
  u.hash = "";
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  u.hostname = host;
  // Drop tracking params.
  for (const k of [...u.searchParams.keys()]) {
    if (/^(utm_|s$|t$|a$|ref|fbclid|gclid|si$|feature$|spm|share|from|is_from|vd_source|seid|share_source|share_medium|share_plat|share_tag|share_session_id|tt_from|u_code|did|iid|with_sec_did|sec_uid|previous_page)/i.test(k)) u.searchParams.delete(k);
  }
  if (host === "github.com") {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 2) {
      u.pathname = "/" + parts[0] + "/" + parts[1].replace(/\.git$/, "");
      u.search = "";
    }
  }
  if (host === "x.com" || host === "twitter.com" || host === "mobile.twitter.com") {
    u.hostname = "x.com";
    u.pathname = u.pathname.replace(/\/(photo|video)\/\d+$/, "");
    u.search = "";
  }
  if (["v.douyin.com", "douyin.com", "xhslink.com", "xiaohongshu.com", "b23.tv"].includes(host)) {
    u.search = "";
  }
  if (host === "bilibili.com" || host.endsWith(".bilibili.com")) {
    u.hostname = "bilibili.com";
    if (!/^\/video\//.test(u.pathname)) u.search = "";
    else { for (const k of [...u.searchParams.keys()]) if (k !== "p") u.searchParams.delete(k); }
  }
  if (host === "mp.weixin.qq.com") {
    for (const k of [...u.searchParams.keys()]) {
      if (!["__biz", "mid", "idx", "sn"].includes(k)) u.searchParams.delete(k);
    }
  }
  if (host === "zhihu.com" || host.endsWith(".zhihu.com")) u.search = "";
  if (host === "arxiv.org") {
    u.pathname = u.pathname.replace(/^\/pdf\//, "/abs/").replace(/\.pdf$/, "");
    u.search = "";
  }
  let out = u.toString();
  if (out.endsWith("/") && u.pathname !== "/") out = out.slice(0, -1);
  return out;
}

export function deriveFromUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { title: url, type: "其他", source: "" };
  }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && parts.length >= 2) {
    const [owner, repo] = parts;
    const type = /skill/i.test(repo) ? "Skill" : "GitHub 仓库";
    return { title: repo, type, source: "GitHub · " + owner };
  }
  if (host === "x.com" || host === "twitter.com") {
    const handle = parts[0] || "";
    if (parts[1] === "status" && parts[2]) {
      return { title: `@${handle} 的帖子`, type: "推特", source: "推特 / X", tags: ["推特", handle] };
    }
    return { title: `@${handle}`, type: "推特", source: "推特 / X", tags: ["推特", handle] };
  }
  if (host === "arxiv.org" && parts.length >= 2) {
    return { title: "arXiv:" + parts[1], type: "论文", source: "arXiv", tags: ["论文"] };
  }
  const plat = platformForHost(host);
  if (plat) return { title: plat.name + "分享", type: plat.type, source: plat.name, tags: [plat.type] };
  return { title: host + (u.pathname !== "/" ? u.pathname : ""), type: "其他", source: host };
}


// --- Chinese social share text （抖音/小红书/B站/微信公众号/知乎） --------------
// Share text often has NO usable URL, only a 口令 code: never fabricate a URL
// from the code. Title comes from 【...】, hashtags become tags.
export const SHARE_PLATFORMS = [
  { type: "抖音", name: "抖音", hosts: ["v.douyin.com", "douyin.com"], keywords: /抖音/, favicon: "https://www.douyin.com/favicon.ico" },
  { type: "小红书", name: "小红书", hosts: ["xhslink.com", "xiaohongshu.com"], keywords: /小红书|RED/, favicon: "https://www.xiaohongshu.com/favicon.ico" },
  { type: "B站", name: "B站", hosts: ["b23.tv", "bilibili.com"], keywords: /哔哩哔哩|bilibili|B站/i, favicon: "https://www.bilibili.com/favicon.ico" },
  { type: "微信公众号", name: "微信公众号", hosts: ["mp.weixin.qq.com"], keywords: /微信公众号|公众号/, favicon: "https://mp.weixin.qq.com/favicon.ico" },
  { type: "知乎", name: "知乎", hosts: ["zhihu.com"], keywords: /知乎/, favicon: "https://www.zhihu.com/favicon.ico" },
];
export function platformForHost(host) {
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  return SHARE_PLATFORMS.find((p) => p.hosts.some((x) => h === x || h.endsWith("." + x))) || null;
}
function extractUrls(text) {
  return [...String(text).matchAll(/https?:\/\/[^\s"'<>【】]+/g)]
    .map((m) => m[0].replace(/[，。；、）)】]+$/, ""));
}
function cleanShareCode(tok) {
  return String(tok || "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}
function extractShareCode(text, platform) {
  const explicit = text.match(/(?:分享)?口令[:：]?\s*([^\s，。；]+)/);
  if (explicit) return cleanShareCode(explicit[1]);
  // Code usually trails the boilerplate: 「…即可阅读文章 ŠŠtGWFyLKVpc9︽︽」
  const after = text.match(/(?:阅读文章|观看视频|查看作品|打开抖音|打开小红书|即可阅读|复制打开)[^A-Za-z0-9\u00C0-\u024F]*([A-Za-z0-9\u00C0-\u024F]{6,})/);
  if (after && platform.type === "抖音") {
    // include leading decorative latin-extended chars of the token
    const tail = text.slice(text.indexOf(after[1]));
    const tok = tail.match(/^[^\s，。；]+/);
    if (tok) return cleanShareCode(tok[0]);
  }
  const tokens = text.split(/\s+/).map(cleanShareCode)
    .filter((t) => t.length >= 8 && /[A-Za-z]/.test(t) && /\d/.test(t) && !/https?|douyin|xhslink|b23|bilibili|zhihu|weixin/i.test(t));
  tokens.sort((a, b) => b.length - a.length);
  return tokens[0] || "";
}
// Returns a resource draft or null when text isn't recognisable share text.
// draft.stage is a stage NAME (addResource resolves it); draft.collection is
// 「待整理收件箱」 when that collection exists (or lib unknown), else null.
export function parseShareText(text, lib = null) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const urls = extractUrls(raw);
  let platform = null, url = "";
  for (const u of urls) {
    try {
      const p = platformForHost(new URL(u).hostname);
      if (p) { platform = p; url = canonicalizeUrl(u); break; }
    } catch { /* ignore */ }
  }
  if (!platform) {
    platform = SHARE_PLATFORMS.find((p) => p.keywords.test(raw) &&
      (/【[^】]+】/.test(raw) || /复制|长按|打开|分享/.test(raw))) || null;
  }
  if (!platform) return null;
  if (!url && urls.length && platform.keywords.test(raw)) url = canonicalizeUrl(urls[0]);

  let title = "", author = "";
  const bracket = raw.match(/【([^】]+)】/);
  if (bracket) {
    const inner = bracket[1].trim();
    const authorMatch = inner.match(/^(.+?)(?:的作品|的视频|的笔记|发布的作品|发布的视频)$/);
    if (authorMatch) {
      author = authorMatch[1].trim();
      const rest = raw.slice(bracket.index + bracket[0].length)
        .replace(/https?:\/\/[^\s"'<>]+/g, " ")
        .replace(/#[^\s#]+/g, " ")
        .replace(/(?:复制|长按)?打开(?:抖音|小红书|哔哩哔哩|B站|知乎)[^，。；]*/g, " ")
        .replace(/复制此链接.*$/, " ").replace(/长按复制.*$/, " ")
        .trim().replace(/\s+/g, " ");
      title = rest.split(/[，。；]/)[0].trim();
    } else {
      title = inner;
    }
  }
  if (!title && url) title = deriveFromUrl(url).title;
  if (!title) title = platform.name + "分享";
  const hashtags = [...raw.matchAll(/#([^\s#，。；【】]+)/g)].map((m) => m[1]);
  const tags = [...new Set([platform.type, ...hashtags])];
  const shareCode = extractShareCode(raw, platform);
  const dateFrag = (raw.match(/\d{1,2}\/\d{1,2}\s*:?\d{1,2}(?::\d{2})?\s*[ap]m/i) ||
    raw.match(/\d{1,2}月\d{1,2}日/) || [])[0] || "";
  const notes = [
    shareCode ? "分享口令：" + shareCode : "",
    author ? "作者：" + author : "",
    dateFrag ? "分享时间：" + dateFrag.replace(/\s+/g, " ") : "",
    "原文：" + raw,
  ].filter(Boolean).join("\n");
  const stageLib = lib?.stages?.length ? lib : { stages: DEFAULT_STAGES };
  const stageId = inferStage(stageLib, { tags, title, summary: "" });
  const inbox = lib ? lib.collections.find((c) => c.name.includes("收件箱")) : { name: "待整理收件箱" };
  return {
    title, type: platform.type,
    source: author ? platform.name + " · " + author : platform.name,
    author, url, tags, notes, summary: "", shareCode,
    status: "",
    stage: stageId ? stageName(stageLib, stageId) : null,
    collection: inbox ? inbox.name : null,
  };
}
export function findDuplicate(lib, { url = "", shareCode = "", type = "", title = "" } = {}) {
  if (url) {
    const cu = canonicalizeUrl(url);
    const hit = lib.resources.find((r) => r.url && canonicalizeUrl(r.url) === cu);
    if (hit) return hit;
  }
  if (shareCode) {
    const hit = lib.resources.find((r) => r.shareCode && r.shareCode === shareCode);
    if (hit) return hit;
  }
  if (type && title) {
    return lib.resources.find((r) => r.type === type && r.title === title) || null;
  }
  return null;
}

// --- Operations -------------------------------------------------------------

function collectionName(lib, id) {
  return lib.collections.find((c) => c.id === id)?.name || "未分类";
}

function publicView(lib, r) {
  return {
    id: r.id, title: r.title, type: r.type, url: r.url,
    collection: collectionName(lib, r.collectionId),
    stage: stageName(lib, r.stage),
    status: r.status, rating: r.rating, source: r.source,
    summary: r.summary, scenario: r.scenario, tags: r.tags || [],
    command: r.command || "", notes: r.notes || "", shareCode: r.shareCode || "",
    prompt: r.prompt || "",
    stars: r.stars == null ? null : r.stars, starsAt: r.starsAt || null,
    starsSource: r.starsSource || null,
    skillName: r.skillName || "", metaAt: r.metaAt || null,
    repoTopics: Array.isArray(r.repoTopics) ? r.repoTopics : [],
    pinned: !!r.pinned, useCount: r.useCount || 0,
    lastUsedAt: r.lastUsedAt || null, createdAt: r.createdAt || null,
    updatedAt: r.updatedAt || null,
  };
}

// Search syntax: plain keywords (AND) plus tag: type: status: collection:
// pinned:yes filters. Chinese colon ： also accepted.
export function parseQuery(query = "") {
  const out = { terms: [], tag: "", type: "", status: "", collection: "", stage: "", pinned: null };
  for (const tok of String(query).trim().split(/\s+/).filter(Boolean)) {
    const m = tok.match(/^(tag|type|status|collection|stage|pinned)[:：](.+)$/i);
    if (!m) { out.terms.push(tok.toLowerCase()); continue; }
    const [, k, v] = m;
    if (k.toLowerCase() === "pinned") out.pinned = /^(yes|true|1|是)$/i.test(v);
    else out[k.toLowerCase()] = v;
  }
  return out;
}

export function filterResources(lib, { query = "", collection = "", collectionId, type = "", status = "", tag = "", stage = "", pinned = null } = {}) {
  const pq = parseQuery(query);
  const wantCollection = collection || pq.collection;
  const wantType = type || pq.type;
  const wantStatus = status || pq.status;
  const wantTag = tag || pq.tag;
  const wantPinned = pinned !== null && pinned !== undefined ? pinned : pq.pinned;
  const wantStage = stage || pq.stage;
  return lib.resources.filter((r) => {
    if (collectionId !== undefined && collectionId !== null && collectionId !== "" &&
        r.collectionId !== collectionId) return false;
    if (wantCollection && collectionName(lib, r.collectionId) !== wantCollection) return false;
    if (wantType && r.type !== wantType) return false;
    if (wantStatus && r.status !== wantStatus) return false;
    if (wantTag && !(r.tags || []).includes(wantTag)) return false;
    if (wantPinned !== null && !!r.pinned !== wantPinned) return false;
    if (wantStage) {
      // 跨环节资源：只要任一环节匹配就算命中
      const ids = r.stages?.length ? r.stages : [r.stage];
      if (!ids.some((id) => stageName(lib, id) === wantStage)) return false;
    }
    if (!pq.terms.length) return true;
    const hay = [r.title, r.summary, r.scenario, r.source, r.url, r.type, r.status, r.shareCode || "", r.notes || "",
      r.prompt || "", r.skillName || "",
      collectionName(lib, r.collectionId),
      ...(r.stages?.length ? r.stages : [r.stage]).map((id) => stageName(lib, id)), ...(r.tags || []),
      ...(r.repoTopics || [])].join(" ").toLowerCase();
    return pq.terms.every((t) => hay.includes(t));
  });
}

export const SORTS = ["recent", "used", "rating", "title", "useCount", "stars"];
export function sortResources(list, sort = "recent") {
  const by = {
    recent: (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || b.id - a.id,
    used: (a, b) => String(b.lastUsedAt || "").localeCompare(String(a.lastUsedAt || "")),
    rating: (a, b) => (b.rating || 0) - (a.rating || 0),
    title: (a, b) => String(a.title).localeCompare(String(b.title), "zh"),
    useCount: (a, b) => (b.useCount || 0) - (a.useCount || 0),
    // star 多的在前；没有 star 的资源（提示词、笔记、非 GitHub 链接）排最后
    stars: (a, b) => (b.stars == null ? -1 : b.stars) - (a.stars == null ? -1 : a.stars) ||
      String(a.title).localeCompare(String(b.title), "zh"),
  }[sort] || (() => 0);
  return [...list].sort((a, b) => (!!b.pinned - !!a.pinned) || by(a, b));
}

export function searchResources(lib, opts = {}) {
  const { limit = 20, sort = "recent" } = opts;
  return sortResources(filterResources(lib, opts), sort)
    .slice(0, Math.max(1, limit)).map((r) => publicView(lib, r));
}

export function listLibrary(lib, { collection = "" } = {}) {
  const collections = lib.collections.map((c) => ({
    id: c.id, name: c.name, description: c.description || "",
    color: c.color || "", icon: c.icon || "",
    count: lib.resources.filter((r) => r.collectionId === c.id).length,
  }));
  const resources = lib.resources
    .filter((r) => !collection || collectionName(lib, r.collectionId) === collection)
    .map((r) => ({ id: r.id, title: r.title, type: r.type, url: r.url, collection: collectionName(lib, r.collectionId), stage: stageName(lib, r.stage), status: r.status, rating: r.rating, pinned: !!r.pinned }));
  const stages = (lib.stages || []).map((st) => ({
    id: st.id, name: st.name, order: st.order, color: st.color || "",
    count: lib.resources.filter((r) => r.stage === st.id).length,
  }));
  return {
    total: lib.resources.length,
    uncategorized: lib.resources.filter((r) => r.collectionId == null).length,
    collections, stages, edges: (lib.edges || []).length, resources,
  };
}

export function libraryStats(lib) {
  const by = (fn) => {
    const m = {};
    for (const r of lib.resources) { const k = fn(r) || "未分类"; m[k] = (m[k] || 0) + 1; }
    return m;
  };
  const tagCounts = {};
  for (const r of lib.resources) for (const t of r.tags || []) tagCounts[t] = (tagCounts[t] || 0) + 1;
  return {
    total: lib.resources.length,
    collections: lib.collections.length,
    uncategorized: lib.resources.filter((r) => r.collectionId == null).length,
    pinned: lib.resources.filter((r) => r.pinned).length,
    byStatus: by((r) => r.status),
    byType: by((r) => r.type),
    byCollection: by((r) => collectionName(lib, r.collectionId)),
    byStage: by((r) => stageName(lib, r.stage)),
    edges: (lib.edges || []).length,
    edgesByKind: Object.fromEntries(Object.keys(EDGE_KINDS).map((k) =>
      [EDGE_KINDS[k], (lib.edges || []).filter((e) => e.kind === k).length])),
    topTags: Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 20)
      .map(([tag, count]) => ({ tag, count })),
    recent: sortResources(lib.resources, "recent").slice(0, 5)
      .map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt || null })),
  };
}

function resolveCollection(lib, input, { create = true } = {}) {
  if (input === undefined || input === null || input === "" || input === "未分类") {
    return { collectionId: null, createdCollection: null };
  }
  const c = lib.collections.find((x) => x.name === input || x.id === input);
  if (c) return { collectionId: c.id, createdCollection: null };
  if (create && typeof input === "string" && input.trim()) {
    const made = createCollection(lib, { name: input });
    if (made.created) return { collectionId: made.collection.id, createdCollection: made.collection.name };
  }
  return { collectionId: null, createdCollection: null };
}

// Mutates lib. input.url may be empty for a plain-text note (title required then).
export function addResource(lib, input) {
  // Chinese social share text （抖音口令 etc.): parse first, explicit fields win.
  if (input.text) {
    const draft = parseShareText(input.text, lib);
    if (draft) input = { ...draft, ...Object.fromEntries(
      Object.entries(input).filter(([, v]) => v !== undefined && v !== "")) };
    else if (!input.url && !input.title) {
      const isPrompt = input.type === "提示词";
      input = { ...input,
        title: String(input.text).trim().slice(0, 80),
        type: input.type || "笔记",
        notes: isPrompt ? (input.notes || "") : (input.notes || String(input.text)),
        prompt: isPrompt ? (input.prompt || String(input.text)) : (input.prompt || "") };
    }
  }
  const hasUrl = !!(input.url && String(input.url).trim());
  const url = hasUrl ? canonicalizeUrl(input.url) : "";
  const existing = findDuplicate(lib, {
    url, shareCode: input.shareCode || "",
    type: input.type || (hasUrl ? deriveFromUrl(url).type : ""),
    title: input.title || (hasUrl ? deriveFromUrl(url).title : ""),
  });
  if (existing && (url || input.shareCode)) {
    return { created: false, duplicate: true, resource: publicView(lib, existing) };
  }
  const derived = hasUrl ? deriveFromUrl(url) : { title: "", type: input.type || "笔记", source: "", tags: [] };
  let { collectionId, createdCollection } = resolveCollection(lib, input.collection);
  if (input.collection === undefined) {
    const inbox = lib.collections.find((c) => c.name.includes("收件箱"));
    collectionId = inbox ? inbox.id : null;
  }
  const now = new Date().toISOString();
  let { stage, createdStage } = resolveStage(lib, input.stage);
  const resource = {
    id: lib.resources.reduce((mx, r) => Math.max(mx, r.id || 0), 0) + 1,
    title: input.title || derived.title || "未命名笔记",
    type: input.type || derived.type,
    url, collectionId,
    status: STATUSES.includes(input.status) ? input.status : "",
    rating: input.rating ? Math.min(5, Math.max(1, Math.round(input.rating))) : 3,
    source: input.source ?? derived.source,
    summary: input.summary || "", scenario: input.scenario || "",
    tags: input.tags?.length ? input.tags : derived.tags || [],
    command: input.command || "", notes: input.notes || "", shareCode: input.shareCode || "",
    prompt: input.prompt || "",
    stars: typeof input.stars === "number" ? input.stars : null, starsAt: null,
    skillName: input.skillName || "", metaAt: null,
    icon: input.icon || "", pinned: !!input.pinned,
    stage: stage ?? inferStage(lib, { tags: input.tags?.length ? input.tags : derived.tags || [], title: input.title || derived.title, summary: input.summary || "" }),
    stages: [].concat(input.stages?.length ? input.stages.map((one) => resolveStage(lib, one).stage).filter(Boolean)
      : (stage ?? inferStage(lib, { tags: input.tags?.length ? input.tags : derived.tags || [], title: input.title || derived.title, summary: input.summary || "" })) || []),
    nodeOrder: null,
    useCount: 0, lastUsedAt: null, createdAt: now, updatedAt: now,
  };
  lib.resources.unshift(resource);
  return { created: true, createdCollection, createdStage, resource: publicView(lib, resource) };
}

export function updateResource(lib, input) {
  let r = null;
  if (input.id != null) r = lib.resources.find((x) => x.id === input.id);
  if (!r && input.url) {
    const url = canonicalizeUrl(input.url);
    r = lib.resources.find((x) => x.url && canonicalizeUrl(x.url) === url);
  }
  if (!r) return { updated: false, error: "找不到该资源（id/url 不匹配）" };
  for (const k of ["status", "summary", "notes", "scenario", "title", "type", "command", "source", "shareCode", "prompt", "skillName"]) {
    if (input[k] !== undefined) r[k] = input[k];
  }
  if (input.newUrl !== undefined) {
    const nu = input.newUrl ? canonicalizeUrl(input.newUrl) : "";
    if (nu !== r.url) { r.url = nu; r.icon = ""; }
  }
  if (input.rating !== undefined) r.rating = Math.min(5, Math.max(1, Math.round(input.rating)));
  if (input.tags !== undefined) r.tags = input.tags;
  if (input.pinned !== undefined) r.pinned = !!input.pinned;
  let createdCollection = null, createdStage = null;
  if (input.collection !== undefined) {
    ({ collectionId: r.collectionId, createdCollection } = resolveCollection(lib, input.collection));
  }
  if (input.stage !== undefined) {
    const one = resolveStage(lib, input.stage);
    createdStage = one.createdStage;
    r.stage = one.stage;
    r.stages = one.stage ? [one.stage] : [];
  }
  if (input.stages !== undefined) {
    const ids = [];
    for (const name of input.stages || []) {
      const one = resolveStage(lib, name);
      if (one.createdStage && !createdStage) createdStage = one.createdStage;
      if (one.stage && !ids.includes(one.stage)) ids.push(one.stage);
    }
    r.stages = ids;
    r.stage = ids[0] ?? null;
  }
  r.updatedAt = new Date().toISOString();
  return { updated: true, createdCollection, createdStage, resource: publicView(lib, r) };
}

export function markUsed(lib, id) {
  const r = lib.resources.find((x) => x.id === id);
  if (!r) return { updated: false, error: "找不到该资源" };
  r.useCount = (r.useCount || 0) + 1;
  r.lastUsedAt = new Date().toISOString();

  r.updatedAt = r.lastUsedAt;
  return { updated: true, resource: publicView(lib, r) };
}

// --- Batch ops (return data the page needs for undo) -------------------------

export function batchMove(lib, ids, collection) {
  const { collectionId, createdCollection } = resolveCollection(lib, collection);
  let moved = 0;
  for (const r of lib.resources) if (ids.includes(r.id)) { r.collectionId = collectionId; moved++; }
  return { moved, createdCollection, collection: collectionName(lib, collectionId) };
}

export function batchAddTag(lib, ids, tag) {
  const t = String(tag || "").trim();
  if (!t) return { tagged: 0, error: "标签不能为空" };
  let tagged = 0;
  for (const r of lib.resources) {
    if (ids.includes(r.id) && !(r.tags || []).includes(t)) { r.tags = [...(r.tags || []), t]; tagged++; }
  }
  return { tagged, tag: t };
}

export function batchDelete(lib, ids) {
  const removed = [];
  lib.resources = lib.resources.filter((r, i) => {
    if (ids.includes(r.id)) { removed.push({ index: i, resource: r }); return false; }
    return true;
  });
  const removedEdges = (lib.edges || []).filter((e) => ids.includes(e.from) || ids.includes(e.to));
  lib.edges = (lib.edges || []).filter((e) => !ids.includes(e.from) && !ids.includes(e.to));
  return { deleted: removed.length, removed, removedEdges };
}

export function restoreResources(lib, removed, removedEdges = []) {
  for (const { index, resource } of [...removed].sort((a, b) => a.index - b.index)) {
    if (!lib.resources.some((r) => r.id === resource.id)) {
      lib.resources.splice(Math.min(index, lib.resources.length), 0, resource);
    }
  }
  lib.edges = dedupeEdges([...(lib.edges || []), ...removedEdges]);
  return { restored: removed.length };
}

// --- Paste parsing + import/export -------------------------------------------

// Each non-empty line -> one entry. URL lines derive title/type/source;
// plain lines become notes. Marks duplicates against lib when given.
export function parsePaste(text, lib = null) {
  const rawText = String(text || "");
  const lines = rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  // A single share blob (may span lines) parses as one entry.
  const whole = lines.length > 1 ? parseShareText(rawText, lib) : null;
  const standalone = lines.filter((l) => /^https?:\/\//.test(l) || /【[^】]+】/.test(l)).length;
  const units = whole && standalone <= 1 ? [rawText.trim()] : lines;
  const seen = new Set();
  return units.map((line) => {
    const draft = parseShareText(line, lib);
    if (draft) {
      const key = draft.url || draft.shareCode || draft.type + "|" + draft.title;
      const duplicate = seen.has(key) ||
        !!(lib && findDuplicate(lib, draft) && (draft.url || draft.shareCode));
      seen.add(key);
      return { raw: line, ...draft, duplicate };
    }
    const m = line.match(/https?:\/\/[^\s"'<>]+/);
    if (!m) return { raw: line, url: "", title: line.slice(0, 80), type: "笔记", source: "", duplicate: false };
    const url = canonicalizeUrl(m[0]);
    const d = deriveFromUrl(url);
    const duplicate = seen.has(url) ||
      (lib?.resources || []).some((r) => r.url && canonicalizeUrl(r.url) === url);
    seen.add(url);
    return { raw: line, url, title: d.title, type: d.type, source: d.source, tags: d.tags || [], duplicate };
  });
}

export function importMerge(lib, incoming) {
  if (!incoming || !Array.isArray(incoming.resources)) {
    return { imported: 0, skipped: 0, error: "格式不对：需要含 resources 数组" };
  }
  const colMap = new Map();
  for (const c of incoming.collections || []) {
    const found = lib.collections.find((x) => x.name === c.name);
    if (found) colMap.set(c.id, found.id);
    else {
      const made = createCollection(lib, { name: c.name, description: c.description, color: c.color, icon: c.icon });
      if (made.collection) colMap.set(c.id, made.collection.id);
    }
  }
  const stageMap = new Map();
  for (const st of incoming.stages || []) {
    const found = (lib.stages || []).find((x) => x.name === st.name || x.id === st.id);
    if (found) stageMap.set(st.id, found.id);
    else {
      const made = createStage(lib, { name: st.name, color: st.color });
      if (made.stage) stageMap.set(st.id, made.stage.id);
    }
  }
  let imported = 0, skipped = 0;
  const idMap = new Map(); // incoming resource id -> library resource id
  for (const r of incoming.resources) {
    const url = r.url ? canonicalizeUrl(r.url) : "";
    const existing = findDuplicate(lib, { url, shareCode: r.shareCode || "", type: r.type, title: r.title });
    if (existing && !url && !r.shareCode && !(r.type && r.title)) { /* unreachable guard */ }
    if (existing) { idMap.set(r.id, existing.id); skipped++; continue; }
    const made = normalize({ resources: [{
      ...r, id: lib.resources.reduce((mx, x) => Math.max(mx, x.id || 0), 0) + 1,
      url, collectionId: colMap.get(r.collectionId) ?? null,
      stage: stageMap.get(r.stage) ?? null,
      stages: (Array.isArray(r.stages) ? r.stages : []).map((s) => stageMap.get(s)).filter(Boolean),
    }] }).resources[0];
    lib.resources.push(made);
    idMap.set(r.id, made.id);
    imported++;
  }
  let edgesImported = 0;
  for (const e of incoming.edges || []) {
    const from = idMap.get(e.from), to = idMap.get(e.to);
    if (from == null || to == null || from === to) continue;
    const res = addEdge(lib, { from, to, kind: e.kind, label: e.label });
    if (res.created) edgesImported++;
  }
  return { imported, skipped, edgesImported };
}

export function toMarkdown(lib) {
  const lines = ["# 科研资源库", ""];
  const groups = [...lib.collections.map((c) => [c.name, lib.resources.filter((r) => r.collectionId === c.id)]),
    ["未分类", lib.resources.filter((r) => r.collectionId == null)]];
  for (const [name, rs] of groups) {
    if (!rs.length) continue;
    lines.push("## " + name, "");
    for (const r of sortResources(rs, "recent")) {
      const title = r.url ? `[${r.title}](${r.url})` : r.title;
      const stars = r.stars != null ? ` · ⭐${r.stars}` : "";
      lines.push(`- ${r.pinned ? "📌 " : ""}${title}（${r.type} · ${stageName(lib, r.stage)} · ${r.status} · ${"★".repeat(r.rating || 0)}${stars}）${r.summary ? " — " + r.summary : ""}`);
      if (r.prompt) lines.push("  - 提示词：`" + r.prompt.replace(/\n/g, " ⏎ ") + "`");
    }
    lines.push("");
  }
  if ((lib.edges || []).length) {
    const titleOf = (id) => lib.resources.find((r) => r.id === id)?.title || ("#" + id);
    lines.push("## 关系", "");
    for (const e of lib.edges) {
      const arrow = e.kind === "replace" ? "⇄" : "→";
      lines.push(`- ${titleOf(e.from)} ${arrow} ${titleOf(e.to)}（${EDGE_KINDS[e.kind] || e.kind}${e.label ? "：" + e.label : ""}）`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// --- Collections (fully user-owned; nothing built-in) ------------------------

export function createCollection(lib, { name, description = "", color = "", icon = "" } = {}) {
  const n = String(name || "").trim();
  if (!n) return { created: false, error: "集合名不能为空" };
  const existing = lib.collections.find((c) => c.name === n);
  if (existing) return { created: false, duplicate: true, collection: existing };
  const collection = {
    id: lib.collections.reduce((mx, c) => Math.max(mx, c.id || 0), 0) + 1,
    name: n, description: String(description || ""),
    color: color || COLLECTION_COLORS[lib.collections.length % COLLECTION_COLORS.length],
    icon: String(icon || ""),
  };
  lib.collections.push(collection);
  return { created: true, collection };
}

export function renameCollection(lib, { name, newName, description, color, icon } = {}) {
  const c = lib.collections.find((x) => x.name === name || x.id === name);
  if (!c) return { updated: false, error: "找不到该集合" };
  if (newName !== undefined) {
    const n = String(newName).trim();
    if (!n) return { updated: false, error: "集合名不能为空" };
    if (lib.collections.some((x) => x.id !== c.id && x.name === n)) {
      return { updated: false, error: "已有同名集合" };
    }
    c.name = n;
  }
  if (description !== undefined) c.description = String(description);
  if (color !== undefined) c.color = String(color);
  if (icon !== undefined) c.icon = String(icon);
  return { updated: true, collection: c };
}

// ANY collection can be deleted, including the last. Its resources move to
// 待整理收件箱 when that exists (and isn't the deleted one), else 未分类.
export function deleteCollection(lib, { name } = {}) {
  const c = lib.collections.find((x) => x.name === name || x.id === name);
  if (!c) return { deleted: false, error: "找不到该集合" };
  const rest = lib.collections.filter((x) => x.id !== c.id);
  const target = rest.find((x) => x.name.includes("收件箱")) || null;
  let moved = 0;
  for (const r of lib.resources) {
    if (r.collectionId === c.id) { r.collectionId = target ? target.id : null; moved++; }
  }
  lib.collections = rest;
  return { deleted: true, collection: c.name, movedTo: target ? target.name : "未分类", moved };
}

export function moveCollection(lib, { name, direction } = {}) {
  const i = lib.collections.findIndex((x) => x.name === name || x.id === name);
  if (i < 0) return { moved: false, error: "找不到该集合" };
  const j = direction === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= lib.collections.length) return { moved: false, error: "已在边界" };
  [lib.collections[i], lib.collections[j]] = [lib.collections[j], lib.collections[i]];
  return { moved: true, collections: lib.collections.map((c) => c.name) };
}

// --- Workflow stages + topology edges ----------------------------------------
// Stages are user-owned like collections (rename/add/delete/reorder).
// Edges: flow 前后衔接 / replace 并列替换 / combine 配合组合 / reference 参考启发.

export function createStage(lib, { name, color = "" } = {}) {
  const n = String(name || "").trim();
  if (!n) return { created: false, error: "环节名不能为空" };
  lib.stages = lib.stages || [];
  const existing = lib.stages.find((x) => x.name === n);
  if (existing) return { created: false, duplicate: true, stage: existing };
  const stage = {
    id: "stage-" + Date.now().toString(36) + "-" + (lib.stages.length + 1),
    name: n,
    order: lib.stages.reduce((mx, x) => Math.max(mx, x.order ?? -1), -1) + 1,
    color: color || COLLECTION_COLORS[lib.stages.length % COLLECTION_COLORS.length],
  };
  lib.stages.push(stage);
  return { created: true, stage };
}

export function renameStage(lib, { name, newName, color } = {}) {
  const st = (lib.stages || []).find((x) => x.name === name || x.id === name);
  if (!st) return { updated: false, error: "找不到该环节" };
  if (newName !== undefined) {
    const n = String(newName).trim();
    if (!n) return { updated: false, error: "环节名不能为空" };
    if (lib.stages.some((x) => x.id !== st.id && x.name === n)) {
      return { updated: false, error: "已有同名环节" };
    }
    st.name = n;
  }
  if (color !== undefined) st.color = String(color);
  return { updated: true, stage: st };
}

// Any stage can be deleted; its resources become 未归类.
export function deleteStage(lib, { name } = {}) {
  const st = (lib.stages || []).find((x) => x.name === name || x.id === name);
  if (!st) return { deleted: false, error: "找不到该环节" };
  let moved = 0;
  for (const r of lib.resources) {
    const before = (r.stages || []).length;
    if (Array.isArray(r.stages)) r.stages = r.stages.filter((s) => s !== st.id);
    r.stage = r.stages?.[0] ?? null;
    if (before !== (r.stages || []).length) moved++;
  }
  lib.stages = lib.stages.filter((x) => x.id !== st.id);
  lib.stages.forEach((x, i) => { x.order = i; });
  return { deleted: true, stage: st.name, movedTo: "未归类", moved };
}

export function moveStage(lib, { name, direction } = {}) {
  lib.stages = [...(lib.stages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const i = lib.stages.findIndex((x) => x.name === name || x.id === name);
  if (i < 0) return { moved: false, error: "找不到该环节" };
  const j = direction === "left" || direction === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= lib.stages.length) return { moved: false, error: "已在边界" };
  [lib.stages[i], lib.stages[j]] = [lib.stages[j], lib.stages[i]];
  lib.stages.forEach((x, k) => { x.order = k; });
  return { moved: true, stages: lib.stages.map((x) => x.name) };
}

export function resolveResource(lib, ref) {
  if (ref == null || ref === "") return null;
  if (typeof ref === "number") return lib.resources.find((r) => r.id === ref) || null;
  const s = String(ref).trim();
  return lib.resources.find((r) => String(r.id) === s) ||
    lib.resources.find((r) => r.title === s) ||
    lib.resources.find((r) => r.url && canonicalizeUrl(r.url) === canonicalizeUrl(s)) ||
    lib.resources.find((r) => r.title.toLowerCase().includes(s.toLowerCase())) || null;
}

export function addEdge(lib, { from, to, kind = "flow", label = "" } = {}) {
  if (!EDGE_KINDS[kind]) return { created: false, error: "关系类型应为 flow/replace/combine/reference" };
  const a = resolveResource(lib, from), b = resolveResource(lib, to);
  if (!a || !b) return { created: false, error: "找不到关系两端的资源（可用 id/标题/链接）" };
  if (a.id === b.id) return { created: false, error: "不能和自己建关系" };
  lib.edges = lib.edges || [];
  const dup = lib.edges.find((e) => e.kind === kind &&
    ((e.from === a.id && e.to === b.id) ||
     (kind === "replace" && e.from === b.id && e.to === a.id)));
  if (dup) return { created: false, duplicate: true, edge: dup };
  const edge = {
    id: "e" + Date.now().toString(36) + "-" + (lib.edges.length + 1),
    from: a.id, to: b.id, kind, label: String(label || ""),
  };
  lib.edges.push(edge);
  return { created: true, edge, fromTitle: a.title, toTitle: b.title, kindName: EDGE_KINDS[kind] };
}

export function removeEdge(lib, { id, from, to, kind } = {}) {
  lib.edges = lib.edges || [];
  let idx = -1;
  if (id) idx = lib.edges.findIndex((e) => e.id === id);
  if (idx < 0 && from != null && to != null) {
    const a = resolveResource(lib, from), b = resolveResource(lib, to);
    if (a && b) {
      idx = lib.edges.findIndex((e) =>
        (!kind || e.kind === kind) &&
        ((e.from === a.id && e.to === b.id) || (e.from === b.id && e.to === a.id)));
    }
  }
  if (idx < 0) return { deleted: false, error: "找不到该关系" };
  const [edge] = lib.edges.splice(idx, 1);
  return { deleted: true, edge };
}

// stage 可以传数组（多环节）或单个名字；主环节 = 第一个
export function setStage(lib, { resource, stage } = {}) {
  const r = resolveResource(lib, resource);
  if (!r) return { updated: false, error: "找不到该资源" };
  const list = (Array.isArray(stage) ? stage : [stage]).filter((x) => x != null && String(x).trim());
  const ids = [];
  let createdStage = null;
  for (const one of list) {
    const hit = resolveStage(lib, one);
    if (hit.createdStage && !createdStage) createdStage = hit.createdStage;
    if (hit.stage && !ids.includes(hit.stage)) ids.push(hit.stage);
  }
  r.stages = ids;
  r.stage = ids[0] ?? null;
  r.updatedAt = new Date().toISOString();
  return { updated: true, createdStage, resource: publicView(lib, r) };
}

export function listGraph(lib) {
  const titleOf = (id) => lib.resources.find((r) => r.id === id)?.title || ("#" + id);
  return {
    stages: (lib.stages || []).map((st) => ({
      id: st.id, name: st.name, order: st.order, color: st.color || "",
      // 多环节资源会在这几个环节里各计一次
      count: lib.resources.filter((r) => (r.stages?.length ? r.stages : [r.stage]).includes(st.id)).length,
    })),
    unclassified: lib.resources.filter((r) => !(r.stages?.length || r.stage)).length,
    nodes: lib.resources.map((r) => ({
      id: r.id, title: r.title, type: r.type, stage: stageName(lib, r.stage), status: r.status,
      stages: (r.stages?.length ? r.stages : [r.stage]).filter(Boolean).map((id) => stageName(lib, id)),
    })),
    edges: (lib.edges || []).map((e) => ({
      id: e.id, from: e.from, fromTitle: titleOf(e.from),
      to: e.to, toTitle: titleOf(e.to),
      kind: e.kind, kindName: EDGE_KINDS[e.kind], label: e.label || "",
    })),
  };
}

// --- Rich metadata (v0.5.0) ---------------------------------------------------
// The page is sandboxed (no network), so it cannot fetch icons/stars/skill meta.
// builtinIcon() gives every resource type an offline brand icon; the Node-side
// tools fetch richer data (real avatar, GitHub stars, SKILL.md frontmatter).

var GH_MARK = '<path fill="#24292f" d="M12 .5C5.37.5 0 5.87 0 12.5c0 5.3 3.44 9.8 8.21 11.39.6.11.82-.26.82-.58 0-.29-.01-1.05-.02-2.06-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.73.08-.73 1.21.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.34-5.47-5.96 0-1.32.47-2.39 1.24-3.23-.13-.3-.54-1.53.11-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.65 1.65.24 2.88.11 3.18.77.84 1.24 1.91 1.24 3.23 0 4.63-2.81 5.65-5.49 5.95.43.37.82 1.1.82 2.22 0 1.6-.01 2.89-.01 3.28 0 .32.22.7.83.58A12.01 12.01 0 0 0 24 12.5C24 5.87 18.63.5 12 .5z"/>';
var X_MARK = '<path fill="#111" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>';
var SPARK_MARK = '<path fill="none" stroke="#8a6d3b" stroke-width="1.8" stroke-linejoin="round" d="M12 2.5l2.3 6.2 6.2 2.3-6.2 2.3L12 19.5l-2.3-6.2L3.5 11l6.2-2.3z"/><circle cx="19" cy="4.5" r="1.3" fill="#b07d2b"/>';
var DOC_MARK = '<path fill="none" stroke="#3f5a7a" stroke-width="1.8" stroke-linejoin="round" d="M6 2.5h8l4 4V21.5H6z"/><path fill="none" stroke="#3f5a7a" stroke-width="1.6" d="M14 2.5V7h4M8.5 11h7M8.5 14.5h7M8.5 18h5"/>';

function escSvg(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function svgDataUri(inner, bg) {
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64">' +
    (bg ? '<rect width="24" height="24" rx="5" fill="' + bg + '"/>' : '') + inner + '</svg>';
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
function letterSvg(letter, bg) {
  return svgDataUri('<text x="12" y="16.5" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" font-weight="700" fill="#fff">' +
    escSvg(letter) + '</text>', bg);
}

// Offline brand icon by URL/type. Returns a data URI (no network needed) or "".
export function builtinIcon(url, type, title) {
  var host = "";
  try { host = new URL(canonicalizeUrl(url)).hostname.toLowerCase(); } catch (e) { /* ignore */ }
  if (type === "提示词" || /prompt/i.test(type || "")) return svgDataUri(SPARK_MARK, "#f3ece0");
  if (host === "github.com" || /skill/i.test(type || "") || /skill/i.test(url || "")) return svgDataUri(GH_MARK, "#fff");
  if (host === "x.com" || host === "twitter.com") return svgDataUri(X_MARK, "#fff");
  if (host === "arxiv.org" || type === "论文") return svgDataUri(DOC_MARK, "#eef2f6");
  var plat = platformForHost(host);
  var PLAT_STYLE = {
    "抖音": ["抖", "#161823"], "小红书": ["红", "#ff2442"], "B站": ["B", "#00aeec"],
    "微信公众号": ["微", "#07c160"], "知乎": ["知", "#056de8"]
  };
  if (plat && PLAT_STYLE[plat.type]) return letterSvg(PLAT_STYLE[plat.type][0], PLAT_STYLE[plat.type][1]);
  // v0.7.5：兜底预设图标 —— 没有可抓的链接（或抓不到 favicon）时也得有个像样的图标，
  // 不再退化成「标题首字母的灰块」。按类型给固定底色 + 首字。
  var TYPE_STYLE = {
    "笔记": ["#6b5b95"], "其他": ["#7a7468"], "推特": ["#111"], "论文": ["#3f5a7a"],
    "GitHub 仓库": ["#24292f"], "Skill": ["#4d7a52"], "提示词": ["#8a6d3b"],
  };
  var bg = (TYPE_STYLE[type] || ["#7a7468"])[0];
  var ch = String(title || type || "").trim().slice(0, 1).toUpperCase() || "?";
  return letterSvg(/^[\w\u4e00-\u9fff]$/.test(ch) ? ch : "•", bg);
}

// 图标是不是「占位」的（没抓过真实 favicon / 头像）——用于决定要不要去网上抓一次。
export function isPlaceholderIcon(r) {
  if (!r) return false;
  if (!r.icon) return true;
  if (r.iconKind === "remote") return false;
  if (r.iconKind === "preset") return true;
  return r.icon === builtinIcon(r.url, r.type, r.title);
}

function parseOwnerRepo(url) {
  var m = String(url || "").match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, "") };
}

function fetchWithTimeout(url, fetchImpl, timeoutMs, options) {
  var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
  var opts = Object.assign({}, options || {}, ctrl ? { signal: ctrl.signal } : {});
  try {
    return Promise.resolve(fetchImpl(url, opts)).finally(function () { if (timer) clearTimeout(timer); });
  } catch (e) {
    if (timer) clearTimeout(timer);
    return Promise.reject(e);
  }
}

// Parse compact numbers like "252k" / "1.2M" / "1,880" -> number.
export function parseCompactNumber(v) {
  var m = String(v == null ? "" : v).trim().match(/^([\d,.]+)\s*([kKmM]?)$/);
  if (!m) return null;
  var n = parseFloat(m[1].replace(/,/g, ""));
  if (!isFinite(n)) return null;
  if (/k/i.test(m[2])) n *= 1000;
  else if (/m/i.test(m[2])) n *= 1000000;
  return Math.round(n);
}

// shields.io fallback: no rate limit, CORS-enabled. Returns approximate star count.
export async function fetchStarsViaShields(pr, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  var url = "https://img.shields.io/github/stars/" + encodeURIComponent(pr.owner) + "/" + encodeURIComponent(pr.repo) + ".json";
  try {
    var res = await fetchWithTimeout(url, fetchImpl, timeoutMs, { headers: {} });
    if (!res || !res.ok) return null;
    var j = await res.json();
    return parseCompactNumber(j && (j.value || j.message));
  } catch (e) { return null; }
}

// Fetch GitHub stargazers_count with rate-limit detection + shields.io fallback.
// Resolves to { stars, source, reason, resetAt }. Exact from GitHub API, approximate from shields.io.
export async function fetchStarsResult(url, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  var pr = parseOwnerRepo(url);
  if (!pr) return { stars: null, source: "", reason: "no-repo", resetAt: null };
  try {
    var res = await fetchWithTimeout("https://api.github.com/repos/" + pr.owner + "/" + pr.repo,
      fetchImpl, timeoutMs, { headers: { "accept": "application/vnd.github+json", "user-agent": "magpie-research-library" } });
    if (res && res.status === 403) {
      var reset = res.headers && res.headers.get ? res.headers.get("x-ratelimit-reset") : null;
      var resetAt = reset ? new Date(Number(reset) * 1000).toISOString() : null;
      var v = await fetchStarsViaShields(pr, fetchImpl, timeoutMs);
      return { stars: v, source: v != null ? "shields" : "", reason: "ratelimit", resetAt: resetAt };
    }
    if (!res || !res.ok) {
      var v2 = await fetchStarsViaShields(pr, fetchImpl, timeoutMs);
      return { stars: v2, source: v2 != null ? "shields" : "", reason: v2 != null ? "api-failed-fallback" : "api-failed", resetAt: null };
    }
    var j = await res.json();
    if (typeof j.stargazers_count === "number") return { stars: j.stargazers_count, source: "github", reason: "", resetAt: null };
    var v3 = await fetchStarsViaShields(pr, fetchImpl, timeoutMs);
    return { stars: v3, source: v3 != null ? "shields" : "", reason: "bad-payload", resetAt: null };
  } catch (e) {
    var v4 = await fetchStarsViaShields(pr, fetchImpl, timeoutMs);
    return { stars: v4, source: v4 != null ? "shields" : "", reason: v4 != null ? "network-fallback" : "network", resetAt: null };
  }
}

// Backwards-compatible: resolves to a number or null.
export async function fetchGithubStars(url, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  var o = await fetchStarsResult(url, fetchImpl, timeoutMs);
  return o.stars;
}

// Strip markdown noise from a README body and take the first meaningful prose line.
export function summarizeReadme(text, maxLen = 160) {
  var s = String(text || "").replace(/\r/g, "");
  // Drop fenced code blocks, html blocks, badges and images.
  s = s.replace(/```[\s\S]*?```/g, " ").replace(/<[^>]+>/g, " ");
  var lines = s.split("\n");
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].trim();
    if (!ln) continue;
    if (/^#{1,6}\s/.test(ln)) continue;            // headings
    if (/^[-*_=]{3,}$/.test(ln)) continue;          // rules
    if (/^!\[/.test(ln)) continue;                  // images
    if (/^\[!\[[^\]]*\]\([^)]*\)/.test(ln)) continue; // badges
    if (/^\[.*\]\(.*\)\s*$/.test(ln)) continue;     // link-only lines
    if (/^[-*+]\s/.test(ln) || /^\d+\.\s/.test(ln)) {
      ln = ln.replace(/^([-*+]|\d+\.)\s+/, "");
    }
    ln = ln.replace(/[*_`>#]/g, "").replace(/\s+/g, " ").trim();
    if (ln.length < 12) continue;
    out.push(ln);
    if (out.join(" ").length >= maxLen) break;
  }
  var res = out.join(" ");
  if (res.length > maxLen) res = res.slice(0, maxLen).replace(/\s+\S*$/, "") + "…";
  return res;
}

// Fetch repository metadata from the GitHub API: description, topics, language,
// default branch and (optionally) a README summary. Used to fill a resource from
// nothing but a repository URL. Resolves to null when unavailable.
export async function fetchGithubRepoMeta(url, fetchImpl = globalThis.fetch, timeoutMs = 10000) {
  var pr = parseOwnerRepo(url);
  if (!pr) return null;
  try {
    var res = await fetchWithTimeout("https://api.github.com/repos/" + pr.owner + "/" + pr.repo,
      fetchImpl, timeoutMs, { headers: { "accept": "application/vnd.github+json", "user-agent": "magpie-research-library" } });
    if (!res || !res.ok) return null;
    var j = await res.json();
    if (!j || typeof j !== "object" || !j.full_name) return null;
    var meta = {
      fullName: j.full_name,
      description: (j.description || "").trim(),
      topics: Array.isArray(j.topics) ? j.topics.slice(0, 8) : [],
      language: j.language || "",
      stars: typeof j.stargazers_count === "number" ? j.stargazers_count : null,
      defaultBranch: j.default_branch || "main",
      homepage: j.homepage || "",
      updatedAt: j.updated_at || "",
    };
    // README summary is a second call; only when the repo has no description.
    if (!meta.description) {
      var rd = await fetchReadmeSummary(pr, meta.defaultBranch, fetchImpl, timeoutMs);
      if (rd) meta.readmeSummary = rd;
    }
    return meta;
  } catch (e) { return null; }
}

// Read README.md from a repo and summarise it.
export async function fetchReadmeSummary(pr, branch, fetchImpl = globalThis.fetch, timeoutMs = 10000) {
  var branches = [branch || "main", "master", "main"];
  var seen = {};
  for (var b = 0; b < branches.length; b++) {
    var br = branches[b];
    if (seen[br]) continue;
    seen[br] = 1;
    var names = ["README.md", "readme.md", "Readme.md"];
    for (var n = 0; n < names.length; n++) {
      var raw = "https://raw.githubusercontent.com/" + pr.owner + "/" + pr.repo + "/" + br + "/" + names[n];
      try {
        var res = await fetchWithTimeout(raw, fetchImpl, timeoutMs, { headers: { "user-agent": "magpie-research-library" } });
        if (!res || !res.ok) continue;
        var txt = await res.text();
        var sum = summarizeReadme(txt);
        if (sum) return sum;
      } catch (e) { /* try next */ }
    }
  }
  return "";
}

// Parse YAML frontmatter name/description from a SKILL.md body.
export function parseSkillMeta(text) {
  var s = String(text || "");
  var m = s.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  var out = {};
  m[1].split(/\r?\n/).forEach(function (line) {
    var kv = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (!kv) return;
    var v = kv[2].trim().replace(/^["']|["']$/g, "");
    out[kv[1].toLowerCase()] = v;
  });
  if (!out.name && !out.description) return null;
  return { name: out.name || "", description: out.description || "" };
}

// Locate SKILL.md paths inside a GitHub repo via the recursive trees API.
// Root SKILL.md first, then shallowest paths. Returns ["SKILL.md", "skills/x/SKILL.md", ...].
export async function findSkillMdPaths(url, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  var pr = parseOwnerRepo(url);
  if (!pr) return [];
  var branches = ["main", "master"];
  for (var b = 0; b < branches.length; b++) {
    try {
      var api = "https://api.github.com/repos/" + pr.owner + "/" + pr.repo + "/git/trees/" + branches[b] + "?recursive=1";
      var res = await fetchWithTimeout(api, fetchImpl, timeoutMs, { headers: { "accept": "application/vnd.github+json", "user-agent": "magpie-research-library" } });
      if (!res || !res.ok) continue;
      var j = await res.json();
      var paths = (j.tree || []).filter(function (x) { return /SKILL\.md$/i.test(x.path || ""); })
        .map(function (x) { return x.path; })
        .sort(function (a, c) { return (a.split("/").length - c.split("/").length) || a.localeCompare(c); });
      if (paths.length) return paths.slice(0, 8);
    } catch (e) { /* try next branch */ }
  }
  return [];
}

// Try to read SKILL.md frontmatter from a GitHub repo. Root first, then subdirectories.
export async function fetchSkillMeta(url, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  var pr = parseOwnerRepo(url);
  if (!pr) return null;
  var branches = ["main", "master"];
  // 1) fast path: root SKILL.md on main/master
  for (var b = 0; b < branches.length; b++) {
    var raw = "https://raw.githubusercontent.com/" + pr.owner + "/" + pr.repo + "/" + branches[b] + "/SKILL.md";
    try {
      var res = await fetchWithTimeout(raw, fetchImpl, timeoutMs, { headers: { "user-agent": "magpie-research-library" } });
      if (!res || !res.ok) continue;
      var meta = parseSkillMeta(await res.text());
      if (meta) return { ...meta, path: "SKILL.md" };
    } catch (e) { /* try next branch */ }
  }
  // 2) fallback: find SKILL.md in subdirectories via trees API
  var paths = await findSkillMdPaths(url, fetchImpl, timeoutMs);
  for (var i = 0; i < paths.length; i++) {
    if (paths[i] === "SKILL.md") continue;
    var sub = "https://raw.githubusercontent.com/" + pr.owner + "/" + pr.repo + "/" + branches[0] + "/" + paths[i];
    try {
      var subRes = await fetchWithTimeout(sub, fetchImpl, timeoutMs, { headers: { "user-agent": "magpie-research-library" } });
      if (!subRes || !subRes.ok) continue;
      var subMeta = parseSkillMeta(await subRes.text());
      if (subMeta) return { ...subMeta, path: paths[i] };
    } catch (e) { /* try next path */ }
  }
  return null;
}

// Enrich one resource with icon + GitHub stars + SKILL.md meta. Mutates r.
// Returns { id, changed: [...] }. Network failures never throw.
export async function enrichResource(r, opts = {}) {
  var fetchImpl = opts.fetchImpl || globalThis.fetch;
  var force = !!opts.force;
  var timeoutMs = opts.timeoutMs || 8000;
  var changed = [];
  if (!r) return { id: null, changed: changed };
  if (force || isPlaceholderIcon(r)) {
    var icon = "";
    // 规则（v0.7.5）：有完整 URL → 抓该站 favicon；GitHub → 作者头像（iconCandidates 已按 host 区分）；
    // 抓不到 / 没有链接 → 用按类型的预设图标兜底，保证每条资源都有图标。
    try { icon = await fetchIcon(r.url, fetchImpl, timeoutMs, r.type); } catch (e) { /* ignore */ }
    if (icon) { r.icon = icon; r.iconKind = "remote"; changed.push("icon"); }
    else if (force || !r.icon || r.iconKind !== "remote") {
      var bi = builtinIcon(r.url, r.type, r.title);
      if (bi) { r.icon = bi; r.iconKind = "preset"; changed.push("icon(preset)"); }
    }
  }
  if (parseOwnerRepo(r.url) && (force || r.stars == null)) {
    var so = { stars: null, source: "" };
    try { so = await fetchStarsResult(r.url, fetchImpl, timeoutMs); } catch (e) { /* ignore */ }
    if (so.stars != null) { r.stars = so.stars; r.starsAt = new Date().toISOString(); r.starsSource = so.source || "github"; changed.push("stars" + (so.source === "shields" ? "(approx)" : "")); }
  }
  // Repository metadata (description / topics / language / README summary):
  // lets a bare GitHub URL become a described, tagged resource without the user
  // supplying any content.
  var isRepo = !!parseOwnerRepo(r.url);
  if (isRepo && (force || !r.summary || !r.repoMeta)) {
    var rm = null;
    try { rm = await fetchGithubRepoMeta(r.url, fetchImpl, Math.max(timeoutMs, 10000)); } catch (e) { /* ignore */ }
    if (rm) {
      r.repoMeta = rm;
      changed.push("repoMeta");
      var desc = rm.description || rm.readmeSummary || "";
      if (desc && (force || !r.summary)) { r.summary = desc.slice(0, 200); changed.push("summary(repo)"); }
      if (rm.topics && rm.topics.length) {
        // Repository topics are the author's own English keywords — keep them
        // separate from the user's own Chinese categorisation tags, but make
        // them searchable.
        r.repoTopics = rm.topics.slice(0, 10);
        changed.push("repoTopics(" + r.repoTopics.length + ")");
      }
      if (!r.source && rm.fullName) r.source = "GitHub · " + rm.fullName.split("/")[0];
    }
  }
  if ((r.type === "Skill" || /skill/i.test(r.url || "")) && (force || !r.skillName)) {
    var meta = null;
    var metaPath = "";
    var skillCount = 0;
    try { meta = await fetchSkillMeta(r.url, fetchImpl, timeoutMs); } catch (e) { /* ignore */ }
    if (meta && meta.path) metaPath = meta.path;
    if (meta) {
      var derivedTitle = deriveFromUrl(r.url).title;
      // A repo may bundle several skills. Only rename the entry when the repo
      // holds a single skill (its SKILL.md sits at the root); for a bundle the
      // title should stay the repo name and skillName records one skill.
      try {
        var allPaths = await findSkillMdPaths(r.url, fetchImpl, timeoutMs);
        skillCount = allPaths.length;
      } catch (e) { /* ignore */ }
      var isBundle = skillCount > 1;
      if (meta.name && !isBundle && (force || !r.title || r.title === derivedTitle)) {
        r.title = meta.name; changed.push("title(skill)");
      }
      if (meta.description && (force || !r.summary)) { r.summary = meta.description; changed.push("summary(skill)"); }
      if (meta.name) { r.skillName = meta.name; changed.push("skillName"); }
      if (isBundle) r.skillBundle = true;
      r.metaAt = new Date().toISOString();
    }
  }
  return { id: r.id, changed: changed };
}

// Enrich many resources (all, or a subset by id). Mutates lib. Returns counts.
export async function enrichAll(lib, opts = {}) {
  var ids = opts.ids;
  var force = !!opts.force;
  var fetchImpl = opts.fetchImpl || globalThis.fetch;
  var list = (lib.resources || []).filter(function (r) { return !ids || ids.indexOf(r.id) >= 0; });
  var result = { total: list.length, enriched: 0, failed: 0, skipped: 0, details: [] };
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    var isSkill = r.type === "Skill" || /skill/i.test(r.url || "");
    var needs = force || r.pendingEnrich || isPlaceholderIcon(r) || (parseOwnerRepo(r.url) && r.stars == null) || (isSkill && !r.skillName);
    if (!needs) { result.skipped++; continue; }
    var out = await enrichResource(r, { fetchImpl: fetchImpl, force: force, timeoutMs: opts.timeoutMs });
    if (out.changed.length) { result.enriched++; result.details.push(out); }
    else result.failed++;
    // Clear the pending flag once the agent side has had its chance.
    if (r.pendingEnrich) r.pendingEnrich = false;
  }
  return result;
}

// Resources the page could not fetch on its own (page sandbox has
// connect-src 'none'). The page marks them; the agent side fills them in.
export function pendingEnrichResources(lib) {
  return (lib.resources || []).filter((r) => r.pendingEnrich);
}

// Mark a resource as waiting for agent-side enrichment (page action).
export function markPendingEnrich(lib, ids) {
  const set = new Set(ids || []);
  let n = 0;
  for (const r of lib.resources || []) {
    if (set.has(r.id) && !r.pendingEnrich) { r.pendingEnrich = true; n++; }
  }
  return n;
}

// --- Agent prompt builder ----------------------------------------------------
// Produce a ready-to-paste prompt describing the library to an agent.
// Grouped by research stage (workflow position) and, inside a stage, by type.
// Skill resources are listed explicitly with their name/description/stars so the
// agent can pick one; prompt resources carry their body inline.
export function buildAgentPrompt(lib, opts = {}) {
  const scope = opts.scope || "all";         // all | filtered | selected
  const includePrompts = opts.includePrompts !== false;
  const includeUnused = opts.includeUnused !== false;
  const onlyTypes = Array.isArray(opts.types) && opts.types.length ? new Set(opts.types) : null;
  const ids = Array.isArray(opts.ids) ? new Set(opts.ids) : null;
  const title = opts.title || "科研资源库";
  const intro = opts.intro || "以下是我的科研资源库清单。请在需要时优先选用其中的 Skill / 提示词，并说明你用了哪一项。";

  let list = (lib.resources || []).slice();
  if (ids) list = list.filter((r) => ids.has(r.id));
  if (onlyTypes) list = list.filter((r) => onlyTypes.has(r.type));
  if (!includeUnused) list = list.filter((r) => r.status !== "已弃用");
  list = sortResources(list, opts.sort || "recent");

  if (!list.length) return "";

  const lines = [];
  lines.push(`# ${title}`);
  lines.push("");
  lines.push(intro);
  lines.push("");

  // Group by stage, preserving the user's stage order.
  const stages = lib.stages || [];
  const stageOrder = stages.map((s) => s.id);
  const groups = new Map();
  for (const r of list) {
    const key = r.stage || "__none__";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const orderedKeys = [...stageOrder.filter((id) => groups.has(id)),
    ...[...groups.keys()].filter((k) => k !== "__none__" && !stageOrder.includes(k)),
    ...(groups.has("__none__") ? ["__none__"] : [])];

  const typeLabels = { "Skill": "Skill 技能", "提示词": "提示词", "GitHub 仓库": "GitHub 仓库" };

  for (const key of orderedKeys) {
    const items = groups.get(key) || [];
    if (!items.length) continue;
    const label = key === "__none__" ? "未归类" : stageName(lib, key);
    lines.push(`## ${label}（${items.length} 项）`);
    lines.push("");

    // Split into skills / prompts / other so the agent can scan by capability.
    const skills = items.filter((r) => r.type === "Skill");
    const promptItems = includePrompts ? items.filter((r) => r.type === "提示词") : [];
    const others = items.filter((r) => r.type !== "Skill" && r.type !== "提示词");

    if (skills.length) {
      lines.push("### 可用 Skill");
      lines.push("");
      for (const r of skills) {
        // A repo may bundle several skills: show the repo name, and the
        // concrete skill name when the repo ships more than one.
        const label = (r.skillName && r.skillName !== r.title)
          ? `${r.title}（内含 skill：${r.skillName}）`
          : (r.skillName || r.title);
        lines.push(`- **${label}**${r.stars != null ? `（★ ${r.stars}）` : ""}${r.url ? ` — ${r.url}` : ""}`);
        const bits = [];
        if (r.summary) bits.push(r.summary);
        if (r.scenario) bits.push(`场景：${r.scenario}`);
        if ((r.tags || []).length) bits.push(`标签：${(r.tags || []).join("、")}`);
        if (bits.length) lines.push(`  - ${bits.join("；")}`);
      }
      lines.push("");
    }

    if (promptItems.length) {
      lines.push("### 可用提示词");
      lines.push("");
      for (const r of promptItems) {
        lines.push(`- **${r.title}**${r.url ? ` — ${r.url}` : ""}`);
        if (r.summary) lines.push(`  - 用途：${r.summary}`);
        if (r.prompt) {
          const body = String(r.prompt).trim();
          lines.push("  - 内容：");
          lines.push("    ```");
          body.split("\n").forEach((l) => lines.push("    " + l));
          lines.push("    ```");
        }
      }
      lines.push("");
    }

    if (others.length) {
      lines.push("### 其他资源");
      lines.push("");
      for (const r of others) {
        const meta = [];
        if (r.stars != null) meta.push(`★ ${r.stars}`);
        if (r.status) meta.push(r.status);
        if ((r.tags || []).length) meta.push((r.tags || []).join("、"));
        lines.push(`- **${r.title}**（${typeLabels[r.type] || r.type}${meta.length ? " · " + meta.join(" · ") : ""}）${r.url ? ` — ${r.url}` : ""}`);
        if (r.summary) lines.push(`  - ${r.summary}`);
      }
      lines.push("");
    }
  }

  // Relations between resources carry real workflow meaning — surface them.
  const edges = (lib.edges || []).filter((e) => ids
    ? (ids.has(e.from) && ids.has(e.to))
    : list.some((r) => r.id === e.from) && list.some((r) => r.id === e.to));
  if (edges.length) {
    lines.push("## 资源关系");
    lines.push("");
    const titleOf = (id) => {
      const r = (lib.resources || []).find((x) => x.id === id);
      return r ? (r.skillName || r.title) : `#${id}`;
    };
    for (const e of edges) {
      lines.push(`- ${titleOf(e.from)} → ${titleOf(e.to)}（${EDGE_KINDS[e.kind] || e.kind}${e.label ? "：" + e.label : ""}）`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push(`资源总数：${list.length}。需要更多细节时，可直接读取对应 URL 或让我补充。`);
  return lines.join("\n");
}

// --- Icons -------------------------------------------------------------------
// Page is sandboxed (no network), so icons are data URIs stored on resources.
// Tools fetch them here; failures never break add/refresh.

export function iconCandidates(url) {
  let u;
  try { u = new URL(canonicalizeUrl(url)); } catch { return []; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && parts.length >= 1) {
    return [`https://github.com/${parts[0]}.png?size=96`];
  }
  if (host === "x.com" || host === "twitter.com") {
    return ["https://abs.twimg.com/favicons/twitter.3.ico"];
  }
  const plat = platformForHost(host);
  if (plat) return [plat.favicon, `https://${host}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${host}&sz=64`];
  return [
    `https://${host}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${host}&sz=64`,
  ];
}

const ICON_MAX_BYTES = 64 * 1024;

// fetchImpl injectable for tests. Returns data URI or "".
export async function fetchIcon(url, fetchImpl = globalThis.fetch, timeoutMs = 8000, typeHint = "") {
  if (typeof fetchImpl !== "function") return "";
  let candidates = url ? iconCandidates(url) : [];
  if (!candidates.length && typeHint) {
    const plat = SHARE_PLATFORMS.find((p) => p.type === typeHint);
    if (plat) candidates = [plat.favicon];
  }
  for (const candidate of candidates) {
    try {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      let res;
      try {
        res = await fetchImpl(candidate, {
          signal: ctrl?.signal,
          headers: { "user-agent": "Mozilla/5.0 magpie-research-library" },
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!res || !res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > ICON_MAX_BYTES) continue;
      const type = (res.headers?.get?.("content-type") || "").split(";")[0].trim();
      const mime = type.startsWith("image/") ? type : guessImageMime(buf);
      if (!mime) continue;
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {
      continue;
    }
  }
  return "";
}

function guessImageMime(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.length > 4 && buf.toString("ascii", 0, 4) === "GIF8") return "image/gif";
  if (buf.length > 4 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return "image/x-icon";
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF") return "image/webp";
  if (buf.toString("utf8", 0, Math.min(buf.length, 256)).includes("<svg")) return "image/svg+xml";
  return "";
}

// Fills missing icons (or all when force). Mutates lib. Returns counts.
export async function refreshIcons(lib, { force = false, fetchImpl } = {}) {
  backfillIcons(lib);
  let filled = 0, failed = 0, skipped = 0;
  for (const r of lib.resources) {
    if (!force && r.iconKind === "remote" && r.icon) { skipped++; continue; }
    const icon = await fetchIcon(r.url, fetchImpl, 8000, r.type);
    if (icon) { r.icon = icon; r.iconKind = "remote"; filled++; }
    else {
      const bi = builtinIcon(r.url, r.type, r.title);
      if (bi) { r.icon = bi; r.iconKind = "preset"; }
      failed++;
    }
  }
  return { filled, failed, skipped, total: lib.resources.length };
}

// v0.7.5：只抓图标（URL favicon / GitHub 作者头像），不碰模型的批量入口。
// targets: [{ id, url, type, title }] —— 页面只传必要字段，不必把整库（含 data URI 图标）发来。
export async function fetchIconsFor(targets, { force = false, concurrency = 4, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const list = (targets || []).filter((t) => t && t.id != null);
  const icons = {};
  let filled = 0, failed = 0;
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const t = list[i++];
      let icon = "";
      try { icon = await fetchIcon(t.url, fetchImpl, timeoutMs, t.type); } catch { /* ignore */ }
      if (icon) { icons[t.id] = { icon, kind: "remote" }; filled++; }
      else {
        const preset = builtinIcon(t.url, t.type, t.title);
        if (preset) { icons[t.id] = { icon: preset, kind: "preset" }; }
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length || 1) }, worker));
  return { icons, filled, failed, total: list.length };
}
