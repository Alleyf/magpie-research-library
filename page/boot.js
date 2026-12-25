// 带路页：把 magpie 窗口里的这个框架导航到本插件的本地服务。
//
// magpie 的插件页面跑在 sandbox="allow-scripts" 的框架里，CSP 是 connect-src 'none'，
// fetch / XHR / WebSocket 全被拒；唯一能做的联网动作是把「自己」导航到别处。
// 真正的界面（ui/）由插件的服务提供，服务里能调 magpie 的模型、能抓网页。
//
// 端口：插件选项 port（默认 3496），和服务端（server.js）读的是同一个值。
// magpie web（在另一台电脑上打开时）会给出 magpie.service —— 那是它替本服务
// 转发的路径，有就跳那里。
(async () => {
  const DEFAULT_PORT = 3496;
  let port = DEFAULT_PORT;
  let theme = "";
  let tokens = null;
  let service = "";

  // 握手要快：magnie 等页面 10 秒，等不到就判「没有响应」。
  // bridge 不在（比如直接用浏览器打开这个文件）时 1.2 秒就放弃，别把页面卡在等待上。
  const ready = await Promise.race([
    Promise.resolve(window.magpie?.ready).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 1200)),
  ]);
  try {
    if (ready) {
      if (typeof ready.dark === "boolean") theme = ready.dark ? "dark" : "light";
      if (ready.tokens && typeof ready.tokens === "object") tokens = ready.tokens;
    }
  } catch { /* 没有 bridge 就退回系统主题 */ }
  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* 旧版 magpie 没有 service */ }
  try {
    const o = await window.magpie?.options?.get?.();
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) port = Number(o.port);
  } catch { /* 没有选项就用默认端口 */ }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  if (tokens) {
    const slim = {};
    for (const [k, v] of Object.entries(tokens)) {
      const s = String(v ?? "").trim();
      if (s) slim[k] = s;
    }
    if (Object.keys(slim).length) {
      try { q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim))))); } catch { /* 编不了就只带主题 */ }
    }
  }

  // WebKit 在目标不可达时不报错：跳转失败也当没事，页面就永远停在「连接中」。
  // 5 秒后这份文档还活着，说明没跳成，换成能点重试的提示。
  function armTimeout(p) {
    setTimeout(() => {
      const said = document.getElementById("said");
      if (!said) return;
      said.textContent = "本地资源库服务没有在运行（127.0.0.1:" + p + "）";
      if (document.getElementById("boot-retry")) return;
      const btn = document.createElement("button");
      btn.id = "boot-retry";
      btn.type = "button";
      btn.textContent = "重试";
      btn.addEventListener("click", () => location.reload());
      said.appendChild(btn);
    }, 5000);
  }

  if (service) {
    armTimeout(port);
    location.replace(service + "?" + q.toString());
    return;
  }

  const target = "http://127.0.0.1:" + port + "/?" + q.toString();
  if (!isLoopback(location.hostname)) {
    showRemote(port, target);
    return;
  }
  armTimeout(port);
  location.replace(target);
})();

function isLoopback(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "" || h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
}

function showRemote(port, target) {
  const said = document.getElementById("said");
  if (!said) return;
  said.textContent = "";
  const p = (text) => {
    const el = document.createElement("p");
    el.textContent = text;
    said.appendChild(el);
    return el;
  };
  p("资源库的服务只在运行 magpie 的那台电脑上监听 127.0.0.1:" + port + "，从这台电脑连不到它。");
  p("在这台电脑上开一个 SSH 端口转发，然后点「继续」：");
  const code = p("ssh -N -L " + port + ":127.0.0.1:" + port + " <用户名>@" + location.hostname);
  code.style.fontFamily = "ui-monospace, Menlo, Consolas, monospace";
  code.style.userSelect = "all";
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "继续";
  go.addEventListener("click", () => location.replace(target));
  said.appendChild(go);
}
