#!/usr/bin/env node
/**
 * stage_frontend.mjs — Zero-dependency Node.js stager that copies ONLY runtime viewer
 * and cleaned layer assets into `dist/` for Tauri v2 `frontendDist` bundling.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const DIST = path.join(ROOT, "dist");
const VIEWER_SRC = path.join(ROOT, "viewer");
const ASSETS_SRC = path.join(ROOT, "assets");

fs.rmSync(DIST, { recursive: true, force: true });
const distViewer = path.join(DIST, "viewer");
const distLayers = path.join(DIST, "assets", "layers");
fs.mkdirSync(distViewer, { recursive: true });
fs.mkdirSync(distLayers, { recursive: true });

for (const name of fs.readdirSync(VIEWER_SRC)) {
  const src = path.join(VIEWER_SRC, name);
  if (fs.statSync(src).isFile() && !name.endsWith(".bak")) {
    fs.copyFileSync(src, path.join(distViewer, name));
  }
}

fs.copyFileSync(
  path.join(ASSETS_SRC, "manifest.json"),
  path.join(DIST, "assets", "manifest.json")
);

const layersSrc = path.join(ASSETS_SRC, "layers");
let copiedLayers = 0;
for (const name of fs.readdirSync(layersSrc).sort()) {
  if (name.toLowerCase().endsWith(".png")) {
    fs.copyFileSync(path.join(layersSrc, name), path.join(distLayers, name));
    copiedLayers++;
  }
}

const sfxSrc = path.join(ASSETS_SRC, "sfx");
if (fs.existsSync(sfxSrc) && fs.statSync(sfxSrc).isDirectory()) {
  fs.cpSync(sfxSrc, path.join(DIST, "assets", "sfx"), { recursive: true });
}

fs.writeFileSync(
  path.join(DIST, "index.html"),
  '<!DOCTYPE html><html><head><meta charset="UTF-8">' +
    '<meta http-equiv="refresh" content="0;url=./viewer/index.html">' +
    "</head><body></body></html>\n",
  "utf-8"
);

console.log(`[stage] Staged viewer + manifest + ${copiedLayers} layer PNGs -> ${DIST}`);
