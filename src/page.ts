// The inspector page. One file, no build step, no third-party scripts.
// Everything that comes from a Company's server is inserted as text, never as HTML.

export const PAGE_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Runout Relay</title>
<meta name="description" content="What does a personal agent see at your front door? A Poppy 1.0 discovery inspector.">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ccircle cx='16' cy='16' r='15' fill='%23111'/%3E%3Ccircle cx='16' cy='16' r='9' fill='none' stroke='%23e85d2a' stroke-width='2'/%3E%3Ccircle cx='16' cy='16' r='2.5' fill='%23e85d2a'/%3E%3C/svg%3E">
<style>
:root{--bg:#f6f4ef;--panel:#fff;--ink:#16150f;--muted:#6b675c;--line:#e2ddd1;--accent:#c94a1c;--pass:#1f7a4d;--fail:#b3261e;--warn:#9a6700;--info:#3d5a80;--code:#efebe2;color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#121210;--panel:#1b1b18;--ink:#ecebe6;--muted:#a19d92;--line:#2f2e29;--accent:#ff7a45;--pass:#4cc28a;--fail:#ff6b61;--warn:#e0b341;--info:#8fb3e0;--code:#26251f;color-scheme:dark}}
:root[data-theme=dark]{--bg:#121210;--panel:#1b1b18;--ink:#ecebe6;--muted:#a19d92;--line:#2f2e29;--accent:#ff7a45;--pass:#4cc28a;--fail:#ff6b61;--warn:#e0b341;--info:#8fb3e0;--code:#26251f;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:920px;margin:0 auto;padding:32px 16px 64px}
a{color:var(--accent)}
code,pre,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}
code{background:var(--code);padding:1px 5px;border-radius:4px}
.eyebrow{font:600 12px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
h1{font-size:clamp(28px,5vw,40px);line-height:1.15;margin:10px 0 8px;letter-spacing:-.01em}
.lede{color:var(--muted);max-width:60ch;margin:0 0 24px}
form{display:flex;gap:8px;flex-wrap:wrap}
input[type=text]{flex:1 1 260px;min-width:0;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--ink);font:inherit}
button{padding:12px 18px;border:0;border-radius:10px;background:var(--ink);color:var(--bg);font:600 15px/1 inherit;cursor:pointer}
button.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
button:disabled{opacity:.5;cursor:progress}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0}
.chip{font:13px/1 ui-monospace,Menlo,monospace;padding:7px 10px;border:1px solid var(--line);border-radius:999px;background:var(--panel);color:var(--ink);cursor:pointer}
.chips .label{font-size:13px;color:var(--muted);align-self:center;margin-right:4px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:20px}
.verdict{border-left:5px solid var(--muted)}
.verdict.usable{border-left-color:var(--pass)}.verdict.not-usable{border-left-color:var(--fail)}.verdict.not-found,.verdict.error{border-left-color:var(--warn)}
.verdict h2{margin:0 0 4px;font-size:20px}
.verdict p{margin:0;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-top:16px}
.card{border:1px solid var(--line);border-radius:10px;padding:12px}
.card h3{margin:0 0 6px;font:600 12px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.card ul{margin:0;padding-left:18px}
.card p{margin:0}
details.step{border-top:1px solid var(--line);padding:10px 0}
details.step:first-of-type{border-top:0}
details.step summary{cursor:pointer;display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;list-style:none}
details.step summary::-webkit-details-marker{display:none}
details.step summary::before{content:"\\25B8";color:var(--muted);transition:transform .15s}
details.step[open] summary::before{transform:rotate(90deg)}
.num{font:600 13px ui-monospace,Menlo,monospace;color:var(--muted)}
.tag{font:600 11px/1 ui-monospace,Menlo,monospace;padding:3px 6px;border-radius:4px;border:1px solid currentColor}
.tally{margin-left:auto;display:flex;gap:6px}
.pass{color:var(--pass)}.fail{color:var(--fail)}.warn{color:var(--warn)}.info{color:var(--info)}
ul.checks{list-style:none;margin:10px 0 0;padding:0}
ul.checks li{display:grid;grid-template-columns:52px 1fr;gap:8px;padding:6px 0;border-top:1px dashed var(--line)}
ul.checks li:first-child{border-top:0}
.ref{color:var(--muted);font-size:13px;white-space:nowrap}
.ex{margin-top:10px;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.ex .line{padding:8px 10px;background:var(--code);display:flex;gap:10px;flex-wrap:wrap}
.ex pre{margin:0;padding:10px;max-height:320px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.advisory{font-size:13px;color:var(--warn);margin-left:4px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:6px 8px;border-top:1px solid var(--line);vertical-align:top}
th{font:600 12px ui-monospace,Menlo,monospace;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
footer{margin-top:40px;color:var(--muted);font-size:14px}
.hidden{display:none}
.spin{display:inline-block;width:14px;height:14px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:s 0.8s linear infinite;vertical-align:-2px;margin-right:6px}
@keyframes s{to{transform:rotate(360deg)}}
</style>
</head>
<body>
<main>
  <div class="eyebrow">Runout Relay · Sprint 1</div>
  <h1>What does a personal agent see at your front door?</h1>
  <p class="lede">Enter a domain. Relay fetches its <code>/.well-known/poppy.json</code>, follows the issuer and profile links a Personal Agent would, and checks each step against the pinned <a href="https://personalagentprotocol.org/docs/1.0/spec" rel="noopener">Poppy 1.0 spec</a>. Signed out, read only, tokens redacted.</p>
  <form id="f">
    <input type="text" id="domain" name="domain" placeholder="shop.example.com" autocomplete="off" spellcheck="false" aria-label="Domain">
    <button id="go" type="submit">Inspect</button>
    <button id="sample" class="ghost" type="button">Run the record-store sample</button>
  </form>
  <div class="chips" id="chips"><span class="label">Try a record store:</span></div>
  <div id="out"></div>
  <footer>
    Open source under Apache-2.0 · <a href="https://github.com/barkingspud/relay" rel="noopener">github.com/barkingspud/relay</a> · A <a href="https://runoutlabs.ai" rel="noopener">Runout Labs</a> experiment.<br>
    Independent project built from the public spec and public endpoints only. Findings are about the spec, not ratings of any store or vendor.
  </footer>
</main>
<script>
const SAMPLE = ["thesoundofvinyl.us","www.turntablelab.com","www.thirdmanstore.com","lightintheattic.net","sacredbonesrecords.com","www.waterloorecords.com"];
const $ = (s) => document.querySelector(s);
const out = $("#out");
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") e.className = v; else if (k === "text") e.textContent = v; else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
// Turn \`code\` spans in check messages into <code>, as text.
function rich(s) {
  const frag = document.createDocumentFragment();
  String(s).split("\`").forEach((part, i) => frag.append(i % 2 ? el("code", { text: part }) : document.createTextNode(part)));
  return frag;
}
const SPEC = "https://personalagentprotocol.org/docs/1.0/spec";
const ANCHORS = {"3":"discovery","3.1":"fields","3.2":"oauth-server","3.3":"extensions","3.4":"versions","4":"oauth","4.1":"agent-identity","4.2":"direct-sign-in","4.7":"scopes","6":"web-browsing","7":"apis","8.1":"conversation-protocols","9":"task-coverage"};
const UCP = {"2":"support","3":"discovery","4":"authorization","5":"conversations"};
function refLink(ref) {
  const m = /^UCP (\\d+)$/.exec(ref);
  const href = m ? SPEC.replace("/spec", "/extensions/ucp") + (UCP[m[1]] ? "#" + UCP[m[1]] : "") : SPEC + (ANCHORS[ref] ? "#" + ANCHORS[ref] : "");
  return el("a", { class: "ref", href, rel: "noopener", target: "_blank" }, m ? ref : "§" + ref);
}
for (const d of SAMPLE) {
  const b = el("button", { class: "chip", type: "button", text: d });
  b.onclick = () => { $("#domain").value = d; run(d); };
  $("#chips").append(b);
}
$("#f").onsubmit = (e) => { e.preventDefault(); const d = $("#domain").value.trim(); if (d) run(d); };
$("#sample").onclick = runSample;
function busy(on, label) {
  for (const b of document.querySelectorAll("button")) b.disabled = on;
  if (on) out.replaceChildren(el("div", { class: "panel" }, el("span", { class: "spin" }), label));
}
async function run(domain) {
  history.replaceState(null, "", "?domain=" + encodeURIComponent(domain));
  busy(true, "Knocking on " + domain + "…");
  try {
    const r = await fetch("/api/inspect?domain=" + encodeURIComponent(domain)).then((r) => r.json());
    out.replaceChildren(render(r));
  } catch (e) {
    out.replaceChildren(el("div", { class: "panel verdict error" }, el("h2", { text: "Relay couldn't finish" }), el("p", { text: String(e) })));
  } finally { busy(false); }
}
const VERDICT = { "usable": "Usable by a 1.0 personal agent", "not-usable": "Not usable by a 1.0 personal agent", "not-found": "No poppy.json here", "error": "Couldn't inspect" };
function render(r) {
  const wrap = el("div");
  wrap.append(el("div", { class: "panel verdict " + r.verdict },
    el("h2", { text: VERDICT[r.verdict] || r.verdict }),
    el("p", {}, rich(r.headline)),
  ));
  if (r.verdict === "error") return wrap;
  const grid = el("div", { class: "grid" });
  if (r.organization) grid.append(card("Company", el("p", { text: (r.organization.name || "?") + " · " + (r.organization.domain || "?") })));
  if (r.declaredVersion !== null || r.verdict !== "not-found") grid.append(card("Version", el("p", {}, "Declares ", el("code", { text: r.declaredVersion ?? "none" }), r.chosenVersion ? " · using " + r.chosenVersion : " · no 1.0-compatible version")));
  if (r.signIn) {
    const s = r.signIn;
    const how = s.issuer ? [s.disabled ? "Turned off" : [s.direct && "Direct", s.device && "Device"].filter(Boolean).join(" + ") || "None advertised", s.dpop && "DPoP", s.par !== "no" && "PAR " + s.par].filter(Boolean).join(" · ") : "No verified issuer";
    grid.append(card("Sign-in", el("p", { text: how })));
  }
  if (r.channels.length) grid.append(card("Channels", el("ul", {}, r.channels.map((c) => el("li", {}, el("code", { text: c.kind + ":" + c.type }), c.known ? "" : " (skipped)", c.note ? " · " + c.note : "")))));
  if (r.signedOut.length) grid.append(card("Signed out, an agent could", el("ul", {}, r.signedOut.map((s) => el("li", { text: s })))));
  if (grid.children.length) wrap.lastChild.append(grid);
  const trace = el("div", { class: "panel" }, el("div", { class: "eyebrow", text: "Trace" }));
  r.steps.forEach((s, i) => trace.append(step(s, i, r.verdict !== "usable" && s.checks.some((c) => c.level === "fail"))));
  wrap.append(trace);
  wrap.append(el("p", { class: "ref" }, "Inspected " + new Date(r.inspectedAt).toLocaleString() + " against Poppy " + r.spec.version + " · ", el("a", { href: "/api/inspect?domain=" + encodeURIComponent(r.host || r.input), target: "_blank" }, "raw JSON")));
  return wrap;
}
function card(title, body) { return el("div", { class: "card" }, el("h3", { text: title }), body); }
function step(s, i, open) {
  const counts = { pass: 0, fail: 0, warn: 0, info: 0 };
  s.checks.forEach((c) => counts[c.level]++);
  const tally = el("span", { class: "tally" }, Object.entries(counts).filter(([, n]) => n).map(([l, n]) => el("span", { class: "tag " + l, text: n + " " + l })));
  const d = el("details", { class: "step" }, el("summary", {}, el("span", { class: "num", text: String(i + 1).padStart(2, "0") }), el("strong", { text: s.title }), s.advisory ? el("span", { class: "advisory", text: "advisory" }) : null, tally));
  if (open || i === 0) d.open = true;
  d.append(el("ul", { class: "checks" }, s.checks.map((c) => el("li", {}, el("span", { class: "tag " + c.level, text: c.level }), el("span", {}, rich(c.message), " ", refLink(c.ref))))));
  for (const x of s.exchanges) {
    const line = el("div", { class: "line mono" }, el("strong", { text: x.method }), el("span", { text: x.url }), el("span", { class: x.status && x.status < 300 ? "pass" : x.status && x.status < 400 ? "info" : "fail", text: x.status ? "HTTP " + x.status : x.error || "no response" }), el("span", { class: "ref", text: x.ms + " ms" }));
    const box = el("div", { class: "ex" }, line);
    const hdrs = Object.entries(x.headers).map(([k, v]) => k + ": " + v).join("\\n");
    if (hdrs || x.body) box.append(el("pre", { text: (hdrs ? hdrs + "\\n\\n" : "") + (x.body || "") }));
    d.append(box);
  }
  return d;
}
async function runSample() {
  history.replaceState(null, "", "?sample=1");
  busy(true, "Inspecting the record-store sample…");
  try {
    const s = await fetch("/api/sample").then((r) => r.json());
    out.replaceChildren(renderSample(s));
  } catch (e) {
    out.replaceChildren(el("div", { class: "panel verdict error" }, el("h2", { text: "Sample run failed" }), el("p", { text: String(e) })));
  } finally { busy(false); }
}
function renderSample(s) {
  const published = s.domains - (s.verdicts["not-found"] || 0) - (s.verdicts["error"] || 0);
  const wrap = el("div");
  wrap.append(el("div", { class: "panel verdict not-usable" },
    el("h2", { text: published + " of " + s.domains + " record-store domains publish poppy.json" }),
    el("p", { text: "Usable by a 1.0 personal agent: " + (s.verdicts["usable"] || 0) + ". Declared versions: " + Object.entries(s.declaredVersions).map(([v, n]) => v + " (" + n + ")").join(", ") + "." }),
  ));
  const t = el("table", {}, el("tr", {}, el("th", { text: "Finding" }), el("th", { text: "Docs" }), el("th", { text: "Spec" })));
  for (const f of s.findings) t.append(el("tr", {}, el("td", {}, el("span", { class: "tag " + f.level, text: f.level }), " ", rich(f.example), f.advisory ? el("span", { class: "advisory", text: "advisory" }) : null), el("td", { text: f.count + "/" + published }), el("td", {}, refLink(f.ref))));
  wrap.append(el("div", { class: "panel" }, el("div", { class: "eyebrow", text: "What the spec met in the wild" }), el("p", { class: "ref", text: "Aggregate only. Inspect a domain above for its full trace." }), t));
  return wrap;
}
const q = new URLSearchParams(location.search);
if (q.get("domain")) { $("#domain").value = q.get("domain"); run(q.get("domain")); }
else if (q.get("sample")) runSample();
</script>
</body>
</html>`;
