// sync.js — 跨端同步：把资源库加密后放进你自己的 GitHub 私有仓库。
//
// 为什么这么设计：
// - 页面跑在 magpie 的沙箱 iframe 里，发不出任何网络请求，所以 GitHub 读写
//   只能在插件服务里做（和抓 star、调模型同一个理由）。
// - 仓库里只放密文：密码派生的密钥（scrypt）加密整库（AES-256-GCM），
//   密码本身不上传、不落盘（除非用户勾了「在这台电脑记住密码」，那也只在本机
//   用 Windows DPAPI 加过密地存一份）。
// - 合并策略：资源按 id + updatedAt 逐条合并（两端各自新增/改动都不会丢），
//   删除靠墓碑（tombstones）防止在另一台机器上复活；集合与环节按名字合并；
//   关系按「起点→终点→类型」合并。id 撞车（两台机器各自新建、都拿到了同一个
//   自增 id）时，把远端那条改成新 id，并把它的关系端点一起改过来。
//
// 只依赖内置模块，不装 npm 包。

import { createCipheriv, createDecipheriv, randomBytes, scrypt, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { storeFile } from "./lib.js";

const scryptAsync = promisify(scrypt);

const FORMAT = "magpie-research-library-sync";
const DEFAULT_PATH = "library.enc.json";
const DEFAULT_BRANCH = "main";
const DEFAULT_REPO = "Alleyf/research-library-sync";
const TOMBSTONE_DAYS = 120;
const SESSION_TTL = 12 * 3600e3;
const KDF = { name: "scrypt", N: 32768, r: 8, p: 1 };

const GITHUB_API = (process.env.MAGPIE_RL_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
const UA = "magpie-research-library-sync";

/* ---------- 本地配置文件（和 library.json 同目录的 sync.json） ---------- */

function syncFile(env = process.env) {
  return join(dirname(storeFile(env)), "sync.json");
}

export function loadSync(env = process.env) {
  try {
    const hit = JSON.parse(readFileSync(syncFile(env), "utf8"));
    let path = DEFAULT_PATH;
    try { path = cleanSyncPath(hit.path || DEFAULT_PATH); } catch { path = DEFAULT_PATH; }
    return {
      repo: String(hit.repo || ""),
      branch: String(hit.branch || DEFAULT_BRANCH),
      path,
      token: String(hit.token || ""),
      autosync: !!hit.autosync,
      remember: hit.remember && typeof hit.remember === "object" ? hit.remember : null,
      salt: String(hit.salt || ""),
      device: String(hit.device || ""),
      deviceId: String(hit.deviceId || ""),
      tombstones: {
        resources: hit.tombstones?.resources || {},
        collections: hit.tombstones?.collections || {},
        stages: hit.tombstones?.stages || {},
        edges: hit.tombstones?.edges || {},
      },
      lastPushAt: hit.lastPushAt || "",
      lastPullAt: hit.lastPullAt || "",
      lastSha: String(hit.lastSha || ""),
      lastError: String(hit.lastError || ""),
      lastNote: String(hit.lastNote || ""),
    };
  } catch {
    return {
      repo: "", branch: DEFAULT_BRANCH, path: DEFAULT_PATH, token: "", autosync: false, remember: null,
      salt: "", device: "", deviceId: "", tombstones: { resources: {}, collections: {}, stages: {}, edges: {} },
      lastPushAt: "", lastPullAt: "", lastSha: "", lastError: "", lastNote: "",
    };
  }
}

export function saveSync(patch, env = process.env) {
  const next = { ...loadSync(env), ...patch };
  // 「记住密码」被关掉时真的要把它从磁盘上抹掉
  if (patch && patch.remember === null) next.remember = null;
  const file = syncFile(env);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
  return next;
}

function deviceName() {
  const os = process.env.OS || process.platform;
  const host = process.env.COMPUTERNAME || process.env.HOSTNAME || "";
  return [host, os].filter(Boolean).join(" · ") || "这台电脑";
}

function ensureDevice(env) {
  const s = loadSync(env);
  if (s.device && s.deviceId) return s;
  return saveSync({ device: s.device || deviceName(), deviceId: s.deviceId || randomUUID().slice(0, 8) }, env);
}

/* ---------- 密码：进程内缓存 + （可选）DPAPI 记住 ---------- */

let session = { password: "", at: 0 };

export function setSessionPassword(password) {
  session = { password: String(password || ""), at: Date.now() };
}

function sessionPassword() {
  if (!session.password) return "";
  if (Date.now() - session.at > SESSION_TTL) { session = { password: "", at: 0 }; return ""; }
  session.at = Date.now();
  return session.password;
}

function powershell(script, env) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { env: { ...process.env, ...env }, timeout: 12000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve({ ok: false, note: String(err.message || err).slice(0, 160) });
        resolve({ ok: true, out: String(stdout || "").trim() });
      },
    );
  });
}

// Windows DPAPI：按当前用户加密，别的账户/别的机器解不开。
async function dpapiProtect(secret) {
  if (process.platform !== "win32") return { ok: false, note: "只有 Windows 能用系统凭据加密记住密码" };
  const script =
    "Add-Type -AssemblyName System.Security;" +
    "$b=[Text.Encoding]::UTF8.GetBytes($env:RL_SECRET);" +
    "$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);" +
    "[Convert]::ToBase64String($p)";
  const r = await powershell(script, { RL_SECRET: secret });
  if (!r.ok || !r.out) return { ok: false, note: r.note || "系统凭据加密失败" };
  return { ok: true, blob: r.out };
}

async function dpapiUnprotect(blob) {
  if (process.platform !== "win32" || !blob) return "";
  const script =
    "Add-Type -AssemblyName System.Security;" +
    "$b=[Convert]::FromBase64String($env:RL_BLOB);" +
    "$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);" +
    "[Text.Encoding]::UTF8.GetString($p)";
  const r = await powershell(script, { RL_BLOB: blob });
  return r.ok ? r.out : "";
}

export async function rememberPassword(password, env = process.env) {
  const s = loadSync(env);
  if (!password) { saveSync({ remember: null }, env); return { ok: true, remembered: false }; }
  const hit = await dpapiProtect(password);
  if (!hit.ok) return { ok: false, remembered: false, note: hit.note };
  saveSync({ remember: { dpapi: hit.blob, at: new Date().toISOString() } }, env);
  return { ok: true, remembered: true };
}

export async function rememberedPassword(env = process.env) {
  const s = loadSync(env);
  if (!s.remember?.dpapi) return "";
  const pwd = await dpapiUnprotect(s.remember.dpapi);
  if (pwd) setSessionPassword(pwd);
  return pwd;
}

/* ---------- 加解密 ---------- */

async function keyFrom(password, saltB64, kdf = KDF) {
  const salt = Buffer.from(saltB64, "base64");
  const key = await scryptAsync(String(password), salt, 32, { N: kdf.N || KDF.N, r: kdf.r || KDF.r, p: kdf.p || KDF.p, maxmem: 128 * 1024 * 1024 });
  return Buffer.from(key);
}

export async function encryptPayload(plain, password, saltB64) {
  const salt = saltB64 || randomBytes(16).toString("base64");
  const key = await keyFrom(password, salt);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(plain), "utf8"), cipher.final()]);
  return {
    format: FORMAT,
    v: 1,
    kdf: { ...KDF, salt },
    cipher: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: body.toString("base64"),
    meta: {
      pushedAt: plain?.savedAt || new Date().toISOString(),
      device: plain?.device || "",
      app: plain?.app || "",
      resources: plain?.library?.resources?.length || 0,
      collections: plain?.library?.collections?.length || 0,
      edges: plain?.library?.edges?.length || 0,
    },
  };
}

export async function decryptPayload(file, password) {
  const blob = typeof file === "string" ? JSON.parse(file) : file;
  if (!blob || blob.format !== FORMAT || !blob.data) throw new Error("云端这个文件不是科研资源库的加密库");
  const salt = blob.kdf?.salt;
  if (!salt) throw new Error("云端文件缺 kdf.salt，无法解密");
  const key = await keyFrom(password, salt, blob.kdf);
  const iv = Buffer.from(blob.iv || "", "base64");
  const tag = Buffer.from(blob.tag || "", "base64");
  const body = Buffer.from(blob.data, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  let text;
  try {
    text = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    const e = new Error("密码不对（或云端文件被改过），解不开");
    e.code = "BAD_PASSWORD";
    throw e;
  }
  return JSON.parse(text);
}

/* ---------- 合并 ---------- */

function ts(v) {
  const n = Date.parse(v || 0);
  return Number.isFinite(n) ? n : 0;
}
function itemTs(r) {
  return ts(r?.updatedAt) || ts(r?.createdAt) || ts(r?.metaAt) || 0;
}
function normUrl(u) {
  return String(u || "").trim().toLowerCase().replace(/[#?].*$/, "").replace(/\/+$/, "");
}
function sameItem(a, b) {
  if (!a || !b) return false;
  if (a.url && b.url) return normUrl(a.url) === normUrl(b.url);
  return String(a.title || "").trim() === String(b.title || "").trim();
}
function edgeKey(e) {
  return `${Number(e.from)}>${Number(e.to)}>${e.kind || "flow"}`;
}
function alive(at, item) {
  if (!at) return true;
  return itemTs(item) > ts(at);   // 删除之后又被改过 → 让它活过来
}

/* ---------- 按名称 / 链接去重（v0.10.2） ----------
   两台机器各自加过同一个链接、或者一次粘贴重复导入，会拿到两个不同 id 的同一条资源。
   合并后按「链接归一」为主键、没有链接时按「标题归一」为主键收敛成一条：
   保留较新的那条，把较旧那条里非空的字段补进来，并让关系改指向留下的那条。 */
function normTitle(t) {
  return String(t || "").trim().toLowerCase().replace(/\s+/g, " ");
}
function dupKey(r) {
  const u = normUrl(r?.url);
  if (/^https?:\/\//.test(u)) return "u:" + u;
  const t = normTitle(r?.title);
  return t ? "t:" + t : null;
}
function mergeMissing(win, lose) {
  for (const [k, v] of Object.entries(lose)) {
    if (k === "id") continue;
    const cur = win[k];
    const curEmpty = cur == null || cur === "" || (Array.isArray(cur) && !cur.length);
    const hasV = v != null && v !== "" && (!Array.isArray(v) || v.length);
    if (curEmpty && hasV) win[k] = v;
  }
  for (const k of ["stages", "tags", "repoTopics"]) {
    const a = Array.isArray(win[k]) ? win[k] : [];
    const b = Array.isArray(lose[k]) ? lose[k] : [];
    if (b.length) win[k] = [...new Set([...a, ...b])];
  }
  if (Array.isArray(win.stages) && win.stages.length) win.stage = win.stages[0];
  for (const k of ["stars", "useCount", "rating"]) {
    const a = Number(win[k]) || 0;
    const b = Number(lose[k]) || 0;
    if (b > a) win[k] = b;
  }
  if (ts(lose.updatedAt) > ts(win.updatedAt)) win.updatedAt = lose.updatedAt;
}
// 就地把一组资源收敛掉重复项；返回留下的资源 + 「被删 id -> 留下 id」映射
function collapse(resources, stats) {
  const groups = new Map();
  for (const r of resources) {
    const k = dupKey(r);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const mergeMap = new Map();
  const drop = new Set();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    // 较新的赢；时间完全一样时取小 id —— 两台机器算出来的赢家因此一致，不会来回翻
    list.sort((a, b) => itemTs(b) - itemTs(a) || Number(a.id) - Number(b.id));
    const win = list[0];
    for (const lose of list.slice(1)) {
      mergeMissing(win, lose);
      drop.add(Number(lose.id));
      mergeMap.set(Number(lose.id), Number(win.id));
      stats.merged = (stats.merged || 0) + 1;
    }
  }
  // 第二轮：没有链接的条目按「名称」对齐 —— 同名的并成一条（有链接的那条优先留下，链接补不丢）
  const byTitle = new Map();
  for (const r of resources) {
    if (drop.has(Number(r.id))) continue;
    const t = normTitle(r.title);
    if (!t) continue;
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(r);
  }
  for (const list of byTitle.values()) {
    if (list.length < 2) continue;
    const linked = list.filter((r) => /^https?:\/\//.test(normUrl(r.url)));
    const linkless = list.filter((r) => !/^https?:\/\//.test(normUrl(r.url)));
    if (!linkless.length) continue;
    let win;
    if (linked.length === 1) win = linked[0];
    else if (linked.length === 0) win = linkless.sort((a, b) => itemTs(b) - itemTs(a) || Number(a.id) - Number(b.id))[0];
    else continue;  // 同名但各自有不同的链接 → 是不同东西，别动
    for (const lose of list) {
      if (lose === win) continue;
      mergeMissing(win, lose);
      drop.add(Number(lose.id));
      mergeMap.set(Number(lose.id), Number(win.id));
      stats.merged = (stats.merged || 0) + 1;
    }
  }
  if (!drop.size) return { resources, mergeMap };
  return { resources: resources.filter((r) => !drop.has(Number(r.id))), mergeMap };
}

// 没有云端可合并时（首次推送）也要把本地自己的重复项收一收
export function dedupeLibrary(lib) {
  const L = JSON.parse(JSON.stringify(lib || {}));
  const stats = { merged: 0 };
  const col = collapse(L.resources || [], stats);
  L.resources = col.resources.slice().sort((a, b) => Number(a.id) - Number(b.id));
  const seen = new Set();
  L.edges = (L.edges || [])
    .map((e) => {
      const from = col.mergeMap.get(Number(e.from)) ?? Number(e.from);
      const to = col.mergeMap.get(Number(e.to)) ?? Number(e.to);
      return { ...e, from, to };
    })
    .filter((e) => {
      if (e.from === e.to) return false;
      const key = edgeKey(e);
      const swap = e.kind === "replace" ? `${Math.min(e.from, e.to)}>${Math.max(e.from, e.to)}>${e.kind}` : key;
      if (seen.has(swap)) return false;
      seen.add(swap);
      return true;
    });
  L.edges = L.edges.map((e, i) => ({ ...e, id: "e" + (i + 1) }));
  return { library: L, merged: stats.merged };
}

// 合并两个库。返回 { library, stats, changed }
export function mergeLibraries(local, remote, tombstones = {}) {
  const tb = {
    resources: tombstones.resources || {},
    collections: tombstones.collections || {},
    stages: tombstones.stages || {},
    edges: tombstones.edges || {},
  };
  const stats = { added: 0, updated: 0, kept: 0, removed: 0, remapped: 0, merged: 0, edges: 0 };
  const L = local || { collections: [], resources: [], stages: [], edges: [] };
  const R = remote || { collections: [], resources: [], stages: [], edges: [] };

  /* 集合：按名字合并，远端集合的 id 只用来翻译资源里的 collectionId */
  const collections = (L.collections || []).map((c) => ({ ...c }));
  const colByName = new Map(collections.map((c) => [String(c.name), Number(c.id)]));
  let nextColId = Math.max(0, ...collections.map((c) => Number(c.id) || 0)) + 1;
  const remoteColName = new Map();
  for (const c of R.collections || []) remoteColName.set(Number(c.id), String(c.name));
  for (const c of R.collections || []) {
    const name = String(c.name);
    if (tb.collections[name] && !colByName.has(name)) continue;
    if (!colByName.has(name)) {
      const id = nextColId++;
      collections.push({ ...c, id });
      colByName.set(name, id);
      stats.added++;
    }
  }
  // 远端删掉的集合，本地也删（里面的资源变成未分类，不删资源）
  const colIds = new Set(collections.map((c) => Number(c.id)));
  const droppedColIds = new Set();
  for (const c of [...collections]) {
    if (tb.collections[String(c.name)] && ts(tb.collections[String(c.name)]) > 0) {
      const used = (L.resources || []).some((r) => Number(r.collectionId) === Number(c.id));
      // 只有「远端确实删过这个名字」才跟着删；本地正拿它装东西就别动
      if (!used) {
        collections.splice(collections.indexOf(c), 1);
        colIds.delete(Number(c.id));
        droppedColIds.add(Number(c.id));
        stats.removed++;
      }
    }
  }
  const colIdForRemote = (rcid) => {
    if (rcid == null) return null;
    const name = remoteColName.get(Number(rcid));
    if (name == null) return null;
    if (tb.collections[name] && !colByName.has(name)) return null;
    return colByName.has(name) ? colByName.get(name) : null;
  };

  /* 环节：按名字合并 */
  const stages = (L.stages || []).map((s) => ({ ...s }));
  const stageByName = new Map(stages.map((s) => [String(s.name), s.id]));
  let nextStageSeq = stages.length;
  const remoteStageName = new Map();
  for (const s of R.stages || []) remoteStageName.set(String(s.id), String(s.name));
  for (const s of R.stages || []) {
    const name = String(s.name);
    if (tb.stages[name] && !stageByName.has(name)) continue;
    if (!stageByName.has(name)) {
      const id = `stage-${Date.now().toString(36)}-${nextStageSeq++}`;
      stages.push({ ...s, id, order: stages.length });
      stageByName.set(name, id);
      stats.added++;
    }
  }
  const stageIdForRemote = (rsid) => {
    const name = remoteStageName.get(String(rsid));
    if (name == null) return null;
    if (tb.stages[name] && !stageByName.has(name)) return null;
    return stageByName.get(name) || null;
  };

  /* 资源：按 id + 时间合并，id 撞车就重编号 */
  const out = new Map();
  for (const r of L.resources || []) {
    const id = Number(r.id);
    if (!alive(tb.resources[id], r)) { stats.removed++; continue; }
    out.set(id, { ...r, id });
  }
  let nextResId = Math.max(0, ...out.keys(), ...(R.resources || []).map((r) => Number(r.id) || 0)) + 1;
  const remap = new Map();   // 远端旧 id -> 新 id
  for (const r of R.resources || []) {
    let id = Number(r.id);
    if (!Number.isFinite(id)) continue;
    if (!alive(tb.resources[id], r)) continue;
    const hit = out.get(id);
    if (hit && !sameItem(hit, r)) {
      const nid = nextResId++;
      remap.set(id, nid);
      id = nid;
      stats.remapped++;
    }
    const stagesMapped = (Array.isArray(r.stages) && r.stages.length ? r.stages : (r.stage ? [r.stage] : []))
      .map(stageIdForRemote).filter(Boolean);
    const incoming = {
      ...r,
      id,
      collectionId: colIdForRemote(r.collectionId),
      stages: stagesMapped,
      stage: stagesMapped[0] ?? null,
    };
    const prev = out.get(id);
    if (!prev) {
      out.set(id, incoming);
      stats.added++;
    } else if (itemTs(incoming) > itemTs(prev)) {
      // 远端更新：保留本地没被远端覆盖的「纯本地」字段？不需要 —— 整条远端就是最新意图
      out.set(id, incoming);
      stats.updated++;
    } else {
      stats.kept++;
    }
  }
  let resources = [...out.values()];
  const col = collapse(resources, stats);
  resources = col.resources;
  // 被收掉的重复项，关系要改指到留下的那一条
  const fixId = (n) => {
    const x = remap.get(Number(n)) ?? Number(n);
    return col.mergeMap.get(x) ?? x;
  };
  // 落在被删集合里的资源，清成未分类
  if (droppedColIds.size) {
    for (const r of resources) if (droppedColIds.has(Number(r.collectionId))) r.collectionId = null;
  }

  /* 关系：端点必须还在，按 key 合并 */
  const resIds = new Set(resources.map((r) => Number(r.id)));
  const seen = new Set();
  const edges = [];
  const pushEdge = (e) => {
    const from = Number(e?.from);
    const to = Number(e?.to);
    const kind = e.kind || "flow";
    if (!resIds.has(from) || !resIds.has(to) || from === to) return;
    const key = `${from}>${to}>${kind}`;
    const swapKey = kind === "replace" ? `${Math.min(from, to)}>${Math.max(from, to)}>${kind}` : key;
    if (tb.edges[swapKey]) return;
    if (seen.has(swapKey)) return;
    seen.add(swapKey);
    edges.push({ id: "e" + (edges.length + 1), from, to, kind, label: String(e.label || "") });
  };
  for (const e of L.edges || []) pushEdge({ ...e, from: fixId(e.from), to: fixId(e.to) });
  for (const e of R.edges || []) {
    pushEdge({ ...e, from: fixId(e.from), to: fixId(e.to) });
  }
  stats.edges = edges.length;

  const library = {
    version: L.version || R.version || 1,
    collections: collections.sort((a, b) => Number(a.id) - Number(b.id)),
    resources: resources.sort((a, b) => Number(a.id) - Number(b.id)),
    stages: stages.sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0)),
    edges,
  };
  const changed = JSON.stringify(stripVolatile(L)) !== JSON.stringify(stripVolatile(library))
    || JSON.stringify(stripVolatile(R)) !== JSON.stringify(stripVolatile(library));
  return { library, stats, changed };
}

// 比较时忽略「顺序无所谓」的字段，避免每次同步都判成有变化
function stripVolatile(lib) {
  return {
    collections: (lib.collections || []).map((c) => [c.id, c.name, c.description || "", c.color || "", c.icon || ""]).sort(),
    resources: (lib.resources || []).map((r) => {
      const { updatedAt, ...rest } = r;
      return rest;
    }).sort((a, b) => Number(a.id) - Number(b.id)),
    stages: (lib.stages || []).map((s) => [String(s.name), s.order ?? 0, s.color || ""]).sort(),
    edges: (lib.edges || []).map(edgeKey).sort(),
  };
}

/* ---------- 墓碑（在服务端保存时对比前后两份库自动生成） ---------- */

export function recordTombstones(prevLib, nextLib, env = process.env) {
  if (!prevLib || !nextLib) return loadSync(env).tombstones;
  const s = loadSync(env);
  const tb = {
    resources: { ...s.tombstones.resources },
    collections: { ...s.tombstones.collections },
    stages: { ...s.tombstones.stages },
    edges: { ...s.tombstones.edges },
  };
  const now = new Date().toISOString();
  const prevRes = new Map((prevLib.resources || []).map((r) => [Number(r.id), r]));
  const nextRes = new Map((nextLib.resources || []).map((r) => [Number(r.id), r]));
  // 只在「删掉了」和「确实又加回来了」两种情况下动墓碑：
  // 前后都在的条目一律保留原墓碑 —— 否则一台还没同步删除的机器，随便存一下就会把
  // 从云端拿到的墓碑擦掉，等于把删掉的资源又复活。
  for (const r of prevLib.resources || []) {
    const id = Number(r.id);
    if (!Number.isFinite(id)) continue;
    if (!nextRes.has(id)) tb.resources[id] = now;
  }
  for (const [id] of nextRes) {
    if (!prevRes.has(id) && tb.resources[id]) delete tb.resources[id];
  }
  const prevCol = new Map((prevLib.collections || []).map((c) => [String(c.name), c]));
  const nextCol = new Map((nextLib.collections || []).map((c) => [String(c.name), c]));
  for (const [name] of prevCol) if (!nextCol.has(name)) tb.collections[name] = now;
  for (const [name] of nextCol) if (!prevCol.has(name) && tb.collections[name]) delete tb.collections[name];
  const prevStage = new Map((prevLib.stages || []).map((x) => [String(x.name), x]));
  const nextStage = new Map((nextLib.stages || []).map((x) => [String(x.name), x]));
  for (const [name] of prevStage) if (!nextStage.has(name)) tb.stages[name] = now;
  for (const [name] of nextStage) if (!prevStage.has(name) && tb.stages[name]) delete tb.stages[name];
  const prevEdges = new Map((prevLib.edges || []).map((e) => [edgeKey(e), e]));
  const nextEdges = new Map((nextLib.edges || []).map((e) => [edgeKey(e), e]));
  for (const [k] of prevEdges) if (!nextEdges.has(k)) tb.edges[k] = now;
  for (const [k] of nextEdges) if (!prevEdges.has(k) && tb.edges[k]) delete tb.edges[k];
  // 只留最近 N 天，别把文件养肥
  const cutoff = Date.now() - TOMBSTONE_DAYS * 86400e3;
  for (const kind of Object.keys(tb)) {
    for (const [k, at] of Object.entries(tb[kind])) if (ts(at) < cutoff) delete tb[kind][k];
  }
  saveSync({ tombstones: tb }, env);
  return tb;
}

/* ---------- GitHub ---------- */

// v0.10.1：允许把加密库放进子目录（比如 data/library.enc.json）。
// GitHub Contents API 的路径是「每段单独编码」的，整条 encodeURIComponent 会把 / 变成 %2F 而 404。
export function cleanSyncPath(raw) {
  const parts = String(raw || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s && s !== ".");
  if (!parts.length) return DEFAULT_PATH;
  if (parts.some((s) => s === "..")) throw new Error("文件路径里不能有 ..（只能往下钻子目录）");
  return parts.join("/");
}

function apiPath(cfg) {
  return cleanSyncPath(cfg.path).split("/").map(encodeURIComponent).join("/");
}

function pickToken(cfg) {
  if (cfg.token) return Promise.resolve({ token: cfg.token, source: "配置里的 token" });
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token"], { timeout: 8000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve({ token: "", source: "" });
      const token = String(stdout || "").trim();
      resolve({ token, source: token ? "本机 gh 登录" : "" });
    });
  });
}

async function gh(method, apiPath, { token, body } = {}) {
  const res = await fetch(`${GITHUB_API}${apiPath}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const err = new Error(githubError(res.status, data));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function githubError(status, data) {
  const msg = String(data?.message || "").slice(0, 200);
  if (status === 401) return "GitHub token 无效或过期：" + msg;
  if (status === 403) return "GitHub 拒绝访问（token 权限不够或触发限流）：" + msg;
  if (status === 404) return "GitHub 上找不到这个仓库或文件：" + msg;
  if (status === 409) return "云端刚被别人改过（sha 冲突），再点一次同步即可";
  if (status === 422) return "GitHub 说这个请求不合法：" + msg;
  return `GitHub 返回 ${status}：${msg || "未知错误"}`;
}

async function getContents(cfg, token) {
  const api = `/repos/${cfg.repo}/contents/${apiPath(cfg)}?ref=${encodeURIComponent(cfg.branch)}`;
  try {
    const data = await gh("GET", api, { token });
    if (Array.isArray(data)) throw new Error("云端路径指向的是目录，请把「文件路径」写成一个文件");
    return { sha: data.sha, text: Buffer.from(String(data.content || ""), "base64").toString("utf8") };
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

async function putContents(cfg, token, { text, sha, message }) {
  const body = {
    message,
    content: Buffer.from(text, "utf8").toString("base64"),
    branch: cfg.branch,
    ...(sha ? { sha } : {}),
  };
  return gh("PUT", `/repos/${cfg.repo}/contents/${apiPath(cfg)}`, { token, body });
}

async function ensureRepo(cfg, token, env) {
  const [owner, name] = String(cfg.repo).split("/");
  if (!owner || !name) throw new Error("仓库要写成 owner/repo，比如 Alleyf/research-library-sync");
  try {
    await gh("GET", `/repos/${owner}/${name}`, { token });
    return { created: false };
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  // 不存在：是私有仓库，就直接建（只在自己账号下建，别人的仓库不碰）
  let me = "";
  try { me = String((await gh("GET", "/user", { token })).login || ""); } catch { me = ""; }
  if (me && me.toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`找不到仓库 ${cfg.repo}，而且这个 token 属于 ${me}，不能替 ${owner} 建仓库`);
  }
  await gh("POST", "/user/repos", {
    token,
    body: {
      name,
      private: true,
      description: "科研资源库的加密同步库（magpie-research-library）",
      auto_init: true,
    },
  });
  saveSync({ lastNote: `已在 GitHub 上新建私有仓库 ${cfg.repo}` }, env);
  return { created: true };
}

// 新建的仓库刚建出来时，main 分支可能还没有提交；等一拍再读
async function getContentsRetry(cfg, token, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const hit = await getContents(cfg, token);
    if (hit) return hit;
    if (i === tries - 1) return null;
    await new Promise((r) => setTimeout(r, 700));
  }
  return null;
}

/* ---------- 同步主流程 ---------- */

export function syncStatus(env = process.env) {
  const cfg = loadSync(env);
  return {
    configured: !!cfg.repo,
    repo: cfg.repo,
    branch: cfg.branch,
    path: cfg.path,
    autosync: cfg.autosync,
    hasToken: !!cfg.token,
    remember: !!cfg.remember?.dpapi,
    device: cfg.device || deviceName(),
    lastPushAt: cfg.lastPushAt,
    lastPullAt: cfg.lastPullAt,
    lastError: cfg.lastError,
    lastNote: cfg.lastNote,
    tombstones: Object.fromEntries(Object.entries(cfg.tombstones).map(([k, v]) => [k, Object.keys(v).length])),
  };
}

// 真正的同步：读云端 → 解密 → 合并 → （按需）写回本地 / 推送
// opts: { password, mode: "both"|"pull"|"push", local, ui, settings, env, silent }
export async function runSync(opts = {}) {
  const env = opts.env || process.env;
  const cfg = ensureDevice(env);
  if (!cfg.repo) throw new Error("还没填仓库：点「同步」面板里填 owner/repo");
  const password = String(opts.password || "").trim() || sessionPassword();
  if (!password) throw new Error("先填密码（加密密钥，同一份密码在每台电脑都要填）");
  const mode = opts.mode === "pull" || opts.mode === "push" ? opts.mode : "both";
  const { token, source } = await pickToken(cfg);
  if (!token) throw new Error("没有 GitHub token：在面板里填一个，或先在本机 `gh auth login`");

  setSessionPassword(password);
  const result = { ok: true, mode, tokenSource: source, pulled: false, pushed: false, created: false, stats: null, library: null };

  const repo = await ensureRepo(cfg, token, env);
  result.created = repo.created;

  let remote = null;
  let remoteText = "";
  let sha = "";
  let remoteSalt = "";
  const hit = repo.created ? await getContentsRetry(cfg, token) : await getContents(cfg, token);
  if (hit) {
    remoteText = hit.text;
    sha = hit.sha;
    let parsed = null;
    try { parsed = JSON.parse(remoteText); } catch { parsed = null; }
    if (!parsed || parsed.format !== FORMAT) throw new Error("云端文件不是本插件的加密库（可能路径填错了）");
    remoteSalt = parsed.kdf?.salt || "";
    const plain = await decryptPayload(parsed, password);
    remote = plain.library || null;
    result.pulled = true;
    if (plain.tombstones) {
      // 远端墓碑并进本地，下次推送自然会带上
      const tb = cfg.tombstones;
      for (const kind of ["resources", "collections", "stages", "edges"]) {
        for (const [k, at] of Object.entries(plain.tombstones[kind] || {})) {
          if (!tb[kind][k] || ts(at) > ts(tb[kind][k])) tb[kind][k] = at;
        }
      }
      saveSync({ tombstones: tb }, env);
    }
  }

  const localLib = opts.local || null;
  if (!localLib) throw new Error("内部错误：没有拿到本地库");
  const tomb = loadSync(env).tombstones;
  let mergeResult;
  if (remote) {
    mergeResult = mergeLibraries(localLib, remote, tomb);
  } else {
    // 云端还是空的：先把本地自己的重名/同链接收掉，再原样推上去
    const d = dedupeLibrary(localLib);
    mergeResult = {
      library: d.library,
      stats: { added: 0, updated: 0, kept: 0, removed: 0, remapped: 0, merged: d.merged, edges: (d.library.edges || []).length },
    };
  }
  let merged = mergeResult.library;
  result.stats = mergeResult.stats;
  result.library = merged;

  if (mode !== "pull") {
    const salt = cfg.salt || remoteSalt || "";
    const payload = await encryptPayload(
      {
        library: merged,
        tombstones: loadSync(env).tombstones,
        savedAt: new Date().toISOString(),
        device:loadSync(env).deviceId || cfg.deviceId,
        app: "magpie-research-library",
      },
      password,
      salt,
    );
    const text = JSON.stringify(payload, null, 2) + "\n";
    try {
      await putContents(cfg, token, {
        text,
        sha: sha || undefined,
        message: `sync: ${(merged.resources || []).length} resources · ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
      });
      result.pushed = true;
    } catch (err) {
      if (err.status !== 409) throw err;
      // 云端在这中间被别的机器改过：重读、再合并、再推一次
      const again = await getContents(cfg, token);
      if (again) {
        const plain2 = await decryptPayload(JSON.parse(again.text), password);
        merged = mergeLibraries(merged, plain2.library || merged, loadSync(env).tombstones).library;
        const payload2 = await encryptPayload(
          { library: merged, tombstones: loadSync(env).tombstones, savedAt: new Date().toISOString(), device: cfg.deviceId, app: "magpie-research-library" },
          password,
          cfg.salt || JSON.parse(again.text).kdf?.salt || "",
        );
        await putContents(cfg, token, { text: JSON.stringify(payload2, null, 2) + "\n", sha: again.sha, message: "sync (retry)" });
        result.library = merged;
        result.pushed = true;
      }
    }
    if (!cfg.salt) saveSync({ salt: payload.kdf.salt }, env);
  }

  const stamp = new Date().toISOString();
  saveSync({
    lastError: "",
    lastNote: result.created ? "新建了云端私有仓库" : "",
    ...(result.pushed ? { lastPushAt: stamp } : {}),
    ...(result.pulled ? { lastPullAt: stamp } : {}),
    lastSha: sha || loadSync(env).lastSha,
  }, env);
  return result;
}

// 自动推送：只推不合（本地文件不动），这样页面正在编辑的状态不会被服务端悄悄换掉
let autoTimer = null;
export function scheduleAutoPush(getLocal, env = process.env) {
  const cfg = loadSync(env);
  if (!cfg.autosync || !cfg.repo) return;
  clearTimeout(autoTimer);
  autoTimer = setTimeout(async () => {
    const password = sessionPassword() || (await rememberedPassword(env));
    if (!password) return;
    const local = getLocal();
    if (!local) return;
    try {
      await runSync({ password, mode: "push", local, env, silent: true });
    } catch (err) {
      saveSync({ lastError: String(err?.message || err).slice(0, 300) }, env);
    }
  }, 20000);
  if (autoTimer.unref) autoTimer.unref();
}
