const SETS = {
  app: [
    { label: "1. Warm Paper & Forest (Notion / Wise)", file: "app-1-warm-editorial.html" },
    { label: "2. Monochrome Precision (Linear / Raycast)", file: "app-2-linear-precision.html" },
    { label: "3. Swiss Fintech Daylight (Stripe / Mercury)", file: "app-3-swiss-daylight.html" },
    { label: "4. Expressive Floating Frame (Arc / Spotify)", file: "app-4-arc-floating.html" },
    { label: "5. Tactile macOS Clean (Apple / Things 3)", file: "app-5-macos-tactile.html" },
  ],
  home: [
    { label: "1. Warm Editorial Craft (LIVE NOW)", file: "/home/" },
    { label: "2. Swiss Fintech Clarity (Stripe / Mercury)", file: "home-2-swiss-fintech.html" },
    { label: "3. Technical Open-Source Grid (Vercel / GitHub)", file: "home-3-brutalist-oss.html" },
    { label: "4. Warm Friendly Consumer (Wise / Airbnb)", file: "home-4-consumer-bright.html" },
    { label: "5. Split Magazine Manifesto (Substack / FT)", file: "home-5-editorial-magazine.html" },
  ],
};

let mode = "app";
let idx = 0;
let reqSeq = 0;
const tabsEl = document.getElementById("tabs");
const frame = document.getElementById("frame");
const openRaw = document.getElementById("open-raw");
const mApp = document.getElementById("m-app");
const mHome = document.getElementById("m-home");

async function loadPreview(file) {
  const seq = ++reqSeq;
  try {
    const res = await fetch(file);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let html = await res.text();
    if (seq !== reqSeq) return;
    // Ensure relative assets (e.g. /home/img/reconcile.webp) resolve properly inside srcdoc.
    if (file === "/home/" && !/<base\b/i.test(html)) {
      html = html.replace(/<head>/i, '<head><base href="/home/">');
    }
    frame.srcdoc = html;
  } catch {
    if (seq !== reqSeq) return;
    frame.srcdoc = `<p style="font-family:system-ui;padding:24px">Could not load preview inline. <a href="${file}" target="_blank" rel="noopener">Open directly</a>.</p>`;
  }
}

function render() {
  mApp.classList.toggle("on", mode === "app");
  mHome.classList.toggle("on", mode === "home");
  const list = SETS[mode];
  tabsEl.textContent = "";
  list.forEach((item, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tab" + (i === idx ? " on" : "");
    b.textContent = item.label;
    b.addEventListener("click", () => {
      idx = i;
      render();
    });
    tabsEl.append(b);
  });
  const chosen = list[idx];
  openRaw.href = chosen.file;
  void loadPreview(chosen.file);
}

mApp.addEventListener("click", () => {
  mode = "app";
  idx = 0;
  render();
});
mHome.addEventListener("click", () => {
  mode = "home";
  idx = 0;
  render();
});
render();
