/**
 * qa-harness.js — On-demand socket/seam diagnostics & headless WebGL2 pose sheet generator.
 * Loaded lazily only when `?debugSeams=1` or `MechaSharkWidget.capture*` / `getSeamDiagnostics` is invoked.
 */

import { evalTorsoDeform } from "./rig.js";

export function evaluateSeamMarkers(engine, manifest) {
  const torsoLayer = engine.layerMap.get("torso_base");
  const pelvisLayer = engine.layerMap.get("pelvis_base");
  const legsLayer = engine.layerMap.get("legs_base");
  const jawLayer = engine.layerMap.get("jaw_lower");
  const sockets = manifest.rigConfig?.sockets || {};
  const shL = sockets.shoulderLeft || [1226, 631];
  const shR = sockets.shoulderRight || [526, 631];
  const nk = sockets.neck || [876, 480];
  const tp = torsoLayer?.pose?.deformParams || [0, 0, 0, 0];
  const lp = legsLayer?.pose?.deformParams || [0, 0, 0, 0];

  const [shLDx, shLDy] = torsoLayer ? evalTorsoDeform(shL[0], shL[1], torsoLayer, tp[0], tp[1], tp[2]) : [0, 0];
  const [shRDx, shRDy] = torsoLayer ? evalTorsoDeform(shR[0], shR[1], torsoLayer, tp[0], tp[1], tp[2]) : [0, 0];
  const [nkDx, nkDy] = torsoLayer ? evalTorsoDeform(nk[0], nk[1], torsoLayer, tp[0], tp[1], tp[2]) : [0, 0];

  const armLPiv = engine.layerMap.get("arm_left")?.pivotPx || shL;
  const armRPiv = engine.layerMap.get("arm_right")?.pivotPx || shR;
  const torsoPiv = torsoLayer?.pivotPx || [876, 1440];
  const jawBb = jawLayer?.def?.bbox || [725, 250, 1027, 465];
  const jawHingeY =
    Math.max(0, jawBb[1] - 16) +
    (Math.min(engine.canvasHeight, jawBb[3] + 16) - Math.max(0, jawBb[1] - 16)) * 0.36;
  const jawHingeX = engine.canvasWidth * 0.5;

  const pairs = [
    {
      id: "shoulderL",
      parent: engine.transformLayerPoint("torso_base", shL[0] + shLDx, shL[1] + shLDy),
      child: engine.transformLayerPoint("arm_left", armLPiv[0], armLPiv[1]),
    },
    {
      id: "shoulderR",
      parent: engine.transformLayerPoint("torso_base", shR[0] + shRDx, shR[1] + shRDy),
      child: engine.transformLayerPoint("arm_right", armRPiv[0], armRPiv[1]),
    },
    {
      id: "neck",
      parent: engine.transformLayerPoint("torso_base", nk[0] + nkDx, nk[1] + nkDy),
      child: engine.transformLayerPoint("neck_collar", nk[0], nk[1]),
    },
    {
      id: "hipSeam",
      parent: pelvisLayer
        ? engine.transformLayerPoint("pelvis_base", torsoPiv[0], torsoPiv[1])
        : engine.transformLayerPoint("legs_base", torsoPiv[0] + lp[0], torsoPiv[1] + lp[1]),
      child: engine.transformLayerPoint("torso_base", torsoPiv[0], torsoPiv[1]),
    },
    {
      id: "jawHinge",
      parent: engine.transformLayerPoint("head_base", jawHingeX, jawHingeY),
      child: engine.transformLayerPoint("jaw_lower", jawHingeX, jawHingeY),
    },
  ];

  if (sockets.wingLeft && engine.layerMap.has("wing_left")) {
    const wL = sockets.wingLeft;
    const [wLDx, wLDy] = torsoLayer ? evalTorsoDeform(wL[0], wL[1], torsoLayer, tp[0], tp[1], tp[2]) : [0, 0];
    const wLPiv = engine.layerMap.get("wing_left").pivotPx;
    pairs.push({
      id: "wingL",
      parent: engine.transformLayerPoint("torso_base", wL[0] + wLDx, wL[1] + wLDy),
      child: engine.transformLayerPoint("wing_left", wLPiv[0], wLPiv[1]),
    });
  }
  if (sockets.wingRight && engine.layerMap.has("wing_right")) {
    const wR = sockets.wingRight;
    const [wRDx, wRDy] = torsoLayer ? evalTorsoDeform(wR[0], wR[1], torsoLayer, tp[0], tp[1], tp[2]) : [0, 0];
    const wRPiv = engine.layerMap.get("wing_right").pivotPx;
    pairs.push({
      id: "wingR",
      parent: engine.transformLayerPoint("torso_base", wR[0] + wRDx, wR[1] + wRDy),
      child: engine.transformLayerPoint("wing_right", wRPiv[0], wRPiv[1]),
    });
  }

  for (const m of pairs) {
    m.errPx = Math.hypot(m.child.x - m.parent.x, m.child.y - m.parent.y);
  }
  return pairs;
}

export function renderDebugSeams(debugCtx, debugCanvas, canvas, engine, manifest, rig) {
  if (!debugCanvas || !debugCtx) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (debugCanvas.width !== w || debugCanvas.height !== h) {
    debugCanvas.width = w;
    debugCanvas.height = h;
  }
  const ctx = debugCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const markers = evaluateSeamMarkers(engine, manifest);
  let maxErr = 0;
  ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
  ctx.textBaseline = "middle";

  for (const m of markers) {
    if (m.errPx > maxErr) maxErr = m.errPx;
    const p = engine.canvasToStage(m.parent.x, m.parent.y);
    const c = engine.canvasToStage(m.child.x, m.child.y);
    const ok = m.errPx <= 4.5;

    ctx.strokeStyle = ok ? "rgba(34, 197, 94, 0.85)" : "rgba(239, 68, 68, 0.95)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(c.x, c.y);
    ctx.stroke();

    ctx.strokeStyle = "#22C55E";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(p.x - 6, p.y);
    ctx.lineTo(p.x + 6, p.y);
    ctx.moveTo(p.x, p.y - 6);
    ctx.lineTo(p.x, p.y + 6);
    ctx.stroke();

    ctx.strokeStyle = "#F59E0B";
    ctx.beginPath();
    ctx.arc(c.x, c.y, 4.5, 0, Math.PI * 2);
    ctx.stroke();

    const label = `${m.id} ${m.errPx.toFixed(1)}px`;
    const tw = ctx.measureText(label).width + 8;
    ctx.fillStyle = "rgba(18, 20, 24, 0.86)";
    ctx.fillRect(p.x + 9, p.y - 8, tw, 16);
    ctx.fillStyle = ok ? "#F2F4F8" : "#FCA5A5";
    ctx.fillText(label, p.x + 13, p.y);
  }

  const tailP = engine.layerMap.get("tail_back")?.pose?.deformParams || [0, 0, 0, 0];
  const summary = `SEAMS max=${maxErr.toFixed(2)}px | st=${rig.stateName} | yaw=${rig.springs.headX.x.toFixed(2)} | tail=[${tailP[0].toFixed(2)},${tailP[1].toFixed(2)},${tailP[2].toFixed(2)}]`;
  const sw = ctx.measureText(summary).width + 14;
  ctx.fillStyle = "rgba(18, 20, 24, 0.88)";
  ctx.fillRect(12, Math.max(12, rect.height - 32), sw, 22);
  ctx.fillStyle = "#9AA2B1";
  ctx.fillText(summary, 19, Math.max(23, rect.height - 21));
}

export function captureQaMatrix(ctxObj, opts = {}) {
  const { engine, manifest, rig, canvas, stateOrder, renderDebugIfEnabled } = ctxObj;
  const seed = opts.seed ?? 1337;
  const states = Array.isArray(opts.states) ? opts.states : stateOrder;
  const gazes = Array.isArray(opts.gazes) ? opts.gazes : [-0.8, 0, 0.8];
  const settleFrames = Math.max(1, Math.floor(opts.settleFrames ?? 45));
  const includeDataUrls = Boolean(opts.dataUrls);
  const prevState = rig.stateName;
  const prevGazeX = rig.overrides.gazeX;
  const results = [];
  rig.setDeterministicSeed(seed);
  for (const st of states) {
    if (!manifest.states[st]) continue;
    rig.setState(st);
    for (const gx of gazes) {
      rig.overrides.gazeX = gx;
      for (let i = 0; i < settleFrames; i++) {
        rig.update(1 / 60, 1 / 60);
      }
      engine.render(1 / 60);
      renderDebugIfEnabled?.();
      const seams = evaluateSeamMarkers(engine, manifest);
      const sL = engine.layerMap.get("eye_sclera_l")?.pose?.sx ?? 1;
      const sR = engine.layerMap.get("eye_sclera_r")?.pose?.sx ?? 1;
      const jawP = engine.layerMap.get("jaw_lower")?.pose?.deformParams || [0, 0, 0, 0];
      const lidArch = engine.layerMap.get("eyelid_l")?.pose?.deformParams?.[0] ?? 0;
      results.push({
        state: st,
        gazeX: gx,
        maxSeamErrPx: Math.max(...seams.map((m) => m.errPx)),
        scleraSx: [sL, sR],
        jawParams: [...jawP],
        eyelidArch: lidArch,
        ...(includeDataUrls ? { dataUrl: canvas.toDataURL("image/png") } : {}),
      });
    }
  }
  rig.overrides.gazeX = prevGazeX;
  rig.setState(prevState);
  return results;
}

export function capturePoseSheet(ctxObj, poses, opts = {}) {
  const { engine, manifest, rig, canvas, currentCamPreset, applyCamera, renderDebugIfEnabled } = ctxObj;
  const list = Array.isArray(poses) ? poses : [];
  if (list.length === 0) return null;
  const cols = Math.max(1, Math.floor(opts.cols ?? 3));
  const rows = Math.ceil(list.length / cols);
  const tileW = Math.max(120, Math.floor(opts.tileWidth ?? 360));
  const tileH = Math.max(120, Math.floor(opts.tileHeight ?? 360));
  const headerH = opts.title ? 34 : 0;
  const labelH = 26;
  const seed = opts.seed ?? 1337;
  const defaultSettle = Math.max(1, Math.floor(opts.settleFrames ?? 45));
  const tileBg = opts.tileBg || "#e7eaef";
  const prevState = rig.stateName;
  const prevCam = currentCamPreset;
  const prevOverrides = {
    gazeX: rig.overrides.gazeX,
    gazeY: rig.overrides.gazeY,
    blink: rig.overrides.blink,
    jaw: rig.overrides.jaw,
    brow: rig.overrides.brow,
    headTilt: rig.overrides.headTilt,
  };
  if (opts.camera && manifest.cameraPresets[opts.camera]) {
    applyCamera(opts.camera, true, true);
  }

  const sheet = document.createElement("canvas");
  sheet.width = cols * tileW;
  sheet.height = headerH + rows * (tileH + labelH);
  const ctx = sheet.getContext("2d");
  ctx.fillStyle = "#161a20";
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  const tiles = [];
  let globalMaxSeam = 0;

  for (let idx = 0; idx < list.length; idx++) {
    const p = list[idx] || {};
    const st = p.state && manifest.states[p.state] ? p.state : "idle";
    rig.setDeterministicSeed(seed + idx);
    rig.setState(st);
    rig.overrides.gazeX = p.gazeX ?? null;
    rig.overrides.gazeY = p.gazeY ?? null;
    rig.overrides.blink = p.blink ?? null;
    rig.overrides.jaw = p.jaw ?? null;
    rig.overrides.brow = p.brow ?? null;
    rig.overrides.headTilt = p.headTilt ?? null;
    if (p.speechChar) rig.pushSpeechTextChar(p.speechChar);

    const nSteps = Math.max(1, Math.floor(p.settleFrames ?? defaultSettle));
    for (let i = 0; i < nSteps; i++) {
      rig.update(1 / 60, 1 / 60);
    }
    engine.render(1 / 60);
    renderDebugIfEnabled?.();

    const seams = evaluateSeamMarkers(engine, manifest);
    const maxSeam = seams.length ? Math.max(...seams.map((m) => m.errPx)) : 0;
    if (maxSeam > globalMaxSeam) globalMaxSeam = maxSeam;

    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const tx = col * tileW;
    const ty = headerH + row * (tileH + labelH);

    ctx.fillStyle = tileBg;
    ctx.fillRect(tx, ty, tileW, tileH);

    const srcW = canvas.width || tileW;
    const srcH = canvas.height || tileH;
    const scale = Math.min(tileW / srcW, tileH / srcH);
    const dw = srcW * scale;
    const dh = srcH * scale;
    ctx.drawImage(canvas, tx + (tileW - dw) * 0.5, ty + (tileH - dh) * 0.5, dw, dh);

    ctx.strokeStyle = "#2b313c";
    ctx.lineWidth = 1;
    ctx.strokeRect(tx + 0.5, ty + 0.5, tileW - 1, tileH + labelH - 1);
    ctx.fillStyle = "#1d222b";
    ctx.fillRect(tx, ty + tileH, tileW, labelH);
    ctx.fillStyle = "#e6ebf2";
    ctx.font = "600 12px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.textBaseline = "middle";
    ctx.fillText(p.label || `${st} #${idx + 1}`, tx + 8, ty + tileH + labelH * 0.5);
    const seamTxt = `seam ${maxSeam.toFixed(2)}px`;
    ctx.fillStyle = maxSeam <= 0.02 ? "#7fd8a8" : "#ff8080";
    ctx.font = "500 11px ui-monospace, Consolas, monospace";
    const sw = ctx.measureText(seamTxt).width;
    ctx.fillText(seamTxt, tx + tileW - sw - 8, ty + tileH + labelH * 0.5);

    tiles.push({
      label: p.label || st,
      state: st,
      maxSeamErrPx: maxSeam,
      blink: rig.blinkValue,
      jaw: rig.springs.jaw.x,
    });
  }

  if (headerH > 0) {
    ctx.fillStyle = "#12161c";
    ctx.fillRect(0, 0, sheet.width, headerH);
    ctx.fillStyle = "#f0f4f8";
    ctx.font = "700 14px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.textBaseline = "middle";
    ctx.fillText(`${opts.title}  (max seam ${globalMaxSeam.toFixed(3)}px)`, 12, headerH * 0.5);
  }

  Object.assign(rig.overrides, prevOverrides);
  rig.setState(prevState);
  if (prevCam && manifest.cameraPresets[prevCam]) {
    applyCamera(prevCam, true, true);
  }
  return {
    dataUrl: sheet.toDataURL("image/png"),
    width: sheet.width,
    height: sheet.height,
    maxSeamErrPx: globalMaxSeam,
    tiles,
  };
}
