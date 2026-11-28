import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { attachMeetingRelay } from "./meeting/relay.ts";
import { attachPortalRelay } from "./portals/relay.ts";

const root = fileURLToPath(new URL("../dist/", import.meta.url));
const mime: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm", ".mp3": "audio/mpeg" };
// WHISTLE_TLS_CERT·WHISTLE_TLS_KEY(인증서 파일)가 있으면 https로 연다(모임 페이지를 폰에서 열 때)
const tls = process.env.WHISTLE_TLS_CERT && process.env.WHISTLE_TLS_KEY
  ? { cert: readFileSync(process.env.WHISTLE_TLS_CERT), key: readFileSync(process.env.WHISTLE_TLS_KEY) } : undefined;
const server = (tls ? createHttpsServer.bind(null, tls) : createServer)(async (request, response) => {
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  if (!["GET", "HEAD"].includes(request.method ?? "")) { response.writeHead(405).end(); return; }
  try {
    const url = new URL(request.url || "/", "http://localhost");
    const path = decodeURIComponent(url.pathname);
    if (path === "/" || path === "/whistle") { response.writeHead(302, { Location: `/whistle/${url.search}` }).end(); return; }
    if (!path.startsWith("/whistle/")) { response.writeHead(404).end(); return; }
    let file = resolve(root, path.slice("/whistle/".length) || "index.html");
    if (!file.startsWith(resolve(root) + sep)) { response.writeHead(404).end(); return; }
    if ((await stat(file)).isDirectory()) file = resolve(file, "index.html");
    const info = await stat(file);
    response.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream", "Content-Length": info.size, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    if (request.method === "HEAD") response.end();
    else createReadStream(file).on("error", () => response.destroy()).pipe(response);
  } catch { response.writeHead(404).end(); }
});
const relay = attachPortalRelay(server);
const meetingRelay = attachMeetingRelay(server);
const port = Number(process.env.PORT ?? 5173);
server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
  console.log(`Whistle: ${tls ? "https" : "http"}://localhost:${port}/whistle/`);
  if (process.platform === "win32" && process.env.WHISTLE_KIOSK !== "0") {
    const launcher = fileURLToPath(new URL("./windows-kiosk.ps1", import.meta.url));
    const displays = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned",
      "-File", launcher, "-Port", String(port), "-ServerProcessId", String(process.pid)],
      { windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });
    displays.on("error", error => console.error("Whistle kiosk:", error.message));
    displays.on("exit", code => { if (code) console.error("Whistle kiosk launcher exited:", code); });
  }
});
const stop = async () => { relay.close(); await meetingRelay.close(); server.close(); server.closeAllConnections(); };
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
