"use strict";
/* 科研资源库 v0.7.0（科研拓扑图 + 提示词管理 + AI 解析补全 + AI 整理拓扑）。
   这个文件由插件自己的本地服务（server.js）托管，所以能 fetch：
   读库/写库走 /api/library，模型任务走 /api/ai/*（服务里再转给 magpie 自己的
   本地网关）。magpie 直接托管的插件页面没有网络（connect-src 'none'），那也
   正是在页面里用模型必须先服务化的原因。
   集合完全归用户所有（不内置）。业务逻辑与 lib.js 对齐。 */
(function () {
  // v0.7.8：「待评估」这个状态没有意义（24 条里 23 条都是它），去掉；新资源默认不标状态。
  var STATUSES = ["在用", "已收藏", "已弃用"];
  var RESOURCE_TYPES = ["Skill", "提示词", "GitHub 仓库", "推特", "抖音", "小红书", "B站", "微信公众号", "知乎", "论文", "笔记", "其他"];
  var COLORS = ["#8a6d3b", "#4d7a52", "#3f5a7a", "#7a4d63", "#a35b32", "#4d7a74", "#6b5b95", "#7a7468"];
  // v0.7.9：类型色（卡片左侧色条 + 极淡底色），深/浅两套主题都够看清
  var TYPE_COLOR = {
    "Skill": "#4d7a52", "提示词": "#8a6d3b", "GitHub 仓库": "#5b6472",
    "推特": "#4b5563", "抖音": "#e0426b", "小红书": "#e0455c", "B站": "#1a8fbd",
    "微信公众号": "#3d9166", "知乎": "#3f6fb5", "论文": "#6b5b95",
    "笔记": "#a35b32", "其他": "#8d8578"
  };
  function typeColor(type) { return TYPE_COLOR[type] || TYPE_COLOR["其他"]; }
  var state = null;
  // v0.5.0: 拓扑图置顶为默认视图（DOM 已移到主体顶部），资源库仍可一键切换。
  var ui = { view: "card", sort: "recent", mode: "topo", theme: "" };
  var EDGE_KINDS = { flow: "前后衔接", replace: "并列替换", combine: "配合组合", reference: "参考启发" };
  var filter = { q: "", collectionId: undefined, type: "", status: "", tag: "", pinnedOnly: false };
  // collectionId: undefined=全部, null=未分类, number=集合
  var batch = { on: false, selected: {} };
  var saveTimer = null, toastTimer = null;

  // ---- 与插件服务说话（token 由服务注入到 <meta>，别的页面拿不到） ----
  var TOKEN = (document.querySelector('meta[name="rl-token"]') || {}).content || "";
  var AI = { model: "", auto: true, models: [], error: "", busy: false, filter: "", timeoutSec: 120, ctrl: null };
  var addDraft = { key: "", entries: null };

  function api(path, opts) {
    opts = opts || {};
    // magpie 窗口里的页面跑在 sandbox="allow-scripts" 的 iframe 里，origin 是 opaque：
    // 带自定义头的请求会先发 CORS 预检（OPTIONS），这一步在这里会被挡成 "Failed to fetch"，
    // 所以口令走查询参数，body 用 text/plain 发 JSON（都是简单请求，不触发预检）。
    var url = path + (path.indexOf("?") >= 0 ? "&" : "?") + "_t=" + encodeURIComponent(TOKEN);
    var init = {
      method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
      cache: "no-store",
    };
    if (opts.signal) init.signal = opts.signal;
    if (opts.body !== undefined) {
      init.headers = { "content-type": "text/plain;charset=UTF-8" };
      init.body = JSON.stringify(opts.body);
    }
    return fetch(url, init).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { error: text.slice(0, 200) }; }
        if (!res.ok) {
          var err = new Error(errText(data, res.status));
          err.status = res.status;
          err.detail = text || "";   // 原始返回留着，任务详情弹窗里能看到全文
          throw err;
        }
        return data;
      });
    });
  }
  // 服务端有时把上游网关的报错整段塞进 error（对象套对象），
  // 直接 new Error(obj) 只会得到 "[object Object]" —— 这里捋成人话。
  function errText(data, status) {
    var e = data && data.error;
    if (typeof e === "string" && e) return e;
    if (e && typeof e === "object") {
      var inner = e.error && typeof e.error === "object" ? e.error : null;
      var bits = [e.message, inner && inner.message].filter(function (x) { return typeof x === "string" && x; });
      var s = bits.join(" · ");
      if (s) return s + (e.code ? "（" + e.code + "）" : "");
      try { return JSON.stringify(e); } catch (x) { /* 忽略 */ }
    }
    if (typeof data === "string" && data) return data.slice(0, 300);
    return "HTTP " + status;
  }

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
  /* --- 设置面板统一收进模态窗（v0.7.4：不再向下展开把列表挤走） --- */
  var PANEL_IDS = ["stage-panel", "manage-panel", "add-panel", "enrich-panel", "reai-panel", "ai-panel", "job-panel", "prompt-panel", "io-panel", "sync-panel"];
  function mountPanels() {
    var body = $("modal-body");
    if (!body) return;
    PANEL_IDS.forEach(function (id) {
      var s = $(id);
      if (s && s.parentNode !== body) body.appendChild(s);
    });
  }
  function openPanel(id) {
    mountPanels();
    PANEL_IDS.forEach(function (x) { var s = $(x); if (s) s.hidden = x !== id; });
    var m = $("modal");
    m.hidden = false;
    m.scrollTop = 0;
    var body = $("modal-body");
    if (body) body.scrollTop = 0;
    // 焦点放到第一个输入框，键盘直接能填（preventScroll 免得模态窗自己跳）
    var first = $(id) && $(id).querySelector("input:not([type=hidden]):not([readonly]), textarea:not([readonly]), select");
    if (first) setTimeout(function () { try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); } }, 40);
  }
  function closePanels() {
    var m = $("modal");
    if (m) m.hidden = true;
    PANEL_IDS.forEach(function (x) { var s = $(x); if (s) s.hidden = true; });
  }
  function panelOpen() { return !!$("modal") && !$("modal").hidden; }

  /* --- AI 任务进度卡：固定在右下角，页面滚到哪都看得见 --- */
  var JOB = { on: false, indet: false, total: 0, done: 0, startedAt: 0, endedAt: 0, timer: null, hideTimer: null, items: [], stopped: false, title: "", step: "", summary: "", failed: false, model: "", error: "", detail: "" };
  var JOB_DONE = { ok: 1, skip: 1, fail: 1, stop: 1 };
  function jobStart(title, items, opts) {
    opts = opts || {};
    var d = $("dock");
    if (!d) return;
    JOB.on = true;
    JOB.stopped = false;
    JOB.indet = !!opts.indet;
    JOB.total = (items || []).length;
    JOB.done = 0;
    JOB.startedAt = Date.now();
    JOB.endedAt = 0;
    JOB.title = title || "AI 任务";
    JOB.step = opts.step || "";
    JOB.summary = "";
    JOB.failed = false;
    JOB.error = "";
    JOB.detail = "";
    JOB.model = opts.model || "";
    JOB.items = (items || []).map(function (it) {
      return { id: it.id, name: it.name || String(it.id), status: "wait", note: "" };
    });
    clearInterval(JOB.timer);
    clearTimeout(JOB.hideTimer);
    d.hidden = false;
    d.classList.remove("collapsed", "done");
    var bar = d.querySelector(".dock-bar");
    bar.classList.toggle("indet", JOB.indet);
    bar.classList.remove("failed");
    $("dock-title").textContent = title;
    $("dock-step").textContent = opts.step || "";
    $("dock-min").textContent = "▾";
    $("dock-elapsed").textContent = "0s";
    if ($("dock-stop")) { $("dock-stop").hidden = false; $("dock-stop").textContent = "停止"; $("dock-stop").disabled = false; }
    renderDock();
    JOB.timer = setInterval(function () {
      if (!JOB.on) return;
      $("dock-elapsed").textContent = Math.round((Date.now() - JOB.startedAt) / 1000) + "s";
    }, 1000);
  }
  function renderDock() {
    var box = $("dock-list");
    if (!box) return;
    JOB.done = JOB.items.filter(function (it) { return JOB_DONE[it.status]; }).length;
    var LABEL = { wait: "待处理", run: "进行中", ok: "完成", skip: "跳过", fail: "失败", stop: "已停止" };
    box.innerHTML = JOB.items.map(function (it) {
      var icon = it.status === "run" ? '<span class="spin"></span>' : "";
      var note = it.note || LABEL[it.status] || "";
      return '<li class="' + it.status + '">' + icon +
        '<span class="n">' + esc(it.name) + "</span>" +
        '<span class="s">' + esc(note) + "</span></li>";
    }).join("");
    $("dock-count").textContent = JOB.indet ? "" : JOB.done + " / " + JOB.total + " 条";
    if (!JOB.indet) {
      $("dock-fill").style.width = (JOB.total ? Math.round(JOB.done / JOB.total * 100) : 0) + "%";
    }
    var active = box.querySelector("li.run");
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: "nearest" }); } catch (e) { /* 老引擎不支持就算了 */ }
    }
  }
  function jobItem(id, status, note) {
    var it = JOB.items.filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    it.status = status;
    it.note = note || "";
    renderDock();
  }
  function jobStep(text) {
    JOB.step = text || "";
    var el = $("dock-step");
    if (el) { el.textContent = JOB.step; el.title = JOB.step; }   // 悬停能看全，点开有完整面板
  }
  function jobEnd(summary, failed, keep) {
    var d = $("dock");
    JOB.on = false;
    JOB.endedAt = Date.now();
    JOB.summary = summary || "";
    JOB.failed = !!failed;
    clearInterval(JOB.timer);
    JOB.timer = null;
    if ($("dock-stop")) $("dock-stop").hidden = true;
    if (!d) return;
    d.classList.add("done");
    var bar = d.querySelector(".dock-bar");
    bar.classList.remove("indet");
    if (failed) bar.classList.add("failed");
    jobStep(summary || "");
    $("dock-elapsed").textContent = Math.round((Date.now() - JOB.startedAt) / 1000) + "s";
    // 成功就自己收掉，别一直占着右下角；失败 / 被停止留着让人看结果
    if (!failed && !keep) {
      JOB.hideTimer = setTimeout(function () { if (!JOB.on) d.hidden = true; }, 6000);
    }
  }
  function wireDock() {
    if ($("dock-min")) $("dock-min").addEventListener("click", function () {
      var d = $("dock");
      d.classList.toggle("collapsed");
      $("dock-min").textContent = d.classList.contains("collapsed") ? "▴" : "▾";
    });
    if ($("dock-x")) $("dock-x").addEventListener("click", function () {
      if (JOB.on) { stopAiJob(); return; }
      $("dock").hidden = true;
    });
    if ($("dock-stop")) $("dock-stop").addEventListener("click", stopAiJob);
    // v0.8.9：小卡片只放得下一行，结果/报错看不全 —— 点「详情」或卡片空白处弹窗看全文
    if ($("dock-more")) $("dock-more").addEventListener("click", function (e) { e.stopPropagation(); showJobPanel(); });
    if ($("dock")) $("dock").addEventListener("click", function (e) {
      if (e.target.closest("button")) return;
      showJobPanel();
    });
    if ($("job-close")) $("job-close").addEventListener("click", closePanels);
    if ($("job-copy")) $("job-copy").addEventListener("click", function (e) { copyText(jobPlainText(), e.target); });
    if ($("ai-job-btn")) $("ai-job-btn").addEventListener("click", function () { showJobPanel(); });
  }

  /* --- AI 任务完整结果：小卡片放不下就弹窗（v0.8.9） --- */
  var JOB_STATUS = { wait: "待处理", run: "进行中", ok: "完成", skip: "跳过", fail: "失败", stop: "已停止", done: "完成" };
  function jobStatusLabel() {
    if (JOB.on) return "进行中";
    if (JOB.stopped) return "已停止";
    return JOB.failed ? "失败" : "完成";
  }
  function jobElapsedSec() {
    var end = JOB.endedAt || Date.now();
    return JOB.startedAt ? Math.round((end - JOB.startedAt) / 1000) : 0;
  }
  function jobPlainText() {
    var lines = [];
    lines.push(JOB.title || "AI 任务");
    lines.push([jobStatusLabel(), jobElapsedSec() + "s", JOB.model ? shortModel(JOB.model) : "",
      JOB.items.length ? JOB.items.length + " 条" : ""].filter(Boolean).join(" · "));
    if (JOB.summary || JOB.step) { lines.push(""); lines.push(JOB.summary || JOB.step); }
    if (JOB.error && (JOB.summary || "").indexOf(JOB.error.slice(0, 30)) < 0) { lines.push(""); lines.push("完整报错："); lines.push(JOB.error); }
    if (JOB.detail) { lines.push(""); lines.push("原始返回："); lines.push(JOB.detail); }
    if (JOB.items.length) {
      lines.push("");
      lines.push("—— 明细 ——");
      JOB.items.forEach(function (it, i) {
        var note = it.note || JOB_STATUS[it.status] || "";
        lines.push((i + 1) + ". " + it.name + (note ? " — " + note : ""));
      });
    }
    return lines.join("\n");
  }
  function showJobPanel() {
    if (!JOB.startedAt) { toast("还没有跑过 AI 任务"); return; }
    $("job-panel-title").textContent = JOB.title || "AI 任务";
    $("job-panel-meta").textContent = [jobStatusLabel(), jobElapsedSec() + "s",
      JOB.model ? shortModel(JOB.model) : "", JOB.items.length ? JOB.items.length + " 条" : ""]
      .filter(Boolean).join(" · ");
    $("job-panel-summary").textContent = JOB.summary || JOB.step || "（这次任务没有附加说明）";
    var extra = [];
    if (JOB.error && JOB.summary.indexOf(JOB.error.slice(0, 30)) < 0) extra.push("完整报错：\n" + JOB.error);
    if (JOB.detail) extra.push("原始返回：\n" + JOB.detail);
    if ($("job-panel-error")) {
      $("job-panel-error").textContent = extra.join("\n\n");
      $("job-panel-error").hidden = !extra.length;
    }
    var longText = (JOB.summary || "") + "\n" + (JOB.error || "");
    if ($("job-panel-list")) $("job-panel-list").classList.toggle("has-error", JOB.failed && longText.length > 0);
    $("job-panel-list").innerHTML = JOB.items.map(function (it) {
      var note = it.note || JOB_STATUS[it.status] || "";
      return '<li class="' + esc(it.status) + '"><span class="fj-name">' + esc(it.name) + "</span>" +
        '<span class="fj-note">' + esc(note) + "</span></li>";
    }).join("");
    if (!JOB.items.length) $("job-panel-list").innerHTML = '<li><span class="fj-note">这次任务是单个请求，没有逐条明细。</span></li>';
    openPanel("job-panel");
  }

  /* --- AI 任务的中断与超时（v0.7.5） --- */
  function aiBeginJob() {
    AI.ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    JOB.stopped = false;
    return AI.ctrl;
  }
  // 每个请求单独的超时信号 + 任务级中断信号，任一触发都断
  function aiSignal() {
    var list = [];
    if (AI.ctrl) list.push(AI.ctrl.signal);
    var ms = Math.max(15, Number(AI.timeoutSec) || 120) * 1000;
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) list.push(AbortSignal.timeout(ms));
    if (!list.length) return undefined;
    if (list.length === 1) return list[0];
    if (AbortSignal.any) return AbortSignal.any(list);
    return list[0];
  }
  // 停止：断掉在途请求；已经拿到的结果照常保留
  function stopAiJob() {
    if (!JOB.on) return;
    JOB.stopped = true;
    if ($("dock-stop")) { $("dock-stop").disabled = true; $("dock-stop").textContent = "停止中…"; }
    if (AI.ctrl) { try { AI.ctrl.abort(); } catch (e) { /* 已结束 */ } }
    jobStep("正在停止：断开在途请求…");
    toast("已发送停止，正在断开当前请求…");
  }
  // 把 AbortError / TimeoutError 翻译成条目备注
  function aiErrNote(err) {
    var n = (err && err.name) || "";
    // 原始返回（可能是一整段上游报错 JSON）留给任务详情弹窗
    JOB.detail = err && err.detail ? String(err.detail) : "";
    if (JOB.stopped || n === "AbortError") return "已停止";
    if (n === "TimeoutError") return "超时（" + (Number(AI.timeoutSec) || 120) + "s）";
    var msg = String((err && err.message) || err);
    JOB.error = msg;   // 不截断的那份，给详情弹窗
    if (/已停止/.test(msg)) return "已停止";
    if (/超时/.test(msg)) return msg.slice(0, 40);
    return msg.slice(0, 220);   // 卡片自己会省略号截断；详情弹窗里要能读到完整句子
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
  function builtinIcon(url, type, title) {
    var host = "";
    try { host = new URL(canonicalizeUrl(url)).hostname.toLowerCase(); } catch (e) { /* ignore */ }
    if (type === "提示词") return svgDataUri(SPARK_MARK, "#f3ece0");
    if (host === "github.com" || /skill/i.test(type || "") || /skill/i.test(url || "")) return svgDataUri(GH_MARK, "#fff");
    if (host === "x.com" || host === "twitter.com") return svgDataUri(X_MARK, "#fff");
    if (host === "arxiv.org" || type === "论文") return svgDataUri(DOC_MARK, "#eef2f6");
    var plat = platformForHost(host);
    var STYLE = { "抖音": ["抖", "#161823"], "小红书": ["红", "#ff2442"], "B站": ["B", "#00aeec"], "微信公众号": ["微", "#07c160"], "知乎": ["知", "#056de8"] };
    if (plat && STYLE[plat.type]) return letterSvg(STYLE[plat.type][0], STYLE[plat.type][1]);
    // 兜底预设图标（与 lib.js 对齐）：没有可抓链接时也按类型给底色 + 首字
    var TYPE_BG = { "笔记": "#6b5b95", "其他": "#7a7468", "推特": "#111", "论文": "#3f5a7a", "GitHub 仓库": "#24292f", "Skill": "#4d7a52", "提示词": "#8a6d3b" };
    var ch = String(title || type || "").trim().slice(0, 1).toUpperCase() || "?";
    return letterSvg(/^[\w\u4e00-\u9fff]$/.test(ch) ? ch : "•", TYPE_BG[type] || "#7a7468");
  }
  // 图标是不是占位的（没抓过真实 favicon / 头像）
  function isPlaceholderIcon(r) {
    if (!r) return false;
    if (!r.icon) return true;
    if (r.iconKind === "remote") return false;
    if (r.iconKind === "preset") return true;
    return r.icon === builtinIcon(r.url, r.type, r.title);
  }
  function starBadgeNum(n) {
    return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n);
  }
  function fillIcon(r) {
    if (!r.icon) {
      var bi = builtinIcon(r.url, r.type, r.title);
      if (bi) { r.icon = bi; r.iconKind = "preset"; }
    }
  }

  /* --- 图标补齐（v0.7.5）：有完整 URL → 该站 favicon；GitHub → 作者头像；
         抓不到 / 没有链接 → 按类型的预设图标。服务端抓，页面只收 data URI。 --- */
  var iconHydrating = false;
  function hydrateIcons(opts) {
    opts = opts || {};
    if (!state) return Promise.resolve({ filled: 0, total: 0 });
    if (iconHydrating && !opts.force) return Promise.resolve({ filled: 0, total: 0 });
    var targets = state.resources.filter(function (r) {
      if (!r || !r.url) return false;          // 没有完整链接：直接用预设图标，不联网
      return !!opts.force || isPlaceholderIcon(r);
    });
    if (!targets.length) return Promise.resolve({ filled: 0, total: 0 });
    iconHydrating = true;
    var filled = 0;
    var chunks = [];
    for (var i = 0; i < targets.length; i += 12) chunks.push(targets.slice(i, i + 12));
    return chunks.reduce(function (chain, chunk) {
      return chain.then(function () {
        return api("/api/icons", {
          body: {
            force: !!opts.force,
            targets: chunk.map(function (r) { return { id: r.id, url: r.url, type: r.type, title: r.title }; }),
          },
        }).then(function (data) {
          var icons = data.icons || {};
          Object.keys(icons).forEach(function (id) {
            var hit = icons[id];
            var r = state.resources.filter(function (x) { return String(x.id) === String(id); })[0];
            if (!r || !hit) return;
            if (hit.kind === "remote") { r.icon = hit.icon; r.iconKind = "remote"; filled++; }
            else if (r.iconKind !== "remote") { r.icon = hit.icon; r.iconKind = "preset"; }
          });
          render();
        });
      });
    }, Promise.resolve()).then(function () {
      iconHydrating = false;
      if (filled) scheduleSave();
      return { filled: filled, total: targets.length };
    }, function (err) {
      iconHydrating = false;
      throw err;
    });
  }

  /* --- metadata state (page CANNOT fetch; agent side does the network work) ---
     See the header note: the page has no outbound network. It flags resources whose
     remote metadata is still missing (`pendingEnrich`) and hands the work to the
     agent-side `enrich` tool, which runs in the plugin host outside the sandbox. */
  function parseOwnerRepo(url) {
    var m = String(url || "").match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    if (!m) return null;
    return { owner: m[1], repo: m[2].replace(/\.git$/i, "") };
  }
  // --- Page-side metadata -------------------------------------------------
  // The magpie plugin page runs in a sandbox with `connect-src 'none'`:
  // it cannot fetch github.com, so the page itself can NEVER reach the
  // network. All remote metadata (stars, repo description/topics, SKILL.md
  // name/description, real avatars) is fetched by the agent-side tool host,
  // which runs outside the sandbox. The page marks what still needs filling
  // in (`pendingEnrich`) and shows it; the agent tool `enrich` completes it.
  //
  // What the page CAN do offline: derive a title/type/source from the URL,
  // and render built-in brand icons (inline SVG, no network).
  function parseOwnerRepo(url) {
    var m = String(url || "").match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    if (!m) return null;
    return { owner: m[1], repo: m[2].replace(/\.git$/i, "") };
  }
  // Does this resource still need agent-side enrichment?
  function needsEnrich(r) {
    if (!r || !r.url) return false;
    if (r.pendingEnrich) return true;
    var isSkill = r.type === "Skill" || /skill/i.test(r.url || "");
    if (parseOwnerRepo(r.url) && r.stars == null) return true;
    if (isSkill && !r.skillName) return true;
    // A missing repoMeta alone is not a visible gap: description/topics are a
    // bonus. Only flag it when the entry has no summary either.
    if (parseOwnerRepo(r.url) && !r.repoMeta && !r.summary) return true;
    return false;
  }
  // Mark resources as awaiting agent-side enrichment.
  function markPending(r) {
    if (!r || !r.url) return;
    r.pendingEnrich = true;
  }
  // 该不该让模型补：本地就能判断的缺口（没有用途 / 没有标签 / 没分环节）+ 远程缺口
  function needsAiEnrich(r) {
    if (!r) return false;
    if (r.url && (!r.summary || !(r.tags || []).length || !stagesOf(r).length)) return true;
    return needsEnrich(r);
  }
  // Which fields are still missing for a resource.
  function enrichMissingList(r) {
    var missing = [];
    if (parseOwnerRepo(r.url) && r.stars == null) missing.push("star 数");
    if (parseOwnerRepo(r.url) && !r.repoMeta && !r.summary) missing.push("仓库描述与 topics");
    if ((r.type === "Skill" || /skill/i.test(r.url || "")) && !r.skillName) missing.push("SKILL.md 的 name/description");
    if (!r.summary) missing.push("一句话用途");
    return missing;
  }
  // Build a copy-paste instruction that lets any agent fill the gaps.
  function buildEnrichInstruction(list) {
    var lines = [];
    lines.push("请帮我补全科研资源库（research-library）里这几条资源的元信息：");
    lines.push("");
    list.forEach(function (r) {
      var missing = enrichMissingList(r);
      lines.push("- " + (r.url || r.title) + (missing.length ? "（缺：" + missing.join("、") + "）" : ""));
    });
    lines.push("");
    lines.push("做法：对每条调用 research-library 的 enrich 工具（可指定 ids），或用 add 传同样的 url；");
    lines.push("GitHub 仓库只需给地址，star、仓库描述、topics、README 摘要、SKILL.md 名称与描述都会自动抓取，不必手工描述。");
    return lines.join("\n");
  }
  function nowIso() { return new Date().toISOString(); }
  function touch(r) { r.updatedAt = nowIso(); }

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
      shareCode: shareCode, status: "", share: true
    };
  }
  function isDuplicateDraft(d) {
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
  function parsePaste(text) {
    var rawText = String(text || "").trim();
    if (!rawText) return [];
    var lines = rawText.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    var itemLines = lines.filter(isItemLine);
    var units;
    // 只有「一行一个链接 / 口令」才按行拆成多条；markdown 文档、长段落、笔记整段算一条
    if (itemLines.length >= 2) {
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
        if (!perLine) draft.notes = unit;          // 整段粘贴：正文留在备注里
        draft.duplicate = !!seen[key] || isDuplicateDraft(draft);
        seen[key] = true;
        return draft;
      }
      // v0.8.7：只贴了一条链接（哪怕整段只有一行、前后没别的）也要认成链接资源，
      // 否则「元信息的链接」会空着，图标 / star / AI 补全都无从下手
      var linkHits = unit.match(/https?:\/\/[^\s"'<>]+/g) || [];
      var loneLink = !perLine && lines.length === 1 && linkHits.length === 1 &&
        unit.replace(linkHits[0], "").replace(/[()（）\[\]<>、,，。:：;；\-|·\s]/g, "").length <= 40;
      var mdx = unit.match(/\[([^\]]{1,120})\]\((https?:\/\/[^)\s]+)\)/);
      var m = mdx ? [mdx[2]] : (perLine ? unit.match(/https?:\/\/[^\s"'<>]+/) : (loneLink ? [linkHits[0]] : null));
      if (!m) {
        return {
          raw: unit, url: "", title: u.hint || mdTitle(unit), type: "笔记", source: "",
          notes: lines.length > 1 ? unit : "", duplicate: false
        };
      }
      var url = canonicalizeUrl(m[0]);
      var d = deriveFromUrl(url);
      var dup = !!seen[url] || state.resources.some(function (r) {
        return r.url && canonicalizeUrl(r.url) === url;
      });
      seen[url] = true;
      var linkOnly = perLine || loneLink;
      var title = mdx ? mdx[1].replace(/[*_`]/g, "").trim()
        : (linkOnly ? (u.hint || d.title) : mdTitle(unit));
      return {
        raw: unit, url: url, title: title,
        type: linkOnly ? d.type : "笔记", source: d.source, tags: d.tags || [],
        notes: linkOnly ? "" : unit, duplicate: dup
      };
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
        r.shareCode || "", r.notes || "", r.skillName || "",
        collectionName(r.collectionId)].concat(r.tags || [], r.repoTopics || []).join(" ").toLowerCase();
      return pq.terms.every(function (t) { return hay.indexOf(t) >= 0; });
    });
  }
  function sorted(list) {
    var by = {
      recent: function (a, b) { return String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || b.id - a.id; },
      used: function (a, b) { return String(b.lastUsedAt || "").localeCompare(String(a.lastUsedAt || "")); },
      rating: function (a, b) { return (b.rating || 0) - (a.rating || 0); },
      useCount: function (a, b) { return (b.useCount || 0) - (a.useCount || 0); },
      // star 多的在前；没有 star 的（提示词、笔记、非 GitHub 链接）排最后
      stars: function (a, b) {
        var x = typeof a.stars === "number" ? a.stars : -1;
        var y = typeof b.stars === "number" ? b.stars : -1;
        return (y - x) || String(a.title).localeCompare(String(b.title), "zh");
      },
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
  // v0.8.7：一个资源可同时挂在多个科研环节（拓扑图里跨泳道出现）。
  // r.stages 是真相源，r.stage 只是「主环节」= stages[0]，给老代码和 agent 工具用。
  function stagesOf(r) {
    var list = Array.isArray(r.stages) ? r.stages.filter(function (s) { return !!stageById(s); }) : [];
    if (!list.length && r.stage && stageById(r.stage)) list = [r.stage];
    return list;
  }
  function setResourceStages(r, ids) {
    var ordered = [];
    sortedStages().forEach(function (st) { if (ids.indexOf(st.id) >= 0) ordered.push(st.id); });
    r.stages = ordered;
    r.stage = ordered[0] || null;
    touch(r);
  }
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
      // 多环节收敛：stages 里只留合法环节，主环节 stage 跟着 stages[0] 走
      var list = (Array.isArray(r.stages) ? r.stages : []).filter(function (s) { return stageIds[s]; });
      if (!list.length && r.stage && stageIds[r.stage]) list = [r.stage];
      if (!list.length) {
        var fromSeed = (r.url && seedStageByUrl[canonicalizeUrl(r.url)]) || seedStageById[r.id];
        var inferred = (fromSeed && stageIds[fromSeed]) ? fromSeed : inferStage(r);
        if (inferred) list = [inferred];
      }
      if (JSON.stringify(list) !== JSON.stringify(r.stages)) { r.stages = list; changed++; }
      var primary = list[0] || null;
      if (r.stage !== primary) { r.stage = primary; changed++; }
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
    state.resources.forEach(function (r) {
      var before = (r.stages || []).length;
      if (Array.isArray(r.stages)) r.stages = r.stages.filter(function (x) { return x !== id; });
      r.stage = (r.stages && r.stages[0]) || null;
      if (before !== (r.stages || []).length) moved++;
    });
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
  // v0.8.7：多环节用胶囊多选，比 <select multiple> 直观
  function stageChipsHtml(selectedIds, idAttr) {
    var sel = selectedIds || [];
    return '<div class="stage-chips" id="' + esc(idAttr) + '">' +
      sortedStages().map(function (st) {
        var on = sel.indexOf(st.id) >= 0;
        return '<button type="button" class="chip' + (on ? " on" : "") + '" data-stage="' + esc(st.id) + '"' +
          ' aria-pressed="' + (on ? "true" : "false") + '">' +
          '<span class="sdot" style="background:' + esc(st.color || "#a39b8c") + '"></span>' + esc(st.name) + "</button>";
      }).join("") +
      '<button type="button" class="chip chip-none' + (sel.length ? "" : " on") + '" data-stage=""' +
      ' aria-pressed="' + (sel.length ? "false" : "true") + '">未归类</button>' +
      "</div>";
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
    if (!state) return;
    $("save-state").textContent = "保存中…";
    api("/api/library", {
      body: { library: state, ui: ui, settings: { aiAuto: AI.auto, aiTimeoutSec: AI.timeoutSec, ...(AI.model ? { aiModel: AI.model } : {}) } },
    }).then(function () {
      $("save-state").textContent = "已保存";
    }).catch(function (err) {
      $("save-state").textContent = "保存失败：" + (err.message || err);
      if (err.status !== 403) saveTimer = setTimeout(saveNow, 2500);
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
    // v0.7.6：拓扑图 tab 独占一屏 —— 页面不再往下续资源库列表，画布铺满剩余高度
    document.body.classList.toggle("topo-mode", ui.mode === "topo");
    $("batch-btn").hidden = ui.mode === "topo";
    $("type-filter").hidden = ui.mode === "topo";
    $("sort").hidden = ui.mode === "topo";
    document.querySelector(".view-toggle").hidden = ui.mode === "topo";
    $("stats-strip").hidden = ui.mode === "topo";
    $("tag-row").hidden = ui.mode === "topo";
    var stageBox = $("add-stages");
    if (stageBox) {
      // 多环节胶囊：保留用户已经点选的，重建按钮（环节可能刚被改名/新增）
      var picked = Array.from(stageBox.querySelectorAll(".chip.on")).map(function (b) { return b.dataset.stage; })
        .filter(Boolean);
      stageBox.outerHTML = stageChipsHtml(picked, "add-stages");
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
      openPanel("manage-panel"); renderManage();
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
  // v0.7.5：star 数做成卡片上的独立徽标（每张卡都显示）。
  // GitHub 仓库有数就显示数；还没抓到的显示「★ –」；非 GitHub 的来源说明它没有 star。
  function starBadgeHtml(r) {
    var isRepo = !!parseOwnerRepo(r.url);
    if (typeof r.stars === "number") {
      var tip = "GitHub star " + r.stars + (r.starsSource === "shields" ? "（shields 近似值）" : "") +
        (r.starsAt ? " · 更新于 " + String(r.starsAt).slice(0, 10) : "");
      return '<span class="star-badge' + (r.starsSource === "shields" ? " approx" : "") + '" title="' + esc(tip) + '">★ ' +
        starBadgeNum(r.stars) + "</span>";
    }
    if (isRepo) return '<span class="star-badge muted" title="还没取到 star：点「AI 补全元信息」或详情里的重新解析">★ –</span>';
    return '<span class="star-badge muted none" title="这个来源没有 star 数">★ –</span>';
  }
  function cardHtml(r) {
    var check = batch.on
      ? '<span class="check' + (batch.selected[r.id] ? " on" : "") + '" aria-hidden="true">' +
        (batch.selected[r.id] ? "✓" : "") + "</span>" : "";
    var pin = r.pinned ? '<span class="pin" title="已置顶">📌</span>' : "";
    var meta = '<span class="tname">' + esc(r.type) + "</span>" + (r.source ? " · " + esc(r.source) : "") + " · " + esc(collectionName(r.collectionId)) +
      (r.useCount ? " · 用过 " + r.useCount + " 次" : "") +
      (needsEnrich(r) ? ' · <span class="pending-flag" title="远端元信息还缺，点「AI 补全元信息」或让 agent 跑 enrich">待补全</span>' : "");
    var tags = (r.tags || []).length
      ? '<span class="tags">' + r.tags.map(function (t) { return '<span class="tag">' + esc(t) + "</span>"; }).join("") + "</span>" : "";
    var foot = '<span class="card-foot">' + stars(r.rating || 0) +
      (r.status ? '<span class="status s-' + esc(r.status) + '">' + esc(r.status) + "</span>" : "") + "</span>";
    var tc = ' style="--tc:' + esc(typeColor(r.type)) + '"';
    if (ui.view === "list") {
      return '<button type="button" class="row-item" data-id="' + r.id + '"' + tc + ">" + check + iconHtml(r, "icon-sm") +
        '<span class="row-main"><span class="card-title">' + pin + esc(r.title) + "</span>" +
        '<span class="card-meta" style="display:block">' + meta + "</span></span>" + starBadgeHtml(r) + tags + foot + "</button>";
    }
    return '<button type="button" class="card" data-id="' + r.id + '"' + tc + ">" + check +
      '<span class="card-head">' + iconHtml(r) +
      '<span class="card-head-text"><span class="card-title">' + pin + esc(r.title) + "</span>" +
      '<span class="card-meta" style="display:block">' + meta + "</span></span>" + starBadgeHtml(r) + "</span>" +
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
        $("empty-add").addEventListener("click", function () { openPanel("add-panel"); });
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
    if (!state.collections.length) {
      $("manage-list").innerHTML = '<p class="hint">还没有集合。在下方新建，或直接把资源放在「未分类」。</p>';
      return;
    }
    // v0.7.6：只留「改名 + 条数 + 删除」，颜色按建库顺序自动分配，不再让用户逐项设图标/描述/颜色
    $("manage-list").innerHTML = state.collections.map(function (c) {
      var n = state.resources.filter(function (r) { return r.collectionId === c.id; }).length;
      return '<div class="manage-row" data-id="' + c.id + '">' +
        '<span class="dot" style="background:' + esc(c.color || "#7a7468") + '"></span>' +
        '<input class="m-name" type="text" value="' + esc(c.name) + '" aria-label="集合名">' +
        '<span class="ops"><span class="cnt">' + n + ' 条</span>' +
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
    document.body.classList.remove("detail-open");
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
      return '<div class="rel-row">' +
        '<select class="rel-kind k-' + esc(e.kind) + '" data-edge="' + esc(e.id) + '" aria-label="关系类型">' +
          Object.keys(EDGE_KINDS).map(function (k) {
            return '<option value="' + k + '"' + (k === e.kind ? " selected" : "") + ">" + EDGE_KINDS[k] + "</option>";
          }).join("") +
        "</select>" +
        '<button type="button" class="rel-title" data-open="' + other + '">' + arrow + " " +
          esc(titleOf(other)) + "</button>" +
        '<input class="rel-label" type="text" data-edge="' + esc(e.id) + '" value="' + esc(e.label || "") +
          '" placeholder="标签" aria-label="关系标签">' +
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
      (r.icon ? "" : '<div class="icon-hint">暂无真实图标 — 页面沙箱无外网，让 agent 跑 enrich 补上</div>') +
      (needsEnrich(r) ? '<div class="icon-hint">待补全：' + esc(enrichMissingList(r).join("、")) + " — 由 agent 侧 enrich 工具补齐</div>" : "") +
      "<h2>" + (r.pinned ? "📌 " : "") + esc(r.title) + "</h2>" +
      '<div class="card-meta">' + esc(r.type) + (r.source ? " · " + esc(r.source) : "") +
        (r.skillName && r.skillName !== r.title ? " · Skill: " + esc(r.skillName) : "") +
        (r.stars != null ? " · ★ " + starBadgeNum(r.stars) + " GitHub stars" : "") +
        (r.useCount ? " · 用过 " + r.useCount + " 次" : "") +
        (r.lastUsedAt ? " · 最近使用 " + esc(r.lastUsedAt.slice(0, 10)) : "") + "</div>" +
      '<div class="row detail-actions">' +
        (r.url ? '<button type="button" id="d-open-url" class="btn-link" title="用系统默认浏览器打开">打开链接</button>' +
          '<button type="button" id="d-copy-url">复制链接</button>' : "") +
        (r.shareCode ? '<button type="button" id="d-copy-code">复制口令</button>' : "") +
        (r.prompt ? '<button type="button" id="d-copy-prompt" class="accent">复制提示词</button>' : "") +
        (r.url ? '<button type="button" id="d-ai" class="accent" title="抓线上材料，用 magpie 的模型补一句话用途、标签、环节">AI 补全这条</button>' : "") +
        (r.url ? '<button type="button" id="d-reai" title="重新抓线上材料，覆盖这条的用途 / 场景 / 标签 / 环节 / star（纠正上次解析错的）">AI 重抓这条</button>' : "") +
        (r.url ? '<button type="button" id="d-reparse" title="只标记待补全，交给 agent 的 enrich 工具">交给 agent 补全</button>' : "") +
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
      '<div class="field"><div class="k">科研环节（拓扑图泳道，可多选；点掉的环节不会再出现在图里）</div>' +
        stageChipsHtml(stagesOf(r), "d-stages") +
        '<p class="hint stage-hint">选两个以上环节时，拓扑图会在每个环节各画一份；主环节（最靠左的那个）之外的那几份是虚线镜像。</p>' + "</div>" +
      relationsHtml(r) +
      '<div class="grid2">' +
        '<div class="field"><div class="k">状态</div><select id="d-status">' +
          ['<option value="">—（不标）</option>'].concat(
            statuses.map(function (s) {
              return '<option value="' + esc(s) + '"' + (s === r.status ? " selected" : "") + ">" + esc(s) + "</option>";
            })).join("") +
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
    document.body.classList.add("detail-open");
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
        markPending(r);
        render(); scheduleSave();
        toast("链接已更新，标记为待 agent 补全（页面沙箱无外网）");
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
    // 多环节：点胶囊切换归属（至少留一个；全取消就是未归类）
    Array.from($("detail-body").querySelectorAll("#d-stages .chip")).forEach(function (b) {
      b.addEventListener("click", function () {
        var sid = b.dataset.stage || "";
        var ids = stagesOf(r).slice();
        var i = sid ? ids.indexOf(sid) : -1;
        if (sid) {
          if (i >= 0) ids.splice(i, 1); else ids.push(sid);
        } else {
          ids = [];
        }
        setResourceStages(r, ids);
        scheduleSave(); render();
        var next = stagesOf(r);
        openDetail(r.id);
        toast(next.length
          ? "环节：" + next.map(stageName).join(" + ") + (next.length > 1 ? "（主环节 " + stageName(next[0]) + "）" : "")
          : "已设为未归类");
      });
    });
    Array.from($("detail-body").querySelectorAll(".rel-del")).forEach(function (b) {
      b.addEventListener("click", function () {
        state.edges = (state.edges || []).filter(function (e) { return e.id !== b.dataset.edge; });
        scheduleSave(); render(); openDetail(r.id); toast("已删除关系");
      });
    });
    // 抽屉里直接改已有关系：胶囊即下拉改类型，右侧小框改标签，点标题跳到对方资源
    Array.from($("detail-body").querySelectorAll(".rel-title")).forEach(function (b) {
      b.addEventListener("click", function () { openDetail(Number(b.dataset.open)); });
    });
    Array.from($("detail-body").querySelectorAll("select.rel-kind")).forEach(function (s) {
      s.addEventListener("change", function () {
        var e = (state.edges || []).filter(function (x) { return x.id === s.dataset.edge; })[0];
        if (!e) return;
        e.kind = s.value;
        // 改成和已有关系同向同类型 → 合并，不留重复
        var dup = (state.edges || []).filter(function (x) {
          return x !== e && x.from === e.from && x.to === e.to && x.kind === e.kind;
        })[0];
        if (dup) state.edges = state.edges.filter(function (x) { return x !== dup; });
        scheduleSave(); render(); openDetail(r.id);
        toast("关系改为「" + EDGE_KINDS[e.kind] + "」" + (dup ? "（与同类关系合并）" : ""));
      });
    });
    Array.from($("detail-body").querySelectorAll(".rel-label")).forEach(function (i) {
      var apply = function () {
        var e = (state.edges || []).filter(function (x) { return x.id === i.dataset.edge; })[0];
        if (!e) return;
        var v = i.value.trim();
        if ((e.label || "") === v) return;
        e.label = v; scheduleSave(); render();
      };
      i.addEventListener("change", apply);
      i.addEventListener("blur", apply);
      i.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") { ev.preventDefault(); i.blur(); }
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
    // v0.9.0：插件页跑在 sandbox="allow-scripts" 的 iframe 里，target=_blank 会被静默拦掉，
    // 所以「打开链接」交给本地服务去喊系统默认浏览器；万一失败，顺手把链接复制好。
    var ou = $("d-open-url");
    if (ou) ou.addEventListener("click", function () {
      ou.disabled = true;
      api("/api/open", { body: { url: r.url } }).then(function () {
        toast("已在默认浏览器打开");
      }).catch(function (err) {
        copyText(r.url, ou);
        toast("打不开（" + ((err && err.message) || err) + "），链接已复制");
      }).then(function () { setTimeout(function () { ou.disabled = false; }, 400); });
    });
    var ccode = $("d-copy-code"); if (ccode) ccode.addEventListener("click", function () { copyText(r.shareCode, ccode); });
    var cpr = $("d-copy-prompt"); if (cpr) cpr.addEventListener("click", function () { copyText(r.prompt, cpr); });
    var cc = $("d-copy-cmd"); if (cc) cc.addEventListener("click", function () { copyText(r.command, cc); });
    var dai = $("d-ai"); if (dai) dai.addEventListener("click", function () {
      if (AI.busy) { toast("上一个 AI 任务还在跑，进度在右下角"); return; }
      // 抽屉留着不关：按钮就地变成「补全中…」，具体进度在右下角进度卡里逐条走
      dai.disabled = true;
      dai.textContent = "补全中…";
      if (!aiEnrich([r.id], {})) { dai.disabled = false; dai.textContent = "AI 补全这条"; }
    });
    var dreai = $("d-reai"); if (dreai) dreai.addEventListener("click", function () {
      if (AI.busy) { toast("上一个 AI 任务还在跑，进度在右下角"); return; }
      dreai.disabled = true;
      dreai.textContent = "重抓中…";
      if (!aiEnrich([r.id], { force: true, undo: true })) { dreai.disabled = false; dreai.textContent = "AI 重抓这条"; }
    });
    var dre = $("d-reparse"); if (dre) dre.addEventListener("click", function () {
      markPending(r);
      touch(r); render(); scheduleSave();
      toast("已标记为待补全：agent 侧的 enrich 工具会接手（有 agent 在跑时它会一起处理）");
      openDetail(r.id);
    });
    $("d-use").addEventListener("click", function () {
      r.useCount = (r.useCount || 0) + 1;
      r.lastUsedAt = nowIso();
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
  // v0.8.7：AI 解析完先看清楚再导入 —— 每行把模型给出的标题/用途/标签/环节/集合都摊开
  function aiPreviewHtml(ai) {
    if (!ai) return "";
    var rows = [];
    if (ai.title) rows.push(["标题", ai.title]);
    if (ai.type) rows.push(["类型", ai.type]);
    if (ai.summary) rows.push(["用途", ai.summary]);
    if (ai.scenario) rows.push(["场景", ai.scenario]);
    if (ai.tags && ai.tags.length) rows.push(["标签", ai.tags.join(" / ")]);
    var stg = (ai.stages && ai.stages.length) ? ai.stages : (ai.stage ? [ai.stage] : []);
    if (stg.length) rows.push(["环节", stg.join(" + ")]);
    if (ai.collection) rows.push(["集合", ai.collection]);
    if (typeof ai.stars === "number") rows.push(["star", String(ai.stars)]);
    if (ai.skillName) rows.push(["SKILL", ai.skillName]);
    if (!rows.length) return "";
    return '<span class="ai-fields">' + rows.map(function (kv) {
      return '<span class="ai-kv"><b>' + esc(kv[0]) + "</b><span>" + esc(kv[1]) + "</span></span>";
    }).join("") + "</span>";
  }
  function renderAddPreview(entries) {
    if (!entries.length) { $("add-preview").innerHTML = ""; return; }
    $("add-preview").innerHTML = '<div class="preview">' + entries.map(function (e, i) {
      var aiHtml = aiPreviewHtml(e.ai);
      return '<label class="preview-row"><input type="checkbox" data-i="' + i + '"' +
        (e.duplicate ? " disabled" : " checked") + ">" +
        "<span><strong>" + esc(e.title) + "</strong> " +
        (e.share ? '<span class="share-badge">' + esc(e.type) + "</span> " : "") +
        '<span class="card-meta">' + esc(e.type) +
        (e.source && e.source !== e.type ? " · " + esc(e.source) : "") + (e.url ? " · " + esc(e.url) : "") +
        (e.shareCode ? " · 口令 " + esc(e.shareCode) : "") + "</span>" +
        (aiHtml || (e.ai && aiLine(e.ai) ? '<span class="ai-line">AI：' + esc(aiLine(e.ai)) + "</span>" : "")) +
        (e.share && !e.url ? ' <span class="dup">无链接，靠口令打开</span>' : "") +
        (e.duplicate ? ' <span class="dup">已在库中</span>' : "") + "</span></label>";
    }).join("") + (entries.some(function (e) { return e.ai; })
      ? '<p class="hint preview-hint">以上是 AI 解析结果，导入前可以改上面的类型 / 标题 / 环节；确认没问题再点「确认导入」。</p>' : "") + "</div>";
  }
  // 添加面板里已选的环节（多选胶囊）
  function selectedAddStages() {
    var box = $("add-stages");
    if (!box) return [];
    return Array.from(box.querySelectorAll(".chip.on")).map(function (b) { return b.dataset.stage; })
      .filter(function (x) { return x && stageById(x); });
  }
  // 粘贴内容里的第一个链接（提示词模式也用它当「元信息链接」）
  function firstUrlIn(text) {
    var hit = parsePaste(String(text || "")).filter(function (e) { return !!e.url; })[0];
    return hit ? hit.url : "";
  }
  function aiStageIds(ai) {
    var names = (ai && ai.stages && ai.stages.length) ? ai.stages : (ai && ai.stage ? [ai.stage] : []);
    return names.map(function (n) {
      var st = state.stages.filter(function (s) { return s.name === n || s.id === n; })[0];
      return st ? st.id : null;
    }).filter(Boolean);
  }
  // v0.8.8：AI 解析的结果不能因为关窗口就白跑一趟 —— 解析成功后把「表单 + 解析结果」
  // 一起写进 library.json 的 ui.addDraft，重开页面/插件时再捡回来。
  // 面板里的 DOM 在关面板时不会销毁（只是 hidden），所以「关添加面板」本来就不丢；
  // 真正会丢的是关掉 magpie 窗口、刷新插件页 —— 那份页面内存状态没有落盘，靠这里补。
  function draftSnapshot(entries) {
    return {
      at: nowIso(),
      form: {
        type: $("add-type") ? $("add-type").value : "",
        text: $("add-text") ? $("add-text").value : "",
        prompt: $("add-prompt") ? $("add-prompt").value : "",
        title: $("add-title") ? $("add-title").value : "",
        summary: $("add-summary") ? $("add-summary").value : "",
        scenario: $("add-scenario") ? $("add-scenario").value : "",
        tags: $("add-tags") ? $("add-tags").value : "",
        collection: $("add-collection") ? $("add-collection").value : "",
        stages: selectedAddStages(),
      },
      entries: entries.map(function (e) {
        return {
          raw: e.raw, url: e.url, title: e.title, type: e.type, source: e.source,
          notes: e.notes, prompt: e.prompt, shareCode: e.shareCode,
          tags: (e.tags || []).slice(), share: !!e.share, duplicate: !!e.duplicate,
          ai: e.ai || null,
        };
      }),
    };
  }
  function stashAddDraft(entries) {
    if (!entries || !entries.length) return;
    ui.addDraft = draftSnapshot(entries);
    saveNow();   // 立刻落盘（不等 1.2s 防抖），关窗/刷新的窗口期尽量短
  }
  function clearAddDraft(quiet) {
    ui.addDraft = null;
    addDraft = { key: "", entries: null };
    ["add-text", "add-title", "add-summary", "add-scenario", "add-tags", "add-prompt"].forEach(function (i) { if ($(i)) $(i).value = ""; });
    if ($("add-preview")) $("add-preview").innerHTML = "";
    if (!quiet && $("add-notice")) $("add-notice").textContent = "已清空。";
    api("/api/ai/parse/last", { method: "DELETE" }).catch(function () {});
    saveNow();
  }
  // 重开添加面板时：内存里没有草稿、但库里有上次没导入的解析结果 → 还原表单和预览
  function restoreAddDraft() {
    var d = ui.addDraft;
    if (!d || !d.entries || !d.entries.length) return false;
    if (addDraft.entries) return false;   // 内存里还有，别覆盖用户正在改的
    var f = d.form || {};
    if ($("add-type") && f.type) $("add-type").value = f.type;
    var isPrompt = $("add-type") && $("add-type").value === "提示词";
    if ($("add-prompt-wrap")) $("add-prompt-wrap").hidden = !isPrompt;
    if ($("add-text") && $("add-text").closest("label")) $("add-text").closest("label").hidden = isPrompt;
    if ($("add-preview-btn")) $("add-preview-btn").hidden = isPrompt;
    if ($("add-preview")) $("add-preview").hidden = isPrompt;
    if ($("add-text")) $("add-text").value = f.text || "";
    if ($("add-prompt")) $("add-prompt").value = f.prompt || "";
    if ($("add-title")) $("add-title").value = f.title || "";
    if ($("add-summary")) $("add-summary").value = f.summary || "";
    if ($("add-scenario")) $("add-scenario").value = f.scenario || "";
    if ($("add-tags")) $("add-tags").value = f.tags || "";
    render();                                  // 环节胶囊按当前环节重建
    if (f.collection !== undefined && $("add-collection")) $("add-collection").value = f.collection;
    if (f.stages && f.stages.length) {
      Array.from($("add-stages").querySelectorAll(".chip")).forEach(function (b) {
        var on = f.stages.indexOf(b.dataset.stage) >= 0;
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
    }
    addDraft = { key: addKey(), entries: d.entries };
    renderAddPreview(d.entries);
    var when = String(d.at || "").slice(5, 16).replace("T", " ");
    var tip = document.createElement("p");
    tip.className = "hint preview-hint";
    tip.id = "add-restore-tip";
    tip.textContent = "上面是上次" + (when ? "（" + when + "）" : "") +
      "的解析结果，还没导入，已经填回来了 —— 确认导入，或点「清空」丢掉。";
    $("add-preview").appendChild(tip);
    return true;
  }
  // 页面起来时问一次服务端：上次解析的存档还在不在（解析途中关窗口也能捡回来）
  function pickLastParse() {
    if (ui.addDraft || addDraft.entries) return;
    api("/api/ai/parse/last").then(function (data) {
      var d = data && data.draft;
      if (!d || !d.items || !d.items.length) return;
      if (ui.addDraft || addDraft.entries) return;   // 这期间用户自己解析过了，别抢
      var ins = d.in || [];
      var entries = ins.map(function (it, i) {
        var hit = d.items.filter(function (x) { return Number(x.i) === i; })[0] || null;
        return {
          raw: it.text || it.url || "",
          url: it.url || "",
          title: it.title || (hit && hit.title) || it.url || ("第 " + (i + 1) + " 条"),
          type: it.type || "", tags: [], ai: hit,
        };
      });
      var isPrompt = ins.length === 1 && ins[0].type === "提示词";
      var text = ins.map(function (it) { return it.text || it.url || ""; }).filter(Boolean).join("\n");
      ui.addDraft = {
        at: d.at,
        form: {
          type: isPrompt ? "提示词" : "", text: isPrompt ? "" : text,
          prompt: isPrompt ? (ins[0].text || "") : "",
          title: "", summary: "", scenario: "", tags: "", collection: "", stages: [],
        },
        entries: entries,
      };
      scheduleSave();
      toast("上次 AI 解析的结果还在，点「添加资源」接着导入");
    }).catch(function () { /* 没有就没有 */ });
  }
  function submitAdd() {
    var typeSel = $("add-type") ? $("add-type").value : "";
    var entries;
    if (typeSel === "提示词") {
      // Prompt mode: the whole textarea is one prompt resource (not URL parsing).
      var body = $("add-prompt").value.trim();
      if (!body) { $("add-notice").textContent = "先填写提示词正文。"; return; }
      var firstLine = body.split(/\r?\n/)[0].trim().slice(0, 80) || "未命名提示词";
      // v0.8.7：上面那一栏如果贴了链接，它就是这条提示词的「元信息链接」
      // （图标 / star / AI 抓取都靠它），不再留空
      var promptUrl = firstUrlIn($("add-text").value);
      entries = [{ raw: body, url: promptUrl, title: firstLine, type: "提示词", source: "", prompt: body, tags: [] }];
    } else {
      entries = addDraft.key === addKey() && addDraft.entries
        ? addDraft.entries.slice()
        : parsePaste($("add-text").value);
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
      var ai = e.ai || {};
      var finalType = typeSel && typeSel !== "提示词" ? typeSel : (ai.type || e.type);
      var aiCol = ai.collection ? state.collections.filter(function (c) { return c.name === ai.collection; })[0] : null;
      var picked = selectedAddStages();
      var fromAi = aiStageIds(ai);
      var stageIds = picked.length ? picked : (fromAi.length ? fromAi
        : [inferStage({ tags: finalTags, title: e.title, summary: finalSummary })].filter(Boolean));
      var finalTags = tags.length ? tags : (ai.tags && ai.tags.length ? ai.tags : (e.tags || []));
      var finalSummary = (single ? $("add-summary").value.trim() : "") || ai.summary || "";
      var finalScenario = (single ? $("add-scenario").value.trim() : "") || ai.scenario || "";
      var r = {
        id: id,
        title: (single && $("add-title").value.trim()) || ai.title || e.title,
        type: finalType, url: e.url,
        collectionId: collectionId != null ? collectionId : (aiCol ? aiCol.id : (e.share && inbox ? inbox.id : null)),
        status: "", rating: 3, source: e.source,
        summary: finalSummary,
        scenario: finalScenario,
        tags: finalTags,
        command: "", notes: e.notes || (e.url ? "" : e.raw), shareCode: e.shareCode || "",
        prompt: e.prompt || "", stars: typeof ai.stars === "number" ? ai.stars : null, starsAt: null,
        skillName: ai.skillName || "", metaAt: ai.summary ? nowIso() : null,
        icon: e.url ? (seedIcons[e.url] || "") : "",
        stage: stageIds[0] || null,
        stages: stageIds,
        nodeOrder: null,
        pendingEnrich: !!e.url && !ai.summary,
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
    closePanels();
    addDraft = { key: "", entries: null };
    ui.addDraft = null;   // 已导入，落盘草稿就作废
    api("/api/ai/parse/last", { method: "DELETE" }).catch(function () {});
    scheduleSave(); render();
    toast("已导入 " + chosen.length + " 条" +
      (entries.length - chosen.length ? "（跳过 " + (entries.length - chosen.length) + " 条重复/未选）" : ""));
    // 导入后自动让模型补全（真实材料 + 一句话用途 + 标签 + 环节）；关了就在 AI 面板里手动跑
    hydrateIcons({});   // 新条目先抓图标（URL favicon / GitHub 头像），和 AI 补全并行
    if (AI.auto && newIds.length) aiEnrich(newIds, {});
  }

  // 旧版只能把补全交给 agent；v0.7.0 起页面能直接走插件服务 → magpie 的模型。
  function enrichAllLocal(opts) {
    opts = opts || {};
    aiEnrich(opts.ids, { force: !!opts.force });
  }

  /* --- AI：解析 / 补全 / 整理拓扑（全部经插件服务转到 magpie 的模型） --- */
  function shortModel(id) {
    if (!id) return "未选模型";
    var s = String(id).split("/").pop();
    return s.length > 16 ? s.slice(0, 15) + "…" : s;
  }
  // 网关里的模型很多重名（DeepSeek V4.1 Flash 就有五个），所以按供应商前缀分组，
  // 下拉文本用「显示名」，分组标题带 provider，保证选得清。
  function modelProvider(id) {
    var s = String(id || "");
    var i = s.indexOf("/");
    return i > 0 ? s.slice(0, i) : "其他";
  }
  function modelLabel(m) {
    var p = modelProvider(m.id);
    var name = m.name && m.name !== m.id ? m.name : m.id.slice(p.length + 1);
    return name || m.id;
  }
  function modelOptionHtml(selected, filter, rawLabel) {
    if (!AI.models.length) return '<option value="">（magpie 里没有可用模型）</option>';
    var q = String(filter || "").trim().toLowerCase();
    var hit = AI.models.filter(function (m) {
      if (!q) return true;
      return (m.id + " " + (m.name || "")).toLowerCase().indexOf(q) >= 0;
    });
    if (selected && !hit.some(function (m) { return m.id === selected; })) {
      var cur = AI.models.filter(function (m) { return m.id === selected; })[0];
      hit = [cur || { id: selected, name: selected }].concat(hit);
    }
    var groups = {}, order = [];
    hit.forEach(function (m) {
      var p = modelProvider(m.id);
      if (!groups[p]) { groups[p] = []; order.push(p); }
      groups[p].push(m);
    });
    return order.map(function (p) {
      var opts = groups[p].map(function (m) {
        return '<option value="' + esc(m.id) + '"' + (m.id === selected ? " selected" : "") + ">" +
          esc(rawLabel ? m.id : modelLabel(m)) + "</option>";
      }).join("");
      return p === "其他" ? opts : '<optgroup label="' + esc(p) + '">' + opts + "</optgroup>";
    }).join("");
  }
  function aiLine(ai) {
    if (!ai) return "";
    var bits = [];
    if (ai.summary) bits.push(ai.summary);
    if (ai.tags && ai.tags.length) bits.push("#" + ai.tags.join(" #"));
    if (ai.stage) bits.push("环节：" + ai.stage);
    if (ai.collection) bits.push("集合：" + ai.collection);
    if (typeof ai.stars === "number") bits.push("★ " + ai.stars);
    return bits.join(" · ");
  }
  function renderAiControls() {
    var label = $("ai-model-label");
    if (label) label.textContent = AI.error ? "未连上" : shortModel(AI.model);
    if ($("ai-model")) $("ai-model").innerHTML = modelOptionHtml(AI.model, AI.filter);
    var top = $("ai-model-top");
    if (top) {
      top.innerHTML = modelOptionHtml(AI.model, "", true);
      if (AI.model) top.value = AI.model;
      top.title = AI.model ? "当前模型：" + AI.model : "选一个 magpie 里已有的模型";
    }
    var auto = $("ai-auto");
    if (auto) auto.value = AI.auto ? "on" : "off";
    if ($("ai-timeout")) {
      var tsel = $("ai-timeout");
      var tv = String(Number(AI.timeoutSec) || 120);
      // 设置文件里可能是自定义值（比如 90），下拉里没有就临时补一个，别显示成空
      var has = false;
      for (var oi = 0; oi < tsel.options.length; oi++) if (tsel.options[oi].value === tv) has = true;
      if (!has) {
        var extra = document.createElement("option");
        extra.value = tv; extra.textContent = tv + " 秒";
        tsel.appendChild(extra);
      }
      tsel.value = tv;
    }
    var st = $("ai-status");
    if (st) {
      st.textContent = AI.error
        ? "没连上 magpie 的模型：" + AI.error + "。先在 magpie 里配好供应商、登录，再点「刷新模型列表」。"
        : "当前模型 " + (AI.model || "未选") + " · 网关共 " + AI.models.length +
          " 个模型（按供应商分组，可搜索）· 请求走 magpie 本地网关（127.0.0.1）· 单请求超时 " +
          (Number(AI.timeoutSec) || 120) + " 秒（任务进行中可随时点右下角进度卡的「停止」）";
    }
  }
  function setAiModel(id) {
    if (!id || id === AI.model) { renderAiControls(); return; }
    AI.model = id;
    renderAiControls();
    scheduleSave();
    toast("AI 模型：换成了「" + id + "」");
  }
  function wireAi() {
    if ($("theme-btn")) $("theme-btn").addEventListener("click", function () {
      setTheme(effectiveTheme() === "dark" ? "light" : "dark", true);
    });
    if ($("ai-setup")) $("ai-setup").addEventListener("click", function () {
      if (panelOpen() && !$("ai-panel").hidden) { closePanels(); return; }
      openPanel("ai-panel");
      renderAiControls();
    });
    $("ai-close").addEventListener("click", closePanels);
    if ($("ai-model-top")) $("ai-model-top").addEventListener("change", function (e) { setAiModel(e.target.value); });
    $("ai-model").addEventListener("change", function (e) { setAiModel(e.target.value); });
    if ($("ai-model-filter")) $("ai-model-filter").addEventListener("input", function (e) {
      AI.filter = e.target.value;
      if ($("ai-model")) $("ai-model").innerHTML = modelOptionHtml(AI.model, AI.filter);
    });
    $("ai-auto").addEventListener("change", function (e) {
      AI.auto = e.target.value === "on";
      scheduleSave();
    });
    if ($("ai-timeout")) $("ai-timeout").addEventListener("change", function (e) {
      AI.timeoutSec = Number(e.target.value) || 120;
      renderAiControls();
      scheduleSave();
      toast("单个 AI 请求超时：改成 " + AI.timeoutSec + " 秒");
    });
    if ($("ai-refresh-icons")) $("ai-refresh-icons").addEventListener("click", function () {
      var btn = $("ai-refresh-icons");
      btn.disabled = true;
      var old = btn.textContent;
      btn.textContent = "抓取中…";
      hydrateIcons({ force: true }).then(function (r) {
        btn.disabled = false;
        btn.textContent = old;
        toast("图标已更新：" + r.filled + " 条抓到真图标，其余用预设图标");
        scheduleSave();
        render();
      }).catch(function (err) {
        btn.disabled = false;
        btn.textContent = old;
        toast("抓图标失败：" + (err.message || err));
      });
    });
    $("ai-test").addEventListener("click", function () {
      $("ai-status").textContent = "测试中…（会真跑一次最小请求）";
      api("/api/ai/check?model=" + encodeURIComponent(AI.model || "")).then(function (r) {
        AI.error = r.error || "";
        if (!AI.models.length && r.models) api("/api/models?force=1").then(function (m) {
          AI.models = m.list || []; renderAiControls();
        });
        $("ai-status").textContent = r.ok
          ? (r.asked && r.inList === false
            ? "网关在线（" + r.models + " 个模型），但你选的 " + r.asked + " 这次没出现在列表里，请求仍按它发"
            : "连上了：magpie 网关在线，" + r.models + " 个模型，当前用 " + shortModel(r.model || AI.model))
          : "连不上：" + (r.error || "网关没有返回模型");
      }).catch(function (err) {
        $("ai-status").textContent = "连不上插件服务：" + (err.message || err);
      });
    });
    $("ai-refresh-models").addEventListener("click", function () {
      $("ai-status").textContent = "刷新模型列表…";
      api("/api/models?force=1").then(function (m) {
        AI.models = m.list || [];
        AI.error = m.error || "";
        if (!AI.model && AI.models.length) AI.model = AI.models[0].id;
        renderAiControls();
        scheduleSave();
      }).catch(function (err) { $("ai-status").textContent = "刷新失败：" + (err.message || err); });
    });
    $("add-ai-btn").addEventListener("click", aiParseAdd);
    $("topo-ai").addEventListener("click", aiOrganize);
    $("topo-auto").addEventListener("click", function () {
      var n = autoArrange();
      scheduleSave(); renderTopo();
      toast(n ? "已按关系重排 " + n + " 个节点" : "没有可排的节点");
    });
    $("enrich-run").addEventListener("click", function () { aiEnrich(null, { force: false }); });
    $("enrich-copy").addEventListener("click", function (e) { copyText($("enrich-text").value, e.target); });
    $("enrich-close").addEventListener("click", closePanels);
  }

  function addKey() {
    var isPrompt = $("add-type").value === "提示词";
    return $("add-type").value + "|" + (isPrompt ? $("add-prompt").value : $("add-text").value);
  }

  // 添加面板：先本地切分，再让服务抓材料 + 模型判断，建议挂在 e.ai 上
  function aiParseAdd() {
    var typeSel = $("add-type").value;
    var entries;
    if (typeSel === "提示词") {
      var body = $("add-prompt").value.trim();
      if (!body) { $("add-notice").textContent = "先填写提示词正文。"; return; }
      entries = [{ raw: body, url: firstUrlIn($("add-text").value),
        title: body.split(/\r?\n/)[0].trim().slice(0, 80) || "未命名提示词",
        type: "提示词", source: "", prompt: body, tags: [] }];
    } else {
      entries = parsePaste($("add-text").value);
      if (!entries.length) { $("add-notice").textContent = "先粘贴链接或文本。"; return; }
    }
    var btn = $("add-ai-btn");
    btn.disabled = true;
    btn.textContent = "解析中…";
    $("add-notice").textContent = "AI 解析中：抓线上材料 → 模型判断（通常 3-15 秒），进度在右下角，可随时停止。";
    aiBeginJob();
    jobStart("AI 解析新资源", [], { indet: true, step: "抓材料 + 模型判断 · 单请求 " + (Number(AI.timeoutSec) || 120) + "s 超时" });
    api("/api/ai/parse", {
      body: {
        model: AI.model,
        timeoutSec: AI.timeoutSec,
        entries: entries.slice(0, 8).map(function (e) {
          return { url: e.url || "", text: e.raw || "", title: e.title || "", type: e.type || "" };
        }),
      },
      signal: aiSignal(),
    }).then(function (data) {
      (data.items || []).forEach(function (it) {
        var e = entries[it.i];
        if (e) e.ai = it;
      });
      addDraft = { key: addKey(), entries: entries };
      renderAddPreview(entries);
      stashAddDraft(entries);   // 落盘：关窗口/刷新页面后还能捡回来
      $("add-notice").textContent = "AI 解析完成：" + (data.items || []).length + " 条 · " + shortModel(data.model || AI.model);
      JOB.model = data.model || AI.model || "";
      jobEnd("解析完成：" + (data.items || []).length + " 条 · " + shortModel(data.model || AI.model));
    }).catch(function (err) {
      var note = aiErrNote(err);
      $("add-notice").textContent = "AI 解析失败：" + note;
      jobEnd("解析失败：" + note, true, note === "已停止");
    }).then(function () {
      AI.ctrl = null;
      btn.disabled = false;
      btn.textContent = "AI 解析";
    });
  }

  // 补全：只填缺失字段（force 时连已有的一起改），页面负责写回与保存。
  // v0.7.4：一条一个请求，进度卡里逐条落「进行中 → 完成 / 跳过 / 失败」，
  // 不再是一整块 textarea 日志（它在下半屏，用户根本看不到）。
  /* --- v0.9.1：一键重新校正元信息（覆盖上次解析错的） --- */
  function reaiScopeIds() {
    var el = document.querySelector('input[name="reai-scope"]:checked');
    var scope = el ? el.value : "all";
    if (scope === "selected") return selectedIds();
    if (scope === "filtered") return filtered().map(function (r) { return r.id; });
    return null;   // 全部
  }
  function reaiQueue() {
    var ids = reaiScopeIds();
    var list = ids === null ? state.resources : state.resources.filter(function (r) { return ids.indexOf(r.id) >= 0; });
    return list.filter(function (r) { return !!r.url || !!r.notes; });
  }
  function reaiUpdateCount() {
    var n = reaiQueue().length;
    var scope = (document.querySelector('input[name="reai-scope"]:checked') || {}).value || "all";
    var label = scope === "selected" ? "选中的" : scope === "filtered" ? "当前筛选出的" : "";
    $("reai-count").textContent = "将处理 " + n + " 条" + label + "资源（没有链接也没有备注的会跳过），每条一次模型请求；中途可在右下角卡片停止。";
    if ($("reai-notice")) $("reai-notice").textContent = n ? "" : "这个范围内没有可重抓的资源（需要链接或备注）";
  }
  function wireReai() {
    Array.prototype.forEach.call(document.querySelectorAll('input[name="reai-scope"]'), function (el) {
      el.addEventListener("change", reaiUpdateCount);
    });
    $("reai-close").addEventListener("click", closePanels);
    $("reai-run").addEventListener("click", function () {
      var ids = reaiScopeIds();
      if (!reaiQueue().length) { reaiUpdateCount(); return; }
      var withTitle = !!($("reai-title") && $("reai-title").checked);
      closePanels();
      if (!aiEnrich(ids, { force: true, forceTitle: withTitle, undo: true })) return;
      toast(withTitle ? "开始重抓（含标题覆盖）" : "开始重抓：用途 / 标签 / 环节 / star 会被覆盖，标题不动");
    });
    $("reai-fill").addEventListener("click", function () {
      var ids = reaiScopeIds();
      closePanels();
      if (!aiEnrich(ids, { force: false })) return;
    });
  }

  /* --- v0.10.0：跨端同步（GitHub 加密库） ---
     页面沙箱不能外联，所以 GitHub 读写、加解密全在插件服务里做；
     这里只负责：收集配置、触发同步、把合并后的库接过来。 */
  var SYNC = { busy: false, status: null };
  function syncStamp(iso) {
    if (!iso) return "从没";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    var p = function (n) { return n < 10 ? "0" + n : "" + n; };
    return (d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  function renderSyncStatus(s) {
    if (!s) return;
    SYNC.status = s;
    var bits = [];
    bits.push(s.configured ? (s.repo + " @" + s.branch + " · " + s.path) : "还没配仓库");
    bits.push("本机 " + (s.device || "这台电脑"));
    // 推送/拉取时间取较新的那个，别让用户去分辨哪个是哪个
    var latest = (s.lastPushAt || "") > (s.lastPullAt || "") ? s.lastPushAt : s.lastPullAt;
    bits.push("上次同步 " + syncStamp(latest));
    if (s.autosync) bits.push("自动推送开");
    if (s.remember) bits.push("密码已记住");
    $("sync-status").textContent = bits.join(" · ");
    var notice = $("sync-notice");
    if (notice && s.lastError && !notice.textContent) notice.textContent = "上次失败：" + s.lastError;
    var btn = $("sync-btn");
    if (btn) {
      btn.classList.toggle("warn", !!s.lastError);
      btn.title = s.configured
        ? "跨端同步：" + s.repo + "（上次推送 " + syncStamp(s.lastPushAt) + "）" + (s.lastError ? " · 上次失败：" + s.lastError : "")
        : "跨端同步：把库加密后存进你自己的 GitHub 私有仓库";
    }
  }
  function fillSyncForm(s) {
    if (!s) return;
    $("sync-repo").value = s.repo || "";
    $("sync-branch").value = s.branch || "main";
    $("sync-path").value = s.path || "library.enc.json";
    $("sync-auto").checked = !!s.autosync;
    $("sync-remember").checked = !!s.remember;
    $("sync-pass").placeholder = s.remember
      ? "已在这台电脑记住（要换密码就重新填）"
      : "至少 8 位，别用你在别处用过的密码";
    $("sync-token").placeholder = s.hasToken
      ? "已保存 token（要换就重新填）"
      : "ghp_… / 留空自动读 gh auth token";
    renderSyncStatus(s);
  }
  function syncConfigBody() {
    var body = {
      repo: $("sync-repo").value.trim(),
      branch: $("sync-branch").value.trim() || "main",
      path: $("sync-path").value.trim() || "library.enc.json",
      autosync: !!$("sync-auto").checked,
      password: $("sync-pass").value,
      remember: !!$("sync-remember").checked,
    };
    var tok = $("sync-token").value.trim();
    if (tok) body.token = tok;   // 留空 = 沿用已保存的 / 用本机 gh 登录
    return body;
  }
  // 同步回来之后整页换库：和 bootstrap 走同一套迁移 / 图标补全
  function applySynced(lib) {
    if (!lib || !Array.isArray(lib.resources)) return;
    var seed = window.__SEED__ || { version: 1, collections: [], resources: [] };
    var warm = {
      version: 1, collections: lib.collections || [],
      resources: lib.resources, stages: lib.stages, edges: lib.edges,
    };
    migrate(warm);
    backfillIcons(warm, seed);
    batch.on = false; batch.selected = {};
    if ($("batch-bar")) $("batch-bar").hidden = true;
    if (!$("detail").hidden) closeDetail();
    boot(warm, null);
    $("save-state").textContent = "已同步";
  }
  function syncNote(text, ok) {
    var el = $("sync-notice");
    if (!el) return;
    el.textContent = text;
    el.className = ok ? "sync-ok" : "notice";
  }
  function syncRun(mode, opts) {
    opts = opts || {};
    if (SYNC.busy) { if (!opts.silent) toast("同步正在进行，等它跑完"); return; }
    var body = syncConfigBody();
    if (!body.repo) {
      syncNote("先填仓库，比如 Alleyf/research-library-sync");
      return;
    }
    var remembered = !!(SYNC.status && SYNC.status.remember);
    if (!body.password && !remembered) {
      syncNote("先填密码：它是加密密钥，云端只存密文");
      $("sync-pass").focus();
      return;
    }
    if (body.password && body.password.length < 8) {
      syncNote("密码至少 8 位：它是唯一能解开云端备份的钥匙");
      $("sync-pass").focus();
      return;
    }
    SYNC.busy = true;
    var btns = ["sync-run", "sync-pull", "sync-push"].map($).filter(Boolean);
    btns.forEach(function (b) { b.disabled = true; });
    syncNote(mode === "pull" ? "拉取中…" : mode === "push" ? "推送中…" : "同步中…（拉取 → 合并 → 加密 → 推送）", true);
    api("/api/sync/config", { body: body })
      .then(function () {
        return api("/api/sync/run", { body: { password: body.password, mode: mode, library: state } });
      })
      .then(function (data) {
        if (data.sync) fillSyncForm(data.sync);
        applySynced(data.library);
        // 记住密码这种动作放在同步成功之后：密码错了不会被悄悄存下来
        if (body.remember && body.password) {
          api("/api/sync/remember", { body: { password: body.password, remember: true } })
            .then(function (r) { if (r && r.sync) renderSyncStatus(r.sync); })
            .catch(function () { /* 记不住不影响同步 */ });
        }
        var st = data.stats || {};
        var bits = [];
        if (!data.pulled && data.pushed) bits.push("首次推送 " + (data.library.resources || []).length + " 条");
        else {
          if (st.added) bits.push("新增 " + st.added);
          if (st.updated) bits.push("更新 " + st.updated);
          if (st.removed) bits.push("移除 " + st.removed);
          if (st.remapped) bits.push("id 避让 " + st.remapped);
          if (st.merged) bits.push("合并重名 " + st.merged);
          if (!bits.length) bits.push("没有变化");
        }
        if (!data.pulled && data.pushed && st.merged) bits.push("合并重名 " + st.merged);
        if (data.created) bits.push("新建了云端仓库");
        bits.push(data.pushed ? "已推送" : (mode === "pull" ? "只拉取" : "未推送"));
        syncNote(bits.join(" · "), true);
        if (!opts.silent) toast("同步完成：" + bits.join(" · "));
      })
      .catch(function (err) {
        syncNote(err.message || String(err));
        if (!opts.silent) toast("同步失败：" + (err.message || err));
        else $("save-state").textContent = "自动同步失败";
        api("/api/sync/status").then(renderSyncStatus).catch(function () { /* 忽略 */ });
      })
      .then(function () {
        SYNC.busy = false;
        btns.forEach(function (b) { b.disabled = false; });
      });
  }
  function openSync() {
    openPanel("sync-panel");
    $("sync-notice").textContent = "";
    api("/api/sync/status").then(fillSyncForm).catch(function (err) {
      $("sync-status").textContent = "读不到同步配置：" + (err.message || err);
    });
  }
  function wireSync() {
    $("sync-btn").addEventListener("click", function () {
      if (panelOpen() && !$("sync-panel").hidden) { closePanels(); return; }
      openSync();
    });
    $("sync-close").addEventListener("click", closePanels);
    $("sync-run").addEventListener("click", function () { syncRun("both"); });
    $("sync-pull").addEventListener("click", function () { syncRun("pull"); });
    $("sync-push").addEventListener("click", function () { syncRun("push"); });
    $("sync-auto").addEventListener("change", function () {
      var body = syncConfigBody();
      api("/api/sync/config", { body: body }).then(function (s) {
        renderSyncStatus(s);
        toast($("sync-auto").checked ? "已开自动推送：改完 20 秒后推到 GitHub（需要密码在内存或已记住）" : "已关自动推送");
      }).catch(function (err) { toast("保存设置失败：" + (err.message || err)); });
    });
  }

  function aiEnrich(ids, opts) {
    opts = opts || {};
    if (AI.busy) { toast("上一个 AI 任务还在跑，进度在右下角"); return false; }
    var targets = ids && ids.length
      ? state.resources.filter(function (r) { return ids.indexOf(r.id) >= 0; })
      : state.resources.slice();
    // force 覆盖重写时，没有任何可抓材料的条目（既没链接也没备注）跳过，免得模型凭空编
    var queue = targets.filter(opts.force
      ? function (r) { return !!r.url || !!r.notes; }
      : needsAiEnrich);
    if (!queue.length) {
      toast(opts.force
        ? "没有可重抓的资源：这些条目既没有链接也没有备注，模型没材料可抓"
        : (ids && ids.length === 1 ? "这条元信息已经齐了：star / 用途 / 标签 / 环节都不缺" : "没有缺元信息的资源——star / 描述 / 用途 / 标签都齐了"));
      return false;
    }
    if (!AI.model) {
      toast("先选一个模型：右上角「AI 设置」里挑");
      closePanels();
      $("ai-panel").hidden = false;
      return false;
    }
    // 覆盖重写会改掉现有字段，先留一份快照，跑完可以撤销（v0.9.1）
    var snap = opts.undo ? JSON.stringify(state.resources) : "";

    var single = queue.length === 1;
    var byId = {};
    queue.forEach(function (r) { byId[r.id] = r; });
    var patched = 0, skipped = 0, failed = 0, stopped = 0;
    var pending = queue.map(function (r) { return r.id; });
    var CONCURRENCY = 2;  // 同时跑两条：整体快，落状态仍然一条一条
    var running = 0;
    var finished = false;

    AI.busy = true;
    aiBeginJob();
    jobStart(single ? (opts.force ? "AI 重抓这条元信息" : "AI 补全这条元信息") : (opts.force ? "AI 重抓元信息（覆盖）" : "AI 补全元信息"),
      queue.map(function (r) { return { id: r.id, name: r.title }; }),
      { step: shortModel(AI.model) + " · 逐条抓材料再" + (opts.force ? "重写" : "补") + "字段 · 单请求 " + (Number(AI.timeoutSec) || 120) + "s 超时" });

    function pump() {
      if (JOB.stopped) { stopRest(); return finish(); }
      if (!pending.length && !running) return finish();
      while (running < CONCURRENCY && pending.length) runOne(pending.shift());
    }
    pump();

    // 被停止：把还没开跑的条目标成「已停止」，别让它们永远挂在「待处理」
    function stopRest() {
      pending.forEach(function (id) { stopped++; jobItem(id, "stop", "已停止"); });
      pending = [];
    }

    function runOne(id) {
      var r = byId[id];
      running++;
      jobItem(id, "run", "抓材料 + 整理…");
      api("/api/ai/enrich", { body: { library: state, ids: [id], model: AI.model, force: !!opts.force, forceTitle: !!opts.forceTitle, timeoutSec: AI.timeoutSec }, signal: aiSignal() })
        .then(function (data) {
          if (data && data.aborted) {
            var why = data.aborted === "timeout" ? "超时（" + (Number(AI.timeoutSec) || 120) + "s）" : "已停止";
            if (data.aborted === "timeout") failed++; else stopped++;
            jobItem(id, data.aborted === "timeout" ? "fail" : "stop", why);
            return;
          }
          var p = (data.patches || []).filter(function (x) { return Number(x.id) === Number(id); })[0];
          if (!p) { skipped++; jobItem(id, "skip", "没抓到新信息"); return; }
          var changed = applyAiPatch(r, p.patch);
          if (changed.length) { patched++; jobItem(id, "ok", "＋" + changed.join("、")); }
          else { skipped++; jobItem(id, "skip", "元信息已经齐了"); }
          scheduleSave();
          if (single && !$("detail").hidden) openDetail(r.id);
        })
        .catch(function (err) {
          var note = aiErrNote(err);
          if (note === "已停止") { stopped++; jobItem(id, "stop", "已停止"); }
          else { failed++; jobItem(id, "fail", note); }
        })
        .then(function () {
          running--;
          if (!single) render();
          pump();
        });
    }

    function finish() {
      if (finished) return;
      finished = true;
      AI.busy = false;
      AI.ctrl = null;
      var bits = [];
      if (stopped) bits.push("已停止 " + stopped + " 条");
      if (patched) bits.push((opts.force ? "重写 " : "补全 ") + patched + " 条");
      if (skipped) bits.push(skipped + " 条没补到新信息");
      if (failed) bits.push(failed + " 条失败");
      var summary = bits.join("，") || "没补到新东西";
      var keep = !!stopped;
      jobEnd(summary, failed > 0, keep);
      if (patched) { scheduleSave(); render(); }
      if (single && !$("detail").hidden) openDetail(queue[0].id);
      // 覆盖重写是破坏性动作：给一次撤销（只回滚资源数组，别的改动不动）
      if (snap && patched) {
        toast("AI " + (opts.force ? "重抓" : "补全") + "：" + summary, function () {
          state.resources = JSON.parse(snap);
          scheduleSave(); render();
          toast("已恢复重抓前的元信息");
        });
      } else {
        toast("AI " + (opts.force ? "重抓" : "补全") + "：" + summary);
      }
    }
    return true;
  }

  function applyAiPatch(r, patch) {
    var changed = [];
    // 标题只在「连标题也改」时由服务端给出（patch.title），否则你自己改过的标题不会被碰
    if (patch.title && patch.title !== r.title) { r.title = patch.title; changed.push("标题"); }
    ["summary", "scenario", "type"].forEach(function (k) {
      if (patch[k] && patch[k] !== r[k]) { r[k] = patch[k]; changed.push(k === "summary" ? "用途" : k === "scenario" ? "场景" : "类型"); }
    });
    if (patch.tags && patch.tags.length) { r.tags = patch.tags; changed.push("标签"); }
    if (patch.stages && patch.stages.length) {
      var ids = aiStageIds({ stages: patch.stages });
      if (ids.length && ids.join("|") !== stagesOf(r).join("|")) { setResourceStages(r, ids); changed.push("环节"); }
    } else if (patch.stage) {
      var st = state.stages.filter(function (s) { return s.name === patch.stage; })[0];
      if (st && st.id !== r.stage) { r.stage = st.id; r.stages = [st.id]; changed.push("环节"); }
    }
    if (typeof patch.stars === "number") { r.stars = patch.stars; r.starsAt = nowIso(); r.starsSource = patch.starsSource || "github"; changed.push("star"); }
    if (patch.skillName) { r.skillName = patch.skillName; changed.push("SKILL"); }
    if (patch.repoTopics && patch.repoTopics.length) { r.repoTopics = patch.repoTopics; changed.push("topics"); }
    if (patch.error) changed.push("（" + patch.error + "）");
    r.pendingEnrich = false;
    r.metaAt = nowIso();
    touch(r);
    return changed;
  }

  // 拓扑：让模型分类 + 给连线建议，页面先给预览再落地
  function aiOrganize() {
    if (AI.busy) { toast("上一个 AI 任务还在跑，进度在右下角"); return; }
    if (!state.resources.length) { toast("先加资源，再整理拓扑"); return; }
    var btn = $("topo-ai");
    AI.busy = true;
    btn.disabled = true;
    btn.textContent = "AI 整理中…";
    aiBeginJob();
    jobStart("AI 整理拓扑", [], { indet: true, step: shortModel(AI.model) + " · 规划环节与连线 · 单请求 " + (Number(AI.timeoutSec) || 120) + "s 超时" });
    api("/api/ai/organize", { body: { library: state, model: AI.model, timeoutSec: AI.timeoutSec }, signal: aiSignal() }).then(function (data) {
      if (!data.plan) throw new Error(data.error || "模型没给出可用的方案");
      showOrganizePlan(data.plan, data.model);
      JOB.model = data.model || AI.model || "";
      jobEnd("方案已生成：连线建议 " + (data.plan.edges || []).length + " 条 · " + shortModel(data.model || AI.model));
    }).catch(function (err) {
      var note = aiErrNote(err);
      toast("AI 整理" + (note === "已停止" ? "已停止" : "失败：" + note));
      jobEnd("整理" + (note === "已停止" ? "已停止" : "失败：" + note), note !== "已停止", note === "已停止");
    }).then(function () {
      AI.busy = false;
      AI.ctrl = null;
      btn.disabled = false;
      btn.textContent = "AI 整理拓扑";
    });
  }

  function showOrganizePlan(plan, model) {
    var moved = 0;
    Object.keys(plan.assign).forEach(function (id) {
      var r = state.resources.filter(function (x) { return x.id === Number(id); })[0];
      if (!r) return;
      var names = Array.isArray(plan.assign[id]) ? plan.assign[id] : [plan.assign[id]];
      var ids = names.map(function (n) {
        var st = state.stages.filter(function (s) { return s.name === n || s.id === n; })[0];
        return st ? st.id : null;
      }).filter(Boolean);
      if (ids.length && ids.join("|") !== stagesOf(r).join("|")) moved++;
    });
    var box = document.createElement("div");
    box.className = "ai-plan";
    box.innerHTML = "<strong>AI 整理方案</strong>（" + shortModel(model) + "）" +
      '<div class="ai-plan-body">' +
      "<div>换个环节：" + moved + " 条</div>" +
      "<div>新加环节：" + (plan.addStages.length ? esc(plan.addStages.map(function (s) { return s.name; }).join("、")) : "无") + "</div>" +
      "<div>建议连线：" + plan.edges.length + " 条" + (plan.dropped && plan.dropped.edges ? "（丢掉 " + plan.dropped.edges + " 条重复/不合法）" : "") + "</div>" +
      (plan.notes ? '<div class="hint">' + esc(plan.notes) + "</div>" : "") +
      "</div>" +
      '<div class="row"><button type="button" class="primary" data-act="apply">应用并自动排版</button>' +
      '<button type="button" data-act="only-edges">只加连线</button>' +
      '<button type="button" data-act="cancel">取消</button></div>';
    document.body.appendChild(box);
    box.addEventListener("click", function (e) {
      var act = e.target && e.target.dataset ? e.target.dataset.act : "";
      if (!act) return;
      box.remove();
      if (act === "cancel") return;
      applyOrganizePlan(plan, act === "only-edges");
    });
  }

  function applyOrganizePlan(plan, onlyEdges) {
    var before = JSON.stringify({ resources: state.resources, stages: state.stages, edges: state.edges });
    var newStages = 0;
    if (!onlyEdges) {
      plan.addStages.forEach(function (s) {
        var res = createStage(s.name, s.color);
        if (res.stage) newStages++;
      });
      var moved = 0;
      Object.keys(plan.assign).forEach(function (id) {
        var r = state.resources.filter(function (x) { return x.id === Number(id); })[0];
        // v0.8.7：模型可以把一条资源分到多个环节（返回数组），单个字符串也照样吃
        var names = Array.isArray(plan.assign[id]) ? plan.assign[id] : [plan.assign[id]];
        var ids = names.map(function (n) {
          var st = state.stages.filter(function (s) { return s.name === n || s.id === n; })[0];
          return st ? st.id : null;
        }).filter(Boolean);
        if (r && ids.length && ids.join("|") !== stagesOf(r).join("|")) { setResourceStages(r, ids); moved++; }
      });
      Object.keys(plan.order).forEach(function (name) {
        var st = state.stages.filter(function (s) { return s.name === name; })[0];
        if (!st) return;
        plan.order[name].forEach(function (id, i) {
          var r = state.resources.filter(function (x) { return x.id === Number(id); })[0];
          if (r) r.nodeOrder = i;
        });
      });
    }
    var added = 0;
    plan.edges.forEach(function (e) {
      var res = addEdge(Number(e.from), Number(e.to), e.kind, e.label);
      if (res.edge) added++;
    });
    autoArrange();
    scheduleSave(); render();
    toast("AI 整理完成：连线 +" + added + (onlyEdges ? "" : "，环节调整 " + moved + " 条" + (newStages ? "，新环节 " + newStages + " 个" : "")),
      function () {
        var snap = JSON.parse(before);
        state.resources = snap.resources;
        state.stages = snap.stages;
        state.edges = snap.edges;
        scheduleSave(); render();
      });
  }

  // 确定性排版：按关系把上游排前、反复把邻居拉近，减少交叉
  function autoArrange() {
    var lanes = sortedStages().map(function (st) {
      return { id: st.id, nodes: state.resources.filter(function (r) { return r.stage === st.id; }) };
    });
    var uncat = state.resources.filter(function (r) {
      return !r.stage || !state.stages.some(function (s) { return s.id === r.stage; });
    });
    if (uncat.length) lanes.push({ id: null, nodes: uncat });
    var pos = {};
    lanes.forEach(function (lane, li) {
      lane.nodes.forEach(function (r, i) { pos[r.id] = li * 1000 + i; });
    });
    for (var round = 0; round < 12; round++) {
      var moved = false;
      lanes.forEach(function (lane, li) {
        var keyed = lane.nodes.map(function (r, idx) {
          var acc = 0, n = 0;
          (state.edges || []).forEach(function (e) {
            if (e.from === r.id && pos[e.to] != null) { acc += pos[e.to]; n++; }
            else if (e.to === r.id && pos[e.from] != null) { acc += pos[e.from]; n++; }
          });
          return { r: r, bary: n ? acc / n : li * 1000 + idx, idx: idx };
        });
        keyed.sort(function (a, b) { return a.bary - b.bary || a.idx - b.idx; });
        keyed.forEach(function (k, i) {
          if (lane.nodes[i] !== k.r) moved = true;
          lane.nodes[i] = k.r;
          pos[k.r.id] = li * 1000 + i;
        });
      });
      if (!moved) break;
    }
    var n = 0;
    lanes.forEach(function (lane) {
      lane.nodes.forEach(function (r, i) {
        if (r.nodeOrder !== i) r.nodeOrder = i;
        n++;
      });
    });
    return n;
  }

  function applyShell() {
    var q = new URLSearchParams(location.search);
    var theme = q.get("theme");
    if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;    var raw = q.get("tokens");
    if (!raw) return;
    try {
      var tokens = JSON.parse(decodeURIComponent(escape(atob(raw))));
      Object.keys(tokens).forEach(function (k) {
        if (k.indexOf("--") === 0) document.documentElement.style.setProperty(k, String(tokens[k]));
      });
    } catch (e) { /* 令牌坏了就用兜底配色 */ }
  }

  /* --- v0.7.9：主题切换（深/浅，记在库的 ui 里，下次打开还是这个） --- */
  function effectiveTheme() {
    var t = document.documentElement.dataset.theme;
    if (t === "dark" || t === "light") return t;
    return window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  function paintThemeBtn() {
    var b = $("theme-btn");
    if (!b) return;
    var dark = effectiveTheme() === "dark";
    b.textContent = dark ? "☀" : "☾";
    b.title = dark ? "当前深色，点一下换浅色" : "当前浅色，点一下换深色";
  }
  function setTheme(theme, save) {
    document.documentElement.dataset.theme = theme;
    ui.theme = theme;
    paintThemeBtn();
    if (save) { scheduleSave(); toast("已切到" + (theme === "dark" ? "深色" : "浅色") + "主题"); }
  }

  /* --- agent prompt builder (mirrors lib.js buildAgentPrompt) --- */
  // Group resources by research stage and, within a stage, separate Skill /
  // prompt / other so an agent can scan by capability and pick one.
  function buildAgentPrompt(opts) {
    opts = opts || {};
    var scope = opts.scope || "filtered";
    var includePrompts = opts.includePrompts !== false;
    var includeRelations = opts.includeRelations !== false;
    var includeUnused = !!opts.includeUnused;
    var intro = (opts.intro || "").trim() ||
      "以下是我的科研资源库清单。请在需要时优先选用其中的 Skill / 提示词，并说明你用了哪一项。";

    var list;
    if (scope === "all") list = state.resources.slice();
    else if (scope === "selected") list = state.resources.filter(function (r) { return batch.selected[r.id]; });
    else if (scope === "skills") list = filtered().filter(function (r) { return r.type === "Skill"; });
    else list = filtered();
    if (!includeUnused) list = list.filter(function (r) { return r.status !== "已弃用"; });
    list = sorted(list);
    if (!list.length) return "";

    var lines = [];
    lines.push("# 科研资源库");
    lines.push("");
    lines.push(intro);
    lines.push("");

    var groups = new Map();
    list.forEach(function (r) {
      var key = r.stage || "__none__";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    });
    var stageOrder = (state.stages || []).map(function (s) { return s.id; });
    var ordered = stageOrder.filter(function (id) { return groups.has(id); })
      .concat([...groups.keys()].filter(function (k) { return k !== "__none__" && stageOrder.indexOf(k) < 0; }));
    if (groups.has("__none__")) ordered.push("__none__");

    ordered.forEach(function (key) {
      var items = groups.get(key) || [];
      if (!items.length) return;
      lines.push("## " + (key === "__none__" ? "未归类" : stageName(key)) + "（" + items.length + " 项）");
      lines.push("");
      var skills = items.filter(function (r) { return r.type === "Skill"; });
      var promptItems = includePrompts ? items.filter(function (r) { return r.type === "提示词"; }) : [];
      var others = items.filter(function (r) { return r.type !== "Skill" && r.type !== "提示词"; });

      if (skills.length) {
        lines.push("### 可用 Skill");
        lines.push("");
        skills.forEach(function (r) {
          // A repo may bundle several skills: show the repo name plus the
          // concrete skill name when they differ.
          var label = (r.skillName && r.skillName !== r.title)
            ? r.title + "（内含 skill：" + r.skillName + "）"
            : (r.skillName || r.title);
          lines.push("- **" + label + "**" + (r.stars != null ? "（★ " + r.stars + "）" : "") +
            (r.url ? " — " + r.url : ""));
          var bits = [];
          if (r.summary) bits.push(r.summary);
          if (r.scenario) bits.push("场景：" + r.scenario);
          if ((r.tags || []).length) bits.push("标签：" + (r.tags || []).join("、"));
          if (bits.length) lines.push("  - " + bits.join("；"));
        });
        lines.push("");
      }
      if (promptItems.length) {
        lines.push("### 可用提示词");
        lines.push("");
        promptItems.forEach(function (r) {
          lines.push("- **" + r.title + "**" + (r.url ? " — " + r.url : ""));
          if (r.summary) lines.push("  - 用途：" + r.summary);
          if (r.prompt) {
            lines.push("  - 内容：");
            lines.push("    ```");
            String(r.prompt).trim().split("\n").forEach(function (l) { lines.push("    " + l); });
            lines.push("    ```");
          }
        });
        lines.push("");
      }
      if (others.length) {
        lines.push("### 其他资源");
        lines.push("");
        others.forEach(function (r) {
          var meta = [];
          if (r.stars != null) meta.push("★ " + r.stars);
          if (r.status) meta.push(r.status);
          if ((r.tags || []).length) meta.push((r.tags || []).join("、"));
          lines.push("- **" + r.title + "**（" + r.type + (meta.length ? " · " + meta.join(" · ") : "") + "）" +
            (r.url ? " — " + r.url : ""));
          if (r.summary) lines.push("  - " + r.summary);
        });
        lines.push("");
      }
    });

    if (includeRelations) {
      var inScope = {};
      list.forEach(function (r) { inScope[r.id] = true; });
      var edges = (state.edges || []).filter(function (e) { return inScope[e.from] && inScope[e.to]; });
      if (edges.length) {
        lines.push("## 资源关系");
        lines.push("");
        var titleOf = function (id) {
          var r = state.resources.filter(function (x) { return x.id === id; })[0];
          return r ? (r.skillName || r.title) : "#" + id;
        };
        edges.forEach(function (e) {
          lines.push("- " + titleOf(e.from) + " → " + titleOf(e.to) + "（" +
            (EDGE_KINDS[e.kind] || e.kind) + (e.label ? "：" + e.label : "") + "）");
        });
        lines.push("");
      }
    }

    lines.push("---");
    lines.push("资源总数：" + list.length + "。需要更多细节时，可直接读取对应 URL 或让我补充。");
    return lines.join("\n");
  }

  // Show the list of resources still waiting for agent-side enrichment plus a
  // copy-paste instruction that any agent can act on.
  function showEnrichPanel(list, instruction) {
    openPanel("enrich-panel");
    $("enrich-count").textContent = list.length + " 条资源待补全";
    $("enrich-list").innerHTML = list.map(function (r) {
      var missing = [];
      if (parseOwnerRepo(r.url) && r.stars == null) missing.push("star");
      if (parseOwnerRepo(r.url) && !r.repoMeta) missing.push("仓库描述/topics");
      if ((r.type === "Skill" || /skill/i.test(r.url || "")) && !r.skillName) missing.push("SKILL.md 名称/描述");
      if (!r.summary) missing.push("用途");
      return '<li><span class="enrich-name">' + esc(r.title) + "</span>" +
        (r.url ? '<span class="enrich-url">' + esc(r.url) + "</span>" : "") +
        '<span class="enrich-missing">' + esc(missing.join("、") || "元信息") + "</span></li>";
    }).join("");
    $("enrich-ask").hidden = !instruction;
    $("enrich-text").value = instruction || "";
  }

  function showPrompt() {
    openPanel("prompt-panel");
    refreshPrompt();
  }
  function refreshPrompt() {
    var scopeEl = document.querySelector('input[name="prompt-scope"]:checked');
    var scope = scopeEl ? scopeEl.value : "filtered";
    var intro = $("prompt-intro").value.trim();
    var text = buildAgentPrompt({
      scope: scope,
      intro: intro,
      includePrompts: $("prompt-include-prompts").checked,
      includeRelations: $("prompt-include-relations").checked,
      includeUnused: $("prompt-include-unused").checked
    });
    $("prompt-text").value = text;
    var scopeName = { filtered: "当前筛选", all: "全部", skills: "仅 Skill", selected: "选中项" }[scope] || scope;
    var count = text ? (text.match(/^- \*\*/gm) || []).length : 0;
    $("prompt-stats").textContent = text
      ? "范围：" + scopeName + " · 收录 " + count + " 项 · 共 " + text.length + " 字符"
      : "当前范围没有资源可生成。换一个范围或先添加资源。";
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
        lines.push("- " + (r.pinned ? "📌 " : "") + title + "（" + r.type + " · " +
          (stagesOf(r).map(stageName).join(" + ") || "未归类") + " · " + r.status +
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
      var existing = url ? state.resources.filter(function (x) {
        return x.url && canonicalizeUrl(x.url) === url;
      })[0] : state.resources.filter(function (x) {
        // 提示词/笔记这类没有链接，按「类型 + 标题」判重，否则每次补入都会多出一份
        return !x.url && x.title === r.title && x.type === r.type;
      })[0];
      if (existing) { idMap[r.id] = existing.id; skipped++; return; }
      var copy = JSON.parse(JSON.stringify(r));
      copy.id = state.resources.reduce(function (mx, x) { return Math.max(mx, x.id || 0); }, 0) + 1;
      copy.url = url;
      copy.collectionId = colMap[r.collectionId] !== undefined ? colMap[r.collectionId] : null;
      copy.stage = stageMap[r.stage] !== undefined ? stageMap[r.stage] : null;
      copy.stages = (Array.isArray(r.stages) && r.stages.length ? r.stages : (r.stage ? [r.stage] : []))
        .map(function (s) { return stageMap[s]; }).filter(function (s) { return s !== undefined; });
      if (!copy.stages.length && copy.stage) copy.stages = [copy.stage];
      copy.stage = copy.stages[0] || null;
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
    openPanel("io-panel");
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
      var seedCount = ((window.__SEED__ || {}).resources || []).length;
      actions.innerHTML = '<button type="button" id="io-do-import" class="primary">确认导入</button>' +
        (seedCount ? '<button type="button" id="io-seed">补入内置资源（' + seedCount + ' 条）</button>' : "") +
        '<button type="button" id="io-close">取消</button>';
      var seedBtn = $("io-seed");
      if (seedBtn) seedBtn.addEventListener("click", function () {
        // 老库只缺内置资源时用这个：按链接去重、只补缺的，不覆盖任何已有数据
        var seed = window.__SEED__ || {};
        var res = importMerge(seed);
        backfillIcons(state, seed);
        closePanels(); scheduleSave(); render();
        toast("补入 " + res.imported + " 条内置资源（跳过已有 " + res.skipped + " 条" +
          (res.edgesImported ? "，加 " + res.edgesImported + " 条关系" : "") + "）");
      });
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
          closePanels();
          scheduleSave(); render(); toast("已替换导入 " + parsed.resources.length + " 条");
        } else {
          var res = importMerge(parsed);
          backfillIcons(state, window.__SEED__ || {});
          closePanels();
          scheduleSave(); render();
          toast("合并导入 " + res.imported + " 条，跳过重复 " + res.skipped + " 条");
        }
      });
    }
    $("io-close").addEventListener("click", closePanels);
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
    $("batch-reai").addEventListener("click", function () {
      var ids = selectedIds();
      if (!ids.length) { toast("先选几条"); return; }
      aiEnrich(ids, { force: true, undo: true });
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
    addMode: false, addFrom: null, pos: {}, lanes: [],
    // 拖拽直连：上一次用过/改过的关系类型，下一次直接用它，松开就能连上
    lastKind: "flow", linking: null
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
      return { id: st.id, name: st.name, color: st.color || "#7a7468", nodes: [] };
    });
    var laneById = {};
    lanes.forEach(function (l) { laneById[l.id] = l; });
    var uncat = [];
    // v0.8.7：资源按 stages 逐个环节登记，一个资源可以出现在多条泳道里
    visible.forEach(function (r) {
      var list = stagesOf(r);
      if (!list.length) { uncat.push(r); return; }
      list.forEach(function (sid) { if (laneById[sid]) laneById[sid].nodes.push(r); });
    });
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
    topo.pos = {};        // 资源 id -> 主实例坐标（拖拽/连线用）
    topo.at = {};         // 「id@环节」-> 该实例坐标
    topo.inst = [];       // 每个 (资源 × 环节) 一个实例
    topo.primary = {};    // 资源 id -> 主实例 key
    var maxNodes = 1;
    lanes.forEach(function (lane, li) {
      maxNodes = Math.max(maxNodes, lane.nodes.length);
      lane.x = PAD + li * LANE_W;
      var laneKey = lane.id == null ? "_none" : lane.id;
      lane.nodes.forEach(function (r, ni) {
        var pos = {
          x: lane.x + (LANE_W - NODE_W) / 2,
          y: LANE_HEAD + PAD + ni * (NODE_H + NODE_GAP),
          lane: li, index: ni
        };
        var isPrimary = (stagesOf(r)[0] || null) === lane.id;
        var inst = { id: r.id, key: r.id + "@" + laneKey, pos: pos, primary: isPrimary };
        topo.inst.push(inst);
        topo.at[inst.key] = pos;
        if (isPrimary || !topo.pos[r.id]) topo.pos[r.id] = pos;
        if (isPrimary) topo.primary[r.id] = inst.key;
      });
    });
    topo.width = PAD * 2 + lanes.length * LANE_W;
    topo.height = LANE_HEAD + PAD * 2 + maxNodes * (NODE_H + NODE_GAP);
    return lanes;
  }
  // 连线两端取哪一份实例：起点用主实例，终点挑离起点最近的那份，
  // 这样跨环节资源的连线不会横穿整张图去连它的主泳道。
  function edgeAnchors(fromId, toId) {
    var a = topo.pos[fromId];
    if (!a) return null;
    var b = topo.pos[toId];
    if (!b) return null;
    var alts = topo.inst.filter(function (x) { return x.id === toId; });
    if (alts.length > 1) {
      var best = null, bestD = Infinity;
      alts.forEach(function (x) {
        var d = Math.abs(x.pos.x - a.x) + Math.abs(x.pos.y - a.y);
        if (d < bestD) { bestD = d; best = x; }
      });
      if (best) b = best.pos;
    }
    return { a: a, b: b };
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
      var pair = edgeAnchors(e.from, e.to);
      if (!pair) return;
      var d = edgePath(pair.a, pair.b);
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
        '<div class="lane-head"><span class="pill"><span class="dot" style="background:' + esc(lane.color) + '"></span>' +
        '<span class="ln">' + esc(lane.name) + '</span><span class="n">' + lane.nodes.length + "</span></span></div>" +
        (li < lanes.length - 1 ? '<div class="lane-arrow">›</div>' : "") + "</div>";
    }).join("");
    var nodeHtml = "";
    var stagger = 0;
    var byId = {};
    state.resources.forEach(function (r) { byId[r.id] = r; });
    topo.inst.forEach(function (inst) {
      var r = byId[inst.id];
      if (!r) return;
      var p = inst.pos;
      var dim = match && !match[r.id] ? " search-dim" : "";
      var hl = match && match[r.id] ? " search-hl" : "";
      var sel = topo.addMode && topo.addFrom === r.id ? " add-source" : "";
      nodeHtml += '<div class="node' + (inst.primary ? "" : " node-mirror") + dim + hl + sel + '" data-id="' + r.id +
        '" data-inst="' + esc(inst.key) +
        '" style="left:' + p.x + "px;top:" + p.y + "px;width:" + NODE_W + "px;height:" + NODE_H +
        "px;--tc:" + typeColor(r.type) + ";animation-delay:" + Math.min(stagger++ * 28, 420) + 'ms" tabindex="0" role="button" aria-label="' + esc(r.title) + '">' +
        iconHtml(r, "icon-node") +
        '<span class="node-text"><span class="node-title">' + (r.pinned ? "📌 " : "") + esc(r.title) + "</span>" +
        '<span class="node-meta">' + (r.status ? '<span class="status-dot s-' + esc(r.status) + '"></span>' : "") +
        '<span class="tname">' + esc(r.type) + "</span>" + (r.status ? " · " + esc(r.status) : "") + "</span></span>" +
        // 拖这个手柄到另一个节点，松手就连上（不用先点「添加关系」再点两下）；镜像节点不给手柄
        (inst.primary ? '<span class="node-link" data-link="' + r.id + '" title="拖到另一个节点，松手就连上关系" aria-hidden="true"></span>' : "") +
        "</div>";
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
  /* --- v0.7.8：一键复制拓扑图 ---
     页面在 sandbox iframe 里，navigator.clipboard 会被 Permissions Policy 挡掉，
     所以页面只负责画图：把当前的泳道/节点/连线重排成一张独立 SVG（图标都是 data URI，
     画到 canvas 不会污染），转成 2 倍 PNG 交给服务；服务落盘再用 PowerShell 写剪贴板。 */
  var shareCtx = null;
  function measureW(text, font) {
    if (!shareCtx) shareCtx = document.createElement("canvas").getContext("2d");
    shareCtx.font = font;
    return shareCtx.measureText(text).width;
  }
  function clipText(text, maxW, font) {
    text = String(text == null ? "" : text);
    if (measureW(text, font) <= maxW) return text;
    var s = text;
    while (s.length > 1 && measureW(s + "…", font) > maxW) s = s.slice(0, -1);
    return s + "…";
  }
  function colorOf(sel, prop, fb) {
    var el = document.querySelector(sel);
    if (!el) return fb;
    var v = getComputedStyle(el)[prop];
    return v && v !== "none" && v !== "transparent" ? v : fb;
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function topoShareSvg() {
    var W = topo.width, H = topo.height, FOOT = 46;
    var vp = $("topo-viewport");
    var vr = vp.getBoundingClientRect();
    var bl = vp.clientLeft || 0, bt = vp.clientTop || 0;
    var s = topo.scale || 1;
    function toCX(x) { return (x - vr.left - bl - topo.tx) / s; }
    function toCY(y) { return (y - vr.top - bt - topo.ty) / s; }
    var dark = effectiveTheme() === "dark";
    // 导出用固定色板：页面算出来的颜色可能是 color(srgb …)/oklch() 这类新写法，
    // 进 <img> 里的 SVG 属性不一定被认，认不出就成了「只有节点、没有连线」。
    var FB = dark
      ? { paper: "#171613", ink: "#ece7db", surface: "#201e1a", line: "#35322b", lineSoft: "#2a2823", muted: "#a49c8d" }
      : { paper: "#faf8f3", ink: "#23201b", surface: "#fffdf9", line: "#e7e1d5", lineSoft: "#efe9dc", muted: "#7a7468" };
    function safeColor(v, fb) {
      return typeof v === "string" && /^(#|rgb|hsl)/i.test(v) ? v : fb;
    }
    var bodyCS = getComputedStyle(document.body);
    var paper = safeColor(bodyCS.backgroundColor, FB.paper);
    var ink = safeColor(bodyCS.color, FB.ink);
    var fam = bodyCS.fontFamily;
    var famA = escSvg(fam); // 字体栈里有双引号，进 XML 属性必须转义
    var surface = safeColor(colorOf(".node", "backgroundColor", FB.surface), FB.surface);
    var muted = safeColor(colorOf(".node-meta", "color", FB.muted), FB.muted);
    var line = safeColor(colorOf(".node", "borderTopColor", FB.line), FB.line);
    var lineSoft = safeColor(colorOf(".topo-viewport", "borderTopColor", FB.lineSoft), FB.lineSoft);
    // 连线颜色写死：不受页面颜色序列化影响，深色下也够亮
    var EC = dark
      ? { flow: "#8fb0d8", replace: "#d2a24f", combine: "#7fae86", reference: "#9c968a" }
      : { flow: "#3f5a7a", replace: "#b07d2b", combine: "#4d7a52", reference: "#8d8578" };
    var ES = {
      flow: 'stroke-dasharray="8 6" stroke-width="2.6"',
      replace: 'stroke-dasharray="7 5" stroke-width="2.6"',
      combine: 'stroke-dasharray="2 6" stroke-width="3.2" stroke-linecap="round"',
      reference: 'stroke-width="2" opacity="0.85"'
    };
    var out = [];
    out.push('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="' + W +
      '" height="' + (H + FOOT) + '" viewBox="0 0 ' + W + " " + (H + FOOT) + '">');
    out.push('<rect x="0" y="0" width="' + W + '" height="' + (H + FOOT) + '" fill="' + paper + '"/>');

    // 泳道分隔线
    var laneEls = Array.prototype.slice.call(document.querySelectorAll("#topo-canvas .lane"));
    laneEls.forEach(function (el, i) {
      if (i === laneEls.length - 1) return;
      var x = parseFloat(el.style.left) + parseFloat(el.style.width);
      out.push('<line x1="' + x + '" y1="0" x2="' + x + '" y2="' + H + '" stroke="' + lineSoft + '" stroke-dasharray="4 6"/>');
    });

    // 环节标题胶囊（位置按页面实测换算回画布坐标，跟屏幕上一模一样）
    Array.prototype.slice.call(document.querySelectorAll("#topo-canvas .lane-head .pill")).forEach(function (pill) {
      var r = pill.getBoundingClientRect();
      var x = toCX(r.left), y = toCY(r.top), w = r.width / s, h = r.height / s;
      var nameEl = pill.querySelector(".ln"), cntEl = pill.querySelector(".n"), dotEl = pill.querySelector(".dot");
      var name = nameEl ? nameEl.textContent : "";
      var cnt = cntEl ? cntEl.textContent : "";
      var dotC = dotEl ? getComputedStyle(dotEl).backgroundColor : muted;
      out.push('<g><rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + (h / 2) +
        '" fill="' + surface + '" stroke="' + line + '"/>');
      out.push('<circle cx="' + (x + 16) + '" cy="' + (y + h / 2) + '" r="5" fill="' + dotC + '"/>');
      out.push('<text x="' + (x + 27) + '" y="' + (y + h / 2 + 5) + '" font-family="' + famA +
        '" font-size="15" font-weight="700" fill="' + ink + '">' +
        escSvg(clipText(name, w - 62, "700 15px " + fam)) + "</text>");
      out.push('<text x="' + (x + w - 13) + '" y="' + (y + h / 2 + 4) + '" text-anchor="end" font-family="' + famA +
        '" font-size="11.5" font-weight="600" fill="' + muted + '">' + escSvg(cnt) + "</text></g>");
    });

    // 连线：先画一圈底色描边（让线从节点、泳道线之间跳出来），再画本体
    out.push("<defs>");
    Object.keys(EC).forEach(function (k) {
      out.push('<marker id="sh-' + k + '" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse">' +
        '<path d="M0,0 L10,5 L0,10 z" fill="' + EC[k] + '"/></marker>');
    });
    out.push("</defs>");
    // 连线必须在 <defs> 外面，否则不会被渲染（只留给 marker 引用）
    (state.edges || []).forEach(function (e) {
      var pair = edgeAnchors(e.from, e.to);
      if (!pair || !topo.kinds[e.kind] || !EC[e.kind]) return;
      var d = edgePath(pair.a, pair.b);
      var mk = e.kind === "replace"
        ? ' marker-start="url(#sh-replace)" marker-end="url(#sh-replace)"'
        : ' marker-end="url(#sh-' + e.kind + ')"';
      out.push('<path d="' + d + '" fill="none" stroke="' + paper + '" stroke-width="7" stroke-linecap="round" opacity="0.9"/>');
      out.push('<path d="' + d + '" fill="none" stroke="' + EC[e.kind] + '" ' + ES[e.kind] + mk + "/>");
    });

    // 节点
    var byId = {};
    (state.resources || []).forEach(function (r) { byId[r.id] = r; });
    Object.keys(topo.at || {}).forEach(function (k) {
      var instId = Number(String(k).split("@")[0]);
      var r = byId[instId], p = topo.at[k];
      if (!r || !p) return;
      var clipId = "shc" + String(k).replace(/[^A-Za-z0-9_-]/g, "_");
      var iconSrc = (r.icon && /^data:image\//.test(r.icon)) ? r.icon : builtinIcon(r.url, r.type, r.title);
      var ix = p.x + 14, iy = p.y + (NODE_H - 38) / 2;
      out.push('<rect x="' + p.x + '" y="' + p.y + '" width="' + NODE_W + '" height="' + NODE_H +
        '" rx="14" fill="' + surface + '" stroke="' + line + '"/>');
      if (iconSrc) {
        out.push('<clipPath id="' + clipId + '"><rect x="' + ix + '" y="' + iy + '" width="38" height="38" rx="10"/></clipPath>');
        out.push('<image x="' + ix + '" y="' + iy + '" width="38" height="38" preserveAspectRatio="xMidYMid slice" clip-path="url(#' +
          clipId + ')" href="' + escSvg(iconSrc) + '"/>');
      }
      var tx = ix + 49;
      var maxTitleW = NODE_W - 14 - 38 - 11 - 12;
      out.push('<text x="' + tx + '" y="' + (p.y + 27) + '" font-family="' + famA +
        '" font-size="13.5" font-weight="620" fill="' + ink + '">' +
        escSvg(clipText((r.pinned ? "📌 " : "") + (r.title || ""), maxTitleW, "620 13.5px " + fam)) + "</text>");
      // 副标题：类型名做成类型色胶囊（和页面节点一致），状态跟灰色
      var my = p.y + 45;
      var tFont = "650 11.5px " + fam;
      var tStr = clipText(r.type || "", maxTitleW, tFont);
      var tw = measureW(tStr, tFont);
      var pillH = 16, pillY = my - 12;
      out.push('<rect x="' + (tx - 5) + '" y="' + pillY + '" width="' + (tw + 10) + '" height="' + pillH +
        '" rx="' + (pillH / 2) + '" fill="' + typeColor(r.type) + '" fill-opacity="0.16"/>');
      out.push('<text x="' + tx + '" y="' + my + '" font-family="' + famA +
        '" font-size="11.5" font-weight="650" fill="' + typeColor(r.type) + '">' + escSvg(tStr) + "</text>");
      if (r.status) {
        var ex = tx + tw + 9;
        out.push('<text x="' + ex + '" y="' + my + '" font-family="' + famA +
          '" font-size="11.5" fill="' + muted + '">' +
          escSvg(clipText("· " + r.status, tx + maxTitleW - ex, "11.5px " + fam)) + "</text>");
      }
    });

    // 页脚：一眼知道这是哪份库、什么时候导的
    var now = new Date();
    var dstr = now.getFullYear() + "-" + pad2(now.getMonth() + 1) + "-" + pad2(now.getDate());
    out.push('<line x1="0" y1="' + H + '" x2="' + W + '" y2="' + H + '" stroke="' + lineSoft + '"/>');
    out.push('<text x="' + PAD + '" y="' + (H + 28) + '" font-family="' + famA + '" font-size="12.5" fill="' + muted + '">' +
      escSvg("科研资源库 · " + (state.resources || []).length + " 个资源 · " + (state.edges || []).length + " 条关系") + "</text>");
    out.push('<text x="' + (W - PAD) + '" y="' + (H + 28) + '" text-anchor="end" font-family="' + famA +
      '" font-size="12.5" fill="' + muted + '">' + escSvg("magpie · 科研拓扑图 · " + dstr) + "</text>");
    out.push("</svg>");
    return { svg: out.join(""), w: W, h: H + FOOT };
  }
  function copyTopoImage(btn) {
    if (!state || !topo.width || !document.querySelector("#topo-canvas .node")) {
      toast("拓扑图还没画好，先在拓扑图里看一眼再复制");
      return;
    }
    var art, uri;
    try {
      art = topoShareSvg();
      // SVG 必须是合法 XML，否则 <img> 只会给一个没有信息的 onerror
      var doc = new DOMParser().parseFromString(art.svg, "image/svg+xml");
      var bad = doc.querySelector("parsererror");
      if (bad) throw new Error("SVG 不合法：" + String(bad.textContent || "").replace(/\s+/g, " ").slice(0, 120));
      uri = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(art.svg);
    } catch (err) { toast("生成失败：" + (err.message || err)); return; }
    var old = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "生成中…"; }
    var done = function () { if (btn) { btn.disabled = false; btn.textContent = old; } };
    var img = new Image();
    img.onload = function () {
      try {
        var S = 2;
        var c = document.createElement("canvas");
        c.width = Math.round(art.w * S); c.height = Math.round(art.h * S);
        var ctx = c.getContext("2d");
        ctx.scale(S, S);
        ctx.drawImage(img, 0, 0, art.w, art.h);
        var png = c.toDataURL("image/png").split(",")[1];
        api("/api/share/topology", { method: "POST", body: { png: png, width: art.w, height: art.h } })
          .then(function (res) {
            if (res.clipboard) toast("拓扑图已复制到剪贴板，可直接粘贴（同时存了一份：" + res.file + "）");
            else toast("图已存到 " + res.file + "；写剪贴板失败：" + (res.note || "未知原因"));
          })
          .catch(function (err) { toast("复制失败：" + (err.message || err)); })
          .then(done, done);
      } catch (err) { done(); toast("生成图片失败：" + (err.message || err)); }
    };
    img.onerror = function () { done(); toast("生成图片失败：SVG 渲染不出来"); };
    img.src = uri;
  }
  function fitTopo() {
    var vp = $("topo-viewport");
    var w = vp.clientWidth || 960;
    var h = vp.clientHeight || 640;
    // v0.7.6：拓扑图铺满整屏后，按「宽高都塞得下」来适应（缩到 0.55 封底，别小到看不清）；
    // 这样一进来就能看到整条流水线，而不是被下边缘切掉半截。
    var sx = (w - 8) / topo.width;
    var sy = (h - 20) / topo.height;
    topo.scale = Math.max(0.55, Math.min(1, sx, sy));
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
      var pair = edgeAnchors(Number(p.dataset.from), Number(p.dataset.to));
      if (pair) p.setAttribute("d", edgePath(pair.a, pair.b));
    });
    Array.from(canvas.querySelectorAll(".edge-hit")).forEach(function (p) {
      var vis = canvas.querySelector('.edge[data-edge="' + p.dataset.edge + '"]');
      if (vis) p.setAttribute("d", vis.getAttribute("d"));
    });
  }
  // 拖拽直连：手柄按下 → 一根跟着指针的虚线 → 松在另一个节点上立刻建边，
  // 并就地打开关系编辑器（点一下就能改类型，不用再走「添加关系」两步）。
  function startLink(fromId, ev) {
    var canvas = $("topo-canvas");
    var svg = canvas.querySelector(".topo-svg");
    var origin = topo.pos[fromId];
    if (!svg || !origin) return;
    var path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", "edge edge-live edge-" + (topo.lastKind || "flow"));
    svg.appendChild(path);
    var rect = canvas.getBoundingClientRect();
    var a = { x: origin.x + NODE_W, y: origin.y + NODE_H / 2 };
    var target = null;
    function toCanvas(cx, cy) {
      return { x: (cx - rect.left) / topo.scale, y: (cy - rect.top) / topo.scale };
    }
    function move(e2) {
      var p = toCanvas(e2.clientX, e2.clientY);
      path.setAttribute("d", "M" + a.x + "," + a.y + " C" + (a.x + 44) + "," + a.y + " " +
        (p.x - 44) + "," + p.y + " " + p.x + "," + p.y);
      var under = document.elementFromPoint(e2.clientX, e2.clientY);
      var node = under && under.closest ? under.closest(".node") : null;
      var id = node ? Number(node.dataset.id) : null;
      if (id === fromId) id = null;
      if (id !== target) {
        Array.from(canvas.querySelectorAll(".node.link-target")).forEach(function (n) {
          n.classList.remove("link-target");
        });
        target = id;
        if (id != null) {
          var el = canvas.querySelector('.node[data-id="' + id + '"]');
          if (el) el.classList.add("link-target");
        }
      }
    }
    function up(e2) {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      path.remove();
      Array.from(canvas.querySelectorAll(".node.link-target")).forEach(function (n) {
        n.classList.remove("link-target");
      });
      if (target == null) return;
      var res = addEdge(fromId, target, topo.lastKind || "flow", "");
      if (res.error) { toast(res.error); return; }
      scheduleSave();
      render();
      openEdgePop(res.edge.id, e2.clientX, e2.clientY);
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    move(ev);
  }

  function wireTopoNodes() {
    var canvas = $("topo-canvas");
    Array.from(canvas.querySelectorAll(".node")).forEach(function (node) {
      var id = Number(node.dataset.id);
      var handle = node.querySelector(".node-link");
      if (handle) {
        handle.addEventListener("pointerdown", function (e) {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          startLink(id, e);
        });
      }
      node.addEventListener("mouseenter", function () { highlightNode(id, true); });
      node.addEventListener("mouseleave", function () { highlightNode(id, false); });
      node.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickNode(id); }
      });
      node.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        e.stopPropagation();
        // 跨环节的镜像节点不参与拖动（位置由主实例决定），点一下就开详情
        if (node.classList.contains("node-mirror")) { pickNode(id); return; }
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
      // v0.7.9：画布 pointerdown 会 setPointerCapture 去做平移，捕获之后 click 只落到画布上，
      // 连线永远点不开编辑器。所以线上按下时先把事件拦下来，不让平移接管。
      p.addEventListener("pointerdown", function (e) {
        e.stopPropagation();
      });
      p.addEventListener("mouseenter", function () {
        var vis = canvas.querySelector('.edge[data-edge="' + p.dataset.edge + '"]');
        if (vis) vis.classList.add("hl");
      });
      p.addEventListener("mouseleave", function () {
        var vis = canvas.querySelector('.edge[data-edge="' + p.dataset.edge + '"]');
        if (vis) vis.classList.remove("hl");
      });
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
    var prevPrimary = (stagesOf(r)[0] || null);
    var changedStage = prevPrimary !== lane.id;
    // 拖到哪条泳道，那条就成为「主环节」，原来挂着的其他环节保留（跨环节不丢）
    var rest = stagesOf(r).filter(function (s) { return s !== lane.id; });
    r.stages = lane.id ? [lane.id].concat(rest) : rest;
    r.stage = r.stages[0] || null;
    touch(r);
    scheduleSave(); render();
    if (changedStage) toast("已设为主环节「" + lane.name + "」" + (r.stages.length > 1 ? "（仍跨 " + r.stages.length + " 个环节）" : ""));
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
    // 弹层挂在 #topo 下面（absolute），所以坐标要减 #topo 的位置，而不是画布的位置，
    // 否则会整体偏上一条工具栏的高度（v0.7.9 修）。
    var host = $("topo").getBoundingClientRect();
    var vp = $("topo-viewport").getBoundingClientRect();
    pop.hidden = false;
    var w = pop.offsetWidth || 280, h = pop.offsetHeight || 200;
    var left = Math.min(clientX - host.left, host.width - w - 10);
    var top = Math.min(clientY - host.top + 14, vp.bottom - host.top - h - 8);
    pop.style.left = Math.max(8, left) + "px";
    pop.style.top = Math.max(8, top) + "px";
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
      topo.lastKind = kind;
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
      var kind = $("pop-kind").value;
      var res = addEdge(fromId, toId, kind, $("pop-label").value.trim());
      if (res.error) { toast(res.error); return; }
      topo.lastKind = kind;
      pop.hidden = true;
      topo.addFrom = null;
      scheduleSave(); render(); toast("已添加关系");
    });
  }
  function renderStagePanel() {
    var list = sortedStages();
    if (!list.length) {
      $("stage-list").innerHTML = '<p class="hint">还没有环节。新建后把节点拖进泳道即可。</p>';
      return;
    }
    // v0.7.6：只留「改名 + 条数 + 左右调序 + 删除」，颜色自动分配
    $("stage-list").innerHTML = list.map(function (st, i) {
      var n = state.resources.filter(function (r) { return stagesOf(r).indexOf(st.id) >= 0; }).length;
      return '<div class="manage-row stage-row" data-id="' + esc(st.id) + '">' +
        '<span class="dot" style="background:' + esc(st.color || "#7a7468") + '"></span>' +
        '<input class="s-name" type="text" value="' + esc(st.name) + '" aria-label="环节名">' +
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
      row.querySelector(".s-left").addEventListener("click", function () {
        if (moveStage(id, "left")) { scheduleSave(); render(); renderStagePanel(); }
      });
      row.querySelector(".s-right").addEventListener("click", function () {
        if (moveStage(id, "right")) { scheduleSave(); render(); renderStagePanel(); }
      });
      row.querySelector(".s-del").addEventListener("click", function () {
        var st = stageById(id);
        var n = state.resources.filter(function (r) { return stagesOf(r).indexOf(id) >= 0; }).length;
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
      if (panelOpen() && !$("stage-panel").hidden) { closePanels(); return; }
      openPanel("stage-panel");
      renderStagePanel();
    });
    $("stage-close").addEventListener("click", closePanels);
    $("new-stage-btn").addEventListener("click", function () {
      // 颜色按环节数自动轮换
      var color = COLORS[state.stages.length % COLORS.length];
      var res = createStage($("new-stage-name").value, color);
      if (res.error) { $("stage-notice").textContent = res.error; return; }
      $("new-stage-name").value = "";
      $("stage-notice").textContent = "";
      scheduleSave(); render(); renderStagePanel();
      toast("已新建环节「" + res.stage.name + "」");
    });
    $("topo-zoom-in").addEventListener("click", function () { zoomTopo(1.2); });    $("topo-zoom-out").addEventListener("click", function () { zoomTopo(1 / 1.2); });
    $("topo-fit").addEventListener("click", fitTopo);
    $("topo-share").addEventListener("click", function (e) { copyTopoImage(e.currentTarget); });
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
  // v0.7.8：老库里的「待评估」清成不标状态（这个状态对判断毫无信息量）
  function dropStaleStatus(library) {
    var dirty = false;
    (library.resources || []).forEach(function (r) {
      if (r.status && STATUSES.indexOf(r.status) < 0) { r.status = ""; dirty = true; }
    });
    return dirty;
  }
  function boot(library, savedUi) {
    state = library;
    if (dropStaleStatus(state)) scheduleSave();
    if (!booted) {
      if (savedUi && (savedUi.view === "card" || savedUi.view === "list")) ui.view = savedUi.view;
      if (savedUi && savedUi.sort) ui.sort = savedUi.sort;
      if (savedUi && (savedUi.mode === "topo" || savedUi.mode === "library")) ui.mode = savedUi.mode;
      // 上次没导入的解析草稿（关窗口/刷新页面后由它捡回来）
      if (savedUi && savedUi.addDraft && savedUi.addDraft.entries) ui.addDraft = savedUi.addDraft;
      // 用户手动选过的主题优先于 magpie 传进来的 theme 参数
      if (savedUi && (savedUi.theme === "light" || savedUi.theme === "dark")) {
        ui.theme = savedUi.theme;
        document.documentElement.dataset.theme = savedUi.theme;
      }
      booted = true;
    }
    paintThemeBtn();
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
      if (panelOpen() && !$("add-panel").hidden) { closePanels(); return; }
      openPanel("add-panel");
      restoreAddDraft();   // 上次没导入的解析结果，重开面板就填回来
    });
    $("add-cancel").addEventListener("click", closePanels);   // 只关面板：草稿留着，下次打开还在
    $("add-clear").addEventListener("click", function () { clearAddDraft(false); });
    // 添加面板的环节胶囊是多选：重建 DOM 后靠事件委托接住点击
    $("add-panel").addEventListener("click", function (e) {
      var chip = e.target && e.target.closest ? e.target.closest("#add-stages .chip") : null;
      if (!chip) return;
      e.preventDefault();
      var sid = chip.dataset.stage || "";
      var chips = Array.from($("add-stages").querySelectorAll(".chip"));
      var noneChip = $("add-stages").querySelector(".chip-none");
      if (!sid) {
        chips.forEach(function (b) { b.classList.toggle("on", b === noneChip); b.setAttribute("aria-pressed", b === noneChip ? "true" : "false"); });
        return;
      }
      chip.classList.toggle("on");
      chip.setAttribute("aria-pressed", chip.classList.contains("on") ? "true" : "false");
      if (noneChip) {
        var any = $("add-stages").querySelector(".chip.on:not(.chip-none)");
        noneChip.classList.toggle("on", !any);
        noneChip.setAttribute("aria-pressed", any ? "false" : "true");
      }
    });
    $("add-preview-btn").addEventListener("click", function () {
      var entries = parsePaste($("add-text").value);
      addDraft = { key: addKey(), entries: entries };
      renderAddPreview(entries);
      stashAddDraft(entries);
      $("add-notice").textContent = entries.length
        ? "解析出 " + entries.length + " 条，勾选后确认导入。" : "没有可解析的内容。";
    });
    $("add-submit").addEventListener("click", submitAdd);
    $("export-btn").addEventListener("click", function () { showIo("export"); });
    $("import-btn").addEventListener("click", function () { showIo("import"); });
    $("enrich-btn").addEventListener("click", function () {
      // v0.9.1：这里改成「重新校正元信息」面板 —— 既能只补缺失，也能覆盖重写上次解析错的
      if (AI.busy) { toast("上一个 AI 任务还在跑，进度在右下角"); return; }
      openPanel("reai-panel");
      reaiUpdateCount();
    });
    $("prompt-btn").addEventListener("click", showPrompt);
    $("prompt-close").addEventListener("click", closePanels);
    $("prompt-refresh").addEventListener("click", refreshPrompt);
    $("prompt-copy").addEventListener("click", function (e) { copyText($("prompt-text").value, e.target); });
    $("prompt-intro").addEventListener("input", refreshPrompt);
    Array.prototype.forEach.call(document.querySelectorAll('input[name="prompt-scope"]'), function (el) {
      el.addEventListener("change", refreshPrompt);
    });
    ["prompt-include-prompts", "prompt-include-relations", "prompt-include-unused"].forEach(function (id) {
      $(id).addEventListener("change", refreshPrompt);
    });
    $("detail-close").addEventListener("click", closeDetail);
    $("backdrop").addEventListener("click", closeDetail);
    wireDock();
    mountPanels();
    $("modal-x").addEventListener("click", closePanels);
    $("modal").addEventListener("pointerdown", function (e) {
      if (e.target === $("modal")) closePanels();   // 点空白处收起
    });
    document.addEventListener("keydown", function (e) {
      var tag = (document.activeElement || {}).tagName;
      var typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault(); $("search").focus(); $("search").select();
      } else if (e.key === "/" && !typing) {
        e.preventDefault(); $("search").focus();
      } else if (e.key === "Escape") {
        if (panelOpen()) closePanels();
        else if (!$("detail").hidden) closeDetail();
        else if (document.activeElement === $("search") && filter.q) {
          $("search").value = ""; filter.q = ""; $("search-clear").hidden = true; render();
        }
      }
    });
    $("manage-btn").addEventListener("click", function () {
      if (panelOpen() && !$("manage-panel").hidden) { closePanels(); return; }
      openPanel("manage-panel");
      renderManage();
    });
    $("manage-close").addEventListener("click", closePanels);
    $("new-col-btn").addEventListener("click", function () {
      // 颜色按已有集合数自动轮换，用户只填名字
      var color = COLORS[state.collections.length % COLORS.length];
      var res = createCollection($("new-col-name").value, "", color, "");
      if (res.error) { $("manage-notice").textContent = res.error; return; }
      $("new-col-name").value = "";
      $("manage-notice").textContent = "";
      scheduleSave(); render(); toast("已新建集合「" + res.collection.name + "」");
    });
    wireBatch();
    wireTopo();
    wireReai();
    wireSync();
    $("mode-library").addEventListener("click", function () {
      ui.mode = "library"; scheduleSave(); render();
    });
    $("mode-topo").addEventListener("click", function () {
      ui.mode = "topo";
      topo.fitted = false;          // 换了版式（铺满整屏）要重新适应宽度
      scheduleSave(); render();
    });
    // 窗口尺寸变了（拓扑图是铺满整屏的）——重新适配一次，别让画布比例跑偏
    var resizeTimer = null;
    window.addEventListener("resize", function () {
      if (ui.mode !== "topo") return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { topo.fitted = false; renderTopo(); }, 150);
    });

    var seed = window.__SEED__ || { version: 1, collections: [], resources: [] };
    $("save-state").textContent = "加载中…";
    applyShell();          // 主题 / magpie 设计令牌（带路页通过查询串传过来）
    paintThemeBtn();
    if (window.matchMedia) {
      var mq = matchMedia("(prefers-color-scheme: dark)");
      if (mq.addEventListener) mq.addEventListener("change", function () { if (!ui.theme) paintThemeBtn(); });
    }
    wireAi();
    api("/api/bootstrap").then(function (data) {
      AI.models = (data.ai && data.ai.models) || [];
      AI.error = (data.ai && data.ai.error) || "";
      if (data.ai && data.ai.model && !AI.model) AI.model = data.ai.model;
      if (data.settings && data.settings.aiAuto === false) AI.auto = false;
      if (data.settings && data.settings.aiModel) AI.model = data.settings.aiModel;
      if (data.settings && Number(data.settings.aiTimeoutSec) >= 15) AI.timeoutSec = Number(data.settings.aiTimeoutSec);
      renderAiControls();
      if (data.sync) {
        renderSyncStatus(data.sync);
        // 开了自动同步、密码也记住过：起来先拉一次，把另一台机器的改动接过来
        if (data.sync.configured && data.sync.autosync && data.sync.remember) {
          setTimeout(function () { syncRun("pull", { silent: true }); }, 2200);
        }
      }
      var library = data.library;
      if (library && Array.isArray(library.resources)) {
        var warm = { version: 1, collections: library.collections || [],
          resources: library.resources, stages: library.stages, edges: library.edges };
        var changed = migrate(warm) + backfillIcons(warm, seed);
        boot(warm, data.ui, data.settings);
        if (changed > 0) scheduleSave();
        else $("save-state").textContent = "已保存";
        // 起来之后后台补真图标（URL favicon / GitHub 作者头像），不挡首屏
        setTimeout(function () { hydrateIcons({}); }, 700);
        setTimeout(function () { pickLastParse(); }, 900);
      } else {
        boot(seed);
        scheduleSave();
      }
    }).catch(function (err) {
      boot(seed);
      $("save-state").textContent = "连不上插件服务：" + (err.message || err);
      toast("没连上本地服务（127.0.0.1 端口被占用或服务没起来），当前是种子数据预览");
    });
  });
})();
