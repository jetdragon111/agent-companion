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
  "touch_pat",
  "touch_armor",
  "touch_muscle",
  "touch_tail",
  "touch_startle",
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
  }

  _ensureContext() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return true;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(this.ctx.destination);
      this._buildNoiseBuffer();
      return true;
    } catch (_) {
      return false;
    }
  }

  /** Call on first user pointer/key gesture to unlock AudioContext cleanly. */
  unlock() {
    this._ensureContext();
  }

  setMode(mode) {
    if (mode !== "mute" && mode !== "alerts" && mode !== "all") return;
    this.mode = mode;
    try {
      localStorage.setItem("mechaShark.sfxMode", mode);
    } catch (_) {}
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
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
    if (!this._ensureContext()) return;
    if (this.ctx.state !== "running") return;

    // Play custom CC0 buffer if registered
    if (this.customBuffers.has(eventName)) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.customBuffers.get(eventName);
      src.connect(this.masterGain);
      src.start();
      return;
    }

    const now = this.ctx.currentTime;
    const happy = Math.max(0, Math.min(100, meta.happiness ?? 25)) / 100;

    switch (eventName) {
      case "state_thinking":
        this._playThinking(now);
        break;
      case "state_working":
        this._playWorking(now, 0.22);
        break;
      case "work_tick":
        this._playWorking(now, 0.09);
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
      case "touch_pat":
        this._playPatPurr(now, happy);
        break;
      case "touch_armor":
        this._playArmorTap(now);
        break;
      case "touch_muscle":
        this._playMuscleBounce(now);
        break;
      case "touch_tail":
        this._playTailWhoosh(now);
        break;
      case "touch_startle":
        this._playStartle(now);
        break;
      default:
        break;
    }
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
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  _noise(t0, dur, filterType, freqStart, freqEnd, q, peakGain) {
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
    g.gain.linearRampToValueAtTime(peakGain, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(filt);
    filt.connect(g);
    g.connect(this.masterGain);
    src.start(t0);
    src.stop(t0 + dur + 0.02);
  }

  _playThinking(now) {
    // Low warm sonar ping
    this._tone(now, 0.34, 240, 195, "sine", 0.22, 0.025);
    this._tone(now + 0.04, 0.28, 480, 390, "triangle", 0.08, 0.02);
  }

  _playWorking(now, gain) {
    // Crisp high-tech data micro-tick
    this._tone(now, 0.045, 920, 1280, "triangle", gain, 0.004);
    this._tone(now + 0.04, 0.038, 1340, 1120, "sine", gain * 0.7, 0.004);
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

  _playPatPurr(now, happy) {
    // Soft low robotic motor purr hum (warmer pitch when happy)
    const base = 96 + happy * 32;
    const osc = this.ctx.createOscillator();
    const lfo = this.ctx.createOscillator();
    const lfoGain = this.ctx.createGain();
    const g = this.ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(base, now);
    osc.frequency.linearRampToValueAtTime(base * 1.12, now + 0.28);

    lfo.type = "sine";
    lfo.frequency.value = 24;
    lfoGain.gain.value = 0.06;

    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.18, now + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);

    lfo.connect(lfoGain);
    lfoGain.connect(g.gain);
    osc.connect(g);
    g.connect(this.masterGain);

    osc.start(now);
    lfo.start(now);
    osc.stop(now + 0.36);
    lfo.stop(now + 0.36);
  }

  _playArmorTap(now) {
    // Metallic armored hull knock (inharmonic resonant ping)
    this._tone(now, 0.09, 340, 210, "triangle", 0.24, 0.003);
    this._tone(now, 0.06, 890, 740, "sine", 0.11, 0.002);
    this._noise(now, 0.035, "bandpass", 1800, 1200, 2.5, 0.12);
  }

  _playMuscleBounce(now) {
    // Elastic rubbery synthetic-muscle low bounce ("boomp-bloop")
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(145, now);
    osc.frequency.exponentialRampToValueAtTime(92, now + 0.055);
    osc.frequency.exponentialRampToValueAtTime(178, now + 0.16);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.28, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.20);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.22);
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
}
