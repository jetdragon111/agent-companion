/**
 * sfx.js — Zero-dependency procedural Web Audio API sound effects for Mecha-Shark,
 * with optional CC0 audio buffer override (`registerCustomSound`).
 *
 * Modes:
 *   - "mute"   : Silent
 *   - "alerts" : Done/Error state alerts + direct touch/poke/pet/wake-up SFX (default)
 *   - "all"    : All state cues + gentle working ticks + touch interactions
 */

const ALERT_EVENTS = new Set([
  "state_done",
  "state_error",
  "state_waiting",
  "touch_pat",
  "touch_armor",
  "touch_muscle",
  "touch_tail",
  "touch_startle",
  "dmg_hammer",
  "dmg_guard",
  "dmg_laser",
  "dmg_railgun",
  "dmg_shock",
  "dmg_breach",
  "dmg_fault",
  "dmg_fire",
  "dmg_flame",
  "dmg_sticky_throw",
  "dmg_sticky_attach",
  "dmg_sticky_beep",
  "dmg_explosion",
  "dmg_sever",
  "dmg_repair",
  "retreat_land",
]);

export class MechaSharkSFX {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.noiseBuffer = null;
    this.customBuffers = new Map();

    // Load persisted user preferences safely
    let savedMode = "alerts";
    let savedVol = 0.55;
    try {
      const m = localStorage.getItem("mechaShark.sfxMode");
      if (m === "mute" || m === "alerts" || m === "all") savedMode = m;
      const v = parseFloat(localStorage.getItem("mechaShark.sfxVolume"));
      if (!Number.isNaN(v)) savedVol = Math.max(0, Math.min(1, v));
    } catch (_) {}

    this.mode = savedMode;
    this.volume = savedVol;
    this._unlocked = false;
    this._suspendTimer = null;
    this._lastEndTime = 0;
  }

  _cancelIdleSuspend() {
    if (this._suspendTimer) {
      clearTimeout(this._suspendTimer);
      this._suspendTimer = null;
    }
  }

  _scheduleIdleSuspend(delayMs = 2600) {
    this._cancelIdleSuspend();
    if (!this.ctx) return;
    this._suspendTimer = setTimeout(() => {
      this._suspendTimer = null;
      if (!this.ctx || this.ctx.state !== "running") return;
      if (this.mode === "mute" || this.volume <= 0.005 || this.ctx.currentTime >= this._lastEndTime - 0.05) {
        this.ctx.suspend().catch(() => {});
      } else {
        const remMs = Math.max(250, Math.ceil((this._lastEndTime - this.ctx.currentTime) * 1000) + 200);
        this._scheduleIdleSuspend(remMs);
      }
    }, Math.max(80, delayMs));
  }

  _ensureContext(allowCreate = true) {
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return true;
    }
    if (!allowCreate) return false;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      if (typeof this.ctx.createDynamicsCompressor === "function") {
        this._limiter = this.ctx.createDynamicsCompressor();
        this._limiter.threshold.value = -3;
        this._limiter.knee.value = 6;
        this._limiter.ratio.value = 12;
        this._limiter.attack.value = 0.002;
        this._limiter.release.value = 0.09;
        this.masterGain.connect(this._limiter);
        this._limiter.connect(this.ctx.destination);
      } else {
        this.masterGain.connect(this.ctx.destination);
      }
      this._buildNoiseBuffer();
      return true;
    } catch (_) {
      return false;
    }
  }

  /** Call on first user pointer/key gesture to unlock AudioContext cleanly. */
  unlock() {
    this._unlocked = true;
    if (this.mode !== "mute" && this.volume > 0.005) {
      this._ensureContext(true);
      this._scheduleIdleSuspend(3000);
    }
  }

  setMode(mode) {
    if (mode !== "mute" && mode !== "alerts" && mode !== "all") return;
    this.mode = mode;
    if (mode === "mute" && this.ctx && this.ctx.state === "running") {
      this._scheduleIdleSuspend(100);
    }
    try {
      localStorage.setItem("mechaShark.sfxMode", mode);
    } catch (_) {}
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
      if (this.volume <= 0.005 && this.ctx.state === "running") {
        this._scheduleIdleSuspend(120);
      }
    }
    try {
      localStorage.setItem("mechaShark.sfxVolume", String(this.volume));
    } catch (_) {}
  }

  /** Optional hook to override any procedural SFX with a CC0 audio file URL. */
  async registerCustomSound(eventName, url) {
    if (!this._ensureContext()) return false;
    const res = await fetch(url);
    if (!res.ok) return false;
    const arr = await res.arrayBuffer();
    const buf = await this.ctx.decodeAudioData(arr);
    this.customBuffers.set(eventName, buf);
    return true;
  }

  _buildNoiseBuffer() {
    const sr = this.ctx.sampleRate;
    const len = Math.floor(sr * 1.0);
    const buf = this.ctx.createBuffer(1, len, sr);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      ch[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buf;
  }

  play(eventName, meta = {}) {
    if (this.mode === "mute" || this.volume <= 0.005) return;
    if (this.mode === "alerts" && !ALERT_EVENTS.has(eventName)) return;
    if (!this._ensureContext(this._unlocked)) return;
    if (this.ctx.state === "running") {
      this._playNow(eventName, meta);
      return;
    }
    if (this.ctx.state === "suspended") {
      const queuedAt = performance.now();
      this.ctx
        .resume()
        .then(() => {
          if (
            this.ctx &&
            this.ctx.state === "running" &&
            performance.now() - queuedAt < 250 &&
            this.mode !== "mute" &&
            this.volume > 0.005 &&
            (this.mode !== "alerts" || ALERT_EVENTS.has(eventName))
          ) {
            this._playNow(eventName, meta);
          }
        })
        .catch(() => {});
    }
  }

  _playNow(eventName, meta = {}) {
    this._cancelIdleSuspend();
    // Play custom CC0 buffer if registered
    if (this.customBuffers.has(eventName)) {
      const buf = this.customBuffers.get(eventName);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.masterGain);
      src.start();
      const endAt = this.ctx.currentTime + (buf?.duration || 0.5);
      if (endAt > this._lastEndTime) this._lastEndTime = endAt;
      this._scheduleIdleSuspend(Math.ceil((endAt - this.ctx.currentTime) * 1000) + 2200);
      return;
    }

    const now = this.ctx.currentTime;
    const happy = Math.max(0, Math.min(100, meta.happiness ?? 25)) / 100;

    switch (eventName) {
      case "state_thinking":
        this._playThinking(now);
        break;
      case "state_working":
        this._playWorking(now, 0.13);
        break;
      case "state_responding":
        this._playResponding(now);
        break;
      case "state_done":
        this._playDone(now, happy);
        break;
      case "state_error":
        this._playError(now);
        break;
      case "state_waiting":
        this._playWaiting(now);
        break;
      case "touch_pat":
        this._playPatPurr(now, happy);
        break;
      case "touch_armor":
        this._playArmorTap(now);
        break;
      case "touch_muscle":
        this._playMuscleBounce(now, meta);
        break;
      case "touch_tail":
        this._playTailWhoosh(now);
        break;
      case "touch_startle":
        this._playStartle(now);
        break;
      case "dmg_hammer":
        this._playDmgHammer(now, meta);
        break;
      case "dmg_guard":
        this._playDmgGuard(now);
        break;
      case "dmg_laser":
        this._playDmgLaser(now);
        break;
      case "dmg_railgun":
        this._playDmgRailgun(now);
        break;
      case "dmg_shock":
        this._playDmgShock(now);
        break;
      case "dmg_breach":
        this._playDmgBreach(now);
        break;
      case "dmg_fault":
        this._playDmgFault(now);
        break;
      case "dmg_fire":
        this._playDmgFire(now);
        break;
      case "dmg_flame":
        this._playDmgFlame(now);
        break;
      case "dmg_sticky_throw":
        this._playDmgStickyThrow(now);
        break;
      case "dmg_sticky_attach":
        this._playDmgStickyAttach(now);
        break;
      case "dmg_sticky_beep":
        this._playDmgStickyBeep(now, meta);
        break;
      case "dmg_explosion":
        this._playDmgExplosion(now);
        break;
      case "dmg_sever":
        this._playDmgSever(now);
        break;
      case "dmg_repair":
        this._playDmgRepair(now);
        break;
      case "retreat_land":
        this._playRetreatLand(now);
        break;
      default:
        break;
    }
    const remMs = Math.max(0, Math.ceil((this._lastEndTime - this.ctx.currentTime) * 1000));
    this._scheduleIdleSuspend(remMs + 2200);
  }

  _tone(t0, dur, freqStart, freqEnd, type, peakGain, attack = 0.01) {
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + dur);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peakGain, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.onended = () => {
      try { osc.disconnect(); g.disconnect(); } catch (_) {}
    };
    osc.start(t0);
    const stopAt = t0 + dur + 0.02;
    osc.stop(stopAt);
    if (stopAt > this._lastEndTime) this._lastEndTime = stopAt;
  }

  _noise(t0, dur, filterType, freqStart, freqEnd, q, peakGain, attack = 0.008) {
    if (!this.noiseBuffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = filterType;
    filt.Q.value = q;
    filt.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd !== freqStart) {
      filt.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), t0 + dur);
    }
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peakGain, t0 + Math.min(attack, dur * 0.45));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(filt);
    filt.connect(g);
    g.connect(this.masterGain);
    src.onended = () => {
      try { src.disconnect(); filt.disconnect(); g.disconnect(); } catch (_) {}
    };
    const maxOffset = Math.max(0, this.noiseBuffer.duration - dur - 0.05);
    const startOffset = maxOffset > 0 ? Math.random() * maxOffset : 0;
    src.start(t0, startOffset);
    const stopAt = t0 + dur + 0.02;
    src.stop(stopAt);
    if (stopAt > this._lastEndTime) this._lastEndTime = stopAt;
  }

  _playThinking(now) {
    // Soft warm sonar ping
    this._tone(now, 0.30, 225, 190, "sine", 0.14, 0.032);
    this._tone(now + 0.04, 0.24, 450, 380, "triangle", 0.045, 0.028);
  }

  _playWorking(now, gain) {
    // Gentle low-fatigue data micro-tick
    this._tone(now, 0.048, 740, 960, "sine", gain, 0.008);
    this._tone(now + 0.042, 0.042, 980, 860, "sine", gain * 0.62, 0.008);
  }

  _playResponding(now) {
    // Clean 2-note ascending comm-link beep
    this._tone(now, 0.08, 620, 640, "sine", 0.16, 0.008);
    this._tone(now + 0.075, 0.11, 880, 920, "sine", 0.18, 0.008);
  }

  _playDone(now, happy) {
    // Uplifting 3-note mecha chime + brief hydraulic release hiss
    const notes = happy > 0.55 ? [587.33, 739.99, 880.0, 1174.66] : [523.25, 659.25, 783.99];
    notes.forEach((f, idx) => {
      const t = now + idx * 0.068;
      this._tone(t, 0.28, f, f * 1.005, "triangle", 0.22, 0.008);
      this._tone(t, 0.18, f * 2, f * 2, "sine", 0.07, 0.006);
    });
    // Crisp pneumatic release hiss
    this._noise(now + 0.12, 0.19, "highpass", 2800, 5200, 1.2, 0.09);
  }

  _playError(now) {
    // Crackling electrical short burst + 2-pulse low warning buzz
    this._noise(now, 0.14, "bandpass", 2600, 900, 2.0, 0.30);
    this._noise(now + 0.11, 0.09, "highpass", 3400, 1800, 1.4, 0.18);
    this._tone(now + 0.02, 0.14, 175, 132, "sawtooth", 0.16, 0.008);
    this._tone(now + 0.19, 0.18, 150, 108, "sawtooth", 0.18, 0.008);
  }

  _playWaiting(now) {
    // Polite, attentive 2-note notification ping for user input / permission prompt
    this._tone(now, 0.13, 554.37, 560.0, "sine", 0.14, 0.012);
    this._tone(now + 0.11, 0.22, 739.99, 744.0, "triangle", 0.12, 0.012);
    this._tone(now + 0.11, 0.18, 1479.98, 1479.98, "sine", 0.035, 0.010);
  }

  _playPatPurr(now, happy) {
    // Tactile brushed-titanium armor stroke + subtle hollow alloy resonance (calm, non-musical)
    const j = 0.94 + Math.random() * 0.12;
    // Silky brushed-metal surface glide
    this._noise(now, 0.155, "bandpass", 1950 * j, 2900 * j, 2.3, 0.078, 0.028);
    this._noise(now + 0.01, 0.135, "bandpass", 960 * j, 1420 * j, 1.9, 0.056, 0.026);
    // Faint sympathetic metallic hull ring (inharmonic alloy partials, very quiet)
    this._tone(now + 0.014, 0.19, 555 * j, 528 * j, "sine", 0.024, 0.022);
    this._tone(now + 0.018, 0.15, 1285 * j, 1230 * j, "sine", 0.013, 0.018);
    // Whisper-soft contented low standby warmth (warmer when happy, no buzzing LFO)
    const baseWarm = 146 + happy * 26;
    this._tone(now + 0.016, 0.24, baseWarm, baseWarm * 1.03, "sine", 0.026, 0.036);
  }

  _playArmorTap(now) {
    // Metallic armored hull knock (inharmonic resonant ping)
    this._tone(now, 0.09, 340, 210, "triangle", 0.24, 0.003);
    this._tone(now, 0.06, 890, 740, "sine", 0.11, 0.002);
    this._noise(now, 0.035, "bandpass", 1800, 1200, 2.5, 0.12);
  }

  _playMuscleBounce(now, meta = {}) {
    // Tactile matte nanosuit / neoprene polymer contact (no boomy drum pitch-drop)
    const jitter = 0.93 + Math.random() * 0.14;
    if (meta && meta.gesture === "rub") {
      // Smooth synthetic fabric glide stroke
      this._noise(now, 0.13, "bandpass", 880 * jitter, 1280 * jitter, 1.5, 0.105, 0.026);
      this._noise(now, 0.11, "bandpass", 340 * jitter, 430 * jitter, 1.2, 0.060, 0.024);
      return;
    }
    // Soft damped polymer-suit press: subtle fabric contact + gentle upward cushioned give
    this._noise(now, 0.075, "bandpass", 720 * jitter, 440 * jitter, 1.5, 0.135, 0.011);
    this._noise(now, 0.045, "bandpass", 1900 * jitter, 1220 * jitter, 1.3, 0.048, 0.007);

    const osc = this.ctx.createOscillator();
    const lp = this.ctx.createBiquadFilter();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(195 * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(232 * jitter, now + 0.075);
    lp.type = "lowpass";
    lp.frequency.value = 340;
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.062, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.088);
    osc.connect(lp);
    lp.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.105);
    this._lastEndTime = Math.max(this._lastEndTime, now + 0.11);
  }

  _playTailWhoosh(now) {
    // Fast hydraulic servo whip whoosh
    this._noise(now, 0.17, "bandpass", 420, 1950, 2.4, 0.22);
    this._tone(now, 0.14, 210, 420, "sine", 0.12, 0.01);
  }

  _playStartle(now) {
    // Quick startled servo chirp + short hydraulic snap
    this._tone(now, 0.07, 460, 860, "triangle", 0.22, 0.004);
    this._tone(now + 0.06, 0.11, 310, 220, "sawtooth", 0.11, 0.005);
    this._noise(now + 0.01, 0.08, "bandpass", 2200, 1100, 2.0, 0.15);
  }

  _playDmgHammer(now, meta = {}) {
    const j = 0.92 + Math.random() * 0.16;
    // Heavy kinetic alloy slam + metallic plate ring
    this._tone(now, 0.16, 138 * j, 46 * j, "triangle", 0.34, 0.002);
    this._tone(now, 0.14, 480 * j, 310 * j, "sine", 0.16, 0.002);
    this._tone(now + 0.006, 0.18, 1120 * j, 960 * j, "sine", meta.breach ? 0.12 : 0.08, 0.002);
    this._noise(now, 0.085, "bandpass", 1550 * j, 620 * j, 1.7, 0.28, 0.002);
  }

  _playDmgGuard(now) {
    const j = 0.95 + Math.random() * 0.10;
    // Crisp titanium forearm shield deflection clang
    this._tone(now, 0.24, 920 * j, 810 * j, "triangle", 0.22, 0.002);
    this._tone(now, 0.22, 1680 * j, 1520 * j, "sine", 0.13, 0.002);
    this._tone(now, 0.09, 260 * j, 140 * j, "sine", 0.18, 0.002);
    this._noise(now, 0.06, "highpass", 2400 * j, 1800 * j, 1.5, 0.20, 0.002);
  }

  _playDmgLaser(now) {
    const j = 0.90 + Math.random() * 0.20;
    // Focused plasma / laser cutting sizzle
    this._noise(now, 0.11, "bandpass", 3400 * j, 2200 * j, 2.6, 0.18, 0.005);
    this._tone(now, 0.10, 620 * j, 540 * j, "sawtooth", 0.055, 0.006);
  }

  _playDmgRailgun(now) {
    const j = 0.94 + Math.random() * 0.12;
    // High-velocity electromagnetic crack + piercing metallic snap
    this._noise(now, 0.095, "highpass", 1900 * j, 750 * j, 1.1, 0.34, 0.001);
    this._tone(now, 0.12, 1480 * j, 210 * j, "sawtooth", 0.18, 0.001);
    this._tone(now, 0.17, 170 * j, 52 * j, "triangle", 0.30, 0.002);
  }

  _playDmgShock(now) {
    const j = 0.90 + Math.random() * 0.20;
    // Crackling high-voltage arc discharge
    this._noise(now, 0.14, "bandpass", 3100 * j, 1200 * j, 2.4, 0.24, 0.003);
    this._tone(now, 0.15, 118 * j, 96 * j, "sawtooth", 0.14, 0.004);
    this._tone(now + 0.03, 0.10, 236 * j, 188 * j, "square", 0.06, 0.004);
  }

  _playDmgBreach(now) {
    // Shearing armor-plate fracture crunch
    this._noise(now, 0.13, "bandpass", 2100, 680, 1.6, 0.24, 0.003);
    this._tone(now + 0.02, 0.14, 720, 340, "triangle", 0.13, 0.003);
  }

  _playDmgFault(now) {
    // Short-circuit spark + dropping servo power-down whine
    this._noise(now, 0.11, "highpass", 2900, 1400, 2.0, 0.19, 0.003);
    this._tone(now + 0.02, 0.24, 520, 140, "sawtooth", 0.11, 0.008);
  }

  _playDmgFire(now) {
    // Igniting flame whoosh + hot crackle
    this._noise(now, 0.24, "bandpass", 620, 1450, 1.1, 0.22, 0.015);
    this._noise(now + 0.05, 0.14, "highpass", 2400, 3200, 1.8, 0.10, 0.006);
  }

  _playDmgFlame(now) {
    // Pressurized flamethrower gas-jet roar + crisp thermal sizzle
    const j = 0.92 + Math.random() * 0.16;
    this._noise(now, 0.15, "bandpass", 520 * j, 1080 * j, 0.9, 0.20, 0.014);
    this._noise(now, 0.12, "highpass", 2200 * j, 3100 * j, 1.5, 0.08, 0.010);
  }

  _playDmgStickyThrow(now) {
    // Snappy mechanical throw whoosh
    this._noise(now, 0.09, "bandpass", 700, 1900, 2.0, 0.14, 0.006);
    this._tone(now, 0.08, 320, 580, "sine", 0.08, 0.006);
  }

  _playDmgStickyAttach(now) {
    // Magnetic clamp clack + short arming chirp
    this._tone(now, 0.05, 420, 180, "triangle", 0.22, 0.002);
    this._noise(now, 0.035, "bandpass", 2200, 1100, 2.2, 0.15, 0.002);
    this._tone(now + 0.045, 0.065, 1180, 1340, "sine", 0.11, 0.004);
  }

  _playDmgStickyBeep(now, meta = {}) {
    // Accelerating countdown warning beep
    const u = Math.max(0, Math.min(1, Number(meta?.urgency) || 0));
    const freq = 1080 + u * 620;
    this._tone(now, 0.055, freq, freq * 1.02, "square", 0.055 + u * 0.03, 0.003);
  }

  _playDmgExplosion(now) {
    // Deep concussive sticky-bomb blast: sub-bass shock thump + sharp blast crack + metallic hull ring + shrapnel rumble
    this._tone(now, 0.46, 98, 24, "sine", 0.52, 0.002);
    this._tone(now, 0.36, 148, 32, "triangle", 0.40, 0.002);
    this._tone(now, 0.22, 240, 52, "sawtooth", 0.22, 0.002);
    this._noise(now, 0.10, "highpass", 1800, 620, 0.9, 0.42, 0.001);
    this._noise(now, 0.52, "lowpass", 1950, 180, 0.85, 0.46, 0.003);
    this._noise(now + 0.05, 0.34, "bandpass", 1400, 520, 1.1, 0.22, 0.008);
  }

  _playDmgSever(now) {
    // Heavy metallic joint shear + pneumatic hose rupture hiss + spark snap
    this._noise(now, 0.22, "bandpass", 2400, 580, 1.5, 0.30, 0.002);
    this._tone(now, 0.18, 680, 150, "sawtooth", 0.22, 0.002);
    this._tone(now + 0.01, 0.16, 1320, 420, "triangle", 0.14, 0.002);
    this._noise(now + 0.08, 0.24, "highpass", 2800, 4400, 1.3, 0.14, 0.012);
  }

  _playDmgRepair(now) {
    // Clean ascending diagnostic chime + pneumatic seal lock
    [440, 587.33, 880].forEach((f, idx) => {
      const t = now + idx * 0.055;
      this._tone(t, 0.20, f, f * 1.01, "triangle", 0.16, 0.008);
    });
    this._noise(now + 0.09, 0.12, "highpass", 2600, 4800, 1.4, 0.07, 0.006);
  }

  _playRetreatLand(now) {
    // Weighty mecha boot touchdown thud + armored knee hydraulic settle
    this._tone(now, 0.13, 112, 42, "triangle", 0.22, 0.003);
    this._tone(now, 0.11, 74, 34, "sine", 0.20, 0.004);
    this._noise(now, 0.065, "bandpass", 620, 260, 1.5, 0.13, 0.003);
    this._noise(now + 0.035, 0.095, "highpass", 2400, 4200, 1.3, 0.045, 0.010);
    this._tone(now + 0.045, 0.10, 320, 430, "sine", 0.04, 0.010);
  }
}
