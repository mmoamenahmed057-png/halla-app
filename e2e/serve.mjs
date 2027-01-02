import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Use the repository candidate, not the deployed production copy.
// The preview serves the exact V59 maintenance candidate for deterministic regression checks.
// The browser QA server exposes only the candidate frontend, not private files.
const indexPath = path.resolve(here, "..", "index.html");
// CI serves the exact candidate index.html so browser checks exercise the proposed V59 update.
const html = fs.readFileSync(indexPath);
// Only the browser-test runner uses this local, read-only preview server.
// The preview remains read-only and serves the exact V59 candidate HTML.
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, "http://127.0.0.1:4173").pathname;
  if (pathname === "/" || pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("Not found");
});
server.listen(4173, "0.0.0.0", () => {
  console.log("Halla candidate preview listening on http://127.0.0.1:4173/");
});
