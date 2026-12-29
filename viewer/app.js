/**
 * app.js — Agent Companion frontend orchestrator (HUD, Tauri IPC, Retreat 3-stage lifecycle,
 * Destruction rail & input routing, and adaptive LTPO-style render loop).
 */

import { WebGL2RigEngine } from "./engine.js";
import { MechaSharkRig } from "./rig.js";
import { MechaSharkSFX } from "./sfx.js";
import { I18N, STATUS_COLORS, formatDisplayName, paintSliderTrack } from "./i18n.js";
import { BubbleController } from "./bubbles.js";

const DESTRUCTION_FEATURE_ENABLED = window.__AGY_ENABLE_DESTRUCTION__ !== false;

function createDisabledDestructionStub() {
  return {
    enabled: false,
    tool: "hammer",
    autoGuard: false,
    isSupported() { return false; },
    isHandTool() { return false; },
    hasLayerSurface() { return false; },
    threat: {
      active: false,
      visionActive: false,
      armLGuardAmt: 0,
      armRGuardAmt: 0,
      blindGuardActive: false,
      blindReactionPending: false,
    },
    faults: {
      coreOffline: false,
      headSevered: false,
      coreShutdownConvulseTimer: 0,
      shockTimer: 0,
      opticGlitchTimer: 0,
      partStatus: null,
      severedParts: null,
      selfAidAction: "none",
      selfAidSide: null,
      selfAidPhase: 0,
    },
    debris: { hasMovingDebris: () => false },
    dangling: { hasMovingCables: () => false },
    ordnance: { hasActiveOrdnance: () => false },
    setEnabled() {},
    setTool() {},
    setAutoGuard() {},
    repairAll() {},
    updateThreatPointer() {},
    applyImpact() { return null; },
    applyDragTool() { return null; },
    endDragTool() {},
    onCharacterLoaded() {},
    disposeSurfaces() {},
    getHitstopActive() { return false; },
    getLayerDamageTexture() { return null; },
    getLayerBreachUvRect() { return null; },
    getSeveredDebris() { return null; },
    getDanglingCables() { return null; },
    getOrdnanceVisuals() { return null; },
    getLayerBreachUvRect() { return null; },
    _sampleBreachAt() { return 0; },
    getIntegritySummary(out = { outer: 1, inner: 1 }) { return out; },
    getSnapshot() { return { enabled: false, supported: false }; },
  };
}

const isTauri = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);

async function tauriInvoke(cmd, args = {}) {
  if (window.__TAURI__?.core?.invoke) {
    return window.__TAURI__.core.invoke(cmd, args);
  }
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
  }
  return null;
}

async function tauriListen(eventName, handler) {
  if (window.__TAURI__?.event?.listen) {
    try {
      return await window.__TAURI__.event.listen(eventName, handler);
    } catch (_) {
      return null;
    }
  }
  return null;
}

function showError(msg) {
  if (isTauri) {
    tauriInvoke("set_click_through", { ignore: false }).catch(() => {});
  }
  const panelEl = document.getElementById("controlPanel");
  const errorBanner = document.getElementById("errorBanner");
  if (panelEl) panelEl.inert = false;
  if (!errorBanner) return;
  let isKo = false;
  try {
    isKo = localStorage.getItem("mechaShark.lang") === "ko";
  } catch (_) {}
  errorBanner.replaceChildren();
  const msgEl = document.createElement("div");
  msgEl.className = "error-banner-msg";
  msgEl.textContent = msg;
  const actionsEl = document.createElement("div");
  actionsEl.className = "error-banner-actions";
  const quitBtn = document.createElement("button");
  quitBtn.type = "button";
  quitBtn.className = "ghost-btn danger";
  quitBtn.dataset.errorQuit = "1";
  quitBtn.textContent = isKo ? "앱 종료" : "Quit App";
  actionsEl.appendChild(quitBtn);
  errorBanner.append(msgEl, actionsEl);
  errorBanner.style.display = "block";
}

export async function bootApp() {
  const canvas = document.getElementById("stage");
  const debugCanvas = document.getElementById("debugOverlay");
  const bubbleStackEl = document.getElementById("bubbleStack");
  const rootScrollWrapEl = document.getElementById("rootScrollWrap");
  const rootScrollEl = document.getElementById("rootScroll");
  const subScrollWrapEl = document.getElementById("subScrollWrap");
  const subScrollEl = document.getElementById("subScroll");
  const navRootLayerEl = document.getElementById("navRootLayer");
  const navSubLayerEl = document.getElementById("navSubLayer");
  const navSubTitleEl = document.getElementById("navSubTitle");
  const btnNavBackEl = document.getElementById("btnNavBack");
  const navSumAppearanceEl = document.getElementById("navSumAppearance");
  const navSumRetreatEl = document.getElementById("navSumRetreat");
  const navUpdateDotEl = document.getElementById("navUpdateDot");
  const navInfoVerEl = document.getElementById("navInfoVer");
  const accStateRight = document.getElementById("accStateRight");
  const accStateDot = document.getElementById("accStateDot");
  const accStateLabel = document.getElementById("accStateLabel");
  const fpsLabel = document.getElementById("fpsLabel");
  const fpsLabelSub = document.getElementById("fpsLabelSub");
  const stateButtonsEl = document.getElementById("stateButtons");
  const characterButtonsEl = document.getElementById("characterButtons");
  const characterSelectEl = document.getElementById("characterSelect");
  const variantButtonsEl = document.getElementById("variantButtons");
  const variantSelectEl = document.getElementById("variantSelect");
  const cameraButtonsEl = document.getElementById("cameraButtons");
  const moveBannerEl = document.getElementById("moveBanner");

  const sfx = new MechaSharkSFX();
  const engine = new WebGL2RigEngine(canvas);
  const logDiag = (kind, detail = "") => {
    if (isTauri) {
      tauriInvoke("log_frontend_event", { kind: String(kind), detail: String(detail) }).catch(() => {});
    }
  };
  canvas.addEventListener("webglcontextlost", () => logDiag("webglcontextlost", "canvas context lost"));
  engine.onContextRestored = () => {
    logDiag("webglcontextrestored", "reloading viewer");
    window.location.reload();
  };
  window.addEventListener("error", (ev) => logDiag("js_error", ev.message || "unknown"));
  window.addEventListener("unhandledrejection", (ev) => logDiag("js_rejection", String(ev.reason || "unknown")));
  window.addEventListener("beforeunload", () => logDiag("beforeunload", "webview unloading"));

  if (isTauri) {
    engine.setCustomImageLoader(async (skinUrl) => {
      const stripped = skinUrl.slice("skin://".length).split("?")[0];
      const slash = stripped.indexOf("/");
      if (slash <= 0) throw new Error(`Invalid skin URL: ${skinUrl}`);
      const skinId = stripped.slice(0, slash);
      const filename = stripped.slice(slash + 1);
      const raw = await tauriInvoke("read_skin_layer", { skinId, filename });
      if (!raw) throw new Error(`Empty skin bytes for ${skinUrl}`);
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      const mime = filename.toLowerCase().endsWith(".webp") ? "image/webp" : "image/png";
      return new Blob([bytes], { type: mime });
    });
  }

  let desktopVisible = true;
  let wakeRenderLoop = null;
  let lastInteractionAt = performance.now();
  let lastBoostAt = 0;
  let boostHoldUntil = 0;
  let retreatDormant = false;

  if (isTauri) {
    tauriListen("window:visibility", (ev) => {
      const vis = ev.payload?.visible !== false;
      const wasVisible = desktopVisible;
      desktopVisible = vis;
      if (vis && !wasVisible) {
        lastInteractionAt = performance.now();
        if (!document.hidden && !retreatDormant && typeof wakeRenderLoop === "function") {
          wakeRenderLoop(true);
        }
      }
    });
  }

  let characterList = [
    {
      id: "mecha_shark",
      label: "Mecha-Shark",
      manifest: "characters/mecha_shark/manifest.json",
      assetsBase: "characters/mecha_shark/",
    },
  ];
  let registryDefaultChar = null;
  let bootSettings = null;
  let suppressWindowSizeSaveUntil = 0;

  if (isTauri) {
    try {
      const rawSz = localStorage.getItem("mechaShark.windowSize");
      if (rawSz) {
        const parsedSz = JSON.parse(rawSz);
        if (parsedSz?.w >= 180 && parsedSz?.h >= 220) {
          suppressWindowSizeSaveUntil = performance.now() + 650;
          tauriInvoke("set_window_size", {
            width: parsedSz.w,
            height: parsedSz.h,
            reposition: true,
          }).catch(() => {});
        }
      }
    } catch (_) {}
  }

  const [regResult, settingsResult] = await Promise.all([
    fetch("../assets/characters/registry.json")
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    isTauri ? tauriInvoke("get_settings").catch(() => null) : Promise.resolve(null),
  ]);
  if (regResult) {
    if (Array.isArray(regResult.characters) && regResult.characters.length > 0) {
      characterList = regResult.characters;
    }
    if (typeof regResult.defaultCharacter === "string" && regResult.defaultCharacter.trim()) {
      registryDefaultChar = regResult.defaultCharacter.trim().toLowerCase();
    }
  }
  if (settingsResult && typeof settingsResult === "object") {
    bootSettings = settingsResult;
  }

  const bootParams = new URLSearchParams(window.location.search);
  const urlChar = (bootParams.get("character") || "").trim().toLowerCase();
  let initialCharId =
    registryDefaultChar && characterList.some((c) => c.id === registryDefaultChar)
      ? registryDefaultChar
      : characterList[0].id;
  if (isTauri && typeof bootSettings?.character === "string") {
    const prefChar = bootSettings.character.trim().toLowerCase();
    if (prefChar && characterList.some((c) => c.id === prefChar)) {
      initialCharId = prefChar;
    }
  }
  try {
    const savedChar = localStorage.getItem("mechaShark.character");
    if (!isTauri && savedChar && characterList.some((c) => c.id === savedChar)) {
      initialCharId = savedChar;
    }
  } catch (_) {}
  if (urlChar && characterList.some((c) => c.id === urlChar)) {
    initialCharId = urlChar;
  }

  let currentCharId = initialCharId;
  const resolveCharEntry = (id) => characterList.find((c) => c.id === id) || characterList[0];

  const initEntry = resolveCharEntry(currentCharId);
  const initManifestUrl = `../assets/${initEntry.manifest}`;
  const initAssetsBase =
    initEntry.assetsBase === "./" || !initEntry.assetsBase
      ? "../assets/"
      : `../assets/${initEntry.assetsBase}`;

  // Single authoritative hydration for Suit Finish before loadManifest()
  const DEFAULT_SUIT_SMOOTH = 0.78;
  const DEFAULT_SUIT_PATTERN = 0.65;
  {
    let initSm = DEFAULT_SUIT_SMOOTH;
    let initPt = DEFAULT_SUIT_PATTERN;
    try {
      const savedSm = parseFloat(localStorage.getItem("mechaShark.suitSmooth"));
      if (!Number.isNaN(savedSm)) initSm = Math.max(0, Math.min(1, savedSm));
      const savedPt = parseFloat(localStorage.getItem("mechaShark.suitPattern"));
      if (!Number.isNaN(savedPt)) initPt = Math.max(0, Math.min(1, savedPt));
    } catch (_) {}
    engine.suitSmooth = initSm;
    engine.suitPattern = initPt;
  }

  let manifest = await engine.loadManifest(initManifestUrl, initAssetsBase);

  let rig = new MechaSharkRig(engine, manifest, {
    onSfx: (eventName, meta) => sfx.play(eventName, meta),
    onAutoStateChange: (nextState) => syncStateBadgeUi(nextState),
  });

  let syncDestructionUi = () => {};
  let armCueReady = false;
  let getDestructionTool = () => null;
  let destruction = createDisabledDestructionStub();

  const hooks = {
    invalidateUiRects: () => {},
    syncClickThroughOnMoveToggle: () => {},
    updateEdgeRetreatBarUi: () => {},
    handleRetreatStateUpdate: () => {},
    restoreFromRetreat: () => {},
    isRetreatHiddenStage: () => false,
    isRetreatPeekStage: () => false,
    getRetreatStage: () => "visible",
    syncRetreatSummaryUi: () => {},
    syncPeekPreviewBtnUi: () => {},
    openNavPage: () => {},
    closeNavPage: () => {},
    refreshSystemToggles: () => {},
    syncIntegrityPolling: () => {},
    syncUpdateUi: () => {},
    togglePeekTest: () => {},
  };

  function bumpRenderActivity(boost = false) {
    const now = performance.now();
    lastInteractionAt = now;
    if (boost === true) lastBoostAt = now;
    if (desktopVisible && !document.hidden && typeof wakeRenderLoop === "function") {
      wakeRenderLoop(false);
    }
  }

  const bubbles = new BubbleController({
    bubbleStackEl,
    onInvalidateRects: () => hooks.invalidateUiRects(),
    onSpeechChar: (ch) => rig.pushSpeechTextChar(ch),
    onBumpActivity: () => bumpRenderActivity(),
    isVisible: () => !document.hidden && desktopVisible,
  });

  const showBubble = (text, opts = {}) => bubbles.show(text, opts);
  const pushBubble = (text, opts = {}) => bubbles.push(text, opts);
  const showBubbleSequence = (items, opts = {}) => bubbles.showSequence(items, opts);
  const hideBubble = () => bubbles.hideAll();
  const clearStatusBubbles = (immediate = false) => bubbles.clearStatus(immediate);

  let currentLang = "en";
  try {
    const savedLang = localStorage.getItem("mechaShark.lang");
    if (savedLang === "en" || savedLang === "ko") currentLang = savedLang;
  } catch (_) {}
  if (typeof bootSettings?.lang === "string" && (bootSettings.lang === "ko" || bootSettings.lang === "en")) {
    currentLang = bootSettings.lang;
  }
  const tr = () => I18N[currentLang] || I18N.en;

  if (DESTRUCTION_FEATURE_ENABLED) {
    const dMod = await import("./destruction.js");
    getDestructionTool = dMod.getDestructionTool;
    destruction = new dMod.DestructionController(engine, {
      onSfx: (eventName, meta) => sfx.play(eventName, meta),
      onBubble: (kind) => {
        const line = tr().dmgBubbles?.[kind];
        if (line) {
          showBubble(line, {
            statusStyle: true,
            accentColor:
              kind === "repaired"
                ? "var(--status-done)"
                : kind === "guard_block"
                ? "var(--accent-active)"
                : "var(--status-error)",
            durationMs: 3000,
          });
        }
      },
      onStateChange: () => syncDestructionUi(),
    });
    engine.setDestructionController(destruction);
    rig.setDestructionController(destruction);
  } else {
    for (const id of ["navRowDestruction", "pageDestruction", "destructionBar", "destructArmToast"]) {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    }
  }

  const unlockAudio = () => sfx.unlock();
  window.addEventListener("pointerdown", unlockAudio, { once: true });
  window.addEventListener("keydown", unlockAudio, { once: true });

  let currentTheme = "light";
  try {
    const savedTheme = localStorage.getItem("mechaShark.theme");
    if (savedTheme === "dark" || savedTheme === "light") currentTheme = savedTheme;
  } catch (_) {}

  const btnThemeLight = document.getElementById("btnThemeLight");
  const btnThemeDark = document.getElementById("btnThemeDark");
  function applyTheme(theme, persist = true) {
    currentTheme = theme === "dark" ? "dark" : "light";
    if (currentTheme === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    document.querySelectorAll("[data-theme-btn]").forEach((b) => {
      const active = b.dataset.themeBtn === currentTheme;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (persist) {
      try {
        localStorage.setItem("mechaShark.theme", currentTheme);
      } catch (_) {}
    }
  }
  document.querySelectorAll("[data-theme-btn]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeBtn, true));
  });
  applyTheme(currentTheme, false);

  function syncScrollAffordancePair(wrapEl, scrollEl) {
    if (!wrapEl || !scrollEl) return;
    const hasMoreAbove = scrollEl.scrollTop > 2;
    const hasMoreBelow = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight > 4;
    wrapEl.classList.toggle("has-overflow-top", hasMoreAbove);
    wrapEl.classList.toggle("has-overflow-bottom", hasMoreBelow);
  }

  function updatePanelScrollAffordance() {
    if (document.body.classList.contains("hud-hidden")) return;
    syncScrollAffordancePair(rootScrollWrapEl, rootScrollEl);
    syncScrollAffordancePair(subScrollWrapEl, subScrollEl);
  }
  rootScrollEl?.addEventListener("scroll", () => syncScrollAffordancePair(rootScrollWrapEl, rootScrollEl), { passive: true });
  subScrollEl?.addEventListener("scroll", () => syncScrollAffordancePair(subScrollWrapEl, subScrollEl), { passive: true });

  let bridgeConnected = false;
  let currentStatusDetail = "";
  let currentFpsDisplay = "-- fps";
  let activeNavPage = null;
  let lastLiveBubbleSummary = "";

  const STATE_ORDER = [
    "idle", "drowsy", "sleeping",
    "thinking", "working", "waiting",
    "responding", "done", "error",
  ].filter((k) => Boolean(manifest.states[k]));
  const stateBtnMap = new Map();
  for (const key of STATE_ORDER) {
    const st = manifest.states[key];
    const col = STATUS_COLORS[key] || "var(--status-idle)";
    const btn = document.createElement("button");
    btn.className = "tile-btn" + (key === "idle" ? " active" : "");
    btn.innerHTML = `<span class="status-dot-flat" style="background:${col}"></span><span class="tile-label">${st.label}</span>`;
    btn.addEventListener("click", () => {
      sfx.unlock();
      applyState(key, "", "", true);
    });
    stateButtonsEl.appendChild(btn);
    stateBtnMap.set(key, btn);
  }

  const secCharacterEl = document.getElementById("secCharacter");
  const suitSmoothGroupEl = document.getElementById("suitSmoothGroup");
  const suitPatternGroupEl = document.getElementById("suitPatternGroup");
  const charBtnMap = new Map();
  let allExternalSkins = [];
  let isSwitchingCharacter = false;

  function syncCharacterFeatureUi(restoreDestruction = false) {
    const showSuit = engine.features?.suitFinish !== false;
    if (suitSmoothGroupEl) suitSmoothGroupEl.style.display = showSuit ? "" : "none";
    if (suitPatternGroupEl) suitPatternGroupEl.style.display = showSuit ? "" : "none";
    const showDestruction = DESTRUCTION_FEATURE_ENABLED && Boolean(destruction.isSupported?.());
    const navRowDestr = document.getElementById("navRowDestruction");
    const pageDestr = document.getElementById("pageDestruction");
    const barDestr = document.getElementById("destructionBar");
    if (navRowDestr) navRowDestr.style.display = showDestruction ? "" : "none";
    if (pageDestr) pageDestr.style.display = showDestruction ? "" : "none";
    if (!showDestruction && activeNavPage === "destruction") hooks.closeNavPage();
    if (barDestr) barDestr.style.display = showDestruction ? "" : "none";
    if (navSumAppearanceEl) {
      const curEntry = characterList.find((c) => c.id === currentCharId);
      navSumAppearanceEl.textContent = curEntry?.label || formatDisplayName(currentCharId);
    }
    if (restoreDestruction && showDestruction && !destruction.enabled) {
      let savedDestrOn = false;
      try {
        savedDestrOn = localStorage.getItem("mechaShark.destructionEnabled") === "1";
      } catch (_) {}
      if (savedDestrOn) {
        const prevCueReady = armCueReady;
        armCueReady = false;
        destruction.setEnabled(true);
        syncDestructionUi();
        armCueReady = prevCueReady;
        return;
      }
    }
    syncDestructionUi();
  }
  syncCharacterFeatureUi(false);

  function renderCharacterButtons() {
    if (!secCharacterEl || !characterButtonsEl || !characterSelectEl) return;
    if (characterList.length <= 1) {
      secCharacterEl.style.display = "none";
      return;
    }
    secCharacterEl.style.display = "";
    characterButtonsEl.innerHTML = "";
    characterSelectEl.innerHTML = "";
    charBtnMap.clear();
    if (characterList.length <= 3) {
      characterButtonsEl.style.display = "grid";
      characterSelectEl.style.display = "none";
      for (const ch of characterList) {
        const btn = document.createElement("button");
        btn.className = "seg-btn" + (ch.id === currentCharId ? " active" : "");
        btn.textContent = ch.label || formatDisplayName(ch.id);
        btn.addEventListener("click", () => {
          sfx.unlock();
          applyCharacter(ch.id, true);
        });
        characterButtonsEl.appendChild(btn);
        charBtnMap.set(ch.id, btn);
      }
    } else {
      characterButtonsEl.style.display = "none";
      characterSelectEl.style.display = "block";
      for (const ch of characterList) {
        const opt = document.createElement("option");
        opt.value = ch.id;
        opt.textContent = ch.label || formatDisplayName(ch.id);
        opt.selected = ch.id === currentCharId;
        characterSelectEl.appendChild(opt);
      }
    }
  }
  characterSelectEl?.addEventListener("change", () => {
    sfx.unlock();
    applyCharacter(characterSelectEl.value, true);
  });
  renderCharacterButtons();

  const savedVariantsByChar = new Map();

  function readSavedVariant(charId = currentCharId) {
    if (charId && savedVariantsByChar.has(charId)) {
      return savedVariantsByChar.get(charId);
    }
    try {
      if (charId) {
        const perChar = localStorage.getItem(`mechaShark.variant.${charId}`);
        if (perChar) {
          savedVariantsByChar.set(charId, perChar);
          return perChar;
        }
      }
      if (!charId || charId === "mecha_shark") {
        const legacy = localStorage.getItem("mecha_shark_variant");
        if (legacy) {
          savedVariantsByChar.set("mecha_shark", legacy);
          return legacy;
        }
      }
    } catch (_) {}
    return null;
  }

  function writeSavedVariant(charId, variantId) {
    if (!charId || !variantId) return;
    savedVariantsByChar.set(charId, variantId);
    try {
      localStorage.setItem(`mechaShark.variant.${charId}`, variantId);
      if (charId === "mecha_shark") {
        localStorage.setItem("mecha_shark_variant", variantId);
      }
    } catch (_) {}
  }

  let pendingCharSwitch = null;
  async function applyCharacter(charId, persistBackend = true, persistLocal = true) {
    const target = characterList.find((c) => c.id === charId);
    if (!target) return { ok: false, character: currentCharId };
    if (isSwitchingCharacter) {
      pendingCharSwitch = { charId: target.id, persistBackend, persistLocal };
      return { ok: true, character: currentCharId, queued: true };
    }
    if (target.id === currentCharId) return { ok: true, character: currentCharId };
    isSwitchingCharacter = true;
    bumpRenderActivity();
    const prevCharId = currentCharId;
    const prevEntry = resolveCharEntry(prevCharId);
    const prevVariant = engine.getVariant();
    if (prevVariant) writeSavedVariant(prevCharId, prevVariant);
    const prevState = rig.stateName;
    const prevAudioEnabled = rig.audioReactiveEnabled;
    const prevAudioSens = rig.audioSensitivity;
    const prevOverrides = { ...rig.overrides };
    const prevWorkSec = rig.cumulativeWorkSec;
    const prevIdleSec = rig.idleElapsed;
    const prevCustomView = activeCustomView
      ? { ...activeCustomView }
      : readSavedCustomCameraView(prevCharId);
    if (activeCustomView) saveCustomCameraView(true);
    try {
      const manifestUrl = `../assets/${target.manifest}`;
      const assetsBase =
        target.assetsBase === "./" || !target.assetsBase
          ? "../assets/"
          : `../assets/${target.assetsBase}`;
      manifest = await engine.loadManifest(manifestUrl, assetsBase);
      currentCharId = target.id;

      rig = new MechaSharkRig(engine, manifest, {
        onSfx: (eventName, meta) => sfx.play(eventName, meta),
        onAutoStateChange: (nextState) => syncStateBadgeUi(nextState),
      });
      rig.setDestructionController(destruction);
      rig.audioReactiveEnabled = prevAudioEnabled;
      rig.audioSensitivity = prevAudioSens;
      rig.overrides.physicsStrength = prevOverrides.physicsStrength;
      rig.overrides.eyeGlow = prevOverrides.eyeGlow;
      rig.cumulativeWorkSec = prevWorkSec;
      rig.idleElapsed = prevIdleSec;
      const restoredState = prevState === "drowsy" || prevState === "sleeping" ? "idle" : prevState;
      rig.setState(manifest.states[restoredState] ? restoredState : "idle", { forceEffects: false });

      applyCamera(currentCamPreset || (isTauri ? "upper" : "full"), true, false);
      const restoredView = readSavedCustomCameraView(currentCharId) || prevCustomView;
      if (restoredView) {
        activeCustomView = { ...restoredView };
        engine.setCameraView(restoredView.centerX, restoredView.centerY, restoredView.zoom, true);
      }

      for (const [id, b] of charBtnMap) b.classList.toggle("active", id === currentCharId);
      if (characterSelectEl && characterSelectEl.value !== currentCharId) {
        characterSelectEl.value = currentCharId;
      }
      syncCharacterFeatureUi(true);
      if (hooks.isRetreatPeekStage()) {
        rig.setRetreatPeek(true, retreatEdge);
      }
      const savedTargetVariant = readSavedVariant(currentCharId);
      await syncExternalSkins(allExternalSkins, savedTargetVariant, false);
      syncStateBadgeUi(rig.stateName, currentStatusDetail);
      requestAnimationFrame(updatePanelScrollAffordance);

      if (persistLocal) {
        try {
          localStorage.setItem("mechaShark.character", currentCharId);
        } catch (_) {}
      }
      if (persistBackend && isTauri) {
        tauriInvoke("set_active_character", { charId: currentCharId }).catch(() => {});
      }
      return { ok: true, character: currentCharId };
    } catch (err) {
      console.error("[Character] Switch failed:", err);
      if (engine.layers.length === 0 && prevEntry) {
        try {
          const fbManifestUrl = `../assets/${prevEntry.manifest}`;
          const fbAssetsBase =
            prevEntry.assetsBase === "./" || !prevEntry.assetsBase
              ? "../assets/"
              : `../assets/${prevEntry.assetsBase}`;
          manifest = await engine.loadManifest(fbManifestUrl, fbAssetsBase);
          currentCharId = prevCharId;
          rig = new MechaSharkRig(engine, manifest, {
            onSfx: (eventName, meta) => sfx.play(eventName, meta),
            onAutoStateChange: (nextState) => syncStateBadgeUi(nextState),
          });
          rig.setDestructionController(destruction);
          rig.audioReactiveEnabled = prevAudioEnabled;
          rig.audioSensitivity = prevAudioSens;
          rig.overrides.physicsStrength = prevOverrides.physicsStrength;
          rig.overrides.eyeGlow = prevOverrides.eyeGlow;
          rig.cumulativeWorkSec = prevWorkSec;
          rig.idleElapsed = prevIdleSec;
          rig.setState(manifest.states[prevState] ? prevState : "idle", { forceEffects: false });
          applyCamera(currentCamPreset || (isTauri ? "upper" : "full"), true, false);
          if (prevCustomView) {
            activeCustomView = { ...prevCustomView };
            engine.setCameraView(prevCustomView.centerX, prevCustomView.centerY, prevCustomView.zoom, true);
          }
          await syncExternalSkins(allExternalSkins, prevVariant, false);
        } catch (_) {}
      }
      return { ok: false, character: currentCharId, error: err?.message };
    } finally {
      isSwitchingCharacter = false;
      if (pendingCharSwitch) {
        const next = pendingCharSwitch;
        pendingCharSwitch = null;
        if (next.charId !== currentCharId) {
          applyCharacter(next.charId, next.persistBackend, next.persistLocal);
        }
      }
    }
  }

  const variantBtnMap = new Map();
  function renderVariantButtons() {
    variantButtonsEl.innerHTML = "";
    variantSelectEl.innerHTML = "";
    variantBtnMap.clear();
    const variants = engine.getVariants();
    const entries = Object.entries(variants);
    const cur = engine.getVariant();

    if (entries.length <= 3) {
      variantButtonsEl.style.display = "grid";
      variantSelectEl.style.display = "none";
      for (const [key, spec] of entries) {
        const btn = document.createElement("button");
        btn.className = "seg-btn" + (key === cur ? " active" : "");
        btn.textContent = formatDisplayName(spec.label || key);
        btn.addEventListener("click", () => {
          sfx.unlock();
          applyVariant(key);
        });
        variantButtonsEl.appendChild(btn);
        variantBtnMap.set(key, btn);
      }
    } else {
      variantButtonsEl.style.display = "none";
      variantSelectEl.style.display = "block";
      for (const [key, spec] of entries) {
        const opt = document.createElement("option");
        opt.value = key;
        opt.textContent = formatDisplayName(spec.label || key);
        opt.selected = key === cur;
        variantSelectEl.appendChild(opt);
      }
    }
  }
  variantSelectEl.addEventListener("change", () => {
    sfx.unlock();
    applyVariant(variantSelectEl.value);
  });
  renderVariantButtons();

  let skinOpChain = Promise.resolve();
  let variantApplySeq = 0;

  function applyVariant(key, persist = true, forceReload = false) {
    const mySeq = ++variantApplySeq;
    const run = async () => {
      if (mySeq !== variantApplySeq) {
        return { ok: false, variant: engine.getVariant(), reason: "superseded" };
      }
      let res = await engine.setVariant(key, { forceReload });
      if (mySeq !== variantApplySeq) {
        return { ok: false, variant: engine.getVariant(), reason: "superseded" };
      }
      if (!res.ok && res.reason === "asset_missing" && isTauri) {
        logDiag("skin_retry", `${key}: ${res.error || "unknown"}`);
        try {
          const payload = await tauriInvoke("list_external_skins");
          const freshList = Array.isArray(payload) ? payload : payload?.skins || [];
          allExternalSkins = freshList;
          const scoped = allExternalSkins.filter(
            (s) => (s?.character || "mecha_shark").toLowerCase() === currentCharId
          );
          engine.setExternalVariants(scoped);
          renderVariantButtons();
          if (mySeq !== variantApplySeq) {
            return { ok: false, variant: engine.getVariant(), reason: "superseded" };
          }
          res = await engine.setVariant(key, { forceReload: true });
        } catch (retryErr) {
          logDiag("skin_retry_err", `${key}: ${retryErr?.message || String(retryErr)}`);
        }
      }
      if (mySeq !== variantApplySeq) {
        return { ok: false, variant: engine.getVariant(), reason: "superseded" };
      }
      if (!res.ok) {
        if (res.reason === "asset_missing") {
          logDiag("skin_missing", `${key}: ${res.error || "unknown"}`);
          showBubble(tr().skinMissing, {
            statusStyle: true,
            accentColor: STATUS_COLORS.working,
            durationMs: 3200,
          });
        }
        for (const [k, b] of variantBtnMap) b.classList.toggle("active", k === engine.getVariant());
        if (variantSelectEl.value !== engine.getVariant()) variantSelectEl.value = engine.getVariant();
        return res;
      }
      for (const [k, b] of variantBtnMap) b.classList.toggle("active", k === res.variant);
      if (variantSelectEl.value !== res.variant) variantSelectEl.value = res.variant;
      if (persist) {
        rig.wakeFromSleep({ startle: false, playSfx: false });
        writeSavedVariant(currentCharId, res.variant);
        if (isTauri) {
          tauriInvoke("set_active_skin", { skinId: res.variant }).catch(() => {});
        }
      }
      return res;
    };
    const p = skinOpChain.then(run, run);
    skinOpChain = p.catch(() => {});
    return p;
  }

  function syncExternalSkins(list, activateId = null, persistActivate = false) {
    const run = async () => {
      allExternalSkins = Array.isArray(list) ? list : [];
      const scoped = allExternalSkins.filter(
        (s) => (s?.character || "mecha_shark").toLowerCase() === currentCharId
      );
      engine.setExternalVariants(scoped);
      renderVariantButtons();
      requestAnimationFrame(updatePanelScrollAffordance);
      const current = engine.getVariant();
      const avail = engine.getVariants();
      const mySeq = ++variantApplySeq;
      const targetKey =
        activateId && avail[activateId]
          ? activateId
          : !avail[current]
          ? "standard"
          : current !== "standard"
          ? current
          : null;
      if (!targetKey) return;
      const res = await engine.setVariant(targetKey, { forceReload: false });
      if (mySeq !== variantApplySeq || !res.ok) return;
      for (const [k, b] of variantBtnMap) b.classList.toggle("active", k === res.variant);
      if (variantSelectEl.value !== res.variant) variantSelectEl.value = res.variant;
      if (activateId && res.variant === activateId) {
        writeSavedVariant(currentCharId, res.variant);
        if (persistActivate && isTauri) {
          tauriInvoke("set_active_skin", { skinId: res.variant }).catch(() => {});
        }
      }
    };
    const p = skinOpChain.then(run, run);
    skinOpChain = p.catch(() => {});
    return p;
  }

  document.getElementById("btnReloadSkins").addEventListener("click", async () => {
    if (isTauri) {
      const list = await tauriInvoke("reload_skins", { activate: null }).catch(() => []);
      showBubble(tr().skinsFound((list || []).length), {
        statusStyle: true,
        accentColor: "var(--accent-active)",
        durationMs: 2600,
      });
    } else if (bridgeOrigin) {
      fetch(`${bridgeOrigin}/api/skins`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && syncExternalSkins(d.skins || [], null, false))
        .catch(() => {});
    }
  });

  const btnOpenSkins = document.getElementById("btnOpenSkins");
  if (!isTauri) {
    btnOpenSkins.style.display = "none";
  } else {
    btnOpenSkins.addEventListener("click", () => {
      tauriInvoke("open_skins_folder").catch(() => {});
    });
  }

  const camBtnMap = new Map();
  for (const [key, preset] of Object.entries(manifest.cameraPresets)) {
    const btn = document.createElement("button");
    btn.className = "seg-btn" + (key === "full" ? " active" : "");
    btn.textContent = preset.label;
    btn.addEventListener("click", () => applyCamera(key));
    cameraButtonsEl.appendChild(btn);
    camBtnMap.set(key, btn);
  }

  const btnAgentAgy = document.getElementById("btnAgentAgy");
  const btnAgentCodex = document.getElementById("btnAgentCodex");
  let currentActiveAgent = "antigravity";

  function inferAgentFromPayload(data) {
    if (!data || typeof data !== "object") return null;
    if (data.activeAgent === "antigravity" || data.activeAgent === "codex") {
      return data.activeAgent;
    }
    const src = typeof data.source === "string" ? data.source : "";
    if (src.startsWith("codex:")) return "codex";
    if (src.startsWith("hook:") || src === "watcher" || src.startsWith("uia-")) {
      return "antigravity";
    }
    return null;
  }

  function syncActiveAgentUi(agentId, _stateKey = rig.stateName) {
    if (agentId === "antigravity" || agentId === "codex") {
      currentActiveAgent = agentId;
    }
    for (const btn of [btnAgentAgy, btnAgentCodex]) {
      if (!btn) continue;
      const active = Boolean(currentActiveAgent && btn.dataset.agent === currentActiveAgent);
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
    refreshStateStatusTooltip();
  }

  for (const btn of [btnAgentAgy, btnAgentCodex]) {
    btn?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      syncActiveAgentUi(btn.dataset.agent, rig.stateName);
    });
    btn?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        ev.stopPropagation();
        syncActiveAgentUi(btn.dataset.agent, rig.stateName);
      }
    });
  }

  function refreshStateStatusTooltip() {
    if (!accStateRight) return;
    const modeTxt = bridgeConnected ? "LIVE" : "LOCAL";
    const agentTag =
      currentActiveAgent === "codex"
        ? "Codex"
        : currentActiveAgent === "antigravity"
        ? "Agy"
        : "";
    const parts = [];
    if (agentTag) parts.push(agentTag);
    if (currentStatusDetail) parts.push(currentStatusDetail);
    parts.push(modeTxt);
    parts.push(currentFpsDisplay);
    accStateRight.title = parts.join(" · ");
  }

  function syncStateBadgeUi(key, detail = "") {
    if (!manifest.states[key]) return;
    for (const [k, b] of stateBtnMap) b.classList.toggle("active", k === key);
    const col = STATUS_COLORS[key] || "var(--status-idle)";
    const lbl = tr().states[key] || manifest.states[key].label || key;
    accStateDot.style.background = col;
    accStateLabel.textContent = lbl;
    currentStatusDetail = detail || "";
    syncActiveAgentUi(currentActiveAgent, key);
    hooks.updateEdgeRetreatBarUi();
  }

  function applyLanguage(lang, persistBackend = true, persistLocal = true) {
    currentLang = lang === "ko" ? "ko" : "en";
    const dict = tr();
    document.documentElement.lang = currentLang;
    document.querySelectorAll("[data-lang]").forEach((b) => {
      b.classList.toggle("active", b.dataset.lang === currentLang);
    });
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const val = dict[el.dataset.i18n];
      if (typeof val === "string") el.textContent = val;
    });
    const bannerText = document.getElementById("moveBannerText");
    if (bannerText) bannerText.textContent = dict.moveBanner;
    if (btnThemeLight && dict.tipThemeLight) btnThemeLight.title = dict.tipThemeLight;
    if (btnThemeDark && dict.tipThemeDark) btnThemeDark.title = dict.tipThemeDark;
    if (btnAgentAgy && dict.tipAgentAgy) btnAgentAgy.title = dict.tipAgentAgy;
    if (btnAgentCodex && dict.tipAgentCodex) btnAgentCodex.title = dict.tipAgentCodex;
    const tipMap = [
      ["hudToggle", "tipHudToggle"],
      ["btnMuteToggle", "tipMuteToggle"],
      ["swAlertsOnly", "tipAlertsOnly"],
      ["btnUnlockMove", "tipUnlockMove"],
      ["btnReloadSkins", "tipReloadSkins"],
      ["btnOpenSkins", "tipOpenSkins"],
      ["btnResetView", "tipResetView"],
      ["swDestructionMode", "tipDestructionMode"],
      ["swAutoGuard", "tipAutoGuard"],
      ["btnRepairAll", "tipRepairAll"],
      ["swAmbientRim", "tipAmbientRim"],
      ["swAudioReactive", "tipAudioReactive"],
      ["btnQuitApp", "tipQuitApp"],
      ["moveBanner", "tipMoveBanner"],
      ["swAgyHook", "tipAgyHook"],
      ["swCodexHook", "tipCodexHook"],
      ["swAllDesktops", "tipAllDesktops"],
      ["swAutostart", "tipAutostart"],
      ["swAutoFullscreen", "tipAutoFullscreen"],
      ["swRetreatPeekAlerts", "tipRetreatPeekAlerts"],
      ["swRetreatHotkey", "tipRetreatHotkey"],
      ["retreatToggle", "tipRetreatToggle"],
      ["edgeRetreatBar", "tipEdgeRetreatBar"],
      ["btnPreviewPeek", "tipPreviewPeek"],
      ["btnNavBack", "btnBack"],
    ];
    for (const [id, key] of tipMap) {
      const el = document.getElementById(id);
      if (el && dict[key]) el.title = dict[key];
    }
    const seHandleEl = document.querySelector('.resize-handle[data-dir="SouthEast"]');
    if (seHandleEl && dict.tipResizeCorner) seHandleEl.title = dict.tipResizeCorner;
    document.querySelectorAll("[data-fps]").forEach((b) => {
      const tipKey = b.dataset.fps === "30" ? "tipFps30" : b.dataset.fps === "120" ? "tipFps120" : "tipFps60";
      if (dict[tipKey]) b.title = dict[tipKey];
    });
    document.querySelectorAll("[data-retreat-auto], [data-retreat-manual]").forEach((b) => {
      const val = b.dataset.retreatAuto || b.dataset.retreatManual;
      const tipKey = val === "peek" ? "tipRetreatStylePeek" : "tipRetreatStyleHide";
      if (dict[tipKey]) b.title = dict[tipKey];
    });
    if (activeNavPage && navSubTitleEl) {
      const titleKeyMap = {
        appearance: "navAppearance",
        destruction: "secDestruction",
        retreat: "navRetreat",
        effects: "navEffects",
        system: "navSystem",
        info: "navInfo",
      };
      const tk = titleKeyMap[activeNavPage];
      if (tk && dict[tk]) navSubTitleEl.textContent = dict[tk];
    }
    hooks.syncRetreatSummaryUi();
    for (const [k, btn] of stateBtnMap) {
      const lbl = btn.querySelector(".tile-label");
      if (lbl && dict.states[k]) lbl.textContent = dict.states[k];
    }
    for (const [k, btn] of camBtnMap) {
      if (dict.cameras[k]) btn.textContent = dict.cameras[k];
    }
    const toolTipMap = {
      hand: dict.toolHand,
      hammer: dict.toolHammer,
      laser: dict.toolLaser,
      railgun: dict.toolRailgun,
      shock: dict.toolShock,
      flamethrower: dict.toolFlamethrower,
      sticky_bomb: dict.toolStickyBomb,
    };
    document.querySelectorAll("[data-dtool]").forEach((b) => {
      const tip = toolTipMap[b.dataset.dtool];
      if (tip) {
        b.title = tip;
        b.setAttribute("aria-label", tip);
      }
    });
    const btnRepairD = document.getElementById("btnFloatRepair");
    if (btnRepairD && dict.tipRepairAll) {
      btnRepairD.title = dict.tipRepairAll;
      btnRepairD.setAttribute("aria-label", dict.tipRepairAll);
    }
    const btnExitD = document.getElementById("btnFloatExitDestruction");
    if (btnExitD && dict.tipExitDestruction) {
      btnExitD.title = dict.tipExitDestruction;
      btnExitD.setAttribute("aria-label", dict.tipExitDestruction);
    }
    const dbarGripEl = document.getElementById("dbarGrip");
    if (dbarGripEl && dict.tipDragDestructionBar) dbarGripEl.title = dict.tipDragDestructionBar;
    syncStateBadgeUi(rig.stateName, currentStatusDetail);
    syncDestructionUi();
    hooks.syncUpdateUi();
    if (persistLocal) {
      try {
        localStorage.setItem("mechaShark.lang", currentLang);
      } catch (_) {}
    }
    if (persistBackend && isTauri) {
      tauriInvoke("set_language", { lang: currentLang }).catch(() => {});
    }
  }
  document.querySelectorAll("[data-lang]").forEach((btn) => {
    btn.addEventListener("click", () => applyLanguage(btn.dataset.lang, true, true));
  });
  applyLanguage(currentLang, false, false);

  const btnCheckUpdate = document.getElementById("btnCheckUpdate");
  const lblCheckUpdate = document.getElementById("lblCheckUpdate");
  const valUpdateVer = document.getElementById("valUpdateVer");
  const iconUpdateCheck = document.getElementById("iconUpdateCheck");
  const iconUpdateAvail = document.getElementById("iconUpdateAvail");

  const DEFAULT_RELEASES_URL = "https://github.com/jetdragon111/agent-companion/releases/latest";
  const updateState = {
    status: "idle",
    currentVersion: manifest.version || "2.1.0",
    latestVersion: null,
    releaseUrl: DEFAULT_RELEASES_URL,
  };
  let updateResetTimer = null;

  function openUpdateReleasePage() {
    const url = updateState.releaseUrl || DEFAULT_RELEASES_URL;
    if (isTauri) {
      tauriInvoke("open_release_page", { url }).catch(() => {});
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  function renderUpdateUi() {
    if (!btnCheckUpdate || !lblCheckUpdate || !valUpdateVer) return;
    const dict = tr();
    const isAvail = updateState.status === "available" && Boolean(updateState.latestVersion);
    btnCheckUpdate.classList.toggle("update-available", isAvail);
    btnCheckUpdate.disabled = updateState.status === "checking";
    if (iconUpdateCheck) iconUpdateCheck.style.display = isAvail ? "none" : "block";
    if (iconUpdateAvail) iconUpdateAvail.style.display = isAvail ? "block" : "none";
    if (navUpdateDotEl) navUpdateDotEl.classList.toggle("visible", isAvail);
    if (navInfoVerEl) navInfoVerEl.textContent = isAvail ? updateState.latestVersion : `v${updateState.currentVersion}`;

    if (isAvail) {
      lblCheckUpdate.textContent = dict.btnUpdateFound;
      valUpdateVer.textContent = updateState.latestVersion;
      btnCheckUpdate.title = dict.tipUpdateOpen;
    } else if (updateState.status === "checking") {
      lblCheckUpdate.textContent = dict.btnCheckingUpdate;
      valUpdateVer.textContent = `v${updateState.currentVersion}`;
      btnCheckUpdate.title = dict.btnCheckingUpdate;
    } else if (updateState.status === "up_to_date") {
      lblCheckUpdate.textContent = dict.btnUpToDate;
      valUpdateVer.textContent = `v${updateState.currentVersion}`;
      btnCheckUpdate.title = dict.btnUpToDate;
    } else if (updateState.status === "error") {
      lblCheckUpdate.textContent = dict.btnUpdateError;
      valUpdateVer.textContent = `v${updateState.currentVersion}`;
      btnCheckUpdate.title = dict.btnUpdateError;
    } else {
      lblCheckUpdate.textContent = dict.btnCheckUpdate;
      valUpdateVer.textContent = `v${updateState.currentVersion}`;
      btnCheckUpdate.title = dict.btnCheckUpdate;
    }
  }

  function applyUpdatePayload(payload, showToast = true) {
    if (!payload || typeof payload !== "object") return;
    if (payload.currentVersion) updateState.currentVersion = payload.currentVersion;
    if (payload.releaseUrl) updateState.releaseUrl = payload.releaseUrl;
    if (payload.latestVersion) updateState.latestVersion = payload.latestVersion;

    if (updateResetTimer) {
      clearTimeout(updateResetTimer);
      updateResetTimer = null;
    }

    if (payload.status === "available" && payload.latestVersion) {
      updateState.status = "available";
      renderUpdateUi();
      if (showToast) {
        const dict = tr();
        pushBubble(dict.toastUpdateFound(payload.latestVersion), {
          updateStyle: true,
          accentColor: "var(--accent-active)",
          title: dict.tipUpdateOpen,
          durationMs: 14000,
          onClick: () => openUpdateReleasePage(),
        });
      }
    } else if (payload.status === "up_to_date") {
      updateState.status = "up_to_date";
      renderUpdateUi();
      updateResetTimer = setTimeout(() => {
        if (updateState.status === "up_to_date") {
          updateState.status = "idle";
          renderUpdateUi();
        }
      }, 3200);
    } else if (payload.status === "error") {
      updateState.status = "error";
      renderUpdateUi();
      updateResetTimer = setTimeout(() => {
        if (updateState.status === "error") {
          updateState.status = "idle";
          renderUpdateUi();
        }
      }, 3200);
    } else {
      updateState.status = "idle";
      renderUpdateUi();
    }
  }

  btnCheckUpdate?.addEventListener("click", async () => {
    if (updateState.status === "available" || !isTauri) {
      openUpdateReleasePage();
      return;
    }
    updateState.status = "checking";
    renderUpdateUi();
    try {
      const res = await tauriInvoke("check_for_updates");
      if (res) {
        if (res.status !== "available") applyUpdatePayload(res, false);
      } else {
        applyUpdatePayload({ status: "error" }, false);
      }
    } catch (_) {
      applyUpdatePayload({ status: "error" }, false);
    }
  });
  hooks.syncUpdateUi = renderUpdateUi;
  renderUpdateUi();

  function applyState(key, detail = "", bubble = "", forceEffects = false, bubbleItems = null) {
    if (!manifest.states[key]) return;
    const changed = rig.stateName !== key || forceEffects;
    const hiddenNow = hooks.isRetreatHiddenStage();
    if (!hiddenNow) bumpRenderActivity(changed);
    rig.setState(key, { forceEffects });
    syncStateBadgeUi(key, detail);
    const col = STATUS_COLORS[key] || "var(--accent-active)";

    const bubbleList =
      Array.isArray(bubbleItems) && bubbleItems.length > 0
        ? bubbleItems
        : bubble
        ? [bubble]
        : key === "waiting"
        ? [tr().waitingDefault]
        : [];

    if (bubbleList.length > 0) {
      lastLiveBubbleSummary = String(bubbleList[bubbleList.length - 1] || "").trim();
    } else if (key === "idle" || key === "drowsy" || key === "sleeping") {
      lastLiveBubbleSummary = "";
    }
    hooks.updateEdgeRetreatBarUi();

    if (hooks.getRetreatStage() !== "visible") {
      hooks.handleRetreatStateUpdate(key, changed || forceEffects, bubbleList, col);
      return;
    }

    if (bubbleList.length > 0) {
      if (key === "waiting") {
        pushBubble(bubbleList[0], { waitingStyle: true, accentColor: col });
      } else {
        showBubbleSequence(bubbleList, {
          statusStyle: key === "working",
          accentColor: key === "responding" ? null : col,
        });
      }
    } else if (
      key === "idle" ||
      key === "drowsy" ||
      key === "sleeping" ||
      key === "thinking" ||
      key === "done"
    ) {
      clearStatusBubbles();
    }
  }

  let currentCamPreset = "full";
  let activeCustomView = null;
  let customViewSaveTimer = null;

  function normalizeCameraView(v) {
    if (
      v &&
      typeof v.centerX === "number" &&
      Number.isFinite(v.centerX) &&
      typeof v.centerY === "number" &&
      Number.isFinite(v.centerY) &&
      typeof v.zoom === "number" &&
      Number.isFinite(v.zoom)
    ) {
      return { centerX: v.centerX, centerY: v.centerY, zoom: v.zoom };
    }
    return null;
  }

  function readSavedCustomCameraView(charId = currentCharId) {
    try {
      if (charId) {
        const perChar = localStorage.getItem(`mechaShark.customView.${charId}`);
        if (perChar) {
          const parsed = normalizeCameraView(JSON.parse(perChar));
          if (parsed) return parsed;
        }
      }
      const shared = localStorage.getItem("mechaShark.customView");
      if (shared) {
        const parsed = normalizeCameraView(JSON.parse(shared));
        if (parsed) return parsed;
      }
    } catch (_) {}
    return null;
  }

  function writeSavedCustomCameraView(view, charId = currentCharId) {
    const v = normalizeCameraView(view);
    if (!v) return;
    const json = JSON.stringify(v);
    try {
      localStorage.setItem("mechaShark.customView", json);
      if (charId) localStorage.setItem(`mechaShark.customView.${charId}`, json);
    } catch (_) {}
  }

  function saveCustomCameraView(immediate = false) {
    activeCustomView = normalizeCameraView(engine.getCameraView());
    if (customViewSaveTimer) {
      clearTimeout(customViewSaveTimer);
      customViewSaveTimer = null;
    }
    if (immediate) {
      writeSavedCustomCameraView(activeCustomView, currentCharId);
      return;
    }
    const snap = activeCustomView;
    const snapChar = currentCharId;
    customViewSaveTimer = setTimeout(() => {
      customViewSaveTimer = null;
      writeSavedCustomCameraView(snap, snapChar);
    }, 160);
  }

  function clearCustomCameraView(charId = currentCharId) {
    activeCustomView = null;
    if (customViewSaveTimer) {
      clearTimeout(customViewSaveTimer);
      customViewSaveTimer = null;
    }
    try {
      localStorage.removeItem("mechaShark.customView");
      if (charId) localStorage.removeItem(`mechaShark.customView.${charId}`);
    } catch (_) {}
  }

  function applyCamera(key, immediate = false, clearCustom = true) {
    if (!manifest.cameraPresets[key]) return;
    bumpRenderActivity(!immediate);
    if (!immediate) rig.wakeFromSleep({ startle: false, playSfx: false });
    currentCamPreset = key;
    engine.setCameraPreset(key, immediate);
    if (clearCustom) clearCustomCameraView();
    for (const [k, b] of camBtnMap) b.classList.toggle("active", k === key);
    try {
      localStorage.setItem("mecha_shark_camera", key);
    } catch (_) {}
  }

  const btnResetView = document.getElementById("btnResetView");
  const btnUnlockMove = document.getElementById("btnUnlockMove");
  if (!isTauri && btnUnlockMove) btnUnlockMove.style.display = "none";
  btnResetView?.addEventListener("click", () => {
    applyCamera(currentCamPreset || (isTauri ? "upper" : "full"));
  });

  function applyBackdrop(mode) {
    document.documentElement.classList.toggle("transparent-mode", mode === "transparent");
    document.body.classList.toggle("transparent-mode", mode === "transparent");
  }

  function syncHudViewportLayout() {
    const hudVisible = !document.body.classList.contains("hud-hidden");
    const useBottomSheet = hudVisible && window.innerWidth <= 680;
    engine.setHudBottomInset(useBottomSheet ? 0.50 : 0.0);
    bubbles.clampToViewport();
  }

  const controlPanelRootEl = document.getElementById("controlPanel");
  if (controlPanelRootEl) {
    controlPanelRootEl.inert = document.body.classList.contains("hud-hidden");
  }

  const NAV_TITLE_KEYS = {
    appearance: "navAppearance",
    destruction: "secDestruction",
    retreat: "navRetreat",
    effects: "navEffects",
    system: "navSystem",
    info: "navInfo",
  };
  const navPageEls = Array.from(document.querySelectorAll(".nav-page"));

  hooks.openNavPage = (pageId) => {
    const target = navPageEls.find((p) => p.dataset.page === pageId);
    if (!target || target.style.display === "none") return;
    activeNavPage = pageId;
    for (const p of navPageEls) p.classList.toggle("active", p === target);
    if (navSubTitleEl) {
      const tk = NAV_TITLE_KEYS[pageId];
      navSubTitleEl.textContent = (tk && tr()[tk]) || pageId;
    }
    if (subScrollEl) subScrollEl.scrollTop = 0;
    controlPanelRootEl?.classList.add("in-subpage");
    if (navRootLayerEl) navRootLayerEl.inert = true;
    if (navSubLayerEl) navSubLayerEl.inert = false;
    if (pageId === "retreat" || pageId === "system") hooks.refreshSystemToggles();
    hooks.syncIntegrityPolling();
    requestAnimationFrame(updatePanelScrollAffordance);
  };

  hooks.closeNavPage = () => {
    if (!activeNavPage) return;
    activeNavPage = null;
    controlPanelRootEl?.classList.remove("in-subpage");
    if (navRootLayerEl) navRootLayerEl.inert = false;
    if (navSubLayerEl) navSubLayerEl.inert = true;
    hooks.syncIntegrityPolling();
    requestAnimationFrame(updatePanelScrollAffordance);
  };

  document.querySelectorAll("[data-nav]").forEach((row) => {
    row.addEventListener("click", () => {
      if (row.dataset.nav) hooks.openNavPage(row.dataset.nav);
    });
  });
  btnNavBackEl?.addEventListener("click", () => hooks.closeNavPage());

  document.getElementById("secVisualTune")?.addEventListener("toggle", () => {
    requestAnimationFrame(updatePanelScrollAffordance);
  });

  function toggleHudVisibility() {
    if (hooks.getRetreatStage() !== "visible") {
      hooks.restoreFromRetreat("hud_open");
    }
    bumpRenderActivity(true);
    const hidden = document.body.classList.toggle("hud-hidden");
    if (controlPanelRootEl) controlPanelRootEl.inert = hidden;
    if (hidden) hooks.closeNavPage();
    hooks.invalidateUiRects();
    syncHudViewportLayout();
    hooks.syncIntegrityPolling();
    if (!hidden) {
      if (fpsLabel) fpsLabel.textContent = currentFpsDisplay;
      if (fpsLabelSub) fpsLabelSub.textContent = currentFpsDisplay;
      refreshStateStatusTooltip();
      hooks.syncPeekPreviewBtnUi();
      hooks.refreshSystemToggles();
      requestAnimationFrame(updatePanelScrollAffordance);
    }
  }
  const hudToggleBtn = document.getElementById("hudToggle");
  hudToggleBtn?.addEventListener("pointerenter", () => bumpRenderActivity(true), { passive: true });
  hudToggleBtn?.addEventListener("pointerdown", () => bumpRenderActivity(true), { passive: true });
  hudToggleBtn?.addEventListener("click", toggleHudVisibility);
  if (controlPanelRootEl) {
    controlPanelRootEl.addEventListener("pointerdown", () => bumpRenderActivity(false), { passive: true });
    controlPanelRootEl.addEventListener("input", () => bumpRenderActivity(true), { passive: true });
  }

  const bindOverride = (slId, valId, prop, fmt = (v) => v.toFixed(2)) => {
    const sl = document.getElementById(slId);
    const lb = document.getElementById(valId);
    if (!sl || !lb) return;
    paintSliderTrack(sl);
    sl.addEventListener("input", () => {
      const v = parseFloat(sl.value);
      rig.wakeFromSleep({ startle: false, playSfx: false });
      rig.overrides[prop] = v;
      lb.textContent = fmt(v);
      paintSliderTrack(sl);
    });
  };
  bindOverride("slPhys", "valPhys", "physicsStrength");
  bindOverride("slGlow", "valGlow", "eyeGlow");

  const slSuitSmooth = document.getElementById("slSuitSmooth");
  const valSuitSmooth = document.getElementById("valSuitSmooth");
  const slSuitPattern = document.getElementById("slSuitPattern");
  const valSuitPattern = document.getElementById("valSuitPattern");

  function applySuitFinish(smoothVal, patternVal, persist = true) {
    const sm = Math.max(0, Math.min(1, Number(smoothVal)));
    const pt = Math.max(0, Math.min(1, Number(patternVal)));
    engine.suitSmooth = Number.isNaN(sm) ? DEFAULT_SUIT_SMOOTH : sm;
    engine.suitPattern = Number.isNaN(pt) ? DEFAULT_SUIT_PATTERN : pt;
    if (slSuitSmooth) {
      slSuitSmooth.value = engine.suitSmooth;
      paintSliderTrack(slSuitSmooth);
    }
    if (valSuitSmooth) valSuitSmooth.textContent = `${Math.round(engine.suitSmooth * 100)}%`;
    if (slSuitPattern) {
      slSuitPattern.value = engine.suitPattern;
      paintSliderTrack(slSuitPattern);
    }
    if (valSuitPattern) valSuitPattern.textContent = `${Math.round(engine.suitPattern * 100)}%`;
    if (persist) {
      try {
        localStorage.setItem("mechaShark.suitSmooth", String(engine.suitSmooth));
        localStorage.setItem("mechaShark.suitPattern", String(engine.suitPattern));
      } catch (_) {}
    }
  }
  applySuitFinish(engine.suitSmooth, engine.suitPattern, false);

  slSuitSmooth?.addEventListener("input", () => {
    applySuitFinish(parseFloat(slSuitSmooth.value), engine.suitPattern, true);
  });
  slSuitPattern?.addEventListener("input", () => {
    applySuitFinish(engine.suitSmooth, parseFloat(slSuitPattern.value), true);
  });

  document.getElementById("btnVisualReset")?.addEventListener("click", () => {
    rig.overrides.physicsStrength = 1.0;
    rig.overrides.eyeGlow = 1.0;
    applySuitFinish(DEFAULT_SUIT_SMOOTH, DEFAULT_SUIT_PATTERN, true);
    for (const [slId, valId, defVal, label] of [
      ["slPhys", "valPhys", 1, "1.00"],
      ["slGlow", "valGlow", 1, "1.00"],
    ]) {
      const sl = document.getElementById(slId);
      const lb = document.getElementById(valId);
      if (sl) {
        sl.value = defVal;
        paintSliderTrack(sl);
      }
      if (lb) lb.textContent = label;
    }
  });

  // Unified Audio Block
  const audioRowEl = document.getElementById("audioRow");
  const btnMuteToggle = document.getElementById("btnMuteToggle");
  const iconSpeakerOn = document.getElementById("iconSpeakerOn");
  const iconSpeakerMuted = document.getElementById("iconSpeakerMuted");
  const slSfxVol = document.getElementById("slSfxVol");
  const valSfxVol = document.getElementById("valSfxVol");
  const swAlertsOnly = document.getElementById("swAlertsOnly");

  let lastActiveSfxMode = sfx.mode === "mute" ? "alerts" : sfx.mode;
  let lastNonZeroVolume = sfx.volume > 0.005 ? sfx.volume : 0.55;

  function syncSfxUi() {
    if (sfx.mode !== "mute") lastActiveSfxMode = sfx.mode;
    if (sfx.volume > 0.005) lastNonZeroVolume = sfx.volume;
    const isMuted = sfx.mode === "mute" || sfx.volume <= 0.005;
    const alertsOnly = (sfx.mode === "mute" ? lastActiveSfxMode : sfx.mode) === "alerts";

    audioRowEl.classList.toggle("muted", isMuted);
    btnMuteToggle.classList.toggle("muted", isMuted);
    iconSpeakerOn.style.display = isMuted ? "none" : "block";
    iconSpeakerMuted.style.display = isMuted ? "block" : "none";
    slSfxVol.value = sfx.volume;
    valSfxVol.textContent = `${Math.round(sfx.volume * 100)}%`;
    paintSliderTrack(slSfxVol);
    swAlertsOnly.setAttribute("aria-checked", alertsOnly ? "true" : "false");
    swAlertsOnly.classList.toggle("dimmed", isMuted);
  }
  syncSfxUi();

  btnMuteToggle.addEventListener("click", () => {
    sfx.unlock();
    const isMuted = sfx.mode === "mute" || sfx.volume <= 0.005;
    if (isMuted) {
      sfx.setMode(lastActiveSfxMode === "all" ? "all" : "alerts");
      if (sfx.volume <= 0.005) sfx.setVolume(Math.max(0.25, lastNonZeroVolume));
    } else {
      lastActiveSfxMode = sfx.mode;
      if (sfx.volume > 0.005) lastNonZeroVolume = sfx.volume;
      sfx.setMode("mute");
    }
    syncSfxUi();
  });

  slSfxVol.addEventListener("input", () => {
    sfx.unlock();
    const v = parseFloat(slSfxVol.value);
    sfx.setVolume(v);
    if (v > 0.005) {
      lastNonZeroVolume = v;
      if (sfx.mode === "mute") sfx.setMode(lastActiveSfxMode === "all" ? "all" : "alerts");
    }
    syncSfxUi();
  });

  swAlertsOnly.addEventListener("click", () => {
    sfx.unlock();
    const curAlerts = (sfx.mode === "mute" ? lastActiveSfxMode : sfx.mode) === "alerts";
    const nextMode = curAlerts ? "all" : "alerts";
    lastActiveSfxMode = nextMode;
    sfx.setMode(nextMode);
    if (sfx.volume <= 0.005) sfx.setVolume(Math.max(0.25, lastNonZeroVolume));
    syncSfxUi();
  });

  const btnPreviewPeek = document.getElementById("btnPreviewPeek");
  hooks.syncPeekPreviewBtnUi = () => {
    btnPreviewPeek?.classList.toggle("active", hooks.isRetreatPeekStage());
  };
  btnPreviewPeek?.addEventListener("click", () => {
    sfx.unlock();
    hooks.togglePeekTest();
  });

  // Destruction Mode Controls
  const swDestructionMode = document.getElementById("swDestructionMode");
  const swAutoGuard = document.getElementById("swAutoGuard");
  const destructionStatusDot = document.getElementById("destructionStatusDot");
  const destructionStatusLabel = document.getElementById("destructionStatusLabel");
  const destructionControlsWrap = document.getElementById("destructionControlsWrap");
  const destructionHudTools = document.getElementById("destructionHudTools");
  const btnDestructionWeaponMode = document.getElementById("btnDestructionWeaponMode");
  const integrityOuterVal = document.getElementById("integrityOuterVal");
  const integrityOuterFill = document.getElementById("integrityOuterFill");
  const integrityInnerVal = document.getElementById("integrityInnerVal");
  const integrityInnerFill = document.getElementById("integrityInnerFill");
  const btnRepairAll = document.getElementById("btnRepairAll");
  const btnFloatRepair = document.getElementById("btnFloatRepair");
  const btnFloatExitDestruction = document.getElementById("btnFloatExitDestruction");
  const destructionBarRoot = document.getElementById("destructionBar");
  const dbarGripBtn = document.getElementById("dbarGrip");
  const dbarCollapseBtn = document.getElementById("dbarCollapse");
  const destructArmToastEl = document.getElementById("destructArmToast");
  const allDtoolBtns = Array.from(document.querySelectorAll("[data-dtool]"));

  const DBAR_POS_KEY = "mechaShark.destructionBarPos";
  const DBAR_COLLAPSE_KEY = "mechaShark.destructionBarCollapsed";
  let draggingDestructionBar = false;
  let dbarCustomPos = null;
  let dbarCollapsed = false;
  let dbarDragPointerId = null;
  let dbarDragOffX = 0;
  let dbarDragOffY = 0;
  let dbarDragW = 44;
  let dbarDragH = 360;
  let lastWeaponTool = "hammer";
  let prevDestructionOn = false;
  let armToastTimer = null;
  let armClassTimer = null;
  const integrityScratch = { outer: 1, inner: 1 };
  let integrityTimer = null;

  function getShortToolName(toolId) {
    const dict = tr();
    const map = {
      hand: dict.toolShortHand,
      hammer: dict.toolShortHammer,
      laser: dict.toolShortLaser,
      railgun: dict.toolShortRailgun,
      shock: dict.toolShortShock,
      flamethrower: dict.toolShortFlamethrower,
      sticky_bomb: dict.toolShortStickyBomb,
    };
    return map[toolId] || toolId;
  }

  function syncCollapseUi() {
    if (!destructionBarRoot) return;
    destructionBarRoot.classList.toggle("collapsed", dbarCollapsed);
    if (dbarCollapseBtn) {
      const dict = tr();
      const tip = dbarCollapsed ? dict.tipExpandBar : dict.tipCollapseBar;
      dbarCollapseBtn.setAttribute("aria-expanded", dbarCollapsed ? "false" : "true");
      if (tip) {
        dbarCollapseBtn.title = tip;
        dbarCollapseBtn.setAttribute("aria-label", tip);
      }
    }
  }

  function setDestructionBarCollapsed(next, persist = true) {
    dbarCollapsed = !!next;
    syncCollapseUi();
    if (persist) {
      try { localStorage.setItem(DBAR_COLLAPSE_KEY, dbarCollapsed ? "1" : "0"); } catch (_) {}
    }
    if (dbarCustomPos) {
      requestAnimationFrame(() => applyDestructionBarPos(dbarCustomPos, false, true));
    } else {
      hooks.invalidateUiRects();
    }
  }

  try {
    dbarCollapsed = localStorage.getItem(DBAR_COLLAPSE_KEY) === "1";
  } catch (_) {}
  syncCollapseUi();

  function applyDestructionBarPos(pos, persist = false, measure = true) {
    if (!destructionBarRoot) return;
    if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number") {
      dbarCustomPos = null;
      destructionBarRoot.classList.remove("custom-pos", "horizontal");
      destructionBarRoot.style.transform = "";
      if (persist) {
        try { localStorage.removeItem(DBAR_POS_KEY); } catch (_) {}
      }
      hooks.invalidateUiRects();
      return;
    }
    const orient = pos.orient === "h" ? "h" : "v";
    destructionBarRoot.classList.add("custom-pos");
    destructionBarRoot.classList.toggle("horizontal", orient === "h");
    if (measure) {
      const rect = destructionBarRoot.getBoundingClientRect();
      dbarDragW = rect.width > 0 ? rect.width : orient === "h" ? 360 : 44;
      dbarDragH = rect.height > 0 ? rect.height : orient === "h" ? 44 : 360;
    }
    const maxX = Math.max(8, window.innerWidth - dbarDragW - 8);
    const maxY = Math.max(8, window.innerHeight - dbarDragH - 8);
    const cx = Math.max(8, Math.min(maxX, Math.round(pos.x)));
    const cy = Math.max(8, Math.min(maxY, Math.round(pos.y)));
    dbarCustomPos = { x: cx, y: cy, orient };
    destructionBarRoot.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
    if (persist) {
      try { localStorage.setItem(DBAR_POS_KEY, JSON.stringify(dbarCustomPos)); } catch (_) {}
    }
    if (!draggingDestructionBar) hooks.invalidateUiRects();
  }

  try {
    const rawPos = localStorage.getItem(DBAR_POS_KEY);
    if (rawPos) {
      const parsed = JSON.parse(rawPos);
      if (typeof parsed?.x === "number" && typeof parsed?.y === "number") {
        dbarCustomPos = { x: parsed.x, y: parsed.y, orient: parsed.orient === "h" ? "h" : "v" };
      }
    }
  } catch (_) {}

  const DBAR_EDGE_SNAP_PX = 20;

  function startDestructionBarDrag(ev) {
    if (ev.button !== 0 || !destructionBarRoot) return;
    if (ev.target.closest("button") && !ev.target.closest("#dbarGrip")) return;
    ev.preventDefault();
    ev.stopPropagation();
    const rect = destructionBarRoot.getBoundingClientRect();
    dbarDragPointerId = ev.pointerId;
    dbarDragW = rect.width > 0 ? rect.width : 44;
    dbarDragH = rect.height > 0 ? rect.height : 360;
    dbarDragOffX = ev.clientX - rect.left;
    dbarDragOffY = ev.clientY - rect.top;
    draggingDestructionBar = true;
    destructionBarRoot.classList.add("dragging");
    destruction.updateThreatPointer(0, 0, false);
    try { destructionBarRoot.setPointerCapture(ev.pointerId); } catch (_) {}
    bumpRenderActivity();
  }

  function moveDestructionBarDrag(ev) {
    if (!draggingDestructionBar || ev.pointerId !== dbarDragPointerId) return;
    ev.preventDefault();
    const curOrient = dbarCustomPos?.orient || (destructionBarRoot.classList.contains("horizontal") ? "h" : "v");
    const W = window.innerWidth;
    const H = window.innerHeight;
    const px = ev.clientX;
    const py = ev.clientY;
    const dTop = Math.max(0, py);
    const dBottom = Math.max(0, H - py);
    const dLeft = Math.max(0, px);
    const dRight = Math.max(0, W - px);
    const minH = Math.min(dTop, dBottom);
    const minV = Math.min(dLeft, dRight);

    let nextOrient = curOrient;
    if (curOrient === "v" && minH <= DBAR_EDGE_SNAP_PX && minH + 4 < minV) {
      nextOrient = "h";
    } else if (curOrient === "h" && minV <= DBAR_EDGE_SNAP_PX && minV + 4 < minH) {
      nextOrient = "v";
    }

    if (nextOrient !== curOrient) {
      destructionBarRoot.classList.add("custom-pos");
      destructionBarRoot.classList.toggle("horizontal", nextOrient === "h");
      const newRect = destructionBarRoot.getBoundingClientRect();
      dbarDragW = newRect.width > 0 ? newRect.width : nextOrient === "h" ? 360 : 44;
      dbarDragH = newRect.height > 0 ? newRect.height : nextOrient === "h" ? 44 : 360;
      const nx = nextOrient === "h" ? px - dbarDragW * 0.5 : dLeft <= dRight ? 8 : W - dbarDragW - 8;
      const ny = nextOrient === "h" ? (dTop <= dBottom ? 8 : H - dbarDragH - 8) : py - dbarDragH * 0.5;
      applyDestructionBarPos({ x: nx, y: ny, orient: nextOrient }, false, false);
      if (dbarCustomPos) {
        dbarDragOffX = Math.max(8, Math.min(dbarDragW - 8, px - dbarCustomPos.x));
        dbarDragOffY = Math.max(8, Math.min(dbarDragH - 8, py - dbarCustomPos.y));
      }
      return;
    }

    applyDestructionBarPos({ x: px - dbarDragOffX, y: py - dbarDragOffY, orient: curOrient }, false, false);
  }

  function endDestructionBarDrag(ev) {
    if (!draggingDestructionBar || (ev && ev.pointerId !== dbarDragPointerId)) return;
    draggingDestructionBar = false;
    dbarDragPointerId = null;
    destructionBarRoot?.classList.remove("dragging");
    if (dbarCustomPos && destructionBarRoot) {
      applyDestructionBarPos(dbarCustomPos, true, true);
    }
    hooks.invalidateUiRects();
  }

  destructionBarRoot?.addEventListener("pointerdown", startDestructionBarDrag);
  destructionBarRoot?.addEventListener("pointermove", moveDestructionBarDrag);
  destructionBarRoot?.addEventListener("pointerup", endDestructionBarDrag);
  destructionBarRoot?.addEventListener("pointercancel", endDestructionBarDrag);
  dbarGripBtn?.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    applyDestructionBarPos(null, true);
  });
  dbarCollapseBtn?.addEventListener("click", () => {
    setDestructionBarCollapsed(!dbarCollapsed, true);
    bumpRenderActivity();
  });

  function triggerDestructionArmCue() {
    if (armToastTimer) { clearTimeout(armToastTimer); armToastTimer = null; }
    if (armClassTimer) { clearTimeout(armClassTimer); armClassTimer = null; }
    document.body.classList.remove("destruct-arming");
    void document.body.offsetWidth;
    document.body.classList.add("destruct-arming");
    if (destructArmToastEl) {
      destructArmToastEl.textContent = tr().toastDestructionOn || "Destruction Mode ON";
      destructArmToastEl.classList.add("show");
    }
    armToastTimer = setTimeout(() => {
      armToastTimer = null;
      destructArmToastEl?.classList.remove("show");
    }, 1800);
    armClassTimer = setTimeout(() => {
      armClassTimer = null;
      document.body.classList.remove("destruct-arming");
    }, 2300);
    bumpRenderActivity();
  }

  function refreshIntegrityUi() {
    if (!destruction.getIntegritySummary) return;
    const res = destruction.getIntegritySummary(integrityScratch);
    const outerRatio = Math.max(0, Math.min(1, res?.outer ?? 1));
    const innerRatio = Math.max(0, Math.min(1, res?.inner ?? 1));
    if (integrityOuterVal) integrityOuterVal.textContent = `${Math.round(outerRatio * 100)}%`;
    if (integrityOuterFill) integrityOuterFill.style.transform = `scaleX(${outerRatio.toFixed(4)})`;
    if (integrityInnerVal) integrityInnerVal.textContent = `${Math.round(innerRatio * 100)}%`;
    if (integrityInnerFill) integrityInnerFill.style.transform = `scaleX(${innerRatio.toFixed(4)})`;
  }

  hooks.syncIntegrityPolling = () => {
    const shouldPoll = Boolean(
      destruction.enabled &&
      !document.body.classList.contains("hud-hidden") &&
      activeNavPage === "destruction"
    );
    if (shouldPoll) {
      refreshIntegrityUi();
      if (!integrityTimer) integrityTimer = setInterval(refreshIntegrityUi, 400);
    } else if (integrityTimer) {
      clearInterval(integrityTimer);
      integrityTimer = null;
    }
  };

  syncDestructionUi = () => {
    const on = destruction.enabled;
    const handMode = on && Boolean(destruction.isHandTool?.());
    if (destruction.tool && destruction.tool !== "hand") {
      lastWeaponTool = destruction.tool;
    }
    document.body.classList.toggle("destruction-mode", on);
    document.body.classList.toggle("destruction-hand-mode", handMode);
    if (swDestructionMode) swDestructionMode.setAttribute("aria-checked", on ? "true" : "false");
    if (swAutoGuard) swAutoGuard.setAttribute("aria-checked", destruction.autoGuard ? "true" : "false");
    if (destructionStatusDot) destructionStatusDot.classList.toggle("visible", on);
    if (destructionStatusLabel) {
      destructionStatusLabel.textContent = on ? getShortToolName(destruction.tool) : tr().destructionOff || "Off";
      destructionStatusLabel.classList.toggle("is-on", on);
    }
    if (destructionControlsWrap) destructionControlsWrap.classList.toggle("dimmed", !on);
    if (destructionHudTools) destructionHudTools.classList.toggle("dimmed", destruction.tool === "hand");
    if (btnDestructionWeaponMode) {
      const weaponActive = destruction.tool !== "hand";
      btnDestructionWeaponMode.classList.toggle("active", weaponActive);
      btnDestructionWeaponMode.setAttribute("aria-pressed", weaponActive ? "true" : "false");
    }
    for (const b of allDtoolBtns) {
      const active = b.dataset.dtool === destruction.tool;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    }
    syncCollapseUi();
    if (on && !prevDestructionOn && armCueReady) {
      triggerDestructionArmCue();
    }
    prevDestructionOn = on;
    refreshIntegrityUi();
    hooks.syncIntegrityPolling();
    if (on && dbarCustomPos) {
      requestAnimationFrame(() => applyDestructionBarPos(dbarCustomPos, false, true));
    }
    hooks.invalidateUiRects();
  };

  // Single authoritative Destruction Mode boot hydration (after syncDestructionUi is bound)
  if (DESTRUCTION_FEATURE_ENABLED) {
    try {
      if (localStorage.getItem("mechaShark.destructionAutoGuard") === "0") {
        destruction.setAutoGuard(false);
      }
      if (destruction.isSupported?.() && localStorage.getItem("mechaShark.destructionEnabled") === "1") {
        destruction.setEnabled(true);
      }
    } catch (_) {}
  }
  syncDestructionUi();
  armCueReady = true;

  swDestructionMode?.addEventListener("click", () => {
    sfx.unlock();
    destruction.setEnabled(!destruction.enabled);
    if (destruction.enabled) rig.wakeFromSleep({ startle: false, playSfx: false });
    try { localStorage.setItem("mechaShark.destructionEnabled", destruction.enabled ? "1" : "0"); } catch (_) {}
    bumpRenderActivity(true);
  });
  btnFloatExitDestruction?.addEventListener("click", () => {
    destruction.setEnabled(false);
    try { localStorage.setItem("mechaShark.destructionEnabled", "0"); } catch (_) {}
    bumpRenderActivity();
  });
  swAutoGuard?.addEventListener("click", () => {
    destruction.setAutoGuard(!destruction.autoGuard);
    try { localStorage.setItem("mechaShark.destructionAutoGuard", destruction.autoGuard ? "1" : "0"); } catch (_) {}
    bumpRenderActivity();
  });
  btnDestructionWeaponMode?.addEventListener("click", () => {
    sfx.unlock();
    destruction.setTool(lastWeaponTool || "hammer");
    bumpRenderActivity();
  });
  for (const btn of allDtoolBtns) {
    btn.addEventListener("click", () => {
      if (dbarCollapsed && destructionBarRoot?.contains(btn)) {
        setDestructionBarCollapsed(false, true);
        bumpRenderActivity();
        return;
      }
      sfx.unlock();
      if (btn.dataset.dtool) destruction.setTool(btn.dataset.dtool);
      bumpRenderActivity();
    });
  }
  const triggerRepair = () => {
    sfx.unlock();
    rig.wakeFromSleep({ startle: false, playSfx: false });
    destruction.repairAll(true);
    refreshIntegrityUi();
    bumpRenderActivity(true);
  };
  btnRepairAll?.addEventListener("click", triggerRepair);
  btnFloatRepair?.addEventListener("click", triggerRepair);

  // Move / Resize window mode
  let moveUnlocked = false;
  function setMoveUnlocked(on) {
    moveUnlocked = !!on;
    document.body.classList.toggle("move-unlocked", moveUnlocked);
    btnUnlockMove.setAttribute("aria-checked", moveUnlocked ? "true" : "false");
    hooks.syncClickThroughOnMoveToggle(moveUnlocked);
    if (isTauri && moveUnlocked) {
      tauriInvoke("set_click_through", { ignore: false }).catch(() => {});
    }
  }
  btnUnlockMove.addEventListener("click", () => {
    const next = !moveUnlocked;
    setMoveUnlocked(next);
    if (isTauri) tauriInvoke("sync_move_unlocked", { unlocked: next }).catch(() => {});
  });
  moveBannerEl.addEventListener("pointerdown", (e) => {
    if (e.button === 0 && isTauri) {
      rig.wakeFromSleep({ startle: false, playSfx: false });
      tauriInvoke("start_window_drag").catch(() => {});
    }
  });

  const resizeHandles = Array.from(document.querySelectorAll(".resize-handle"));
  for (const handle of resizeHandles) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !isTauri) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = handle.dataset.dir;
      if (dir) tauriInvoke("start_window_resize", { direction: dir }).catch(() => {});
    });
  }

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      engine.updateCanvasRect();
      hooks.invalidateUiRects();
      updatePanelScrollAffordance();
    });
    ro.observe(canvas);
    if (rootScrollEl) ro.observe(rootScrollEl);
    if (subScrollEl) ro.observe(subScrollEl);
  }
  let winSizeTimer = null;
  window.addEventListener("resize", () => {
    engine.updateCanvasRect();
    if (destruction.enabled && dbarCustomPos) {
      applyDestructionBarPos(dbarCustomPos, false, true);
    }
    hooks.invalidateUiRects();
    syncHudViewportLayout();
    updatePanelScrollAffordance();
    if (isTauri) {
      if (winSizeTimer) clearTimeout(winSizeTimer);
      if (performance.now() < suppressWindowSizeSaveUntil) return;
      winSizeTimer = setTimeout(() => {
        winSizeTimer = null;
        if (performance.now() < suppressWindowSizeSaveUntil) return;
        if (window.innerWidth >= 180 && window.innerHeight >= 220) {
          try {
            localStorage.setItem(
              "mechaShark.windowSize",
              JSON.stringify({ w: window.innerWidth, h: window.innerHeight })
            );
          } catch (_) {}
        }
      }, 260);
    }
  });

  let pointerDown = false;
  let dragMode = null;
  let downX = 0;
  let downY = 0;
  let lastX = 0;
  let lastY = 0;
  let downHit = null;
  let petAccumDist = 0;
  let petAccumDx = 0;
  let petAccumDy = 0;
  let hoverCheckPending = false;
  let lastHoverX = 0;
  let lastHoverY = 0;

  window.addEventListener("pointermove", (e) => {
    const rect = engine._getCanvasRect();
    if (!isTauri && retreatStage === "visible") {
      const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
      if (rig.setPointerNormalized(nx, ny)) bumpRenderActivity(true);
    }

    if (!pointerDown && e.target === canvas) {
      lastHoverX = e.clientX;
      lastHoverY = e.clientY;
      if (retreatStage === "visible" && destruction.enabled && !destruction.isHandTool?.() && !moveUnlocked) {
        const cPt = engine.screenToCanvas(e.clientX, e.clientY);
        destruction.updateThreatPointer(cPt.x, cPt.y, true);
        if (destruction.threat.visionActive) {
          rig.wakeFromSleep({ startle: true, playSfx: true, onlyIfDrowsy: true });
        }
        bumpRenderActivity(true);
      } else if (retreatStage !== "visible" && destruction.enabled) {
        destruction.updateThreatPointer(0, 0, false);
      }
      if (!hoverCheckPending) {
        hoverCheckPending = true;
        requestAnimationFrame(() => {
          hoverCheckPending = false;
          if (pointerDown) return;
          const hover = engine.isOpaqueAt(lastHoverX, lastHoverY, 24);
          canvas.classList.toggle("hover-character", hover);
          if (hooks.isRetreatPeekStage()) {
            setPeekRestoreHover(hover);
          } else if (hover && retreatStage === "visible") {
            bumpRenderActivity();
          }
        });
      }
    } else if (!pointerDown && destruction.enabled && e.target !== canvas) {
      destruction.updateThreatPointer(0, 0, false);
    }

    if (!pointerDown) return;
    bumpRenderActivity(true);

    const dxPx = e.clientX - lastX;
    const dyPx = e.clientY - lastY;
    const totalMove = Math.hypot(e.clientX - downX, e.clientY - downY);

    if (dragMode === "destroy") {
      const cPt = engine.screenToCanvas(e.clientX, e.clientY);
      destruction.updateThreatPointer(cPt.x, cPt.y, true);
      const liveHit = engine.hitTestPoint(e.clientX, e.clientY);
      if (liveHit) {
        destruction.applyDragTool(liveHit, rig);
      } else {
        destruction.endDragTool();
      }
      lastX = e.clientX;
      lastY = e.clientY;
      return;
    }

    if (dragMode === "poke" && totalMove > 7) {
      if (downHit) {
        dragMode =
          downHit.zone === "head" || downHit.zone === "dorsal_fin" || downHit.zone === "horns"
            ? "pet"
            : "rub";
      } else {
        dragMode = "pan";
      }
    }

    if (dragMode === "pet") {
      petAccumDist += Math.hypot(dxPx, dyPx);
      petAccumDx += dxPx;
      petAccumDy += dyPx;
      if (petAccumDist > 12) {
        const liveHit = engine.hitTestPoint(e.clientX, e.clientY) || downHit;
        if (liveHit && (liveHit.zone === "head" || liveHit.zone === "dorsal_fin" || liveHit.zone === "horns")) {
          rig.handlePet(liveHit, petAccumDx, petAccumDy);
        } else if (liveHit) {
          rig.handleRub(liveHit, petAccumDx, petAccumDy);
        }
        petAccumDist = 0;
        petAccumDx = 0;
        petAccumDy = 0;
      }
    } else if (dragMode === "rub") {
      if (Math.hypot(dxPx, dyPx) >= 2) {
        const liveHit = engine.hitTestPoint(e.clientX, e.clientY);
        if (liveHit) rig.handleRub(liveHit, dxPx, dyPx);
      }
    } else if (dragMode === "pan") {
      rig.wakeFromSleep({ startle: false, playSfx: false });
      const dx = dxPx / Math.max(1, rect.width);
      const dy = dyPx / Math.max(1, rect.height);
      engine.panCamera(dx * 0.9, dy * 0.9);
      saveCustomCameraView();
    }

    lastX = e.clientX;
    lastY = e.clientY;
  });

  document.documentElement.addEventListener("pointerleave", () => {
    rig.pointerActive = false;
    destruction.updateThreatPointer(0, 0, false);
    destruction.endDragTool();
  });

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  canvas.addEventListener("pointerdown", (e) => {
    sfx.unlock();
    bumpRenderActivity(true);

    if (e.button === 2 || e.button === 1 || (e.button === 0 && e.ctrlKey)) {
      e.preventDefault();
      pointerDown = true;
      downX = lastX = e.clientX;
      downY = lastY = e.clientY;
      downHit = null;
      dragMode = "pan";
      return;
    }
    if (e.button !== 0) return;

    if (hooks.isRetreatPeekStage()) {
      const peekHit = engine.hitTestPoint(e.clientX, e.clientY);
      if (peekHit) {
        e.preventDefault();
        hooks.restoreFromRetreat("peek_click");
        return;
      }
    }

    if (isTauri && (moveUnlocked || e.shiftKey || e.altKey)) {
      rig.wakeFromSleep({ startle: false, playSfx: false });
      tauriInvoke("start_window_drag").catch(() => {});
      return;
    }

    pointerDown = true;
    downX = lastX = e.clientX;
    downY = lastY = e.clientY;
    petAccumDist = 0;
    petAccumDx = 0;
    petAccumDy = 0;
    downHit = engine.hitTestPoint(e.clientX, e.clientY);
    if (destruction.enabled && !destruction.isHandTool?.() && downHit && !e.shiftKey) {
      dragMode = "destroy";
      const cPt = engine.screenToCanvas(e.clientX, e.clientY);
      destruction.updateThreatPointer(cPt.x, cPt.y, true);
      const activeToolDef = getDestructionTool(destruction.tool);
      if (activeToolDef && activeToolDef.mode === "drag") {
        destruction.applyDragTool(downHit, rig);
      } else {
        destruction.applyImpact(downHit, rig);
      }
    } else {
      dragMode = downHit && !e.shiftKey ? "poke" : "pan";
    }
  });

  function resetPointerState() {
    pointerDown = false;
    dragMode = null;
    downHit = null;
    destruction.endDragTool();
  }

  window.addEventListener("pointerup", (e) => {
    if (pointerDown && dragMode === "poke" && downHit) {
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (moved <= 7) rig.handlePoke(downHit, e.clientX - downX, e.clientY - downY);
    }
    resetPointerState();
  });
  window.addEventListener("pointercancel", resetPointerState);
  window.addEventListener("blur", resetPointerState);

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      bumpRenderActivity(true);
      rig.wakeFromSleep({ startle: false, playSfx: false });
      engine.zoomCamera(e.deltaY < 0 ? 1.12 : 0.89);
      saveCustomCameraView();
    },
    { passive: false }
  );

  let lastHudBackAt = 0;
  let xbutton1DomPressActive = false;
  let xbutton1ClearTimer = null;

  function clearXbutton1DomPress(delayMs = 0) {
    if (xbutton1ClearTimer) {
      clearTimeout(xbutton1ClearTimer);
      xbutton1ClearTimer = null;
    }
    if (delayMs > 0) {
      xbutton1ClearTimer = setTimeout(() => {
        xbutton1DomPressActive = false;
        xbutton1ClearTimer = null;
      }, delayMs);
    } else {
      xbutton1DomPressActive = false;
    }
  }

  function handleBackInput(source = "key") {
    const now = performance.now();
    if (now - lastHudBackAt < 100) return false;
    lastHudBackAt = now;
    if (!document.body.classList.contains("hud-hidden")) {
      if (activeNavPage) hooks.closeNavPage();
      else toggleHudVisibility();
      return true;
    }
    if (isTauri && !moveUnlocked) {
      tauriInvoke("forward_back_to_next_window", { source }).catch(() => {});
      return true;
    }
    return false;
  }

  window.addEventListener(
    "mousedown",
    (e) => {
      if (e.button === 3) {
        e.preventDefault();
        clearXbutton1DomPress(0);
        xbutton1DomPressActive = true;
        handleBackInput("mouse");
      } else if (e.button === 4) {
        e.preventDefault();
      }
    },
    { capture: true }
  );
  window.addEventListener(
    "mouseup",
    (e) => {
      if (e.button === 3) {
        e.preventDefault();
        if (xbutton1DomPressActive) clearXbutton1DomPress(150);
        else handleBackInput("mouse");
      } else if (e.button === 4) {
        e.preventDefault();
      }
    },
    { capture: true }
  );
  window.addEventListener(
    "auxclick",
    (e) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
    },
    { capture: true }
  );
  window.addEventListener("blur", () => clearXbutton1DomPress(0));

  const HUD_NAV_KEYS = new Set([
    "Tab", "Enter", " ",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Home", "End", "PageUp", "PageDown",
  ]);
  const MODIFIER_ONLY_CODES = new Set([
    "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight",
    "AltLeft", "AltRight", "MetaLeft", "MetaRight", "OSLeft", "OSRight",
    "CapsLock", "NumLock", "ScrollLock", "PrintScreen", "Pause", "Sleep", "Power", "WakeUp",
  ]);
  function shouldForwardUnhandledKey(e, hudHidden) {
    if (!isTauri || moveUnlocked) return false;
    if (e.metaKey) return false;
    if (e.altKey && (e.code === "F4" || e.code === "Tab" || e.code === "Escape")) return false;
    if (e.ctrlKey && e.altKey && e.code === "Delete") return false;
    if (MODIFIER_ONLY_CODES.has(e.code)) return false;
    if (!hudHidden && HUD_NAV_KEYS.has(e.key) && !e.ctrlKey && !e.altKey) return false;
    return Boolean(e.code || e.key);
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "BrowserBack" || (e.altKey && e.key === "ArrowLeft")) {
      e.preventDefault();
      if (e.repeat) return;
      handleBackInput("key");
      return;
    }
    const hudHidden = document.body.classList.contains("hud-hidden");
    if (e.key === "Escape") {
      if (e.repeat) return;
      if (moveUnlocked) {
        setMoveUnlocked(false);
        if (isTauri) tauriInvoke("sync_move_unlocked", { unlocked: false }).catch(() => {});
        return;
      }
      if (!hudHidden) {
        if (activeNavPage) hooks.closeNavPage();
        else toggleHudVisibility();
        return;
      }
    }
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || e.target?.isContentEditable) {
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "h" || e.key === "H") {
        toggleHudVisibility();
        return;
      }
      if ((e.key === "r" || e.key === "R") && destruction.enabled) {
        destruction.repairAll(true);
        bumpRenderActivity(true);
        return;
      }
      if (e.key >= "1" && e.key <= "9") {
        const k = STATE_ORDER[parseInt(e.key, 10) - 1];
        if (k) {
          applyState(k);
          return;
        }
      }
    }
    if (shouldForwardUnhandledKey(e, hudHidden)) {
      e.preventDefault();
      if (e.repeat) return;
      tauriInvoke("forward_key_to_next_window", {
        code: String(e.code || ""),
        key: String(e.key || ""),
        alt: Boolean(e.altKey),
        ctrl: Boolean(e.ctrlKey),
        meta: Boolean(e.metaKey),
      }).catch(() => {});
    }
  });

  // Performance / FPS mode
  let targetFps = 60;
  const fpsBtns = Array.from(document.querySelectorAll("[data-fps]"));
  function applyFpsCap(fps, persist = true) {
    const prev = targetFps;
    targetFps = fps >= 100 ? 120 : fps <= 30 ? 30 : 60;
    for (const b of fpsBtns) {
      const active = Number(b.dataset.fps) === targetFps;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    }
    if (targetFps > prev) bumpRenderActivity(targetFps >= 120);
    if (persist) {
      try { localStorage.setItem("mecha_shark_fps", String(targetFps)); } catch (_) {}
    }
  }
  for (const btn of fpsBtns) {
    btn.addEventListener("click", () => applyFpsCap(Number(btn.dataset.fps), true));
  }

  // Ambient Screen-Edge Rim Lighting
  const swAmbientRim = document.getElementById("swAmbientRim");
  const rimIntensityGroup = document.getElementById("rimIntensityGroup");
  const slRimIntensity = document.getElementById("slRimIntensity");
  const valRimIntensity = document.getElementById("valRimIntensity");
  const DEFAULT_RIM_INTENSITY = 0.35;

  let rimPersistTimer = null;
  function applyAmbientRim(enabled, intensity = engine.rimIntensity, persist = true, syncBackend = true) {
    const on = Boolean(enabled);
    const inten = Math.max(0, Math.min(1, Number(intensity)));
    const prevOn = engine.rimEnabled;
    engine.rimEnabled = on;
    engine.rimIntensity = Number.isNaN(inten) ? DEFAULT_RIM_INTENSITY : inten;
    swAmbientRim.setAttribute("aria-checked", on ? "true" : "false");
    rimIntensityGroup.style.opacity = on ? "1" : "0.4";
    slRimIntensity.value = engine.rimIntensity;
    valRimIntensity.textContent = `${Math.round(engine.rimIntensity * 100)}%`;
    paintSliderTrack(slRimIntensity);
    if (persist) {
      if (rimPersistTimer) clearTimeout(rimPersistTimer);
      rimPersistTimer = setTimeout(() => {
        try {
          localStorage.setItem("mechaShark.ambientRim", engine.rimEnabled ? "1" : "0");
          localStorage.setItem("mechaShark.rimIntensity", String(engine.rimIntensity));
        } catch (_) {}
      }, 120);
    }
    if (isTauri && syncBackend && (on !== prevOn || !persist)) {
      tauriInvoke("set_ambient_rim", { enabled: on })
        .then((p) => {
          if (p && typeof p.r === "number") engine.setAmbientRimColor(p.r, p.g, p.b, p.strength);
        })
        .catch(() => {});
    }
  }

  {
    let initRimOn = true;
    let initRimInt = DEFAULT_RIM_INTENSITY;
    try {
      const savedOn = localStorage.getItem("mechaShark.ambientRim");
      if (savedOn === "0" || savedOn === "false") initRimOn = false;
      const savedInt = parseFloat(localStorage.getItem("mechaShark.rimIntensity"));
      if (!Number.isNaN(savedInt)) initRimInt = savedInt;
    } catch (_) {}
    applyAmbientRim(initRimOn, initRimInt, false, !isTauri);
  }

  swAmbientRim.addEventListener("click", () => {
    applyAmbientRim(!engine.rimEnabled, engine.rimIntensity, true, true);
  });
  slRimIntensity.addEventListener("input", () => {
    const v = parseFloat(slRimIntensity.value);
    const nextOn = v > 0.005 ? true : engine.rimEnabled;
    applyAmbientRim(nextOn, v, true, nextOn !== engine.rimEnabled);
  });

  // WASAPI Loopback Audio Reactive
  const swAudioReactive = document.getElementById("swAudioReactive");
  const audioSensGroup = document.getElementById("audioSensGroup");
  const slAudioSens = document.getElementById("slAudioSens");
  const valAudioSens = document.getElementById("valAudioSens");
  const DEFAULT_AUDIO_SENS = 1.0;

  let audioPersistTimer = null;
  function applyAudioReactive(enabled, sensitivity = rig.audioSensitivity, persist = true, syncBackend = true) {
    const on = Boolean(enabled);
    const sens = Math.max(0, Math.min(1.5, Number(sensitivity)));
    const prevOn = rig.audioReactiveEnabled;
    rig.audioReactiveEnabled = on;
    rig.audioSensitivity = Number.isNaN(sens) ? DEFAULT_AUDIO_SENS : sens;
    if (!on) rig.setAudioBands(0, 0, 0, 0, 0, 0.9);
    swAudioReactive.setAttribute("aria-checked", on ? "true" : "false");
    audioSensGroup.style.opacity = on ? "1" : "0.4";
    slAudioSens.value = rig.audioSensitivity;
    valAudioSens.textContent = `${Math.round(rig.audioSensitivity * 100)}%`;
    paintSliderTrack(slAudioSens);
    if (persist) {
      if (audioPersistTimer) clearTimeout(audioPersistTimer);
      audioPersistTimer = setTimeout(() => {
        try {
          localStorage.setItem("mechaShark.audioReactive", rig.audioReactiveEnabled ? "1" : "0");
          localStorage.setItem("mechaShark.audioSens", String(rig.audioSensitivity));
        } catch (_) {}
      }, 120);
    }
    if (isTauri && syncBackend && (on !== prevOn || !persist)) {
      tauriInvoke("set_audio_reactive", { enabled: on }).catch(() => {});
    }
  }

  {
    let initAudioOn = false;
    let initAudioSens = DEFAULT_AUDIO_SENS;
    try {
      const savedOn = localStorage.getItem("mechaShark.audioReactive");
      if (savedOn === "1" || savedOn === "true") initAudioOn = true;
      const savedSens = parseFloat(localStorage.getItem("mechaShark.audioSens"));
      if (!Number.isNaN(savedSens)) initAudioSens = savedSens;
    } catch (_) {}
    applyAudioReactive(initAudioOn, initAudioSens, false, !isTauri);
  }

  swAudioReactive.addEventListener("click", () => {
    applyAudioReactive(!rig.audioReactiveEnabled, rig.audioSensitivity, true, true);
  });
  slAudioSens.addEventListener("input", () => {
    const v = parseFloat(slAudioSens.value);
    const nextOn = v > 0.01 ? true : rig.audioReactiveEnabled;
    applyAudioReactive(nextOn, v, true, nextOn !== rig.audioReactiveEnabled);
  });

  // System, Integration & Retreat toggles
  const sysTauriCardEl = document.getElementById("sysTauriCard");
  const retreatAutoCardEl = document.getElementById("retreatAutoCard");
  const retreatHotkeyCardEl = document.getElementById("retreatHotkeyCard");
  const retreatAutoStyleGroupEl = document.getElementById("retreatAutoStyleGroup");
  const swAgyHook = document.getElementById("swAgyHook");
  const swCodexHook = document.getElementById("swCodexHook");
  const swAllDesktops = document.getElementById("swAllDesktops");
  const swAutostart = document.getElementById("swAutostart");
  const swAutoFullscreen = document.getElementById("swAutoFullscreen");
  const swRetreatPeekAlerts = document.getElementById("swRetreatPeekAlerts");
  const swRetreatHotkey = document.getElementById("swRetreatHotkey");
  const retreatAutoStyleBtns = Array.from(document.querySelectorAll("[data-retreat-auto]"));
  const retreatManualStyleBtns = Array.from(document.querySelectorAll("[data-retreat-manual]"));
  const slRetreatPeekAmount = document.getElementById("slRetreatPeekAmount");
  const valRetreatPeekAmount = document.getElementById("valRetreatPeekAmount");

  const legacyBootStyle = bootSettings?.retreatStyle === "peek" ? "peek" : "hide";
  let initRetreatStyleAuto =
    bootSettings?.retreatStyleAuto === "peek" || bootSettings?.retreatStyleAuto === "hide"
      ? bootSettings.retreatStyleAuto
      : legacyBootStyle;
  let initRetreatStyleManual =
    bootSettings?.retreatStyleManual === "peek" || bootSettings?.retreatStyleManual === "hide"
      ? bootSettings.retreatStyleManual
      : legacyBootStyle;
  let initRetreatPeekAmt =
    typeof bootSettings?.retreatPeekAmount === "number" && Number.isFinite(bootSettings.retreatPeekAmount)
      ? Math.max(0.15, Math.min(0.65, bootSettings.retreatPeekAmount))
      : 0.35;
  if (!isTauri) {
    try {
      const savedLegacy = localStorage.getItem("mechaShark.retreatStyle");
      const savedAuto = localStorage.getItem("mechaShark.retreatStyleAuto") || savedLegacy;
      const savedManual = localStorage.getItem("mechaShark.retreatStyleManual") || savedLegacy;
      if (savedAuto === "peek" || savedAuto === "hide") initRetreatStyleAuto = savedAuto;
      if (savedManual === "peek" || savedManual === "hide") initRetreatStyleManual = savedManual;
      const savedAmt = parseFloat(localStorage.getItem("mechaShark.retreatPeekAmount"));
      if (!Number.isNaN(savedAmt)) initRetreatPeekAmt = Math.max(0.15, Math.min(0.65, savedAmt));
    } catch (_) {}
  }

  const systemState = {
    allDesktops: Boolean(bootSettings?.allDesktops),
    autostart: false,
    agyHook: false,
    codexHook: false,
    autoHideFullscreen: bootSettings?.autoHideFullscreen !== false,
    retreatStyleAuto: initRetreatStyleAuto,
    retreatStyleManual: initRetreatStyleManual,
    retreatPeekAmount: initRetreatPeekAmt,
    retreatPeekAlerts: bootSettings?.retreatPeekAlerts !== false,
    retreatHotkey: Boolean(bootSettings?.retreatHotkey),
  };
  const systemBusy = {
    allDesktops: false,
    autostart: false,
    agyHook: false,
    codexHook: false,
    autoHideFullscreen: false,
    retreatPeekAlerts: false,
    retreatHotkey: false,
  };

  hooks.syncRetreatSummaryUi = () => {
    if (!navSumRetreatEl) return;
    const dict = tr();
    const a = systemState.retreatStyleAuto;
    const m = systemState.retreatStyleManual;
    if (!isTauri || !systemState.autoHideFullscreen || a === m) {
      navSumRetreatEl.textContent = m === "peek" ? dict.retreatStylePeek : dict.retreatStyleHide;
    } else {
      const aLbl = a === "peek" ? dict.retreatSumPeekShort : dict.retreatSumHideShort;
      const mLbl = m === "peek" ? dict.retreatSumPeekShort : dict.retreatSumHideShort;
      navSumRetreatEl.textContent = `${aLbl} / ${mLbl}`;
    }
  };

  function syncSystemToggleUi() {
    if (swAgyHook) swAgyHook.setAttribute("aria-checked", systemState.agyHook ? "true" : "false");
    if (swCodexHook) swCodexHook.setAttribute("aria-checked", systemState.codexHook ? "true" : "false");
    if (swAllDesktops) swAllDesktops.setAttribute("aria-checked", systemState.allDesktops ? "true" : "false");
    if (swAutostart) swAutostart.setAttribute("aria-checked", systemState.autostart ? "true" : "false");
    if (swAutoFullscreen) swAutoFullscreen.setAttribute("aria-checked", systemState.autoHideFullscreen ? "true" : "false");
    if (retreatAutoStyleGroupEl) retreatAutoStyleGroupEl.classList.toggle("dimmed", !systemState.autoHideFullscreen);
    const bothPeek =
      systemState.retreatStyleManual === "peek" &&
      (!isTauri || !systemState.autoHideFullscreen || systemState.retreatStyleAuto === "peek");
    if (swRetreatPeekAlerts) {
      swRetreatPeekAlerts.setAttribute("aria-checked", systemState.retreatPeekAlerts ? "true" : "false");
      swRetreatPeekAlerts.classList.toggle("dimmed", bothPeek);
    }
    if (swRetreatHotkey) swRetreatHotkey.setAttribute("aria-checked", systemState.retreatHotkey ? "true" : "false");
    for (const b of retreatAutoStyleBtns) {
      const active = b.dataset.retreatAuto === systemState.retreatStyleAuto;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    }
    for (const b of retreatManualStyleBtns) {
      const active = b.dataset.retreatManual === systemState.retreatStyleManual;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    }
    if (slRetreatPeekAmount) {
      slRetreatPeekAmount.value = String(systemState.retreatPeekAmount);
      paintSliderTrack(slRetreatPeekAmount);
    }
    if (valRetreatPeekAmount) {
      valRetreatPeekAmount.textContent = `${Math.round(systemState.retreatPeekAmount * 100)}%`;
    }
    hooks.syncRetreatSummaryUi();
  }

  engine.setRetreatPeekAmount(systemState.retreatPeekAmount);

  let peekAmountPersistTimer = null;
  function applyRetreatStyleAuto(style, persist = true) {
    const clean = style === "peek" ? "peek" : "hide";
    systemState.retreatStyleAuto = clean;
    syncSystemToggleUi();
    if (persist) {
      try { localStorage.setItem("mechaShark.retreatStyleAuto", clean); } catch (_) {}
      if (isTauri) tauriInvoke("set_retreat_style_auto", { style: clean }).catch(() => {});
    }
    reconcileRetreatState({ fromFullscreenExit: false });
  }

  function applyRetreatStyleManual(style, persist = true) {
    const clean = style === "peek" ? "peek" : "hide";
    systemState.retreatStyleManual = clean;
    syncSystemToggleUi();
    if (persist) {
      try { localStorage.setItem("mechaShark.retreatStyleManual", clean); } catch (_) {}
      if (isTauri) tauriInvoke("set_retreat_style_manual", { style: clean }).catch(() => {});
    }
    reconcileRetreatState({ fromFullscreenExit: false });
  }

  function applyRetreatPeekAmount(amount, persist = true) {
    const clamped = Math.max(0.15, Math.min(0.65, Number(amount) || 0.35));
    systemState.retreatPeekAmount = clamped;
    engine.setRetreatPeekAmount(clamped);
    syncSystemToggleUi();
    bumpRenderActivity();
    if (persist) {
      if (peekAmountPersistTimer) clearTimeout(peekAmountPersistTimer);
      peekAmountPersistTimer = setTimeout(() => {
        peekAmountPersistTimer = null;
        try { localStorage.setItem("mechaShark.retreatPeekAmount", String(systemState.retreatPeekAmount)); } catch (_) {}
        if (isTauri) tauriInvoke("set_retreat_peek_amount", { amount: systemState.retreatPeekAmount }).catch(() => {});
      }, 120);
    }
  }

  for (const b of retreatAutoStyleBtns) {
    b.addEventListener("click", () => applyRetreatStyleAuto(b.dataset.retreatAuto, true));
  }
  for (const b of retreatManualStyleBtns) {
    b.addEventListener("click", () => applyRetreatStyleManual(b.dataset.retreatManual, true));
  }
  slRetreatPeekAmount?.addEventListener("input", () => {
    applyRetreatPeekAmount(parseFloat(slRetreatPeekAmount.value), true);
  });
  syncSystemToggleUi();

  // 3-Stage Auto-Fullscreen & Manual Retreat Controller
  const retreatToggleEl = document.getElementById("retreatToggle");
  const edgeRetreatBarEl = document.getElementById("edgeRetreatBar");
  const edgeRetreatDotEl = document.getElementById("edgeRetreatDot");
  const edgeRetreatTextEl = document.getElementById("edgeRetreatText");

  let retreatStage = "visible";
  let retreatEdge = "right";
  let retreatDocked = false;
  let manualHidden = false;
  let autoFullscreenActive = false;
  let autoFullscreenExclusiveD3d = false;
  let autoFullscreenHwnd = 0;
  let fullscreenOverrideHwnd = null;
  let peekAlertTimer = null;
  let peekExitCheckTimer = null;
  let retreatOpSeq = 0;
  let peekRestoreHover = false;

  function setPeekRestoreHover(on) {
    const next = Boolean(on) && hooks.isRetreatPeekStage();
    if (next === peekRestoreHover) return;
    peekRestoreHover = next;
    if (next) bumpRenderActivity(true);
  }

  hooks.getRetreatStage = () => retreatStage;
  hooks.isRetreatHiddenStage = () => retreatStage === "hide";
  hooks.isRetreatPeekStage = () =>
    retreatStage === "peek_retreat" ||
    retreatStage === "peek_alert" ||
    retreatStage === "peek_exit_check" ||
    retreatStage === "peek_test";

  function clearRetreatTimers() {
    if (peekAlertTimer) { clearTimeout(peekAlertTimer); peekAlertTimer = null; }
    if (peekExitCheckTimer) { clearTimeout(peekExitCheckTimer); peekExitCheckTimer = null; }
  }

  function computeAutoRetreatActive() {
    return Boolean(
      systemState.autoHideFullscreen &&
      autoFullscreenActive &&
      (fullscreenOverrideHwnd === null || fullscreenOverrideHwnd !== autoFullscreenHwnd)
    );
  }

  function getActiveRetreatStyle() {
    const autoOn = computeAutoRetreatActive();
    if (autoOn && manualHidden) {
      return systemState.retreatStyleAuto === "hide" || systemState.retreatStyleManual === "hide" ? "hide" : "peek";
    }
    if (autoOn) return systemState.retreatStyleAuto;
    return systemState.retreatStyleManual;
  }

  function syncRetreatBodyClasses() {
    const active = retreatStage !== "visible";
    const hidden = retreatStage === "hide";
    const peek = hooks.isRetreatPeekStage();
    document.body.classList.toggle("retreat-active", active);
    document.body.classList.toggle("retreat-hidden", hidden);
    document.body.classList.toggle("retreat-peek", peek);
    document.body.classList.toggle("retreat-bar-visible", active && retreatDocked);
    if (edgeRetreatBarEl) {
      edgeRetreatBarEl.classList.toggle("edge-left", retreatEdge === "left");
      edgeRetreatBarEl.classList.toggle("edge-right", retreatEdge !== "left");
    }
    hooks.syncPeekPreviewBtnUi();
    hooks.invalidateUiRects();
  }

  hooks.updateEdgeRetreatBarUi = () => {
    if (!edgeRetreatDotEl || !edgeRetreatTextEl) return;
    const st = rig.stateName || "idle";
    const col = STATUS_COLORS[st] || "var(--status-idle)";
    const stLabel = tr().states?.[st] || manifest.states?.[st]?.label || st;
    let text = stLabel;
    const detailClean = String(currentStatusDetail || "").trim();
    const summaryClean = String(lastLiveBubbleSummary || "").trim();
    if (st === "waiting" || st === "error") {
      text = summaryClean || (detailClean ? `${stLabel} · ${detailClean}` : stLabel);
    } else if (st === "working" || st === "thinking") {
      text = detailClean && detailClean !== "intro" ? `${stLabel} · ${detailClean}` : summaryClean || stLabel;
    } else if (st === "responding" || st === "done") {
      text = summaryClean || stLabel;
    }
    if (edgeRetreatDotEl.style.background !== col) edgeRetreatDotEl.style.background = col;
    if (edgeRetreatTextEl.textContent !== text) {
      edgeRetreatTextEl.textContent = text;
      if (retreatStage !== "visible") hooks.invalidateUiRects();
    }
  };

  function syncRustRetreatWindow(stage, edge, dock, dormant) {
    if (!isTauri) return Promise.resolve(edge);
    return tauriInvoke("set_retreat_window_state", { stage, edge, dock, dormant }).catch(() => edge);
  }

  function wakeFromRetreatDormancy() {
    if (retreatDormant) {
      retreatDormant = false;
      if (desktopVisible && !document.hidden && typeof wakeRenderLoop === "function") {
        wakeRenderLoop(true);
      }
    }
  }

  engine.onRetreatHopLand = (edge, strength) => {
    rig.triggerHopLanding(edge, strength);
  };

  engine.onRetreatSettled = (mode, edge) => {
    if (mode === "hide" && retreatStage === "hide") {
      if (engine.gl && !engine.contextLost) {
        engine.gl.clearColor(0, 0, 0, 0);
        engine.gl.clear(engine.gl.COLOR_BUFFER_BIT);
      }
      retreatDormant = true;
      const seqAtSettle = retreatOpSeq;
      syncRustRetreatWindow("hide", edge, true, true).finally(() => {
        if (seqAtSettle === retreatOpSeq && retreatStage === "hide") {
          retreatDocked = true;
          syncRetreatBodyClasses();
        }
      });
    }
  };

  function closeOverlayChromeForRetreat() {
    if (!document.body.classList.contains("hud-hidden")) {
      document.body.classList.add("hud-hidden");
      if (controlPanelRootEl) controlPanelRootEl.inert = true;
      engine.setHudBottomInset(0.0, true);
      syncHudViewportLayout();
      hooks.syncIntegrityPolling();
    }
    if (moveUnlocked) {
      setMoveUnlocked(false);
      if (isTauri) tauriInvoke("sync_move_unlocked", { unlocked: false }).catch(() => {});
    }
    hideBubble();
    destruction.updateThreatPointer(0, 0, false);
    destruction.endDragTool();
  }

  let restoreRetreatSettingsAfterPeekTest = false;

  async function enterHideStage(opts = {}) {
    const mySeq = ++retreatOpSeq;
    clearRetreatTimers();
    peekRestoreHover = false;
    restoreRetreatSettingsAfterPeekTest = false;
    const fromVisible = retreatStage === "visible";

    rig.wakeFromSleep({ startle: false, playSfx: false });
    closeOverlayChromeForRetreat();
    if (!opts.immediate) {
      wakeFromRetreatDormancy();
      bumpRenderActivity(true);
    }

    if (fromVisible) {
      if (isTauri) {
        const detected = await tauriInvoke("get_retreat_edge").catch(() => null);
        if (mySeq !== retreatOpSeq) return;
        if (detected === "left" || detected === "right") retreatEdge = detected;
      } else {
        retreatEdge = opts.edge === "left" ? "left" : "right";
      }
    }

    retreatStage = "hide";
    if (fromVisible) retreatDocked = false;
    rig.setRetreatPeek(false, retreatEdge);
    syncRetreatBodyClasses();
    hooks.updateEdgeRetreatBarUi();

    if (opts.immediate) {
      engine.setRetreatPose("hide", retreatEdge, { immediate: true });
      return;
    }
    wakeFromRetreatDormancy();
    bumpRenderActivity(true);
    syncRustRetreatWindow("hide", retreatEdge, retreatDocked, false);
    engine.setRetreatPose("hide", retreatEdge, { immediate: false });
  }

  async function enterPreferredRetreatStage(opts = {}) {
    restoreRetreatSettingsAfterPeekTest = false;
    const preferPeek =
      getActiveRetreatStyle() === "peek" &&
      !(autoFullscreenActive && autoFullscreenExclusiveD3d);
    if (!preferPeek) return enterHideStage(opts);
    const mySeq = ++retreatOpSeq;
    const fromVisible = retreatStage === "visible";
    rig.wakeFromSleep({ startle: false, playSfx: false });
    closeOverlayChromeForRetreat();
    if (!opts.immediate) {
      wakeFromRetreatDormancy();
      bumpRenderActivity(true);
    }
    if (fromVisible) {
      if (isTauri) {
        const detected = await tauriInvoke("get_retreat_edge").catch(() => null);
        if (mySeq !== retreatOpSeq) return;
        if (detected === "left" || detected === "right") retreatEdge = detected;
      } else {
        retreatEdge = opts.edge === "left" ? "left" : "right";
      }
    }
    enterPeekStage("peek_retreat", opts);
  }

  function enterPeekStage(kind, opts = {}) {
    const mySeq = ++retreatOpSeq;
    clearRetreatTimers();
    peekRestoreHover = false;
    rig.wakeFromSleep({ startle: false, playSfx: false });
    rig.pointerActive = false;
    destruction.updateThreatPointer(0, 0, false);
    destruction.endDragTool();
    retreatStage = kind;
    wakeFromRetreatDormancy();
    bumpRenderActivity(true);
    syncRetreatBodyClasses();
    hooks.updateEdgeRetreatBarUi();
    syncRustRetreatWindow(kind, retreatEdge, true, false).finally(() => {
      if (mySeq === retreatOpSeq && retreatStage === kind && !retreatDocked) {
        retreatDocked = true;
        syncRetreatBodyClasses();
      }
    });
    rig.setRetreatPeek(true, retreatEdge);
    engine.setRetreatPose("peek", retreatEdge, { immediate: Boolean(opts.immediate) });

    if (kind === "peek_alert") {
      const stateKey = opts.stateKey || rig.stateName;
      const col = opts.accentColor || STATUS_COLORS[stateKey] || "var(--accent-active)";
      const msg =
        (Array.isArray(opts.bubbleList) && opts.bubbleList[0]) ||
        (stateKey === "waiting" ? tr().waitingDefault : tr().states?.[stateKey] || stateKey);
      if (stateKey === "waiting") {
        pushBubble(msg, { waitingStyle: true, accentColor: col, durationMs: 0 });
      } else {
        pushBubble(msg, { statusStyle: true, accentColor: col, durationMs: 4600 });
        peekAlertTimer = setTimeout(() => {
          peekAlertTimer = null;
          if (retreatStage === "peek_alert" && (manualHidden || computeAutoRetreatActive())) {
            enterPreferredRetreatStage();
          }
        }, 4800);
      }
    } else if (kind === "peek_exit_check") {
      clearStatusBubbles(true);
      peekExitCheckTimer = setTimeout(() => {
        peekExitCheckTimer = null;
        if (retreatStage === "peek_exit_check" && !manualHidden && !computeAutoRetreatActive()) {
          enterVisibleStage({ hop: true });
        }
      }, 1350);
    }
  }

  function enterVisibleStage(opts = {}) {
    ++retreatOpSeq;
    clearRetreatTimers();
    peekRestoreHover = false;
    restoreRetreatSettingsAfterPeekTest = false;
    const wasRetreated = retreatStage !== "visible";
    if (wasRetreated) rig.wakeFromSleep({ startle: false, playSfx: false });
    retreatStage = "visible";
    retreatDocked = false;
    wakeFromRetreatDormancy();
    bumpRenderActivity(true);
    rig.setRetreatPeek(false, retreatEdge);
    syncRetreatBodyClasses();
    syncRustRetreatWindow("visible", retreatEdge, false, false);
    engine.setRetreatPose("visible", retreatEdge, {
      immediate: Boolean(opts.immediate),
      hop: wasRetreated && opts.hop !== false,
    });
  }

  hooks.handleRetreatStateUpdate = (stateKey, didChange, bubbleList, accentColor) => {
    if (retreatStage === "visible") return;
    const isPriority = stateKey === "waiting" || stateKey === "done" || stateKey === "error";
    if (retreatStage === "peek_retreat") {
      if (isPriority) {
        const msg =
          (Array.isArray(bubbleList) && bubbleList[0]) ||
          (stateKey === "waiting" ? tr().waitingDefault : tr().states?.[stateKey] || stateKey);
        if (stateKey === "waiting") pushBubble(msg, { waitingStyle: true, accentColor, durationMs: 0 });
        else pushBubble(msg, { statusStyle: true, accentColor, durationMs: 4600 });
      } else {
        clearStatusBubbles();
      }
      return;
    }
    if (isPriority) {
      const blockedByD3d = autoFullscreenActive && autoFullscreenExclusiveD3d;
      if (systemState.retreatPeekAlerts && !blockedByD3d && (didChange || stateKey === "waiting")) {
        enterPeekStage("peek_alert", { stateKey, bubbleList, accentColor });
      }
    } else if (retreatStage === "peek_alert") {
      enterPreferredRetreatStage();
    }
  };

  function reconcileRetreatState(opts = {}) {
    const wantRetreat = manualHidden || computeAutoRetreatActive();
    const preferPeek =
      getActiveRetreatStyle() === "peek" &&
      !(autoFullscreenActive && autoFullscreenExclusiveD3d);
    if (wantRetreat) {
      if (retreatStage === "visible" || retreatStage === "peek_exit_check") {
        enterPreferredRetreatStage({ immediate: Boolean(opts.immediate) });
      } else if (retreatStage === "peek_retreat" && !preferPeek) {
        enterHideStage({ immediate: Boolean(opts.immediate) });
      } else if (retreatStage === "hide" && preferPeek) {
        enterPeekStage("peek_retreat", { immediate: Boolean(opts.immediate) });
      }
    } else {
      if (retreatStage === "hide" || retreatStage === "peek_alert" || retreatStage === "peek_retreat") {
        if (opts.fromFullscreenExit) enterPeekStage("peek_exit_check");
        else enterVisibleStage({ hop: true, immediate: Boolean(opts.immediate) });
      } else if (retreatStage === "peek_exit_check" && !opts.fromFullscreenExit) {
        enterVisibleStage({ hop: true, immediate: Boolean(opts.immediate) });
      }
    }
  }

  hooks.restoreFromRetreat = (reason = "user") => {
    sfx.unlock();
    const reopenRetreatSettings =
      restoreRetreatSettingsAfterPeekTest &&
      retreatStage === "peek_test" &&
      reason !== "hud_open" &&
      reason !== "move_unlock";
    manualHidden = false;
    if (systemState.autoHideFullscreen && autoFullscreenActive && autoFullscreenHwnd) {
      fullscreenOverrideHwnd = autoFullscreenHwnd;
    }
    enterVisibleStage({ hop: true });
    if (reopenRetreatSettings) {
      if (document.body.classList.contains("hud-hidden")) {
        document.body.classList.remove("hud-hidden");
        if (controlPanelRootEl) controlPanelRootEl.inert = false;
      }
      hooks.openNavPage("retreat");
      hooks.invalidateUiRects();
      syncHudViewportLayout();
      hooks.syncIntegrityPolling();
      if (fpsLabel) fpsLabel.textContent = currentFpsDisplay;
      if (fpsLabelSub) fpsLabelSub.textContent = currentFpsDisplay;
      refreshStateStatusTooltip();
      hooks.syncPeekPreviewBtnUi();
      requestAnimationFrame(updatePanelScrollAffordance);
    }
  };

  function toggleManualRetreat() {
    sfx.unlock();
    if (retreatStage === "visible") {
      manualHidden = true;
      fullscreenOverrideHwnd = null;
      enterPreferredRetreatStage();
    } else {
      hooks.restoreFromRetreat("toggle");
    }
  }

  hooks.togglePeekTest = async () => {
    if (hooks.isRetreatPeekStage()) {
      hooks.restoreFromRetreat("peek_test_toggle");
      return;
    }
    const mySeq = ++retreatOpSeq;
    const fromVisible = retreatStage === "visible";
    const shouldReopenRetreat =
      !document.body.classList.contains("hud-hidden") && activeNavPage === "retreat";
    rig.wakeFromSleep({ startle: false, playSfx: false });
    closeOverlayChromeForRetreat();
    if (fromVisible && isTauri) {
      const detected = await tauriInvoke("get_retreat_edge").catch(() => null);
      if (mySeq !== retreatOpSeq) return;
      if (detected === "left" || detected === "right") retreatEdge = detected;
    }
    manualHidden = true;
    fullscreenOverrideHwnd = null;
    restoreRetreatSettingsAfterPeekTest = shouldReopenRetreat;
    enterPeekStage("peek_test");
  };

  retreatToggleEl?.addEventListener("pointerenter", () => bumpRenderActivity(true), { passive: true });
  retreatToggleEl?.addEventListener("pointerdown", () => bumpRenderActivity(true), { passive: true });
  retreatToggleEl?.addEventListener("click", () => toggleManualRetreat());
  edgeRetreatBarEl?.addEventListener("pointerenter", () => setPeekRestoreHover(true), { passive: true });
  edgeRetreatBarEl?.addEventListener("pointerleave", () => setPeekRestoreHover(false), { passive: true });
  edgeRetreatBarEl?.addEventListener("pointerdown", () => bumpRenderActivity(true), { passive: true });
  edgeRetreatBarEl?.addEventListener("click", () => hooks.restoreFromRetreat("edge_bar"));
  hooks.updateEdgeRetreatBarUi();

  if (!isTauri) {
    if (sysTauriCardEl) sysTauriCardEl.style.display = "none";
    if (retreatAutoCardEl) retreatAutoCardEl.style.display = "none";
    if (retreatHotkeyCardEl) retreatHotkeyCardEl.style.display = "none";
  } else {
    syncSystemToggleUi();

    let sysRefreshInFlight = false;
    hooks.refreshSystemToggles = () => {
      if (sysRefreshInFlight) return;
      sysRefreshInFlight = true;
      tauriInvoke("get_system_toggles")
        .then((res) => {
          if (!res || typeof res !== "object") return;
          if (!systemBusy.allDesktops && typeof res.allDesktops === "boolean") systemState.allDesktops = res.allDesktops;
          if (!systemBusy.autostart && typeof res.autostart === "boolean") systemState.autostart = res.autostart;
          if (!systemBusy.agyHook && typeof res.agyHook === "boolean") systemState.agyHook = res.agyHook;
          if (!systemBusy.codexHook && typeof res.codexHook === "boolean") systemState.codexHook = res.codexHook;
          if (!systemBusy.autoHideFullscreen && typeof res.autoHideFullscreen === "boolean") systemState.autoHideFullscreen = res.autoHideFullscreen;
          if (res.retreatStyleAuto === "peek" || res.retreatStyleAuto === "hide") systemState.retreatStyleAuto = res.retreatStyleAuto;
          else if (res.retreatStyle === "peek" || res.retreatStyle === "hide") systemState.retreatStyleAuto = res.retreatStyle;
          if (res.retreatStyleManual === "peek" || res.retreatStyleManual === "hide") systemState.retreatStyleManual = res.retreatStyleManual;
          else if (res.retreatStyle === "peek" || res.retreatStyle === "hide") systemState.retreatStyleManual = res.retreatStyle;
          if (typeof res.retreatPeekAmount === "number" && Number.isFinite(res.retreatPeekAmount)) {
            systemState.retreatPeekAmount = Math.max(0.15, Math.min(0.65, res.retreatPeekAmount));
            engine.setRetreatPeekAmount(systemState.retreatPeekAmount);
          }
          if (!systemBusy.retreatPeekAlerts && typeof res.retreatPeekAlerts === "boolean") systemState.retreatPeekAlerts = res.retreatPeekAlerts;
          if (!systemBusy.retreatHotkey && typeof res.retreatHotkey === "boolean") systemState.retreatHotkey = res.retreatHotkey;
          syncSystemToggleUi();
        })
        .catch(() => {})
        .finally(() => {
          sysRefreshInFlight = false;
        });
    };

    async function runSystemToggle(key, el, invokeCmd, onMsg, offMsg, errFmt) {
      if (!el || systemBusy[key]) return;
      const target = !systemState[key];
      systemBusy[key] = true;
      el.disabled = true;
      el.setAttribute("aria-busy", "true");
      try {
        const res = await tauriInvoke(invokeCmd, { enabled: target });
        if (typeof res === "boolean") {
          systemState[key] = res;
          syncSystemToggleUi();
          if (key === "autoHideFullscreen") reconcileRetreatState({ fromFullscreenExit: false });
          showBubble(res ? tr()[onMsg] : tr()[offMsg], {
            statusStyle: true,
            accentColor: "var(--accent-active)",
            durationMs: 3600,
          });
        } else if (res && typeof res === "object") {
          systemState[key] = Boolean(res.enabled);
          syncSystemToggleUi();
          const ok = Boolean(res.ok);
          const text = ok
            ? systemState[key]
              ? tr()[onMsg]
              : tr()[offMsg]
            : typeof tr()[errFmt] === "function"
            ? tr()[errFmt](res.error || "unknown")
            : String(res.error || "Error");
          showBubble(text, {
            statusStyle: true,
            accentColor: ok ? "var(--accent-active)" : "var(--status-error)",
            durationMs: ok ? 3600 : 4800,
          });
        }
      } catch (err) {
        hooks.refreshSystemToggles();
        if (errFmt && typeof tr()[errFmt] === "function") {
          showBubble(tr()[errFmt](err?.message || err), {
            statusStyle: true,
            accentColor: "var(--status-error)",
            durationMs: 4800,
          });
        }
      } finally {
        systemBusy[key] = false;
        el.disabled = false;
        el.removeAttribute("aria-busy");
      }
    }

    swAgyHook?.addEventListener("click", () =>
      runSystemToggle("agyHook", swAgyHook, "set_agy_hook", "msgAgyHookOn", "msgAgyHookOff", "msgAgyHookErr")
    );
    swCodexHook?.addEventListener("click", () =>
      runSystemToggle("codexHook", swCodexHook, "set_codex_hook", "msgCodexHookOn", "msgCodexHookOff", "msgCodexHookErr")
    );
    swAllDesktops?.addEventListener("click", () =>
      runSystemToggle("allDesktops", swAllDesktops, "set_all_desktops", "msgAllDesktopsOn", "msgAllDesktopsOff", null)
    );
    swAutostart?.addEventListener("click", () =>
      runSystemToggle("autostart", swAutostart, "set_autostart", "msgAutostartOn", "msgAutostartOff", "msgAutostartErr")
    );
    swAutoFullscreen?.addEventListener("click", () =>
      runSystemToggle("autoHideFullscreen", swAutoFullscreen, "set_auto_hide_fullscreen", "msgAutoFullscreenOn", "msgAutoFullscreenOff", null)
    );
    swRetreatPeekAlerts?.addEventListener("click", () =>
      runSystemToggle("retreatPeekAlerts", swRetreatPeekAlerts, "set_retreat_peek_alerts", "msgPeekAlertsOn", "msgPeekAlertsOff", null)
    );
    swRetreatHotkey?.addEventListener("click", () =>
      runSystemToggle("retreatHotkey", swRetreatHotkey, "set_retreat_hotkey", "msgRetreatHotkeyOn", "msgRetreatHotkeyOff", "msgRetreatHotkeyErr")
    );

    hooks.refreshSystemToggles();
  }

  if (isTauri && bootSettings) {
    if (typeof bootSettings.ambientRim === "boolean") {
      applyAmbientRim(bootSettings.ambientRim, engine.rimIntensity, false, false);
    }
    if (bootSettings.ambientRimRgba && typeof bootSettings.ambientRimRgba.r === "number") {
      engine.setAmbientRimColor(
        bootSettings.ambientRimRgba.r,
        bootSettings.ambientRimRgba.g,
        bootSettings.ambientRimRgba.b,
        bootSettings.ambientRimRgba.strength
      );
    }
    if (typeof bootSettings.audioReactive === "boolean") {
      applyAudioReactive(bootSettings.audioReactive, rig.audioSensitivity, false, false);
    }
  }

  const params = new URLSearchParams(window.location.search);
  let savedFps = 60;
  try {
    const rawFps = Number(localStorage.getItem("mecha_shark_fps"));
    if (rawFps === 30 || rawFps === 60 || rawFps === 120) savedFps = rawFps;
  } catch (_) {}
  applyFpsCap(savedFps, false);

  if (isTauri) {
    document.body.classList.add("tauri-overlay");
    applyBackdrop("transparent");
    document.body.classList.add("hud-hidden");
    let savedCam = "upper";
    try {
      savedCam = localStorage.getItem("mecha_shark_camera") || "upper";
    } catch (_) {}
    applyCamera(manifest.cameraPresets[savedCam] ? savedCam : "upper", true, false);
  }

  syncHudViewportLayout();
  requestAnimationFrame(updatePanelScrollAffordance);

  if (params.get("state")) applyState(params.get("state"));
  if (params.get("camera")) applyCamera(params.get("camera"), true);
  else {
    const savedView = readSavedCustomCameraView(currentCharId);
    if (savedView) {
      activeCustomView = { ...savedView };
      engine.setCameraView(savedView.centerX, savedView.centerY, savedView.zoom, true);
    }
  }
  if (params.get("transparent") === "1") applyBackdrop("transparent");
  if (params.get("hud") === "0") document.body.classList.add("hud-hidden");
  if (params.get("hud") === "1") document.body.classList.remove("hud-hidden");
  if (controlPanelRootEl) {
    controlPanelRootEl.inert = document.body.classList.contains("hud-hidden");
  }
  if (params.get("fps")) applyFpsCap(Number(params.get("fps")));

  // Lazy-loaded QA & Debug Seam Harness (0 KB parsed during normal desktop launches)
  let debugSeamsEnabled = params.get("debugSeams") === "1";
  let debugCtx = null;
  let qaMod = null;
  let qaModPromise = null;

  function ensureQaHarness() {
    if (qaMod) return Promise.resolve(qaMod);
    if (!qaModPromise) {
      qaModPromise = import("./qa-harness.js").then((m) => {
        qaMod = m;
        return m;
      });
    }
    return qaModPromise;
  }

  function renderDebugIfEnabled() {
    if (debugSeamsEnabled && qaMod && debugCanvas && debugCtx) {
      qaMod.renderDebugSeams(debugCtx, debugCanvas, canvas, engine, manifest, rig);
    }
  }

  function setDebugSeams(on) {
    debugSeamsEnabled = Boolean(on);
    if (debugCanvas) {
      debugCanvas.style.display = debugSeamsEnabled ? "block" : "none";
      if (debugSeamsEnabled && !debugCtx) debugCtx = debugCanvas.getContext("2d");
    }
    if (debugSeamsEnabled) {
      ensureQaHarness().then(() => bumpRenderActivity());
    }
  }
  if (debugSeamsEnabled) setDebugSeams(true);

  const bridgeParam = params.get("bridge");
  const bridgeOrigin =
    bridgeParam === "0"
      ? null
      : bridgeParam && bridgeParam.startsWith("http")
      ? bridgeParam.replace(/\/$/, "")
      : isTauri
      ? "http://127.0.0.1:8765"
      : window.location.origin;

  const urlVariant = params.get("variant");

  async function applyInitialExternalSkins(list, markerActive, persistMarker) {
    await syncExternalSkins(list);
    if (markerActive) {
      const markerSkin = allExternalSkins.find((s) => s?.id === markerActive);
      const markerChar = (markerSkin?.character || "mecha_shark").toLowerCase();
      if (markerChar !== currentCharId && !readSavedVariant(markerChar)) {
        savedVariantsByChar.set(markerChar, markerActive);
      }
    }
    const avail = engine.getVariants();
    const savedForChar = readSavedVariant(currentCharId);
    const target =
      (urlVariant && avail[urlVariant] ? urlVariant : null) ||
      (markerActive && avail[markerActive] ? markerActive : null) ||
      (savedForChar && avail[savedForChar] ? savedForChar : null);
    if (target && target !== engine.getVariant()) {
      await applyVariant(target, Boolean(persistMarker && markerActive && target === markerActive), false);
      writeSavedVariant(currentCharId, engine.getVariant());
    }
  }

  if (isTauri) {
    tauriInvoke("list_external_skins")
      .then(async (payload) => {
        const list = Array.isArray(payload) ? payload : payload?.skins || [];
        const markerActive = Array.isArray(payload) ? null : payload?.active || null;
        await applyInitialExternalSkins(list, markerActive, true);
      })
      .catch(() => {});
  } else if (bridgeOrigin) {
    fetch(`${bridgeOrigin}/api/skins`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then(async (data) => {
        const list = data?.skins || [];
        const markerActive = data?.active || null;
        await applyInitialExternalSkins(list, markerActive, false);
      })
      .catch(() => {});
  } else if (urlVariant && urlVariant !== engine.getVariant() && engine.getVariants()[urlVariant]) {
    applyVariant(urlVariant, false);
  }

  function setBridgeUi(connected) {
    bridgeConnected = connected;
    refreshStateStatusTooltip();
  }

  let lastBridgeSeq = -1;
  function applyBridgeStatePayload(data) {
    if (!data || typeof data !== "object") return;
    if (typeof data.seq === "number" && data.seq > 0) {
      if (data.seq <= lastBridgeSeq) return;
      lastBridgeSeq = data.seq;
    }
    if (typeof data.workSec === "number") rig.syncServerWorkTime(data.workSec);
    const detectedAgent = inferAgentFromPayload(data);
    if (detectedAgent) syncActiveAgentUi(detectedAgent, data.state || rig.stateName);
    if (data.state) {
      applyState(
        data.state,
        data.detail || "",
        data.bubble || "",
        false,
        Array.isArray(data.bubbles) ? data.bubbles : null
      );
    }
    if (data.camera) applyCamera(data.camera);
    if (data.variant) applyVariant(data.variant);
  }

  if (!isTauri && bridgeOrigin && typeof EventSource !== "undefined") {
    fetch(`${bridgeOrigin}/api/health`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (!info || !info.ok) return;
        const es = new EventSource(`${bridgeOrigin}/api/events`);
        es.addEventListener("open", () => setBridgeUi(true));
        es.addEventListener("error", () => setBridgeUi(false));
        es.addEventListener("state", (ev) => {
          try { applyBridgeStatePayload(JSON.parse(ev.data)); } catch (_) {}
        });
      })
      .catch(() => setBridgeUi(false));
  }

  if (isTauri) {
    let lastIgnoreCursor = null;
    const hudToggleEl = document.getElementById("hudToggle");
    const destructionBarEl = document.getElementById("destructionBar");
    const controlPanelEl = document.getElementById("controlPanel");
    const seGripEl = document.querySelector('.resize-handle[data-dir="SouthEast"]');
    let uiRectCache = null;

    hooks.invalidateUiRects = () => {
      uiRectCache = null;
    };
    hooks.syncClickThroughOnMoveToggle = (unlocked) => {
      lastIgnoreCursor = unlocked ? false : null;
    };
    controlPanelEl?.addEventListener("transitionend", (ev) => {
      if (ev.target === controlPanelEl) hooks.invalidateUiRects();
    });

    function getUiRects() {
      if (!uiRectCache) {
        const bubbleRects = bubbles.getActiveRects();
        uiRectCache = {
          hudToggle: hudToggleEl ? hudToggleEl.getBoundingClientRect() : null,
          retreatToggle: retreatToggleEl ? retreatToggleEl.getBoundingClientRect() : null,
          edgeRetreatBar: edgeRetreatBarEl ? edgeRetreatBarEl.getBoundingClientRect() : null,
          destructionBar: destructionBarEl ? destructionBarEl.getBoundingClientRect() : null,
          controlPanel: controlPanelEl ? controlPanelEl.getBoundingClientRect() : null,
          seGrip: seGripEl ? seGripEl.getBoundingClientRect() : null,
          bubbleStack: bubbleRects.length > 0 && bubbleStackEl ? bubbleStackEl.getBoundingClientRect() : null,
          bubbleRects,
        };
      }
      return uiRectCache;
    }

    function pointInRect(r, x, y, pad = 2) {
      if (!r || r.width <= 0 || r.height <= 0) return false;
      return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
    }

    function isOverHudChrome(clientX, clientY) {
      const rects = getUiRects();
      if (retreatStage !== "visible") {
        if (pointInRect(rects.edgeRetreatBar, clientX, clientY, 4)) return true;
        if (retreatStage !== "hide" && rects.bubbleStack && pointInRect(rects.bubbleStack, clientX, clientY, 4)) {
          for (const br of rects.bubbleRects) {
            if (pointInRect(br, clientX, clientY, 2)) return true;
          }
        }
        return false;
      }
      const hudVisible = !document.body.classList.contains("hud-hidden");
      if (hudVisible) {
        if (pointInRect(rects.controlPanel, clientX, clientY)) return true;
        if (pointInRect(rects.seGrip, clientX, clientY, 4)) return true;
      }
      if (pointInRect(rects.hudToggle, clientX, clientY, 4)) return true;
      if (pointInRect(rects.retreatToggle, clientX, clientY, 4)) return true;
      if (destruction.enabled && pointInRect(rects.destructionBar, clientX, clientY, 4)) return true;
      if (rects.bubbleStack && pointInRect(rects.bubbleStack, clientX, clientY, 4)) {
        for (const br of rects.bubbleRects) {
          if (pointInRect(br, clientX, clientY, 2)) return true;
        }
      }
      return false;
    }

    function isInteractiveAtClient(clientX, clientY) {
      if (retreatStage === "hide") return isOverHudChrome(clientX, clientY);
      if (moveUnlocked || pointerDown || draggingDestructionBar) return true;
      if (isOverHudChrome(clientX, clientY)) return true;
      return engine.isOpaqueAt(clientX, clientY, 24);
    }

    tauriListen("global-cursor", (ev) => {
      const p = ev.payload;
      if (!p) return;
      if (!retreatDormant && retreatStage === "visible") {
        if (rig.setGlobalPointer(p.dxNorm ?? 0, p.dyNorm ?? 0, p.distPx ?? 0)) {
          bumpRenderActivity(true);
        }
      }
      if (
        retreatStage === "visible" &&
        destruction.enabled &&
        !destruction.isHandTool?.() &&
        !moveUnlocked &&
        !draggingDestructionBar
      ) {
        if (p.insideWindow && !isOverHudChrome(p.clientX, p.clientY)) {
          const cPt = engine.screenToCanvas(p.clientX, p.clientY);
          destruction.updateThreatPointer(cPt.x, cPt.y, true);
          if (destruction.threat.visionActive) {
            rig.wakeFromSleep({ startle: true, playSfx: true, onlyIfDrowsy: true });
            bumpRenderActivity(true);
          }
        } else if (!pointerDown) {
          destruction.updateThreatPointer(0, 0, false);
        }
      }
      const interactive = p.insideWindow
        ? isInteractiveAtClient(p.clientX, p.clientY)
        : moveUnlocked || pointerDown;
      if (hooks.isRetreatPeekStage()) {
        setPeekRestoreHover(Boolean(p.insideWindow && interactive));
      } else if (p.insideWindow && interactive && !retreatDormant && retreatStage === "visible") {
        bumpRenderActivity();
      }
      const shouldIgnore = !interactive;
      if (shouldIgnore !== lastIgnoreCursor) {
        lastIgnoreCursor = shouldIgnore;
        tauriInvoke("set_click_through", { ignore: shouldIgnore }).catch(() => {});
      }
    });

    function applyFullscreenEvent(payload, opts = {}) {
      if (!payload || typeof payload !== "object") return;
      const wasActive = autoFullscreenActive;
      const nextActive = Boolean(payload.active);
      const nextHwnd = Number(payload.hwnd) || 0;
      autoFullscreenActive = nextActive;
      autoFullscreenExclusiveD3d = Boolean(payload.exclusiveD3d);
      autoFullscreenHwnd = nextHwnd;
      if (!nextActive) {
        fullscreenOverrideHwnd = null;
      } else if (fullscreenOverrideHwnd !== null && fullscreenOverrideHwnd !== nextHwnd) {
        fullscreenOverrideHwnd = null;
      }
      reconcileRetreatState({
        fromFullscreenExit: wasActive && !nextActive && !opts.initial,
        immediate: Boolean(opts.initial),
      });
    }

    tauriListen("window:fullscreen", (ev) => applyFullscreenEvent(ev.payload, { initial: false }));

    tauriInvoke("get_fullscreen_state")
      .then((snap) => {
        if (snap && snap.active) applyFullscreenEvent(snap, { initial: true });
      })
      .catch(() => {});

    tauriListen("agy:state", (ev) => {
      setBridgeUi(true);
      applyBridgeStatePayload(ev.payload);
    });

    tauriListen("ambient:rim", (ev) => {
      const p = ev.payload;
      if (p && typeof p.r === "number") engine.setAmbientRimColor(p.r, p.g, p.b, p.strength);
    });

    tauriListen("audio:energy", (ev) => {
      const p = ev.payload;
      if (p && typeof p.bass === "number") {
        rig.setAudioBands(p.bass, p.mid, p.high, p.beat, p.rhythm ?? 0, p.tempoHz ?? 0.9);
        if (p.bass + p.mid + p.high + p.beat > 0.04) bumpRenderActivity();
      }
    });

    tauriListen("skins:updated", (ev) => {
      const p = ev.payload;
      if (!p) return;
      syncExternalSkins(p.skins || [], p.activate || null, false);
    });

    tauriListen("tray:command", (ev) => {
      const cmd = ev.payload;
      if (!cmd || typeof cmd !== "object") return;
      if (cmd.type === "toggle_hud") {
        toggleHudVisibility();
      } else if (cmd.type === "toggle_retreat") {
        toggleManualRetreat();
      } else if (cmd.type === "retreat_restore") {
        if (retreatStage !== "visible") hooks.restoreFromRetreat("tray_click");
      } else if (cmd.type === "move_unlocked") {
        if (cmd.value && retreatStage !== "visible") hooks.restoreFromRetreat("move_unlock");
        setMoveUnlocked(Boolean(cmd.value));
      } else if (cmd.type === "reset_window_size") {
        if (retreatStage !== "visible") {
          manualHidden = false;
          fullscreenOverrideHwnd = null;
          enterVisibleStage({ immediate: true, hop: false });
        }
        if (winSizeTimer) {
          clearTimeout(winSizeTimer);
          winSizeTimer = null;
        }
        suppressWindowSizeSaveUntil = performance.now() + 450;
        try { localStorage.removeItem("mechaShark.windowSize"); } catch (_) {}
      } else if (cmd.type === "notify" && cmd.text) {
        showBubble(cmd.text, { statusStyle: true, accentColor: "var(--accent-active)", durationMs: 4200 });
      }
    });

    tauriListen("window:nav-back", (ev) => {
      const src = ev.payload?.source === "mouse" ? "mouse" : "key";
      if (src === "mouse" && xbutton1DomPressActive) {
        clearXbutton1DomPress(0);
        return;
      }
      handleBackInput(src);
    });

    tauriListen("agy:update", (ev) => {
      const p = ev.payload;
      if (p) applyUpdatePayload(p, p.notifyToast !== false);
    });

    tauriInvoke("get_update_status")
      .then((res) => {
        if (res && res.status === "available") {
          applyUpdatePayload(res, false);
        } else if (res && res.currentVersion) {
          updateState.currentVersion = res.currentVersion;
          renderUpdateUi();
        }
      })
      .catch(() => {});

    tauriInvoke("get_bridge_state")
      .then((snap) => {
        if (snap && snap.state) {
          setBridgeUi(true);
          applyBridgeStatePayload(snap);
        }
      })
      .catch(() => {});
  }

  window.MechaSharkWidget = {
    setState: (st, detail = "", bubble = "", bubbleItems = null) =>
      applyState(st, detail, bubble, false, bubbleItems),
    setCharacter: (charId) => applyCharacter(charId, true),
    getCharacter: () => currentCharId,
    getCharacters: () => characterList.map((c) => ({ id: c.id, label: c.label })),
    setVariant: (variantId) => applyVariant(variantId),
    getVariant: () => engine.getVariant(),
    getVariants: () => engine.getVariants(),
    showBubble: (text, durationMs) => showBubble(text, { durationMs }),
    showBubbles: (list, durationMs) => showBubbleSequence(list, { durationMs }),
    hideBubble,
    setCamera: (preset) => applyCamera(preset),
    setTransparent: (on) => applyBackdrop(on ? "transparent" : "studio"),
    setTheme: (theme) => applyTheme(theme, true),
    getTheme: () => currentTheme,
    setMoveUnlocked,
    setFpsCap: (fps) => applyFpsCap(fps),
    setSfxMode: (mode) => {
      sfx.setMode(mode);
      syncSfxUi();
    },
    setSfxVolume: (v) => {
      sfx.setVolume(v);
      syncSfxUi();
    },
    setSuitSmooth: (v) => applySuitFinish(v, engine.suitPattern, true),
    setSuitPattern: (v) => applySuitFinish(engine.suitSmooth, v, true),
    setAmbientRim: (enabled, intensity = engine.rimIntensity) => applyAmbientRim(enabled, intensity, true, true),
    setRimColor: (r, g, b, strength = 0.85) => engine.setAmbientRimColor(r, g, b, strength),
    setAudioReactive: (enabled, sensitivity = rig.audioSensitivity) => applyAudioReactive(enabled, sensitivity, true, true),
    setAudioBands: (bass, mid, high, beat = 0, rhythm = 0, tempoHz = 0.9) =>
      rig.setAudioBands(bass, mid, high, beat, rhythm, tempoHz),
    setGlobalPointer: (dxNorm, dyNorm, distPx = 0) => rig.setGlobalPointer(dxNorm, dyNorm, distPx),
    setAudioAmplitude: (v) => {
      rig.externalAudioAmp = v === null ? null : Number(v);
    },
    pushSpeechChar: (ch) => rig.pushSpeechTextChar(ch),
    isOpaqueAt: (x, y) => engine.isOpaqueAt(x, y),
    simulateIdleTime: (sec) => rig.simulateIdleTime(sec),
    simulateWorkTime: (sec) => rig.simulateWorkTime(sec),
    triggerBlink: () => rig.triggerBlink(),
    setDeterministicSeed: (seed) => rig.setDeterministicSeed(seed),
    setDebugSeams,
    getSeamDiagnostics: async () => (await ensureQaHarness()).evaluateSeamMarkers(engine, manifest),
    stepFixed: (frames = 1, dt = 1 / 60) => {
      const n = Math.max(0, Math.floor(Number(frames) || 0));
      const stepDt = Number(dt) > 0 ? Number(dt) : 1 / 60;
      for (let i = 0; i < n; i++) rig.update(stepDt, stepDt);
      engine.render(stepDt);
      renderDebugIfEnabled();
      return {
        time: rig.time,
        state: rig.stateName,
        blink: rig.blinkValue,
        jaw: rig.springs.jaw.x,
      };
    },
    captureQaMatrix: async (opts = {}) =>
      (await ensureQaHarness()).captureQaMatrix(
        { engine, manifest, rig, canvas, stateOrder: STATE_ORDER, renderDebugIfEnabled },
        opts
      ),
    capturePoseSheet: async (poses, opts = {}) =>
      (await ensureQaHarness()).capturePoseSheet(
        { engine, manifest, rig, canvas, currentCamPreset, applyCamera, renderDebugIfEnabled },
        poses,
        opts
      ),
    getState: () => rig.stateName,
    isBridgeConnected: () => bridgeConnected,
    setDestructionMode: (on) => destruction.setEnabled(Boolean(on)),
    setDestructionTool: (tool) => destruction.setTool(tool),
    setAutoGuard: (on) => destruction.setAutoGuard(Boolean(on)),
    repairAll: () => destruction.repairAll(true),
    getDestructionState: () => destruction.getSnapshot(),
    setRetreat: (hidden, edge = "right") => {
      if (hidden) {
        manualHidden = true;
        fullscreenOverrideHwnd = null;
        enterHideStage({ edge });
      } else {
        hooks.restoreFromRetreat("api");
      }
    },
    triggerRetreatPeek: (kind = "peek_alert", stateKey = "waiting") => {
      if (retreatStage === "visible") manualHidden = true;
      const k = kind === "peek_exit_check" || kind === "peek_test" ? kind : "peek_alert";
      enterPeekStage(k, { stateKey });
    },
    getRetreatState: () => ({
      stage: retreatStage,
      edge: retreatEdge,
      manualHidden,
      autoFullscreenActive,
      autoFullscreenExclusiveD3d,
      dormant: retreatDormant,
    }),
  };

  function isAllowedMessageOrigin(origin) {
    if (!origin) return false;
    if (origin === window.location.origin) return true;
    return /^https?:\/\/(127\.0\.0\.1|localhost|tauri\.localhost)(:\d+)?$/i.test(origin);
  }

  window.addEventListener("message", (ev) => {
    if (!isAllowedMessageOrigin(ev.origin)) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "agy:state" && msg.state) {
      applyState(
        msg.state,
        msg.detail || "",
        msg.bubble || "",
        false,
        Array.isArray(msg.bubbles) ? msg.bubbles : null
      );
    }
    if (msg.type === "agy:bubble") {
      showBubble(Array.isArray(msg.bubbles) ? msg.bubbles : msg.text || "", {
        durationMs: msg.durationMs,
      });
    }
    if (msg.type === "agy:camera" && msg.camera) applyCamera(msg.camera);
    if (msg.type === "agy:audio") rig.externalAudioAmp = msg.amplitude ?? null;
    if (msg.type === "agy:pointer") rig.setGlobalPointer(msg.dxNorm ?? 0, msg.dyNorm ?? 0, msg.distPx ?? 0);
  });

  // Adaptive LTPO-style render loop
  let lastTime = performance.now();
  let lastWallTime = Date.now();
  let nextFrameDue = lastTime;
  let lastEffFps = 60;
  let nativeRafMs = 8.33;
  let lastRawRafNow = 0;
  let fpsFrames = 0;
  let fpsAccum = 0;
  let frameDelayTimer = null;
  let rafScheduled = false;

  function scheduleNextFrame() {
    if (frameDelayTimer) {
      clearTimeout(frameDelayTimer);
      frameDelayTimer = null;
    }
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(frame);
  }

  function scheduleDelayedFrame(delayMs) {
    if (rafScheduled || frameDelayTimer) return;
    frameDelayTimer = setTimeout(() => {
      frameDelayTimer = null;
      scheduleNextFrame();
    }, Math.max(4, Math.floor(delayMs)));
  }

  wakeRenderLoop = (resetClock = true) => {
    if (frameDelayTimer) {
      clearTimeout(frameDelayTimer);
      frameDelayTimer = null;
      const now = performance.now();
      nextFrameDue = now;
      if (resetClock) lastTime = now;
      scheduleNextFrame();
      return;
    }
    if (resetClock || !rafScheduled) {
      const now = performance.now();
      nextFrameDue = now;
      if (resetClock) lastTime = now;
      scheduleNextFrame();
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && desktopVisible && !retreatDormant) {
      wakeRenderLoop(true);
    }
  });

  function computeEffectiveFps(now) {
    const camSettling =
      Math.abs(engine.camera.zoom - engine.cameraTarget.zoom) > 0.002 ||
      Math.abs(engine.camera.centerX - engine.cameraTarget.centerX) > 0.001 ||
      Math.abs(engine.camera.centerY - engine.cameraTarget.centerY) > 0.001 ||
      Math.abs(engine.viewBottomInset - engine.viewBottomInsetTarget) > 0.001 ||
      Math.abs(engine.viewBottomInsetVel) > 0.005 ||
      engine.isRetreatAnimating();

    if (hooks.isRetreatPeekStage() && !camSettling) {
      if (peekRestoreHover && targetFps >= 60) return targetFps;
      return Math.min(targetFps, 30);
    }

    if (targetFps >= 120) {
      const boostTrigger =
        pointerDown ||
        camSettling ||
        now - lastBoostAt < 650 ||
        rig.isHighMotion();
      if (boostTrigger) boostHoldUntil = Math.max(boostHoldUntil, now + 550);
      if (boostTrigger || now < boostHoldUntil) return 120;
      if (rig.stateName === "sleeping") return 15;
      if (rig.stateName === "drowsy") return 30;
      return 60;
    }

    const activeState =
      rig.stateName !== "idle" && rig.stateName !== "drowsy" && rig.stateName !== "sleeping";
    const recentlyInteracted = now - lastInteractionAt < 2500;
    if (pointerDown || bubbles.count > 0 || activeState || camSettling || recentlyInteracted) {
      return targetFps;
    }
    if (rig.stateName === "sleeping") return Math.min(targetFps, 15);
    if (rig.stateName === "drowsy") return Math.min(targetFps, 24);
    return Math.min(targetFps, 30);
  }

  function frame(now) {
    rafScheduled = false;
    const wallNow = Date.now();
    if (document.hidden || !desktopVisible || retreatDormant) {
      const hiddenDt = Math.max(0, (wallNow - lastWallTime) / 1000);
      lastWallTime = wallNow;
      lastTime = now;
      nextFrameDue = now;
      if (hiddenDt > 0) rig.advanceWallClock(hiddenDt);
      return;
    }

    if (lastRawRafNow > 0) {
      const rawDelta = now - lastRawRafNow;
      if (rawDelta >= 2.0 && rawDelta <= 22.0) {
        nativeRafMs += (rawDelta - nativeRafMs) * 0.15;
      }
    }
    lastRawRafNow = now;

    const effFps = computeEffectiveFps(now);
    if (effFps > lastEffFps) {
      nextFrameDue = now;
      fpsFrames = 0;
      fpsAccum = 0;
    }
    lastEffFps = effFps;
    const targetMs = 1000 / Math.max(10, effFps);
    const nativeUncapped = effFps >= 120 && nativeRafMs >= 6.4;
    const tol = Math.min(2.5, targetMs * 0.22);
    if (!nativeUncapped && now + tol < nextFrameDue) {
      if (effFps >= 58) scheduleNextFrame();
      else scheduleDelayedFrame(Math.max(4, nextFrameDue - now - 3));
      return;
    }

    const dt = Math.max(0, (now - lastTime) / 1000);
    const wallDt = Math.max(0, (wallNow - lastWallTime) / 1000);
    lastTime = now;
    lastWallTime = wallNow;

    if (!isSwitchingCharacter) {
      rig.update(dt, wallDt);
      engine.render(dt);
      renderDebugIfEnabled();
    }

    fpsFrames++;
    fpsAccum += dt;
    if (fpsAccum >= 0.25) {
      currentFpsDisplay = `${Math.round(fpsFrames / fpsAccum)} fps`;
      if (!document.body.classList.contains("hud-hidden")) {
        if (fpsLabel) fpsLabel.textContent = currentFpsDisplay;
        if (fpsLabelSub) fpsLabelSub.textContent = currentFpsDisplay;
        refreshStateStatusTooltip();
      }
      fpsFrames = 0;
      fpsAccum = 0;
    }

    nextFrameDue = nativeUncapped
      ? now
      : now - nextFrameDue > targetMs * 2
      ? now + targetMs
      : nextFrameDue + targetMs;
    if (effFps >= 58) scheduleNextFrame();
    else scheduleDelayedFrame(Math.max(4, nextFrameDue - now - 4));
  }

  scheduleNextFrame();
}

export function handleBootFailure(err) {
  console.error(err);
  if (isTauri) {
    tauriInvoke("log_frontend_event", {
      kind: "boot_error",
      detail: String(err?.stack || err?.message || err),
    }).catch(() => {});
  }
  const hint = isTauri
    ? ""
    : "\n\nMake sure you serve the project root via HTTP (e.g. python -m http.server 8000).";
  showError(`Viewer failed to start:\n${err?.message || String(err)}${hint}`);
}
