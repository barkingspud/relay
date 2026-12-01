// The inspector page. One file, no build step, no third-party scripts.
// Everything that comes from a Company's server is inserted as text, never as HTML.

export const PAGE_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Runout Relay</title>
<meta name="description" content="What does a personal agent see at your front door? A Poppy 1.0 discovery inspector.">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ccircle cx='16' cy='16' r='15' fill='%23111'/%3E%3Ccircle cx='16' cy='16' r='9' fill='none' stroke='%23e4572e' stroke-width='2'/%3E%3Ccircle cx='16' cy='16' r='2.5' fill='%23e4572e'/%3E%3C/svg%3E">
<style>
/* Colours, type and components follow runoutlabs.ai (runoutlabs-site/assets/site.css, "Test Pressing").
   Change them there first, then here, so the two stay in step. Fonts are self-hosted on runoutlabs.ai. */
@font-face{font-family:"Space Grotesk";font-style:normal;font-weight:400;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/space-grotesk-latin-400-normal.woff2) format("woff2")}
@font-face{font-family:"Space Grotesk";font-style:normal;font-weight:500;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/space-grotesk-latin-500-normal.woff2) format("woff2")}
@font-face{font-family:"Space Grotesk";font-style:normal;font-weight:600;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/space-grotesk-latin-600-normal.woff2) format("woff2")}
@font-face{font-family:"Space Grotesk";font-style:normal;font-weight:700;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/space-grotesk-latin-700-normal.woff2) format("woff2")}
@font-face{font-family:"IBM Plex Mono";font-style:normal;font-weight:400;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/ibm-plex-mono-latin-400-normal.woff2) format("woff2")}
@font-face{font-family:"IBM Plex Mono";font-style:normal;font-weight:500;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/ibm-plex-mono-latin-500-normal.woff2) format("woff2")}
@font-face{font-family:"IBM Plex Mono";font-style:normal;font-weight:600;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/ibm-plex-mono-latin-600-normal.woff2) format("woff2")}
@font-face{font-family:"Newsreader";font-style:italic;font-weight:500;font-display:swap;src:url(https://runoutlabs.ai/assets/fonts/newsreader-latin-500-italic.woff2) format("woff2")}
:root{--bg:#171310;--ink:#f2e9da;--muted:#a79a83;--accent:#e4572e;--accent2:#e9b44c;--accent-ink:#fff6ea;
--panel:color-mix(in srgb,var(--ink) 5%,var(--bg));--panel2:color-mix(in srgb,var(--ink) 9%,var(--bg));--line:color-mix(in srgb,var(--ink) 16%,transparent);
--code:color-mix(in srgb,var(--ink) 8%,var(--bg));
--pass:#7cc794;--fail:#ff8087;--warn:#f2d36b;--info:#93b7e6;color-scheme:dark;
--sans:"Space Grotesk",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--serif:"Newsreader",Georgia,serif}
*{box-sizing:border-box}
html,body{overflow-x:clip}
body{margin:0;background:var(--bg);color:var(--ink);font:1.0625rem/1.55 var(--sans);-webkit-text-size-adjust:100%;text-size-adjust:100%}
body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;background:repeating-radial-gradient(circle at 88% -12%,transparent 0 26px,color-mix(in srgb,var(--ink) 4.5%,transparent) 26px 27px,transparent 27px 54px),repeating-radial-gradient(circle at -8% 108%,transparent 0 30px,color-mix(in srgb,var(--accent2) 3.5%,transparent) 30px 31px,transparent 31px 62px)}
::selection{background:var(--accent);color:var(--accent-ink)}
.site,main{position:relative;z-index:1;max-width:72rem;margin:0 auto;padding:0 1.25rem}
main{padding-top:2.6rem;padding-bottom:4rem}
a{color:var(--accent2)}
a:focus-visible,button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--accent2);outline-offset:3px}
code,pre,.mono{font-family:var(--mono);font-size:.86em}
code{background:var(--panel2);border:1px solid var(--line);padding:0 .35em;border-radius:.3rem;overflow-wrap:anywhere}
header.top{display:flex;flex-wrap:wrap;gap:.75rem 1.5rem;align-items:center;justify-content:space-between;padding:1.1rem 0;border-bottom:1px solid var(--line)}
.wordmark{display:flex;align-items:center;gap:.7rem;text-decoration:none;color:var(--ink);min-height:2.25rem}
.wordmark svg{width:2.1rem;height:2.1rem;color:var(--accent);flex:none}
.wm-name{font-weight:700;letter-spacing:.14em;font-size:1.02rem}
.wm-url{display:block;font-family:var(--mono);font-size:.68rem;letter-spacing:.08em;color:var(--muted);font-weight:400}
.site-nav{display:flex;flex-wrap:wrap;gap:.25rem 1.4rem;margin:0;padding:0;list-style:none}
.site-nav a{display:inline-flex;align-items:center;min-height:2.25rem;font-family:var(--mono);font-size:.78rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);text-decoration:none;border-bottom:1px solid transparent}
.site-nav a:hover{color:var(--ink)}
.site-nav a[aria-current=page]{color:var(--ink);border-bottom-color:var(--accent)}
.eyebrow{font:400 .72rem/1.3 var(--mono);letter-spacing:.18em;text-transform:uppercase;color:var(--accent2)}
h1{font-size:clamp(2.1rem,5vw,3.2rem);line-height:1.08;margin:.8rem 0 1.2rem;letter-spacing:-.01em;font-weight:700}
h1 em{font-family:var(--serif);font-style:italic;font-weight:500}
.lede{color:var(--muted);max-width:40rem;margin:0 0 1.4rem;font-size:1.08rem}
form{display:flex;gap:.6rem;flex-wrap:wrap}
input[type=text]{flex:1 1 260px;min-width:0;min-height:2.75rem;padding:.7rem .95rem;border:1px solid var(--line);border-radius:.45rem;background:var(--panel);color:var(--ink);font:inherit}
input[type=text]::placeholder{color:var(--muted)}
input[type=text]:focus{border-color:var(--accent2)}
input[type=checkbox]{accent-color:var(--accent)}
button{min-height:2.75rem;padding:.72rem 1.35rem;border:0;border-radius:.45rem;background:var(--accent);color:var(--accent-ink);font:600 1rem/1 var(--sans);cursor:pointer}
button:hover{filter:brightness(1.08)}
button.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
button.ghost:hover{filter:none;border-color:var(--accent2)}
button:disabled{opacity:.5;cursor:progress}
.chips{display:flex;flex-wrap:wrap;gap:.45rem;margin:.9rem 0 .4rem}
.chip{min-height:2.25rem;font:400 .74rem/1 var(--mono);letter-spacing:.04em;padding:.42rem .8rem;border:1px solid var(--line);border-radius:999px;background:transparent;color:var(--ink);cursor:pointer}
.chip:hover{filter:none;border-color:var(--accent2)}
.chips .label{font:400 .7rem/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);align-self:center;margin-right:.3rem}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:.8rem;padding:1.3rem;margin-top:1.4rem}
.panel>.eyebrow{display:block;margin-bottom:.4rem}
.verdict{border-left:4px solid var(--muted)}
.verdict.usable{border-left-color:var(--pass)}.verdict.not-usable{border-left-color:var(--fail)}.verdict.not-found,.verdict.error{border-left-color:var(--warn)}
.verdict h2{margin:0 0 .3rem;font-size:1.4rem;line-height:1.2}
.verdict p{margin:0;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:.7rem;margin-top:1.1rem;align-items:start}
.card{background:var(--panel2);border:1px solid var(--line);border-radius:.6rem;padding:.9rem 1rem;min-width:0;overflow-wrap:anywhere}
.card h3{margin:0 0 .4rem;font:400 .68rem/1.3 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--accent2)}
.card ul{margin:0;padding-left:1.1rem}
.card p{margin:0}
details.step{border-top:1px dashed var(--line);padding:.7rem 0}
details.step:first-of-type{border-top:0}
details.step summary{cursor:pointer;display:flex;gap:.6rem;align-items:baseline;flex-wrap:wrap;list-style:none;font-weight:600}
details.step summary::-webkit-details-marker{display:none}
details.step summary::before{content:"\\25B8";color:var(--accent);transition:transform .15s}
details.step[open] summary::before{transform:rotate(90deg)}
.num{font:400 .75rem var(--mono);letter-spacing:.12em;color:var(--accent2)}
.tag{display:inline-block;font:400 .64rem/1.4 var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:.1rem .5rem;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.tally{margin-left:auto;display:flex;flex-wrap:wrap;gap:.35rem}
.pass{color:var(--pass)}.fail{color:var(--fail)}.warn{color:var(--warn)}.info{color:var(--info)}
ul.checks{list-style:none;margin:.7rem 0 0;padding:0}
ul.checks li{display:grid;grid-template-columns:4rem minmax(0,1fr);gap:.6rem;padding:.5rem 0;border-top:1px dashed var(--line);font-weight:400}
ul.checks li:first-child{border-top:0}
ul.checks li>.tag{align-self:start;justify-self:start;margin-top:.2rem}
.ref{color:var(--muted);font:400 .72rem/1.5 var(--mono);letter-spacing:.04em}
label.ref{display:inline-flex;align-items:center;gap:.45rem;min-height:2.25rem;cursor:pointer}
.ex{margin-top:.7rem;border:1px solid var(--line);border-radius:.5rem;overflow:hidden;font-weight:400}
.ex .line{padding:.55rem .75rem;background:var(--panel2);display:flex;gap:.6rem;flex-wrap:wrap;overflow-wrap:anywhere;min-width:0}
.ex pre{margin:0;padding:.75rem;max-height:320px;overflow:auto;white-space:pre-wrap;word-break:break-word;background:var(--code);color:color-mix(in srgb,var(--ink) 88%,var(--bg))}
.advisory{font-size:.85rem;color:var(--warn);margin-left:.3rem}
table{width:100%;border-collapse:collapse;font-size:.92rem}
th,td{text-align:left;padding:.45rem .55rem;border-top:1px solid var(--line);vertical-align:top}
th{font:400 .68rem var(--mono);color:var(--muted);text-transform:uppercase;letter-spacing:.12em}
.tabs{display:flex;flex-wrap:wrap;gap:.2rem 1.2rem;margin:0 0 1.4rem;border-bottom:1px solid var(--line)}
.tab{min-height:2.75rem;background:transparent;color:var(--muted);border:0;border-bottom:2px solid transparent;border-radius:0;padding:.6rem 0;font:400 .8rem/1 var(--mono);letter-spacing:.12em;text-transform:uppercase}
.tab:hover{filter:none;color:var(--ink)}
.tab[aria-selected=true]{color:var(--ink);border-bottom-color:var(--accent)}
.results{list-style:none;margin:0;padding:0}
.results li{display:grid;grid-template-columns:72px minmax(0,1fr) auto;gap:.8rem;padding:.9rem 0;border-top:1px dashed var(--line);align-items:start}
.results li:first-child{border-top:0}
.results img,.results .noimg{width:72px;height:72px;object-fit:cover;border-radius:.4rem;background:var(--panel2)}
.results .title{font-weight:600}
.results .meta{color:var(--muted);font-size:.9rem}
.price{font:500 1.1rem var(--mono);color:var(--accent2);white-space:nowrap;text-align:right}
.pill{display:inline-block;font:400 .68rem/1.4 var(--mono);letter-spacing:.06em;padding:.1rem .55rem;border-radius:.5rem;border:1px solid var(--line);margin:.3rem .3rem 0 0}
.pill.ok{color:var(--pass);border-color:currentColor}.pill.miss{color:var(--muted);text-decoration:line-through}
.site-foot{margin-top:2.8rem;padding:1.8rem 0 2.4rem;border-top:1px solid var(--line)}
.foot-row{display:flex;flex-wrap:wrap;gap:.8rem 2rem;align-items:center;justify-content:space-between}
.f-left{display:flex;align-items:center;gap:.6rem;font-weight:700;letter-spacing:.12em;font-size:.85rem}
.f-left svg{width:1.4rem;height:1.4rem;color:var(--accent)}
.f-mono{font-family:var(--mono);font-size:.68rem;letter-spacing:.1em;color:var(--muted);text-transform:uppercase}
.foot-note{color:var(--muted);font-size:.9rem;margin:0 0 1.2rem;max-width:44rem}
.hidden{display:none}
.spin{display:inline-block;width:14px;height:14px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:s 0.8s linear infinite;vertical-align:-2px;margin-right:6px}
@keyframes s{to{transform:rotate(360deg)}}
@media (max-width:560px){.results li{grid-template-columns:56px minmax(0,1fr)}.results img,.results .noimg{width:56px;height:56px}.price{grid-column:2;text-align:left}}
@media (max-width:30rem){.site,main{padding-left:1rem;padding-right:1rem}main{padding-top:1.8rem}.site-nav{gap:.1rem 1rem}.foot-row{flex-direction:column;align-items:flex-start}form button{flex:1 1 100%}}
@media (prefers-reduced-motion:reduce){.spin{animation-duration:2s}details.step summary::before{transition:none}}
</style>
</head>
<body>
<div class="site">
  <header class="top">
    <a class="wordmark" href="https://runoutlabs.ai/" aria-label="Runout Labs — home">
      <svg viewBox="0 0 100 100" aria-hidden="true"><path d="M50.0 5.0 L58.7 6.2 L66.9 8.9 L74.4 13.2 L80.8 18.8 L86.1 25.5 L89.9 33.0 L92.1 41.1 L92.8 49.4 L91.9 57.5 L89.4 65.3 L85.5 72.5 L80.4 78.6 L74.2 83.7 L67.1 87.3 L59.6 89.6 L51.8 90.3 L44.1 89.6 L36.8 87.3 L30.1 83.7 L24.2 78.9 L19.4 73.1 L15.9 66.6 L13.7 59.5 L12.9 52.2 L13.6 44.9 L15.6 38.0 L19.0 31.6 L23.4 26.0 L28.8 21.4 L35.0 18.0 L41.6 15.8 L48.5 15.0 L55.4 15.5 L61.9 17.3 L68.0 20.3 L73.3 24.4 L77.7 29.4 L81.0 35.0 L83.1 41.2 L84.0 47.6 L83.7 54.0 L82.1 60.1 L79.5 65.7 L75.8 70.7 L71.2 74.8 L66.1 78.0 L60.4 80.0 L54.5 80.9 L48.7 80.7 L43.0 79.3 L37.8 76.9 L33.2 73.5 L29.3 69.3 L26.4 64.6 L24.5 59.4 L23.6 53.9 L23.8 48.5 L25.1 43.3 L27.3 38.4 L30.4 34.1 L34.2 30.5 L38.6 27.8 L43.3 25.9 L48.3 25.1 L53.3 25.2 L58.2 26.3 L62.7 28.2 L66.7 30.9 L70.0 34.4 L72.6 38.3 L74.3 42.6 L75.2 47.1 L75.2 51.7 L74.3 56.0 L72.6 60.1 L70.2 63.7 L67.2 66.7 L63.7 69.1 L59.9 70.7 L55.9 71.5 L51.9 71.5 L48.0 70.7 L44.4 69.3 L41.2 67.1 L38.5 64.4 L36.4 61.3 L35.0 57.9 L34.3 54.4 L34.3 50.8 L35.0 47.3 L36.3 44.1 L38.2 41.3 L40.6 38.9 L43.3 37.0 L46.3 35.8 L49.5 35.1 L52.6 35.1 L55.7 35.6 L58.5 36.8 L61.0 38.4 L63.1 40.4 L64.8 42.8 L65.9 45.3 L66.5 48.0 L66.5 50.7 L66.1 53.2 L65.2 55.6 L63.9 57.7 L62.2 59.5 L60.3 60.8" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round"/></svg>
      <span><span class="wm-name">RUNOUT LABS</span><span class="wm-url">runoutlabs.ai</span></span>
    </a>
    <ul class="site-nav" aria-label="Runout Labs"><li><a href="https://runoutlabs.ai/method/">Method</a></li><li><a href="https://runoutlabs.ai/work/" aria-current="page">Work</a></li><li><a href="https://runoutlabs.ai/notes/">Field Notes</a></li><li><a href="https://runoutlabs.ai/about/">About</a></li></ul>
  </header>
</div>
<main>
  <div class="eyebrow">RL-P002 · Runout Relay · Sprint 2</div>
  <h1>A personal agent at the record store's <em>front door.</em></h1>
  <nav class="tabs" role="tablist">
    <button type="button" class="tab" id="tab-search" role="tab">Find a pressing</button>
    <button type="button" class="tab" id="tab-inspect" role="tab">Inspect a domain</button>
  </nav>
  <section id="pane-search">
  <p class="lede">Describe the record you want. Relay finds each store through Poppy, then asks its catalog over UCP, signed out, and shows every request it made.</p>
  <form id="sf">
    <input type="text" id="q" placeholder="Aja, original US, VG+, under $40" autocomplete="off" aria-label="What are you looking for?">
    <button id="sgo" type="submit">Search stores</button>
  </form>
  <div class="chips" id="qchips"><span class="label">Try:</span></div>
  <div id="sout"></div>
  </section>
  <section id="pane-inspect" class="hidden">
  <p class="lede">Enter a domain. Relay fetches its <code>/.well-known/poppy.json</code>, follows the issuer and profile links a Personal Agent would, and checks each step against the pinned <a href="https://personalagentprotocol.org/docs/1.0/spec" rel="noopener">Poppy 1.0 spec</a>. Signed out, read only, tokens redacted.</p>
  <form id="f">
    <input type="text" id="domain" name="domain" placeholder="shop.example.com" autocomplete="off" spellcheck="false" aria-label="Domain">
    <button id="go" type="submit">Inspect</button>
    <button id="sample" class="ghost" type="button">Run the record-store sample</button>
  </form>
  <div class="chips" id="chips"><span class="label">Try a record store:</span></div>
  <label class="ref"><input type="checkbox" id="fb"> Allow the 0.4 fallback</label>
  <div id="out"></div>
  </section>
  <footer class="site-foot">
    <p class="foot-note">Open source under Apache-2.0 · <a href="https://github.com/barkingspud/relay" rel="noopener">github.com/barkingspud/relay</a> · A <a href="https://runoutlabs.ai/work/relay/" rel="noopener">Runout Labs</a> experiment: read how it was built.<br>
    Independent project built from the public spec and public endpoints only. Findings are about the spec, not ratings of any store or vendor.</p>
    <div class="foot-row">
      <span class="f-left"><svg viewBox="0 0 100 100" aria-hidden="true"><path d="M50.0 5.0 L58.7 6.2 L66.9 8.9 L74.4 13.2 L80.8 18.8 L86.1 25.5 L89.9 33.0 L92.1 41.1 L92.8 49.4 L91.9 57.5 L89.4 65.3 L85.5 72.5 L80.4 78.6 L74.2 83.7 L67.1 87.3 L59.6 89.6 L51.8 90.3 L44.1 89.6 L36.8 87.3 L30.1 83.7 L24.2 78.9 L19.4 73.1 L15.9 66.6 L13.7 59.5 L12.9 52.2 L13.6 44.9 L15.6 38.0 L19.0 31.6 L23.4 26.0 L28.8 21.4 L35.0 18.0 L41.6 15.8 L48.5 15.0 L55.4 15.5 L61.9 17.3 L68.0 20.3 L73.3 24.4 L77.7 29.4 L81.0 35.0 L83.1 41.2 L84.0 47.6 L83.7 54.0 L82.1 60.1 L79.5 65.7 L75.8 70.7 L71.2 74.8 L66.1 78.0 L60.4 80.0 L54.5 80.9 L48.7 80.7 L43.0 79.3 L37.8 76.9 L33.2 73.5 L29.3 69.3 L26.4 64.6 L24.5 59.4 L23.6 53.9 L23.8 48.5 L25.1 43.3 L27.3 38.4 L30.4 34.1 L34.2 30.5 L38.6 27.8 L43.3 25.9 L48.3 25.1 L53.3 25.2 L58.2 26.3 L62.7 28.2 L66.7 30.9 L70.0 34.4 L72.6 38.3 L74.3 42.6 L75.2 47.1 L75.2 51.7 L74.3 56.0 L72.6 60.1 L70.2 63.7 L67.2 66.7 L63.7 69.1 L59.9 70.7 L55.9 71.5 L51.9 71.5 L48.0 70.7 L44.4 69.3 L41.2 67.1 L38.5 64.4 L36.4 61.3 L35.0 57.9 L34.3 54.4 L34.3 50.8 L35.0 47.3 L36.3 44.1 L38.2 41.3 L40.6 38.9 L43.3 37.0 L46.3 35.8 L49.5 35.1 L52.6 35.1 L55.7 35.6 L58.5 36.8 L61.0 38.4 L63.1 40.4 L64.8 42.8 L65.9 45.3 L66.5 48.0 L66.5 50.7 L66.1 53.2 L65.2 55.6 L63.9 57.7 L62.2 59.5 L60.3 60.8" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round"/></svg> RUNOUT LABS</span>
      <span class="f-mono">relay.runoutlabs.ai · Poppy 1.0</span>
    </div>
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
  if (!ref) return null;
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
    const r = await fetch("/api/inspect?domain=" + encodeURIComponent(domain) + ($("#fb").checked ? "&fallback=0.4" : "")).then((r) => r.json());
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
    r.coverage && !r.coverage.complete ? el("p", { class: "ref", text: "Partial: this request hit Relay's limits before the inspection was finished." }) : null,
  ));
  if (r.verdict === "error") return wrap;
  const grid = el("div", { class: "grid" });
  if (r.organization) grid.append(card("Company", el("p", { text: (r.organization.name || "?") + " · " + (r.organization.domain || "?") })));
  if (r.declaredVersion !== null || r.verdict !== "not-found") grid.append(card("Version", el("p", {}, "Declares ", el("code", { text: r.declaredVersion ?? "none" }), r.chosenVersion ? " · using " + r.chosenVersion + (r.fallback ? " (fallback)" : "") : " · no 1.0-compatible version")));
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
    if (x.requestBody) box.append(el("pre", { text: "Request body\\n" + x.requestBody }));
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
function samplePartial(s) {
  const c = s.coverage;
  if (!c || c.complete) return null;
  const skipped = c.domainsIncomplete || 0;
  return skipped
    ? "Partial: " + skipped + " domain" + (skipped === 1 ? " was" : "s were") + " not inspected because this request hit Relay's limits. They are left out of the tally."
    : "Partial: this request hit Relay's limits before the sample was finished.";
}
function renderSample(s) {
  const skipped = (s.coverage && s.coverage.domainsIncomplete) || 0;
  const partial = samplePartial(s);
  const published = s.domains - skipped - (s.verdicts["not-found"] || 0) - (s.verdicts["error"] || 0);
  const wrap = el("div");
  wrap.append(el("div", { class: "panel verdict not-usable" },
    el("h2", { text: published + " of " + s.domains + " record-store domains publish poppy.json" }),
    el("p", { text: "Usable by a 1.0 personal agent: " + (s.verdicts["usable"] || 0) + ". Declared versions: " + Object.entries(s.declaredVersions).map(([v, n]) => v + " (" + n + ")").join(", ") + "." }),
    partial ? el("p", { class: "ref", text: partial }) : null,
  ));
  const t = el("table", {}, el("tr", {}, el("th", { text: "Finding" }), el("th", { text: "Docs" }), el("th", { text: "Spec" })));
  for (const f of s.findings) t.append(el("tr", {}, el("td", {}, el("span", { class: "tag " + f.level, text: f.level }), " ", rich(f.example), f.advisory ? el("span", { class: "advisory", text: "advisory" }) : null), el("td", { text: f.count + "/" + published }), el("td", {}, refLink(f.ref))));
  wrap.append(el("div", { class: "panel" }, el("div", { class: "eyebrow", text: "What the spec met in the wild" }), el("p", { class: "ref", text: "Aggregate only. Inspect a domain above for its full trace." }), t));
  return wrap;
}
function tab(name) {
  for (const t of ["search", "inspect"]) {
    $("#pane-" + t).classList.toggle("hidden", t !== name);
    $("#tab-" + t).setAttribute("aria-selected", String(t === name));
  }
}
$("#tab-search").onclick = () => tab("search");
$("#tab-inspect").onclick = () => tab("inspect");
for (const ex of ["Aja, original US, VG+, under $40", "Kind of Blue mono", "Pink Moon under $35"]) {
  const b = el("button", { class: "chip", type: "button", text: ex });
  b.onclick = () => { $("#q").value = ex; search(ex); };
  $("#qchips").append(b);
}
$("#sf").onsubmit = (e) => { e.preventDefault(); const v = $("#q").value.trim(); if (v) search(v); };
const sout = $("#sout");
async function search(q) {
  history.replaceState(null, "", "?q=" + encodeURIComponent(q));
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  sout.replaceChildren(el("div", { class: "panel" }, el("span", { class: "spin" }), "Asking the record stores…"));
  try {
    const r = await fetch("/api/search?q=" + encodeURIComponent(q)).then((r) => r.json());
    sout.replaceChildren(renderSearch(r));
  } catch (e) {
    sout.replaceChildren(el("div", { class: "panel verdict error" }, el("h2", { text: "Search failed" }), el("p", { text: String(e) })));
  } finally { for (const b of document.querySelectorAll("button")) b.disabled = false; }
}
function usd(minor, cur) { return minor == null ? "price n/a" : (cur && cur !== "USD" ? cur + " " : "$") + (minor / 100).toFixed(2); }
function safeHref(u) { try { const x = new URL(u); return x.protocol === "https:" ? x.href : null; } catch { return null; } }
function renderSearch(r) {
  const wrap = el("div");
  const q = r.query;
  const parsed = ["searching for \u201c" + q.text + "\u201d", q.maxPriceMinor != null ? "under " + usd(q.maxPriceMinor) : null, q.minGrade ? q.minGrade + " or better" : null, q.hints.length ? "looking for: " + q.hints.join(", ") : null].filter(Boolean).join(" \u00b7 ");
  const ok = r.stores.filter((s) => s.status === "ok").length;
  wrap.append(el("div", { class: "panel verdict " + (r.listings.length ? "usable" : "not-found") },
    el("h2", { text: r.listings.length + " listing" + (r.listings.length === 1 ? "" : "s") + " from " + ok + " of " + r.stores.length + " stores" }),
    el("p", { text: parsed }),
    el("p", { class: "ref", text: r.discogs.note }),
    r.coverage && !r.coverage.complete ? el("p", { class: "ref", text: "Partial: " + ([r.coverage.storesIncomplete ? r.coverage.storesIncomplete + " store" + (r.coverage.storesIncomplete === 1 ? " wasn't" : "s weren't") + " searched" : null, r.coverage.enrichmentIncomplete ? "some Discogs lookups weren't made" : null].filter(Boolean).join(", and ") || "some planned work wasn't finished") + " because this request hit Relay's limits." }) : null));
  if (r.listings.length) {
    const ul = el("ul", { class: "results" });
    for (const l of r.listings) {
      const img = safeHref(l.image);
      const link = safeHref(l.url);
      const dg = l.discogs && safeHref(l.discogs.url);
      ul.append(el("li", {},
        img ? el("img", { src: img, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }) : el("div", { class: "noimg" }),
        el("div", {},
          el("div", { class: "title" }, link ? el("a", { href: link, target: "_blank", rel: "noopener" }, l.title) : l.title, l.variantTitle ? " \u00b7 " + l.variantTitle : ""),
          el("div", { class: "meta", text: l.storeName + (l.available === false ? " \u00b7 sold out" : "") + (l.grade ? " \u00b7 graded " + l.grade : "") }),
          el("div", {}, l.matched.map((m) => el("span", { class: "pill ok", text: m })), l.missed.map((m) => el("span", { class: "pill miss", text: "no " + m, title: "Not stated in the listing" })),
            dg ? el("a", { class: "pill", href: dg, target: "_blank", rel: "noopener" }, l.discogs.releaseId ? "Discogs " + l.discogs.releaseId + (l.discogs.how === "title" ? " (best guess)" : "") : "Find on Discogs") : null)),
        el("div", { class: "price", text: usd(l.priceMinor, l.currency) })));
    }
    wrap.append(el("div", { class: "panel" }, el("div", { class: "eyebrow", text: "Results: best match, then cheapest" }), ul));
  }
  const trace = el("div", { class: "panel" }, el("div", { class: "eyebrow", text: "How Relay found these" }),
    el("p", { class: "ref", text: "Each store: Poppy discovery, then a signed-out UCP catalog search naming Relay's platform profile. No token, no Session header yet." }));
  [...r.stores].sort((a, b) => a.store.localeCompare(b.store)).forEach((s, i) => {
    const level = s.status === "ok" ? "pass" : s.status === "error" ? "fail" : "info";
    const checks = [{ level: s.discovery.fallback ? "warn" : s.discovery.verdict === "usable" ? "pass" : "info", message: "Discovery: " + s.discovery.headline, ref: "3.4" },
      { level, message: s.note || s.status, ref: "UCP 2" }];
    trace.append(step({ title: (s.storeName || s.store) + " \u00b7 " + s.store, checks, exchanges: s.exchanges, advisory: false }, i, false));
  });
  if (r.discogs.exchanges && r.discogs.exchanges.length) trace.append(step({ title: "Discogs \u00b7 api.discogs.com", checks: [{ level: "info", message: r.discogs.note, ref: "" }], exchanges: r.discogs.exchanges, advisory: false }, r.stores.length, false));
  wrap.append(trace);
  return wrap;
}
const q = new URLSearchParams(location.search);
if (q.get("domain")) { tab("inspect"); $("#domain").value = q.get("domain"); run(q.get("domain")); }
else if (q.get("sample")) { tab("inspect"); runSample(); }
else { tab("search"); if (q.get("q")) { $("#q").value = q.get("q"); search(q.get("q")); } }
</script>
</body>
</html>`;
