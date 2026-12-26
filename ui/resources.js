// Pure resource helpers used by both the web UI and Agent tools.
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
    if (parts.length === 2) {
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
    const type = /skill/i.test(parts.slice(1).join("/")) ? "Skill" : "GitHub 仓库";
    const leaf = parts.at(-1) === "SKILL.md" ? parts.at(-2) : parts.at(-1);
    return { title: parts.length > 2 ? repo + " / " + leaf : repo, type, source: "GitHub · " + owner };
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
  if (!platform) {
    const generic = urls.find((u) => {
      try {
        const host = new URL(u).hostname.toLowerCase().replace(/^www\./, "");
        return host === "github.com" || host === "arxiv.org";
      } catch { return false; }
    });
    if (!generic) return null;
    const canonical = canonicalizeUrl(generic);
    const derived = deriveFromUrl(canonical);
    platform = { type: derived.type, name: derived.source || derived.type };
    url = canonical;
  }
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
export function collectionName(lib, id) {
  return lib.collections.find((c) => c.id === id)?.name || "未分类";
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
    if (collectionId !== undefined && collectionId !== "" &&
        r.collectionId !== collectionId) return false;
    if (wantCollection && collectionName(lib, r.collectionId) !== wantCollection) return false;
    if (wantType && r.type !== wantType) return false;
    if (wantStatus && r.status !== wantStatus) return false;
    if (wantTag && !(r.tags || []).includes(wantTag)) return false;
    if (wantPinned !== null && !!r.pinned !== wantPinned) return false;
    if (wantStage && stageName(lib, r.stage) !== wantStage) return false;
    if (!pq.terms.length) return true;
    const hay = [r.title, r.summary, r.scenario, r.source, r.url, r.type, r.status, r.shareCode || "", r.notes || "",
      r.prompt || "", r.skillName || "",
      collectionName(lib, r.collectionId), stageName(lib, r.stage), ...(r.tags || []),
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

// --- Agent prompt builder ----------------------------------------------------
// Produce a ready-to-paste prompt describing the library to an agent.
// Grouped by research stage (workflow position) and, inside a stage, by type.
// Skill resources are listed explicitly with their name/description/stars so the
// agent can pick one; prompt resources carry their body inline.
export function buildAgentPrompt(lib, opts = {}) {
  const scope = opts.scope || "all";
  if ((scope === "stage" || scope === "collection") && !opts[scope]?.trim()) {
    throw new Error(scope === "stage" ? "请指定科研环节 stage" : "请指定集合 collection");
  }
  const includePrompts = opts.includePrompts !== false;
  const includeUnused = !!opts.includeUnused;
  const onlyTypes = Array.isArray(opts.types) && opts.types.length ? new Set(opts.types) : null;
  const ids = Array.isArray(opts.ids) ? new Set(opts.ids) : null;
  const title = opts.title || "科研资源库";
  const intro = opts.intro || "以下是我的科研资源库清单。请在需要时优先选用其中的 Skill / 提示词，并说明你用了哪一项。";

  let list = (lib.resources || []).slice();
  if (scope === "stage") list = list.filter(r => stageName(lib, r.stage) === opts.stage.trim());
  if (scope === "collection") list = list.filter(r => collectionName(lib, r.collectionId) === opts.collection.trim());
  if (scope === "skills") list = list.filter(r => r.type === "Skill");
  if (scope === "prompts") list = list.filter(r => r.type === "提示词");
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
    const promptItems = items.filter((r) => r.type === "提示词");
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
        if (includePrompts && r.prompt) {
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
  const included = new Set(list.map(r => r.id));
  const edges = opts.includeRelations === false ? [] :
    (lib.edges || []).filter(e => included.has(e.from) && included.has(e.to));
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

function isDuplicateDraft(d, state) {
  return state.resources.some(function (r) {
    if (d.url && r.url && canonicalizeUrl(r.url) === d.url) return true;
    if (d.shareCode && r.shareCode === d.shareCode) return true;
    return false;
  });
}
// 一行是不是一条「独立条目」：纯链接、markdown 链接、或平台分享口令行
// 注意：不能只看有没有【】，正文里【机制级 / 骨干级】这种强调很多，会把整段拆碎
function isItemLine(l) {
  var s = String(l || "").trim().replace(/^[>*+\-]+/, "").replace(/^\d+[.)]\s*/, "").trim();
  if (/^https?:\/\//.test(s)) return true;
  if (/^\[[^\]]*\]\(https?:\/\//.test(s)) return true;
  return !!parseShareText(s);   // 和后面真正解析用的是同一个判定：抖音/小红书/口令行
}
// 从一段文字里取个像样的标题：优先第一个 markdown 标题，其次第一行非空文本
function mdTitle(text) {
  var lines = String(text || "").split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  for (var i = 0; i < lines.length; i++) {
    var m = lines[i].match(/^#{1,6}\s+(.+)$/);
    if (m) return m[1].replace(/[*_`]/g, "").trim().slice(0, 60);
  }
  var first = (lines[0] || "").replace(/^[>*+\-\s]+/, "").replace(/[*_`]/g, "").trim();
  return first.slice(0, 60) || "未命名";
}
export function parsePaste(text, lib = null) {
  const state = lib || { resources: [] };
  var rawText = String(text || "").trim();
  if (!rawText) return [];
  var lines = rawText.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  var itemLines = lines.filter(isItemLine);
  var units;
  // 只有「一行一个链接 / 口令」才按行拆成多条；markdown 文档、长段落、笔记整段算一条
  if (itemLines.length >= 2 && !lines.some(l => /^#{1,6}\s/.test(l) || (!isItemLine(l) && l.length > 60))) {
    // 链接行各自成条；它上面那行短文本当标题提示，markdown 标题只当结构丢掉
    units = [];
    var hint = "";
    lines.forEach(function (l) {
      if (isItemLine(l)) { units.push({ text: l, hint: hint }); hint = ""; }
      else if (/^#{1,6}\s/.test(l)) hint = "";
      else if (l.length <= 60) hint = l.replace(/[*_`]/g, "");
    });
  } else {
    units = [{ text: rawText, hint: "" }];
  }
  var perLine = units.length > 1;
  var seen = {};
  return units.map(function (u) {
    var unit = u.text;
    var draft = parseShareText(unit);
    // 整段一条时，只有真解析出链接/口令才认它；否则（长文档里顺手提到某个平台）当普通笔记
    if (draft && (perLine || draft.url || draft.shareCode)) {
      var key = draft.url || draft.shareCode || draft.type + "|" + draft.title;
      draft.raw = unit;
      draft.share = true;
      if (!perLine) draft.notes = unit;          // 整段粘贴：正文留在备注里
      draft.duplicate = !!seen[key] || isDuplicateDraft(draft, state);
      seen[key] = true;
      return draft;
    }
    const standalone = perLine || (lines.length === 1 && isItemLine(unit));
    const mdx = standalone && unit.match(/\[([^\]]{1,120})\]\((https?:\/\/[^)\s]+)\)/);
    const m = mdx ? [mdx[2]] : (standalone ? unit.match(/https?:\/\/[^\s"'<>]+/i) : null);
    if (!m) {
      return {
        raw: unit, url: "", title: u.hint || mdTitle(unit), type: "笔记", source: "",
        notes: unit, duplicate: false
      };
    }
    var url = canonicalizeUrl(m[0]);
    var d = deriveFromUrl(url);
    var dup = !!seen[url] || state.resources.some(function (r) {
      return r.url && canonicalizeUrl(r.url) === url;
    });
    seen[url] = true;
    var title = mdx ? mdx[1].replace(/[*_`]/g, "").trim() : (u.hint || d.title);
    return {
      raw: unit, url: url, title: title,
      type: d.type, source: d.source, tags: d.tags || [],
      notes: "", duplicate: dup
    };
  });
}

