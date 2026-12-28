// ai.js — 用 magpie 自己的模型整理资源库。
//
// magpie 本身就是一个 OpenAI 兼容的本地网关（/v1/models、/v1/chat/completions），
// 地址和密钥都在 magpie 自己的配置里。这个文件跑在插件宿主（Bun）里，不受页面
// 沙箱限制，所以：抓网页 / GitHub 元信息、调模型，都在这里做；页面只跟本插件的
// 服务说话。
//
// 所有任务都返回「补丁」而不写盘：页面的状态才是唯一写入方，避免两边互相覆盖。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configDir, enrichResource, EDGE_KINDS, RESOURCE_TYPES } from "./lib.js";

const DEFAULT_GATEWAY = "http://127.0.0.1:3425";
const UA = "magpie-research-library";

/* ---------- 网关定位 ---------- */

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function magpieDir(env = process.env) {
  return configDir(env);
}

// 候选地址：环境变量 → magpie 写下的 gateway.json → 配置目录里的老格式 → 默认端口
export function gatewayCandidates(env = process.env) {
  const out = [];
  const push = (u) => {
    if (!u) return;
    const s = String(u).trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(s) || out.includes(s)) return;
    out.push(s);
  };
  const addr = env.MAGPIE_ADDR;
  if (addr && /^[\w.\-\[\]:]+:\d+$/.test(addr)) push("http://" + addr.replace(/^\[|\]$/g, ""));
  const dir = magpieDir(env);
  const gw = readJsonFile(join(dir, "gateway.json"));
  if (gw && typeof gw.addr === "string") {
    // "[::]:3425" / "127.0.0.1:3425" → 本机回环
    const m = /:(\d+)$/.exec(gw.addr);
    if (m) push("http://127.0.0.1:" + m[1]);
  }
  const settings = readJsonFile(join(dir, "settings.json"));
  const p = Number(settings?.port ?? settings?.gatewayPort);
  if (Number.isFinite(p) && p > 0 && p < 65536) push("http://127.0.0.1:" + p);
  push(DEFAULT_GATEWAY);
  return out;
}

let gatewayPick = { at: 0, url: "" };

export async function resolveGateway(env = process.env) {
  if (gatewayPick.url && Date.now() - gatewayPick.at < 60e3) return gatewayPick.url;
  for (const url of gatewayCandidates(env)) {
    try {
      const res = await fetch(url + "/v1/models", {
        headers: authHeaders(env),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        gatewayPick = { at: Date.now(), url };
        return url;
      }
    } catch {
      /* 换下一个 */
    }
  }
  return gatewayCandidates(env)[0] || DEFAULT_GATEWAY;
}

// 密钥：环境变量 → magpie 的 caller-keys.json（网关自己发的 key）→ 设置里的局域网 key
let keyCache;
function callerKey(env = process.env) {
  if (keyCache !== undefined) return keyCache;
  keyCache = env.MAGPIE_API_KEY || env.MAGPIE_GATEWAY_KEY || "";
  if (keyCache) return keyCache;
  const dir = magpieDir(env);
  const list = readJsonFile(join(dir, "caller-keys.json"));
  const hit = Array.isArray(list) ? (list.find((k) => k?.secret && k.name) || list.find((k) => k?.secret)) : null;
  if (hit?.secret) keyCache = String(hit.secret);
  if (!keyCache) {
    const settings = readJsonFile(join(dir, "settings.json"));
    if (settings?.lanKey) keyCache = String(settings.lanKey);
  }
  if (!keyCache) keyCache = "";
  return keyCache;
}

function authHeaders(env = process.env, extra = {}) {
  const h = { "content-type": "application/json", ...extra };
  const key = callerKey(env);
  if (key) h.authorization = "Bearer " + key;
  return h;
}

/* ---------- 模型 ---------- */

export async function listModels(env = process.env) {
  const url = (await resolveGateway(env)) + "/v1/models";
  const res = await fetch(url, { headers: authHeaders(env), signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`magpie ${res.status} · ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  const list = (Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []).map((m) => ({
    id: String(m.id || ""),
    name: String(m.display_name || m.magpie_label || m.name || m.id || ""),
    context: Number(m.max_input_tokens || m.context_length || 0) || 0,
  })).filter((m) => m.id);
  return list;
}

// 默认模型：优先快而便宜的一类（flash / mini / lite / turbo），否则第一个
const FAST = /flash|mini|lite|turbo|fast/i;

export function pickModel(models, asked = "") {
  const ids = models.map((m) => m.id);
  const want = String(asked || "").trim();
  if (want) {
    // 用户自己选的模型就照用：哪怕这次 /v1/models 没列出来（网关刚重启、
    // 模型列表缓存过期），也把选择原样发给网关，由网关报错，别偷偷换成别的。
    if (ids.includes(want)) return want;
    if (ids.length) return want;
  }
  const fast = models.find((m) => FAST.test(m.id));
  return (fast || models[0])?.id || want || "";
}

/* ---------- chat ---------- */

// 任务级中断 / 超时：把「用户点了停止」和「等太久」翻译成人看得懂的话，
// 页面据此把条目落成「已停止」而不是「失败」。
export function abortError(kind, detail) {
  const err = new Error(kind === "stop" ? "任务已停止" : "模型请求超时（" + detail + "）");
  err.aborted = kind === "stop";
  err.timeout = kind === "timeout";
  return err;
}

function combineSignals(signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== "undefined" && AbortSignal.any) return AbortSignal.any(list);
  return list[0];
}

export async function chat(messages, opts = {}) {
  const env = opts.env || process.env;
  const body = {
    model: opts.model,
    messages,
    stream: false,
    temperature: typeof opts.temperature === "number" ? opts.temperature : 0.2,
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (opts.jsonMode) body.response_format = { type: "json_object" };
  const base = await resolveGateway(env);
  const timeoutMs = opts.timeoutMs || 120000;
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(env),
      body: JSON.stringify(body),
      // 用户点了停止（opts.signal）立即断；否则到点断（可配，见 AI 设置的「单个请求超时」）
      signal: combineSignals([opts.signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (err) {
    const name = err?.name || "";
    if (name === "AbortError") {
      if (opts.signal && opts.signal.aborted) throw abortError("stop");
      throw abortError("stop");
    }
    if (name === "TimeoutError") throw abortError("timeout", Math.round(timeoutMs / 1000) + "s");
    throw new Error("连不上 magpie 网关（" + base + "）：" + (err?.message || err));
  }
  const text = await res.text().catch((err) => {
    if (err?.name === "AbortError") throw abortError(opts.signal && opts.signal.aborted ? "stop" : "timeout", Math.round(timeoutMs / 1000) + "s");
    throw err;
  });
  if (!res.ok) throw new Error(`模型返回 ${res.status}：${text.slice(0, 300)}`);
  let json;
  try { json = JSON.parse(text); } catch { throw new Error("网关返回的不是 JSON：" + text.slice(0, 200)); }
  if (json.error) throw new Error("模型报错：" + (json.error.message || JSON.stringify(json.error)).slice(0, 300));
  const choice = json.choices?.[0]?.message || {};
  return {
    text: String(choice.content || ""),
    reasoning: String(choice.reasoning_content || ""),
    model: json.model || opts.model,
    ms: Date.now() - t0,
    usage: json.usage || null,
  };
}

// 模型经常把 JSON 包在 ```json 里，或前后带一句话：只取最外层那个对象/数组
export function extractJson(text) {
  const s = String(text || "").replace(/^\uFEFF/, "");
  const start = s.search(/[[{]/);
  if (start < 0) throw new Error("模型没有给出 JSON");
  const open = s[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let escd = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (escd) escd = false;
      else if (c === "\\") escd = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) {
        const slice = s.slice(start, i + 1);
        try { return JSON.parse(slice); }
        catch { break; }
      }
    }
  }
  // 兜底：去掉尾逗号再试一次
  const guess = s.slice(start).replace(/,\s*([}\]])/g, "$1");
  try { return JSON.parse(guess); } catch { throw new Error("模型给的 JSON 解析不了"); }
}

/* ---------- 抓来源：让模型有真材料可读 ---------- */

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function htmlToText(html, max = 1400) {
  return decodeEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
  ).trim().slice(0, max);
}

function githubToken(env = process.env) {
  const s = readJsonFile(join(magpieDir(env), "settings.json"));
  return typeof s?.githubToken === "string" ? s.githubToken : "";
}

async function fetchText(url, { timeoutMs = 10000, headers = {}, env = process.env, signal } = {}) {
  const res = await fetch(url, {
    headers: { "user-agent": UA, ...headers },
    signal: combineSignals([signal, AbortSignal.timeout(timeoutMs)]),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(url + " → " + res.status);
  return await res.text();
}

function ownerRepo(url) {
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+)/i.exec(String(url || ""));
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, "") };
}

// 一个链接能拿到的「真材料」：标题、描述、topics、star、正文摘要
export async function fetchSourceMeta(entry, opts = {}) {
  const env = opts.env || process.env;
  const signal = opts.signal;
  const url = String(entry.url || "");
  const out = {
    url, kind: "", title: "", description: "", topics: [], authors: [], language: "",
    stars: null, starsSource: null, skillName: "", excerpt: "", ok: false, error: "",
  };
  if (!url) return out;
  try {
    const gh = ownerRepo(url);
    if (gh) {
      out.kind = "github";
      const token = githubToken(env);
      const apiHeaders = { accept: "application/vnd.github+json" };
      if (token) apiHeaders.authorization = "Bearer " + token;
      // 复用 lib.js 的仓库元信息（description / topics / language / star / SKILL.md）
      const probe = { url, type: entry.type || "GitHub 仓库", title: entry.title || "", summary: "" };
      try { await enrichResource(probe, { timeoutMs: 10000 }); } catch { /* 抓不到就只靠下面的 README */ }
      out.title = probe.repoMeta?.fullName || gh.owner + "/" + gh.repo;
      out.description = probe.repoMeta?.description || probe.repoMeta?.readmeSummary || probe.summary || "";
      out.topics = probe.repoTopics || probe.repoMeta?.topics || [];
      out.language = probe.repoMeta?.language || "";
      out.stars = typeof probe.stars === "number" ? probe.stars : null;
      out.starsSource = probe.starsSource || null;
      out.skillName = probe.skillName || "";
      try {
        const res = await fetch(`https://api.github.com/repos/${gh.owner}/${gh.repo}/readme`, {
          headers: { ...apiHeaders, accept: "application/vnd.github.raw" },
          signal: combineSignals([signal, AbortSignal.timeout(10000)]),
        });
        if (res.ok) out.excerpt = (await res.text()).slice(0, 2600);
      } catch { /* 没有 README 就算了 */ }
      out.ok = true;
      return out;
    }
    const arxiv = /^https?:\/\/(?:www\.)?arxiv\.org\/abs\/([\w.\-/]+)/i.exec(url);
    if (arxiv) {
      out.kind = "arxiv";
      const html = await fetchText(url, { timeoutMs: 10000, env, signal });
      const grab = (name) => {
        const m = new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([\\s\\S]*?)["']`, "i").exec(html)
          || new RegExp(`<meta[^>]+content=["']([\\s\\S]*?)["'][^>]+name=["']${name}["']`, "i").exec(html);
        return m ? decodeEntities(m[1]) : "";
      };
      out.title = grab("citation_title");
      out.description = grab("citation_abstract");
      // 作者不是标签：单独记，交给模型当上下文（别让它变成中文标签）
      const authors = [...html.matchAll(/<meta[^>]+name=["']citation_author["'][^>]+content=["']([^"']+)["']/gi)].map((m) => decodeEntities(m[1]));
      if (authors.length) out.authors = authors.slice(0, 6);
      out.excerpt = out.description.slice(0, 1800);
      out.ok = !!out.title;
      return out;
    }
    // 普通网页：标题 + 描述 + 正文前若干字
    out.kind = "web";
    const html = await fetchText(url, { timeoutMs: 10000, headers: { "user-agent": "Mozilla/5.0 " + UA }, env, signal });
    const pick = (re) => { const m = re.exec(html); return m ? decodeEntities(m[1]).trim() : ""; };
    out.title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i) ||
      pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)/i);
    out.description = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i) ||
      pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)/i);
    out.excerpt = htmlToText(html, 1600);
    out.ok = !!out.title;
    return out;
  } catch (err) {
    out.error = String(err?.message || err).slice(0, 160);
    return out;
  }
}

/* ---------- 保证中文：快模型爱抄英文原文，这里兜一道 ---------- */

const CJK = /[\u3400-\u9fff]/;

function wantsChinese(s) {
  return !!s && !CJK.test(String(s));
}

// 把英文的 summary / tags 改写回中文（一次批量，字段少，很快）
async function toChinese(items, model, env, opts = {}) {
  if (!items.length) return items;
  const prompt = [
    "下面这些字段是从英文材料里抄来的，请改写成中文（保留专有名词、库名、英文缩写）。只输出 JSON。",
    "summary 40 字以内说清用途；tags 2-4 个中文能力词。",
    JSON.stringify(items),
    '输出：{"items":[{"i":0,"summary":"","tags":[""]}]}',
  ].join("\n");
  try {
    const res = await chat([
      { role: "system", content: "你是中文学术写作助手，只输出 JSON。" },
      { role: "user", content: prompt },
    ], { model, jsonMode: true, maxTokens: 900, timeoutMs: opts.timeoutMs || 60000, env, signal: opts.signal });
    const raw = extractJson(res.text);
    const list = Array.isArray(raw) ? raw : raw.items || [];
    for (const it of items) {
      const hit = list.find((x) => Number(x?.i) === it.i);
      if (!hit) continue;
      if (hit.summary && CJK.test(hit.summary)) it.summary = String(hit.summary).slice(0, 200);
      if (Array.isArray(hit.tags)) {
        const zh = hit.tags.map((t) => String(t).trim()).filter((t) => t && CJK.test(t));
        if (zh.length) it.tags = zh.slice(0, 5);
      }
    }
  } catch {
    /* 改不动就保留原文，至少不是空 */
  }
  return items;
}

/* ---------- 任务 1：添加资源时解析补全元信息 ---------- */

const SYSTEM_TIDY = [
  "你是科研资源库的整理助手，服务的是一位计算机方向的学术硕士（时序知识图谱推理方向）。",
  "你只输出 JSON，不要解释，不要代码块围栏。",
  "summary、scenario、tags 一律用中文（专有名词、库名可保留英文）。",
  "summary 用中文一句话说清「这东西解决什么问题、什么时候用」，40 字以内；不要照抄英文 README/描述，要改写成中文。",
  "tags 用 2-4 个中文能力词（如 写作、绘图、实验管理、检索、评审、降重），不要照抄仓库 topics 的英文词。",
  `type 只能是其中之一：${RESOURCE_TYPES.join(" / ")}。`,
].join("\n");

function stageListPrompt(stages) {
  if (!stages.length) return "（用户还没有定义科研环节，stages 留空）";
  // v0.8.7：一个资源可以跨多个环节。默认一个，确实同时服务两个环节才给两个，别乱撒。
  return "stages 从这些里选 1-2 个（原样返回名字，按重要程度排序，第一个是主环节）：" + stages.join(" / ") +
    "；只覆盖一个环节就给一个；都不合适就留空数组。";
}

export async function parseEntries({ entries = [], stages = [], collections = [], model = "", env = process.env, signal, timeoutMs } = {}) {
  const list = (entries || []).slice(0, 8);
  if (!list.length) return { items: [], model, ms: 0 };
  const sources = [];
  for (const e of list) {
    if (signal?.aborted) throw abortError("stop");
    sources.push(await fetchSourceMeta(e, { env, signal }));
  }
  const materials = list.map((e, i) => {
    const s = sources[i];
    const bits = [
      `[${i}] 用户给的：${e.text ? String(e.text).slice(0, 600) : ""}${e.url ? " 链接 " + e.url : ""}`,
      e.title ? `标题线索：${e.title}` : "",
      s.title ? `抓到的标题：${s.title}` : "",
      s.description ? `描述：${String(s.description).slice(0, 500)}` : "",
      s.topics.length ? `关键词/topics：${s.topics.slice(0, 12).join(", ")}` : "",
      s.language ? `语言：${s.language}` : "",
      s.stars != null ? `star：${s.stars}` : "",
      s.skillName ? `SKILL 名称：${s.skillName}` : "",
      s.excerpt ? `正文摘录：${s.excerpt.slice(0, 1200)}` : "",
      s.error ? `（抓取失败：${s.error}，只能按链接与用户线索判断）` : "",
    ].filter(Boolean);
    return bits.join("\n");
  }).join("\n\n---\n\n");

  const prompt = [
    "下面是我准备收进科研资源库的若干条目，以及我从网上抓到的原始材料。请为每一条判断：标题、类型、一句话用途、使用场景、标签、科研环节（可多个）、适合的集合。",
    stageListPrompt(stages),
    collections.length ? "collection 从这些里选一个（原样返回名字）：" + collections.join(" / ") + "；都不合适就留空。" : "collection 留空。",
    "不要编造材料里没有的事实：材料不足时 summary 写得保守一点（例如「待你补充用途」）。",
    '输出格式：{"items":[{"i":0,"title":"","type":"","summary":"","scenario":"","tags":[""],"stages":[""],"collection":""}]}',
    "",
    materials,
  ].join("\n");

  const res = await chat([
    { role: "system", content: SYSTEM_TIDY },
    { role: "user", content: prompt },
  ], { model, jsonMode: true, maxTokens: 1400, timeoutMs: timeoutMs || 120000, env, signal });

  let parsed;
  try { parsed = extractJson(res.text); } catch (err) {
    return { items: list.map((e, i) => ({ i, ...fallbackFromSource(e, sources[i]) })), model: res.model, ms: res.ms, error: String(err?.message || err), sources };
  }
  const raw = Array.isArray(parsed) ? parsed : parsed.items || [];
  const items = list.map((e, i) => {
    const hit = raw.find((x) => Number(x?.i) === i) || raw[i] || {};
    // 先用抓到的真材料垫底，再让模型的判断覆盖它（顺序反了就会把 AI 的中文
    // 用途盖成英文原文 —— 这是最容易犯的错）
    const fb = fallbackFromSource(sources[i]);
    const ai = cleanSuggestion(hit, sources[i]);
    return { i, ...fb, ...ai };
  });

  // 快模型常常直接抄英文：summary / tags 没有中文就再改一道
  const needFix = items.filter((it) => wantsChinese(it.summary) ||
    (it.tags && it.tags.length && !it.tags.some((t) => CJK.test(t))));
  if (needFix.length) {
    await toChinese(needFix.map((it) => ({ i: it.i, summary: it.summary || "", tags: it.tags || [] })), model, env);
  }
  return { items, model: res.model, ms: res.ms, usage: res.usage, sources };
}

function cleanSuggestion(hit, src) {
  const out = {};
  if (typeof hit?.title === "string" && hit.title.trim()) out.title = hit.title.trim().slice(0, 120);
  if (typeof hit?.type === "string" && RESOURCE_TYPES.includes(hit.type.trim())) out.type = hit.type.trim();
  if (typeof hit?.summary === "string" && hit.summary.trim()) out.summary = hit.summary.trim().slice(0, 200);
  if (typeof hit?.scenario === "string" && hit.scenario.trim()) out.scenario = hit.scenario.trim().slice(0, 120);
  if (Array.isArray(hit?.tags)) out.tags = hit.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 5);
  if (Array.isArray(hit?.stages)) {
    const list = hit.stages.map((s) => String(s).trim()).filter(Boolean).slice(0, 3);
    if (list.length) { out.stages = list; out.stage = list[0]; }
  } else if (typeof hit?.stage === "string" && hit.stage.trim()) {
    out.stage = hit.stage.trim();
    out.stages = [out.stage];
  }
  if (typeof hit?.collection === "string" && hit.collection.trim()) out.collection = hit.collection.trim();
  if (src?.stars != null) out.stars = src.stars;
  if (src?.skillName) out.skillName = src.skillName;
  return out;
}

// 模型不可用时，至少把抓到的真东西垫上（英文描述只当兜底，模型给出中文会覆盖）
function fallbackFromSource(src) {
  const out = {};
  if (src?.title) out.title = src.title;
  if (src?.description) out.summary = String(src.description).slice(0, 200);
  if (src?.topics?.length) out.repoTopics = src.topics.slice(0, 10);
  if (src?.stars != null) out.stars = src.stars;
  if (src?.language) out.language = src.language;
  return out;
}

/* ---------- 任务 2：给已入库的资源补全元信息 ---------- */

export async function enrichResources({ resources = [], force = false, forceTitle = false, model = "", stages = [], env = process.env, signal, timeoutMs } = {}) {
  const list = (resources || []).slice(0, 12);
  const patches = [];
  let usedModel = model;
  let aborted = "";
  for (const r of list) {
    if (signal?.aborted) { aborted = "stop"; break; }
    const src = await fetchSourceMeta({ url: r.url, title: r.title, type: r.type, text: r.notes || "" }, { env, signal });
    const patch = {};
    // 抓到的硬信息总是可以补（star / 仓库话题 / SKILL 名称）
    if (src.stars != null && (force || r.stars == null)) { patch.stars = src.stars; patch.starsSource = src.starsSource || null; }
    if (src.skillName && (force || !r.skillName)) patch.skillName = src.skillName;
    if (src.topics?.length) patch.repoTopics = src.topics.slice(0, 10);
    // v0.9.1：明确要求连标题一起改时才回写标题，别默认动用户自己起的名字
    if (forceTitle && force && src.title && String(src.title).trim() && String(src.title).trim() !== r.title) {
      patch.title = String(src.title).trim().slice(0, 120);
    }

    const needText = force || !r.summary || !r.tags?.length || !(r.stages?.length || r.stage);
    if (needText && (src.ok || r.notes || r.title)) {
      const prompt = [
        "给下面这条科研资源补全元信息，只输出 JSON。",
        force ? "这是「重新校正」：现有字段可能是上次解析错了的，请以抓到的材料为准重新判断，不要照抄现有值。" : "",
        stageListPrompt(stages),
        "材料不足时保守写，不要编造作者、年份、数据。",
        `现有字段：标题=${r.title || ""}｜类型=${r.type || ""}｜用途=${r.summary || ""}｜标签=${(r.tags || []).join(",")}｜环节=${(r.stages?.length ? r.stages : [r.stage]).filter(Boolean).join(" + ")}`,
        `链接：${r.url || "（无）"}`,
        src.title ? `抓到的标题：${src.title}` : "",
        src.description ? `描述：${String(src.description).slice(0, 600)}` : "",
        src.topics?.length ? `topics：${src.topics.slice(0, 12).join(", ")}` : "",
        src.excerpt ? `正文摘录：${src.excerpt.slice(0, 1400)}` : "",
        r.notes ? `用户备注：${String(r.notes).slice(0, 400)}` : "",
        '输出：{"summary":"","scenario":"","tags":[""],"stages":[""],"type":""}',
      ].filter(Boolean).join("\n");
      try {
        const res = await chat([
          { role: "system", content: SYSTEM_TIDY },
          { role: "user", content: prompt },
        ], { model, jsonMode: true, maxTokens: 700, timeoutMs: timeoutMs || 90000, env, signal });
        usedModel = res.model || usedModel;
        const hit = extractJson(res.text) || {};
        if (hit.summary && (force || !r.summary)) patch.summary = String(hit.summary).slice(0, 200);
        if (hit.scenario && (force || !r.scenario)) patch.scenario = String(hit.scenario).slice(0, 120);
        if (Array.isArray(hit.tags) && (force || !r.tags?.length)) patch.tags = hit.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 5);
        if (Array.isArray(hit.stages) && (force || !(r.stages?.length || r.stage))) {
          const list = hit.stages.map((s) => String(s).trim()).filter(Boolean).slice(0, 3);
          if (list.length) { patch.stages = list; patch.stage = list[0]; }
        } else if (hit.stage && (force || !(r.stages?.length || r.stage))) {
          patch.stage = String(hit.stage).trim();
          patch.stages = [patch.stage];
        }
        if (hit.type && RESOURCE_TYPES.includes(String(hit.type).trim()) && (force || !r.type)) patch.type = String(hit.type).trim();
      } catch (err) {
        // 停止 / 超时不是「这条补不了」：直接传上去，页面把这条落成「已停止 / 超时」
        if (err?.aborted || err?.timeout) { aborted = err.aborted ? "stop" : "timeout"; break; }
        patch.error = String(err?.message || err).slice(0, 160);
      }
    }
    if (Object.keys(patch).length) patches.push({ id: r.id, patch, source: { ok: src.ok, error: src.error, title: src.title || "" } });
  }

  // 英文结果再改一道中文（快模型抄原文时很常见）
  const pairs = [];
  for (const p of patches) {
    const it = { i: p.id, summary: p.patch.summary || "", tags: p.patch.tags || [] };
    if (wantsChinese(it.summary) || (it.tags.length && !it.tags.some((t) => CJK.test(t)))) pairs.push({ p, it });
  }
  if (pairs.length) {
    await toChinese(pairs.map((x) => x.it), model, env, { signal, timeoutMs });
    for (const { p, it } of pairs) {
      if (it.summary) p.patch.summary = it.summary;
      if (it.tags.length) p.patch.tags = it.tags;
    }
  }
  return { patches, model: usedModel, aborted };
}

/* ---------- 任务 3：拓扑图自动分类 + 连线建议 ---------- */

export async function organizeGraph({ library, model = "", env = process.env, signal, timeoutMs } = {}) {
  const stages = (library.stages || []).slice().sort((a, b) => a.order - b.order);
  const resources = (library.resources || []).slice(0, 80).map((r) => ({
    id: r.id,
    title: String(r.title || "").slice(0, 60),
    type: r.type || "",
    summary: String(r.summary || "").slice(0, 80),
    tags: (r.tags || []).slice(0, 4),
    stages: (r.stages?.length ? r.stages : [r.stage]).filter(Boolean)
      .map((id) => stages.find((s) => s.id === id)?.name || "").filter(Boolean),
  }));
  if (!resources.length) return { plan: null, model, ms: 0, error: "资源库为空" };

  const edgeNames = Object.entries(EDGE_KINDS).map(([k, v]) => `${k}=${v}`).join("，");
  const prompt = [
    "这是我的科研资源库：资源 + 科研环节（泳道）。请做两件事。",
    "一、把这些资源摆到合适的环节里（可以新增极少数环节，但优先用现有环节）；同一环节内给出推荐顺序（越靠前的越该先做/越基础）。",
    "注意：不少资源会同时服务多个环节（例如一个绘图脚本既在「实验实现」也在「数据绘图」）。assign 里给数组就是用多个环节，最多两个，别为了凑数乱撒。",
    "二、给出资源之间的关系，用于拓扑连线。只在关系确实成立时连，宁少勿多；不要重复已有关系；不要自环。",
    `关系 kind 只能是：${edgeNames}。`,
    "现有环节（按顺序）：" + (stages.length ? stages.map((s) => s.name).join(" → ") : "（用户还没定义）"),
    "资源（id 必须原样返回）：",
    JSON.stringify(resources),
    "已有关系（别重复）：" + JSON.stringify((library.edges || []).map((e) => [e.from, e.to, e.kind])),
    '输出 JSON：{"stages":{"add":[{"name":"","color":""}]},"assign":{"<资源id>":"<环节名>" 或 ["<环节名>","<环节名>"]},"order":{"<环节名>":[<资源id>...]},"edges":[{"from":<id>,"to":<id>,"kind":"flow","label":""}],"notes":"一句话说明你的判断"}',
  ].join("\n");

  const res = await chat([
    { role: "system", content: SYSTEM_TIDY + "\n你可以规划科研流程：上游产出喂下游；同一目标二选一用 replace；常一起用 combine；提供思路用 reference。" },
    { role: "user", content: prompt },
  ], { model, jsonMode: true, maxTokens: 2600, timeoutMs: timeoutMs || 150000, env, signal });

  const plan = extractJson(res.text);
  return { plan, model: res.model, ms: res.ms, usage: res.usage };
}
