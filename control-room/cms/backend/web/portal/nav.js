/* A small "Portal" button on the CMS and RPF dashboards, shown to anyone who signed in through the portal. */
(() => {
  try { if (!localStorage.getItem("hub_token")) return; } catch (_) { return; }
  const a = document.createElement("a");
  a.href = "/";
  a.textContent = "\u2302 Portal";
  a.title = "Back to the portal (switch dashboard)";
  const s = a.style;
  s.position = "fixed"; s.left = "10px"; s.bottom = "10px"; s.zIndex = "2147483000"; s.padding = "4px 10px"; s.borderRadius = "14px";
  s.background = "#12355b"; s.color = "#fff"; s.font = "12px system-ui,sans-serif"; s.textDecoration = "none"; s.opacity = "0.85"; s.boxShadow = "0 1px 4px rgba(0,0,0,.35)";
  document.body.appendChild(a);
})();
