/* Control-room portal: one sign-in, then only the dashboards the account's role may open. */
(() => {
  "use strict";
  const KEY = "hub_token";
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
  const store = {
    get: () => { try { return localStorage.getItem(KEY); } catch (_) { return null; } },
    set: (t) => { try { localStorage.setItem(KEY, t); } catch (_) { /* blocked */ } },
    clear: () => { try { localStorage.removeItem(KEY); } catch (_) { /* blocked */ } },
  };
  let token = store.get();

  async function api(path, opts = {}) {
    const res = await fetch(`/hub/api${path}`, {
      method: opts.method || "GET",
      headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty */ }
    if (!res.ok) { const e = new Error((data && data.error) || `request failed (${res.status})`); e.status = res.status; throw e; }
    return data;
  }

  function signOut() { store.clear(); token = null; renderLogin(); }

  function renderLogin(message) {
    const err = h("div", { class: "err" }, message || "");
    const user = h("input", { id: "u", autocomplete: "username", autofocus: "autofocus" });
    const pass = h("input", { id: "p", type: "password", autocomplete: "current-password" });
    const btn = h("button", { class: "btn primary", type: "submit" }, "Sign in");
    const form = h("form", { class: "card login" },
      h("h1", {}, "Control room"), h("p", {}, "Sign in once - you will see the dashboards your account may open."),
      h("label", { for: "u" }, "Username"), user, h("label", { for: "p" }, "Password"), pass, btn, err);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault(); err.textContent = ""; btn.disabled = true;
      try {
        const r = await api("/login", { method: "POST", body: { username: user.value, password: pass.value } });
        token = r.token; store.set(token);
        if (r.must_change_password) renderPassword(r.user, true, pass.value);
        else renderHome(r.user, r.apps, true);
      } catch (e) { err.textContent = e.message; } finally { btn.disabled = false; }
    });
    app.replaceChildren(h("div", { class: "center" }, form));
  }

  /** Set a new password. Required (nothing else opens) while the account still has a default one. */
  function renderPassword(user, forced, currentValue) {
    const err = h("div", { class: "err" });
    const cur = h("input", { id: "pc", type: "password", autocomplete: "current-password", value: currentValue || "" });
    const nw = h("input", { id: "pn", type: "password", autocomplete: "new-password" });
    const again = h("input", { id: "pa", type: "password", autocomplete: "new-password" });
    const btn = h("button", { class: "btn primary", type: "submit" }, "Set new password");
    const form = h("form", { class: "card login" },
      h("h1", {}, forced ? "Set a new password" : "Change password"),
      h("p", {}, forced ? "This account still has the default password. Choose your own to continue." : `Signed in as ${user.username}.`),
      h("label", { for: "pc" }, "Current password"), cur, h("label", { for: "pn" }, "New password"), nw, h("label", { for: "pa" }, "New password again"), again,
      h("p", { class: "muted" }, "At least 10 characters with an upper-case letter, a lower-case letter, a digit and a special character."),
      btn, forced ? null : h("button", { class: "btn", type: "button", onclick: () => init() }, "Cancel"), err);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault(); err.textContent = "";
      if (nw.value !== again.value) { err.textContent = "the two new passwords differ"; return; }
      btn.disabled = true;
      try {
        const r = await api("/password", { method: "POST", body: { current: cur.value, next: nw.value } });
        token = r.token; store.set(token);
        renderHome(r.user, r.apps, forced);
      } catch (e) { err.textContent = e.message; if (e.status === 401 && !/current/.test(e.message)) signOut(); } finally { btn.disabled = false; }
    });
    app.replaceChildren(h("div", { class: "center" }, form));
  }

  async function enter(appInfo, body, errBox) {
    try {
      const r = await api("/enter", { method: "POST", body: { app: appInfo.id, ...body } });
      try { localStorage.setItem(r.storage_key, r.token); sessionStorage.removeItem(r.storage_key); } catch (_) { errBox.textContent = "this browser blocks local storage, so the dashboard cannot keep you signed in"; return; }
      location.href = r.url;
    } catch (e) { errBox.textContent = e.message; if (e.status === 401) signOut(); }
  }

  /** The RPF dashboard's own sign-in / registration screen (an earlier RPF session of this browser is ended first). */
  function rpfAuth(tab) {
    try { localStorage.removeItem("rpf_token"); sessionStorage.removeItem("rpf_token"); } catch (_) { /* blocked */ }
    location.href = `/rpf/?${tab}`;
  }

  async function renderHome(user, apps, justSignedIn) {
    // an account with exactly one dashboard (and nothing to choose) goes straight in
    if (justSignedIn && apps.length === 1 && user.role !== "super_admin") return enter(apps[0], {}, h("div"));
    const err = h("div", { class: "err" });
    let posts = [];
    if (user.role === "super_admin" && apps.some((a) => a.id === "rpf")) { try { posts = await api("/posts"); } catch (_) { /* tile shows no posts */ } }
    const tiles = apps.map((a) => {
      let sel = null;
      const extra = [];
      const isRpfAdmin = a.id === "rpf" && user.role === "super_admin";
      const open = () => (isRpfAdmin && !posts.length ? rpfAuth("register") : enter(a, sel ? { post_id: Number(sel.value) } : {}, err));
      if (isRpfAdmin && posts.length) {
        sel = h("select", { "aria-label": "Open the RPF dashboard as post" }, posts.map((p) => h("option", { value: p.id }, `${p.name} (${p.zone_name})`)));
        extra.push(h("div", { class: "muted" }, "Open as post:"), sel);
      }
      return h("div", { class: "tile" }, h("h2", {}, a.name), h("p", {}, a.about), extra,
        h("button", { class: "btn primary", onclick: open }, isRpfAdmin && !posts.length ? "Register / sign in" : "Open"),
        isRpfAdmin && posts.length ? h("button", { class: "btn", onclick: () => rpfAuth("signin") }, "Officer sign in / register") : null);
    });
    app.replaceChildren(h("div", { class: "center" }, h("div", { class: "card portal" },
      h("div", { class: "top" }, h("div", { class: "grow" }, h("h1", {}, "Control room"),
        h("div", { class: "muted" }, `${user.username} - ${user.role.replace(/_/g, " ")}${user.zone_name ? ` - ${user.zone_name}` : ""}${user.post_name ? ` - ${user.post_name}` : ""}`)),
        h("button", { class: "btn", onclick: () => renderPassword(user, false) }, "Change password"), h("button", { class: "btn", onclick: signOut }, "Sign out")),
      h("div", { class: "tiles" }, tiles), err)));
  }

  async function init() {
    if (!token) return renderLogin();
    try { const me = await api("/me"); if (me.must_change_password) renderPassword(me.user, true, ""); else renderHome(me.user, me.apps, false); }
    catch (_) { store.clear(); token = null; renderLogin(); }
  }
  if (new URLSearchParams(location.search).has("logout")) { store.clear(); token = null; }
  init();
})();
