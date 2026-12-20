// A11yShop: a tiny dependency-free fixture for the accessibility (axe-core) audit tests.
// Not part of the platform itself.
//   node examples/a11y-app/server.mjs [port]      (default 5111)
//
//   /             clean home page
//   /clean        clean form page (labelled inputs, alt text, good contrast)
//   /bad          deliberate violations: image without alt, unlabelled input, low-contrast text
//   /contrast     only low-contrast text (lets tests check the impact threshold)
//   /levels       only a moderate violation (html lang / xml:lang mismatch): passes at "serious"
//   /review       no violation, one item axe cannot decide (a server-side image map): "needs review"
//   /trap         a text area that keeps keyboard focus (Tab and Shift+Tab do nothing): a keyboard trap
//   /trap-loop    two buttons that send focus to each other: a keyboard trap
//   /modal        the same two buttons inside a modal dialog: keeping focus there is right, no trap
//   /late         clean when "load" fires; its product card (an image without alt) arrives from /api/products 400 ms later
//   /anim         a hero that fades in over 3 s: clean once it has arrived (mid-fade it would fail contrast)
//   /aos          a section below the fold shown only when scrolled to (opacity 0 until then): its faint text fails contrast
//   /phone-menu   a menu button with no name, shown only below 700 px: clean at 1280 px, fails button-name at a phone's width (a named
//                 Search button beside it, so axe has to name the menu button by its class)
//   /focus        ":focus { outline: none }" and nothing else marks focus: keyboard focus cannot be seen (WCAG 2.4.7); the link's
//                 outline offset still changes on focus, which shows nothing
import http from "node:http";

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 5111);

// Inline SVG so <img> elements never trigger a network 404.
const PIXEL = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='%23336'/%3E%3C/svg%3E";

const layout = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;margin:0;color:#111;background:#fff}
header,main{padding:16px 24px}a{color:#0b3d91}.faint{color:#d4d4d4}</style></head>
<body><header><nav aria-label="Main"><a href="/">Home</a> <a href="/clean">Contact</a></nav></header>
<main>${body}</main></body></html>`;

const BUTTONS = '<button id="w1" type="button">One</button> <button id="w2" type="button">Two</button>';
const looping = (inner) => `<p><a href="/">Before</a></p>${inner}<p><a href="/clean">After</a></p>
<script>const a = document.getElementById("w1"), b = document.getElementById("w2");
b.addEventListener("keydown", (e) => { if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); a.focus(); } });
a.addEventListener("keydown", (e) => { if (e.key === "Tab" && e.shiftKey) { e.preventDefault(); b.focus(); } });</script>`;

const PAGES = {
    "/": layout(
        "A11yShop",
        `<h1>A11yShop</h1><p>Welcome to the accessible demo shop.</p>
<img src="${PIXEL}" alt="Shop logo">
<p><a href="/levels">Store map</a></p>`,
    ),
    "/clean": layout(
        "Contact us",
        `<h1>Contact us</h1>
<form id="contact" action="/clean" method="get">
<p><label for="email">Email</label> <input id="email" name="email" type="email"></p>
<p><label for="msg">Message</label> <textarea id="msg" name="msg"></textarea></p>
<p><img src="${PIXEL}" alt="Support team"></p>
<button type="submit">Send</button>
</form>`,
    ),
    "/bad": layout(
        "Broken page",
        `<h1>Newsletter</h1>
<section id="promo"><img src="${PIXEL}"><p class="faint">Low contrast promotional text that is hard to read.</p></section>
<form id="signup" action="/bad" method="get"><input type="text" name="email"> <button type="submit">Subscribe</button></form>`,
    ),
    "/contrast": layout(
        "Faint page",
        `<h1>Notes</h1><p class="faint">Only this paragraph has a contrast problem.</p>`,
    ),
    "/levels": layout(
        "Store map",
        `<h1>Store map</h1><p><img src="${PIXEL}" alt="Map of the store"></p>`,
    ).replace('<html lang="en">', '<html lang="en" xml:lang="fr">'),
    "/review": layout(
        "Floor plan",
        `<h1>Floor plan</h1><p><a href="/"><img src="${PIXEL}" alt="Floor plan of the store" ismap></a></p>`,
    ),
    "/trap": layout(
        "Code box",
        `<h1>Code</h1><p><a href="/">Back</a></p><p><label for="code">Code</label> <textarea id="code"></textarea></p><p><a href="/clean">After</a></p>
<script>document.getElementById("code").addEventListener("keydown", (e) => { if (e.key === "Tab") e.preventDefault(); });</script>`,
    ),
    "/trap-loop": layout("Widget", `<h1>Widget</h1>${looping(`<div id="widget">${BUTTONS}</div>`)}`),
    "/late": layout(
        "Products",
        `<h1>Products</h1><div id="list">Loading...</div>
<script>fetch("/api/products").then((r) => r.json()).then((p) => { const img = document.createElement("img"); img.src = ${JSON.stringify(PIXEL)}; document.getElementById("list").replaceChildren(img, p.name); });</script>`,
    ),
    "/modal": layout("Dialog", `<h1>Dialog</h1>${looping(`<div role="dialog" aria-modal="true" aria-label="Choose">${BUTTONS}</div>`)}`),
    "/anim": layout(
        "Sale",
        `<style>@keyframes up{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:none}}.hero{color:#595959;animation:up 3s .5s both}</style>
<h1>Sale</h1><p class="hero">Big savings on every shoe this week</p>`,
    ),
    "/aos": layout(
        "Story",
        `<style>.reveal{opacity:0;transition:opacity .6s}.reveal.shown{opacity:1}</style>
<h1>Our story</h1><div style="height:2400px">Scroll down to read more.</div><section class="reveal"><p style="color:#b3b3b3">Made by hand in small batches</p></section>
<script>new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && e.target.classList.add("shown"))).observe(document.querySelector(".reveal"));</script>`,
    ),
    "/phone-menu": layout(
        "Menu",
        `<style>.burger{display:none}@media (max-width:699px){.burger{display:block}}</style>
<h1>Menu</h1><button type="button">Search</button> <button type="button" class="burger"><svg aria-hidden="true" width="20" height="20"><rect width="20" height="20"/></svg></button>`,
    ),
    "/focus": layout(
        "Focus",
        `<style>:focus{outline:none}</style><h1>Focus</h1><p><label for="q">Search</label> <input id="q"> <button id="buy" type="button">Buy</button> <a id="more" href="#more">More</a></p>`,
    ),
};

http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/api/products") {
        setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "Lamp" })), 400);
        return;
    }
    const html = PAGES[path];
    res.writeHead(html ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(html ?? layout("Not found", "<h1>Not found</h1>"));
}).listen(PORT, "127.0.0.1", () => console.log(`A11yShop on http://127.0.0.1:${PORT}`));
