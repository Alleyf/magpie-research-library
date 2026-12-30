// server.js — 科研资源库插件的本地服务。
//
// 为什么需要它：magpie 的插件页面跑在 sandbox="allow-scripts" 的框架里，CSP 是
// connect-src 'none' —— 页面发不出任何 fetch，也就没法直接用 magpie 的模型、
// 也没法抓 GitHub / 网页元信息。所以页面由本插件的服务提供（page/index.html 只是
// 带路页），服务跑在插件宿主（Bun）里，模型与抓取都在这里做。
//
// 只有内置模块，不装依赖。

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, extname, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EDGE_KINDS, loadState, saveState, libraryStats, storeFile, fetchIconsFor } from "./lib.js";
import { enrichResources, listModels, organizeGraph, parseEntries, pickModel } from "./ai.js";
import { saveSync, syncStatus, runSync, recordTombstones, rememberPassword, rememberedPassword, setSessionPassword, scheduleAutoPush, cleanSyncPath } from "./sync.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = join(HERE, "ui");
const DEFAULT_PORT = 3496;
const MAX_BODY = 8 * 1024 * 1024;

const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version || ""; } catch { return ""; }
})();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

const TOKEN = randomBytes(32).toString("hex");
const TOKEN_HEADER = "x-rl-token";
let OWN = new Set();
let HOSTS = new Set();
const OPEN = new Set(["/api/ping"]);

function corsHeaders(req) {
  const o = req.headers?.origin;
  const allow = o === "null" ? "null" : o && OWN.has(o) ? o : "null";
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-headers": "content-type, " + TOKEN_HEADER,
    "access-control-allow-methods": "GET,PUT,POST,OPTIONS",
    vary: "Origin",
  };
}

function send(res, status, body, type = "application/json; charset=utf-8", cors = true) {
  const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    ...(cors ? corsHeaders(res.req) : {}),
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("请求太大");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); } catch { throw new Error("请求不是合法 JSON"); }
}

function tokenOK(req, url) {
  // 页面在沙箱 iframe 里（opaque origin）带自定义头会触发 CORS 预检并被挡，
  // 所以页面把口令放查询参数 ?_t=…；命令行/脚本仍可用 x-rl-token 头。
  const fromQuery = url ? url.searchParams.get("_t") || "" : "";
  const got = Buffer.from(String(req.headers[TOKEN_HEADER] || fromQuery || ""));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

// 把一张 PNG 放进 Windows 剪贴板。
// 页面在 sandbox iframe 里被 Permissions Policy 挡住 navigator.clipboard，
// 但本服务跑在用户桌面会话中，可以借 PowerShell（-STA）写剪贴板。
function copyImageToClipboard(file) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ ok: false, note: "只有 Windows 能写图片剪贴板" });
    const script =
      "Add-Type -AssemblyName System.Windows.Forms;" +
      "Add-Type -AssemblyName System.Drawing;" +
      "$p=$env:RL_CLIP_PNG;" +
      "$i=[System.Drawing.Image]::FromFile($p);" +
      "[System.Windows.Forms.Clipboard]::SetImage($i);" +
      "$i.Dispose();" +
      "Write-Output 'ok'";
    execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { env: { ...process.env, RL_CLIP_PNG: file }, timeout: 8000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve({ ok: false, note: String(err.message || err).slice(0, 140) });
        resolve({ ok: /ok/i.test(String(stdout || "")), note: "" });
      },
    );
  });
}

// 模型列表缓存：页面打开、切模型都会问，别每次都打网关
let modelsCache = { at: 0, list: [], error: "" };

async function models(force = false) {
  if (!force && modelsCache.at && Date.now() - modelsCache.at < 5 * 60e3) return modelsCache;
  try {
    const list = await listModels();
    modelsCache = { at: Date.now(), list, error: "" };
  } catch (err) {
    modelsCache = { at: Date.now(), list: modelsCache.list || [], error: String(err?.message || err) };
  }
  return modelsCache;
}

async function resolveModel(asked) {
  const { list } = await models();
  return pickModel(list, asked || "");
}

// AI 任务的中断与超时（v0.7.5）：
// - 页面点「停止」→ 它 abort 掉 fetch → 这里的 req 关闭 → 我们 abort 掉模型请求，
//   别让 token 继续烧；
// - 页面可以带 timeoutSec（单个请求超时），服务端夹在 15–600 秒之间。
function jobGuard(req, body) {
  const ctrl = new AbortController();
  const onClose = () => { try { ctrl.abort(); } catch { /* 已关闭 */ } };
  req.on("close", onClose);
  const raw = Number(body && body.timeoutSec);
  const timeoutMs = Number.isFinite(raw) && raw >= 15 && raw <= 600 ? Math.round(raw * 1000) : undefined;
  return {
    signal: ctrl.signal,
    timeoutMs,
    done: () => req.off("close", onClose),
  };
}

export async function startService({ options = {} } = {}) {
  // magpie 每次保存插件文件都会重载模块，旧模块的 server 还占着端口会撞 EADDRINUSE。
  // 同一进程里先把上一份收掉（顺带把连接一并砍断，别让 close 干等），再绑新的，
  // 这样既不会自我抢端口，改完服务端代码也能立刻生效。
  const G = globalThis;
  if (G.__rl_service) {
    const prev = G.__rl_service;
    G.__rl_service = null;
    try {
      prev.server?.closeAllConnections?.();
      await Promise.race([prev.close(), new Promise((r) => setTimeout(r, 1500))]);
    } catch { /* 上一份已经不在了 */ }
  }

  const wantPort = Number(options?.port) > 0 ? Number(options.port) : DEFAULT_PORT;
  let actualPort = wantPort;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1:" + actualPort);
    const path = url.pathname;
    const host = String(req.headers.host || "").toLowerCase();
    if (HOSTS.size && !HOSTS.has(host)) return send(res, 403, { error: "只服务本机" }, undefined, false);
    const origin = req.headers.origin;
    const originOK = origin === undefined || origin === "null" || OWN.has(origin);
    if (!originOK) return send(res, 403, { error: "只服务于 magpie 窗口里的资源库页" });
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    if (path.startsWith("/api/") && !OPEN.has(path) && !tokenOK(req, url)) {
      return send(res, 403, { error: "口令不对：请重新打开资源库页", reload: true });
    }

    try {
      if (path.startsWith("/api/")) {
        if (path === "/api/ping" && req.method === "GET") {
          return send(res, 200, { ok: true, port: actualPort, version: VERSION, plugin: "magpie-research-library" });
        }

        if (path === "/api/bootstrap" && req.method === "GET") {
          const state = loadState();
          const m = await models();
          return send(res, 200, {
            port: actualPort,
            version: VERSION,
            file: storeFile(),
            library: state.library,
            ui: state.ui || null,
            settings: state.settings || null,
            source: state.source,
            stats: libraryStats(state.library),
            sync: syncStatus(),
            ai: { models: m.list, error: m.error, model: state.settings?.aiModel || pickModel(m.list, "") },
          });
        }

        if (path === "/api/library" && req.method === "GET") {
          const state = loadState();
          return send(res, 200, { library: state.library, ui: state.ui || null, settings: state.settings || null });
        }

        if (path === "/api/library" && (req.method === "PUT" || req.method === "POST")) {
          const body = await readBody(req);
          const library = body?.library;
          if (!library || !Array.isArray(library.resources)) return send(res, 400, { error: "library.resources 必须给" });
          const ui = body.ui && typeof body.ui === "object" ? body.ui : undefined;
          let settings = body.settings && typeof body.settings === "object" ? body.settings : undefined;
          // 页面在拿到模型列表之前可能先存一次（这时 aiModel 还是空），
          // 空值不能把用户之前选的模型冲掉。
          const prevState = loadState();
          if (settings) {
            const prev = prevState.settings || {};
            if (!settings.aiModel) settings = { ...settings, aiModel: prev.aiModel || "" };
            if (settings.aiAuto === undefined) settings.aiAuto = prev.aiAuto;
            if (settings.aiTimeoutSec === undefined) settings.aiTimeoutSec = prev.aiTimeoutSec;
          }
          const where = saveState(library, ui, process.env, settings);
          // v0.10.0：保存前后对比，把删掉的资源/集合/环节/关系记成墓碑，
          // 否则另一台机器一同步就会把它们「复活」。
          try { recordTombstones(prevState.library, library); } catch { /* 墓碑失败不该影响保存 */ }
          try { scheduleAutoPush(() => loadState().library); } catch { /* 自动同步失败只记状态 */ }
          return send(res, 200, {
            ok: true, file: where, savedAt: new Date().toISOString(),
            counts: { resources: library.resources.length, collections: (library.collections || []).length, edges: (library.edges || []).length },
          });
        }

        /* ---------- v0.10.0 跨端同步（GitHub 加密库） ---------- */
        if (path === "/api/sync/status" && req.method === "GET") {
          await rememberedPassword().catch(() => "");
          return send(res, 200, syncStatus());
        }

        if (path === "/api/sync/config" && req.method === "POST") {
          const body = await readBody(req);
          const patch = {};
          if (typeof body.repo === "string") patch.repo = body.repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
          if (typeof body.branch === "string" && body.branch.trim()) patch.branch = body.branch.trim();
          if (typeof body.path === "string" && body.path.trim()) {
            try { patch.path = cleanSyncPath(body.path); } catch (err) { return send(res, 400, { error: String(err?.message || err) }); }
          }
          if (typeof body.token === "string") patch.token = body.token.trim();
          if (body.autosync !== undefined) patch.autosync = !!body.autosync;
          saveSync(patch);
          if (body.password !== undefined) {
            const pwd = String(body.password || "");
            if (pwd) setSessionPassword(pwd);
            if (body.remember !== undefined) {
              const r = await rememberPassword(body.remember ? pwd : "", process.env);
              if (!r.ok) return send(res, 200, { ...syncStatus(), rememberError: r.note || "" });
            }
          }
          return send(res, 200, syncStatus());
        }

        if (path === "/api/sync/run" && req.method === "POST") {
          const body = await readBody(req);
          const state0 = loadState();
          const local = body.library && Array.isArray(body.library.resources) ? body.library : state0.library;
          const mode = body.mode === "pull" || body.mode === "push" ? body.mode : "both";
          try {
            const out = await runSync({ password: body.password || "", mode, local });
            // 合并结果落盘（页面接着会把这份库接过去）
            saveState(out.library, state0.ui, process.env, state0.settings);
            const after = loadState();
            return send(res, 200, {
              ok: true, mode: out.mode, stats: out.stats, created: out.created,
              pushed: out.pushed, pulled: out.pulled, tokenSource: out.tokenSource,
              library: after.library, ui: after.ui || null, settings: after.settings || null,
              sync: syncStatus(),
            });
          } catch (err) {
            saveSync({ lastError: String(err?.message || err).slice(0, 300) });
            return send(res, err?.code === "BAD_PASSWORD" ? 400 : 500, { error: String(err?.message || err), sync: syncStatus() });
          }
        }

        if (path === "/api/sync/remember" && req.method === "POST") {
          const body = await readBody(req);
          const pwd = String(body.password || "");
          if (pwd) setSessionPassword(pwd);
          const r = await rememberPassword(body.remember ? pwd : "", process.env);
          return send(res, 200, { ok: r.ok, remembered: r.remembered, note: r.note || "", sync: syncStatus() });
        }

        if (path === "/api/models" && req.method === "GET") {
          const m = await models(url.searchParams.get("force") === "1");
          return send(res, 200, m);
        }

        // 图标：有完整 URL 抓该站 favicon，GitHub 抓作者头像，抓不到用预设图标兜底。
        // 页面只传 id/url/type/title，不必把带 data URI 图标的整库发过来。
        if (path === "/api/icons" && req.method === "POST") {
          const body = await readBody(req);
          const targets = (Array.isArray(body.targets) ? body.targets : []).slice(0, 60)
            .map((t) => ({ id: Number(t?.id), url: String(t?.url || ""), type: String(t?.type || ""), title: String(t?.title || "").slice(0, 80) }))
            .filter((t) => t.id != null && t.url);
          if (!targets.length) return send(res, 200, { icons: {}, filled: 0, failed: 0, total: 0 });
          const out = await fetchIconsFor(targets, { force: !!body.force });
          return send(res, 200, out);
        }

        // v0.7.8：拓扑图一键复制。页面把整张图渲染成 PNG（base64）发过来，
        // 这里落盘一份，再把这张图放进 Windows 剪贴板，用户直接去微信/飞书粘贴。
        if (path === "/api/share/topology" && req.method === "POST") {
          const body = await readBody(req);
          const b64 = String(body?.png || "").replace(/^data:image\/png;base64,/, "");
          if (!b64) return send(res, 400, { error: "没收到图片" });
          const buf = Buffer.from(b64, "base64");
          if (!buf.length) return send(res, 400, { error: "图片内容是空的" });
          const dir = join(dirname(storeFile()), "exports");
          await mkdir(dir, { recursive: true });
          const d = new Date();
          const p2 = (n) => String(n).padStart(2, "0");
          const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
          const file = join(dir, `拓扑图-${stamp}.png`);
          await writeFile(file, buf);
          const clip = await copyImageToClipboard(file);
          return send(res, 200, { ok: true, file, bytes: buf.length, clipboard: clip.ok, note: clip.note || "" });
        }

        // v0.9.0：页面在 sandbox="allow-scripts" 的 iframe 里，`<a target="_blank">` 会被
        // 静默拦掉 —— 详情里点「打开链接」没反应。改成让服务端用系统默认程序打开。
        if (path === "/api/open" && req.method === "POST") {
          const body = await readBody(req);
          const target = String(body?.url || "").trim();
          if (!/^https?:\/\//i.test(target) || target.length > 2000 || /[\s\u0000-\u001f]/.test(target)) {
            return send(res, 400, { error: "只支持 http/https 链接" });
          }
          const r = await openInBrowser(target);
          return send(res, r.ok ? 200 : 500, r);
        }

        // 添加资源时的解析补全：抓线上材料 → 模型判断标题/类型/用途/标签/环节/集合
        if (path === "/api/ai/parse" && req.method === "POST") {
          const body = await readBody(req);
          const guard = jobGuard(req, body);
          try {
            const model = await resolveModel(body.model);
            if (!model) return send(res, 503, { error: "magpie 里没有可用模型，先在 magpie 里配一个" });
            const state = loadState();
            const stages = (state.library.stages || []).map((s) => s.name);
            const collections = (state.library.collections || []).map((c) => c.name);
            const out = await parseEntries({ entries: body.entries || [], stages, collections, model, signal: guard.signal, timeoutMs: guard.timeoutMs });
            // v0.8.8：解析结果先在服务端留一份 —— 页面在解析途中被关掉（关 magpie
            // 窗口、刷新插件页）时，下次打开还能把它捡回来。
            await saveLastParse({
              at: new Date().toISOString(),
              model: out.model || model,
              in: (body.entries || []).map((e) => ({ url: e.url || "", text: e.text || "", title: e.title || "", type: e.type || "" })),
              items: out.items || [],
            });
            return send(res, 200, out);
          } finally { guard.done(); }
        }

        // 上一次解析的结果（页面启动时问一次：有就填回添加面板）
        if (path === "/api/ai/parse/last" && req.method === "GET") {
          const hit = await readLastParse();
          if (!hit) return send(res, 200, { draft: null });
          const ageMin = (Date.now() - Date.parse(hit.at || 0)) / 60000;
          if (!(ageMin >= 0 && ageMin < 60)) return send(res, 200, { draft: null, stale: true });
          return send(res, 200, { draft: hit });
        }
        if (path === "/api/ai/parse/last" && req.method === "DELETE") {
          await clearLastParse();
          return send(res, 200, { ok: true });
        }

        // 已入库资源的元信息补全（star / 仓库话题 / SKILL / 一句话用途 / 标签 / 环节）
        if (path === "/api/ai/enrich" && req.method === "POST") {
          const body = await readBody(req);
          const library = body.library;
          if (!library || !Array.isArray(library.resources)) return send(res, 400, { error: "先给 library" });
          const guard = jobGuard(req, body);
          try {
            const model = await resolveModel(body.model);
            if (!model) return send(res, 503, { error: "magpie 里没有可用模型" });
            const ids = Array.isArray(body.ids) ? body.ids.map(Number) : null;
            const targets = library.resources.filter((r) => !ids || ids.includes(Number(r.id)));
            const stages = (library.stages || []).map((s) => s.name);
            const out = await enrichResources({ resources: targets, force: !!body.force, forceTitle: !!body.forceTitle, model, stages, signal: guard.signal, timeoutMs: guard.timeoutMs });
            return send(res, 200, out);
          } finally { guard.done(); }
        }

        // 拓扑图：自动分类 + 自动排版顺序 + 连线建议
        if (path === "/api/ai/organize" && req.method === "POST") {
          const body = await readBody(req);
          const library = body.library;
          if (!library || !Array.isArray(library.resources)) return send(res, 400, { error: "先给 library" });
          const guard = jobGuard(req, body);
          try {
            const model = await resolveModel(body.model);
            if (!model) return send(res, 503, { error: "magpie 里没有可用模型" });
            const out = await organizeGraph({ library, model, signal: guard.signal, timeoutMs: guard.timeoutMs });
            return send(res, 200, { ...out, plan: sanitizePlan(out.plan, library) });
          } finally { guard.done(); }
        }

        // 只读连接自检：给页面一个「AI 通不通、当前选的模型在不在」的结论
        if (path === "/api/ai/check" && req.method === "GET") {
          const m = await models(true);
          const asked = url.searchParams.get("model") || "";
          const resolved = pickModel(m.list, asked);
          const list = m.list.map((x) => x.id);
          return send(res, 200, {
            ok: !m.error && m.list.length > 0,
            models: m.list.length,
            error: m.error,
            model: resolved,
            asked: asked || "",
            inList: asked ? list.includes(asked) : null,
          });
        }

        return send(res, 404, { error: "没有这个接口：" + path });
      }

      // 静态：页面自己的文件。HTML 里带口令，所以不带 CORS 头（别的页面读不到它）。
      const rel = normalize(decodeURIComponent(path)).replace(/^([/\\.]+)/, "");
      const file = join(UI_ROOT, rel === "" ? "index.html" : rel);
      if (!file.startsWith(UI_ROOT)) return send(res, 403, { error: "forbidden" }, undefined, false);
      const data = await readFile(file).catch(() => null);
      if (!data) return send(res, 404, "没有这个文件", "text/plain; charset=utf-8", false);
      if (file === join(UI_ROOT, "index.html")) {
        const html = data.toString("utf8").replace("<head>", `<head>\n<meta name="rl-token" content="${TOKEN}">`);
        return send(res, 200, html, MIME[".html"], false);
      }
      return send(res, 200, data, MIME[extname(file).toLowerCase()] || "application/octet-stream");
    } catch (err) {
      if (res.headersSent) { try { res.end(); } catch { /* 已结束 */ } return; }
      return send(res, 500, { error: String(err?.message || err) });
    }
  });

  const bindOn = (p) => new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener("listening", onListening); reject(err); };
    const onListening = () => { server.removeListener("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(p, "127.0.0.1");
  });

  // 端口固定（带路页只能盲跳）。被上一次的宿主占着就等一下 —— 窗口里同时开着
  // 命令行 magpie 和桌面 magpie 时，抢同一个端口是常态；改代码触发热重载时，
  // 老实例往往要几秒才释放，所以等到 24 秒（v0.8.7 起从 6 秒放宽）。
  let bound = false;
  for (let i = 0; i < 48 && !bound; i++) {
    try {
      await bindOn(wantPort);
      bound = true;
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err;
      if (i === 0) console.log(`[research-library] ${wantPort} 被上一次的宿主占着，等一下再绑`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!bound) throw new Error(`${wantPort} 一直被占用，服务起不来`);
  actualPort = server.address().port;
  OWN = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
  HOSTS = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);

  const handle = {
    port: actualPort,
    server,
    close: async () => {
      if (G.__rl_service === handle) delete G.__rl_service;
      await new Promise((r) => server.close(r));
    },
  };
  G.__rl_service = handle;
  return handle;
}

/* ---------- 模型给的计划先过一遍，别把脏数据写进库 ---------- */

// v0.8.8：最近一次 AI 解析结果的小存档（和 library.json 同目录），
// 页面在解析途中被关掉也能在下次打开时捡回来；导入/清空后由页面删掉。
function lastParseFile() { return join(dirname(storeFile()), "last-parse.json"); }
async function saveLastParse(stamp) {
  try {
    const file = lastParseFile();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(stamp, null, 2) + "\n");
  } catch { /* 存档失败不影响本次解析 */ }
}
async function readLastParse() {
  try { return JSON.parse(await readFile(lastParseFile(), "utf8")); } catch { return null; }
}
async function clearLastParse() {
  try { await unlink(lastParseFile()); } catch { /* 没有就算了 */ }
}

// v0.9.0：用系统默认程序打开链接（页面沙箱里 window.open / target=_blank 都被拦）。
// Windows 走 rundll32 的 FileProtocolHandler，不经过 cmd 解析，URL 里的 & 之类不会被拆开。
function openInBrowser(url) {
  return new Promise((resolve) => {
    try {
      const plat = process.platform;
      const child = plat === "win32"
        ? spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true })
        : plat === "darwin"
          ? spawn("open", [url], { detached: true, stdio: "ignore" })
          : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      let settled = false;
      child.on("error", (e) => { if (settled) return; settled = true; resolve({ ok: false, error: String((e && e.message) || e) }); });
      child.unref();
      setTimeout(() => { if (settled) return; settled = true; resolve({ ok: true, url }); }, 300);
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

export function sanitizePlan(plan, library) {  if (!plan || typeof plan !== "object") return null;
  const byId = new Map((library.resources || []).map((r) => [Number(r.id), r]));
  const byName = new Map((library.stages || []).map((s) => [s.name, s]));
  const existing = new Set((library.edges || []).map((e) => `${e.from}>${e.to}>${e.kind}`));
  const pairKey = (a, b, k) => `${Number(a)}>${Number(b)}>${k}`;

  const assign = {};
  const rawAssign = plan.assign && typeof plan.assign === "object" ? plan.assign : {};
  for (const [k, v] of Object.entries(rawAssign)) {
    const id = Number(k);
    if (!byId.has(id)) continue;
    // v0.8.7：value 可以是环节名，也可以是环节名数组（资源跨多个环节）
    const names = (Array.isArray(v) ? v : [v])
      .map((x) => String(x || "").trim())
      .filter((x) => x && (byName.has(x) || x.length <= 20));
    const uniq = [...new Set(names)].slice(0, 3);
    if (!uniq.length) continue;
    assign[id] = uniq.length === 1 ? uniq[0] : uniq;
  }

  const order = {};
  const rawOrder = plan.order && typeof plan.order === "object" ? plan.order : {};
  for (const [stage, ids] of Object.entries(rawOrder)) {
    if (!Array.isArray(ids)) continue;
    const clean = ids.map(Number).filter((id) => byId.has(id));
    if (clean.length) order[String(stage)] = clean;
  }

  const edges = [];
  const rawEdges = Array.isArray(plan.edges) ? plan.edges : [];
  for (const e of rawEdges) {
    const from = Number(e?.from);
    const to = Number(e?.to);
    const kind = EDGE_KINDS[e?.kind] ? e.kind : "flow";
    if (!byId.has(from) || !byId.has(to) || from === to) continue;
    const key = pairKey(from, to, kind);
    if (existing.has(key)) continue;
    existing.add(key);
    edges.push({ from, to, kind, label: String(e?.label || "").slice(0, 24) });
  }

  const addStages = (Array.isArray(plan.stages?.add) ? plan.stages.add : [])
    .map((s) => ({ name: String(s?.name || "").trim().slice(0, 20), color: String(s?.color || "").slice(0, 16) }))
    .filter((s) => s.name && !byName.has(s.name))
    .slice(0, 3);

  return {
    addStages,
    assign,
    order,
    edges,
    notes: String(plan.notes || "").slice(0, 300),
    dropped: { assign: Object.keys(rawAssign).length - Object.keys(assign).length, edges: rawEdges.length - edges.length },
  };
}
