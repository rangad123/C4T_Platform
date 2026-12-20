/**
 * A two-language site for the Localization agent's tests: /en/ and /de/ (the source and the language to compare), and a link between them.
 * The German home page leaves out the lang attribute of its html element: the one defect the engine's page rules report for it.
 * Local only; never a real site.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

const page = (lang: string | undefined, title: string, body: string) =>
    `<!doctype html><html${lang ? ` lang="${lang}"` : ""}><head><meta charset="utf-8"><title>${title}</title></head><body><nav><a hreflang="en" href="/en/">English</a> <a hreflang="de" href="/de/">Deutsch</a></nav><h1>${title}</h1><p>${body}</p></body></html>`;

const PAGES: Record<string, string> = {
    "/en/": page("en", "Garden shop", "Seeds, tools and plants for every season."),
    "/de/": page(undefined, "Gartenladen", "Samen, Werkzeuge und Pflanzen fuer jede Jahreszeit."),
};

export interface L10nSite {
    port: number;
    url: string;
    requests: string[];
    close(): Promise<void>;
}

export async function startL10nSite(): Promise<L10nSite> {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
        const p = new URL(req.url ?? "/", "http://x").pathname;
        requests.push(p);
        const html = PAGES[p];
        if (!html) {
            res.writeHead(404, { "content-type": "text/plain" }).end("not found");
            return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    return { port, url: `http://127.0.0.1:${port}/en/`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}
