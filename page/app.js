"use strict";
/* 科研资源库 page plugin v0.5.3 (含科研拓扑图 + 提示词 + 富元数据 + 批量补全 + 限流兜底). Data via magpie.options;
   the page CAN fetch (verified) — stars / SKILL.md meta are enriched on add, no agent needed.
   Collections are fully user-owned (nothing built-in). Logic mirrors lib.js. */
(function () {
  var STATUSES = ["待评估", "已收藏", "在用", "已弃用"];
  var RESOURCE_TYPES = ["Skill", "提示词", "GitHub 仓库", "推特", "抖音", "小红书", "B站", "微信公众号", "知乎", "论文", "笔记", "其他"];
  var COLORS = ["#8a6d3b", "#4d7a52", "#3f5a7a", "#7a4d63", "#a35b32", "#4d7a74", "#6b5b95", "#7a7468"];
  var state = null;
  // v0.5.0: 拓扑图置顶为默认视图（DOM 已移到主体顶部），资源库仍可一键切换。
  var ui = { view: "card", sort: "recent", mode: "topo" };
  var EDGE_KINDS = { flow: "前后衔接", replace: "并列替换", combine: "配合组合", reference: "参考启发" };
  var filter = { q: "", collectionId: undefined, type: "", status: "", tag: "", pinnedOnly: false };
  // collectionId: undefined=全部, null=未分类, number=集合
  var batch = { on: false, selected: {} };
  var saveTimer = null, toastTimer = null, newColColor = COLORS[0];

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function toast(msg, undoFn) {
    var t = $("toast");
    t.innerHTML = esc(msg) + (undoFn ? ' <button type="button" id="toast-undo">撤销</button>' : "");
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, undoFn ? 7000 : 2400);
    if (undoFn) $("toast-undo").addEventListener("click", function () {
      t.hidden = true; undoFn();
    });
  }
  function collectionById(id) {
    return state.collections.filter(function (x) { return x.id === id; })[0] || null;
  }
  function collectionName(id) { var c = collectionById(id); return c ? c.name : "未分类"; }
  function iconHtml(r, cls) {
    if (r.icon && /^data:image\//.test(r.icon)) {
      return '<img class="icon ' + (cls || "") + '" src="' + r.icon + '" alt="">';
    }
    var platLetter = { "抖音": "抖", "小红书": "红", "B站": "B", "微信公众号": "微", "知乎": "知", "提示词": "✦", "Skill": "S" }[r.type];
    var s = (r.title || "?").trim();
    return '<span class="icon icon-letter' + (platLetter ? " icon-platform icon-" + r.type : "") +
      " " + (cls || "") + '">' + esc(platLetter || (s ? s[0].toUpperCase() : "?")) + "</span>";
  }
  function stars(n) {
    var out = "";
    for (var i = 1; i <= 5; i++) out += i <= n ? "★" : '<span class="off">★</span>';
    return '<span class="stars">' + out + '</span><span class="rating-num">' + (n || 0) + "</span>";
  }

  /* --- offline brand icons (mirrors lib.js; page has no network) --- */
  var GH_MARK = '<path fill="#24292f" d="M12 .5C5.37.5 0 5.87 0 12.5c0 5.3 3.44 9.8 8.21 11.39.6.11.82-.26.82-.58 0-.29-.01-1.05-.02-2.06-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.73.08-.73 1.21.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.34-5.47-5.96 0-1.32.47-2.39 1.24-3.23-.13-.3-.54-1.53.11-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.65 1.65.24 2.88.11 3.18.77.84 1.24 1.91 1.24 3.23 0 4.63-2.81 5.65-5.49 5.95.43.37.82 1.1.82 2.22 0 1.6-.01 2.89-.01 3.28 0 .32.22.7.83.58A12.01 12.01 0 0 0 24 12.5C24 5.87 18.63.5 12 .5z"/>';
  var X_MARK = '<path fill="#111" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>';
  var SPARK_MARK = '<path fill="none" stroke="#8a6d3b" stroke-width="1.8" stroke-linejoin="round" d="M12 2.5l2.3 6.2 6.2 2.3-6.2 2.3L12 19.5l-2.3-6.2L3.5 11l6.2-2.3z"/><circle cx="19" cy="4.5" r="1.3" fill="#b07d2b"/>';
  var DOC_MARK = '<path fill="none" stroke="#3f5a7a" stroke-width="1.8" stroke-linejoin="round" d="M6 2.5h8l4 4V21.5H6z"/><path fill="none" stroke="#3f5a7a" stroke-width="1.6" d="M14 2.5V7h4M8.5 11h7M8.5 14.5h7M8.5 18h5"/>';
  function escSvg(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function svgDataUri(inner, bg) {
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64">' +
      (bg ? '<rect width="24" height="24" rx="5" fill="' + bg + '"/>' : '') + inner + '</svg>');
  }
  function letterSvg(letter, bg) {
    return svgDataUri('<text x="12" y="16.5" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" font-weight="700" fill="#fff">' + escSvg(letter) + '</text>', bg);
  }
  function builtinIcon(url, type) {
    var host = "";
    try { host = new URL(canonicalizeUrl(url)).hostname.toLowerCase(); } catch (e) { /* ignore */ }
    if (type === "提示词") return svgDataUri(SPARK_MARK, "#f3ece0");
    if (host === "github.com" || /skill/i.test(type || "") || /skill/i.test(url || "")) return svgDataUri(GH_MARK, "#fff");
    if (host === "x.com" || host === "twitter.com") return svgDataUri(X_MARK, "#fff");
    if (host === "arxiv.org" || type === "论文") return svgDataUri(DOC_MARK, "#eef2f6");
    var plat = platformForHost(host);
    var STYLE = { "抖音": ["抖", "#161823"], "小红书": ["红", "#ff2442"], "B站": ["B", "#00aeec"], "微信公众号": ["微", "#07c160"], "知乎": ["知", "#056de8"] };
    if (plat && STYLE[plat.type]) return letterSvg(STYLE[plat.type][0], STYLE[plat.type][1]);
    return "";
  }
  function starBadgeNum(n) {
    return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n);
  }
  function fillIcon(r) {
    if (!r.icon) { var bi = builtinIcon(r.url, r.type); if (bi) r.icon = bi; }
  }

  /* --- online metadata enrichment (page CAN fetch; verified via bridge host) ---
     Mirrors lib.js. Adds GitHub stars + SKILL.md name/description when a resource is
     added or its URL changes. All network failures are silent and never block add. */
  function parseOwnerRepo(url) {
    var m = String(url || "").match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    if (!m) return null;
    return { owner: m[1], repo: m[2].replace(/\.git$/i, "") };
  }
  function fetchTimeout(url, opts, ms) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms || 8000) : null;
    var o = Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {});
    try {
      return fetch(url, o).finally(function () { if (timer) clearTimeout(timer); });
    } catch (e) {
      if (timer) clearTimeout(timer);
      return Promise.reject(e);
    }
  }
  // Real icon (GitHub avatar / favicon) as data URI. Page can fetch; failures -> "".
  function iconCandidatesLocal(url, typeHint) {
    var u;
    try { u = new URL(canonicalizeUrl(url)); } catch (e) { return []; }
    var host = u.hostname.toLowerCase();
    var parts = u.pathname.split("/").filter(Boolean);
    if (host === "github.com" && parts.length >= 1) return ["https://github.com/" + parts[0] + ".png?size=96"];
    if (host === "x.com" || host === "twitter.com") return ["https://abs.twimg.com/favicons/twitter.3.ico"];
    var plat = platformForHost(host);
    if (plat) return [plat.favicon, "https://" + host + "/favicon.ico"];
    return ["https://" + host + "/favicon.ico", "https://www.google.com/s2/favicons?domain=" + host + "&sz=64"];
  }
  function bufToDataUri(buf, mimeHint) {
    if (!buf || !buf.byteLength) return "";
    var bytes = new Uint8Array(buf);
    var max = 64 * 1024;
    if (bytes.length > max) return "";
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    var mime = mimeHint || "";
    if (!mime) {
      if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = "image/png";
      else if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = "image/jpeg";
      else if (bytes[0] === 0x47 && bytes[1] === 0x49) mime = "image/gif";
      else if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1) mime = "image/x-icon";
      else mime = "image/png";
    }
    return "data:" + mime + ";base64," + btoa(bin);
  }
  function fetchIconLocal(url, typeHint) {
    var candidates = url ? iconCandidatesLocal(url, typeHint) : [];
    if (!candidates.length) return Promise.resolve("");
    function next(i) {
      if (i >= candidates.length) return Promise.resolve("");
      return fetchTimeout(candidates[i], { headers: { "user-agent": "Mozilla/5.0 magpie-research-library" } }, 8000)
        .then(function (res) {
          if (!res || !res.ok) return next(i + 1);
          var ct = (res.headers && res.headers.get ? res.headers.get("content-type") : "") || "";
          var mime = ct.split(";")[0].trim();
          return res.arrayBuffer().then(function (buf) {
            var uri = bufToDataUri(buf, mime && /^image\//.test(mime) ? mime : "");
            return uri || next(i + 1);
          });
        })
        .catch(function () { return next(i + 1); });
    }
    return next(0);
  }
  // Fetch GitHub stars with rate-limit detection + shields.io fallback.
  // Resolves to { stars, source, reason, resetAt }. Never throws, never returns bare null.
  function fetchStarsResult(url) {
    var pr = parseOwnerRepo(url);
    if (!pr) return Promise.resolve({ stars: null, source: "", reason: "no-repo", resetAt: null });
    var api = "https://api.github.com/repos/" + pr.owner + "/" + pr.repo;
    return fetchTimeout(api, { headers: { "accept": "application/vnd.github+json" } }, 8000)
      .then(function (res) {
        if (res && res.status === 403) {
          var reset = res.headers && res.headers.get ? res.headers.get("x-ratelimit-reset") : null;
          var resetAt = reset ? new Date(Number(reset) * 1000).toISOString() : null;
          // GitHub API rate-limited -> fall back to shields.io (no quota, CORS-enabled).
          return fetchStarsViaShields(pr).then(function (v) {
            return { stars: v, source: v != null ? "shields" : "", reason: "ratelimit", resetAt: resetAt };
          });
        }
        if (!res || !res.ok) return fetchStarsViaShields(pr).then(function (v) {
          return { stars: v, source: v != null ? "shields" : "", reason: v != null ? "api-failed-fallback" : "api-failed", resetAt: null };
        });
        return res.json().then(function (j) {
          if (j && typeof j.stargazers_count === "number") {
            return { stars: j.stargazers_count, source: "github", reason: "", resetAt: null };
          }
          return fetchStarsViaShields(pr).then(function (v) {
            return { stars: v, source: v != null ? "shields" : "", reason: "bad-payload", resetAt: null };
          });
        });
      })
      .catch(function () {
        return fetchStarsViaShields(pr).then(function (v) {
          return { stars: v, source: v != null ? "shields" : "", reason: v != null ? "network-fallback" : "network", resetAt: null };
        });
      });
  }
  // shields.io badge JSON -> approximate star count (e.g. "252k" -> 252000).
  // Exact when GitHub API is available; approximate only as a fallback so users still see a value.
  function fetchStarsViaShields(pr) {
    var url = "https://img.shields.io/github/stars/" + encodeURIComponent(pr.owner) + "/" + encodeURIComponent(pr.repo) + ".json";
    return fetchTimeout(url, {}, 8000)
      .then(function (res) { return res && res.ok ? res.json() : null; })
      .then(function (j) {
        var v = j && (j.value || j.message);
        return parseCompactNumber(v);
      })
      .catch(function () { return null; });
  }
  function parseCompactNumber(v) {
    var m = String(v == null ? "" : v).trim().match(/^([\d,.]+)\s*([kKmM]?)$/);
    if (!m) return null;
    var n = parseFloat(m[1].replace(/,/g, ""));
    if (!isFinite(n)) return null;
    if (/k/i.test(m[2])) n = n * 1000;
    else if (/m/i.test(m[2])) n = n * 1000000;
    return Math.round(n);
  }
  // Backwards-compatible wrapper used elsewhere: resolves to a number or null.
  function fetchGithubStars(url) {
    return fetchStarsResult(url).then(function (o) { return o.stars; });
  }
  function parseSkillMeta(text) {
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
  function findSkillMdPathsLocal(url) {
    var pr = parseOwnerRepo(url);
    if (!pr) return Promise.resolve([]);
    function tryBranch(i) {
      var branches = ["main", "master"];
      if (i >= branches.length) return Promise.resolve([]);
      var api = "https://api.github.com/repos/" + pr.owner + "/" + pr.repo + "/git/trees/" + branches[i] + "?recursive=1";
      return fetchTimeout(api, { headers: { "accept": "application/vnd.github+json" } }, 8000)
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .then(function (j) {
          if (!j || !j.tree) return tryBranch(i + 1);
          var paths = j.tree.filter(function (x) { return /SKILL\.md$/i.test(x.path || ""); })
            .map(function (x) { return x.path; })
            .sort(function (a, c) { return (a.split("/").length - c.split("/").length) || a.localeCompare(c); });
          return paths.length ? paths.slice(0, 8) : tryBranch(i + 1);
        })
        .catch(function () { return tryBranch(i + 1); });
    }
    return tryBranch(0);
  }
  function fetchSkillMeta(url) {
    var pr = parseOwnerRepo(url);
    if (!pr) return Promise.resolve(null);
    var branches = ["main", "master"];
    function tryBranch(i) {
      if (i >= branches.length) return tryBranchFallback();
      var raw = "https://raw.githubusercontent.com/" + pr.owner + "/" + pr.repo + "/" + branches[i] + "/SKILL.md";
      return fetchTimeout(raw, {}, 8000)
        .then(function (res) { return res && res.ok ? res.text() : null; })
        .then(function (txt) { var meta = txt ? parseSkillMeta(txt) : null; return meta || tryBranch(i + 1); })
        .catch(function () { return tryBranch(i + 1); });
    }
    function tryBranchFallback() {
      return findSkillMdPathsLocal(url).then(function (paths) {
        var chain = Promise.resolve(null);
        paths.forEach(function (p) {
          if (p === "SKILL.md") return;
          chain = chain.then(function (found) {
            if (found) return found;
            var sub = "https://raw.githubusercontent.com/" + pr.owner + "/" + pr.repo + "/" + branches[0] + "/" + p;
            return fetchTimeout(sub, {}, 8000)
              .then(function (res) { return res && res.ok ? res.text() : null; })
              .then(function (txt) { return txt ? parseSkillMeta(txt) : null; })
              .catch(function () { return null; });
          });
        });
        return chain;
      });
    }
    return tryBranch(0);
  }
  // Enrich one resource in place (icon + stars + skill meta). Resolves to changed[]. Never throws.
  // opts: { force, icon }  — force re-fetches all; icon forces real-icon fetch (for manual parse).
  function enrichResourceLocal(r, force, opts) {
    if (!r) return Promise.resolve({ changed: [], issues: [] });
    opts = opts || {};
    var jobs = [];
    var issues = [];
    var isSkill = r.type === "Skill" || /skill/i.test(r.url || "");
    // Real icon: only on explicit manual parse (opts.icon) or force, to keep add fast & offline-safe.
    if (r.url && (opts.icon || force)) {
      jobs.push(fetchIconLocal(r.url, r.type).then(function (dataUri) {
        if (dataUri && dataUri !== r.icon) { r.icon = dataUri; return "icon"; }
        return null;
      }));
    }
    if (parseOwnerRepo(r.url) && (force || r.stars == null)) {
      jobs.push(fetchStarsResult(r.url).then(function (o) {
        if (o.stars != null) {
          r.stars = o.stars; r.starsAt = nowIso();
          r.starsSource = o.source || "github"; // "github" = exact, "shields" = approximate
          return "stars";
        }
        if (o.reason === "ratelimit") issues.push({ kind: "ratelimit", resetAt: o.resetAt, title: r.title });
        else if (o.reason && o.reason !== "no-repo") issues.push({ kind: "stars-failed", title: r.title });
        return null;
      }));
    }
    if (isSkill && (force || !r.skillName)) {
      jobs.push(fetchSkillMeta(r.url).then(function (meta) {
        if (!meta) { issues.push({ kind: "skill-failed", title: r.title }); return null; }
        var derivedTitle = deriveFromUrl(r.url).title;
        var changed = [];
        if (meta.name && (force || !r.title || r.title === derivedTitle)) { r.title = meta.name; changed.push("title"); }
        if (meta.description && (force || !r.summary)) { r.summary = meta.description; changed.push("summary"); }
        if (meta.name) { r.skillName = meta.name; changed.push("skillName"); }
        r.metaAt = nowIso();
        return changed;
      }));
    }
    return Promise.all(jobs).then(function (groups) {
      var out = [];
      groups.forEach(function (g) { if (g) out = out.concat(g); });
      return { changed: out, issues: issues };
    }).catch(function () { return { changed: [], issues: [{ kind: "unexpected", title: r.title }] }; });
  }
  function nowIso() { return new Date().toISOString(); }
  function touch(r) { r.updatedAt = nowIso(); }
  // Human-readable summary of enrich failures (rate limit / network / skill).
  function describeIssues(issues) {
    if (!issues || !issues.length) return "";
    var rate = issues.filter(function (i) { return i.kind === "ratelimit"; });
    var other = issues.length - rate.length;
    var parts = [];
    if (rate.length) {
      var ra = rate[0].resetAt;
      var when = "";
      if (ra) { var d = new Date(ra); if (!isNaN(d.getTime())) when = "，约 " + d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) + " 重置"; }
      parts.push("GitHub 接口限流（" + rate.length + " 条" + when + "，已尽量用备用源取近似值）");
    }
    if (other) parts.push(other + " 条抓取失败（网络或仓库无对应信息）");
    return parts.join("；");
  }

  /* --- URL canonicalisation / derivation (mirrors lib.js) --- */
  function canonicalizeUrl(raw) {
    var s = String(raw || "").trim();
    var m = s.match(/https?:\/\/[^\s"'<>]+/);
    if (m) s = m[0];
    if (!/^https?:\/\//i.test(s)) s = "https://" + s;
    var u;
    try { u = new URL(s); } catch (e) { return s; }
    u.protocol = "https:"; u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    Array.from(u.searchParams.keys()).forEach(function (k) {
      if (/^(utm_|s$|t$|a$|ref|fbclid|gclid|si$|feature$)/i.test(k)) u.searchParams.delete(k);
    });
    if (u.hostname === "github.com") {
      var parts = u.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) { u.pathname = "/" + parts[0] + "/" + parts[1].replace(/\.git$/, ""); u.search = ""; }
    }
    if (["x.com", "twitter.com", "mobile.twitter.com"].indexOf(u.hostname) >= 0) {
      u.hostname = "x.com";
      u.pathname = u.pathname.replace(/\/(photo|video)\/\d+$/, "");
      u.search = "";
    }
    if (["v.douyin.com", "douyin.com", "xhslink.com", "xiaohongshu.com", "b23.tv"].indexOf(u.hostname) >= 0) u.search = "";
    if (u.hostname === "bilibili.com" || u.hostname.endsWith(".bilibili.com")) {
      u.hostname = "bilibili.com";
      if (!/^\/video\//.test(u.pathname)) u.search = "";
    }
    if (u.hostname === "mp.weixin.qq.com") {
      Array.from(u.searchParams.keys()).forEach(function (k) {
        if (["__biz", "mid", "idx", "sn"].indexOf(k) < 0) u.searchParams.delete(k);
      });
    }
    if (u.hostname === "zhihu.com" || u.hostname.endsWith(".zhihu.com")) u.search = "";
    if (u.hostname === "arxiv.org") {
      u.pathname = u.pathname.replace(/^\/pdf\//, "/abs/").replace(/\.pdf$/, "");
      u.search = "";
    }
    var out = u.toString();
    if (out.endsWith("/") && u.pathname !== "/") out = out.slice(0, -1);
    return out;
  }
  function deriveFromUrl(url) {
    var u;
    try { u = new URL(url); } catch (e) { return { title: url, type: "其他", source: "" }; }
    var parts = u.pathname.split("/").filter(Boolean);
    if (u.hostname === "github.com" && parts.length >= 2) {
      return { title: parts[1], type: /skill/i.test(parts[1]) ? "Skill" : "GitHub 仓库", source: "GitHub · " + parts[0] };
    }
    if (u.hostname === "x.com" || u.hostname === "twitter.com") {
      var handle = parts[0] || "";
      if (parts[1] === "status" && parts[2]) return { title: "@" + handle + " 的帖子", type: "推特", source: "推特 / X", tags: ["推特", handle] };
      return { title: "@" + handle, type: "推特", source: "推特 / X", tags: ["推特", handle] };
    }
    if (u.hostname === "arxiv.org" && parts.length >= 2) {
      return { title: "arXiv:" + parts[1], type: "论文", source: "arXiv", tags: ["论文"] };
    }
    var plat = platformForHost(u.hostname);
    if (plat) return { title: plat.name + "分享", type: plat.type, source: plat.name, tags: [plat.type] };
    return { title: u.hostname + (u.pathname !== "/" ? u.pathname : ""), type: "其他", source: u.hostname };
  }
  /* --- Chinese social share text (mirrors lib.js parseShareText) --- */
  var SHARE_PLATFORMS = [
    { type: "抖音", name: "抖音", hosts: ["v.douyin.com", "douyin.com"], keywords: /抖音/ },
    { type: "小红书", name: "小红书", hosts: ["xhslink.com", "xiaohongshu.com"], keywords: /小红书|RED/ },
    { type: "B站", name: "B站", hosts: ["b23.tv", "bilibili.com"], keywords: /哔哩哔哩|bilibili|B站/i },
    { type: "微信公众号", name: "微信公众号", hosts: ["mp.weixin.qq.com"], keywords: /微信公众号|公众号/ },
    { type: "知乎", name: "知乎", hosts: ["zhihu.com"], keywords: /知乎/ }
  ];
  function platformForHost(host) {
    var h = String(host || "").toLowerCase().replace(/^www\./, "");
    for (var i = 0; i < SHARE_PLATFORMS.length; i++) {
      var p = SHARE_PLATFORMS[i];
      for (var j = 0; j < p.hosts.length; j++) {
        if (h === p.hosts[j] || h.endsWith("." + p.hosts[j])) return p;
      }
    }
    return null;
  }
  function cleanShareCode(tok) {
    return String(tok || "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  }
  function extractShareCode(text, platform) {
    var explicit = text.match(/(?:分享)?口令[:：]?\s*([^\s，。；]+)/);
    if (explicit) return cleanShareCode(explicit[1]);
    var after = text.match(/(?:阅读文章|观看视频|查看作品|打开抖音|打开小红书|即可阅读|复制打开)[^A-Za-z0-9\u00C0-\u024F]*([A-Za-z0-9\u00C0-\u024F]{6,})/);
    if (after && platform.type === "抖音") {
      var tok = text.slice(text.indexOf(after[1])).match(/^[^\s，。；]+/);
      if (tok) return cleanShareCode(tok[0]);
    }
    var tokens = text.split(/\s+/).map(cleanShareCode).filter(function (t) {
      return t.length >= 8 && /[A-Za-z]/.test(t) && /\d/.test(t) &&
        !/https?|douyin|xhslink|b23|bilibili|zhihu|weixin/i.test(t);
    }).sort(function (a, b) { return b.length - a.length; });
    return tokens[0] || "";
  }
  function parseShareText(text) {
    var raw = String(text || "").trim();
    if (!raw) return null;
    var urls = (raw.match(/https?:\/\/[^\s"'<>【】]+/g) || [])
      .map(function (u) { return u.replace(/[，。；、）)】]+$/, ""); });
    var platform = null, url = "";
    for (var i = 0; i < urls.length; i++) {
      try {
        var p = platformForHost(new URL(urls[i]).hostname);
        if (p) { platform = p; url = canonicalizeUrl(urls[i]); break; }
      } catch (e) { /* ignore */ }
    }
    if (!platform) {
      for (var k = 0; k < SHARE_PLATFORMS.length; k++) {
        if (SHARE_PLATFORMS[k].keywords.test(raw) &&
            (/【[^】]+】/.test(raw) || /复制|长按|打开|分享/.test(raw))) {
          platform = SHARE_PLATFORMS[k]; break;
        }
      }
    }
    if (!platform) return null;
    if (!url && urls.length && platform.keywords.test(raw)) url = canonicalizeUrl(urls[0]);
    var title = "", author = "";
    var bracket = raw.match(/【([^】]+)】/);
    if (bracket) {
      var inner = bracket[1].trim();
      var am = inner.match(/^(.+?)(?:的作品|的视频|的笔记|发布的作品|发布的视频)$/);
      if (am) {
        author = am[1].trim();
        title = raw.slice(bracket.index + bracket[0].length)
          .replace(/https?:\/\/[^\s"'<>]+/g, " ").replace(/#[^\s#]+/g, " ")
          .replace(/(?:复制|长按)?打开(?:抖音|小红书|哔哩哔哩|B站|知乎)[^，。；]*/g, " ")
          .replace(/复制此链接.*$/, " ").replace(/长按复制.*$/, " ")
          .trim().replace(/\s+/g, " ").split(/[，。；]/)[0].trim();
      } else title = inner;
    }
    if (!title && url) title = deriveFromUrl(url).title;
    if (!title) title = platform.name + "分享";
    var hashtags = [];
    raw.replace(/#([^\s#，。；【】]+)/g, function (_, t) { hashtags.push(t); return _; });
    var tags = [platform.type].concat(hashtags.filter(function (t) { return t !== platform.type; }));
    var shareCode = extractShareCode(raw, platform);
    var dateFrag = (raw.match(/\d{1,2}\/\d{1,2}\s*:?\d{1,2}(?::\d{2})?\s*[ap]m/i) ||
      raw.match(/\d{1,2}月\d{1,2}日/) || [""])[0];
    var notes = [
      shareCode ? "分享口令：" + shareCode : "",
      author ? "作者：" + author : "",
      dateFrag ? "分享时间：" + dateFrag.replace(/\s+/g, " ") : "",
      "原文：" + raw
    ].filter(Boolean).join("\n");
    return {
      title: title, type: platform.type,
      source: author ? platform.name + " · " + author : platform.name,
      author: author, url: url, tags: tags, notes: notes, summary: "",
      shareCode: shareCode, status: "待评估", share: true
    };
  }
  function isDuplicateDraft(d) {
    return state.resources.some(function (r) {
      if (d.url && r.url && canonicalizeUrl(r.url) === d.url) return true;
      if (d.shareCode && r.shareCode === d.shareCode) return true;
      return false;
    });
  }
  function parsePaste(text) {
    var rawText = String(text || "");
    var lines = rawText.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    var whole = lines.length > 1 ? parseShareText(rawText) : null;
    var standalone = lines.filter(function (l) {
      return /^https?:\/\//.test(l) || /【[^】]+】/.test(l);
    }).length;
    var units = whole && standalone <= 1 ? [rawText.trim()] : lines;
    var seen = {};
    return units.map(function (line) {
      var draft = parseShareText(line);
      if (draft) {
        var key = draft.url || draft.shareCode || draft.type + "|" + draft.title;
        draft.raw = line;
        draft.duplicate = !!seen[key] || isDuplicateDraft(draft);
        seen[key] = true;
        return draft;
      }
      var m = line.match(/https?:\/\/[^\s"'<>]+/);
      if (!m) return { raw: line, url: "", title: line.slice(0, 80), type: "笔记", source: "", duplicate: false };
      var url = canonicalizeUrl(m[0]);
      var d = deriveFromUrl(url);
      var dup = !!seen[url] || state.resources.some(function (r) {
        return r.url && canonicalizeUrl(r.url) === url;
      });
      seen[url] = true;
      return { raw: line, url: url, title: d.title, type: d.type, source: d.source, tags: d.tags || [], duplicate: dup };
    });
  }

  /* --- search / filter / sort (mirrors lib.js) --- */
  function parseQuery(query) {
    var out = { terms: [], tag: "", type: "", status: "", collection: "", pinned: null };
    String(query || "").trim().split(/\s+/).filter(Boolean).forEach(function (tok) {
      var m = tok.match(/^(tag|type|status|collection|pinned)[:：](.+)$/i);
      if (!m) { out.terms.push(tok.toLowerCase()); return; }
      if (m[1].toLowerCase() === "pinned") out.pinned = /^(yes|true|1|是)$/i.test(m[2]);
      else out[m[1].toLowerCase()] = m[2];
    });
    return out;
  }
  function filtered() {
    var pq = parseQuery(filter.q);
    return state.resources.filter(function (r) {
      if (filter.collectionId !== undefined && r.collectionId !== filter.collectionId) return false;
      if (filter.pinnedOnly && !r.pinned) return false;
      if ((filter.type || pq.type) && r.type !== (filter.type || pq.type)) return false;
      if ((filter.status || pq.status) && r.status !== (filter.status || pq.status)) return false;
      if ((filter.tag || pq.tag) && (r.tags || []).indexOf(filter.tag || pq.tag) < 0) return false;
      if (pq.collection && collectionName(r.collectionId) !== pq.collection) return false;
      if (pq.pinned !== null && !!r.pinned !== pq.pinned) return false;
      if (!pq.terms.length) return true;
      var hay = [r.title, r.summary, r.scenario, r.source, r.url, r.type, r.status,
        r.shareCode || "", r.notes || "",
        collectionName(r.collectionId)].concat(r.tags || []).join(" ").toLowerCase();
      return pq.terms.every(function (t) { return hay.indexOf(t) >= 0; });
    });
  }
  function sorted(list) {
    var by = {
      recent: function (a, b) { return String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || b.id - a.id; },
      used: function (a, b) { return String(b.lastUsedAt || "").localeCompare(String(a.lastUsedAt || "")); },
      rating: function (a, b) { return (b.rating || 0) - (a.rating || 0); },
      useCount: function (a, b) { return (b.useCount || 0) - (a.useCount || 0); },
      title: function (a, b) { return String(a.title).localeCompare(String(b.title), "zh"); }
    }[ui.sort] || function () { return 0; };
    return list.slice().sort(function (a, b) {
      return ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || by(a, b);
    });
  }

  /* --- migrations --- */
  function backfillIcons(library, seed) {
    var byUrl = {}, byId = {}, n = 0;
    (seed.resources || []).forEach(function (r) {
      if (!r.icon) return;
      byUrl[canonicalizeUrl(r.url)] = r.icon;
      byId[r.id] = r.icon;
    });
    (library.resources || []).forEach(function (r) {
      if (r.icon) return;
      var icon = byUrl[canonicalizeUrl(r.url)] || byId[r.id];
      if (icon) { r.icon = icon; n++; }
    });
    return n;
  }
  function migrate(library) {
    var changed = 0;
    library.collections = (library.collections || []).filter(function (c) {
      var drop = c.name === "TKGR 课题" &&
        !library.resources.some(function (r) { return r.collectionId === c.id; });
      if (drop) changed++;
      return !drop;
    });
    library.resources.forEach(function (r) {
      if (r.pinned === undefined) { r.pinned = false; changed++; }
      if (r.useCount === undefined) r.useCount = 0;
      if (r.collectionId === undefined) r.collectionId = null;
      if (r.stage === undefined) r.stage = null;
      // v0.5.0: normalise rich-metadata fields and backfill offline brand icons
      if (r.prompt === undefined) r.prompt = "";
      if (r.stars === undefined) r.stars = null;
      if (r.starsAt === undefined) r.starsAt = null;
      if (r.skillName === undefined) r.skillName = "";
      if (r.metaAt === undefined) r.metaAt = null;
      if (!r.icon) { var bi = builtinIcon(r.url, r.type); if (bi) { r.icon = bi; changed++; } }
    });
    changed += migrateGraph(library);
    return changed;
  }

  /* --- stages + edges (mirrors lib.js) --- */
  function stageById(id) {
    return (state.stages || []).filter(function (x) { return x.id === id; })[0] || null;
  }
  function stageName(id) { var st = stageById(id); return st ? st.name : "未归类"; }
  function sortedStages() {
    return (state.stages || []).slice().sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
  }
  function inferStage(r) {
    var text = (r.tags || []).concat([r.title || "", r.summary || ""]).join(" ");
    var rules = [
      [/绘图|matplotlib|示意图|配图|矢量/, "数据绘图"],
      [/润色|降AIGC|投稿|审稿回复/, "润色投稿"],
      [/论文|成稿|写作|摘要|引言|最佳论文/, "论文写作"],
      [/科研方法|导师|文献|选题|调研/, "选题调研"],
      [/实验|训练|代码|复现|环境/, "实验实现"],
      [/方案|设计|方法/, "方案设计"]
    ];
    for (var i = 0; i < rules.length; i++) {
      if (rules[i][0].test(text)) {
        var st = (state.stages || []).filter(function (x) { return x.name === rules[i][1]; })[0];
        if (st) return st.id;
      }
    }
    return null;
  }
  function dedupeEdges(edges) {
    var seen = {};
    return edges.filter(function (e) {
      var key = e.kind === "replace"
        ? Math.min(e.from, e.to) + "|" + Math.max(e.from, e.to) + "|" + e.kind
        : e.from + "|" + e.to + "|" + e.kind;
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }
  function migrateGraph(library) {
    var changed = 0;
    var seed = window.__SEED__ || {};
    if (!Array.isArray(library.stages)) {
      library.stages = JSON.parse(JSON.stringify(seed.stages || []));
      changed++;
    }
    var stageIds = {};
    library.stages.forEach(function (st) { stageIds[st.id] = true; });
    var seedStageByUrl = {}, seedStageById = {};
    (seed.resources || []).forEach(function (r) {
      if (!r.stage) return;
      if (r.url) seedStageByUrl[canonicalizeUrl(r.url)] = r.stage;
      seedStageById[r.id] = r.stage;
    });
    var savedStages = state && state.stages;
    state = state || {};
    var prevStages = state.stages;
    state.stages = library.stages;
    library.resources.forEach(function (r) {
      if (r.stage && !stageIds[r.stage]) { r.stage = null; changed++; }
      if (!r.stage) {
        var fromSeed = (r.url && seedStageByUrl[canonicalizeUrl(r.url)]) || seedStageById[r.id];
        var inferred = (fromSeed && stageIds[fromSeed]) ? fromSeed : inferStage(r);
        if (inferred) { r.stage = inferred; changed++; }
      }
    });
    state.stages = prevStages;
    if (!Array.isArray(library.edges)) {
      var byUrl = {};
      library.resources.forEach(function (r) { if (r.url) byUrl[canonicalizeUrl(r.url)] = r.id; });
      var seedById = {};
      (seed.resources || []).forEach(function (r) { seedById[r.id] = r; });
      library.edges = [];
      (seed.edges || []).forEach(function (e) {
        function mapEnd(seedId) {
          var sr = seedById[seedId];
          if (sr && sr.url && byUrl[canonicalizeUrl(sr.url)] != null) return byUrl[canonicalizeUrl(sr.url)];
          return library.resources.some(function (r) { return r.id === seedId; }) ? seedId : null;
        }
        var from = mapEnd(e.from), to = mapEnd(e.to);
        if (from != null && to != null && from !== to) {
          library.edges.push({ id: "e" + (library.edges.length + 1), from: from, to: to, kind: e.kind, label: e.label || "" });
        }
      });
      library.edges = dedupeEdges(library.edges);
      changed++;
    } else {
      var ids = {};
      library.resources.forEach(function (r) { ids[r.id] = true; });
      var before = library.edges.length;
      library.edges = dedupeEdges(library.edges.filter(function (e) {
        return ids[e.from] && ids[e.to] && e.from !== e.to && EDGE_KINDS[e.kind];
      }));
      if (library.edges.length !== before) changed++;
    }
    return changed;
  }
  function createStage(name, color) {
    name = String(name || "").trim();
    if (!name) return { error: "环节名不能为空" };
    if ((state.stages || []).some(function (x) { return x.name === name; })) return { error: "已有同名环节" };
    var st = {
      id: "stage-" + Date.now().toString(36) + "-" + ((state.stages || []).length + 1),
      name: name,
      order: (state.stages || []).reduce(function (mx, x) { return Math.max(mx, x.order == null ? -1 : x.order); }, -1) + 1,
      color: color || COLORS[(state.stages || []).length % COLORS.length]
    };
    state.stages = (state.stages || []).concat([st]);
    return { stage: st };
  }
  function deleteStage(id) {
    var st = stageById(id);
    if (!st) return { error: "找不到该环节" };
    var moved = 0;
    state.resources.forEach(function (r) { if (r.stage === id) { r.stage = null; moved++; } });
    state.stages = state.stages.filter(function (x) { return x.id !== id; });
    sortedStages().forEach(function (x, i) { x.order = i; });
    return { name: st.name, moved: moved };
  }
  function moveStage(id, dir) {
    var list = sortedStages();
    var i = list.findIndex(function (x) { return x.id === id; });
    var j = dir === "left" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= list.length) return false;
    var tmp = list[i]; list[i] = list[j]; list[j] = tmp;
    list.forEach(function (x, k) { x.order = k; });
    state.stages = list;
    return true;
  }
  function addEdge(fromId, toId, kind, label) {
    if (!EDGE_KINDS[kind]) return { error: "关系类型不对" };
    if (fromId === toId) return { error: "不能和自己建关系" };
    state.edges = state.edges || [];
    var dup = state.edges.some(function (e) {
      return e.kind === kind && ((e.from === fromId && e.to === toId) ||
        (kind === "replace" && e.from === toId && e.to === fromId));
    });
    if (dup) return { error: "已有同样的关系" };
    var edge = { id: "e" + Date.now().toString(36) + "-" + (state.edges.length + 1),
      from: fromId, to: toId, kind: kind, label: String(label || "") };
    state.edges.push(edge);
    return { edge: edge };
  }
  function stageOptions(selected, includeUncat) {
    var html = includeUncat
      ? '<option value=""' + (selected == null ? " selected" : "") + ">未归类</option>" : "";
    return html + sortedStages().map(function (st) {
      return '<option value="' + esc(st.id) + '"' + (st.id === selected ? " selected" : "") + ">" + esc(st.name) + "</option>";
    }).join("");
  }

  /* --- collection ops --- */
  function createCollection(name, description, color, icon) {
    name = String(name || "").trim();
    if (!name) return { error: "集合名不能为空" };
    if (state.collections.some(function (c) { return c.name === name; })) return { error: "已有同名集合" };
    var id = state.collections.reduce(function (mx, c) { return Math.max(mx, c.id || 0); }, 0) + 1;
    var c = { id: id, name: name, description: String(description || ""),
      color: color || COLORS[state.collections.length % COLORS.length], icon: icon || "" };
    state.collections.push(c);
    return { collection: c };
  }
  function deleteCollection(id) {
    var c = collectionById(id);
    if (!c) return { error: "找不到该集合" };
    var rest = state.collections.filter(function (x) { return x.id !== id; });
    var target = rest.filter(function (x) { return x.name.indexOf("收件箱") >= 0; })[0] || null;
    var moved = 0;
    state.resources.forEach(function (r) {
      if (r.collectionId === id) { r.collectionId = target ? target.id : null; moved++; }
    });
    state.collections = rest;
    if (filter.collectionId === id) filter.collectionId = undefined;
    return { movedTo: target ? target.name : "未分类", moved: moved, name: c.name };
  }
  function moveCollection(id, dir) {
    var i = state.collections.findIndex(function (c) { return c.id === id; });
    var j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= state.collections.length) return false;
    var tmp = state.collections[i];
    state.collections[i] = state.collections[j];
    state.collections[j] = tmp;
    return true;
  }
  function collectionOptions(selected, includeUncat) {
    var html = includeUncat
      ? '<option value=""' + (selected == null ? " selected" : "") + ">未分类</option>" : "";
    return html + state.collections.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === selected ? " selected" : "") + ">" + esc(c.name) + "</option>";
    }).join("");
  }

  /* --- persistence --- */
  function scheduleSave() {
    $("save-state").textContent = "未保存…";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 1200);
  }
  function saveNow() {
    if (typeof magpie === "undefined" || !magpie.options) {
      $("save-state").textContent = "预览模式（未连接 magpie）";
      return;
    }
    magpie.options.set({ library: state, ui: ui }).then(function () {
      $("save-state").textContent = "已保存";
    }).catch(function () {
      $("save-state").textContent = "保存失败，稍后重试";
      saveTimer = setTimeout(saveNow, 2000);
    });
  }

  /* --- rendering --- */
  function render() {
    $("counts").textContent = state.resources.length + " 条资源 · " + state.collections.length +
      " 个集合 · " + (state.edges || []).length + " 条关系";
    $("mode-library").classList.toggle("on", ui.mode !== "topo");
    $("mode-topo").classList.toggle("on", ui.mode === "topo");
    document.querySelector(".layout").hidden = ui.mode === "topo";
    $("topo").hidden = ui.mode !== "topo";
    $("batch-btn").hidden = ui.mode === "topo";
    $("type-filter").hidden = ui.mode === "topo";
    $("sort").hidden = ui.mode === "topo";
    document.querySelector(".view-toggle").hidden = ui.mode === "topo";
    $("stats-strip").hidden = ui.mode === "topo";
    $("tag-row").hidden = ui.mode === "topo";
    var stageSel = $("add-stage");
    if (stageSel) {
      var prevStage = stageSel.value;
      stageSel.innerHTML = stageOptions(prevStage || null, true);
      if (prevStage) stageSel.value = prevStage;
    }
    if (ui.mode === "topo") { renderTopo(); return; }
    (function () {
      var sel = $("type-filter"), prevType = sel.value;
      var types = RESOURCE_TYPES.slice();
      state.resources.forEach(function (r) { if (r.type && types.indexOf(r.type) < 0) types.push(r.type); });
      sel.innerHTML = '<option value="">全部类型</option>' + types.map(function (t) {
        return "<option" + (t === prevType ? " selected" : "") + ">" + esc(t) + "</option>";
      }).join("");
      sel.value = prevType;
    })();
    renderRail(); renderStats(); renderTags(); renderList();
    var addSel = $("add-collection");
    var prev = addSel.value;
    addSel.innerHTML = collectionOptions(prev === "" ? null : Number(prev), true);
    if (prev) addSel.value = prev;
    $("batch-collection").innerHTML = collectionOptions(null, true);
    $("view-card").classList.toggle("on", ui.view === "card");
    $("view-list").classList.toggle("on", ui.view === "list");
    if ($("sort").value !== ui.sort) $("sort").value = ui.sort;
    if (!$("manage-panel").hidden) renderManage();
    renderBatchBar();
  }
  function renderRail() {
    var uncat = state.resources.filter(function (r) { return r.collectionId == null; }).length;
    var pinned = state.resources.filter(function (r) { return r.pinned; }).length;
    var html = ['<button type="button" class="rail-item' +
      (filter.collectionId === undefined && !filter.pinnedOnly ? " on" : "") +
      '" data-col="all"><span>全部</span><span class="n">' + state.resources.length + "</span></button>"];
    if (pinned) {
      html.push('<button type="button" class="rail-item' + (filter.pinnedOnly ? " on" : "") +
        '" data-col="pinned"><span>📌 置顶</span><span class="n">' + pinned + "</span></button>");
    }
    state.collections.forEach(function (c) {
      var n = state.resources.filter(function (r) { return r.collectionId === c.id; }).length;
      html.push('<button type="button" class="rail-item' + (filter.collectionId === c.id ? " on" : "") +
        '" data-col="' + c.id + '"><span class="dot" style="background:' + esc(c.color || "#7a7468") + '"></span>' +
        "<span>" + (c.icon ? esc(c.icon) + " " : "") + esc(c.name) + '</span><span class="n">' + n + "</span></button>");
    });
    if (uncat) {
      html.push('<button type="button" class="rail-item' + (filter.collectionId === null ? " on" : "") +
        '" data-col="uncat"><span class="dot dot-empty"></span><span>未分类</span><span class="n">' + uncat + "</span></button>");
    }
    if (!state.collections.length) {
      html.push('<button type="button" class="rail-item rail-cta" id="rail-new-col"><span>＋ 新建第一个集合</span></button>');
    }
    $("collections").innerHTML = html.join("");
    Array.from($("collections").querySelectorAll(".rail-item[data-col]")).forEach(function (b) {
      b.addEventListener("click", function () {
        filter.pinnedOnly = b.dataset.col === "pinned";
        filter.collectionId = b.dataset.col === "all" || b.dataset.col === "pinned" ? undefined
          : b.dataset.col === "uncat" ? null : Number(b.dataset.col);
        render();
      });
    });
    var cta = $("rail-new-col");
    if (cta) cta.addEventListener("click", function () {
      $("manage-panel").hidden = false; renderManage();
      $("new-col-name").focus();
    });
    var sel = collectionById(filter.collectionId);
    var desc = $("collection-desc");
    if (sel && sel.description) { desc.textContent = sel.name + " — " + sel.description; desc.hidden = false; }
    else desc.hidden = true;
  }
  function renderStats() {
    var byStatus = {};
    state.resources.forEach(function (r) { byStatus[r.status] = (byStatus[r.status] || 0) + 1; });
    var recent = state.resources.slice().sort(function (a, b) {
      return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
    })[0];
    var chips = STATUSES.filter(function (s) { return byStatus[s]; }).map(function (s) {
      return '<button type="button" class="chip' + (filter.status === s ? " on" : "") +
        '" data-status="' + esc(s) + '">' + esc(s) + " " + byStatus[s] + "</button>";
    });
    if (recent) chips.push('<span class="stats-note">最近添加：' + esc(recent.title) + "</span>");
    $("stats-strip").innerHTML = chips.join("");
    Array.from($("stats-strip").querySelectorAll("[data-status]")).forEach(function (b) {
      b.addEventListener("click", function () {
        filter.status = filter.status === b.dataset.status ? "" : b.dataset.status;
        render();
      });
    });
  }
  function renderTags() {
    var counts = {};
    state.resources.forEach(function (r) {
      (r.tags || []).forEach(function (t) { counts[t] = (counts[t] || 0) + 1; });
    });
    var top = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; }).slice(0, 14);
    $("tag-row").innerHTML = top.map(function (t) {
      return '<button type="button" class="chip chip-tag' + (filter.tag === t ? " on" : "") +
        '" data-tag="' + esc(t) + '">#' + esc(t) + " " + counts[t] + "</button>";
    }).join("");
    Array.from($("tag-row").querySelectorAll("[data-tag]")).forEach(function (b) {
      b.addEventListener("click", function () {
        filter.tag = filter.tag === b.dataset.tag ? "" : b.dataset.tag;
        render();
      });
    });
  }
  function cardHtml(r) {
    var check = batch.on
      ? '<span class="check' + (batch.selected[r.id] ? " on" : "") + '" aria-hidden="true">' +
        (batch.selected[r.id] ? "✓" : "") + "</span>" : "";
    var pin = r.pinned ? '<span class="pin" title="已置顶">📌</span>' : "";
    var meta = esc(r.type) + (r.source ? " · " + esc(r.source) : "") + " · " + esc(collectionName(r.collectionId)) +
      (r.stars != null ? " · ★ " + (r.stars >= 1000 ? (r.stars / 1000).toFixed(1).replace(/\.0$/, "") + "k" : r.stars) : "") +
      (r.useCount ? " · 用过 " + r.useCount + " 次" : "");
    var tags = (r.tags || []).length
      ? '<span class="tags">' + r.tags.map(function (t) { return '<span class="tag">' + esc(t) + "</span>"; }).join("") + "</span>" : "";
    var foot = '<span class="card-foot">' + stars(r.rating || 0) +
      '<span class="status s-' + esc(r.status || "") + '">' + esc(r.status || "") + "</span></span>";
    if (ui.view === "list") {
      return '<button type="button" class="row-item" data-id="' + r.id + '">' + check + iconHtml(r, "icon-sm") +
        '<span class="row-main"><span class="card-title">' + pin + esc(r.title) + "</span>" +
        '<span class="card-meta" style="display:block">' + meta + "</span></span>" + tags + foot + "</button>";
    }
    return '<button type="button" class="card" data-id="' + r.id + '">' + check +
      '<span class="card-head">' + iconHtml(r) +
      '<span class="card-head-text"><span class="card-title">' + pin + esc(r.title) + "</span>" +
      '<span class="card-meta" style="display:block">' + meta + "</span></span></span>" +
      (r.summary ? '<span class="card-summary">' + esc(r.summary) + "</span>" : "") +
      tags + foot + "</button>";
  }
  function renderList() {
    var hits = sorted(filtered());
    var list = $("list");
    list.className = ui.view === "list" ? "rows" : "grid";
    list.innerHTML = hits.map(cardHtml).join("");
    var empty = $("empty");
    if (!hits.length) {
      empty.hidden = false;
      if (!state.resources.length) {
        empty.innerHTML = "资源库还是空的。<br><button type=\"button\" class=\"primary\" id=\"empty-add\">添加第一条资源</button>";
        $("empty-add").addEventListener("click", function () { $("add-panel").hidden = false; $("add-text").focus(); });
      } else {
        empty.innerHTML = "没有符合条件的资源。<br><button type=\"button\" id=\"empty-clear\">清除全部筛选</button>";
        $("empty-clear").addEventListener("click", clearFilters);
      }
    } else empty.hidden = true;
    Array.from(list.querySelectorAll("[data-id]")).forEach(function (b) {
      b.addEventListener("click", function () {
        var id = Number(b.dataset.id);
        if (batch.on) {
          if (batch.selected[id]) delete batch.selected[id]; else batch.selected[id] = true;
          render();
        } else openDetail(id);
      });
    });
  }
  function clearFilters() {
    filter = { q: "", collectionId: undefined, type: "", status: "", tag: "", pinnedOnly: false };
    $("search").value = ""; $("type-filter").value = "";
    $("search-clear").hidden = true;
    render();
  }
  function renderBatchBar() {
    var n = Object.keys(batch.selected).length;
    $("batch-bar").hidden = !batch.on;
    $("batch-count").textContent = "已选 " + n + " 条";
    $("batch-btn").textContent = batch.on ? "退出多选" : "多选";
  }

  /* --- manage collections --- */
  function swatchesHtml(current, cls) {
    return COLORS.map(function (c) {
      return '<button type="button" class="swatch' + (c === current ? " on" : "") + " " + (cls || "") +
        '" data-color="' + c + '" style="background:' + c + '" aria-label="颜色 ' + c + '"></button>';
    }).join("");
  }
  function renderManage() {
    $("new-col-colors").innerHTML = swatchesHtml(newColColor, "new-swatch");
    Array.from($("new-col-colors").querySelectorAll(".swatch")).forEach(function (b) {
      b.addEventListener("click", function () { newColColor = b.dataset.color; renderManage(); });
    });
    if (!state.collections.length) {
      $("manage-list").innerHTML = '<p class="hint">还没有集合。在下方新建，或直接把资源放在「未分类」。</p>';
      return;
    }
    $("manage-list").innerHTML = state.collections.map(function (c, i) {
      var n = state.resources.filter(function (r) { return r.collectionId === c.id; }).length;
      return '<div class="manage-row" data-id="' + c.id + '">' +
        '<span class="dot" style="background:' + esc(c.color || "#7a7468") + '"></span>' +
        '<input class="m-icon" type="text" maxlength="4" value="' + esc(c.icon || "") + '" placeholder="图标" aria-label="集合图标">' +
        '<input class="m-name" type="text" value="' + esc(c.name) + '" aria-label="集合名">' +
        '<input class="m-desc" type="text" value="' + esc(c.description || "") + '" placeholder="描述" aria-label="集合描述">' +
        '<span class="swatches">' + swatchesHtml(c.color, "m-swatch") + "</span>" +
        '<span class="ops"><span class="cnt">' + n + ' 条</span>' +
        '<button type="button" class="m-up" ' + (i === 0 ? "disabled" : "") + ' aria-label="上移">↑</button>' +
        '<button type="button" class="m-down" ' + (i === state.collections.length - 1 ? "disabled" : "") + ' aria-label="下移">↓</button>' +
        '<button type="button" class="m-del danger">删除</button></span></div>';
    }).join("");
    Array.from($("manage-list").querySelectorAll(".manage-row")).forEach(function (row) {
      var id = Number(row.dataset.id);
      row.querySelector(".m-name").addEventListener("change", function (e) {
        var name = e.target.value.trim();
        var c = collectionById(id);
        if (!name) { $("manage-notice").textContent = "集合名不能为空"; e.target.value = c.name; return; }
        if (state.collections.some(function (x) { return x.id !== id && x.name === name; })) {
          $("manage-notice").textContent = "已有同名集合"; e.target.value = c.name; return;
        }
        c.name = name; $("manage-notice").textContent = "";
        scheduleSave(); render();
      });
      row.querySelector(".m-desc").addEventListener("change", function (e) {
        collectionById(id).description = e.target.value;
        scheduleSave(); render();
      });
      row.querySelector(".m-icon").addEventListener("change", function (e) {
        collectionById(id).icon = e.target.value.trim();
        scheduleSave(); render();
      });
      Array.from(row.querySelectorAll(".m-swatch")).forEach(function (b) {
        b.addEventListener("click", function () {
          collectionById(id).color = b.dataset.color;
          scheduleSave(); render();
        });
      });
      row.querySelector(".m-up").addEventListener("click", function () {
        if (moveCollection(id, "up")) { scheduleSave(); render(); }
      });
      row.querySelector(".m-down").addEventListener("click", function () {
        if (moveCollection(id, "down")) { scheduleSave(); render(); }
      });
      row.querySelector(".m-del").addEventListener("click", function () {
        var c = collectionById(id);
        var n = state.resources.filter(function (r) { return r.collectionId === id; }).length;
        var rest = state.collections.filter(function (x) { return x.id !== id; });
        var target = rest.filter(function (x) { return x.name.indexOf("收件箱") >= 0; })[0];
        var where = target ? "移到「" + target.name + "」" : "变为「未分类」";
        if (!confirm("删除集合「" + c.name + "」？" + (n ? "其中 " + n + " 条资源会" + where + "，不会删除资源。" : ""))) return;
        var res = deleteCollection(id);
        if (res.error) { $("manage-notice").textContent = res.error; return; }
        $("manage-notice").textContent = "";
        scheduleSave(); render();
        toast("已删除「" + res.name + "」" + (res.moved ? "，" + res.moved + " 条" + (res.movedTo === "未分类" ? "变为未分类" : "移到「" + res.movedTo + "」") : ""));
      });
    });
  }

  function copyText(text, btn) {
    function done() { toast("已复制"); if (btn) { var o = btn.textContent; btn.textContent = "已复制"; setTimeout(function () { btn.textContent = o; }, 1500); } }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else fallback();
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); done(); }
      catch (e) { toast("复制失败，请手动选中文本复制"); }
      ta.remove();
    }
  }

  /* --- detail drawer (edit everything) --- */
  function closeDetail() {
    $("detail").classList.remove("show");
    $("backdrop").classList.remove("show");
    setTimeout(function () { $("detail").hidden = true; $("backdrop").hidden = true; }, 180);
  }
  function deleteWithUndo(ids) {
    var removed = [];
    state.resources = state.resources.filter(function (r, i) {
      if (ids.indexOf(r.id) >= 0) { removed.push({ index: i, resource: r }); return false; }
      return true;
    });
    var removedEdges = (state.edges || []).filter(function (e) {
      return ids.indexOf(e.from) >= 0 || ids.indexOf(e.to) >= 0;
    });
    state.edges = (state.edges || []).filter(function (e) {
      return ids.indexOf(e.from) < 0 && ids.indexOf(e.to) < 0;
    });
    scheduleSave(); render();
    toast("已删除 " + removed.length + " 条" +
      (removedEdges.length ? "（含 " + removedEdges.length + " 条关系）" : ""), function () {
      removed.sort(function (a, b) { return a.index - b.index; }).forEach(function (x) {
        state.resources.splice(Math.min(x.index, state.resources.length), 0, x.resource);
      });
      state.edges = dedupeEdges((state.edges || []).concat(removedEdges));
      scheduleSave(); render(); toast("已恢复");
    });
  }
  function relationsHtml(r) {
    var edges = (state.edges || []).filter(function (e) { return e.from === r.id || e.to === r.id; });
    function titleOf(id) {
      var x = state.resources.filter(function (y) { return y.id === id; })[0];
      return x ? x.title : "#" + id;
    }
    var rows = edges.map(function (e) {
      var out = e.from === r.id;
      var arrow = e.kind === "replace" ? "⇄" : out ? "→" : "←";
      var other = out ? e.to : e.from;
      return '<div class="rel-row"><span class="rel-kind k-' + e.kind + '">' + EDGE_KINDS[e.kind] + "</span>" +
        "<span>" + arrow + " " + esc(titleOf(other)) +
        (e.label ? ' <span class="card-meta">' + esc(e.label) + "</span>" : "") + "</span>" +
        '<button type="button" class="rel-del" data-edge="' + esc(e.id) + '" aria-label="删除关系">✕</button></div>';
    }).join("");
    var others = state.resources.filter(function (x) { return x.id !== r.id; });
    return '<div class="field"><div class="k">关系（拓扑图）</div>' +
      (rows || '<div class="hint">还没有关系。在拓扑图里点「添加关系」，或在下方添加。</div>') +
      '<div class="rel-add">' +
        '<select id="d-rel-kind">' + Object.keys(EDGE_KINDS).map(function (k) {
          return '<option value="' + k + '">' + EDGE_KINDS[k] + "</option>";
        }).join("") + "</select>" +
        '<select id="d-rel-target">' + others.map(function (x) {
          return '<option value="' + x.id + '">' + esc(x.title) + "</option>";
        }).join("") + "</select>" +
        '<input id="d-rel-label" type="text" placeholder="标签（可选）">' +
        '<button type="button" id="d-rel-add">添加</button>' +
      "</div></div>";
  }
  function openDetail(id) {
    var r = state.resources.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    var statuses = STATUSES.slice();
    if (statuses.indexOf(r.status) < 0 && r.status) statuses.unshift(r.status);
    function field(k, v) { return '<div class="field"><div class="k">' + k + '</div><div class="v">' + v + "</div></div>"; }
    function input(idAttr, val, ph) {
      return '<input id="' + idAttr + '" type="text" value="' + esc(val || "") + '" placeholder="' + esc(ph || "") + '">';
    }
    $("detail-body").innerHTML =
      iconHtml(r) +
      (r.icon ? "" : '<div class="icon-hint">暂无图标 — 让 agent 跑 enrich 补上</div>') +
      "<h2>" + (r.pinned ? "📌 " : "") + esc(r.title) + "</h2>" +
      '<div class="card-meta">' + esc(r.type) + (r.source ? " · " + esc(r.source) : "") +
        (r.skillName && r.skillName !== r.title ? " · Skill: " + esc(r.skillName) : "") +
        (r.stars != null ? " · ★ " + starBadgeNum(r.stars) + " GitHub stars" : "") +
        (r.useCount ? " · 用过 " + r.useCount + " 次" : "") +
        (r.lastUsedAt ? " · 最近使用 " + esc(r.lastUsedAt.slice(0, 10)) : "") + "</div>" +
      '<div class="row detail-actions">' +
        (r.url ? '<a class="btn-link" href="' + esc(r.url) + '" target="_blank" rel="noopener noreferrer">打开链接</a>' +
          '<button type="button" id="d-copy-url">复制链接</button>' : "") +
        (r.shareCode ? '<button type="button" id="d-copy-code">复制口令</button>' : "") +
        (r.prompt ? '<button type="button" id="d-copy-prompt" class="accent">复制提示词</button>' : "") +
        (r.url ? '<button type="button" id="d-reparse" title="重新抓取图标 / star / Skill 描述">重新解析</button>' : "") +
        '<button type="button" id="d-use">标记已使用</button>' +
        '<button type="button" id="d-pin">' + (r.pinned ? "取消置顶" : "置顶") + "</button>" +
        '<button type="button" id="d-dup">复制一条</button>' +
      "</div>" +
      field("标题", input("d-title", r.title)) +
      field("链接（改动后自动重抓图标 / star / Skill 信息）", input("d-url", r.url, "https://…")) +
      '<div class="grid2">' +
        '<div class="field"><div class="k">类型</div><select id="d-type">' +
          RESOURCE_TYPES.concat([r.type]).filter(function (t, i, a) { return t && a.indexOf(t) === i; })
            .map(function (t) {
            return "<option" + (t === r.type ? " selected" : "") + ">" + t + "</option>";
          }).join("") + "</select></div>" +
        '<div class="field"><div class="k">集合</div><select id="d-collection">' +
          collectionOptions(r.collectionId, true) + "</select></div>" +
      "</div>" +
      '<div class="field"><div class="k">科研环节（拓扑图泳道）</div><select id="d-stage">' +
        stageOptions(r.stage, true) + "</select></div>" +
      relationsHtml(r) +
      '<div class="grid2">' +
        '<div class="field"><div class="k">状态</div><select id="d-status">' +
          statuses.map(function (s) { return "<option" + (s === r.status ? " selected" : "") + ">" + esc(s) + "</option>"; }).join("") +
        "</select></div>" +
        '<div class="field"><div class="k">评分</div><select id="d-rating">' +
          [5, 4, 3, 2, 1].map(function (n) {
            return '<option value="' + n + '"' + (n === r.rating ? " selected" : "") + ">" + "★".repeat(n) + " " + n + "</option>";
          }).join("") + "</select></div>" +
      "</div>" +
      field("来源", input("d-source", r.source)) +
      (r.shareCode || r.type === "抖音" || r.type === "小红书"
        ? field("分享口令（复制后打开对应 App 粘贴）", input("d-sharecode", r.shareCode)) : "") +
      field("标签（逗号分隔）", input("d-tags", (r.tags || []).join(", "))) +
      field("一句话用途", '<textarea id="d-summary" rows="3">' + esc(r.summary || "") + "</textarea>") +
      ((r.type === "提示词" || r.prompt)
        ? field("提示词正文（可一键复制）", '<textarea id="d-prompt" rows="8" class="prompt-area">' + esc(r.prompt || "") + "</textarea>")
        : "") +
      field("使用场景", input("d-scenario", r.scenario)) +
      field("安装 / 使用命令",
        '<textarea id="d-command" rows="2" placeholder="git clone …">' + esc(r.command || "") + "</textarea>" +
        (r.command ? '<div class="row"><button type="button" id="d-copy-cmd">复制命令</button></div>' : "")) +
      field("备注", '<textarea id="d-notes" rows="4" placeholder="评估结论、使用心得…">' + esc(r.notes || "") + "</textarea>") +
      '<div class="field"><div class="row"><button type="button" class="danger" id="d-delete">删除这条</button></div></div>';
    $("detail").hidden = false;
    $("backdrop").hidden = false;
    requestAnimationFrame(function () {
      $("detail").classList.add("show");
      $("backdrop").classList.add("show");
    });

    function bind(idAttr, fn) { var el = $(idAttr); if (el) el.addEventListener("change", function (e) { fn(e.target.value); touch(r); scheduleSave(); render(); }); }
    bind("d-title", function (v) { r.title = v.trim() || r.title; });
    bind("d-url", function (v) {
      var nu = v.trim() ? canonicalizeUrl(v) : "";
      if (nu !== r.url) {
        r.url = nu; r.icon = ""; fillIcon(r);
        toast("链接已更新，正在抓取 star / Skill 信息…");
        enrichResourceLocal(r, true).then(function (out) {
          if (out.changed.length) { render(); scheduleSave(); }
          var why = describeIssues(out.issues);
          toast(out.changed.length ? "已补全：" + out.changed.join("、") + (why ? "；" + why : "") : (why || "未获取到新信息"));
        });
      }
    });
    bind("d-type", function (v) { r.type = v; });
    bind("d-source", function (v) { r.source = v; });
    bind("d-sharecode", function (v) { r.shareCode = v.trim(); });
    bind("d-tags", function (v) { r.tags = v.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean); });
    bind("d-summary", function (v) { r.summary = v; });
    bind("d-prompt", function (v) { r.prompt = v; });
    bind("d-scenario", function (v) { r.scenario = v; });
    bind("d-command", function (v) { r.command = v; });
    bind("d-notes", function (v) { r.notes = v; });
    $("d-collection").addEventListener("change", function (e) {
      r.collectionId = e.target.value === "" ? null : Number(e.target.value);
      touch(r); scheduleSave(); render();
      toast("已移到「" + collectionName(r.collectionId) + "」");
    });
    $("d-status").addEventListener("change", function (e) { r.status = e.target.value; touch(r); scheduleSave(); render(); });
    $("d-stage").addEventListener("change", function (e) {
      r.stage = e.target.value || null;
      touch(r); scheduleSave(); render();
      toast("已移到环节「" + stageName(r.stage) + "」");
    });
    Array.from($("detail-body").querySelectorAll(".rel-del")).forEach(function (b) {
      b.addEventListener("click", function () {
        state.edges = (state.edges || []).filter(function (e) { return e.id !== b.dataset.edge; });
        scheduleSave(); render(); openDetail(r.id); toast("已删除关系");
      });
    });
    var relAdd = $("d-rel-add");
    if (relAdd) relAdd.addEventListener("click", function () {
      var res = addEdge(r.id, Number($("d-rel-target").value), $("d-rel-kind").value, $("d-rel-label").value.trim());
      if (res.error) { toast(res.error); return; }
      scheduleSave(); render(); openDetail(r.id); toast("已添加关系");
    });
    $("d-rating").addEventListener("change", function (e) { r.rating = Number(e.target.value); touch(r); scheduleSave(); render(); });
    var cu = $("d-copy-url"); if (cu) cu.addEventListener("click", function () { copyText(r.url, cu); });
    var ccode = $("d-copy-code"); if (ccode) ccode.addEventListener("click", function () { copyText(r.shareCode, ccode); });
    var cpr = $("d-copy-prompt"); if (cpr) cpr.addEventListener("click", function () { copyText(r.prompt, cpr); });
    var cc = $("d-copy-cmd"); if (cc) cc.addEventListener("click", function () { copyText(r.command, cc); });
    var dre = $("d-reparse"); if (dre) dre.addEventListener("click", function () {
      dre.disabled = true; dre.textContent = "解析中…";
      toast("正在重新解析这条资源的元信息…");
      enrichResourceLocal(r, true, { icon: true }).then(function (out) {
        dre.disabled = false; dre.textContent = "重新解析";
        var why = describeIssues(out.issues);
        if (out.changed.length) { touch(r); render(); scheduleSave(); toast("已补全：" + out.changed.join("、") + (why ? "；" + why : "")); openDetail(r.id); }
        else toast(why || "未发现新元信息（该资源可能无 GitHub/Skill 信息）");
      });
    });
    $("d-use").addEventListener("click", function () {
      r.useCount = (r.useCount || 0) + 1;
      r.lastUsedAt = nowIso();
      if (r.status === "待评估") r.status = "在用";
      touch(r); scheduleSave(); render(); openDetail(r.id);
      toast("已标记使用（共 " + r.useCount + " 次）");
    });
    $("d-pin").addEventListener("click", function () {
      r.pinned = !r.pinned; touch(r); scheduleSave(); render(); openDetail(r.id);
    });
    $("d-dup").addEventListener("click", function () {
      var copy = JSON.parse(JSON.stringify(r));
      copy.id = state.resources.reduce(function (mx, x) { return Math.max(mx, x.id || 0); }, 0) + 1;
      copy.title = r.title + "（副本）";
      copy.createdAt = nowIso(); copy.updatedAt = copy.createdAt;
      state.resources.unshift(copy);
      scheduleSave(); render(); openDetail(copy.id); toast("已复制一条");
    });
    $("d-delete").addEventListener("click", function () {
      closeDetail();
      deleteWithUndo([r.id]);
    });
  }

  /* --- add (multi-line paste + preview) --- */
  function renderAddPreview(entries) {
    if (!entries.length) { $("add-preview").innerHTML = ""; return; }
    $("add-preview").innerHTML = '<div class="preview">' + entries.map(function (e, i) {
      return '<label class="preview-row"><input type="checkbox" data-i="' + i + '"' +
        (e.duplicate ? " disabled" : " checked") + ">" +
        "<span><strong>" + esc(e.title) + "</strong> " +
        (e.share ? '<span class="share-badge">' + esc(e.type) + "</span> " : "") +
        '<span class="card-meta">' + esc(e.type) +
        (e.source && e.source !== e.type ? " · " + esc(e.source) : "") + (e.url ? " · " + esc(e.url) : "") +
        (e.shareCode ? " · 口令 " + esc(e.shareCode) : "") + "</span>" +
        (e.share && !e.url ? ' <span class="dup">无链接，靠口令打开</span>' : "") +
        (e.duplicate ? ' <span class="dup">已在库中</span>' : "") + "</span></label>";
    }).join("") + "</div>";
  }
  function submitAdd() {
    var typeSel = $("add-type") ? $("add-type").value : "";
    var entries;
    if (typeSel === "提示词") {
      // Prompt mode: the whole textarea is one prompt resource (not URL parsing).
      var body = $("add-prompt").value.trim();
      if (!body) { $("add-notice").textContent = "先填写提示词正文。"; return; }
      var firstLine = body.split(/\r?\n/)[0].trim().slice(0, 80) || "未命名提示词";
      entries = [{ raw: body, url: "", title: firstLine, type: "提示词", source: "", prompt: body, tags: [] }];
    } else {
      entries = parsePaste($("add-text").value);
      if (!entries.length) { $("add-notice").textContent = "先粘贴链接或文本。"; return; }
    }
    var boxes = Array.from($("add-preview").querySelectorAll("input[type=checkbox]"));
    var chosen = entries.filter(function (e, i) {
      if (e.duplicate) return false;
      return !boxes.length || (boxes[i] && boxes[i].checked);
    });
    if (!chosen.length) {
      renderAddPreview(entries);
      $("add-notice").textContent = "没有可导入的条目（可能都已在库中）。";
      return;
    }
    var colVal = $("add-collection").value;
    var collectionId = colVal === "" ? null : Number(colVal);
    var single = entries.length === 1;
    var tags = $("add-tags").value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    var seedIcons = {};
    ((window.__SEED__ || {}).resources || []).forEach(function (r) {
      if (r.icon && r.url) seedIcons[canonicalizeUrl(r.url)] = r.icon;
    });
    var inbox = state.collections.filter(function (c) { return c.name.indexOf("收件箱") >= 0; })[0];
    var newIds = [];
    chosen.forEach(function (e) {
      var id = state.resources.reduce(function (mx, r) { return Math.max(mx, r.id || 0); }, 0) + 1;
      var finalType = typeSel && typeSel !== "提示词" ? typeSel : e.type;
      var r = {
        id: id,
        title: single && $("add-title").value.trim() ? $("add-title").value.trim() : e.title,
        type: finalType, url: e.url, collectionId: collectionId == null && e.share && inbox ? inbox.id : collectionId,
        status: "待评估", rating: 3, source: e.source,
        summary: single ? $("add-summary").value.trim() : "",
        scenario: single ? $("add-scenario").value.trim() : "",
        tags: tags.length ? tags : (e.tags || []),
        command: "", notes: e.notes || (e.url ? "" : e.raw), shareCode: e.shareCode || "",
        prompt: e.prompt || "", stars: null, starsAt: null, skillName: "", metaAt: null,
        icon: e.url ? (seedIcons[e.url] || "") : "",
        stage: $("add-stage").value || inferStage({ tags: tags.length ? tags : (e.tags || []), title: e.title, summary: "" }),
        nodeOrder: null,
        pinned: false, useCount: 0, lastUsedAt: null,
        createdAt: nowIso(), updatedAt: nowIso()
      };
      fillIcon(r);
      state.resources.unshift(r);
      newIds.push(id);
    });
    ["add-text", "add-title", "add-summary", "add-scenario", "add-tags", "add-prompt"].forEach(function (i) { if ($(i)) $(i).value = ""; });
    $("add-preview").innerHTML = "";
    $("add-notice").textContent = "";
    $("add-panel").hidden = true;
    scheduleSave(); render();
    toast("已导入 " + chosen.length + " 条" +
      (entries.length - chosen.length ? "（跳过 " + (entries.length - chosen.length) + " 条重复/未选）" : ""));
    // 页面直接抓取 star 与 Skill 描述，不依赖 agent；完成后刷新并保存。
    enrichNewResources(newIds);
  }

  // Enrich just-added resources in place, then refresh + persist on completion.
  function enrichNewResources(ids) {
    var targets = state.resources.filter(function (r) { return ids.indexOf(r.id) >= 0; });
    if (!targets.length) return;
    Promise.all(targets.map(function (r) { return enrichResourceLocal(r, false); }))
      .then(function (outs) {
        var changed = 0, allIssues = [];
        outs.forEach(function (o) { changed += o.changed.length; allIssues = allIssues.concat(o.issues); });
        if (changed) { touch(targets[0]); render(); scheduleSave(); }
      });
  }

  // Batch enrich all existing resources (stars + skill meta). Optionally also fetch real icons.
  // Progress is reported via toast; completes with render + save.
  function enrichAllLocal(opts) {
    opts = opts || {};
    var targets = opts.ids
      ? state.resources.filter(function (r) { return opts.ids.indexOf(r.id) >= 0; })
      : state.resources.slice();
    if (!targets.length) { toast("资源库为空，没有可补全的资源"); return; }
    var force = !!opts.force;
    var withIcon = !!opts.icon;
    var done = 0, changedTotal = 0, resourcesChanged = 0, allIssues = [];
    toast("正在补全 " + targets.length + " 条资源的元信息…");
    var chain = Promise.resolve();
    targets.forEach(function (r) {
      chain = chain.then(function () {
        return enrichResourceLocal(r, force, { icon: withIcon }).then(function (out) {
          done++;
          if (out.changed.length) { changedTotal += out.changed.length; resourcesChanged++; touch(r); }
          allIssues = allIssues.concat(out.issues);
          if (done % 3 === 0 || done === targets.length) {
            toast("补全进度 " + done + "/" + targets.length + "…");
          }
        });
      });
    });
    chain.then(function () {
      if (resourcesChanged) { render(); scheduleSave(); }
      var why = describeIssues(allIssues);
      var approx = state.resources.filter(function (r) { return r.starsSource === "shields"; }).length;
      var msg = "补全完成：" + targets.length + " 条扫描，" + resourcesChanged + " 条有更新（" + changedTotal + " 项元信息）";
      if (approx) msg += "；" + approx + " 条 star 为备用源近似值";
      if (why) msg += "；" + why;
      toast(msg);
    });
  }

  /* --- export / import --- */
  function toMarkdown() {
    var lines = ["# 科研资源库", ""];
    var groups = state.collections.map(function (c) {
      return [c.name, state.resources.filter(function (r) { return r.collectionId === c.id; })];
    });
    groups.push(["未分类", state.resources.filter(function (r) { return r.collectionId == null; })]);
    groups.forEach(function (g) {
      if (!g[1].length) return;
      lines.push("## " + g[0], "");
      sorted(g[1]).forEach(function (r) {
        var title = r.url ? "[" + r.title + "](" + r.url + ")" : r.title;
        var stars = r.stars != null ? " · ⭐" + r.stars : "";
        lines.push("- " + (r.pinned ? "📌 " : "") + title + "（" + r.type + " · " + stageName(r.stage) + " · " + r.status +
          " · " + "★".repeat(r.rating || 0) + stars + "）" + (r.summary ? " — " + r.summary : ""));
        if (r.prompt) lines.push("  - 提示词：`" + r.prompt.replace(/\n/g, " ⏎ ") + "`");
      });
      lines.push("");
    });
    if ((state.edges || []).length) {
      lines.push("## 关系", "");
      state.edges.forEach(function (e) {
        function t(id) {
          var x = state.resources.filter(function (y) { return y.id === id; })[0];
          return x ? x.title : "#" + id;
        }
        lines.push("- " + t(e.from) + (e.kind === "replace" ? " ⇄ " : " → ") + t(e.to) +
          "（" + EDGE_KINDS[e.kind] + (e.label ? "：" + e.label : "") + "）");
      });
      lines.push("");
    }
    return lines.join("\n");
  }
  function importMerge(incoming) {
    var colMap = {};
    (incoming.collections || []).forEach(function (c) {
      var found = state.collections.filter(function (x) { return x.name === c.name; })[0];
      if (found) colMap[c.id] = found.id;
      else {
        var made = createCollection(c.name, c.description, c.color, c.icon);
        if (made.collection) colMap[c.id] = made.collection.id;
      }
    });
    var stageMap = {};
    (incoming.stages || []).forEach(function (st) {
      var found = (state.stages || []).filter(function (x) { return x.name === st.name || x.id === st.id; })[0];
      if (found) stageMap[st.id] = found.id;
      else {
        var made = createStage(st.name, st.color);
        if (made.stage) stageMap[st.id] = made.stage.id;
      }
    });
    var imported = 0, skipped = 0;
    var idMap = {};
    (incoming.resources || []).forEach(function (r) {
      var url = r.url ? canonicalizeUrl(r.url) : "";
      var existing = url && state.resources.filter(function (x) {
        return x.url && canonicalizeUrl(x.url) === url;
      })[0];
      if (existing) { idMap[r.id] = existing.id; skipped++; return; }
      var copy = JSON.parse(JSON.stringify(r));
      copy.id = state.resources.reduce(function (mx, x) { return Math.max(mx, x.id || 0); }, 0) + 1;
      copy.url = url;
      copy.collectionId = colMap[r.collectionId] !== undefined ? colMap[r.collectionId] : null;
      copy.stage = stageMap[r.stage] !== undefined ? stageMap[r.stage] : null;
      copy.pinned = !!copy.pinned; copy.useCount = copy.useCount || 0;
      state.resources.push(copy);
      idMap[r.id] = copy.id;
      imported++;
    });
    var edgesImported = 0;
    (incoming.edges || []).forEach(function (e) {
      if (idMap[e.from] == null || idMap[e.to] == null) return;
      if (addEdge(idMap[e.from], idMap[e.to], e.kind, e.label).edge) edgesImported++;
    });
    return { imported: imported, skipped: skipped, edgesImported: edgesImported };
  }
  function showIo(mode) {
    var panel = $("io-panel");
    panel.hidden = false;
    var actions = $("io-actions");
    $("io-mode").hidden = mode !== "import";
    $("io-preview").textContent = "";
    if (mode === "export") {
      $("io-title").textContent = "导出 / 备份";
      $("io-hint").textContent = "JSON 含全部数据与图标，可备份或导入回 Muse 版；Markdown 适合贴进笔记。建议定期导出一份 JSON 存好。";
      $("io-text").value = JSON.stringify(state, null, 2);
      actions.innerHTML = '<button type="button" id="io-copy-json" class="primary">复制 JSON</button>' +
        '<button type="button" id="io-copy-md">复制 Markdown</button>' +
        '<button type="button" id="io-download">下载 JSON</button>' +
        '<button type="button" id="io-close">关闭</button>';
      $("io-copy-json").addEventListener("click", function (e) { copyText(JSON.stringify(state, null, 2), e.target); });
      $("io-copy-md").addEventListener("click", function (e) { copyText(toMarkdown(), e.target); });
      $("io-download").addEventListener("click", function () {
        try {
          var blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
          var a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = "research-library-backup.json";
          a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
        } catch (e) { toast("下载被沙箱拦截，请用复制 JSON"); }
      });
    } else {
      $("io-title").textContent = "导入";
      $("io-hint").textContent = "粘贴导出的 JSON。合并：按链接去重、保留现有；替换：整体覆盖（先导出备份）。";
      $("io-text").value = "";
      actions.innerHTML = '<button type="button" id="io-do-import" class="primary">确认导入</button>' +
        '<button type="button" id="io-close">取消</button>';
      $("io-text").addEventListener("input", function () {
        try {
          var p = JSON.parse($("io-text").value);
          var dup = (p.resources || []).filter(function (r) {
            return r.url && state.resources.some(function (x) {
              return x.url && canonicalizeUrl(x.url) === canonicalizeUrl(r.url);
            });
          }).length;
          $("io-preview").textContent = "将导入 " + (p.resources || []).length + " 条资源、" +
            (p.collections || []).length + " 个集合；其中 " + dup + " 条与现有重复（合并模式会跳过）。";
        } catch (e) { $("io-preview").textContent = ""; }
      });
      $("io-do-import").addEventListener("click", function () {
        var parsed;
        try { parsed = JSON.parse($("io-text").value); } catch (e) { toast("JSON 解析失败"); return; }
        if (!parsed || !Array.isArray(parsed.resources)) {
          toast("格式不对：需要含 resources 数组"); return;
        }
        var replace = document.querySelector('input[name="io-mode"]:checked').value === "replace";
        if (replace) {
          if (!confirm("用导入的 " + parsed.resources.length + " 条资源整体替换当前库？")) return;
          state = { version: 1, collections: parsed.collections || [], resources: parsed.resources,
            stages: parsed.stages, edges: parsed.edges };
          migrate(state);
          backfillIcons(state, window.__SEED__ || {});
          panel.hidden = true;
          scheduleSave(); render(); toast("已替换导入 " + parsed.resources.length + " 条");
        } else {
          var res = importMerge(parsed);
          backfillIcons(state, window.__SEED__ || {});
          panel.hidden = true;
          scheduleSave(); render();
          toast("合并导入 " + res.imported + " 条，跳过重复 " + res.skipped + " 条");
        }
      });
    }
    $("io-close").addEventListener("click", function () { panel.hidden = true; });
  }

  /* --- batch --- */
  function selectedIds() { return Object.keys(batch.selected).map(Number); }
  function wireBatch() {
    $("batch-btn").addEventListener("click", function () {
      batch.on = !batch.on;
      if (!batch.on) batch.selected = {};
      render();
    });
    $("batch-cancel").addEventListener("click", function () {
      batch.on = false; batch.selected = {}; render();
    });
    $("batch-move").addEventListener("click", function () {
      var ids = selectedIds();
      if (!ids.length) { toast("先选几条"); return; }
      var v = $("batch-collection").value;
      var cid = v === "" ? null : Number(v);
      state.resources.forEach(function (r) { if (ids.indexOf(r.id) >= 0) { r.collectionId = cid; touch(r); } });
      batch.selected = {};
      scheduleSave(); render();
      toast("已移动 " + ids.length + " 条到「" + collectionName(cid) + "」");
    });
    $("batch-tag-btn").addEventListener("click", function () {
      var ids = selectedIds();
      var tag = $("batch-tag").value.trim();
      if (!ids.length || !tag) { toast("先选条目并填标签"); return; }
      var n = 0;
      state.resources.forEach(function (r) {
        if (ids.indexOf(r.id) >= 0 && (r.tags || []).indexOf(tag) < 0) {
          r.tags = (r.tags || []).concat([tag]); touch(r); n++;
        }
      });
      $("batch-tag").value = "";
      scheduleSave(); render();
      toast("已给 " + n + " 条加上 #" + tag);
    });
    $("batch-delete").addEventListener("click", function () {
      var ids = selectedIds();
      if (!ids.length) { toast("先选几条"); return; }
      batch.selected = {};
      deleteWithUndo(ids);
    });
  }

  /* --- topology graph （科研拓扑图） --- */
  var topo = {
    scale: 1, tx: 0, ty: 0, fitted: false,
    kinds: { flow: true, replace: true, combine: true, reference: true },
    addMode: false, addFrom: null, pos: {}, lanes: []
  };
  var LANE_W = 238, NODE_W = 198, NODE_H = 66, NODE_GAP = 20, LANE_HEAD = 58, PAD = 26;

  function topoVisible() {
    return state.resources.filter(function (r) {
      if (filter.collectionId !== undefined && r.collectionId !== filter.collectionId) return false;
      if (filter.pinnedOnly && !r.pinned) return false;
      if (filter.type && r.type !== filter.type) return false;
      if (filter.status && r.status !== filter.status) return false;
      if (filter.tag && (r.tags || []).indexOf(filter.tag) < 0) return false;
      return true;
    });
  }
  function searchMatchIds() {
    var pq = parseQuery(filter.q);
    if (!pq.terms.length && !pq.tag && !pq.type && !pq.status && !pq.collection) return null;
    var set = {};
    filtered().forEach(function (r) { set[r.id] = true; });
    return set;
  }
  function layoutTopo() {
    var visible = topoVisible();
    var lanes = sortedStages().map(function (st) {
      return { id: st.id, name: st.name, color: st.color || "#7a7468",
        nodes: visible.filter(function (r) { return r.stage === st.id; }) };
    });
    var uncat = visible.filter(function (r) { return !r.stage || !stageById(r.stage); });
    if (uncat.length || !lanes.length) {
      lanes.push({ id: null, name: "未归类", color: "#a39b8c", nodes: uncat });
    }
    lanes.forEach(function (lane) {
      lane.nodes.sort(function (a, b) {
        var oa = a.nodeOrder == null ? 9999 : a.nodeOrder;
        var ob = b.nodeOrder == null ? 9999 : b.nodeOrder;
        return oa - ob || b.id - a.id;
      });
    });
    topo.lanes = lanes;
    topo.pos = {};
    var maxNodes = 1;
    lanes.forEach(function (lane, li) {
      maxNodes = Math.max(maxNodes, lane.nodes.length);
      lane.x = PAD + li * LANE_W;
      lane.nodes.forEach(function (r, ni) {
        topo.pos[r.id] = {
          x: lane.x + (LANE_W - NODE_W) / 2,
          y: LANE_HEAD + PAD + ni * (NODE_H + NODE_GAP),
          lane: li, index: ni
        };
      });
    });
    topo.width = PAD * 2 + lanes.length * LANE_W;
    topo.height = LANE_HEAD + PAD * 2 + maxNodes * (NODE_H + NODE_GAP);
    return lanes;
  }
  function edgePath(a, b) {
    var x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
    var x2 = b.x, y2 = b.y + NODE_H / 2;
    if (b.x < a.x + NODE_W) { // target left/same lane: bow out to the right
      var bow = Math.max(x1, b.x + NODE_W) + 46;
      return "M" + x1 + "," + y1 + " C" + bow + "," + y1 + " " + bow + "," + y2 + " " + (b.x + NODE_W) + "," + y2;
    }
    var dx = Math.max(42, (x2 - x1) / 2);
    return "M" + x1 + "," + y1 + " C" + (x1 + dx) + "," + y1 + " " + (x2 - dx) + "," + y2 + " " + x2 + "," + y2;
  }
  function renderTopo() {
    renderLegend();
    var lanes = layoutTopo();
    var canvas = $("topo-canvas");
    var match = searchMatchIds();
    var visibleIds = {};
    lanes.forEach(function (lane) { lane.nodes.forEach(function (r) { visibleIds[r.id] = true; }); });
    var edges = (state.edges || []).filter(function (e) {
      return topo.kinds[e.kind] && visibleIds[e.from] && visibleIds[e.to];
    });
    var svg = ['<svg class="topo-svg" width="' + topo.width + '" height="' + topo.height +
      '" viewBox="0 0 ' + topo.width + " " + topo.height + '" aria-hidden="true"><defs>'];
    ["flow", "replace", "combine", "reference"].forEach(function (k) {
      svg.push('<marker id="arr-' + k + '" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">' +
        '<path d="M0,0 L10,5 L0,10 z" class="arrow arrow-' + k + '"/></marker>');
    });
    svg.push("</defs>");
    edges.forEach(function (e) {
      var d = edgePath(topo.pos[e.from], topo.pos[e.to]);
      var marker = e.kind === "replace"
        ? ' marker-start="url(#arr-replace)" marker-end="url(#arr-replace)"'
        : ' marker-end="url(#arr-' + e.kind + ')"';
      svg.push('<path class="edge-hit" data-edge="' + esc(e.id) + '" d="' + d + '"/>' +
        '<path id="edgepath-' + esc(e.id) + '" class="edge edge-' + e.kind +
        '" data-edge="' + esc(e.id) + '" data-from="' + e.from + '" data-to="' + e.to +
        '" d="' + d + '"' + marker + "/>");
      if (e.kind === "flow") {
        svg.push('<circle class="pulse" r="3"><animateMotion dur="3.2s" repeatCount="indefinite">' +
          '<mpath href="#edgepath-' + esc(e.id) + '"/></animateMotion></circle>');
      }
    });
    svg.push("</svg>");
    var laneHtml = lanes.map(function (lane, li) {
      return '<div class="lane" style="left:' + lane.x + "px;width:" + LANE_W + "px;height:" + topo.height + 'px">' +
        '<div class="lane-head"><span class="dot" style="background:' + esc(lane.color) + '"></span>' +
        esc(lane.name) + '<span class="n">' + lane.nodes.length + "</span></div>" +
        (li < lanes.length - 1 ? '<div class="lane-arrow">›</div>' : "") + "</div>";
    }).join("");
    var nodeHtml = "";
    var stagger = 0;
    lanes.forEach(function (lane) {
      lane.nodes.forEach(function (r) {
        var p = topo.pos[r.id];
        var dim = match && !match[r.id] ? " search-dim" : "";
        var hl = match && match[r.id] ? " search-hl" : "";
        var sel = topo.addMode && topo.addFrom === r.id ? " add-source" : "";
        nodeHtml += '<div class="node' + dim + hl + sel + '" data-id="' + r.id +
          '" style="left:' + p.x + "px;top:" + p.y + "px;width:" + NODE_W + "px;height:" + NODE_H +
          "px;animation-delay:" + Math.min(stagger++ * 28, 420) + 'ms" tabindex="0" role="button" aria-label="' + esc(r.title) + '">' +
          iconHtml(r, "icon-node") +
          '<span class="node-text"><span class="node-title">' + (r.pinned ? "📌 " : "") + esc(r.title) + "</span>" +
          '<span class="node-meta"><span class="status-dot s-' + esc(r.status || "") + '"></span>' +
          esc(r.type) + " · " + esc(r.status || "") + "</span></span></div>";
      });
    });
    canvas.style.width = topo.width + "px";
    canvas.style.height = topo.height + "px";
    canvas.innerHTML = laneHtml + svg.join("") + nodeHtml +
      (lanes.every(function (l) { return !l.nodes.length; })
        ? '<div class="topo-empty">还没有资源。先在资源库添加，再回来连成拓扑。</div>' : "");
    applyTopoTransform();
    if (!topo.fitted) { fitTopo(); topo.fitted = true; }
    wireTopoNodes();
  }
  function applyTopoTransform() {
    $("topo-canvas").style.transform =
      "translate(" + topo.tx + "px," + topo.ty + "px) scale(" + topo.scale + ")";
  }
  function fitTopo() {
    var vp = $("topo-viewport");
    var w = vp.clientWidth || 960;
    topo.scale = Math.min(1, (w - 8) / topo.width);
    topo.tx = Math.max(0, (w - topo.width * topo.scale) / 2);
    topo.ty = 8;
    applyTopoTransform();
  }
  function renderLegend() {
    $("topo-legend").innerHTML = Object.keys(EDGE_KINDS).map(function (k) {
      return '<button type="button" class="legend-item' + (topo.kinds[k] ? "" : " off") +
        '" data-kind="' + k + '" aria-pressed="' + topo.kinds[k] + '">' +
        '<span class="legend-line line-' + k + '"></span>' + EDGE_KINDS[k] + "</button>";
    }).join("");
    Array.from($("topo-legend").querySelectorAll(".legend-item")).forEach(function (b) {
      b.addEventListener("click", function () {
        topo.kinds[b.dataset.kind] = !topo.kinds[b.dataset.kind];
        renderTopo();
      });
    });
    $("topo-add-edge").classList.toggle("on", topo.addMode);
    $("topo-add-edge").textContent = topo.addMode
      ? (topo.addFrom ? "已选起点，点目标节点…" : "点起点节点…（再点取消）")
      : "＋ 添加关系";
  }
  function highlightNode(id, on) {
    var canvas = $("topo-canvas");
    var neighbors = {};
    neighbors[id] = true;
    (state.edges || []).forEach(function (e) {
      if (e.from === id) neighbors[e.to] = true;
      if (e.to === id) neighbors[e.from] = true;
    });
    canvas.classList.toggle("has-hl", on);
    Array.from(canvas.querySelectorAll(".node")).forEach(function (n) {
      n.classList.toggle("hl", on && !!neighbors[Number(n.dataset.id)]);
      n.classList.toggle("dim", on && !neighbors[Number(n.dataset.id)]);
    });
    Array.from(canvas.querySelectorAll(".edge")).forEach(function (p) {
      var hit = Number(p.dataset.from) === id || Number(p.dataset.to) === id;
      p.classList.toggle("hl", on && hit);
      p.classList.toggle("dim", on && !hit);
    });
  }
  function redrawEdges() {
    var canvas = $("topo-canvas");
    Array.from(canvas.querySelectorAll(".edge")).forEach(function (p) {
      var a = topo.pos[Number(p.dataset.from)], b = topo.pos[Number(p.dataset.to)];
      if (a && b) p.setAttribute("d", edgePath(a, b));
    });
    Array.from(canvas.querySelectorAll(".edge-hit")).forEach(function (p) {
      var vis = canvas.querySelector('.edge[data-edge="' + p.dataset.edge + '"]');
      if (vis) p.setAttribute("d", vis.getAttribute("d"));
    });
  }
  function wireTopoNodes() {
    var canvas = $("topo-canvas");
    Array.from(canvas.querySelectorAll(".node")).forEach(function (node) {
      var id = Number(node.dataset.id);
      node.addEventListener("mouseenter", function () { highlightNode(id, true); });
      node.addEventListener("mouseleave", function () { highlightNode(id, false); });
      node.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickNode(id); }
      });
      node.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        e.stopPropagation();
        var startX = e.clientX, startY = e.clientY;
        var orig = { x: topo.pos[id].x, y: topo.pos[id].y };
        var dragging = false;
        node.setPointerCapture(e.pointerId);
        function move(ev) {
          var dx = (ev.clientX - startX) / topo.scale;
          var dy = (ev.clientY - startY) / topo.scale;
          if (!dragging && Math.hypot(dx, dy) > 5) {
            dragging = true;
            node.classList.add("dragging");
            highlightNode(id, false);
          }
          if (!dragging) return;
          topo.pos[id].x = orig.x + dx;
          topo.pos[id].y = Math.max(LANE_HEAD + 4, orig.y + dy);
          node.style.left = topo.pos[id].x + "px";
          node.style.top = topo.pos[id].y + "px";
          redrawEdges();
        }
        function up(ev) {
          node.removeEventListener("pointermove", move);
          node.removeEventListener("pointerup", up);
          node.classList.remove("dragging");
          if (!dragging) { pickNode(id); return; }
          dropNode(id);
        }
        node.addEventListener("pointermove", move);
        node.addEventListener("pointerup", up);
      });
    });
    Array.from(canvas.querySelectorAll(".edge-hit")).forEach(function (p) {
      p.addEventListener("click", function (e) {
        e.stopPropagation();
        openEdgePop(p.dataset.edge, e.clientX, e.clientY);
      });
    });
  }
  function dropNode(id) {
    var p = topo.pos[id];
    var centerX = p.x + NODE_W / 2;
    var laneIdx = Math.max(0, Math.min(topo.lanes.length - 1,
      Math.floor((centerX - PAD) / LANE_W)));
    var lane = topo.lanes[laneIdx];
    var r = state.resources.filter(function (x) { return x.id === id; })[0];
    var others = lane.nodes.filter(function (x) { return x.id !== id; });
    var insertAt = others.length;
    for (var i = 0; i < others.length; i++) {
      var op = topo.pos[others[i].id];
      if (p.y + NODE_H / 2 < op.y + NODE_H / 2) { insertAt = i; break; }
    }
    others.splice(insertAt, 0, r);
    others.forEach(function (x, i) { x.nodeOrder = i; });
    var changedStage = (r.stage || null) !== lane.id;
    r.stage = lane.id;
    touch(r);
    scheduleSave(); render();
    if (changedStage) toast("已移到环节「" + lane.name + "」");
  }
  function pickNode(id) {
    if (!topo.addMode) { openDetail(id); return; }
    if (topo.addFrom == null) {
      topo.addFrom = id;
      renderTopo();
      return;
    }
    if (topo.addFrom === id) { topo.addFrom = null; renderTopo(); return; }
    openAddEdgePop(topo.addFrom, id);
  }
  function titleOf(id) {
    var x = state.resources.filter(function (y) { return y.id === id; })[0];
    return x ? x.title : "#" + id;
  }
  function placePop(pop, clientX, clientY) {
    var vp = $("topo-viewport").getBoundingClientRect();
    pop.hidden = false;
    pop.style.left = Math.max(8, Math.min(clientX - vp.left, vp.width - 300)) + "px";
    pop.style.top = Math.max(8, Math.min(clientY - vp.top + 12, vp.height - 220)) + "px";
  }
  function kindSelectHtml(selected) {
    return '<select id="pop-kind">' + Object.keys(EDGE_KINDS).map(function (k) {
      return '<option value="' + k + '"' + (k === selected ? " selected" : "") + ">" +
        EDGE_KINDS[k] + "</option>";
    }).join("") + "</select>";
  }
  function openEdgePop(edgeId, clientX, clientY) {
    var e = (state.edges || []).filter(function (x) { return x.id === edgeId; })[0];
    if (!e) return;
    var pop = $("edge-pop");
    pop.innerHTML = '<div class="pop-title">' + esc(titleOf(e.from)) +
      (e.kind === "replace" ? " ⇄ " : " → ") + esc(titleOf(e.to)) + "</div>" +
      '<label>关系类型' + kindSelectHtml(e.kind) + "</label>" +
      '<label>标签<input id="pop-label" type="text" value="' + esc(e.label || "") + '"></label>' +
      '<div class="row"><button type="button" id="pop-save" class="primary">保存</button>' +
      '<button type="button" id="pop-del" class="danger">删除关系</button>' +
      '<button type="button" id="pop-close">关闭</button></div>';
    placePop(pop, clientX, clientY);
    $("pop-close").addEventListener("click", function () { pop.hidden = true; });
    $("pop-save").addEventListener("click", function () {
      var kind = $("pop-kind").value;
      var dup = (state.edges || []).some(function (x) {
        return x.id !== e.id && x.kind === kind &&
          ((x.from === e.from && x.to === e.to) ||
           (kind === "replace" && x.from === e.to && x.to === e.from));
      });
      if (dup) { toast("已有同样的关系"); return; }
      e.kind = kind;
      e.label = $("pop-label").value.trim();
      pop.hidden = true;
      scheduleSave(); render(); toast("关系已更新");
    });
    $("pop-del").addEventListener("click", function () {
      state.edges = state.edges.filter(function (x) { return x.id !== e.id; });
      pop.hidden = true;
      scheduleSave(); render(); toast("已删除关系");
    });
  }
  function openAddEdgePop(fromId, toId) {
    var pop = $("edge-pop");
    var p = topo.pos[toId];
    var vp = $("topo-viewport").getBoundingClientRect();
    pop.innerHTML = '<div class="pop-title">' + esc(titleOf(fromId)) + " → " + esc(titleOf(toId)) + "</div>" +
      '<label>关系类型' + kindSelectHtml("flow") + "</label>" +
      '<label>标签<input id="pop-label" type="text" placeholder="如「产出初稿」「二选一」"></label>' +
      '<div class="row"><button type="button" id="pop-save" class="primary">添加关系</button>' +
      '<button type="button" id="pop-close">取消</button></div>';
    placePop(pop, vp.left + topo.tx + (p.x + NODE_W) * topo.scale,
      vp.top + topo.ty + p.y * topo.scale);
    $("pop-close").addEventListener("click", function () {
      pop.hidden = true; topo.addFrom = null; renderTopo();
    });
    $("pop-save").addEventListener("click", function () {
      var res = addEdge(fromId, toId, $("pop-kind").value, $("pop-label").value.trim());
      if (res.error) { toast(res.error); return; }
      pop.hidden = true;
      topo.addFrom = null;
      scheduleSave(); render(); toast("已添加关系");
    });
  }
  var newStageColor = COLORS[0];
  function renderStagePanel() {
    $("new-stage-colors").innerHTML = swatchesHtml(newStageColor, "new-stage-swatch");
    Array.from($("new-stage-colors").querySelectorAll(".swatch")).forEach(function (b) {
      b.addEventListener("click", function () { newStageColor = b.dataset.color; renderStagePanel(); });
    });
    var list = sortedStages();
    if (!list.length) {
      $("stage-list").innerHTML = '<p class="hint">还没有环节。新建后把节点拖进泳道即可。</p>';
      return;
    }
    $("stage-list").innerHTML = list.map(function (st, i) {
      var n = state.resources.filter(function (r) { return r.stage === st.id; }).length;
      return '<div class="manage-row stage-row" data-id="' + esc(st.id) + '">' +
        '<span class="dot" style="background:' + esc(st.color || "#7a7468") + '"></span>' +
        '<input class="s-name" type="text" value="' + esc(st.name) + '" aria-label="环节名">' +
        '<span class="swatches">' + swatchesHtml(st.color, "s-swatch") + "</span>" +
        '<span class="ops"><span class="cnt">' + n + ' 条</span>' +
        '<button type="button" class="s-left" ' + (i === 0 ? "disabled" : "") + ' aria-label="左移">←</button>' +
        '<button type="button" class="s-right" ' + (i === list.length - 1 ? "disabled" : "") + ' aria-label="右移">→</button>' +
        '<button type="button" class="s-del danger">删除</button></span></div>';
    }).join("");
    Array.from($("stage-list").querySelectorAll(".stage-row")).forEach(function (row) {
      var id = row.dataset.id;
      row.querySelector(".s-name").addEventListener("change", function (e) {
        var name = e.target.value.trim();
        var st = stageById(id);
        if (!name || state.stages.some(function (x) { return x.id !== id && x.name === name; })) {
          $("stage-notice").textContent = !name ? "环节名不能为空" : "已有同名环节";
          e.target.value = st.name;
          return;
        }
        st.name = name;
        $("stage-notice").textContent = "";
        scheduleSave(); render(); renderStagePanel();
      });
      Array.from(row.querySelectorAll(".s-swatch")).forEach(function (b) {
        b.addEventListener("click", function () {
          stageById(id).color = b.dataset.color;
          scheduleSave(); render(); renderStagePanel();
        });
      });
      row.querySelector(".s-left").addEventListener("click", function () {
        if (moveStage(id, "left")) { scheduleSave(); render(); renderStagePanel(); }
      });
      row.querySelector(".s-right").addEventListener("click", function () {
        if (moveStage(id, "right")) { scheduleSave(); render(); renderStagePanel(); }
      });
      row.querySelector(".s-del").addEventListener("click", function () {
        var st = stageById(id);
        var n = state.resources.filter(function (r) { return r.stage === id; }).length;
        if (!confirm("删除环节「" + st.name + "」？" +
          (n ? "其中 " + n + " 条资源会变为「未归类」，不会删除资源。" : ""))) return;
        var res = deleteStage(id);
        scheduleSave(); render(); renderStagePanel();
        toast("已删除环节「" + res.name + "」");
      });
    });
  }
  function wireTopo() {
    var vp = $("topo-viewport");
    $("topo-add-edge").addEventListener("click", function () {
      topo.addMode = !topo.addMode;
      topo.addFrom = null;
      $("edge-pop").hidden = true;
      renderTopo();
    });
    $("topo-stages-btn").addEventListener("click", function () {
      var p = $("stage-panel");
      p.hidden = !p.hidden;
      if (!p.hidden) renderStagePanel();
    });
    $("stage-close").addEventListener("click", function () { $("stage-panel").hidden = true; });
    $("new-stage-btn").addEventListener("click", function () {
      var res = createStage($("new-stage-name").value, newStageColor);
      if (res.error) { $("stage-notice").textContent = res.error; return; }
      $("new-stage-name").value = "";
      $("stage-notice").textContent = "";
      scheduleSave(); render(); renderStagePanel();
      toast("已新建环节「" + res.stage.name + "」");
    });
    $("topo-zoom-in").addEventListener("click", function () { zoomTopo(1.2); });
    $("topo-zoom-out").addEventListener("click", function () { zoomTopo(1 / 1.2); });
    $("topo-fit").addEventListener("click", fitTopo);
    function zoomTopo(f) {
      var rect = vp.getBoundingClientRect();
      var cx = rect.width / 2, cy = rect.height / 2;
      var ns = Math.max(0.3, Math.min(2.2, topo.scale * f));
      topo.tx = cx - (cx - topo.tx) * (ns / topo.scale);
      topo.ty = cy - (cy - topo.ty) * (ns / topo.scale);
      topo.scale = ns;
      applyTopoTransform();
    }
    vp.addEventListener("wheel", function (e) {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      var rect = vp.getBoundingClientRect();
      var cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      var ns = Math.max(0.3, Math.min(2.2, topo.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
      topo.tx = cx - (cx - topo.tx) * (ns / topo.scale);
      topo.ty = cy - (cy - topo.ty) * (ns / topo.scale);
      topo.scale = ns;
      applyTopoTransform();
    }, { passive: false });
    vp.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      $("edge-pop").hidden = true;
      var startX = e.clientX, startY = e.clientY;
      var origTx = topo.tx, origTy = topo.ty;
      vp.setPointerCapture(e.pointerId);
      vp.classList.add("panning");
      function move(ev) {
        topo.tx = origTx + (ev.clientX - startX);
        topo.ty = origTy + (ev.clientY - startY);
        applyTopoTransform();
      }
      function up() {
        vp.removeEventListener("pointermove", move);
        vp.removeEventListener("pointerup", up);
        vp.classList.remove("panning");
      }
      vp.addEventListener("pointermove", move);
      vp.addEventListener("pointerup", up);
    });
  }


  /* --- boot --- */
  var booted = false;
  function boot(library, savedUi) {
    state = library;
    if (!booted) {
      if (savedUi && (savedUi.view === "card" || savedUi.view === "list")) ui.view = savedUi.view;
      if (savedUi && savedUi.sort) ui.sort = savedUi.sort;
      if (savedUi && (savedUi.mode === "topo" || savedUi.mode === "library")) ui.mode = savedUi.mode;
      booted = true;
    }
    render();
  }
  document.addEventListener("DOMContentLoaded", function () {
    $("search").addEventListener("input", function (e) {
      filter.q = e.target.value;
      $("search-clear").hidden = !e.target.value;
      render();
    });
    $("search-clear").addEventListener("click", function () {
      $("search").value = ""; filter.q = ""; $("search-clear").hidden = true; render();
      $("search").focus();
    });
    $("type-filter").addEventListener("change", function (e) { filter.type = e.target.value; render(); });
    $("sort").addEventListener("change", function (e) { ui.sort = e.target.value; scheduleSave(); render(); });
    $("view-card").addEventListener("click", function () { ui.view = "card"; scheduleSave(); render(); });
    $("view-list").addEventListener("click", function () { ui.view = "list"; scheduleSave(); render(); });
    function syncPromptMode() {
      var isPrompt = $("add-type").value === "提示词";
      $("add-prompt-wrap").hidden = !isPrompt;
      $("add-text").closest("label").hidden = isPrompt;
      $("add-preview-btn").hidden = isPrompt;
      $("add-preview").hidden = isPrompt;
    }
    $("add-type").addEventListener("change", syncPromptMode);
    syncPromptMode();
    $("add-btn").addEventListener("click", function () {
      $("add-panel").hidden = !$("add-panel").hidden;
      if (!$("add-panel").hidden) ($("add-type").value === "提示词" ? $("add-prompt") : $("add-text")).focus();
    });
    $("add-cancel").addEventListener("click", function () { $("add-panel").hidden = true; });
    $("add-preview-btn").addEventListener("click", function () {
      var entries = parsePaste($("add-text").value);
      renderAddPreview(entries);
      $("add-notice").textContent = entries.length
        ? "解析出 " + entries.length + " 条，勾选后确认导入。" : "没有可解析的内容。";
    });
    $("add-submit").addEventListener("click", submitAdd);
    $("export-btn").addEventListener("click", function () { showIo("export"); });
    $("import-btn").addEventListener("click", function () { showIo("import"); });
    $("enrich-btn").addEventListener("click", function () {
      // 批量补全：stars + Skill 描述（不强制重抓图标，避免覆盖用户自定义图标）；
      // 单条真实图标可用详情里的「重新解析」。
      enrichAllLocal({ force: false, icon: false });
    });
    $("detail-close").addEventListener("click", closeDetail);
    $("backdrop").addEventListener("click", closeDetail);
    document.addEventListener("keydown", function (e) {
      var tag = (document.activeElement || {}).tagName;
      var typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault(); $("search").focus(); $("search").select();
      } else if (e.key === "/" && !typing) {
        e.preventDefault(); $("search").focus();
      } else if (e.key === "Escape") {
        if (!$("detail").hidden) closeDetail();
        else if (document.activeElement === $("search") && filter.q) {
          $("search").value = ""; filter.q = ""; $("search-clear").hidden = true; render();
        }
      }
    });
    $("manage-btn").addEventListener("click", function () {
      var p = $("manage-panel");
      p.hidden = !p.hidden;
      if (!p.hidden) renderManage();
    });
    $("manage-close").addEventListener("click", function () { $("manage-panel").hidden = true; });
    $("new-col-btn").addEventListener("click", function () {
      var res = createCollection($("new-col-name").value, $("new-col-desc").value, newColColor, "");
      if (res.error) { $("manage-notice").textContent = res.error; return; }
      $("new-col-name").value = ""; $("new-col-desc").value = "";
      $("manage-notice").textContent = "";
      scheduleSave(); render(); toast("已新建集合「" + res.collection.name + "」");
    });
    wireBatch();
    wireTopo();
    $("mode-library").addEventListener("click", function () {
      ui.mode = "library"; scheduleSave(); render();
    });
    $("mode-topo").addEventListener("click", function () {
      ui.mode = "topo"; scheduleSave(); render();
    });

    var seed = window.__SEED__ || { version: 1, collections: [], resources: [] };
    $("save-state").textContent = "加载中…";
    if (typeof magpie === "undefined" || !magpie.ready) { boot(seed); return; }
    boot(seed);
    magpie.ready.then(function () { return magpie.options.get(); }).then(function (opts) {
      if (opts && opts.library && Array.isArray(opts.library.resources)) {
        var library = { version: 1, collections: opts.library.collections || [],
          resources: opts.library.resources, stages: opts.library.stages, edges: opts.library.edges };
        var changed = migrate(library) + backfillIcons(library, seed);
        boot(library, opts.ui);
        if (changed > 0) scheduleSave();
        else $("save-state").textContent = "已保存";
      } else {
        scheduleSave();
      }
    }).catch(function () {
      $("save-state").textContent = "读取已保存数据失败，显示种子数据";
    });
  });
})();
