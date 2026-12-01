// Mobile-Unlocked Neural Voice Engine, Continuous Lock-Screen / Background Audio Channel & Zero-GC Lip-Sync Analyzer for Zara

import { fetchWithContainerWakeup } from './chatVaultPersistence';
import { getOwnerAuthHeaders, getOwnerAuthSnapshot } from './ownerAuthService';
import {
  CustomVoiceStatus,
  ElevenLabsVoiceStatus,
  TtsEngineId,
  VoiceEngineMode,
  ZaraEmotionMode,
} from '../types';

export interface VoicePlaybackDiagnostic {
  channel:
    | 'elevenlabs_keystore'
    | 'elevenlabs_proxy'
    | 'gemini_custom'
    | 'gemini_neural'
    | 'android_tts'
    | 'browser_tts'
    | 'failed';
  detail: string;
  atIso: string;
}

type SpeakingListener = (isSpeaking: boolean) => void;
export type AssistantPlaybackState = 'playing' | 'paused' | 'stopped';
type PlaybackStateListener = (state: AssistantPlaybackState) => void;

export interface VoiceNoticeEvent {
  available: boolean;
  message: string;
  lang?: string;
}
type VoiceNoticeListener = (event: VoiceNoticeEvent) => void;

const EMOTIONAL_TAG_REGEX =
  /\[(?:happy|laugh|laughs|laughing|chuckles|giggles|angry|fighting|jealous|sad|crying|sighs|loving|caring|warmly|excited|surprised|gasps|curious|whisper|whispers|whispering|calm)\]|\<\s*(?:laugh|breath|sigh|gasp|chuckle|giggle)\s*\>/gi;

function stripVoiceTags(text: string): string {
  return (text || '').replace(EMOTIONAL_TAG_REGEX, ' ').replace(/\s+/g, ' ').trim();
}

// Build a 2.5-second sub-audible RIFF WAV carrier so Android/iOS never revokes Lock-Screen & Background AudioFocus
function buildSilentKeepAliveWavUri(): string {
  const sampleRate = 8000;
  const numSamples = 20000; // 2.5s loop
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((i / sampleRate) * Math.PI * 2 * 24) * 2);
    view.setInt16(44 + i * 2, val, true);
  }

  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  const step = 0x2000;
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return `data:audio/wav;base64,${window.btoa(parts.join(''))}`;
}

class AudioManager {
  private audioCtx: AudioContext | null = null;
  private masterAnalyser: AnalyserNode | null = null;
  private masterLimiter: DynamicsCompressorNode | null = null;
  private timeDomainData = new Uint8Array(256);
  private freqDomainData = new Uint8Array(128);

  private currentSource: AudioBufferSourceNode | null = null;
  private currentAudio: HTMLAudioElement | null = null;

  // Persistent Lock-Screen & Background HTMLAudioElement that holds continuous OS AudioFocus
  private bgSafeAudio: HTMLAudioElement | null = null;
  private bgSafeBlobUrl: string | null = null;
  private keepAliveWavUri: string | null = null;
  private keepAliveHoldEnabled = false;
  private isPlayingReplyOnBgChannel = false;

  private liveSources = new Set<AudioBufferSourceNode>();
  private livePendingChunks: Float32Array[] = [];
  private livePendingSamples = 0;
  private liveFlushTimer: number | null = null;
  private liveIdleWatchdogTimer: number | null = null;
  private liveStreamStarted = false;
  private nextLiveStartTime = 0;

  private safetyTimer: number | null = null;
  private isSpeaking = false;
  private playbackState: AssistantPlaybackState = 'stopped';
  private playbackStateListeners = new Set<PlaybackStateListener>();
  private lastSpokenText = '';
  private lastSpokenLabel = '';
  private lastSpokenOptions: Record<string, any> | undefined = undefined;
  private speakStartTime = 0;
  private lastSpeakEndTime = 0;
  private isUnlocked = false;
  private activePlaybackId = 0;
  private preferredTtsEngine: TtsEngineId = 'hunter_tts_ultra_premium';
  private voiceEngineMode: VoiceEngineMode = 'auto';
  private preferredElevenLabsVoiceId = '';
  private emotionalVoiceDefault = true;
  private nativeElevenLabsPlaying = false;
  private nativeElevenLabsCompletionResolver: ((ok: boolean) => void) | null = null;
  private lastVoiceDiagnostic: VoicePlaybackDiagnostic | null = null;
  private ttsMemoryCache = new Map<
    string,
    { audio: string; mimeType: 'audio/wav' | 'audio/mpeg'; providerUsed?: string }
  >();
  private ttsInFlightMap = new Map<
    string,
    Promise<{ audio: string; mimeType: 'audio/wav' | 'audio/mpeg'; providerUsed?: string } | null>
  >();
  private listeners = new Set<SpeakingListener>();

  setVoiceEngineMode(mode: VoiceEngineMode) {
    this.voiceEngineMode = mode || 'auto';
  }

  getVoiceEngineMode(): VoiceEngineMode {
    return this.voiceEngineMode;
  }

  getLastVoicePlaybackDiagnostic(): VoicePlaybackDiagnostic | null {
    return this.lastVoiceDiagnostic;
  }

  shouldClientHandleKeystoreElevenLabs(): boolean {
    return (
      this.hasNativeElevenKeystoreKey() &&
      this.voiceEngineMode !== 'gemini_neural' &&
      this.voiceEngineMode !== 'system_tts'
    );
  }

  private recordDiagnostic(
    channel: VoicePlaybackDiagnostic['channel'],
    detail: string
  ) {
    this.lastVoiceDiagnostic = {
      channel,
      detail,
      atIso: new Date().toISOString(),
    };
  }

  setPreferredTtsEngine(engine: TtsEngineId) {
    this.preferredTtsEngine = engine;
  }

  getPreferredTtsEngine(): TtsEngineId {
    return this.preferredTtsEngine;
  }

  setPreferredElevenLabsVoiceId(voiceId?: string) {
    const clean = (voiceId || '').trim();
    const next =
      !/^(sk|xi)_/i.test(clean) && /^[A-Za-z0-9_-]{6,64}$/.test(clean) ? clean : '';
    if (this.preferredElevenLabsVoiceId !== next) {
      this.preferredElevenLabsVoiceId = next;
      this.clearLocalTtsCache();
    }
  }

  getPreferredElevenLabsVoiceId(): string {
    return this.preferredElevenLabsVoiceId;
  }

  setEmotionalVoiceEnabled(enabled: boolean) {
    this.emotionalVoiceDefault = Boolean(enabled);
  }

  getEmotionalVoiceEnabled(): boolean {
    return this.emotionalVoiceDefault;
  }

  clearLocalTtsCache() {
    this.ttsMemoryCache.clear();
    this.ttsInFlightMap.clear();
  }

  getPlaybackState(): AssistantPlaybackState {
    return this.playbackState;
  }

  subscribePlaybackState(fn: PlaybackStateListener): () => void {
    this.playbackStateListeners.add(fn);
    fn(this.playbackState);
    return () => {
      this.playbackStateListeners.delete(fn);
    };
  }

  private setPlaybackState(state: AssistantPlaybackState, label?: string) {
    this.playbackState = state;
    if (label) {
      this.lastSpokenLabel = label;
    }
    this.playbackStateListeners.forEach((fn) => {
      try {
        fn(state);
      } catch {}
    });

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState =
          state === 'playing' ? 'playing' : state === 'paused' ? 'paused' : 'none';
      } catch {}
    }

    try {
      const bridge = (window as any)?.ZaraAndroidBridge;
      if (bridge?.syncMediaPlaybackNotification) {
        const title =
          state === 'playing'
            ? 'Aaira Speaking'
            : state === 'paused'
            ? 'Aaira Paused'
            : 'Aaira Voice Ready';
        const subtitle =
          this.lastSpokenLabel ||
          (state === 'playing'
            ? 'Aaira Expressive Female Voice Active'
            : state === 'paused'
            ? 'Tap Resume to continue Aaira'
            : 'Aaira voice idle');
        bridge.syncMediaPlaybackNotification(state, title, subtitle.slice(0, 90));
      }
    } catch {}
  }

  constructor() {
    if (typeof window !== 'undefined') {
      const unlockEvents = ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'];
      const handleUserGesture = () => {
        this.unlock();
      };
      unlockEvents.forEach((evt) => {
        window.addEventListener(evt, handleUserGesture, { passive: true });
      });

      const handleAutoWake = () => {
        if (!this.isUnlocked) {
          this.tryAutoUnlockForInstalledPWA();
        } else {
          this.pokeBackgroundKeepAlive();
        }
      };
      window.addEventListener('focus', handleAutoWake);
      window.addEventListener('pageshow', handleAutoWake);

      window.addEventListener('assistant-media-control', (evt: any) => {
        const action = String(evt?.detail?.action || '').toLowerCase();
        if (action === 'pause') {
          this.pauseAudio();
        } else if (action === 'resume' || action === 'play') {
          this.playOrResumeAudio();
        } else if (action === 'stop') {
          this.stopAudio(true);
        }
      });

      window.addEventListener('zara-elevenlabs-playback-state', (evt: any) => {
        const state = String(evt?.detail?.state || '').toLowerCase();
        if (state === 'playing') {
          this.nativeElevenLabsPlaying = true;
          this.setSpeakingState(true);
        } else if (state === 'paused') {
          this.nativeElevenLabsPlaying = true;
          this.setPlaybackState('paused');
          this.isSpeaking = false;
          this.listeners.forEach((fn) => {
            try {
              fn(false);
            } catch {}
          });
        } else if (state === 'stopped' || state === 'error') {
          this.nativeElevenLabsPlaying = false;
          this.setSpeakingState(false);
          this.setPlaybackState('stopped');
          const resolver = this.nativeElevenLabsCompletionResolver;
          this.nativeElevenLabsCompletionResolver = null;
          resolver?.(state === 'stopped');
        }
      });

      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          const ms = navigator.mediaSession;
          ms.setActionHandler('play', () => this.playOrResumeAudio());
          ms.setActionHandler('pause', () => this.pauseAudio());
          ms.setActionHandler('stop', () => this.stopAudio(true));
        } catch {}
      }

      // Attempt immediate auto-unlock on launch (succeeds automatically in installed Android PWAs / WebAPKs!)
      window.setTimeout(() => {
        this.tryAutoUnlockForInstalledPWA();
      }, 250);
    }
  }

  subscribeSpeaking(fn: SpeakingListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private voiceNoticeListeners = new Set<VoiceNoticeListener>();

  subscribeVoiceNotice(fn: VoiceNoticeListener): () => void {
    this.voiceNoticeListeners.add(fn);
    return () => {
      this.voiceNoticeListeners.delete(fn);
    };
  }

  notifyVoiceNotice(event: VoiceNoticeEvent) {
    this.voiceNoticeListeners.forEach((fn) => {
      try {
        fn(event);
      } catch {}
    });
  }

  public ensureSpeakerAudioRoute() {
    this.ensureNativeSpeakerRoute();
    try {
      if (this.audioCtx && this.audioCtx.state === 'suspended' && this.playbackState !== 'paused') {
        this.audioCtx.resume().catch(() => {});
      }
    } catch {}
  }

  private ensureNativeSpeakerRoute() {
    try {
      (window as any)?.ZaraAndroidBridge?.ensureSpeakerAudioRoute?.();
    } catch {}
  }

  private setSpeakingState(val: boolean) {
    if (this.isSpeaking !== val) {
      if (!this.isSpeaking && val) {
        this.speakStartTime = Date.now();
      } else if (this.isSpeaking && !val) {
        this.lastSpeakEndTime = Date.now();
        this.speakStartTime = 0;
      }
      this.isSpeaking = val;
      if (val) {
        this.setPlaybackState('playing');
      } else if (this.playbackState !== 'paused') {
        this.setPlaybackState('stopped');
      }
      this.listeners.forEach((fn) => {
        try {
          fn(val);
        } catch {}
      });
    }
  }

  // Autonomous Audio Self-Heal: clears stuck speaking state (>180s), resumes suspended AudioContext, and restores Lock-Screen AudioFocus
  selfHealAudioPipeline(): boolean {
    let repaired = false;
    if (this.isSpeaking && this.speakStartTime > 0 && Date.now() - this.speakStartTime > 180000) {
      this.stopAudio();
      repaired = true;
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
      repaired = true;
    }
    if (this.keepAliveHoldEnabled && !this.isPlayingReplyOnBgChannel) {
      const el = this.ensureBgSafeAudioElement();
      if (el && el.paused) {
        this.restoreSilentKeepAliveLoop();
        repaired = true;
      }
    }
    return repaired;
  }

  getLastSpeakEndTime(): number {
    return this.isSpeaking ? Date.now() : this.lastSpeakEndTime;
  }

  getAudioContext(): AudioContext {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      const AudioCtxClass = window.AudioContext || (window as any).webkitAudioContext;
      this.audioCtx = new AudioCtxClass();
      this.masterAnalyser = null;
      this.masterLimiter = null;
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  private getAnalyser(): AnalyserNode {
    const ctx = this.getAudioContext();
    if (!this.masterAnalyser) {
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 20;
      limiter.ratio.value = 2.2;
      limiter.attack.value = 0.008;
      limiter.release.value = 0.25;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.55;

      limiter.connect(analyser);
      analyser.connect(ctx.destination);
      this.masterLimiter = limiter;
      this.masterAnalyser = analyser;
      this.timeDomainData = new Uint8Array(analyser.fftSize);
      this.freqDomainData = new Uint8Array(analyser.frequencyBinCount);
    }
    return this.masterAnalyser;
  }

  private getMasterInputNode(): AudioNode {
    this.getAnalyser();
    return this.masterLimiter || this.masterAnalyser!;
  }

  private applySmoothEdgeRamps(buffer: AudioBuffer, fadeSec = 0.005): void {
    const fadeSamples = Math.min(
      Math.floor(buffer.sampleRate * fadeSec),
      Math.floor(buffer.length / 4)
    );
    if (fadeSamples <= 1) return;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < fadeSamples; i++) {
        const ramp = 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeSamples);
        data[i] *= ramp;
        const tailIdx = data.length - 1 - i;
        data[tailIdx] *= ramp;
      }
    }
  }

  private getKeepAliveUri(): string {
    if (!this.keepAliveWavUri && typeof window !== 'undefined') {
      this.keepAliveWavUri = buildSilentKeepAliveWavUri();
    }
    return (
      this.keepAliveWavUri ||
      'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'
    );
  }

  private ensureBgSafeAudioElement(): HTMLAudioElement | null {
    if (typeof document === 'undefined') return null;
    if (!this.bgSafeAudio) {
      const el = document.createElement('audio');
      el.preload = 'auto';
      el.setAttribute('playsinline', 'true');
      el.setAttribute('webkit-playsinline', 'true');
      this.bgSafeAudio = el;
    }
    return this.bgSafeAudio;
  }

  // Keep OS MediaSession & AudioFocus alive continuously when Voice Commander is ON
  enableBackgroundAudioFocus(enable: boolean) {
    this.keepAliveHoldEnabled = enable;
    const el = this.ensureBgSafeAudioElement();
    if (!el) return;

    if (enable) {
      if (!this.isPlayingReplyOnBgChannel) {
        this.restoreSilentKeepAliveLoop();
      }
    } else if (!this.isPlayingReplyOnBgChannel) {
      try {
        el.pause();
      } catch {}
    }
  }

  pokeBackgroundKeepAlive() {
    if (!this.keepAliveHoldEnabled || this.isPlayingReplyOnBgChannel) return;
    const el = this.ensureBgSafeAudioElement();
    if (el && el.paused) {
      this.restoreSilentKeepAliveLoop();
    }
  }

  private restoreSilentKeepAliveLoop() {
    const el = this.ensureBgSafeAudioElement();
    if (!el || this.isPlayingReplyOnBgChannel) return;
    if (!this.keepAliveHoldEnabled) {
      try {
        el.pause();
      } catch {}
      return;
    }
    try {
      el.onended = null;
      el.onerror = null;
      el.loop = true;
      el.playbackRate = 1.0;
      el.volume = 0.015;
      const uri = this.getKeepAliveUri();
      if (el.src !== uri) {
        el.src = uri;
      }
      el.play().catch(() => {});
      this.updateLockScreenMetadata('Aaira Voice Companion Active', 'Listening on Side / Lock Screen / Background');
    } catch {}
  }

  updateLockScreenMetadata(title: string, subtitle?: string) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      const ms = navigator.mediaSession;
      if (typeof MediaMetadata !== 'undefined') {
        ms.metadata = new MediaMetadata({
          title: title.slice(0, 90),
          artist: subtitle ? subtitle.slice(0, 90) : 'Aaira AI · Voice Playback',
          album: 'Aaira AI Companion',
          artwork: [
            { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
            { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          ],
        });
      }
      ms.playbackState = this.playbackState === 'paused' ? 'paused' : 'playing';
    } catch {}
  }

  private tryAutoUnlockForInstalledPWA() {
    try {
      const el = this.ensureBgSafeAudioElement();
      if (el && !this.isPlayingReplyOnBgChannel) {
        el.loop = true;
        el.volume = 0.015;
        el.src = this.getKeepAliveUri();
        el.play()
          .then(() => {
            this.isUnlocked = true;
            if (!this.keepAliveHoldEnabled) {
              el.pause();
              el.volume = 1.0;
            }
          })
          .catch(() => {});
      }
    } catch {}
  }

  // Zero-GC 60fps lip-sync output level (0..1) and vowel roundness (0..1)
  getLipSyncMetrics(out: { open: number; round: number }) {
    if (!this.isSpeaking) {
      out.open = 0;
      out.round = 0;
      return;
    }

    if (!this.masterAnalyser || this.isPlayingReplyOnBgChannel) {
      const t = performance.now() * 0.014;
      out.open = 0.38 + Math.sin(t) * 0.26;
      out.round = 0.52;
      return;
    }

    this.masterAnalyser.getByteTimeDomainData(this.timeDomainData);
    let sumSq = 0;
    const len = this.timeDomainData.length;
    for (let i = 0; i < len; i++) {
      const v = (this.timeDomainData[i] - 128) / 128;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / len);

    this.masterAnalyser.getByteFrequencyData(this.freqDomainData);
    let lowEnergy = 0;
    let midHighEnergy = 0;
    for (let i = 2; i < 12; i++) lowEnergy += this.freqDomainData[i];
    for (let i = 12; i < 40; i++) midHighEnergy += this.freqDomainData[i];

    const open = Math.min(1, Math.max(0, (rms - 0.012) * 5.2));
    const total = lowEnergy + midHighEnergy + 1;
    const round = Math.min(1, Math.max(0, (lowEnergy / total) * 1.45));

    out.open = open;
    out.round = round;
  }

  getOutputLevel(): number {
    if (!this.isSpeaking) return 0;
    if (!this.masterAnalyser || this.isPlayingReplyOnBgChannel) {
      return 0.45 + Math.sin(performance.now() * 0.016) * 0.25;
    }
    this.masterAnalyser.getByteTimeDomainData(this.timeDomainData);
    let sumSq = 0;
    const len = this.timeDomainData.length;
    for (let i = 0; i < len; i++) {
      const v = (this.timeDomainData[i] - 128) / 128;
      sumSq += v * v;
    }
    const measured = Math.min(1, Math.sqrt(sumSq / len) * 4.8);
    if (measured > 0.02) return measured;
    return 0.38 + Math.sin(performance.now() * 0.015) * 0.22;
  }

  // Unlock Web Audio AND persistent Lock-Screen HTMLAudioElement inside user gesture handlers
  unlock() {
    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      if (!this.isUnlocked) {
        const buffer = ctx.createBuffer(1, 1, 22050);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        source.start(0);

        const el = this.ensureBgSafeAudioElement();
        if (el && !this.isPlayingReplyOnBgChannel) {
          if (this.keepAliveHoldEnabled) {
            this.restoreSilentKeepAliveLoop();
          } else {
            el.loop = false;
            el.src = this.getKeepAliveUri();
            el.volume = 0.01;
            el.play()
              .then(() => {
                if (!this.keepAliveHoldEnabled && !this.isPlayingReplyOnBgChannel) {
                  el.pause();
                }
                el.volume = 1.0;
              })
              .catch(() => {
                el.volume = 1.0;
              });
          }
        }

        this.isUnlocked = true;
      } else if (this.keepAliveHoldEnabled && !this.isPlayingReplyOnBgChannel) {
        this.pokeBackgroundKeepAlive();
      }
    } catch {
      // ignore if AudioContext unavailable
    }
  }

  // UI/mic tap oscillator chimes disabled so taps and background listening remain completely silent
  playChime(
    _type: 'activate' | 'heart' | 'blush' | 'tap' | 'message' | 'call_connect' | 'call_end'
  ) {
    return;
  }

  clearLiveQueue() {
    if (this.liveFlushTimer !== null) {
      window.clearTimeout(this.liveFlushTimer);
      this.liveFlushTimer = null;
    }
    if (this.liveIdleWatchdogTimer !== null) {
      window.clearTimeout(this.liveIdleWatchdogTimer);
      this.liveIdleWatchdogTimer = null;
    }
    this.livePendingChunks = [];
    this.livePendingSamples = 0;
    this.liveStreamStarted = false;

    this.liveSources.forEach((src) => {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {}
    });
    this.liveSources.clear();
    this.nextLiveStartTime = 0;
    if (!this.currentSource && !this.currentAudio) {
      this.setSpeakingState(false);
    }
  }

  private flushLivePcmBuffer() {
    if (this.liveFlushTimer !== null) {
      window.clearTimeout(this.liveFlushTimer);
      this.liveFlushTimer = null;
    }
    if (this.livePendingChunks.length === 0 || this.livePendingSamples <= 0) return;

    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const masterIn = this.getMasterInputNode();

      const totalSamples = this.livePendingSamples;
      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const chunk of this.livePendingChunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      this.livePendingChunks = [];
      this.livePendingSamples = 0;

      const isUnderrun = !this.liveStreamStarted || this.nextLiveStartTime <= ctx.currentTime + 0.012;
      // Only soften the very opening edge of a burst (never dip interior continuous chunks to 0!)
      if (isUnderrun && totalSamples > 48) {
        const rampIn = Math.min(64, Math.floor(totalSamples / 4));
        for (let i = 0; i < rampIn; i++) {
          merged[i] *= i / rampIn;
        }
      }

      const audioBuffer = ctx.createBuffer(1, totalSamples, 24000);
      audioBuffer.getChannelData(0).set(merged);

      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;

      const gain = ctx.createGain();
      gain.gain.value = 0.94;
      source.connect(gain);
      gain.connect(masterIn);

      // Lead slightly on initial burst / underrun (95ms) then append strictly sample-contiguously
      const startAt = isUnderrun ? ctx.currentTime + 0.095 : this.nextLiveStartTime;
      this.liveStreamStarted = true;
      this.nextLiveStartTime = startAt + audioBuffer.duration;

      this.liveSources.add(source);
      this.setSpeakingState(true);

      // Watchdog prevents suspended AudioContext or missed onended from locking live echo guard indefinitely
      if (this.liveIdleWatchdogTimer !== null) {
        window.clearTimeout(this.liveIdleWatchdogTimer);
      }
      const watchdogMs = Math.min(20000, Math.max(3000, Math.ceil((this.nextLiveStartTime - ctx.currentTime) * 1000) + 2500));
      this.liveIdleWatchdogTimer = window.setTimeout(() => {
        this.liveIdleWatchdogTimer = null;
        if (this.liveSources.size > 0 && this.livePendingChunks.length === 0) {
          this.liveSources.forEach((s) => {
            try {
              s.onended = null;
              s.stop();
              s.disconnect();
            } catch {}
          });
          this.liveSources.clear();
          this.nextLiveStartTime = 0;
          this.liveStreamStarted = false;
          if (!this.currentSource && !this.currentAudio) {
            this.setSpeakingState(false);
            if (this.keepAliveHoldEnabled) {
              this.restoreSilentKeepAliveLoop();
            }
          }
        }
      }, watchdogMs);

      source.onended = () => {
        this.liveSources.delete(source);
        if (
          this.liveSources.size === 0 &&
          this.livePendingChunks.length === 0 &&
          !this.currentSource &&
          !this.currentAudio
        ) {
          if (this.liveIdleWatchdogTimer !== null) {
            window.clearTimeout(this.liveIdleWatchdogTimer);
            this.liveIdleWatchdogTimer = null;
          }
          this.nextLiveStartTime = 0;
          this.liveStreamStarted = false;
          this.setSpeakingState(false);
          if (this.keepAliveHoldEnabled) {
            this.restoreSilentKeepAliveLoop();
          }
        }
      };

      source.start(startAt);
    } catch (err) {
      console.warn('Live PCM flush warning:', err);
      this.liveSources.clear();
      this.nextLiveStartTime = 0;
      this.liveStreamStarted = false;
      this.setSpeakingState(false);
    }
  }

  enqueueLivePcm24k(base64Pcm: string) {
    if (!base64Pcm) return;
    try {
      this.ensureNativeSpeakerRoute();
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      // Pause silent keep-alive element while streaming live speech so Android audio mixer does not glitch
      if (this.bgSafeAudio && !this.isPlayingReplyOnBgChannel && !this.bgSafeAudio.paused) {
        try {
          this.bgSafeAudio.pause();
        } catch {}
      }

      const binary = window.atob(base64Pcm);
      const byteLength = binary.length - (binary.length % 2);
      if (byteLength <= 0) return;

      const bytes = new Uint8Array(byteLength);
      for (let i = 0; i < byteLength; i++) {
        bytes[i] = binary.charCodeAt(i);
      }

      const view = new DataView(bytes.buffer);
      const numSamples = byteLength / 2;
      const float32 = new Float32Array(numSamples);
      for (let i = 0; i < numSamples; i++) {
        float32[i] = view.getInt16(i * 2, true) / 32768;
      }

      this.livePendingChunks.push(float32);
      this.livePendingSamples += numSamples;
      this.setSpeakingState(true);

      const isStreamIdle = !this.liveStreamStarted || this.nextLiveStartTime <= ctx.currentTime + 0.015;
      // Pre-buffer at least ~120ms (2880 samples @ 24kHz) on stream start/underrun, or 80ms (1920 samples) mid-stream
      const targetBatchSamples = isStreamIdle ? 2880 : 1920;

      if (this.livePendingSamples >= targetBatchSamples) {
        this.flushLivePcmBuffer();
      } else if (this.liveFlushTimer === null) {
        this.liveFlushTimer = window.setTimeout(() => {
          this.liveFlushTimer = null;
          this.flushLivePcmBuffer();
        }, 65);
      }
    } catch (err) {
      console.warn('Live PCM playback warning:', err);
    }
  }

  pauseAudio(): boolean {
    if (this.playbackState !== 'playing') return false;
    if (this.nativeElevenLabsPlaying) {
      try {
        if ((window as any)?.ZaraAndroidBridge?.pauseNativeElevenLabsAudio?.()) {
          this.setPlaybackState('paused');
          this.isSpeaking = false;
          this.listeners.forEach((fn) => {
            try {
              fn(false);
            } catch {}
          });
          return true;
        }
      } catch {}
    }
    this.setPlaybackState('paused');
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
      } catch {}
    }
    if (this.audioCtx && this.audioCtx.state === 'running') {
      try {
        this.audioCtx.suspend().catch(() => {});
      } catch {}
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        if (window.speechSynthesis.speaking) {
          window.speechSynthesis.pause();
        }
      } catch {}
    }
    try {
      (window as any)?.ZaraAndroidBridge?.stopNativeTts?.();
    } catch {}
    this.isSpeaking = false;
    this.listeners.forEach((fn) => {
      try {
        fn(false);
      } catch {}
    });
    return true;
  }

  resumeAudio(): boolean {
    if (this.playbackState !== 'paused') return false;
    this.ensureNativeSpeakerRoute();
    if (this.nativeElevenLabsPlaying) {
      try {
        if ((window as any)?.ZaraAndroidBridge?.resumeNativeElevenLabsAudio?.()) {
          this.setPlaybackState('playing');
          this.isSpeaking = true;
          this.listeners.forEach((fn) => {
            try {
              fn(true);
            } catch {}
          });
          return true;
        }
      } catch {}
    }
    this.setPlaybackState('playing');
    if (this.currentAudio && this.currentAudio.paused) {
      this.currentAudio.play().catch(() => {});
      this.isSpeaking = true;
      this.listeners.forEach((fn) => {
        try {
          fn(true);
        } catch {}
      });
      return true;
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended' && this.currentSource) {
      this.audioCtx.resume().catch(() => {});
      this.isSpeaking = true;
      this.listeners.forEach((fn) => {
        try {
          fn(true);
        } catch {}
      });
      return true;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        if (window.speechSynthesis.paused) {
          window.speechSynthesis.resume();
          this.isSpeaking = true;
          this.listeners.forEach((fn) => {
            try {
              fn(true);
            } catch {}
          });
          return true;
        }
      } catch {}
    }
    return false;
  }

  async playOrResumeAudio(): Promise<boolean> {
    if (this.playbackState === 'paused' && this.resumeAudio()) {
      return true;
    }
    if (this.lastSpokenText) {
      await this.speakText(this.lastSpokenText, this.lastSpokenOptions);
      return true;
    }
    return false;
  }

  stopAudio(clearEchoTail = false) {
    this.activePlaybackId += 1;
    this.playbackState = 'stopped';
    this.clearLiveQueue();

    if (this.safetyTimer !== null) {
      window.clearTimeout(this.safetyTimer);
      this.safetyTimer = null;
    }

    if (this.currentSource) {
      try {
        this.currentSource.onended = null;
        this.currentSource.stop();
        this.currentSource.disconnect();
      } catch {}
      this.currentSource = null;
    }

    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }

    if (this.currentAudio) {
      try {
        this.currentAudio.onended = null;
        this.currentAudio.onerror = null;
        this.isPlayingReplyOnBgChannel = false;
        if (this.keepAliveHoldEnabled && this.currentAudio === this.bgSafeAudio) {
          this.restoreSilentKeepAliveLoop();
        } else {
          this.currentAudio.pause();
        }
      } catch {}
      this.currentAudio = null;
    }

    if (this.bgSafeBlobUrl) {
      try {
        URL.revokeObjectURL(this.bgSafeBlobUrl);
      } catch {}
      this.bgSafeBlobUrl = null;
    }

    try {
      (window as any)?.ZaraAndroidBridge?.stopNativeElevenLabsAudio?.();
      (window as any)?.ZaraAndroidBridge?.stopNativeTts?.();
    } catch {}
    this.nativeElevenLabsPlaying = false;
    if (this.nativeElevenLabsCompletionResolver) {
      const resolver = this.nativeElevenLabsCompletionResolver;
      this.nativeElevenLabsCompletionResolver = null;
      resolver(false);
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }

    this.setSpeakingState(false);
    this.setPlaybackState('stopped');
    if (clearEchoTail) {
      this.lastSpeakEndTime = 0;
    }
  }

  private base64ToArrayBuffer(base64: string): ArrayBuffer {
    const binaryString = window.atob(base64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
  }

  // Play reply directly on the continuously-active Lock-Screen/Background <audio> channel so OS never blocks speech!
  private async playViaHtmlAudioElement(
    rawBuffer: ArrayBuffer,
    rate: number,
    spokenLabel?: string,
    onStart?: () => void,
    onEnd?: () => void,
    mimeType: 'audio/wav' | 'audio/mpeg' = 'audio/wav'
  ): Promise<boolean> {
    try {
      const blob = new Blob([rawBuffer], { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      this.bgSafeBlobUrl = blobUrl;

      const audio = this.ensureBgSafeAudioElement() || new Audio();
      this.isPlayingReplyOnBgChannel = true;
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {}
      audio.loop = false;
      audio.src = blobUrl;
      audio.volume = 1.0;
      audio.playbackRate = rate;
      if ('preservesPitch' in audio) {
        (audio as any).preservesPitch = true;
      }
      this.currentAudio = audio;
      this.setSpeakingState(true);
      if (spokenLabel) {
        this.updateLockScreenMetadata('Aaira AI Voice', spokenLabel);
        this.setPlaybackState('playing', spokenLabel);
      }
      onStart?.();

      return await new Promise<boolean>((resolve) => {
        let done = false;
        const complete = (ok: boolean) => {
          if (done) return;
          done = true;
          this.isPlayingReplyOnBgChannel = false;
          if (this.bgSafeBlobUrl === blobUrl) {
            URL.revokeObjectURL(blobUrl);
            this.bgSafeBlobUrl = null;
          }
          if (this.safetyTimer !== null) {
            window.clearTimeout(this.safetyTimer);
            this.safetyTimer = null;
          }
          if (this.currentAudio === audio) {
            this.currentAudio = null;
            this.playbackState = 'stopped';
            this.setSpeakingState(false);
          }
          if (this.keepAliveHoldEnabled) {
            this.restoreSilentKeepAliveLoop();
          }
          onEnd?.();
          resolve(ok);
        };

        audio.onended = () => complete(true);
        audio.onerror = () => complete(false);
        const bytesPerSec = mimeType === 'audio/mpeg' ? 16000 : 48000;
        const estDurationMs = Math.ceil((Math.max(0, rawBuffer.byteLength - 44) / bytesPerSec / rate) * 1000);
        const safeTimeoutMs = Math.min(180000, Math.max(8000, estDurationMs + 6000));
        this.safetyTimer = window.setTimeout(() => {
          if (this.playbackState !== 'paused') complete(true);
        }, safeTimeoutMs);
        audio.play().catch(() => complete(false));
      });
    } catch {
      this.isPlayingReplyOnBgChannel = false;
      if (this.keepAliveHoldEnabled) {
        this.restoreSilentKeepAliveLoop();
      }
      this.setSpeakingState(false);
      onEnd?.();
      return false;
    }
  }

  // Play Neural MP3/WAV base64 — uses HTMLAudio when screen is hidden (supports lock-screen & pause/resume seamlessly)
  async playAudioBase64(
    base64Audio: string,
    playbackRate = 1.0,
    onStart?: () => void,
    onEnd?: () => void,
    spokenLabel?: string,
    mimeType: 'audio/wav' | 'audio/mpeg' = 'audio/wav'
  ): Promise<boolean> {
    if (!base64Audio) return false;
    this.stopAudio();
    this.ensureNativeSpeakerRoute();
    const playbackId = this.activePlaybackId;
    const rate = Math.max(0.85, Math.min(1.25, playbackRate || 1.03));
    const isScreenHidden =
      typeof document !== 'undefined' &&
      (document.visibilityState === 'hidden' || !document.hasFocus?.());

    const rawBuffer = this.base64ToArrayBuffer(base64Audio);
    if (isScreenHidden) {
      return this.playViaHtmlAudioElement(rawBuffer, rate, spokenLabel, onStart, onEnd, mimeType);
    }

    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        await Promise.race([
          ctx.resume(),
          new Promise((_, rej) => window.setTimeout(() => rej(new Error('ctx_suspended')), 1100)),
        ]);
      }

      if (playbackId !== this.activePlaybackId) {
        onEnd?.();
        return true;
      }

      if (ctx.state === 'running') {
        if (this.bgSafeAudio && !this.isPlayingReplyOnBgChannel && !this.bgSafeAudio.paused) {
          try {
            this.bgSafeAudio.pause();
          } catch {}
          await new Promise((resolve) => window.setTimeout(resolve, 25));
        }

        const masterIn = this.getMasterInputNode();
        const audioBuffer = await ctx.decodeAudioData(rawBuffer.slice(0));

        if (playbackId !== this.activePlaybackId) {
          if (this.keepAliveHoldEnabled) this.restoreSilentKeepAliveLoop();
          onEnd?.();
          return true;
        }

        this.applySmoothEdgeRamps(audioBuffer, 0.004);

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.playbackRate.value = rate;

        const gainNode = ctx.createGain();
        gainNode.gain.value = 0.96;
        source.connect(gainNode);
        gainNode.connect(masterIn);

        this.currentSource = source;
        if (spokenLabel) {
          this.updateLockScreenMetadata('Aaira AI Voice', spokenLabel);
          this.lastSpokenLabel = spokenLabel;
        }
        this.setSpeakingState(true);
        onStart?.();

        return await new Promise<boolean>((resolve) => {
          let finished = false;
          let pausedAccumulatedMs = 0;
          let pausedAtMs = 0;
          let progressGuardId: number | null = null;
          const finishOnce = () => {
            if (finished) return;
            finished = true;
            if (progressGuardId !== null) {
              window.clearInterval(progressGuardId);
              progressGuardId = null;
            }
            if (this.safetyTimer !== null) {
              window.clearTimeout(this.safetyTimer);
              this.safetyTimer = null;
            }
            if (this.currentSource === source) {
              try {
                source.onended = null;
                source.disconnect();
                gainNode.disconnect();
              } catch {}
              this.currentSource = null;
              this.playbackState = 'stopped';
              this.setSpeakingState(false);
            }
            if (this.keepAliveHoldEnabled && playbackId === this.activePlaybackId) {
              this.restoreSilentKeepAliveLoop();
            }
            onEnd?.();
            resolve(true);
          };

          source.onended = finishOnce;
          const actualDurSec = audioBuffer.duration / rate;
          const startCtxTime = ctx.currentTime + 0.025;
          const durationMs = Math.ceil(actualDurSec * 1000) + 12000;
          this.safetyTimer = window.setTimeout(() => {
            if (this.playbackState !== 'paused') finishOnce();
          }, durationMs);
          progressGuardId = window.setInterval(() => {
            if (this.playbackState === 'paused') {
              if (!pausedAtMs) pausedAtMs = Date.now();
              return;
            }
            if (pausedAtMs > 0) {
              pausedAccumulatedMs += Date.now() - pausedAtMs;
              pausedAtMs = 0;
            }
            if (
              ctx.state === 'running' &&
              ctx.currentTime - startCtxTime > actualDurSec + 4.5 + pausedAccumulatedMs / 1000
            ) {
              finishOnce();
            }
          }, 500);

          source.start(startCtxTime);
        });
      }
    } catch (webAudioErr) {
      console.warn('WebAudio decode fallback to HTMLAudio:', webAudioErr);
    }

    if (playbackId !== this.activePlaybackId) {
      onEnd?.();
      return true;
    }
    return this.playViaHtmlAudioElement(rawBuffer, rate, spokenLabel, onStart, onEnd, mimeType);
  }

  private maybeShowBackgroundReplyNotification(_text: string) {
    // Disabled redundant popup/notification chime spam during background voice playback
    return;
  }

  private async fetchTtsWithDeduplication(payload: {
    text: string;
    userText?: string;
    voiceName: string;
    language: string;
    loveMode: boolean;
    romanceIntensity: string;
    emotionMode: ZaraEmotionMode;
    ttsEngine: TtsEngineId;
    emotionalVoiceEnabled: boolean;
    elevenLabsVoiceId?: string;
  }): Promise<{ audio: string; mimeType: 'audio/wav' | 'audio/mpeg'; providerUsed?: string } | null> {
    const clean = stripVoiceTags(payload.text);
    if (!clean) return null;
    const elevenVoice = (payload.elevenLabsVoiceId || this.preferredElevenLabsVoiceId || '').trim();
    const cacheKey = `${payload.voiceName}:${elevenVoice || 'def'}:${payload.language}:${payload.emotionalVoiceEnabled ? 'emo' : 'flat'}:${payload.emotionMode}:${payload.loveMode ? '1' : '0'}:${clean}`;

    if (clean.length <= 1500 && this.ttsMemoryCache.has(cacheKey)) {
      return this.ttsMemoryCache.get(cacheKey)!;
    }

    const inFlight = this.ttsInFlightMap.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const reqPromise = (async (): Promise<{
      audio: string;
      mimeType: 'audio/wav' | 'audio/mpeg';
      providerUsed?: string;
    } | null> => {
      try {
        const authHeaders = await getOwnerAuthHeaders();
        const res = await fetchWithContainerWakeup(
          '/api/tts',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...authHeaders,
            },
            body: JSON.stringify({
              text: clean,
              userText: payload.userText || '',
              voiceName: payload.voiceName,
              language: payload.language,
              loveMode: payload.loveMode,
              romanceIntensity: payload.romanceIntensity,
              emotionMode: payload.emotionMode,
              ttsEngine: payload.ttsEngine,
              emotionalVoiceEnabled: payload.emotionalVoiceEnabled,
              elevenLabsVoiceId: elevenVoice || undefined,
            }),
          },
          { maxWakeRetries: 1, timeoutMs: 12000 }
        );

        if (!res.ok) return null;
        const data = await res.json();
        if (!data.audio || data.fallback) return null;

        const mimeType: 'audio/wav' | 'audio/mpeg' =
          data.audioMimeType === 'audio/mpeg' || data.format === 'mp3' ? 'audio/mpeg' : 'audio/wav';
        const result = {
          audio: data.audio as string,
          mimeType,
          providerUsed: typeof data.providerUsed === 'string' ? data.providerUsed : undefined,
        };

        if (clean.length <= 1500) {
          if (this.ttsMemoryCache.size >= 40) {
            const firstKey = this.ttsMemoryCache.keys().next().value;
            if (firstKey) this.ttsMemoryCache.delete(firstKey);
          }
          this.ttsMemoryCache.set(cacheKey, result);
        }
        return result;
      } catch {
        return null;
      }
    })();

    this.ttsInFlightMap.set(cacheKey, reqPromise);
    try {
      return await reqPromise;
    } finally {
      this.ttsInFlightMap.delete(cacheKey);
    }
  }

  // Convert any text message to a playable & downloadable Female Neural Blob URL
  async synthesizeVoiceAudio(
    text: string,
    options?: {
      language?: string;
      voiceName?: string;
      loveMode?: boolean;
      romanceIntensity?: string;
      emotionMode?: ZaraEmotionMode;
      ttsEngine?: TtsEngineId;
      emotionalVoiceEnabled?: boolean;
      userText?: string;
    }
  ): Promise<{ blobUrl: string; base64Wav: string; filename: string } | null> {
    const clean = stripVoiceTags(text);
    if (!clean) return null;
    try {
      const ownerSnap = getOwnerAuthSnapshot();
      const verifiedOwner = ownerSnap.isOwnerVerified;
      const rawVoice = options?.voiceName || 'Zephyr';
      const femaleVoice = rawVoice === 'Kore' || rawVoice === 'Aoede' ? rawVoice : 'Zephyr';

      const synth = await this.fetchTtsWithDeduplication({
        text: clean,
        userText: options?.userText,
        voiceName: femaleVoice,
        language: options?.language || 'auto',
        loveMode: verifiedOwner ? (options?.loveMode ?? true) : false,
        romanceIntensity: verifiedOwner ? (options?.romanceIntensity || 'bold') : 'calm',
        emotionMode: verifiedOwner ? (options?.emotionMode || 'apnapan') : 'calm',
        ttsEngine: options?.ttsEngine || this.preferredTtsEngine,
        emotionalVoiceEnabled:
          options?.emotionalVoiceEnabled !== undefined
            ? options.emotionalVoiceEnabled
            : this.emotionalVoiceDefault,
      });
      if (!synth?.audio) return null;

      const rawBuffer = this.base64ToArrayBuffer(synth.audio);
      const blob = new Blob([rawBuffer], { type: synth.mimeType });
      const blobUrl = URL.createObjectURL(blob);
      const ext = synth.mimeType === 'audio/mpeg' ? 'mp3' : 'wav';
      const filename = `ai-assistant-female-${femaleVoice.toLowerCase()}-${Date.now()}.${ext}`;
      return { blobUrl, base64Wav: synth.audio, filename };
    } catch {
      return null;
    }
  }

  private hasNativeElevenKeystoreKey(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      const raw = (window as any)?.ZaraAndroidBridge?.getElevenLabsVoiceStatusJson?.();
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      return Boolean(parsed?.hasApiKey);
    } catch {
      return false;
    }
  }

  private mapEmotionModeToNativeTag(emotionMode?: ZaraEmotionMode): string {
    switch (emotionMode) {
      case 'gussa':
        return '[angry]';
      case 'ladai':
        return '[fighting]';
      case 'narazgi':
        return '[jealous]';
      case 'udaas':
        return '[sad]';
      case 'khushi':
        return '[happy]';
      case 'masti':
        return '[laughs]';
      case 'emotional':
        return '[caring]';
      case 'pyar':
        return '[loving]';
      case 'calm':
        return '[calm]';
      default:
        return '[warmly]';
    }
  }

  private async speakViaNativeElevenLabsKeystore(params: {
    text: string;
    emotionMode?: ZaraEmotionMode;
    emotionalVoiceEnabled?: boolean;
    rate?: number;
    voiceIdOverride?: string;
    apiKeyOverride?: string;
    waitForPlaybackEnd?: boolean;
    onStart?: () => void;
    onEnd?: () => void;
  }): Promise<{
    ok: boolean;
    modelIdUsed?: string;
    voiceIdUsed?: string;
    statusCode?: number;
    message?: string;
    error?: string;
  }> {
    const bridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
    if (!bridge?.startElevenLabsNativeSpeech) {
      return { ok: false, error: 'Native Android Keystore ElevenLabs bridge is unavailable.' };
    }

    const cleanText = stripVoiceTags(params.text || '').trim();
    if (!cleanText) {
      return { ok: false, error: 'Empty text for ElevenLabs speech.' };
    }

    const requestId = `el-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const emotionTag = this.mapEmotionModeToNativeTag(params.emotionMode);
    const emotionalEnabled = params.emotionalVoiceEnabled !== false;
    const speed = Math.max(0.8, Math.min(1.25, params.rate ?? 1.0));
    const voiceOverride = (params.voiceIdOverride || this.preferredElevenLabsVoiceId || '').trim();
    const apiOverride = (params.apiKeyOverride || '').trim();

    return await new Promise((resolve) => {
      let settled = false;
      let timeoutId: number | null = null;

      const cleanup = () => {
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId);
          timeoutId = null;
        }
        window.removeEventListener('zara-elevenlabs-native-result', onResult);
      };

      const finish = (res: {
        ok: boolean;
        modelIdUsed?: string;
        voiceIdUsed?: string;
        statusCode?: number;
        message?: string;
        error?: string;
      }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const onResult = (evt: Event) => {
        const detail = (evt as CustomEvent<any>).detail || {};
        if (detail.requestId !== requestId) return;
        if (!detail.ok) {
          this.nativeElevenLabsPlaying = false;
          this.setSpeakingState(false);
          params.onEnd?.();
          finish({
            ok: false,
            statusCode: detail.statusCode,
            error: detail.error || 'ElevenLabs Android playback failed.',
          });
          return;
        }

        this.nativeElevenLabsPlaying = true;
        this.setSpeakingState(true);
        params.onStart?.();

        if (!params.waitForPlaybackEnd) {
          finish({
            ok: true,
            modelIdUsed: detail.modelIdUsed,
            voiceIdUsed: detail.voiceIdUsed,
            statusCode: detail.statusCode,
            message: detail.message,
          });
          return;
        }

        const estMs = Math.min(120000, Math.max(6000, cleanText.length * 110 + 4000));
        const endTimeout = window.setTimeout(() => {
          this.nativeElevenLabsPlaying = false;
          this.setSpeakingState(false);
          if (this.nativeElevenLabsCompletionResolver) {
            this.nativeElevenLabsCompletionResolver = null;
          }
          params.onEnd?.();
          finish({
            ok: true,
            modelIdUsed: detail.modelIdUsed,
            voiceIdUsed: detail.voiceIdUsed,
            statusCode: detail.statusCode,
            message: detail.message,
          });
        }, estMs);

        this.nativeElevenLabsCompletionResolver = () => {
          window.clearTimeout(endTimeout);
          params.onEnd?.();
          finish({
            ok: true,
            modelIdUsed: detail.modelIdUsed,
            voiceIdUsed: detail.voiceIdUsed,
            statusCode: detail.statusCode,
            message: detail.message,
          });
        };
      };

      window.addEventListener('zara-elevenlabs-native-result', onResult);
      timeoutId = window.setTimeout(() => {
        this.nativeElevenLabsPlaying = false;
        this.setSpeakingState(false);
        params.onEnd?.();
        finish({
          ok: false,
          error: 'Timed out waiting for ElevenLabs Android speech synthesis.',
        });
      }, 28000);

      try {
        const dispatched = Boolean(
          bridge.startElevenLabsNativeSpeech(
            requestId,
            cleanText,
            emotionTag,
            emotionalEnabled,
            0.45,
            0.78,
            0.35,
            speed,
            voiceOverride,
            apiOverride
          )
        );
        if (!dispatched) {
          finish({ ok: false, error: 'Could not start native ElevenLabs speech engine.' });
        }
      } catch (err: any) {
        finish({ ok: false, error: err?.message || 'Native ElevenLabs bridge error.' });
      }
    });
  }

  async speakText(
    text: string,
    options?: {
      language?: string;
      pitch?: number;
      rate?: number;
      voiceName?: string;
      loveMode?: boolean;
      romanceIntensity?: string;
      emotionMode?: ZaraEmotionMode;
      ttsEngine?: TtsEngineId;
      emotionalVoiceEnabled?: boolean;
      audioMimeType?: 'audio/wav' | 'audio/mpeg';
      ttsProvider?: string | null;
      userText?: string;
      base64Audio?: string | null;
      onStart?: () => void;
      onEnd?: () => void;
    }
  ): Promise<void> {
    const cleanCheck = stripVoiceTags(text || '');
    if (!cleanCheck && !options?.base64Audio) {
      options?.onEnd?.();
      return;
    }
    this.stopAudio();
    this.ensureNativeSpeakerRoute();
    const myPlaybackId = this.activePlaybackId;
    const rate = options?.rate ?? 1.04;
    const rawVoice = options?.voiceName || 'Zephyr';
    const voiceName = rawVoice === 'Kore' || rawVoice === 'Aoede' ? rawVoice : 'Zephyr';

    this.lastSpokenText = cleanCheck;
    this.lastSpokenLabel = cleanCheck.slice(0, 80);
    this.lastSpokenOptions = options ? { ...options, base64Audio: undefined } : undefined;

    const engineMode = this.voiceEngineMode || 'auto';

    // 1. Explicit System Device TTS mode bypasses cloud/ElevenLabs synthesis immediately
    if (engineMode === 'system_tts') {
      await this.speakWithOfflineFallback(cleanCheck, {
        ...options,
        voiceName,
      });
      return;
    }

    const shouldPreferNativeKeystoreEleven =
      engineMode !== 'gemini_neural' &&
      this.hasNativeElevenKeystoreKey() &&
      Boolean(cleanCheck) &&
      options?.ttsProvider !== 'elevenlabs' &&
      options?.ttsProvider !== 'gemini_custom_voice';

    if (options?.base64Audio) {
      if (shouldPreferNativeKeystoreEleven) {
        const nativeRes = await this.speakViaNativeElevenLabsKeystore({
          text: cleanCheck,
          emotionMode: options?.emotionMode,
          emotionalVoiceEnabled: options?.emotionalVoiceEnabled,
          rate,
          waitForPlaybackEnd: true,
          onStart: options?.onStart,
          onEnd: options?.onEnd,
        });
        if (nativeRes.ok) {
          this.recordDiagnostic(
            'elevenlabs_keystore',
            `ElevenLabs (${nativeRes.modelIdUsed || 'eleven_v3'}) via Android Keystore`
          );
          return;
        }
        if (myPlaybackId !== this.activePlaybackId) return;
      }

      const mimeType: 'audio/wav' | 'audio/mpeg' =
        options.audioMimeType === 'audio/mpeg' ? 'audio/mpeg' : 'audio/wav';
      const played = await this.playAudioBase64(
        options.base64Audio,
        rate,
        options.onStart,
        options.onEnd,
        cleanCheck,
        mimeType
      );
      if (played) {
        const ch =
          options.ttsProvider === 'elevenlabs'
            ? 'elevenlabs_proxy'
            : options.ttsProvider === 'gemini_custom_voice'
            ? 'gemini_custom'
            : 'gemini_neural';
        this.recordDiagnostic(ch, `Cloud female voice (${options.ttsProvider || 'neural'})`);
        return;
      }
      if (myPlaybackId !== this.activePlaybackId) return;
    }

    // 2. Direct Android Keystore ElevenLabs BEFORE /api/tts when Auto or Custom/ElevenLabs mode is active
    if (!options?.base64Audio && shouldPreferNativeKeystoreEleven) {
      const nativeRes = await this.speakViaNativeElevenLabsKeystore({
        text: cleanCheck,
        emotionMode: options?.emotionMode,
        emotionalVoiceEnabled: options?.emotionalVoiceEnabled,
        rate,
        waitForPlaybackEnd: true,
        onStart: options?.onStart,
        onEnd: options?.onEnd,
      });
      if (nativeRes.ok) {
        this.recordDiagnostic(
          'elevenlabs_keystore',
          `ElevenLabs (${nativeRes.modelIdUsed || 'eleven_v3'}) via Android Keystore`
        );
        return;
      }
      if (myPlaybackId !== this.activePlaybackId) return;
    }

    const ownerSnap = getOwnerAuthSnapshot();
    const verifiedOwner = ownerSnap.isOwnerVerified;
    const effectiveBackendTtsEngine: TtsEngineId =
      engineMode === 'gemini_neural'
        ? 'custom_hunter_tts'
        : engineMode === 'elevenlabs_custom'
        ? 'hunter_tts_ultra_premium'
        : options?.ttsEngine || this.preferredTtsEngine;

    const synth = await this.fetchTtsWithDeduplication({
      text: cleanCheck,
      userText: options?.userText,
      voiceName,
      language: options?.language || 'auto',
      loveMode: verifiedOwner ? (options?.loveMode ?? true) : false,
      romanceIntensity: verifiedOwner ? (options?.romanceIntensity || 'bold') : 'calm',
      emotionMode: verifiedOwner ? (options?.emotionMode || 'apnapan') : 'calm',
      ttsEngine: effectiveBackendTtsEngine,
      emotionalVoiceEnabled:
        options?.emotionalVoiceEnabled !== undefined
          ? options.emotionalVoiceEnabled
          : this.emotionalVoiceDefault,
      elevenLabsVoiceId: this.preferredElevenLabsVoiceId || undefined,
    });

    if (myPlaybackId !== this.activePlaybackId) {
      options?.onEnd?.();
      return;
    }

    if (synth?.audio) {
      if (
        engineMode !== 'gemini_neural' &&
        this.hasNativeElevenKeystoreKey() &&
        synth.providerUsed !== 'elevenlabs' &&
        synth.providerUsed !== 'gemini_custom_voice'
      ) {
        const nativeRes = await this.speakViaNativeElevenLabsKeystore({
          text: cleanCheck,
          emotionMode: options?.emotionMode,
          emotionalVoiceEnabled: options?.emotionalVoiceEnabled,
          rate,
          waitForPlaybackEnd: true,
          onStart: options?.onStart,
          onEnd: options?.onEnd,
        });
        if (nativeRes.ok) {
          this.recordDiagnostic(
            'elevenlabs_keystore',
            `ElevenLabs (${nativeRes.modelIdUsed || 'eleven_v3'}) via Android Keystore`
          );
          return;
        }
        if (myPlaybackId !== this.activePlaybackId) return;
      }

      const played = await this.playAudioBase64(
        synth.audio,
        rate,
        options?.onStart,
        options?.onEnd,
        cleanCheck,
        synth.mimeType
      );
      if (played) {
        const ch =
          synth.providerUsed === 'elevenlabs'
            ? 'elevenlabs_proxy'
            : synth.providerUsed === 'gemini_custom_voice'
            ? 'gemini_custom'
            : 'gemini_neural';
        this.recordDiagnostic(ch, `Cloud female voice (${synth.providerUsed || 'neural'})`);
        return;
      }
      if (myPlaybackId !== this.activePlaybackId) return;
    }

    if (myPlaybackId !== this.activePlaybackId) {
      options?.onEnd?.();
      return;
    }

    if (engineMode !== 'gemini_neural' && this.hasNativeElevenKeystoreKey() && cleanCheck) {
      const nativeRes = await this.speakViaNativeElevenLabsKeystore({
        text: cleanCheck,
        emotionMode: options?.emotionMode,
        emotionalVoiceEnabled: options?.emotionalVoiceEnabled,
        rate,
        waitForPlaybackEnd: true,
        onStart: options?.onStart,
        onEnd: options?.onEnd,
      });
      if (nativeRes.ok) {
        this.recordDiagnostic(
          'elevenlabs_keystore',
          `ElevenLabs (${nativeRes.modelIdUsed || 'eleven_v3'}) via Android Keystore`
        );
        return;
      }
      if (myPlaybackId !== this.activePlaybackId) return;
    }

    if (engineMode === 'elevenlabs_custom') {
      this.notifyVoiceNotice({
        available: true,
        message:
          'Custom/ElevenLabs voice could not connect right now — using device female fallback so you still hear the reply.',
        lang: options?.language || 'auto',
      });
    }

    await this.speakWithOfflineFallback(cleanCheck, {
      ...options,
      voiceName,
    });
  }

  // Incremental sentence queue so chunk 0 plays immediately while chunks 1..N finish downloading in parallel
  createStreamSpeechQueue(options?: {
    language?: string;
    pitch?: number;
    rate?: number;
    voiceName?: string;
    loveMode?: boolean;
    romanceIntensity?: string;
    emotionMode?: ZaraEmotionMode;
    emotionalVoiceEnabled?: boolean;
    userText?: string;
  }) {
    this.stopAudio();
    this.ensureNativeSpeakerRoute();
    const myPlaybackId = this.activePlaybackId;
    const queue: Array<{
      text: string;
      audio?: string | null;
      audioMimeType?: 'audio/wav' | 'audio/mpeg';
      ttsProvider?: string | null;
      detectedVoiceLang?: string;
    }> = [];
    let ended = false;
    let draining = false;
    let waitResolve: (() => void) | null = null;
    let firstChunkStarted = false;

    const wakeWaiter = () => {
      if (waitResolve) {
        const fn = waitResolve;
        waitResolve = null;
        fn();
      }
    };

    const drainLoop = (async () => {
      draining = true;
      while (myPlaybackId === this.activePlaybackId) {
        if (queue.length === 0) {
          if (ended) break;
          await new Promise<void>((res) => {
            waitResolve = res;
          });
          continue;
        }
        const item = queue.shift()!;
        if (myPlaybackId !== this.activePlaybackId) break;
        const cleanSeg = stripVoiceTags(item.text || '');
        if (!cleanSeg && !item.audio) continue;

        const rate = options?.rate ?? 1.04;
        const langForSeg = item.detectedVoiceLang || options?.language || 'auto';

        if (!firstChunkStarted) {
          firstChunkStarted = true;
          this.lastSpokenText = cleanSeg;
          this.lastSpokenLabel = cleanSeg.slice(0, 80);
        }

        if (this.voiceEngineMode === 'system_tts') {
          await this.speakWithOfflineFallback(cleanSeg, {
            language: langForSeg,
            pitch: options?.pitch,
            rate,
            voiceName: options?.voiceName,
          });
          continue;
        }

        const preferKeystore =
          this.voiceEngineMode !== 'gemini_neural' &&
          this.hasNativeElevenKeystoreKey() &&
          Boolean(cleanSeg) &&
          item.ttsProvider !== 'elevenlabs' &&
          item.ttsProvider !== 'gemini_custom_voice';

        if (preferKeystore) {
          const nativeRes = await this.speakViaNativeElevenLabsKeystore({
            text: cleanSeg,
            emotionMode: options?.emotionMode,
            emotionalVoiceEnabled: options?.emotionalVoiceEnabled,
            rate,
            waitForPlaybackEnd: true,
          });
          if (nativeRes.ok) {
            this.recordDiagnostic(
              'elevenlabs_keystore',
              `ElevenLabs (${nativeRes.modelIdUsed || 'eleven_v3'}) via Android Keystore`
            );
            continue;
          }
          if (myPlaybackId !== this.activePlaybackId) break;
        }

        if (item.audio) {
          const played = await this.playAudioBase64ChunkPreservingQueue(
            item.audio,
            rate,
            cleanSeg,
            item.audioMimeType === 'audio/mpeg' ? 'audio/mpeg' : 'audio/wav',
            myPlaybackId
          );
          if (played) {
            const ch =
              item.ttsProvider === 'elevenlabs'
                ? 'elevenlabs_proxy'
                : item.ttsProvider === 'gemini_custom_voice'
                ? 'gemini_custom'
                : 'gemini_neural';
            this.recordDiagnostic(ch, `Streaming female voice (${item.ttsProvider || 'neural'})`);
            continue;
          }
          if (myPlaybackId !== this.activePlaybackId) break;
        }

        if (cleanSeg) {
          await this.speakWithOfflineFallback(cleanSeg, {
            language: langForSeg,
            pitch: options?.pitch,
            rate,
            voiceName: options?.voiceName,
          });
        }
      }
      draining = false;
    })();

    return {
      enqueue: (seg: {
        text: string;
        audio?: string | null;
        audioMimeType?: 'audio/wav' | 'audio/mpeg';
        ttsProvider?: string | null;
        detectedVoiceLang?: string;
      }) => {
        if (myPlaybackId !== this.activePlaybackId) return;
        queue.push(seg);
        wakeWaiter();
      },
      finishAndWait: async () => {
        ended = true;
        wakeWaiter();
        await drainLoop;
      },
      isActive: () => myPlaybackId === this.activePlaybackId && (draining || !ended),
    };
  }

  // Plays a single base64 audio segment without incrementing activePlaybackId so queued segments chain cleanly
  private async playAudioBase64ChunkPreservingQueue(
    base64Audio: string,
    rate: number,
    spokenLabel: string,
    mimeType: 'audio/wav' | 'audio/mpeg',
    expectedPlaybackId: number
  ): Promise<boolean> {
    if (!base64Audio || expectedPlaybackId !== this.activePlaybackId) return false;
    try {
      const rawBuffer = this.base64ToArrayBuffer(base64Audio);
      const isScreenHidden =
        typeof document !== 'undefined' &&
        (document.visibilityState === 'hidden' || !document.hasFocus?.());

      if (!isScreenHidden) {
        const ctx = this.getAudioContext();
        if (ctx.state === 'suspended') {
          await Promise.race([
            ctx.resume(),
            new Promise((_, rej) => window.setTimeout(() => rej(new Error('ctx_suspended')), 900)),
          ]).catch(() => {});
        }
        if (expectedPlaybackId !== this.activePlaybackId) return false;
        if (ctx.state === 'running') {
          const masterIn = this.getMasterInputNode();
          const audioBuffer = await ctx.decodeAudioData(rawBuffer.slice(0));
          if (expectedPlaybackId !== this.activePlaybackId) return false;
          this.applySmoothEdgeRamps(audioBuffer, 0.004);
          const source = ctx.createBufferSource();
          source.buffer = audioBuffer;
          source.playbackRate.value = Math.max(0.85, Math.min(1.25, rate || 1.03));
          const gainNode = ctx.createGain();
          gainNode.gain.value = 0.96;
          source.connect(gainNode);
          gainNode.connect(masterIn);
          this.currentSource = source;
          if (spokenLabel) {
            this.updateLockScreenMetadata('Aaira AI Voice', spokenLabel);
            this.lastSpokenLabel = spokenLabel;
          }
          this.setSpeakingState(true);
          return await new Promise<boolean>((resolve) => {
            let finished = false;
            const actualDurSec = audioBuffer.duration / source.playbackRate.value;
            const finishOnce = () => {
              if (finished) return;
              finished = true;
              if (this.safetyTimer !== null) {
                window.clearTimeout(this.safetyTimer);
                this.safetyTimer = null;
              }
              if (this.currentSource === source) {
                try {
                  source.onended = null;
                  source.disconnect();
                  gainNode.disconnect();
                } catch {}
                this.currentSource = null;
                this.playbackState = 'stopped';
                this.setSpeakingState(false);
              }
              resolve(true);
            };
            source.onended = finishOnce;
            this.safetyTimer = window.setTimeout(() => {
              if (this.playbackState !== 'paused') finishOnce();
            }, Math.ceil(actualDurSec * 1000) + 6000);
            source.start(ctx.currentTime + 0.02);
          });
        }
      }
      return await this.playViaHtmlAudioElement(rawBuffer, rate, spokenLabel, undefined, undefined, mimeType);
    } catch {
      return false;
    }
  }

  private detectOfflineSpeechLanguage(cleanText: string, explicitLang?: string): string {
    const norm = String(explicitLang || 'auto').toLowerCase().trim();
    if (norm && norm !== 'auto') return norm;
    if (/[\u0900-\u097F]/.test(cleanText)) return 'hindi';
    if (/[\u0A00-\u0A7F]/.test(cleanText)) return 'punjabi';
    if (/[\u0600-\u06FF]/.test(cleanText)) return 'urdu';
    if (
      /\b(?:namaste|kaise ho|kaisi ho|kya hal|dhanyavaad|shukriya|batao|samjhao|theek hai|accha|bahut|pyaar|tum|aap|mera|meri|karo|kripya|hindi|dost)\b/i.test(
        cleanText
      )
    ) {
      return 'hindi';
    }
    if (
      /\b(?:assalam|walaikum|shukriya|mehrbani|kya haal|theek hoon|bohat|mohabbat|pyar|tumhara|aapka|karna|chahiye|sunao|jaani|jaan|yaar)\b/i.test(
        cleanText
      )
    ) {
      return 'urdu';
    }
    return 'english';
  }

  private speakWithOfflineFallback(
    text: string,
    options?: {
      language?: string;
      pitch?: number;
      rate?: number;
      voiceName?: string;
      onStart?: () => void;
      onEnd?: () => void;
    }
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      const cleanText = stripVoiceTags(text).replace(/[*_~`#]/g, '').trim();
      if (!cleanText) {
        this.setSpeakingState(false);
        options?.onEnd?.();
        resolve();
        return;
      }

      const lang = this.detectOfflineSpeechLanguage(cleanText, options?.language);
      const isGurmukhi = /[\u0A00-\u0A7F]/.test(cleanText);
      const isDevanagari = /[\u0900-\u097F]/.test(cleanText);
      const isArabicScript = /[\u0600-\u06FF]/.test(cleanText) && lang === 'arabic';
      const fallbackLangCode =
        lang === 'punjabi' || isGurmukhi
          ? 'pa-IN'
          : lang === 'hindi' || isDevanagari
          ? 'hi-IN'
          : lang === 'uzbek'
          ? 'uz-UZ'
          : lang === 'malay'
          ? 'ms-MY'
          : lang === 'arabic' || isArabicScript
          ? 'ar-SA'
          : lang === 'urdu' || lang === 'roman_urdu'
          ? 'ur-PK'
          : 'en-US';

      // Prefer Native Android TextToSpeech ONLY as fallback inside APK WebView
      const myPlaybackId = this.activePlaybackId;
      const nativeBridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
      if (nativeBridge?.speakNativeTts) {
        try {
          this.ensureNativeSpeakerRoute();
          const spokenOk = Boolean(nativeBridge.speakNativeTts(cleanText, fallbackLangCode));
          if (spokenOk) {
            this.recordDiagnostic('android_tts', `Android System TTS (${fallbackLangCode})`);
            this.setSpeakingState(true);
            options?.onStart?.();
            const estMs = Math.min(45000, Math.max(1800, cleanText.length * 72));
            this.safetyTimer = window.setTimeout(() => {
              if (myPlaybackId === this.activePlaybackId) {
                this.setSpeakingState(false);
                options?.onEnd?.();
              }
              resolve();
            }, estMs);
            return;
          }
        } catch {}
      }

      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        this.notifyVoiceNotice({
          available: false,
          message: 'Speech synthesis is not supported on this browser or platform.',
          lang: options?.language || 'urdu',
        });
        this.setSpeakingState(false);
        options?.onEnd?.();
        resolve();
        return;
      }

      const rawSentences = cleanText.match(/[^.!?।\n۔]+[.!?।\n۔]*/g) || [cleanText];
      const chunks: string[] = [];
      let current = '';
      for (const s of rawSentences) {
        const piece = s.trim();
        if (!piece) continue;
        if (current && current.length + piece.length + 1 > 165) {
          chunks.push(current);
          current = piece;
        } else {
          current = current ? `${current} ${piece}` : piece;
        }
      }
      if (current) chunks.push(current);
      if (chunks.length === 0) chunks.push(cleanText);

      const voices = window.speechSynthesis.getVoices();

      // Always enforce consistent female identity — avoid male voices even in offline fallback
      const isFemaleVoice = (v: SpeechSynthesisVoice) => {
        const nameLower = v.name.toLowerCase();
        if (/(male|man|asad|uzair|madhur|prabhat|ravi|hemant|david|mark|daniel|guy|ryan)/i.test(nameLower) && !/female|woman/i.test(nameLower)) {
          return false;
        }
        return /(female|woman|uzma|gul|swara|lekha|kalpana|zira|aria|jenny|sonia|natasha|heera|kalpana|samantha|victoria|karen)/i.test(
          nameLower
        );
      };

      const findForLang = (prefix: string) =>
        voices.find(
          (v) =>
            v.lang.toLowerCase().startsWith(prefix) &&
            (v.name.includes('Natural') || v.name.includes('Google')) &&
            isFemaleVoice(v)
        ) ||
        voices.find((v) => v.lang.toLowerCase().startsWith(prefix) && isFemaleVoice(v)) ||
        voices.find(
          (v) =>
            v.lang.toLowerCase().startsWith(prefix) &&
            (v.name.includes('Natural') || v.name.includes('Google'))
        ) ||
        voices.find((v) => v.lang.toLowerCase().startsWith(prefix));

      const chosenVoice =
        (lang === 'punjabi' || isGurmukhi
          ? findForLang('pa') || findForLang('ur') || findForLang('hi')
          : lang === 'hindi' || isDevanagari
          ? findForLang('hi') || findForLang('ur')
          : lang === 'uzbek'
          ? findForLang('uz') || findForLang('tr') || findForLang('ru')
          : lang === 'malay'
          ? findForLang('ms') || findForLang('id') || findForLang('en')
          : lang === 'arabic' || isArabicScript
          ? findForLang('ar') || findForLang('ur')
          : lang === 'english'
          ? findForLang('en-pk') || findForLang('en-in') || findForLang('en')
          : findForLang('ur-pk') || findForLang('ur') || findForLang('hi')) || null;

      let completed = false;
      let pollId: number | null = null;
      const finish = () => {
        if (completed) return;
        completed = true;
        if (pollId !== null) {
          window.clearInterval(pollId);
          pollId = null;
        }
        if (this.safetyTimer !== null) {
          window.clearTimeout(this.safetyTimer);
          this.safetyTimer = null;
        }
        this.setSpeakingState(false);
        options?.onEnd?.();
        resolve();
      };

      const estMs = Math.min(90000, Math.max(4500, cleanText.length * 95));
      this.safetyTimer = window.setTimeout(finish, estMs);

      const startedAt = Date.now();
      let sawSpeaking = false;
      pollId = window.setInterval(() => {
        try {
          if (this.playbackState === 'paused') return;
          const synth = window.speechSynthesis;
          if (synth.speaking) {
            sawSpeaking = true;
          } else if (sawSpeaking && !synth.pending) {
            finish();
          } else if (!sawSpeaking && !synth.pending && Date.now() - startedAt > 2500) {
            this.notifyVoiceNotice({
              available: false,
              message: 'Voice audio output was blocked by browser — tap the screen once to enable sound.',
              lang: options?.language || 'auto',
            });
            finish();
          }
        } catch {
          finish();
        }
      }, 450);

      try {
        this.recordDiagnostic('browser_tts', `Browser SpeechSynthesis (${fallbackLangCode})`);
        this.setSpeakingState(true);
        options?.onStart?.();
        chunks.forEach((chunkStr, idx) => {
          const utt = new SpeechSynthesisUtterance(chunkStr);
          if (chosenVoice) {
            utt.voice = chosenVoice;
            utt.lang = chosenVoice.lang;
          } else {
            utt.lang = fallbackLangCode;
          }
          utt.pitch = options?.pitch ?? 1.06;
          utt.rate = options?.rate ?? 1.02;
          if (idx === chunks.length - 1) {
            utt.onend = finish;
            utt.onerror = finish;
          } else {
            utt.onerror = finish;
          }
          window.speechSynthesis.speak(utt);
        });
      } catch {
        finish();
      }
    });
  }

  async getCustomVoiceStatus(): Promise<CustomVoiceStatus> {
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/custom',
        {
          method: 'GET',
          headers: {
            ...authHeaders,
          },
        },
        { maxWakeRetries: 1 }
      );
      if (res.ok) {
        const data = await res.json();
        return {
          configured: Boolean(data.configured),
          enabled: Boolean(data.enabled),
          voiceIdPreview: data.voiceIdPreview || null,
          displayName: data.displayName || 'Aaira Pakistani Female Voice',
          languageCode: data.languageCode || 'ur-PK',
          source: data.source || 'none',
          createdAtIso: data.createdAtIso,
          expireTime: data.expireTime,
        };
      }
    } catch {}
    return {
      configured: false,
      enabled: false,
      voiceIdPreview: null,
      displayName: 'Aaira Pakistani Female Voice',
      languageCode: 'ur-PK',
      source: 'none',
    };
  }

  async replicateCustomVoice(payload: {
    sourceAudioBase64: string;
    sourceMimeType: string;
    consentAudioBase64: string;
    consentMimeType: string;
    displayName?: string;
    languageCode?: string;
  }): Promise<{ ok: boolean; status?: CustomVoiceStatus; error?: string }> {
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/replicate',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify(payload),
        },
        { maxWakeRetries: 1 }
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        this.clearLocalTtsCache();
        return { ok: true, status: data.status };
      }
      return {
        ok: false,
        error: data.error || `Voice replication failed (HTTP ${res.status}).`,
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Network error while creating custom voice.',
      };
    }
  }

  async updateCustomVoiceConfig(payload: {
    voiceId?: string;
    enabled?: boolean;
    clear?: boolean;
    displayName?: string;
    languageCode?: string;
  }): Promise<{ ok: boolean; status?: CustomVoiceStatus; error?: string }> {
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/custom/config',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify(payload),
        },
        { maxWakeRetries: 1 }
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        this.clearLocalTtsCache();
        return { ok: true, status: data.status };
      }
      return {
        ok: false,
        error: data.error || `Failed to update custom voice config (HTTP ${res.status}).`,
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Network error updating custom voice config.',
      };
    }
  }

  async getElevenLabsVoiceStatus(): Promise<ElevenLabsVoiceStatus> {
    let nativeStatus: Partial<ElevenLabsVoiceStatus> | null = null;
    try {
      const bridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
      const raw = bridge?.getElevenLabsVoiceStatusJson?.();
      if (raw) {
        nativeStatus = JSON.parse(raw);
      }
    } catch {}

    let serverStatus: Partial<ElevenLabsVoiceStatus> | null = null;
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/elevenlabs/status',
        {
          method: 'GET',
          headers: { ...authHeaders },
        },
        { maxWakeRetries: 1 }
      );
      if (res.ok) {
        serverStatus = await res.json();
      }
    } catch {}

    const defaultVoiceId =
      nativeStatus?.defaultVoiceId || serverStatus?.defaultVoiceId || 'EXAVITQu4vr4xnSDxMaL';
    const voiceId = nativeStatus?.voiceId || serverStatus?.voiceId || this.preferredElevenLabsVoiceId || defaultVoiceId;
    if (voiceId) {
      this.setPreferredElevenLabsVoiceId(voiceId);
    }

    const hasNativeKey = Boolean(nativeStatus?.hasApiKey);
    const hasServerKey = Boolean(serverStatus?.hasApiKey);
    const hasApiKey = hasNativeKey || hasServerKey;

    const storageMode: ElevenLabsVoiceStatus['storageMode'] = hasNativeKey
      ? 'android_keystore'
      : serverStatus?.storageMode || (hasServerKey ? 'session_proxy' : 'unconfigured');

    const connectionStatus: ElevenLabsVoiceStatus['connectionStatus'] = !hasApiKey
      ? 'not_configured'
      : nativeStatus?.connectionStatus === 'connected' || serverStatus?.connectionStatus === 'connected'
      ? 'connected'
      : nativeStatus?.connectionStatus === 'error' || serverStatus?.connectionStatus === 'error'
      ? 'error'
      : 'configured';

    return {
      hasApiKey,
      apiKeyPreview: nativeStatus?.apiKeyPreview || serverStatus?.apiKeyPreview || null,
      storageMode,
      hardwareBacked: Boolean(nativeStatus?.hardwareBacked),
      voiceId,
      defaultVoiceId,
      connectionStatus,
      statusMessage:
        nativeStatus?.statusMessage ||
        serverStatus?.statusMessage ||
        (hasApiKey
          ? 'ElevenLabs voice configuration saved.'
          : 'Enter your ElevenLabs API key and Female Voice ID.'),
      lastCheckedIso: nativeStatus?.lastCheckedIso || serverStatus?.lastCheckedIso,
      availableModels: serverStatus?.availableModels || ['eleven_v3', 'eleven_multilingual_v2'],
    };
  }

  async saveElevenLabsVoiceSettings(payload: {
    apiKey?: string;
    voiceId?: string;
  }): Promise<{ ok: boolean; status?: ElevenLabsVoiceStatus; error?: string }> {
    const cleanVoice = (payload.voiceId || '').trim();
    const cleanKey = (payload.apiKey || '').trim();

    if (cleanVoice && (/^(sk|xi)_/i.test(cleanVoice) || !/^[A-Za-z0-9_-]{6,64}$/.test(cleanVoice))) {
      return {
        ok: false,
        error:
          'Invalid ElevenLabs Female Voice ID format (enter a Voice ID like EXAVITQu4vr4xnSDxMaL, not an API key).',
      };
    }

    let nativeSaved = false;
    const bridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
    if (bridge?.saveElevenLabsVoiceSettings) {
      try {
        const raw = bridge.saveElevenLabsVoiceSettings(cleanKey, cleanVoice);
        const parsed = JSON.parse(raw);
        if (!parsed.ok) {
          return {
            ok: false,
            error: parsed.error || 'Android Keystore rejected ElevenLabs settings.',
          };
        }
        nativeSaved = true;
      } catch (err: any) {
        return {
          ok: false,
          error: err?.message || 'Could not encrypt key into Android Keystore.',
        };
      }
    }

    let serverError = '';
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/elevenlabs/config',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify({
            apiKey: cleanKey || undefined,
            voiceId: cleanVoice || undefined,
          }),
        },
        { maxWakeRetries: 1 }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        serverError = data.error || `Server config failed (HTTP ${res.status}).`;
      }
    } catch (err: any) {
      serverError = err?.message || 'Backend proxy unavailable right now.';
    }

    if (cleanVoice) {
      this.setPreferredElevenLabsVoiceId(cleanVoice);
    }
    this.clearLocalTtsCache();

    if (!nativeSaved && serverError) {
      return { ok: false, error: serverError };
    }

    const status = await this.getElevenLabsVoiceStatus();
    return { ok: true, status };
  }

  async clearElevenLabsVoiceSettings(): Promise<{
    ok: boolean;
    status?: ElevenLabsVoiceStatus;
    error?: string;
  }> {
    const bridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
    try {
      bridge?.clearElevenLabsVoiceSettings?.();
    } catch {}

    try {
      const authHeaders = await getOwnerAuthHeaders();
      await fetchWithContainerWakeup(
        '/api/voices/elevenlabs/config',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify({ clear: true }),
        },
        { maxWakeRetries: 1 }
      );
    } catch {}

    this.clearLocalTtsCache();
    const status = await this.getElevenLabsVoiceStatus();
    return { ok: true, status };
  }

  async testElevenLabsVoice(params: {
    text?: string;
    language?: 'auto' | 'hindi' | 'urdu' | 'english';
    voiceId?: string;
    apiKey?: string;
    emotionalVoiceEnabled?: boolean;
    emotionMode?: ZaraEmotionMode;
  }): Promise<{
    ok: boolean;
    message: string;
    error?: string;
    modelIdUsed?: string;
    voiceIdUsed?: string;
    status?: ElevenLabsVoiceStatus;
  }> {
    this.unlock();
    this.ensureNativeSpeakerRoute();
    this.stopAudio();

    const lang = params.language || 'auto';
    const cleanVoice = (params.voiceId || this.preferredElevenLabsVoiceId || 'EXAVITQu4vr4xnSDxMaL').trim();
    const cleanKey = (params.apiKey || '').trim();

    if (/^(sk|xi)_/i.test(cleanVoice) || !/^[A-Za-z0-9_-]{6,64}$/.test(cleanVoice)) {
      return {
        ok: false,
        message: '',
        error:
          'Invalid Female Voice ID format (enter a Voice ID like EXAVITQu4vr4xnSDxMaL, not an API key).',
      };
    }

    const sampleText =
      (params.text || '').trim() ||
      (lang === 'english'
        ? 'Hello! This is Aaira speaking with your configured ElevenLabs female voice.'
        : lang === 'hindi'
        ? 'नमस्ते! मैं आयरा हूँ, आपकी आवाज़ बिल्कुल साफ़ और नैचुरल है।'
        : 'السلام علیکم! میں آئرہ ہوں، آپ کی آواز بالکل صاف اور قدرتی ہے۔');

    const bridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
    const hasKeystoreBridge = Boolean(bridge?.startElevenLabsNativeSpeech);
    const hasKeystoreSaved = this.hasNativeElevenKeystoreKey();

    // In installed Android APK with Keystore or direct draft key, verify & play directly via Android MediaPlayer
    if (hasKeystoreBridge && (hasKeystoreSaved || cleanKey)) {
      const nativeRes = await this.speakViaNativeElevenLabsKeystore({
        text: sampleText,
        emotionMode: params.emotionMode || 'apnapan',
        emotionalVoiceEnabled: params.emotionalVoiceEnabled !== false,
        rate: 1.0,
        voiceIdOverride: cleanVoice,
        apiKeyOverride: cleanKey,
        waitForPlaybackEnd: false,
      });

      const status = await this.getElevenLabsVoiceStatus();
      if (nativeRes.ok) {
        return {
          ok: true,
          message:
            nativeRes.message ||
            `Connected cleanly via ${nativeRes.modelIdUsed || 'eleven_v3'} on Android MediaPlayer.`,
          modelIdUsed: nativeRes.modelIdUsed,
          voiceIdUsed: nativeRes.voiceIdUsed || cleanVoice,
          status,
        };
      }
      return {
        ok: false,
        message: '',
        error: nativeRes.error || 'ElevenLabs Android test failed.',
        status,
      };
    }

    // Standard Web / Secure Server Proxy test path
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/elevenlabs/test',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify({
            text: sampleText,
            language: lang,
            voiceId: cleanVoice,
            apiKey: cleanKey || undefined,
            emotionalVoiceEnabled: params.emotionalVoiceEnabled !== false,
            emotionMode: params.emotionMode || 'apnapan',
          }),
        },
        { maxWakeRetries: 1 }
      );
      const data = await res.json().catch(() => ({}));
      const status = await this.getElevenLabsVoiceStatus();

      if (!res.ok || !data.ok || !data.audio) {
        return {
          ok: false,
          message: '',
          error: data.error || `ElevenLabs connection failed (HTTP ${res.status}).`,
          status: data.status || status,
        };
      }

      const played = await this.playAudioBase64(
        data.audio,
        1.0,
        undefined,
        undefined,
        sampleText,
        'audio/mpeg'
      );
      return {
        ok: true,
        message: played
          ? `Connected & playing cleanly via ${data.modelIdUsed || 'eleven_v3'} (${data.voiceIdUsed || cleanVoice}).`
          : `Connected via ${data.modelIdUsed || 'eleven_v3'}, but browser audio playback was muted/blocked.`,
        modelIdUsed: data.modelIdUsed,
        voiceIdUsed: data.voiceIdUsed || cleanVoice,
        status: data.status || status,
      };
    } catch (err: any) {
      return {
        ok: false,
        message: '',
        error: err?.message || 'Network error while testing ElevenLabs voice.',
      };
    }
  }

  async cloneFemaleVoiceSingleClip(params: {
    audioBase64: string;
    mimeType: string;
    voiceName?: string;
    apiKey?: string;
  }): Promise<{
    ok: boolean;
    voiceId?: string;
    voiceName?: string;
    message?: string;
    error?: string;
    status?: ElevenLabsVoiceStatus;
  }> {
    const cleanVoiceName = (params.voiceName || 'Aaira Custom Female').trim().slice(0, 60) || 'Aaira Custom Female';
    const cleanKey = (params.apiKey || '').trim();
    const bridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
    const hasNativeCloneBridge = Boolean(bridge?.cloneElevenLabsVoiceFromBase64);
    const hasSavedKeystoreKey = this.hasNativeElevenKeystoreKey();

    if (hasNativeCloneBridge && (hasSavedKeystoreKey || cleanKey)) {
      const requestId = `elclone_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nativeResult = await new Promise<{
        ok: boolean;
        voiceId?: string;
        voiceName?: string;
        message?: string;
        error?: string;
        status?: ElevenLabsVoiceStatus;
      }>((resolve) => {
        let settled = false;
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          window.removeEventListener('zara-elevenlabs-clone-result', onResult as EventListener);
          resolve({
            ok: false,
            error: 'Voice upload timed out. Try a shorter 5–20 second clip.',
          });
        }, 48000);

        const onResult = (ev: Event) => {
          const detail = (ev as CustomEvent)?.detail;
          if (!detail || detail.requestId !== requestId) return;
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          window.removeEventListener('zara-elevenlabs-clone-result', onResult as EventListener);
          resolve({
            ok: Boolean(detail.ok),
            voiceId: detail.voiceId || undefined,
            voiceName: detail.voiceName || cleanVoiceName,
            message: detail.message || '',
            error: detail.error || '',
            status: detail.status || undefined,
          });
        };

        window.addEventListener('zara-elevenlabs-clone-result', onResult as EventListener);
        try {
          const started = bridge.cloneElevenLabsVoiceFromBase64(
            requestId,
            cleanVoiceName,
            params.audioBase64,
            params.mimeType || 'audio/webm',
            cleanKey
          );
          if (!started) {
            settled = true;
            window.clearTimeout(timer);
            window.removeEventListener('zara-elevenlabs-clone-result', onResult as EventListener);
            resolve({
              ok: false,
              error: 'Could not start native Android voice upload.',
            });
          }
        } catch (err: any) {
          settled = true;
          window.clearTimeout(timer);
          window.removeEventListener('zara-elevenlabs-clone-result', onResult as EventListener);
          resolve({
            ok: false,
            error: err?.message || 'Android bridge error during voice upload.',
          });
        }
      });

      if (nativeResult.ok && nativeResult.voiceId) {
        this.setPreferredElevenLabsVoiceId(nativeResult.voiceId);
        this.clearLocalTtsCache();
        // Best-effort sync to server session vault as well if reachable
        try {
          const authHeaders = await getOwnerAuthHeaders();
          fetchWithContainerWakeup(
            '/api/voices/elevenlabs/config',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders },
              body: JSON.stringify({
                voiceId: nativeResult.voiceId,
                ...(cleanKey ? { apiKey: cleanKey } : {}),
              }),
            },
            { maxWakeRetries: 0 }
          ).catch(() => {});
        } catch {}
      }
      const status = nativeResult.status || (await this.getElevenLabsVoiceStatus());
      return { ...nativeResult, status };
    }

    // Web / Server proxy path
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const res = await fetchWithContainerWakeup(
        '/api/voices/clone-direct',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify({
            audioBase64: params.audioBase64,
            mimeType: params.mimeType || 'audio/webm',
            voiceName: cleanVoiceName,
            apiKey: cleanKey || undefined,
          }),
        },
        { maxWakeRetries: 1 }
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok && data.voiceId) {
        this.setPreferredElevenLabsVoiceId(data.voiceId);
        this.clearLocalTtsCache();
        return {
          ok: true,
          voiceId: data.voiceId,
          voiceName: data.voiceName || cleanVoiceName,
          message: data.message || `New female voice activated (${data.voiceId}).`,
          status: data.status,
        };
      }
      return {
        ok: false,
        error: data.error || `Could not submit female voice (HTTP ${res.status}).`,
        status: data.status,
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Network error submitting female voice.',
      };
    }
  }

  async testZaraVoice(
    language = 'auto',
    voiceName = 'Zephyr',
    emotionalVoiceEnabled = true,
    sampleTextOverride?: string,
    emotionModeOverride: ZaraEmotionMode = 'khushi'
  ): Promise<{ ok: boolean; channel: 'neural_tts' | 'native_android_tts' | 'browser_tts' | 'failed'; detail: string }> {
    this.unlock();
    this.ensureNativeSpeakerRoute();
    const femaleVoice = voiceName === 'Kore' || voiceName === 'Aoede' ? voiceName : 'Zephyr';
    const sample =
      sampleTextOverride ||
      (language === 'english'
        ? 'Hello! This is Aaira, your warm, expressive AI companion.'
        : language === 'hindi'
        ? 'नमस्ते! मैं आयरा हूँ, आपकी आवाज़ बिल्कुल साफ़ और नैचुरल है।'
        : 'السلام علیکم! میں آئرہ ہوں، آپ کی آواز بالکل صاف اور قدرتی ہے۔');

    // Prioritize Android Keystore ElevenLabs directly before /api/tts in APK
    if (this.hasNativeElevenKeystoreKey()) {
      const nativeEleven = await this.speakViaNativeElevenLabsKeystore({
        text: sample,
        emotionMode: emotionModeOverride,
        emotionalVoiceEnabled,
        rate: 1.0,
        waitForPlaybackEnd: false,
      });
      if (nativeEleven.ok) {
        return {
          ok: true,
          channel: 'neural_tts',
          detail: nativeEleven.message || 'Natural ElevenLabs female voice played via Android Keystore.',
        };
      }
    }

    try {
      const synth = await this.fetchTtsWithDeduplication({
        text: sample,
        voiceName: femaleVoice,
        language,
        loveMode: false,
        romanceIntensity: 'calm',
        emotionMode: emotionModeOverride,
        ttsEngine: this.preferredTtsEngine,
        emotionalVoiceEnabled,
      });
      if (synth?.audio) {
        const played = await this.playAudioBase64(synth.audio, 1.03, undefined, undefined, sample, synth.mimeType);
        if (played) {
          return {
            ok: true,
            channel: 'neural_tts',
            detail: 'Natural female AI voice played cleanly on speaker.',
          };
        }
      }
    } catch {}

    const nativeBridge = typeof window !== 'undefined' ? (window as any).ZaraAndroidBridge : null;
    if (nativeBridge?.speakNativeTts) {
      const ok = Boolean(
        nativeBridge.speakNativeTts(
          sample,
          language === 'english' ? 'en-US' : language === 'hindi' ? 'hi-IN' : 'ur-PK'
        )
      );
      if (ok) {
        return {
          ok: true,
          channel: 'native_android_tts',
          detail: 'Cloud neural voice unavailable — Android device TTS fallback played.',
        };
      }
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      await this.speakWithOfflineFallback(sample, { language, voiceName: femaleVoice });
      return {
        ok: true,
        channel: 'browser_tts',
        detail: 'Cloud neural voice unavailable — browser speech fallback played.',
      };
    }

    return {
      ok: false,
      channel: 'failed',
      detail: 'No audio output channel could be unlocked.',
    };
  }

  getIsSpeaking(): boolean {
    return this.isSpeaking;
  }
}

export const audioService = new AudioManager();
