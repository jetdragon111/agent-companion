#!/usr/bin/env node
/**
 * qa_visual_poses.mjs — Zero-dependency Headless WebGL2 Visual QA Sheet generator.
 *
 * Launches local Chromium/Edge headless via CDP against an ephemeral local static server
 * and captures two 3x3 contact sheets per character into `assets/qa_preview/`:
 *   1. `qa_poses_headturn[_<char>].png`    — 3x3 Yaw x Pitch head-turn matrix (face focus)
 *   2. `qa_poses_expressions[_<char>].png` — 3x3 expressions & composite speech+blink matrix
 *
 * Usage:
 *   node scripts/qa_visual_poses.mjs [--character all|mecha_shark|quasar] [--camera face|upper|full] [--debug-seams]
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const QA_DIR = path.join(ROOT, "assets", "qa_preview");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const HEAD_TURN_POSES = [
  { label: "Up-Left (-0.85, -0.85)", state: "idle", gazeX: -0.85, gazeY: -0.85, blink: 0.0 },
  { label: "Up (0.00, -0.85)", state: "idle", gazeX: 0.0, gazeY: -0.85, blink: 0.0 },
  { label: "Up-Right (+0.85, -0.85)", state: "idle", gazeX: 0.85, gazeY: -0.85, blink: 0.0 },
  { label: "Left (-0.85, 0.00)", state: "idle", gazeX: -0.85, gazeY: 0.0, blink: 0.0 },
  { label: "Center (0.00, 0.00)", state: "idle", gazeX: 0.0, gazeY: 0.0, blink: 0.0 },
  { label: "Right (+0.85, 0.00)", state: "idle", gazeX: 0.85, gazeY: 0.0, blink: 0.0 },
  { label: "Down-Left (-0.85, +0.85)", state: "idle", gazeX: -0.85, gazeY: 0.85, blink: 0.0 },
  { label: "Down (0.00, +0.85)", state: "idle", gazeX: 0.0, gazeY: 0.85, blink: 0.0 },
  { label: "Down-Right (+0.85, +0.85)", state: "idle", gazeX: 0.85, gazeY: 0.85, blink: 0.0 },
];

const EXPRESSION_POSES = [
  { label: "Idle (Neutral)", state: "idle", gazeX: 0.0, gazeY: 0.0, blink: 0.0 },
  { label: "Blink (Closed)", state: "idle", gazeX: 0.0, gazeY: 0.0, blink: 1.0 },
  { label: "Speaking (Jaw Open)", state: "responding", gazeX: 0.0, gazeY: 0.0, blink: 0.0, jaw: 0.72, speechChar: "a" },
  { label: "Blink + Speaking", state: "responding", gazeX: 0.0, gazeY: 0.0, blink: 1.0, jaw: 0.68, speechChar: "o" },
  { label: "Done (Smile)", state: "done", gazeX: 0.0, gazeY: -0.1, blink: 0.0 },
  { label: "Thinking (Asym Brow)", state: "thinking", gazeX: 0.45, gazeY: -0.35, blink: 0.0 },
  { label: "Drowsy", state: "drowsy", gazeX: 0.0, gazeY: 0.25 },
  { label: "Sleeping", state: "sleeping", gazeX: 0.0, gazeY: 0.35 },
  { label: "Error (Alert)", state: "error", gazeX: 0.0, gazeY: 0.0, blink: 0.0 },
];

function parseArgs(argv) {
  const args = { character: "all", camera: "face", debugSeams: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--character" && argv[i + 1]) args.character = argv[++i];
    else if (a.startsWith("--character=")) args.character = a.slice("--character=".length);
    else if (a === "--camera" && argv[i + 1]) args.camera = argv[++i];
    else if (a.startsWith("--camera=")) args.camera = a.slice("--camera=".length);
    else if (a === "--debug-seams") args.debugSeams = true;
  }
  return args;
}

function findBrowserExecutable() {
  const envPath = process.env.QA_BROWSER_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const rawUrl = (req.url || "/").split("?")[0];
      const safeRel = path.normalize(decodeURIComponent(rawUrl)).replace(/^([/\\])+/, "");
      if (!safeRel.startsWith("viewer") && !safeRel.startsWith("assets")) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const fullPath = path.resolve(ROOT, safeRel);
      if (!fullPath.startsWith(ROOT) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function launchHeadlessBrowser(exePath, userDataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      exePath,
      [
        "--headless=new",
        "--disable-gpu-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-extensions",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--window-size=640,640",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    let stderrBuf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill(); } catch (_) {}
        reject(new Error(`Timed out waiting for headless browser DevTools URL.\n${stderrBuf}`));
      }
    }, 15000);

    const onChunk = (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, browserWsUrl: m[1] });
      }
    };

    proc.stderr.on("data", onChunk);
    proc.stdout.on("data", onChunk);
    proc.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Browser exited early (code=${code}).\n${stderrBuf}`));
      }
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString("utf8"));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", (e) => reject(new Error(`WebSocket error: ${e.message || e}`)), { once: true });
    });
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

function saveDataUrlPng(dataUrl, outPath) {
  const prefix = "data:image/png;base64,";
  if (!dataUrl || !dataUrl.startsWith(prefix)) {
    throw new Error(`Invalid PNG dataUrl for ${outPath}`);
  }
  fs.writeFileSync(outPath, Buffer.from(dataUrl.slice(prefix.length), "base64"));
}

async function evalJson(cdp, sessionId, expression) {
  const res = await cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId
  );
  if (res.exceptionDetails) {
    throw new Error(
      `Page exception: ${res.exceptionDetails.text || ""} ${res.exceptionDetails.exception?.description || ""}`
    );
  }
  return res.result?.value;
}

async function main() {
  const args = parseArgs(process.argv);
  const browserExe = findBrowserExecutable();
  if (!browserExe) {
    console.error("[FAIL] No Edge/Chrome executable found. Set QA_BROWSER_PATH to run visual pose QA.");
    process.exit(1);
  }

  let charIds;
  if (args.character === "all") {
    const regPath = path.join(ROOT, "assets", "characters", "registry.json");
    const reg = JSON.parse(fs.readFileSync(regPath, "utf8"));
    charIds = (reg.characters || []).map((c) => c.id);
  } else {
    charIds = [args.character];
  }

  fs.mkdirSync(QA_DIR, { recursive: true });
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-qa-poses-"));
  const { server, port } = await startStaticServer();
  let browserProc = null;
  let cdp = null;

  try {
    const launched = await launchHeadlessBrowser(browserExe, userDataDir);
    browserProc = launched.proc;
    cdp = await CdpClient.connect(launched.browserWsUrl);

    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: 640, height: 640, deviceScaleFactor: 1, mobile: false },
      sessionId
    );

    const url = `http://127.0.0.1:${port}/viewer/index.html`;
    await cdp.send("Page.navigate", { url }, sessionId);

    // Wait for MechaSharkWidget + initial character load
    const ready = await evalJson(
      cdp,
      sessionId,
      `(async () => {
        for (let i = 0; i < 200; i++) {
          if (window.MechaSharkWidget && typeof window.MechaSharkWidget.capturePoseSheet === "function") {
            return true;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        return false;
      })()`
    );
    if (!ready) throw new Error("Timed out waiting for MechaSharkWidget.capturePoseSheet()");

    let allOk = true;
    for (const cid of charIds) {
      const suffix = cid === "mecha_shark" ? "" : `_${cid}`;
      await evalJson(
        cdp,
        sessionId,
        `(async () => {
          if (window.MechaSharkWidget.getCharacter() !== ${JSON.stringify(cid)}) {
            await window.MechaSharkWidget.setCharacter(${JSON.stringify(cid)});
          }
          window.MechaSharkWidget.setTransparent(false);
          window.MechaSharkWidget.setDebugSeams(${JSON.stringify(args.debugSeams)});
          await new Promise((r) => setTimeout(r, 80));
        })()`
      );

      const headTurn = await evalJson(
        cdp,
        sessionId,
        `window.MechaSharkWidget.capturePoseSheet(${JSON.stringify(HEAD_TURN_POSES)}, ${JSON.stringify({
          cols: 3,
          tileWidth: 360,
          tileHeight: 360,
          camera: args.camera,
          settleFrames: 50,
          title: `${cid} | 3x3 Head-Turn (${args.camera})`,
        })})`
      );

      const expressions = await evalJson(
        cdp,
        sessionId,
        `window.MechaSharkWidget.capturePoseSheet(${JSON.stringify(EXPRESSION_POSES)}, ${JSON.stringify({
          cols: 3,
          tileWidth: 360,
          tileHeight: 360,
          camera: args.camera,
          settleFrames: 50,
          title: `${cid} | 3x3 Expressions & Blink-Speech (${args.camera})`,
        })})`
      );

      const outHeadTurn = path.join(QA_DIR, `qa_poses_headturn${suffix}.png`);
      const outExpr = path.join(QA_DIR, `qa_poses_expressions${suffix}.png`);
      saveDataUrlPng(headTurn.dataUrl, outHeadTurn);
      saveDataUrlPng(expressions.dataUrl, outExpr);

      const maxSeam = Math.max(headTurn.maxSeamErrPx, expressions.maxSeamErrPx);
      const status = maxSeam <= 0.05 ? "PASS" : "FAIL";
      if (status !== "PASS") allOk = false;
      console.log(
        `[Visual QA ${status}] ${cid}: maxSeamErr=${maxSeam.toFixed(4)}px\n  - ${outHeadTurn}\n  - ${outExpr}`
      );
    }

    if (!allOk) process.exit(1);
  } finally {
    if (cdp) cdp.close();
    if (browserProc) {
      try { browserProc.kill(); } catch (_) {}
    }
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error("[Visual QA ERROR]", err.stack || err.message || err);
  process.exit(1);
});
