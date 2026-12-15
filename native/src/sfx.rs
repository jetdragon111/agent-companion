//! Lightweight procedural native SFX synthesizer on `cpal` (1:1 port of `viewer/sfx.js`).
//! Synthesizes oscillators + filtered white-noise voices lazily on a lock-free audio thread
//! with near-zero idle CPU and zero external audio assets.

use crate::math::FastRng;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::f32::consts::TAU;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SfxMode {
    Mute,
    Alerts,
    All,
}

impl SfxMode {
    pub fn as_str(self) -> &'static str {
        match self {
            SfxMode::Mute => "mute",
            SfxMode::Alerts => "alerts",
            SfxMode::All => "all",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "mute" => SfxMode::Mute,
            "all" => SfxMode::All,
            _ => SfxMode::Alerts,
        }
    }
}

#[derive(Clone, Copy)]
enum WaveKind {
    Sine,
    Triangle,
    Sawtooth,
}

#[derive(Clone, Copy)]
enum FilterKind {
    None,
    Lowpass,
    Highpass,
    Bandpass,
}

struct Voice {
    delay_sec: f32,
    elapsed: f32,
    duration: f32,
    attack: f32,
    peak_gain: f32,
    freq_start: f32,
    freq_end: f32,
    wave: Option<WaveKind>,
    phase: f32,
    filter: FilterKind,
    filter_q: f32,
    // Biquad state
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

impl Voice {
    fn tone(delay: f32, dur: f32, f0: f32, f1: f32, wave: WaveKind, gain: f32, attack: f32) -> Self {
        Self {
            delay_sec: delay,
            elapsed: 0.0,
            duration: dur.max(0.01),
            attack: attack.min(dur * 0.48).max(0.001),
            peak_gain: gain,
            freq_start: f0.max(20.0),
            freq_end: f1.max(20.0),
            wave: Some(wave),
            phase: 0.0,
            filter: FilterKind::None,
            filter_q: 1.0,
            x1: 0.0, x2: 0.0, y1: 0.0, y2: 0.0,
        }
    }

    fn noise(delay: f32, dur: f32, filter: FilterKind, f0: f32, f1: f32, q: f32, gain: f32, attack: f32) -> Self {
        Self {
            delay_sec: delay,
            elapsed: 0.0,
            duration: dur.max(0.01),
            attack: attack.min(dur * 0.48).max(0.001),
            peak_gain: gain,
            freq_start: f0.max(40.0),
            freq_end: f1.max(40.0),
            wave: None,
            phase: 0.0,
            filter,
            filter_q: q.max(0.5),
            x1: 0.0, x2: 0.0, y1: 0.0, y2: 0.0,
        }
    }

    fn next_sample(&mut self, sr: f32, rng: &mut FastRng) -> Option<f32> {
        let dt = 1.0 / sr;
        if self.delay_sec > 0.0 {
            self.delay_sec -= dt;
            return Some(0.0);
        }
        if self.elapsed >= self.duration {
            return None;
        }
        let t = self.elapsed / self.duration;
        self.elapsed += dt;

        // Exponential frequency ramp
        let freq = self.freq_start * (self.freq_end / self.freq_start).powf(t);

        // Linear attack + exponential decay envelope
        let env = if self.elapsed < self.attack {
            self.peak_gain * (self.elapsed / self.attack)
        } else {
            let decay_t = ((self.elapsed - self.attack) / (self.duration - self.attack).max(0.001)).clamp(0.0, 1.0);
            self.peak_gain * (0.0005f32).powf(decay_t)
        };

        let raw = if let Some(w) = self.wave {
            self.phase = (self.phase + freq * dt).fract();
            match w {
                WaveKind::Sine => (self.phase * TAU).sin(),
                WaveKind::Triangle => 1.0 - 4.0 * (self.phase - 0.5).abs(),
                WaveKind::Sawtooth => 2.0 * self.phase - 1.0,
            }
        } else {
            rng.range(-1.0, 1.0)
        };

        let filtered = match self.filter {
            FilterKind::None => raw,
            kind => {
                let w0 = (TAU * freq.min(sr * 0.45)) / sr;
                let (sin_w, cos_w) = w0.sin_cos();
                let alpha = sin_w / (2.0 * self.filter_q);
                let (b0, b1, b2, a0, a1, a2) = match kind {
                    FilterKind::Lowpass => (
                        (1.0 - cos_w) * 0.5,
                        1.0 - cos_w,
                        (1.0 - cos_w) * 0.5,
                        1.0 + alpha,
                        -2.0 * cos_w,
                        1.0 - alpha,
                    ),
                    FilterKind::Highpass => (
                        (1.0 + cos_w) * 0.5,
                        -(1.0 + cos_w),
                        (1.0 + cos_w) * 0.5,
                        1.0 + alpha,
                        -2.0 * cos_w,
                        1.0 - alpha,
                    ),
                    FilterKind::Bandpass => (
                        alpha,
                        0.0,
                        -alpha,
                        1.0 + alpha,
                        -2.0 * cos_w,
                        1.0 - alpha,
                    ),
                    FilterKind::None => unreachable!(),
                };
                let y = (b0 / a0) * raw + (b1 / a0) * self.x1 + (b2 / a0) * self.x2
                    - (a1 / a0) * self.y1
                    - (a2 / a0) * self.y2;
                self.x2 = self.x1;
                self.x1 = raw;
                self.y2 = self.y1;
                self.y1 = y;
                y
            }
        };

        Some(filtered * env)
    }
}

struct MixerState {
    voices: Vec<Voice>,
    volume: f32,
}

pub struct SfxEngine {
    pub mode: SfxMode,
    pub volume: f32,
    mixer: Arc<Mutex<MixerState>>,
    _stream: Option<cpal::Stream>,
    rng: FastRng,
}

fn is_alert_event(ev: &str) -> bool {
    matches!(
        ev,
        "state_done"
            | "state_error"
            | "state_waiting"
            | "touch_pat"
            | "touch_armor"
            | "touch_muscle"
            | "touch_tail"
            | "touch_startle"
    )
}

impl SfxEngine {
    pub fn new(mode: SfxMode, volume: f32) -> Self {
        let vol = volume.clamp(0.0, 1.0);
        let mixer = Arc::new(Mutex::new(MixerState {
            voices: Vec::with_capacity(32),
            volume: vol,
        }));
        let stream = Self::init_stream(Arc::clone(&mixer));
        Self {
            mode,
            volume: vol,
            mixer,
            _stream: stream,
            rng: FastRng::from_time(),
        }
    }

    fn init_stream(mixer: Arc<Mutex<MixerState>>) -> Option<cpal::Stream> {
        let host = cpal::default_host();
        let device = host.default_output_device()?;
        let config = device.default_output_config().ok()?;
        let sr = config.sample_rate() as f32;
        let channels = config.channels() as usize;
        let stream_cfg: cpal::StreamConfig = config.into();
        let mut audio_rng = FastRng::from_time();

        let stream = device
            .build_output_stream(
                stream_cfg,
                move |data: &mut [f32], _| {
                    let Ok(mut st) = mixer.try_lock() else {
                        for s in data.iter_mut() {
                            *s = 0.0;
                        }
                        return;
                    };
                    if st.voices.is_empty() {
                        for s in data.iter_mut() {
                            *s = 0.0;
                        }
                        return;
                    }
                    let master = st.volume;
                    for frame in data.chunks_mut(channels) {
                        let mut sum = 0.0f32;
                        let mut i = 0;
                        while i < st.voices.len() {
                            if let Some(sample) = st.voices[i].next_sample(sr, &mut audio_rng) {
                                sum += sample;
                                i += 1;
                            } else {
                                st.voices.swap_remove(i);
                            }
                        }
                        let out = (sum * master).clamp(-0.95, 0.95);
                        for ch in frame.iter_mut() {
                            *ch = out;
                        }
                    }
                },
                |_err| {},
                None,
            )
            .ok()?;
        let _ = stream.play();
        Some(stream)
    }

    pub fn set_mode(&mut self, mode: SfxMode) {
        self.mode = mode;
    }

    pub fn set_volume(&mut self, vol: f32) {
        self.volume = vol.clamp(0.0, 1.0);
        if let Ok(mut st) = self.mixer.lock() {
            st.volume = self.volume;
        }
    }

    pub fn play(&mut self, event: &str, happiness: f32, is_rub: bool) {
        if self.mode == SfxMode::Mute || self.volume <= 0.005 {
            return;
        }
        if self.mode == SfxMode::Alerts && !is_alert_event(event) {
            return;
        }
        let happy = (happiness / 100.0).clamp(0.0, 1.0);
        let j = self.rng.range(0.94, 1.06);
        let mut add: Vec<Voice> = Vec::new();

        match event {
            "state_thinking" => {
                add.push(Voice::tone(0.0, 0.34, 240.0, 195.0, WaveKind::Sine, 0.22, 0.025));
                add.push(Voice::tone(0.04, 0.28, 480.0, 390.0, WaveKind::Triangle, 0.08, 0.02));
            }
            "state_working" => {
                add.push(Voice::tone(0.0, 0.045, 920.0, 1280.0, WaveKind::Triangle, 0.22, 0.004));
                add.push(Voice::tone(0.04, 0.038, 1340.0, 1120.0, WaveKind::Sine, 0.15, 0.004));
            }
            "work_tick" => {
                add.push(Voice::tone(0.0, 0.045, 920.0, 1280.0, WaveKind::Triangle, 0.09, 0.004));
                add.push(Voice::tone(0.04, 0.038, 1340.0, 1120.0, WaveKind::Sine, 0.06, 0.004));
            }
            "state_responding" => {
                add.push(Voice::tone(0.0, 0.08, 620.0, 640.0, WaveKind::Sine, 0.16, 0.008));
                add.push(Voice::tone(0.075, 0.11, 880.0, 920.0, WaveKind::Sine, 0.18, 0.008));
            }
            "state_done" => {
                let notes: &[f32] = if happy > 0.55 {
                    &[587.33, 739.99, 880.0, 1174.66]
                } else {
                    &[523.25, 659.25, 783.99]
                };
                for (idx, &f) in notes.iter().enumerate() {
                    let t = idx as f32 * 0.068;
                    add.push(Voice::tone(t, 0.28, f, f * 1.005, WaveKind::Triangle, 0.22, 0.008));
                    add.push(Voice::tone(t, 0.18, f * 2.0, f * 2.0, WaveKind::Sine, 0.07, 0.006));
                }
                add.push(Voice::noise(0.12, 0.19, FilterKind::Highpass, 2800.0, 5200.0, 1.2, 0.09, 0.008));
            }
            "state_error" => {
                add.push(Voice::noise(0.0, 0.14, FilterKind::Bandpass, 2600.0, 900.0, 2.0, 0.30, 0.008));
                add.push(Voice::noise(0.11, 0.09, FilterKind::Highpass, 3400.0, 1800.0, 1.4, 0.18, 0.008));
                add.push(Voice::tone(0.02, 0.14, 175.0, 132.0, WaveKind::Sawtooth, 0.16, 0.008));
                add.push(Voice::tone(0.19, 0.18, 150.0, 108.0, WaveKind::Sawtooth, 0.18, 0.008));
            }
            "state_waiting" => {
                add.push(Voice::tone(0.0, 0.13, 554.37, 560.0, WaveKind::Sine, 0.14, 0.012));
                add.push(Voice::tone(0.11, 0.22, 739.99, 744.0, WaveKind::Triangle, 0.12, 0.012));
                add.push(Voice::tone(0.11, 0.18, 1479.98, 1479.98, WaveKind::Sine, 0.035, 0.010));
            }
            "touch_pat" => {
                add.push(Voice::noise(0.0, 0.155, FilterKind::Bandpass, 1950.0 * j, 2900.0 * j, 2.3, 0.078, 0.028));
                add.push(Voice::noise(0.01, 0.135, FilterKind::Bandpass, 960.0 * j, 1420.0 * j, 1.9, 0.056, 0.026));
                add.push(Voice::tone(0.014, 0.19, 555.0 * j, 528.0 * j, WaveKind::Sine, 0.024, 0.022));
                add.push(Voice::tone(0.018, 0.15, 1285.0 * j, 1230.0 * j, WaveKind::Sine, 0.013, 0.018));
                let warm = 146.0 + happy * 26.0;
                add.push(Voice::tone(0.016, 0.24, warm, warm * 1.03, WaveKind::Sine, 0.026, 0.036));
            }
            "touch_armor" => {
                add.push(Voice::tone(0.0, 0.09, 340.0, 210.0, WaveKind::Triangle, 0.24, 0.003));
                add.push(Voice::tone(0.0, 0.06, 890.0, 740.0, WaveKind::Sine, 0.11, 0.002));
                add.push(Voice::noise(0.0, 0.035, FilterKind::Bandpass, 1800.0, 1200.0, 2.5, 0.12, 0.006));
            }
            "touch_muscle" => {
                if is_rub {
                    add.push(Voice::noise(0.0, 0.13, FilterKind::Bandpass, 880.0 * j, 1280.0 * j, 1.5, 0.105, 0.026));
                    add.push(Voice::noise(0.0, 0.11, FilterKind::Bandpass, 340.0 * j, 430.0 * j, 1.2, 0.060, 0.024));
                } else {
                    add.push(Voice::noise(0.0, 0.075, FilterKind::Bandpass, 720.0 * j, 440.0 * j, 1.5, 0.135, 0.011));
                    add.push(Voice::noise(0.0, 0.045, FilterKind::Bandpass, 1900.0 * j, 1220.0 * j, 1.3, 0.048, 0.007));
                    let mut v = Voice::tone(0.0, 0.088, 195.0 * j, 232.0 * j, WaveKind::Sine, 0.062, 0.015);
                    v.filter = FilterKind::Lowpass;
                    add.push(v);
                }
            }
            "touch_tail" => {
                add.push(Voice::noise(0.0, 0.17, FilterKind::Bandpass, 420.0, 1950.0, 2.4, 0.22, 0.008));
                add.push(Voice::tone(0.0, 0.14, 210.0, 420.0, WaveKind::Sine, 0.12, 0.01));
            }
            "touch_startle" => {
                add.push(Voice::tone(0.0, 0.07, 460.0, 860.0, WaveKind::Triangle, 0.22, 0.004));
                add.push(Voice::tone(0.06, 0.11, 310.0, 220.0, WaveKind::Sawtooth, 0.11, 0.005));
                add.push(Voice::noise(0.01, 0.08, FilterKind::Bandpass, 2200.0, 1100.0, 2.0, 0.15, 0.006));
            }
            _ => {}
        }

        if !add.is_empty() {
            if let Ok(mut st) = self.mixer.lock() {
                if st.voices.len() > 48 {
                    let drop_n = st.voices.len() - 32;
                    st.voices.drain(0..drop_n);
                }
                st.voices.extend(add);
            }
        }
    }
}
