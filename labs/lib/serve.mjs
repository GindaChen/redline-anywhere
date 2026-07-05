// labs/lib/serve.mjs — tiny static server over the repo root (fixtures load
// /src/*.js). ephemeral port, no deps.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, extname, normalize } from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".css": "text/css",
};

export async function serveRoot(root) {
  const server = createServer((req, res) => {
    try {
      const p = normalize(decodeURIComponent(req.url.split("?")[0]));
      if (p.includes("..")) throw new Error("nope");
      const file = join(root, p === "/" ? "/index.html" : p);
      res.setHeader("content-type", MIME[extname(file)] || "application/octet-stream");
      res.end(readFileSync(file));
    } catch {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => server.close() };
}
