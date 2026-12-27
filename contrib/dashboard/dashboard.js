/* net-merge dashboard — live front-end */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const SVG_NS = "http://www.w3.org/2000/svg";
  const PALETTE = ["#1C00FF", "#363636", "#00A38C", "#9A5B00", "#FF2019", "#868585"];
  const MAX_POINTS = 150;

  let state = null;
  let busy = false;
  let history = [];                     // {t, total, per:{name: mbps}}
  const colors = new Map();
  const cards = new Map();
  const svgEl = (tag, attrs = {}) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  };

  // ---------- formatting ----------
  const fmt = (n, d = 1) => (typeof n === "number" && isFinite(n) ? n.toFixed(d) : "–");
  const fmtSpeed = (n) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));
  const fmtBytes = (b) => {
    if (!b) return "0 B";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0, v = b;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
  };
  const fmtDur = (s) => {
    if (s == null) return "–";
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
    if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
    return `${sec}s`;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const colorFor = (name) => {
    if (!colors.has(name)) colors.set(name, PALETTE[colors.size % PALETTE.length]);
    return colors.get(name);
  };
  const effRunning = () => !!state && (state.running || state.on);
  const isPhone = (n) => !!n.phone || /rndis|tether|iphone|android/i.test(n.name);

  // ---------- feedback ----------
  function toast(title, body, ok) {
    const el = document.createElement("div");
    el.className = "toast " + (ok ? "ok" : "err");
    el.innerHTML = `<b>${esc(title)}</b>${esc(body || "")}`;
    $("toasts").appendChild(el);
    setTimeout(() => {
      el.classList.add("out");
      setTimeout(() => el.remove(), 260);
    }, 4200);
  }

  function log(text, kind = "") {
    const out = $("out");
    if (out.dataset.fresh !== "1") { out.textContent = ""; out.dataset.fresh = "1"; }
    const span = document.createElement("span");
    if (kind) span.className = kind;
    span.textContent = `[${new Date().toLocaleTimeString()}] ${text}\n`;
    out.appendChild(span);
    while (out.childNodes.length > 300) out.removeChild(out.firstChild);
    out.scrollTop = out.scrollHeight;
  }

  function flash(id) {
    const el = $(id);
    if (!el || !el.parentElement) return;
    el.parentElement.classList.remove("flash");
    void el.parentElement.offsetWidth;
    el.parentElement.classList.add("flash");
  }

  async function act(action, extra = {}, label) {
    if (busy) return;
    busy = true;
    updateControls();
    log(`$ net-merge ${label || action.replace("_", " ")}`, "cmd");
    try {
      const res = await fetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = await res.json();
      const text = (data.output || "").trim() || (data.ok ? "done" : "failed");
      log(text, data.ok ? "ok" : "err");
      toast(data.ok ? "✓ Done" : "✗ Failed", text, data.ok);
    } catch (e) {
      log(String(e), "err");
      toast("✗ Error", String(e), false);
    } finally {
      busy = false;
      updateControls();
      refresh();
    }
  }

  // ---------- header + controls ----------
  function renderHeader() {
    const pill = $("pill");
    pill.classList.remove("on", "idle", "off");
    if (!state) { $("pillText").textContent = "CONNECTING"; return; }
    if (state.on) { pill.classList.add("on"); $("pillText").textContent = "MERGING ON"; }
    else if (effRunning()) { pill.classList.add("idle"); $("pillText").textContent = "PAUSED"; }
    else { pill.classList.add("off"); $("pillText").textContent = "OFFLINE"; }

    const bits = [];
    if (effRunning()) {
      if (state.pid) bits.push(`pid <b>${state.pid}</b>`);
      bits.push(`<b>${esc(state.mode || "net-merge")}</b>`);
      bits.push(`uptime <b>${fmtDur(state.uptime_s)}</b>`);
    } else {
      bits.push("net-merge is <b>not running</b>");
    }
    if (state.on && state.updated_age_s != null) bits.push(`updated <b>${fmt(state.updated_age_s, 1)}s</b> ago`);
    bits.push(`<b>${new Date().toLocaleTimeString()}</b>`);
    $("meta").innerHTML = bits.join(" · ");

    const phones = (state.nics || []).filter(isPhone);
    const tb = $("bannerTether");
    if (phones.length && state.on) {
      tb.hidden = false;
      const p = phones[0];
      $("tetherTitle").textContent = `Phone USB tether active — ${p.alias || p.name}`;
      $("tetherText").textContent = "Traffic is load-balanced over your tethered phone. Cap it below if browsing feels slow.";
      $("btnCapTether").dataset.adapter = p.name;
      $("btnCapTether").textContent = p.limit > 0 ? `Tether capped at ${fmt(p.limit, 0)} Mbit/s` : "Cap tether at 25 Mbit/s";
    } else {
      tb.hidden = true;
    }
    const offline = !effRunning() && !!state;
    $("bannerOffline").hidden = !offline;
    if (offline) {
      const count = (state.nics || []).length;
      $("offlineText").textContent = count
        ? `${count} adapter${count === 1 ? "" : "s"} detected. Launch net-merge with administrator privileges to start merging.`
        : "No adapters are attached. Launch the background engine with administrator privileges to begin merging connections.";
    }
  }

  function updateControls() {
    if (!state) return;
    const on = state.on, running = effRunning();
    $("btnStart").hidden = running;
    $("btnResume").disabled = busy || !running || on;
    $("btnPause").disabled = busy || !running || !on;
    $("btnRestart").disabled = busy || !running;
    $("btnQuit").disabled = busy || !running;
    $("btnAutostart").disabled = busy;
    const auto = !!state.autostart;
    $("btnAutostart").querySelector("span").textContent = `Start at sign-in: ${auto ? "ON" : "OFF"}`;
    $("btnAutostart").dataset.act = auto ? "autostart_off" : "autostart_on";
  }

  // ---------- KPI tiles ----------
  function setVal(id, text) {
    const el = $(id);
    if (!el) return;
    if (el.textContent !== text) el.textContent = text;
  }

  function renderTiles() {
    const t = state.totals || {};
    if (!state.on) {
      setVal("mDown", "–"); setVal("mUp", "–");
      setVal("lDown", "–"); setVal("lUp", "–");
      setVal("flows", "–");
      const detected = t.adapters || 0;
      $("flowsHint").textContent = detected
        ? `${detected} adapter${detected === 1 ? "" : "s"} detected`
        : "active / total";
      setVal("uptime", fmtDur(state.uptime_s));
      $("uptimeHint").textContent = effRunning() ? "paused" : "not running";
      return;
    }
    setVal("mDown", fmtSpeed(t.viaDown || 0));
    setVal("mUp", fmtSpeed(t.viaUp || 0));
    setVal("lDown", fmtSpeed(t.linkDown || 0));
    setVal("lUp", fmtSpeed(t.linkUp || 0));
    setVal("flows", `${t.active ?? 0} / ${t.total ?? 0}`);
    $("flowsHint").textContent = t.failed ? `${t.failed} failed · ${t.adapters} adapters` : `${t.adapters} adapter${t.adapters === 1 ? "" : "s"}`;
    setVal("uptime", fmtDur(state.uptime_s));
    $("uptimeHint").textContent = state.mode || "since started";
  }

  function renderSettings() {
    $("sAutostart").textContent = state.autostart ? "ON" : "OFF";
    $("sGame").textContent = state.settings.game_mode ? "ON" : "OFF";
    $("sCool").textContent = state.settings.phone_cooling ? "ON" : "OFF";
    const lims = Object.entries(state.limits || {});
    $("sLimits").textContent = lims.length ? lims.map(([k, v]) => `${k}: ${v} Mbit/s`).join(", ") : "none";
    $("sV6").textContent = state.on ? (state.v6 || "–") : "–";
    $("pState").textContent = state.paths.state_dir;
    $("pExe").textContent = state.paths.exe;
  }

  // ---------- adapters (keyed DOM so the limit input never loses focus) ----------
  function iconFor(n) {
    if (isPhone(n)) return "M17 1H7c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-2-2-2zm0 18H7V5h10v14z";
    if (/wi-?fi|wireless/i.test(n.name)) return "M1 9l2 2c4.97-4.97 13.03-4.97 18 0l2-2C16.93 2.93 7.08 2.93 1 9zm8 8 3 3 3-3a4.237 4.237 0 0 0-6 0zm-4-4 2 2a7.074 7.074 0 0 1 10 0l2-2C15.14 9.14 8.87 9.14 5 13z";
    return "M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10z";
  }

  function buildCard(name) {
    const el = document.createElement("article");
    el.className = "card adapter reveal";
    el.dataset.name = name;
    el.addEventListener("animationend", (e) => {
      if (e.target === el) el.classList.remove("reveal");
    });
    // Never leave the entrance class on the node: it must not replay on any re-insertion.
    setTimeout(() => el.classList.remove("reveal"), 1600);
    el.innerHTML = `
      <div>
        <div class="ad-head">
          <div class="ad-id">
            <span class="ad-icon" aria-hidden="true"><svg viewBox="0 0 24 24" data-f="icon"></svg></span>
            <div style="min-width:0">
              <h3 class="ad-name"><span data-f="title"></span><span class="ad-alias" data-f="alias"></span></h3>
              <div class="ad-ip" data-f="ip"></div>
            </div>
          </div>
          <div class="ad-speed">
            <span class="num" data-f="via"></span><span class="unit" data-f="unit"> Mbit/s</span>
            <div class="sub" data-f="viaup"></div>
          </div>
        </div>
        <div class="badges" data-f="badges" style="margin-top:10px"></div>
        <div class="share" style="margin-top:10px"><div data-f="bar"></div></div>
        <div class="metrics">
          <div class="metric"><div class="mk">Link ↓ / ↑</div><div class="mv" data-f="link"></div></div>
          <div class="metric"><div class="mk">Flows Active / Total</div><div class="mv" data-f="flows"></div></div>
          <div class="metric"><div class="mk">Weight V4 / V6</div><div class="mv" data-f="weight"></div></div>
          <div class="metric"><div class="mk">Failed</div><div class="mv" data-f="failed"></div></div>
          <div class="metric"><div class="mk">Transferred</div><div class="mv" data-f="bytes"></div></div>
          <div class="metric"><div class="mk">Limit</div><div class="mv" data-f="limit"></div></div>
        </div>
      </div>
      <div class="limit-row">
        <div class="limit-input">
          <label>Speed limit</label>
          <input type="number" min="0" step="1" placeholder="Unlimited" data-f="limitInput">
          <span class="hint">Mbit/s (0 = off)</span>
        </div>
        <div class="control-btns">
          <button type="button" class="small" data-f="limitSet">Set</button>
          <button type="button" class="small ghost" data-f="limitClear">Unlimited</button>
        </div>
      </div>`;
    const q = (f) => el.querySelector(`[data-f="${f}"]`);
    q("limitSet").addEventListener("click", () => {
      const v = q("limitInput").value.trim();
      act("limit", { adapter: name, mbps: v === "" ? 0 : Number(v) }, `limit ${name} ${v === "" ? "off" : v}`);
    });
    q("limitClear").addEventListener("click", () => act("limit", { adapter: name, mbps: 0 }, `limit ${name} off`));
    q("limitInput").addEventListener("keydown", (e) => { if (e.key === "Enter") q("limitSet").click(); });
    cards.set(name, el);
    return el;
  }

  function renderAdapters() {
    const nics = state.nics || [];
    const box = $("adapters");
    const empty = $("adapterEmpty");

    if (nics.length === 0) {
      box.innerHTML = "";
      cards.clear();
      empty.hidden = false;
      if (state.on) {
        $("emptyTitle").textContent = "No adapters reported yet";
        $("emptyText").textContent = "Stats appear within a couple of seconds.";
      } else if (effRunning()) {
        $("emptyTitle").textContent = "Merging is paused";
        $("emptyText").textContent = "Click Resume above to start balancing traffic again.";
      } else {
        $("emptyTitle").textContent = "net-merge is not running";
        $("emptyText").textContent = "Click Start (UAC) above to launch the tray app and begin merging.";
      }
      return;
    }
    empty.hidden = true;

    const names = nics.map((n) => n.name);
    const same = names.length === cards.size && names.every((n) => cards.has(n));
    if (!same) {
      box.innerHTML = "";
      cards.clear();
      names.forEach((n) => box.appendChild(buildCard(n)));
    } else {
      // Only touch the DOM when the adapter order actually changed. Re-appending an
      // existing node restarts its CSS entrance animation in Chromium.
      const current = Array.from(box.children).map((el) => el.dataset.name);
      if (current.join("\u0000") !== names.join("\u0000")) {
        names.forEach((n) => box.appendChild(cards.get(n)));
      }
    }

    const totalVia = Math.max(0.0001, state.totals.via);
    for (const n of nics) {
      const el = cards.get(n.name);
      const q = (f) => el.querySelector(`[data-f="${f}"]`);
      const color = colorFor(n.name);
      const live = state.on && n.live !== false;
      const kind = isPhone(n) ? "phone" : /wi-?fi|wireless/i.test(n.name) ? "wifi" : "ethernet";
      el.dataset.kind = kind;
      el.dataset.down = live && (!n.present || n.state !== "up") ? "1" : "0";
      el.classList.toggle("gone", live && !n.present);
      el.classList.toggle("idle", !live);

      q("icon").innerHTML = `<path d="${iconFor(n)}"/>`;
      q("title").textContent = n.name;
      q("alias").textContent = n.alias && n.alias !== n.name ? `“${n.alias}”` : "";
      const ipBits = [];
      if (n.ip) ipBits.push(`v4 ${n.ip}`);
      if (n.ip6) ipBits.push(`v6 ${n.ip6}`);
      q("ip").textContent = ipBits.join(" · ") || "no address";

      q("via").textContent = live ? fmtSpeed(n.via) : "–";
      q("unit").textContent = live ? " Mbit/s" : "";
      q("via").style.color = live && n.via > 0 ? color : "var(--faint)";
      q("viaup").textContent = live ? `↓${fmt(n.viaDown)} ↑${fmt(n.viaUp)} Mbit/s` : "not merging";
      q("bar").style.width = (live ? Math.max(2, Math.min(100, (n.via / totalVia) * 100)) : 0) + "%";
      q("bar").style.background = color;

      const badges = [];
      if (live) {
        if (!n.present) badges.push('<span class="badge bad">gone</span>');
        badges.push(`<span class="badge ${n.state === "up" ? "ok" : "bad"}">IPv4 ${esc(n.state)}</span>`);
        badges.push(`<span class="badge ${n.state6 === "up" ? "ok" : ""}">${n.state6 === "up" ? "IPv6 up" : "IPv6 off"}</span>`);
        if (isPhone(n)) badges.push('<span class="badge warn">Phone tether</span>');
        if (n.cool > 0) badges.push(`<span class="badge accent">Cooling: ${fmt(n.cool, 1)} Mbit/s</span>`);
        if (n.failed > 0) badges.push(`<span class="badge bad">${n.failed} failed</span>`);
      } else {
        badges.push('<span class="badge">detected</span>');
        if (effRunning()) badges.push('<span class="badge warn">merging paused</span>');
        if (isPhone(n)) badges.push('<span class="badge warn">Phone tether</span>');
      }
      if (n.limit > 0) badges.push(`<span class="badge accent">Limit: ${fmt(n.limit, n.limit % 1 ? 1 : 0)} Mbit/s</span>`);
      q("badges").innerHTML = badges.join("");

      if (live) {
        q("link").textContent = `↓${fmt(n.linkDown)} / ↑${fmt(n.linkUp)}`;
        q("flows").textContent = `${n.active} / ${n.total}`;
        q("weight").textContent = `${fmt(n.weight, 2)} / ${fmt(n.weight6, 2)}`;
        q("failed").textContent = String(n.failed);
        q("failed").classList.toggle("err", n.failed > 0);
        q("bytes").textContent = `↓${fmtBytes(n.bytesIn)} ↑${fmtBytes(n.bytesOut)}`;
      } else {
        q("link").textContent = "–";
        q("flows").textContent = "–";
        q("weight").textContent = "–";
        q("failed").textContent = "–";
        q("failed").classList.remove("err");
        q("bytes").textContent = "–";
      }
      q("limit").textContent = n.limit > 0 ? `${fmt(n.limit, n.limit % 1 ? 1 : 0)} Mbit/s` : "unlimited";

      const input = q("limitInput");
      if (document.activeElement !== input) input.value = n.limit > 0 ? String(n.limit) : "";
      q("limitClear").disabled = busy || !(n.limit > 0);
      q("limitSet").disabled = busy;
    }
  }

  // ---------- chart ----------
  function pushHistory() {
    if (!state || !state.on) { if (history.length) history = []; return; }
    const per = {};
    for (const n of state.nics) per[n.name] = n.via;
    const last = history[history.length - 1];
    if (last && state.time - last.t > 6) history = [];
    history.push({ t: state.time, total: state.totals.via || 0, per });
    while (history.length > MAX_POINTS) history.shift();
  }

  function niceMax(v) {
    if (v <= 0) return 10;
    const pow = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / pow;
    const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return step * pow;
  }

  function renderLegend() {
    const nics = state && state.on ? state.nics : [];
    const items = nics.map((n) => {
      const c = colorFor(n.name);
      return `<span class="item"><span class="swatch" style="background:${c}"></span>${esc(n.alias || n.name)} <b>${fmt(n.via)} Mbit/s</b></span>`;
    });
    items.push(`<span class="item push"><span class="swatch dash"></span>Total <b>${state && state.on ? fmt(state.totals.via) : "–"} Mbit/s</b></span>`);
    $("legend").innerHTML = items.join("");
  }

  function drawChart() {
    const svg = $("chart");
    svg.innerHTML = "";
    const W = 720, H = 210, L = 44, R = 708, T = 12, B = 178;
    const now = state ? state.time : Date.now() / 1000;
    const t0 = now - 120;

    const visible = history.filter((p) => p.t >= t0 - 1);
    let peak = 0;
    for (const p of visible) {
      peak = Math.max(peak, p.total);
      for (const k in p.per) peak = Math.max(peak, p.per[k]);
    }
    const yMax = niceMax(peak * 1.15 || 10);

    // grid + y labels
    const gGrid = svgEl("g");
    for (let i = 0; i <= 4; i++) {
      const y = B - ((B - T) * i) / 4;
      gGrid.appendChild(svgEl("line", {
        x1: L, x2: R, y1: y, y2: y,
        stroke: i === 0 ? "#DADADA" : "#E8E8E8",
        "stroke-width": 1,
        "stroke-dasharray": i === 0 ? "" : "2 3",
      }));
      const label = svgEl("text", {
        x: L - 8, y: y + 1, "text-anchor": "end", "dominant-baseline": "middle",
        "font-family": "Spline Sans Mono, Consolas, monospace", "font-size": 10, fill: "#868585",
      });
      const v = (yMax * i) / 4;
      label.textContent = v >= 100 ? v.toFixed(0) : v.toFixed(v < 10 ? 1 : 0);
      gGrid.appendChild(label);
    }
    svg.appendChild(gGrid);

    // x labels
    const gX = svgEl("g");
    for (let s = 120; s >= 0; s -= 30) {
      const x = L + ((R - L) * (1 - s / 120));
      const t = svgEl("text", {
        x: Math.min(R - 12, Math.max(L + 14, x)), y: 196, "text-anchor": "middle",
        "font-family": "Spline Sans Mono, Consolas, monospace", "font-size": 10, fill: "#868585",
      });
      t.textContent = s === 0 ? "now" : `-${s}s`;
      gX.appendChild(t);
    }
    svg.appendChild(gX);

    if (visible.length === 0) {
      const msg = svgEl("text", {
        x: (L + R) / 2, y: (T + B) / 2, "text-anchor": "middle", "dominant-baseline": "middle",
        "font-family": "Inter, system-ui, sans-serif", "font-size": 13, fill: "#B6B7B9",
      });
      msg.textContent = state && state.on ? "Waiting for traffic data…" : "No live data — start net-merge to see throughput";
      svg.appendChild(msg);
      return;
    }

    const xOf = (t) => L + ((R - L) * Math.min(1, Math.max(0, (t - t0) / 120)));
    const yOf = (v) => B - ((B - T) * Math.min(1, v / yMax));

    const names = Object.keys(visible[visible.length - 1].per);
    for (const name of names) {
      const color = colorFor(name);
      const pts = visible.filter((p) => p.per[name] != null).map((p) => [xOf(p.t), yOf(p.per[name])]);

      if (pts.length >= 2) {
        const line = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
        svg.appendChild(svgEl("path", {
          d: `${line} L${pts[pts.length - 1][0].toFixed(1)},${B} L${pts[0][0].toFixed(1)},${B} Z`,
          fill: color, "fill-opacity": 0.07, stroke: "none",
        }));
        svg.appendChild(svgEl("path", {
          d: line, fill: "none", stroke: color, "stroke-width": 2.2,
          "stroke-linejoin": "round", "stroke-linecap": "round",
        }));
      }
      const lastPt = pts[pts.length - 1];
      svg.appendChild(svgEl("circle", { cx: lastPt[0], cy: lastPt[1], r: 3.4, fill: color }));
    }

    // dashed total line
    if (visible.length >= 2) {
      const totalLine = visible.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.t).toFixed(1)},${yOf(p.total).toFixed(1)}`).join(" ");
      svg.appendChild(svgEl("path", {
        d: totalLine, fill: "none", stroke: "#363636", "stroke-width": 1.4,
        "stroke-dasharray": "5 4", "stroke-linejoin": "round", opacity: 0.6,
      }));
    }
  }

  // ---------- render + poll ----------
  function render() {
    renderHeader();
    renderTiles();
    renderAdapters();
    renderLegend();
    renderSettings();
    updateControls();
    drawChart();
  }

  async function refresh() {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      state = await res.json();
      pushHistory();
      render();
    } catch (e) {
      const pill = $("pill");
      pill.className = "pill off";
      $("pillText").textContent = "SERVER UNREACHABLE";
      $("meta").textContent = "Is dashboard.py still running? " + String(e);
    }
  }

  // ---------- events ----------
  document.querySelectorAll("[data-act]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.act;
      if (action === "autostart") return;
      act(action);
    });
  });
  $("btnAutostart").addEventListener("click", () => {
    const action = $("btnAutostart").dataset.act || "autostart_on";
    act(action);
  });
  $("btnBannerStart").addEventListener("click", () => act("start"));
  $("btnCapTether").addEventListener("click", (e) => {
    const adapter = e.currentTarget.dataset.adapter || "Ethernet";
    act("limit", { adapter, mbps: 25 }, `limit ${adapter} 25`);
  });
  $("btnClearLog").addEventListener("click", () => {
    $("out").textContent = "";
    $("out").dataset.fresh = "1";
    log("Console cleared.");
  });
  window.addEventListener("resize", drawChart);

  const chip = $("urlChip");
  if (chip) chip.textContent = location.host;
  refresh();
  setInterval(refresh, 1000);
  setInterval(() => {
    // keep the clock ticking between refreshes without touching the API
    if (state && document.querySelector("#meta")) {
      const clock = new Date().toLocaleTimeString();
      const meta = $("meta");
      const parts = meta.innerHTML.split(" · ");
      parts[parts.length - 1] = `<b>${clock}</b>`;
      meta.innerHTML = parts.join(" · ");
    }
  }, 1000);
})();
