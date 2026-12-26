/*
 * Centralized VMS dashboard.
 *   left : every train -> its M-NVR units; the chosen unit lists its cameras underneath (like the VMS's own camera list)
 *   right: the chosen M-NVR's own VMS - the unchanged VMS of the train, reached through the CMS tunnel. Choosing an M-NVR opens it at once.
 */
(() => {
  "use strict";
  const TOKEN_KEY = "vms_token";
  const app = document.getElementById("app");
  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  };
  /** replaceChildren that skips null/false (the native one would print them as the words "null" / "false"). */
  const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
  const getToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch (_) { return null; } };
  const setToken = (t) => { try { localStorage.setItem(TOKEN_KEY, t); } catch (_) { /* blocked */ } };
  const toPortal = () => { try { localStorage.removeItem(TOKEN_KEY); } catch (_) { /* blocked */ } location.href = "/"; };
  const hasPortal = () => { try { return !!localStorage.getItem("hub_token"); } catch (_) { return false; } };

  let me = null;
  const S = {
    trains: [], units: 0, truncated: false, seeded: false, open: new Set(),
    query: "", mode: "q", msg: "",
    selected: null, detail: null, camera: null,   // the M-NVR on screen, its details, the camera chosen in the list
    origin: null, frameUrl: null, bodyKey: "",                  // where its VMS is served (proxy port), what the right-hand body shows now
  };

  async function api(path, opts = {}) {
    const res = await fetch(`/vms/api${path}`, {
      method: opts.method || "GET",
      headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${getToken()}` },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty */ }
    const renewed = res.headers.get("X-Renewed-Token");
    if (renewed && res.ok) setToken(renewed);
    if (res.status === 401) { toPortal(); throw new Error("session expired - please sign in again"); }
    if (!res.ok) throw new Error((data && data.error) || `request failed (${res.status})`);
    return data;
  }

  const tkey = (t) => (t.train_no || "").toLowerCase() || "(no train)";
  const allUnits = () => S.trains.flatMap((t) => t.units.map((u) => ({ ...u, train_no: t.train_no })));
  const ago = (iso) => { if (!iso) return "never"; const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000); return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };

  // ---------- data ---------------------------------------------------------------------------------------------------
  const trainsPath = () => { const text = S.query.trim(); return `/trains${text ? `?${S.mode}=${encodeURIComponent(text)}` : ""}`; };

  async function search() {
    try {
      const r = await api(trainsPath());
      S.trains = r.trains; S.units = r.units; S.truncated = r.truncated; S.msg = "";
      if (S.query.trim()) r.trains.forEach((t) => S.open.add(tkey(t))); // a search opens what it found
      else if (!S.seeded && r.trains.length) { // first look: everything when small, else the first train
        S.seeded = true;
        (r.units <= 12 ? r.trains : r.trains.slice(0, 1)).forEach((t) => S.open.add(tkey(t)));
      }
    } catch (e) { S.msg = e.message; }
    renderList();
  }

  /** Choosing an M-NVR opens its VMS straight away. */
  async function select(unit) {
    S.selected = unit.nvr_id; S.detail = null; S.camera = null; S.origin = null; S.frameUrl = null; S.msg = "";
    location.hash = `unit=${unit.nvr_id}`;
    renderList(); renderMain();
    const id = unit.nvr_id;
    if (unit.remote_url && !unit.vms_online) {      // handled by another CMS: nothing to ask this one
      S.detail = { ...unit, remote: true, d: null }; renderMain();
      return;
    }
    try {
      const d = await api(`/units/${id}`);
      if (S.selected !== id) return;
      S.detail = d; renderMain();
      if (d.vms_online) {
        const r = await api(`/units/${id}/open`, { method: "POST" });
        if (S.selected !== id) return;
        S.origin = new URL(r.url).origin; S.frameUrl = r.url;
        S.detail = await api(`/units/${id}`);
      }
    } catch (e) { if (S.selected === id) S.msg = e.message; }
    if (S.selected === id) renderMain();
  }

  /** A camera in the left list opens that camera in the VMS's player. */
  function pickCamera(c) {
    if (!S.origin) return;
    S.camera = c.camera_no;
    S.frameUrl = `${S.origin}/player?camera=${encodeURIComponent(c.camera_no)}`;
    renderList(); renderMain();
  }

  // ---------- views --------------------------------------------------------------------------------------------------
  const dotFor = (u) => h("span", { class: `dot ${u.vms_online ? "green" : u.online ? "amber" : ""}`, title: u.vms_online ? "VMS reachable now" : u.online ? "in contact with the CMS, remote access channel closed" : "offline" });

  function unitBlock(u) {
    const sel = S.selected === u.nvr_id;
    const row = h("button", { class: `vunit${sel ? " sel" : ""}`, onclick: () => select(u) },
      dotFor(u), h("span", { class: "t1" }, `M-NVR ${u.unit_no}${u.name ? ` \u00B7 ${u.name}` : ""}`), h("span", { class: "r1" }, `${u.cameras} cam`),
      h("span", { class: "t2" }, `${u.remote_cms ? `on ${u.remote_cms} \u00B7 ` : ""}${u.mnvr_uid || ""}${u.zone_name ? ` \u00B7 ${u.zone_name}` : ""} \u00B7 ${u.online ? "online" : `seen ${ago(u.last_seen)}`}`));
    if (!sel || !(u.camera_list || []).length) return row;
    const cams = h("div", { class: "vcamlist" }, u.camera_list.map((c) =>
      h("button", { class: `vcamrow${S.camera === c.camera_no ? " sel" : ""}${c.active ? "" : " off"}`, title: `${c.name}${c.mount_position ? ` - ${c.mount_position}` : ""}${c.active ? "" : " (inactive)"}`, onclick: () => pickCamera(c) },
        h("b", {}, `C${c.camera_no}`), h("span", {}, c.name))));
    return h("div", { class: "vunitwrap" }, row, cams);
  }

  function renderList() {
    const box = document.getElementById("vlist");
    if (!box) return;
    const sum = h("div", { class: "vsum" }, S.msg && !S.selected ? S.msg : `${S.trains.length} train${S.trains.length === 1 ? "" : "s"} \u00B7 ${S.units} M-NVR${S.units === 1 ? "" : "s"}${S.truncated ? " (first 600 - narrow the search)" : ""}`);
    const rows = S.trains.map((t) => {
      const k = tkey(t); const open = S.open.has(k);
      return h("div", { class: "vtrain" },
        h("button", { class: "vth", onclick: () => { open ? S.open.delete(k) : S.open.add(k); renderList(); } },
          h("span", { class: "tw" }, open ? "\u25BE" : "\u25B8"), h("span", {}, t.train_no ? `Train ${t.train_no}` : "No train number yet"), h("span", { class: "grow" }),
          h("span", { class: `pill${t.units_online ? " green" : ""}` }, `${t.units_online}/${t.units_total} online`)),
        open ? t.units.map(unitBlock) : null);
    });
    put(box, sum, rows.length ? rows : h("div", { class: "vsum" }, S.query.trim() ? "Nothing matches." : "No M-NVR has connected yet. On the train PC run: bash start.sh --cms <address of this PC> (once). It then appears here by itself."));
  }

  const empty = (icon, text) => h("div", { class: "vempty" }, h("div", { class: "big" }, icon), h("p", {}, text));

  /** The right-hand side: a slim title strip and the VMS itself. The VMS frame is only replaced when what it shows changes. */
  function renderMain() {
    const head = document.getElementById("vhead"), body = document.getElementById("vbody");
    if (!head || !body) return;
    const d = S.detail;
    put(head, !S.selected ? [] : !d ? [h("span", { class: "muted" }, "Opening...")] : [
      h("b", {}, `Train ${d.train_no || "-"} \u00B7 M-NVR ${d.unit_no}`),
      h("span", { class: "muted" }, `${d.name || ""}${d.mnvr_uid ? ` \u00B7 ${d.mnvr_uid}` : ""}${d.zone_name ? ` \u00B7 ${d.zone_name}` : ""}`),
      h("span", { class: "grow" }),
      d.read_only ? h("span", { class: "pill", title: "VMS_USER_READONLY in config/control-room.conf" }, "read-only") : null,
      h("span", { class: `pill ${d.vms_online ? "green" : d.online ? "amber" : ""}` }, d.vms_online ? "live" : d.online ? "channel closed" : "offline")]);
    head.classList.toggle("hidden", !S.selected);

    let key, node;
    if (!S.selected) { key = "none"; node = () => empty("\u25A3", "Choose an M-NVR on the left to open its VMS."); }
    else if (S.frameUrl && d && d.vms_online) { key = `frame:${S.frameUrl}`; node = () => h("iframe", { class: "vframe", src: S.frameUrl, title: `VMS of M-NVR ${d.unit_no}`, allow: "fullscreen; autoplay", allowfullscreen: "allowfullscreen" }); }
    else if (d && d.remote) {
      key = `remote:${d.mnvr_uid}`;
      node = () => h("div", { class: "vempty" }, h("p", {}, `This M-NVR is connected to the CMS "${d.remote_cms}".`),
        h("a", { class: "btn primary", href: d.remote_url, target: "_blank", rel: "noopener" }, `Open ${d.remote_cms} and sign in to view it`));
    }
    else if (!d) { key = "loading"; node = () => empty("\u2026", "Opening the VMS..."); }
    else { key = `msg:${S.msg || d.reason}`; node = () => empty("\u25CB", S.msg || d.reason || "This M-NVR's VMS cannot be opened right now."); }
    if (key !== S.bodyKey) { S.bodyKey = key; put(body, node()); }
  }

  function renderApp() {
    const input = h("input", { type: "search", placeholder: "Train no., M-NVR no. / id, or camera...", value: S.query, "aria-label": "search" });
    const mode = h("select", { "aria-label": "search in" },
      [["q", "Anywhere"], ["train", "Train number"], ["mnvr", "M-NVR (number, id, name)"], ["camera", "Camera"]].map(([v, l]) => h("option", { value: v, ...(S.mode === v ? { selected: "selected" } : {}) }, l)));
    const go = () => { S.query = input.value; S.mode = mode.value; search(); };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    mode.addEventListener("change", go);
    put(app, h("div", { class: "vshell" },
      h("div", { class: "vtop" }, h("span", { class: "brand" }, "VMS dashboard"),
        h("span", { class: "who" }, `${me.username} \u00B7 ${me.role.replace(/_/g, " ")} \u00B7 ${me.scope}`),
        hasPortal() ? h("a", { href: "/" }, "Portal") : null, h("button", { onclick: toPortal }, "Sign out")),
      h("div", { class: "vside" },
        h("div", { class: "vsearch" }, input, h("button", { class: "btn primary", onclick: go }, "Search"), h("div", { class: "row2" }, h("span", { class: "muted" }, "in"), mode)),
        h("div", { class: "vlist", id: "vlist" })),
      h("div", { class: "vmain" }, h("div", { class: "vhead hidden", id: "vhead" }), h("div", { class: "vbody", id: "vbody" }))));
    S.bodyKey = "";
    renderList(); renderMain();
  }

  (async () => {
    if (!getToken()) return toPortal();
    try { me = await api("/me"); } catch (_) { return; }
    renderApp();
    await search();
    const m = /unit=([^&]+)/.exec(location.hash);
    if (m) { const u = allUnits().find((x) => String(x.nvr_id) === decodeURIComponent(m[1])); if (u) { S.open.add(tkey({ train_no: u.train_no })); select(u); } }
    // keep the status dots and the camera list honest while the page is open (a train goes in and out of coverage)
    setInterval(async () => {
      try {
        const r = await api(trainsPath());
        if (r.units <= 12) r.trains.filter((t) => !S.trains.some((o) => tkey(o) === tkey(t))).forEach((t) => S.open.add(tkey(t)));
        S.trains = r.trains; S.units = r.units; S.truncated = r.truncated; renderList();
      } catch (_) { /* next tick */ }
    }, 20000);
  })();
})();
