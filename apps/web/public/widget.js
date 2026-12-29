/* EasyTransfer booking widget.
 *
 *   <div data-easytransfer="your-address" data-lang="en" data-theme="light"></div>
 *   <script src="https://www.easytransferportugal.com/widget.js" async></script>
 *
 * data-lang: pt, en, es, fr, de, nl (the page's own language if left out).
 * data-theme: light, dark, auto. Several per page are fine, and so is this
 * file twice. For forms added to the page later: window.EasyTransfer.scan().
 */
(function () {
  "use strict";
  if (window.EasyTransfer && window.EasyTransfer.scan) return window.EasyTransfer.scan();

  var script = document.currentScript || document.querySelector('script[src*="/widget.js"]');
  if (!script || !script.src) return;
  var origin = new URL(script.src, location.href).origin;
  var titles = {
    pt: "Reserva de transfers",
    en: "Transfer booking",
    es: "Reserva de traslados",
    fr: "Réservation de transferts",
    de: "Transferbuchung",
    nl: "Transfer boeken",
  };
  var themes = { light: 1, dark: 1, auto: 1 };
  var frames = [];

  function language(el) {
    var l = (el.getAttribute("data-lang") || document.documentElement.lang || "en").slice(0, 2).toLowerCase();
    return Object.prototype.hasOwnProperty.call(titles, l) ? l : "en";
  }

  function mount(el) {
    var slug = (el.getAttribute("data-easytransfer") || "").trim();
    if (!slug || el.getAttribute("data-easytransfer-ready")) return;
    el.setAttribute("data-easytransfer-ready", "1");
    var lang = language(el);
    var theme = el.getAttribute("data-theme");
    if (!Object.prototype.hasOwnProperty.call(themes, theme)) theme = "light";
    var f = document.createElement("iframe");
    f.title = titles[lang];
    f.loading = "lazy";
    f.setAttribute("scrolling", "no");
    f.setAttribute("allowtransparency", "true");
    /* About the size it will have, so the page does not jump when it opens. */
    var w = el.clientWidth;
    /* Inside a frame the visitor's preference is the one of the frame
       element: fixed to light, «auto» would never be dark. */
    f.style.cssText = "display:block;width:100%;border:0;background:transparent;color-scheme:" + (theme === "auto" ? "light dark" : "light") + ";height:" + (w >= 768 ? 256 : w >= 512 ? 350 : 520) + "px";
    var params = new URLSearchParams({ lang: lang, theme: theme });
    ["layout", "brand", "color", "radius", "title", "cta", "target"].forEach(function (key) {
      var value = el.getAttribute("data-" + key);
      if (value) params.set(key, value);
    });
    f.src = origin + "/widget/" + encodeURIComponent(slug) + "?" + params.toString();
    frames.push(f);
    el.appendChild(f);
  }

  function scan() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-easytransfer]"), mount);
  }

  window.addEventListener("message", function (e) {
    if (e.origin !== origin || !e.data || e.data.type !== "easytransfer:height") return;
    var h = Number(e.data.height);
    if (!(h > 0 && h < 4000)) return;
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow === e.source) frames[i].style.height = Math.ceil(h) + "px";
    }
  });

  window.EasyTransfer = { scan: scan };
  scan();
  /* The script can run before the page is whole. */
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan);
})();
