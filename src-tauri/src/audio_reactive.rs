use crate::WakeSignal;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const ACTIVE_POLL_MS: u64 = 25;
const SILENT_POLL_MS: u64 = 160;
const EMIT_INTERVAL_MS: u64 = 40; // ~25 Hz IPC cap
const SILENCE_RMS_THRESHOLD: f32 = 0.0012;
const SILENCE_HOLD_MS: u64 = 900;

const ENV_HZ: f32 = 25.0; // Fixed 40ms onset hop for sample-rate-independent tempo analysis
const ONSET_RING_LEN: usize = 160; // ~6.40s history (640 bytes)
const MIN_LAG: usize = 8; // 3.125 Hz = 187.5 BPM (covers fast DnB / Hardstyle EDM)
const MAX_LAG: usize = 36; // 0.694 Hz = 41.7 BPM (covers slow ballads & half-time EDM)
const CORR_BASE_LAG: usize = MIN_LAG - 1; // 7 (padding for parabolic peak interpolation)
const CORR_LEN: usize = (MAX_LAG + 1) - CORR_BASE_LAG + 1; // lags 7..=37 (31 entries)
const DEFAULT_TEMPO_HZ: f32 = 0.90; // Calm visual cycle default (~108 BPM half-cycle)

#[derive(Clone, Copy, Debug, Serialize)]
pub struct AudioEnergyPayload {
    pub bass: f32,
    pub mid: f32,
    pub high: f32,
    pub beat: f32,
    pub rhythm: f32,
    #[serde(rename = "tempoHz")]
    pub tempo_hz: f32,
}

impl Default for AudioEnergyPayload {
    fn default() -> Self {
        Self {
            bass: 0.0,
            mid: 0.0,
            high: 0.0,
            beat: 0.0,
            rhythm: 0.0,
            tempo_hz: DEFAULT_TEMPO_HZ,
        }
    }
}

/// Lightweight 3-band IIR crossover + adaptive AGC + bass onset beat detector +
/// 160-sample onset autocorrelation for music-vs-speech periodicity & tempo tracking (zero FFT/ML deps).
pub struct ThreeBandAnalyzer {
    sample_rate_f: f32,
    a_bass: f32,
    a_mid: f32,
    lp_bass: f32,
    lp_mid: f32,
    agc_peak: f32,
    bass_env_fast: f32,
    bass_env_slow: f32,
    smooth_bass: f32,
    smooth_mid: f32,
    smooth_high: f32,
    beat_pulse: f32,
    // Fixed-40ms onset accumulator & periodicity ring buffer
    hop_samples: usize,
    hop_accum_samples: usize,
    hop_sum_all_sq: f32,
    hop_sum_bass_sq: f32,
    hop_sum_mid_sq: f32,
    hop_loudness_ref: f32,
    prev_hop_bass: f32,
    prev_hop_mid: f32,
    hop_bass_base: f32,
    onset_env: f32,
    onset_ring: [f32; ONSET_RING_LEN],
    onset_pos: usize,
    onset_count: usize,
    smooth_rhythm: f32,
    smooth_tempo_hz: f32,
}

impl ThreeBandAnalyzer {
    pub fn new(sample_rate: u32) -> Self {
        let sr = (sample_rate.max(8000)) as f32;
        let alpha = |cutoff_hz: f32| -> f32 {
            let dt = 1.0 / sr;
            let rc = 1.0 / (2.0 * std::f32::consts::PI * cutoff_hz);
            (dt / (rc + dt)).clamp(0.0005, 0.95)
        };
        let hop_samples = ((sr / ENV_HZ).round() as usize).max(320);
        Self {
            sample_rate_f: sr,
            a_bass: alpha(180.0),
            a_mid: alpha(2200.0),
            lp_bass: 0.0,
            lp_mid: 0.0,
            agc_peak: 0.08,
            bass_env_fast: 0.0,
            bass_env_slow: 0.0,
            smooth_bass: 0.0,
            smooth_mid: 0.0,
            smooth_high: 0.0,
            beat_pulse: 0.0,
            hop_samples,
            hop_accum_samples: 0,
            hop_sum_all_sq: 0.0,
            hop_sum_bass_sq: 0.0,
            hop_sum_mid_sq: 0.0,
            hop_loudness_ref: 0.0,
            prev_hop_bass: 0.0,
            prev_hop_mid: 0.0,
            hop_bass_base: 0.0,
            onset_env: 0.0,
            onset_ring: [0.0; ONSET_RING_LEN],
            onset_pos: 0,
            onset_count: 0,
            smooth_rhythm: 0.0,
            smooth_tempo_hz: DEFAULT_TEMPO_HZ,
        }
    }

    pub fn reset(&mut self) {
        self.lp_bass = 0.0;
        self.lp_mid = 0.0;
        self.agc_peak = 0.08;
        self.bass_env_fast = 0.0;
        self.bass_env_slow = 0.0;
        self.smooth_bass = 0.0;
        self.smooth_mid = 0.0;
        self.smooth_high = 0.0;
        self.beat_pulse = 0.0;
        self.hop_accum_samples = 0;
        self.hop_sum_all_sq = 0.0;
        self.hop_sum_bass_sq = 0.0;
        self.hop_sum_mid_sq = 0.0;
        self.hop_loudness_ref = 0.0;
        self.prev_hop_bass = 0.0;
        self.prev_hop_mid = 0.0;
        self.hop_bass_base = 0.0;
        self.onset_env = 0.0;
        self.onset_ring.fill(0.0);
        self.onset_pos = 0;
        self.onset_count = 0;
        self.smooth_rhythm = 0.0;
        self.smooth_tempo_hz = DEFAULT_TEMPO_HZ;
    }

    /// Push one fixed-40ms onset frame into the 128-slot ring buffer and update periodicity + tempo.
    fn push_onset_hop(&mut self) {
        if self.hop_accum_samples == 0 {
            return;
        }
        let inv_n = 1.0f32 / (self.hop_accum_samples as f32);
        let rms_all = (self.hop_sum_all_sq * inv_n).sqrt();
        let rms_b = (self.hop_sum_bass_sq * inv_n).sqrt();
        let rms_m = (self.hop_sum_mid_sq * inv_n).sqrt();
        self.hop_accum_samples = 0;
        self.hop_sum_all_sq = 0.0;
        self.hop_sum_bass_sq = 0.0;
        self.hop_sum_mid_sq = 0.0;

        // Slow ~1.6s per-hop loudness reference (chunk-size independent; adapts to track volume
        // without canceling out 0.3..1.4s beat/sidechain pumping like fast AGC does).
        let target_ref = rms_all.max(0.025);
        if self.hop_loudness_ref <= 0.0 {
            self.hop_loudness_ref = target_ref;
        } else {
            self.hop_loudness_ref += (target_ref - self.hop_loudness_ref) * 0.025;
        }
        let norm = 1.0 / self.hop_loudness_ref.max(0.025);
        let bass_n = (rms_b * norm).min(2.5);
        let mid_n = (rms_m * norm).min(2.5);

        // Positive spectral flux + local bass-swell modulation (catches both punchy kicks
        // and compressed/sidechain-pumped EDM basslines, while deadbands reject 40ms steady-sine ripple).
        let flux_b = (bass_n - self.prev_hop_bass - 0.045).max(0.0);
        let flux_m = (mid_n - self.prev_hop_mid - 0.045).max(0.0);
        if self.onset_count == 0 {
            self.hop_bass_base = bass_n;
        } else {
            self.hop_bass_base += (bass_n - self.hop_bass_base) * 0.14;
        }
        let pump_b = ((bass_n - self.hop_bass_base).abs() - 0.045).max(0.0);
        self.prev_hop_bass = bass_n;
        self.prev_hop_mid = mid_n;

        let raw_onset = (flux_b * 1.15 + pump_b * 1.10 + flux_m * 0.25).min(2.5);
        self.onset_env = self.onset_env * 0.45 + raw_onset;
        self.onset_ring[self.onset_pos] = self.onset_env;
        self.onset_pos = (self.onset_pos + 1) % ONSET_RING_LEN;
        if self.onset_count < ONSET_RING_LEN {
            self.onset_count += 1;
        }

        // Require MAX_LAG + 18 (54) hops so every lag in 7..=37 has >= 17 overlap pairs (no zero-lag bias)
        if self.onset_count < MAX_LAG + 18 {
            self.smooth_rhythm *= 0.90;
            return;
        }
        // Run autocorrelation every 2 hops (~12.5 Hz instead of 25 Hz) to halve active DSP cost
        // while keeping EMA tempo/rhythm convergence responsive.
        if (self.onset_pos & 1) != 0 {
            return;
        }

        // Unroll ring buffer chronologically with symmetric 3-tap smoothing [0.25, 0.5, 0.25]
        // so fractional beat periods (e.g. 120 BPM = 12.5 hops) keep high correlation at adjacent integer lags.
        let n = self.onset_count;
        let mut raw_buf = [0.0f32; ONSET_RING_LEN];
        if n == ONSET_RING_LEN {
            let tail = ONSET_RING_LEN - self.onset_pos;
            raw_buf[..tail].copy_from_slice(&self.onset_ring[self.onset_pos..]);
            raw_buf[tail..].copy_from_slice(&self.onset_ring[..self.onset_pos]);
        } else {
            raw_buf[..n].copy_from_slice(&self.onset_ring[..n]);
        }
        let mut buf = [0.0f32; ONSET_RING_LEN];
        let mut sum = 0.0f32;
        for i in 0..n {
            let prev = if i > 0 { raw_buf[i - 1] } else { raw_buf[i] };
            let next = if i + 1 < n { raw_buf[i + 1] } else { raw_buf[i] };
            let s = 0.25 * prev + 0.50 * raw_buf[i] + 0.25 * next;
            buf[i] = s;
            sum += s;
        }
        let mean = sum / (n as f32);
        let mut sq_prefix = [0.0f32; ONSET_RING_LEN + 1];
        let mut energy = 0.0f32;
        for i in 0..n {
            let v = buf[i] - mean;
            buf[i] = v;
            energy += v * v;
            sq_prefix[i + 1] = energy;
        }

        let variance = energy / (n as f32);
        if variance < 0.0018 {
            // Silence or steady constant hum (no significant rhythmic onset modulation)
            self.smooth_rhythm *= 0.85;
            if self.smooth_rhythm < 0.005 {
                self.smooth_rhythm = 0.0;
            }
            return;
        }

        // Normalized Pearson autocorrelation over lags 7..=37 (core beat search: 8..=36 = 41.7..187.5 BPM)
        // Prefix-sum energies give O(1) `ea`/`eb` per lag (~65% fewer inner-loop FLOPs).
        let mut corrs = [0.0f32; CORR_LEN];
        for (idx, lag) in (CORR_BASE_LAG..=(MAX_LAG + 1)).enumerate() {
            if lag + 16 >= n {
                continue;
            }
            let mut dot = 0.0f32;
            for i in lag..n {
                dot += buf[i] * buf[i - lag];
            }
            let ea = (sq_prefix[n] - sq_prefix[lag]).max(0.0);
            let eb = sq_prefix[n - lag].max(0.0);
            let denom = (ea * eb).sqrt();
            corrs[idx] = if denom > 1e-6 { dot / denom } else { 0.0 };
        }

        // Find strongest periodic peak & average across candidate beat lags
        let mut best_lag = MIN_LAG;
        let mut best_r = -1.0f32;
        let mut sum_r = 0.0f32;
        let lag_span = (MAX_LAG - MIN_LAG + 1) as f32;
        for lag in MIN_LAG..=MAX_LAG {
            let r = corrs[lag - CORR_BASE_LAG];
            sum_r += r;
            if r > best_r {
                best_r = r;
                best_lag = lag;
            }
        }
        let avg_r = sum_r / lag_span;

        // Avoid locking onto 2x or 3x subharmonic when the fundamental beat lag is also strong
        for div in [3usize, 2usize] {
            if best_lag >= MIN_LAG * div - 1 {
                let sub = best_lag / div;
                let lo = sub.saturating_sub(1).max(MIN_LAG);
                let hi = (sub + 1).min(MAX_LAG);
                let mut fund_lag = lo;
                let mut fund_r = -1.0f32;
                for lag in lo..=hi {
                    let r = corrs[lag - CORR_BASE_LAG];
                    if r > fund_r {
                        fund_r = r;
                        fund_lag = lag;
                    }
                }
                if fund_r >= 0.38 && fund_r >= best_r * 0.62 {
                    best_lag = fund_lag;
                    best_r = fund_r;
                    break;
                }
            }
        }

        // Periodicity confidence combines peak correlation and peak-vs-mean contrast.
        // Slow lags (> 1.0s, 42..58 BPM) use a stricter floor so ~1.3s speech clause cadence never false-triggers.
        let contrast = (best_r - avg_r).max(0.0);
        let score = best_r * 0.65 + contrast * 0.35;
        let (floor, span) = if best_lag > 25 { (0.45, 0.32) } else { (0.30, 0.34) };
        let raw_rhythm = ((score - floor) / span).clamp(0.0, 1.0);
        let k_r = if raw_rhythm > self.smooth_rhythm { 0.105 } else { 0.088 };
        self.smooth_rhythm += (raw_rhythm - self.smooth_rhythm) * k_r;
        if self.smooth_rhythm < 0.005 {
            self.smooth_rhythm = 0.0;
        }

        // Update calm visual tempo only when a real rhythmic peak is present
        if raw_rhythm > 0.25 {
            let bi = best_lag - CORR_BASE_LAG;
            let r_prev = corrs[bi - 1];
            let r_curr = corrs[bi];
            let r_next = corrs[bi + 1];
            let denom = r_prev - 2.0 * r_curr + r_next;
            let delta = if denom < -1e-5 && r_curr >= r_prev && r_curr >= r_next {
                (0.5 * (r_prev - r_next) / denom).clamp(-0.5, 0.5)
            } else {
                0.0
            };
            let exact_lag = (best_lag as f32 + delta).clamp(MIN_LAG as f32, MAX_LAG as f32);
            // Beat frequency (0.69..3.12 Hz = 41.7..187.5 BPM) -> calm half-cycle visual frequency (0.42..1.20 Hz)
            // Fast EDM (> 144 BPM) folds cleanly to half-time groove so motion stays calm and rhythmic.
            let beat_hz = ENV_HZ / exact_lag;
            let mut target_tempo_hz = beat_hz * 0.5;
            if target_tempo_hz > 1.20 {
                target_tempo_hz *= 0.5;
            }
            target_tempo_hz = target_tempo_hz.clamp(0.42, 1.20);
            self.smooth_tempo_hz += (target_tempo_hz - self.smooth_tempo_hz) * 0.15;
        }
    }

    /// Analyze a slice of mono normalized [-1, 1] samples and return `(payload, raw_rms)`.
    pub fn process_mono(&mut self, samples: &[f32]) -> (AudioEnergyPayload, f32) {
        if samples.is_empty() {
            return (self.current_payload(), 0.0);
        }

        let mut sum_all = 0.0f32;
        let mut sum_b = 0.0f32;
        let mut sum_m = 0.0f32;
        let mut sum_h = 0.0f32;

        for &raw in samples {
            let x = if raw.is_finite() { raw.clamp(-2.0, 2.0) } else { 0.0 };
            self.lp_bass += self.a_bass * (x - self.lp_bass);
            self.lp_mid += self.a_mid * (x - self.lp_mid);
            let b = self.lp_bass;
            let m = self.lp_mid - self.lp_bass;
            let h = x - self.lp_mid;

            let x2 = x * x;
            let b2 = b * b;
            let m2 = m * m;
            sum_all += x2;
            sum_b += b2;
            sum_m += m2;
            sum_h += h * h;

            self.hop_sum_all_sq += x2;
            self.hop_sum_bass_sq += b2;
            self.hop_sum_mid_sq += m2;
            self.hop_accum_samples += 1;
            if self.hop_accum_samples >= self.hop_samples {
                self.push_onset_hop();
            }
        }

        let inv_n = 1.0f32 / (samples.len() as f32);
        let rms_all = (sum_all * inv_n).sqrt();
        let rms_b = (sum_b * inv_n).sqrt();
        let rms_m = (sum_m * inv_n).sqrt();
        let rms_h = (sum_h * inv_n).sqrt();

        // Chunk-size-independent exponential smoothing coefficients (calibrated to 25ms reference step)
        let dt = (samples.len() as f32 / self.sample_rate_f).clamp(0.002, 0.25);
        let rate = |ref_k: f32| -> f32 {
            // Convert per-25ms coefficient into continuous-time exponential step for actual chunk dt
            1.0 - (1.0 - ref_k).powf(dt / 0.025)
        };

        // Adaptive gain control: fast upward attack + moderate floor so quiet speech isn't over-amplified
        let target_peak = rms_all.max(0.025);
        if target_peak > self.agc_peak {
            self.agc_peak += (target_peak - self.agc_peak) * rate(0.65);
        } else {
            self.agc_peak += (target_peak - self.agc_peak) * rate(0.022);
        }
        let norm = 0.88 / self.agc_peak.max(0.025);

        let nb = (rms_b * norm * 1.12).clamp(0.0, 1.0);
        let nm = (rms_m * norm * 1.20).clamp(0.0, 1.0);
        let nh = (rms_h * norm * 1.42).clamp(0.0, 1.0);

        // Smooth envelopes (snappy attack, musical decay)
        let k_up = rate(0.60);
        let k_down = rate(0.22);
        let smooth = |cur: f32, tgt: f32| -> f32 {
            let k = if tgt > cur { k_up } else { k_down };
            cur + (tgt - cur) * k
        };
        self.smooth_bass = smooth(self.smooth_bass, nb);
        self.smooth_mid = smooth(self.smooth_mid, nm);
        self.smooth_high = smooth(self.smooth_high, nh);

        // Musical bass onset beat detector
        self.bass_env_fast += (nb - self.bass_env_fast) * rate(0.65);
        self.bass_env_slow += (nb - self.bass_env_slow) * rate(0.08);
        let onset = ((self.bass_env_fast - self.bass_env_slow * 1.08) * 3.2).clamp(0.0, 1.0);
        if onset > self.beat_pulse {
            self.beat_pulse = onset;
        } else {
            self.beat_pulse *= 0.82f32.powf(dt / 0.025);
        }

        (self.current_payload(), rms_all)
    }

    pub fn decay_silence(&mut self) -> AudioEnergyPayload {
        self.smooth_bass *= 0.65;
        self.smooth_mid *= 0.65;
        self.smooth_high *= 0.65;
        self.beat_pulse *= 0.55;
        self.smooth_rhythm *= 0.85;
        if self.smooth_bass < 0.005 {
            self.smooth_bass = 0.0;
        }
        if self.smooth_mid < 0.005 {
            self.smooth_mid = 0.0;
        }
        if self.smooth_high < 0.005 {
            self.smooth_high = 0.0;
        }
        if self.beat_pulse < 0.005 {
            self.beat_pulse = 0.0;
        }
        if self.smooth_rhythm < 0.005 {
            self.smooth_rhythm = 0.0;
        }
        self.current_payload()
    }

    pub fn current_payload(&self) -> AudioEnergyPayload {
        AudioEnergyPayload {
            bass: self.smooth_bass,
            mid: self.smooth_mid,
            high: self.smooth_high,
            beat: self.beat_pulse,
            rhythm: self.smooth_rhythm,
            tempo_hz: self.smooth_tempo_hz,
        }
    }
}

#[cfg(windows)]
mod win_loopback {
    use super::*;
    use windows::core::GUID;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const KSDATAFORMAT_SUBTYPE_PCM: GUID =
        GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    #[derive(Clone, Copy)]
    enum SampleFormat {
        Float32,
        Pcm16,
        Pcm24,
        Pcm32,
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum DrainStatus {
        Audio,
        SilentPacket,
        NoPacket,
    }

    struct CoInitGuard(bool);
    impl Drop for CoInitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct MixFormatGuard(*mut WAVEFORMATEX);
    impl Drop for MixFormatGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0 as *const _)) };
            }
        }
    }

    fn default_endpoint_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
        unsafe {
            let dev = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
            let id_pwstr = dev.GetId().ok()?;
            let s = id_pwstr.to_string().ok();
            CoTaskMemFree(Some(id_pwstr.0 as *const _));
            s
        }
    }

    struct LoopbackSession {
        audio_client: IAudioClient,
        capture: IAudioCaptureClient,
        device_id: Option<String>,
        sample_rate: u32,
        channels: usize,
        format: SampleFormat,
    }

    impl Drop for LoopbackSession {
        fn drop(&mut self) {
            unsafe {
                let _ = self.audio_client.Stop();
            }
        }
    }

    impl LoopbackSession {
        fn open(enumerator: &IMMDeviceEnumerator) -> Option<Self> {
            unsafe {
                let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
                let device_id = device.GetId().ok().and_then(|pw| {
                    let s = pw.to_string().ok();
                    CoTaskMemFree(Some(pw.0 as *const _));
                    s
                });
                let audio_client: IAudioClient = device.Activate(CLSCTX_ALL, None).ok()?;
                let fmt_ptr = audio_client.GetMixFormat().ok()?;
                let _fmt_guard = MixFormatGuard(fmt_ptr);
                let fmt = &*fmt_ptr;
                let sample_rate = fmt.nSamplesPerSec;
                let channels = (fmt.nChannels as usize).max(1);
                let bits = fmt.wBitsPerSample;

                let sample_format = if fmt.wFormatTag == WAVE_FORMAT_IEEE_FLOAT_TAG && bits == 32 {
                    SampleFormat::Float32
                } else if fmt.wFormatTag == WAVE_FORMAT_PCM as u16 && bits == 16 {
                    SampleFormat::Pcm16
                } else if fmt.wFormatTag == WAVE_FORMAT_PCM as u16 && bits == 24 {
                    SampleFormat::Pcm24
                } else if fmt.wFormatTag == WAVE_FORMAT_PCM as u16 && bits == 32 {
                    SampleFormat::Pcm32
                } else if fmt.wFormatTag == WAVE_FORMAT_EXTENSIBLE_TAG && fmt.cbSize >= 22 {
                    let ext = &*(fmt_ptr as *const WAVEFORMATEXTENSIBLE);
                    let sub = ext.SubFormat;
                    if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                        SampleFormat::Float32
                    } else if sub == KSDATAFORMAT_SUBTYPE_PCM && bits == 16 {
                        SampleFormat::Pcm16
                    } else if sub == KSDATAFORMAT_SUBTYPE_PCM && bits == 24 {
                        SampleFormat::Pcm24
                    } else if sub == KSDATAFORMAT_SUBTYPE_PCM && bits == 32 {
                        SampleFormat::Pcm32
                    } else {
                        return None;
                    }
                } else {
                    return None;
                };

                // 100ms shared-mode loopback buffer
                audio_client
                    .Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK,
                        1_000_000,
                        0,
                        fmt_ptr,
                        None,
                    )
                    .ok()?;
                let capture: IAudioCaptureClient = audio_client.GetService().ok()?;
                audio_client.Start().ok()?;

                Some(Self {
                    audio_client,
                    capture,
                    device_id,
                    sample_rate,
                    channels,
                    format: sample_format,
                })
            }
        }

        /// Drain all pending audio packets into `mono_out`. Returns `Err(())` if device invalidated.
        fn drain_mono(&self, mono_out: &mut Vec<f32>) -> Result<DrainStatus, ()> {
            mono_out.clear();
            let mut got_non_silent = false;
            let mut got_any_packet = false;
            unsafe {
                loop {
                    let packet_frames = self.capture.GetNextPacketSize().map_err(|_| ())?;
                    if packet_frames == 0 {
                        break;
                    }
                    got_any_packet = true;
                    let mut data_ptr: *mut u8 = std::ptr::null_mut();
                    let mut num_frames: u32 = 0;
                    let mut flags: u32 = 0;
                    self.capture
                        .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                        .map_err(|_| ())?;

                    let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0
                        || data_ptr.is_null();

                    if !is_silent && num_frames > 0 {
                        got_non_silent = true;
                        let frames = num_frames as usize;
                        let ch = self.channels;
                        let inv_ch = 1.0 / (ch as f32);
                        match self.format {
                            SampleFormat::Float32 => {
                                let slice =
                                    std::slice::from_raw_parts(data_ptr as *const f32, frames * ch);
                                for frame in slice.chunks_exact(ch) {
                                    let mut acc = 0.0f32;
                                    for &s in frame {
                                        acc += s;
                                    }
                                    mono_out.push(acc * inv_ch);
                                }
                            }
                            SampleFormat::Pcm16 => {
                                let slice =
                                    std::slice::from_raw_parts(data_ptr as *const i16, frames * ch);
                                let scale = inv_ch / 32768.0f32;
                                for frame in slice.chunks_exact(ch) {
                                    let mut acc = 0.0f32;
                                    for &s in frame {
                                        acc += s as f32;
                                    }
                                    mono_out.push(acc * scale);
                                }
                            }
                            SampleFormat::Pcm24 => {
                                let slice = std::slice::from_raw_parts(data_ptr, frames * ch * 3);
                                let scale = inv_ch / 8_388_608.0f32;
                                for frame in slice.chunks_exact(ch * 3) {
                                    let mut acc = 0.0f32;
                                    for sample in frame.chunks_exact(3) {
                                        let raw = ((sample[0] as i32)
                                            | ((sample[1] as i32) << 8)
                                            | ((sample[2] as i32) << 16))
                                            << 8
                                            >> 8;
                                        acc += raw as f32;
                                    }
                                    mono_out.push(acc * scale);
                                }
                            }
                            SampleFormat::Pcm32 => {
                                let slice =
                                    std::slice::from_raw_parts(data_ptr as *const i32, frames * ch);
                                let scale = inv_ch / 2_147_483_648.0f32;
                                for frame in slice.chunks_exact(ch) {
                                    let mut acc = 0.0f32;
                                    for &s in frame {
                                        acc += s as f32;
                                    }
                                    mono_out.push(acc * scale);
                                }
                            }
                        }
                    }

                    self.capture.ReleaseBuffer(num_frames).map_err(|_| ())?;
                }
            }
            if got_non_silent {
                Ok(DrainStatus::Audio)
            } else if got_any_packet {
                Ok(DrainStatus::SilentPacket)
            } else {
                Ok(DrainStatus::NoPacket)
            }
        }
    }

    pub fn run_worker(
        app: AppHandle,
        enabled: Arc<AtomicBool>,
        window_visible: Arc<AtomicBool>,
        wake: Arc<WakeSignal>,
    ) {
        let co_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
        let _co_guard = CoInitGuard(co_ok);

        let mut mono_buf: Vec<f32> = Vec::with_capacity(4096);
        let mut emitted_zero = true;

        loop {
            if !enabled.load(Ordering::Acquire) || !window_visible.load(Ordering::Acquire) {
                if !emitted_zero {
                    emitted_zero = true;
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit("audio:energy", AudioEnergyPayload::default());
                    }
                }
                wake.wait_while_dormant(|| {
                    !enabled.load(Ordering::Acquire) || !window_visible.load(Ordering::Acquire)
                });
                continue;
            }

            let Ok(enumerator): windows::core::Result<IMMDeviceEnumerator> =
                (unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) })
            else {
                wake.sleep_interruptible(Duration::from_millis(1200));
                continue;
            };

            let Some(session) = LoopbackSession::open(&enumerator) else {
                wake.sleep_interruptible(Duration::from_millis(1200));
                continue;
            };

            let mut analyzer = ThreeBandAnalyzer::new(session.sample_rate);
            let mut last_sound_at = Instant::now();
            let mut last_packet_at = Instant::now();
            let mut last_device_check_at = Instant::now();
            let mut last_emit_at = Instant::now()
                .checked_sub(Duration::from_millis(EMIT_INTERVAL_MS))
                .unwrap_or_else(Instant::now);
            let mut sleeping_silence = false;

            while enabled.load(Ordering::Acquire) && window_visible.load(Ordering::Acquire) {
                let Ok(status) = session.drain_mono(&mut mono_buf) else {
                    // Audio output device changed or disconnected; drop & reconnect cleanly
                    break;
                };

                let now = Instant::now();
                let (payload, rms) = match status {
                    DrainStatus::Audio if !mono_buf.is_empty() => {
                        last_packet_at = now;
                        analyzer.process_mono(&mono_buf)
                    }
                    DrainStatus::SilentPacket => {
                        last_packet_at = now;
                        (analyzer.decay_silence(), 0.0)
                    }
                    _ => {
                        // Do not chop active music envelopes on a single early wakeup with 0 queued packets
                        if now.saturating_duration_since(last_packet_at) >= Duration::from_millis(45) {
                            (analyzer.decay_silence(), 0.0)
                        } else {
                            (analyzer.current_payload(), 0.0)
                        }
                    }
                };

                if rms >= SILENCE_RMS_THRESHOLD {
                    last_sound_at = now;
                    sleeping_silence = false;
                }

                let quiet_for = now.saturating_duration_since(last_sound_at);
                if quiet_for >= Duration::from_millis(SILENCE_HOLD_MS) {
                    if !sleeping_silence {
                        sleeping_silence = true;
                        analyzer.reset();
                        if !emitted_zero {
                            emitted_zero = true;
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.emit("audio:energy", AudioEnergyPayload::default());
                            }
                        }
                    }
                    // Detect Windows default playback device switch (e.g. Speakers -> USB/BT headphones)
                    if now.saturating_duration_since(last_device_check_at)
                        >= Duration::from_millis(1500)
                    {
                        last_device_check_at = now;
                        if let (Some(cur_id), Some(def_id)) =
                            (session.device_id.as_deref(), default_endpoint_id(&enumerator))
                        {
                            if cur_id != def_id {
                                break;
                            }
                        }
                    }
                    wake.sleep_interruptible(Duration::from_millis(SILENT_POLL_MS));
                    continue;
                }

                if now.saturating_duration_since(last_emit_at) >= Duration::from_millis(EMIT_INTERVAL_MS)
                {
                    last_emit_at = now;
                    emitted_zero = false;
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit("audio:energy", payload);
                    }
                }

                wake.sleep_interruptible(Duration::from_millis(ACTIVE_POLL_MS));
            }
        }
    }
}

pub fn spawn_audio_reactive_worker(
    app: AppHandle,
    enabled: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    wake: Arc<WakeSignal>,
) {
    #[cfg(not(windows))]
    {
        let _ = (app, enabled, window_visible, wake);
        return;
    }

    #[cfg(windows)]
    let _ = std::thread::Builder::new()
        .name("audio-reactive".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
            win_loopback::run_worker(app, enabled, window_visible, wake);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gen_sine(freq_hz: f32, sample_rate: u32, count: usize, amp: f32) -> Vec<f32> {
        (0..count)
            .map(|i| (2.0 * std::f32::consts::PI * freq_hz * (i as f32) / (sample_rate as f32)).sin() * amp)
            .collect()
    }

    #[test]
    fn three_band_analyzer_separates_bass_mid_and_high_sines() {
        let sr = 48_000;
        let run = |freq_hz: f32| -> AudioEnergyPayload {
            let mut a = ThreeBandAnalyzer::new(sr);
            let wave = gen_sine(freq_hz, sr, 6144, 0.45);
            let mut out = AudioEnergyPayload::default();
            for chunk in wave.chunks(1024) {
                out = a.process_mono(chunk).0;
            }
            out
        };

        let p_bass = run(65.0);
        assert!(p_bass.bass > p_bass.mid && p_bass.bass > p_bass.high, "bass sine failed: {p_bass:?}");

        let p_mid = run(800.0);
        assert!(p_mid.mid > p_mid.bass && p_mid.mid > p_mid.high, "mid sine failed: {p_mid:?}");

        let p_high = run(7000.0);
        assert!(p_high.high > p_high.bass && p_high.high > p_high.mid, "high sine failed: {p_high:?}");
    }

    #[test]
    fn silence_stays_zero_and_bass_kick_triggers_beat() {
        let sr = 48_000;
        let mut a = ThreeBandAnalyzer::new(sr);
        let (p_sil, rms_sil) = a.process_mono(&vec![0.0f32; 1024]);
        assert_eq!(rms_sil, 0.0);
        assert_eq!(p_sil.bass, 0.0);
        assert_eq!(p_sil.beat, 0.0);

        let (p_kick, rms_kick) = a.process_mono(&gen_sine(70.0, sr, 2048, 0.75));
        assert!(rms_kick > 0.3);
        assert!(p_kick.beat > 0.1, "expected positive beat pulse on kick: {p_kick:?}");
    }

    #[test]
    fn periodic_120bpm_kick_locks_rhythm_and_tempo() {
        let sr = 48_000usize;
        let total = sr * 6; // 6 seconds
        let beat_samples = sr / 2; // 120 BPM = 2.0 Hz = 24,000 samples/beat
        let mut wave = vec![0.0f32; total];
        for i in 0..total {
            let phase_in_beat = (i % beat_samples) as f32 / (sr as f32);
            // 90ms punchy 68 Hz kick envelope every 0.5s + light mid texture
            let kick_env = (-phase_in_beat * 26.0).exp();
            let kick = (2.0 * std::f32::consts::PI * 68.0 * (i as f32) / (sr as f32)).sin() * kick_env * 0.75;
            let pad = (2.0 * std::f32::consts::PI * 440.0 * (i as f32) / (sr as f32)).sin() * 0.08;
            wave[i] = kick + pad;
        }

        let mut a = ThreeBandAnalyzer::new(sr as u32);
        let mut out = AudioEnergyPayload::default();
        for chunk in wave.chunks(1024) {
            out = a.process_mono(chunk).0;
        }
        assert!(
            out.rhythm > 0.55,
            "expected high periodicity confidence on 120 BPM beat, got {out:?}"
        );
        assert!(
            (0.85..=1.15).contains(&out.tempo_hz),
            "expected calm half-cycle tempo_hz near 1.0 Hz for 120 BPM, got {out:?}"
        );
    }

    #[test]
    fn irregular_speech_and_steady_hum_stay_low_rhythm() {
        let sr = 48_000usize;
        let total = sr * 6;

        // 1) Irregular talking bursts (male voice fundamental 145 Hz + formant 780 Hz)
        let burst_starts_ms: &[usize] = &[
            120, 410, 620, 1290, 1510, 1790, 2580, 2760, 3190, 3940, 4180, 4690, 5210, 5580,
        ];
        let mut speech = vec![0.0f32; total];
        for &start_ms in burst_starts_ms {
            let s0 = start_ms * sr / 1000;
            let dur = (130 + (start_ms % 110)) * sr / 1000;
            for j in 0..dur {
                let idx = s0 + j;
                if idx >= total {
                    break;
                }
                let u = (j as f32) / (dur as f32);
                let env = (u * std::f32::consts::PI).sin();
                let t = (idx as f32) / (sr as f32);
                speech[idx] += env
                    * (0.28 * (2.0 * std::f32::consts::PI * 145.0 * t).sin()
                        + 0.45 * (2.0 * std::f32::consts::PI * 780.0 * t).sin());
            }
        }
        let mut a_speech = ThreeBandAnalyzer::new(sr as u32);
        let mut out_speech = AudioEnergyPayload::default();
        for chunk in speech.chunks(1024) {
            out_speech = a_speech.process_mono(chunk).0;
        }
        assert!(
            out_speech.rhythm < 0.25,
            "irregular speech should stay low rhythm confidence: {out_speech:?}"
        );

        // 2) Steady constant 65 Hz hum
        let hum = gen_sine(65.0, sr as u32, total, 0.5);
        let mut a_hum = ThreeBandAnalyzer::new(sr as u32);
        let mut out_hum = AudioEnergyPayload::default();
        for chunk in hum.chunks(1024) {
            out_hum = a_hum.process_mono(chunk).0;
        }
        assert!(
            out_hum.rhythm < 0.05,
            "steady hum must not register as rhythmic beat: {out_hum:?}"
        );
    }

    #[test]
    fn slow_tempo_and_sidechain_compressed_edm_lock_rhythm() {
        let sr = 48_000usize;
        let total = sr * 7; // 7 seconds (fills full 6.4s ring buffer)

        // 1) Slow 52 BPM / half-time EDM (beat every ~1.154s)
        let slow_beat_samples = (sr as f32 * 60.0 / 52.0) as usize;
        let mut slow_wave = vec![0.0f32; total];
        for i in 0..total {
            let phase = (i % slow_beat_samples) as f32 / (sr as f32);
            let env = (-phase * 14.0).exp();
            let t = (i as f32) / (sr as f32);
            slow_wave[i] = (2.0 * std::f32::consts::PI * 58.0 * t).sin() * env * 0.72
                + (2.0 * std::f32::consts::PI * 330.0 * t).sin() * 0.12;
        }
        let mut a_slow = ThreeBandAnalyzer::new(sr as u32);
        let mut out_slow = AudioEnergyPayload::default();
        for chunk in slow_wave.chunks(1024) {
            out_slow = a_slow.process_mono(chunk).0;
        }
        assert!(
            out_slow.rhythm > 0.55,
            "expected slow 52 BPM beat to lock rhythm: {out_slow:?}"
        );
        assert!(
            (0.42..=0.58).contains(&out_slow.tempo_hz),
            "expected slow calm tempo_hz near 0.43 Hz for 52 BPM, got {out_slow:?}"
        );

        // 2) Loud brickwall-compressed / sidechain-pumped 128 BPM EDM (continuous sub-bass that ducks 35% on beat and swells smoothly)
        let edm_beat_samples = (sr as f32 * 60.0 / 128.0) as usize;
        let mut edm_wave = vec![0.0f32; total];
        for i in 0..total {
            let u = (i % edm_beat_samples) as f32 / (edm_beat_samples as f32);
            // Smooth sidechain duck (0.58 -> 1.00 over ~45% of beat) over continuous loud 62 Hz sub + 520 Hz supersaw
            let sidechain = 0.58 + 0.42 * (u * 2.2).min(1.0);
            let t = (i as f32) / (sr as f32);
            edm_wave[i] = (2.0 * std::f32::consts::PI * 62.0 * t).sin() * 0.55 * sidechain
                + (2.0 * std::f32::consts::PI * 520.0 * t).sin() * 0.35 * sidechain;
        }
        let mut a_edm = ThreeBandAnalyzer::new(sr as u32);
        let mut out_edm = AudioEnergyPayload::default();
        for chunk in edm_wave.chunks(1024) {
            out_edm = a_edm.process_mono(chunk).0;
        }
        assert!(
            out_edm.rhythm > 0.55,
            "expected compressed sidechain 128 BPM EDM to lock rhythm: {out_edm:?}"
        );
        assert!(
            (0.92..=1.20).contains(&out_edm.tempo_hz),
            "expected calm tempo_hz near 1.07 Hz for 128 BPM EDM, got {out_edm:?}"
        );

        // 3) Fast 172 BPM Drum & Bass EDM (folds cleanly to half-time ~0.72 Hz groove)
        let dnb_beat_samples = (sr as f32 * 60.0 / 172.0) as usize;
        let mut dnb_wave = vec![0.0f32; total];
        for i in 0..total {
            let phase = (i % dnb_beat_samples) as f32 / (sr as f32);
            let kick_env = (-phase * 32.0).exp();
            let t = (i as f32) / (sr as f32);
            dnb_wave[i] = (2.0 * std::f32::consts::PI * 72.0 * t).sin() * kick_env * 0.72
                + (2.0 * std::f32::consts::PI * 640.0 * t).sin() * 0.10;
        }
        let mut a_dnb = ThreeBandAnalyzer::new(sr as u32);
        let mut out_dnb = AudioEnergyPayload::default();
        for chunk in dnb_wave.chunks(1024) {
            out_dnb = a_dnb.process_mono(chunk).0;
        }
        assert!(
            out_dnb.rhythm > 0.50,
            "expected fast 172 BPM DnB beat to lock rhythm: {out_dnb:?}"
        );
        assert!(
            (0.60..=0.88).contains(&out_dnb.tempo_hz),
            "expected fast 172 BPM EDM to fold to calm half-time ~0.72 Hz, got {out_dnb:?}"
        );
    }
}
