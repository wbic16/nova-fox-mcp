#!/usr/bin/env node
// stress-static.mjs — tiny static server for the build under test.
// Usage: node stress-static.mjs <rootDir> [bindHost] [port]
// EE 1642 stress harness (LEG B). Zero deps.
import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, extname, normalize } from "node:path";
const ROOT = process.argv[2];
const HOST = process.argv[3] || "100.88.154.1";
const PORT = Number(process.argv[4] || 18964);
if (!ROOT) { console.error("root dir required"); process.exit(1); }
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".gz": "application/gzip", ".wasm": "application/wasm", ".png": "image/png", ".jpg": "image/jpeg", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".woff2": "font/woff2", ".css": "text/css", ".svg": "image/svg+xml", ".phext": "text/plain", ".md": "text/plain" };
http.createServer((req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/") p = "/index.html";
    const fp = normalize(join(ROOT, p));
    if (!fp.startsWith(normalize(ROOT)) || !existsSync(fp) || !statSync(fp).isFile()) { res.writeHead(404); return res.end("nf"); }
    res.writeHead(200, { "content-type": MIME[extname(fp)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(fp));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
}).listen(PORT, HOST, () => console.log(`stress-static ${HOST}:${PORT} root=${ROOT}`));
