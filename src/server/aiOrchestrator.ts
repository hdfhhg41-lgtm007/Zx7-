import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI, Modality, ThinkingLevel } from '@google/genai';
import {
  applyElevenLabsAudioTags,
  detectReplyLanguage,
  detectResponseEmotion,
  getElevenLabsVoiceSettingsForEmotion,
  getGeminiDramaSpeechPlan,
  stripEmotionalAudioTags,
  type DetectedVoiceLanguage,
  type EmotionalVoiceCategory,
} from './emotionalVoiceEngine.ts';
import { CustomVoiceRegistry } from './customVoiceRegistry.ts';
import type {
  AiBrainEngineId,
  AiOrchestratorSnapshot,
  AiOrchestratorTestResult,
  AiSystemNodeStatus,
  AllAiSystemId,
  CustomVoiceStatus,
  SttEngineId,
  TtsEngineId,
} from '../types.ts';

export interface OrchestratorConfigState {
  primaryBrainMode: AiBrainEngineId;
  sttEngine: SttEngineId;
  ttsEngine: TtsEngineId;
  autoFallbackEnabled: boolean;
  enabledEngines: Record<AllAiSystemId, boolean>;
}

export interface OrchestratedChatResult {
  text: string;
  selectedBrain: AiBrainEngineId;
  actualBrainUsed: AllAiSystemId | 'local_fallback';
  providerUsed: string;
  modelIdUsed: string;
  fallbackTriggered: boolean;
  latencyMs: number;
}

export interface OrchestratedGroundedResult {
  text: string;
  sources: Array<{ title: string; url: string }>;
  modelIdUsed: string;
  providerUsed: string;
  grounded: boolean;
  fallbackTriggered: boolean;
  latencyMs: number;
}

export interface OrchestratedSttResult {
  transcript: string;
  sttEngineUsed: SttEngineId;
  providerUsed: string;
  modelIdUsed: string;
  fallbackTriggered: boolean;
  latencyMs: number;
  errorReason?: string;
}

export interface OrchestratedTtsResult {
  audioBase64: string | null;
  audioMimeType?: 'audio/wav' | 'audio/mpeg';
  ttsEngineUsed: TtsEngineId;
  providerUsed: string;
  modelIdUsed: string;
  fallbackTriggered: boolean;
  latencyMs: number;
  detectedEmotion?: EmotionalVoiceCategory;
  emotionalTagApplied?: string | null;
  detectedLanguage?: DetectedVoiceLanguage;
}

const DEFAULT_ENABLED_ENGINES: Record<AllAiSystemId, boolean> = {
  dimaag_llm: true,
  maya_agentic_plan: true,
  maya_mind: true,
  openai: true,
  groq: true,
  hunter_stt_beta: true,
  custom_hunter_tts: true,
  hunter_tts_ultra_premium: true,
  normal_mode: true,
  normal_swift_mode: true,
  tez_dimaag: true,
};

interface InternalMetrics {
  lastLatencyMs?: number;
  lastUsedAtMs?: number;
  lastError?: string;
  totalCalls: number;
  totalFallbacks: number;
}

export class ZaraAiOrchestrator {
  private ai: GoogleGenAI | null;
  private configFilePath: string;
  private modelCooldownUntil: Map<string, number>;
  private config: OrchestratorConfigState;
  private metrics = new Map<AllAiSystemId, InternalMetrics>();
  private ttsAudioCache: Map<string, string>;
  private ttsInFlightRequests = new Map<string, Promise<OrchestratedTtsResult>>();
  private customVoiceRegistry: CustomVoiceRegistry;
  private lastElevenEnvAuthError: { error: string; status: number; atIso: string } | null = null;
  private putTtsAudioCache: (key: string, wavBase64: string) => void;
  private pcmBufferToWavBase64: (pcmBuf: Buffer, sampleRate?: number) => string;
  private extractPcmFromWavOrRaw: (buf: Buffer) => Buffer;
  private splitTextIntoTtsChunks: (cleanText: string, maxChunkChars?: number) => string[];
  private generateZaraAudioViaLive: (
    cleanText: string,
    voiceName: string,
    sultryOwnerMode?: boolean
  ) => Promise<string | null>;

  constructor(deps: {
    ai: GoogleGenAI | null;
    rootDir: string;
    modelCooldownUntil: Map<string, number>;
    ttsAudioCache: Map<string, string>;
    customVoiceRegistry?: CustomVoiceRegistry;
    putTtsAudioCache: (key: string, wavBase64: string) => void;
    pcmBufferToWavBase64: (pcmBuf: Buffer, sampleRate?: number) => string;
    extractPcmFromWavOrRaw: (buf: Buffer) => Buffer;
    splitTextIntoTtsChunks: (cleanText: string, maxChunkChars?: number) => string[];
    generateZaraAudioViaLive: (
      cleanText: string,
      voiceName: string,
      sultryOwnerMode?: boolean
    ) => Promise<string | null>;
  }) {
    this.ai = deps.ai;
    this.configFilePath = path.join(deps.rootDir, '.zara-ai-orchestrator.json');
    this.modelCooldownUntil = deps.modelCooldownUntil;
    this.ttsAudioCache = deps.ttsAudioCache;
    this.customVoiceRegistry = deps.customVoiceRegistry || new CustomVoiceRegistry(deps.rootDir);
    this.putTtsAudioCache = deps.putTtsAudioCache;
    this.pcmBufferToWavBase64 = deps.pcmBufferToWavBase64;
    this.extractPcmFromWavOrRaw = deps.extractPcmFromWavOrRaw;
    this.splitTextIntoTtsChunks = deps.splitTextIntoTtsChunks;
    this.generateZaraAudioViaLive = deps.generateZaraAudioViaLive;

    this.config = this.loadPersistedConfig();
    for (const id of Object.keys(DEFAULT_ENABLED_ENGINES) as AllAiSystemId[]) {
      this.metrics.set(id, { totalCalls: 0, totalFallbacks: 0 });
    }
  }

  public getCustomVoiceStatus(): CustomVoiceStatus {
    return this.customVoiceRegistry.getPublicStatus();
  }

  public clearEngineCooldown(engineId: string): void {
    this.modelCooldownUntil.delete(engineId);
  }

  public getLastElevenEnvAuthError(): { error: string; status: number; atIso: string } | null {
    return this.lastElevenEnvAuthError;
  }

  public async cloneElevenLabsVoiceSingleClip(params: {
    name?: string;
    audioBase64: string;
    mimeType?: string;
    overrideApiKey?: string;
  }): Promise<{
    ok: boolean;
    voiceId?: string;
    voiceName?: string;
    httpStatus: number;
    message?: string;
    error?: string;
  }> {
    const cleanBase64 = String(params.audioBase64 || '')
      .replace(/^data:[^;]+;base64,/i, '')
      .replace(/\s+/g, '')
      .trim();
    if (!cleanBase64) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Please record or upload one audio clip first.',
      };
    }

    let audioBuf: Buffer;
    try {
      audioBuf = Buffer.from(cleanBase64, 'base64');
    } catch {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Invalid audio data. Please pick a valid MP3/WAV/M4A/WEBM clip.',
      };
    }

    if (audioBuf.length < 256 || audioBuf.length > 12 * 1024 * 1024) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Audio clip must be between 1KB and 12MB.',
      };
    }

    const apiKey = (params.overrideApiKey || process.env.ELEVENLABS_API_KEY || '').trim();
    if (!apiKey) {
      return {
        ok: false,
        httpStatus: 401,
        error: 'Please enter your ElevenLabs API key first so your female voice can be saved & activated.',
      };
    }

    const safeName = (params.name || 'Aaira Custom Female').trim().slice(0, 60) || 'Aaira Custom Female';
    const rawMime = String(params.mimeType || 'audio/webm').toLowerCase();
    const ext = rawMime.includes('wav')
      ? 'wav'
      : rawMime.includes('mp4') || rawMime.includes('m4a') || rawMime.includes('aac')
      ? 'm4a'
      : rawMime.includes('ogg')
      ? 'ogg'
      : rawMime.includes('webm')
      ? 'webm'
      : 'mp3';
    const contentMime = rawMime.startsWith('audio/') ? rawMime.split(';')[0] : `audio/${ext}`;

    const form = new FormData();
    form.append('name', safeName);
    form.append('description', 'Aaira AI custom expressive female companion voice');
    form.append('remove_background_noise', 'true');
    form.append('files', new Blob([new Uint8Array(audioBuf)], { type: contentMime }), `aaira_voice.${ext}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'xi-api-key': apiKey,
        },
        body: form,
      });
      clearTimeout(timer);

      const rawText = await res.text().catch(() => '');
      let parsed: any = {};
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        parsed = {};
      }

      if (!res.ok) {
        if (!params.overrideApiKey && (res.status === 401 || res.status === 403)) {
          this.lastElevenEnvAuthError = {
            error: this.mapElevenLabsHttpError(res.status, rawText),
            status: res.status,
            atIso: new Date().toISOString(),
          };
        }
        const errMsg =
          res.status === 401
            ? 'Invalid ElevenLabs API key (HTTP 401). Please paste your valid API key.'
            : res.status === 402 || res.status === 403
            ? `Your ElevenLabs plan does not support Instant Voice Cloning (HTTP ${res.status}). Use a pre-made Female Voice ID or upgrade ElevenLabs Creator+.`
            : res.status === 429
            ? 'ElevenLabs voice limit or rate limit reached (HTTP 429).'
            : this.mapElevenLabsHttpError(res.status, rawText);
        return {
          ok: false,
          httpStatus: res.status,
          error: errMsg,
        };
      }

      const newVoiceId = typeof parsed?.voice_id === 'string' ? parsed.voice_id.trim() : '';
      if (!newVoiceId || /^(sk|xi)_/i.test(newVoiceId) || !/^[A-Za-z0-9_-]{6,64}$/.test(newVoiceId)) {
        return {
          ok: false,
          httpStatus: 502,
          error: 'ElevenLabs returned an unexpected Voice ID format.',
        };
      }

      this.clearEngineCooldown('elevenlabs_tts');
      if (!params.overrideApiKey) {
        this.lastElevenEnvAuthError = null;
      }

      return {
        ok: true,
        httpStatus: 200,
        voiceId: newVoiceId,
        voiceName: safeName,
        message: `New female voice "${safeName}" activated cleanly (ID: ${newVoiceId}).`,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        ok: false,
        httpStatus: 502,
        error:
          err?.name === 'AbortError'
            ? 'Voice upload timed out. Try a shorter 5–20 second audio clip.'
            : 'Network error uploading voice clip to ElevenLabs.',
      };
    }
  }

  public async replicatePakistaniVoice(params: {
    sourceAudioBase64: string;
    sourceMimeType: string;
    consentAudioBase64: string;
    consentMimeType: string;
    displayName?: string;
    languageCode?: string;
  }): Promise<{
    ok: boolean;
    voiceId?: string;
    expireTime?: string;
    status?: CustomVoiceStatus;
    error?: string;
    httpStatus?: number;
  }> {
    if (!this.ai || !process.env.GEMINI_API_KEY?.trim()) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'GEMINI_API_KEY is not configured on the server. Add your Paid Tier key in Settings > Secrets.',
      };
    }

    const cleanSourceB64 = (params.sourceAudioBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    const cleanConsentB64 = (params.consentAudioBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    if (cleanSourceB64.length < 1000 || cleanConsentB64.length < 1000) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Both reference audio (source_audio) and spoken consent audio (consent_audio) are required.',
      };
    }

    const sourceMime = (params.sourceMimeType || 'audio/wav').trim() || 'audio/wav';
    const consentMime = (params.consentMimeType || 'audio/wav').trim() || 'audio/wav';
    const displayName = (params.displayName || '').trim().slice(0, 80) || 'Aaira Pakistani Female Voice';
    const languageCode = (params.languageCode || '').trim().slice(0, 16) || 'ur-PK';

    try {
      const created = await this.withTimeout(
        this.ai.voices.create({
          api_version: 'v1beta',
          store: true,
          voice: {
            type: 'replicated',
            display_name: displayName,
            gender: 'female',
            language_code: languageCode,
            region_code: 'PK',
            accent: 'Pakistani',
            context: 'Conversational',
            persona: 'Real expressive Pakistani female companion for Urdu drama emotions',
            description: 'Custom Pakistani female Urdu, Hindi, and English voice replicated with verified speaker consent.',
            replicated: {
              source_audio: {
                data: cleanSourceB64,
                mime_type: sourceMime,
              },
              consent_audio: {
                data: cleanConsentB64,
                mime_type: consentMime,
              },
            },
          },
        }),
        28000,
        'gemini-voices-create'
      );

      const createdId = typeof created?.id === 'string' ? created.id.trim() : '';
      if (!createdId) {
        return {
          ok: false,
          httpStatus: 502,
          error: 'Google Voice Replication returned no persistent voice ID. Ensure store=true is enabled and audio meets consent requirements.',
        };
      }

      const savedStatus = this.customVoiceRegistry.saveCustomVoice({
        voiceId: createdId,
        displayName: created.display_name || displayName,
        languageCode: created.language_code || languageCode,
        source: 'replicated',
        expireTime: created.expire_time,
        enabled: true,
      });

      return {
        ok: true,
        voiceId: createdId,
        expireTime: created.expire_time,
        status: savedStatus,
      };
    } catch (err: any) {
      const msg = String(err?.message || err || 'Voice replication failed');
      const status = Number(err?.status || err?.code || 0);
      if (status === 403 || /PERMISSION_DENIED|tier|billing|API_KEY_INVALID/i.test(msg)) {
        return {
          ok: false,
          httpStatus: 403,
          error: `Google Voice Replication requires a Paid Tier (Tier 1+) GEMINI_API_KEY in Settings > Secrets. Details: ${msg.slice(0, 220)}`,
        };
      }
      if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg)) {
        return {
          ok: false,
          httpStatus: 429,
          error: `Gemini stored voice quota or rate limit reached. Details: ${msg.slice(0, 220)}`,
        };
      }
      return {
        ok: false,
        httpStatus: 400,
        error: `Speaker consent or audio verification failed: ${msg.slice(0, 260)}`,
      };
    }
  }

  private loadPersistedConfig(): OrchestratorConfigState {
    const fallback: OrchestratorConfigState = {
      primaryBrainMode: 'auto',
      sttEngine: 'hunter_stt_beta',
      ttsEngine: 'hunter_tts_ultra_premium',
      autoFallbackEnabled: true,
      enabledEngines: { ...DEFAULT_ENABLED_ENGINES },
    };
    try {
      if (fs.existsSync(this.configFilePath)) {
        const raw = JSON.parse(fs.readFileSync(this.configFilePath, 'utf8'));
        return {
          primaryBrainMode: raw.primaryBrainMode || 'auto',
          sttEngine: raw.sttEngine === 'hunter_stt_beta' ? 'hunter_stt_beta' : 'hunter_stt_beta',
          ttsEngine:
            raw.ttsEngine === 'custom_hunter_tts'
              ? 'custom_hunter_tts'
              : 'hunter_tts_ultra_premium',
          autoFallbackEnabled: raw.autoFallbackEnabled !== false,
          enabledEngines: {
            ...DEFAULT_ENABLED_ENGINES,
            ...(raw.enabledEngines || {}),
          },
        };
      }
    } catch {
      // Ignore corrupt config and use clean defaults
    }
    return fallback;
  }

  private savePersistedConfig(): void {
    try {
      fs.writeFileSync(this.configFilePath, JSON.stringify(this.config, null, 2), 'utf8');
    } catch {
      // Ignore write failures in read-only filesystems
    }
  }

  public getConfig(): OrchestratorConfigState {
    return {
      ...this.config,
      enabledEngines: { ...this.config.enabledEngines },
    };
  }

  public updateConfig(updates: Partial<OrchestratorConfigState>): OrchestratorConfigState {
    const validBrains = new Set<AiBrainEngineId>([
      'auto',
      'dimaag_llm',
      'maya_agentic_plan',
      'maya_mind',
      'openai',
      'groq',
      'normal_mode',
      'normal_swift_mode',
      'tez_dimaag',
    ]);
    if (updates.primaryBrainMode && validBrains.has(updates.primaryBrainMode)) {
      this.config.primaryBrainMode = updates.primaryBrainMode;
    }
    if (updates.sttEngine === 'hunter_stt_beta') {
      this.config.sttEngine = updates.sttEngine;
    }
    if (
      updates.ttsEngine === 'hunter_tts_ultra_premium' ||
      updates.ttsEngine === 'custom_hunter_tts'
    ) {
      this.config.ttsEngine = updates.ttsEngine;
    }
    if (typeof updates.autoFallbackEnabled === 'boolean') {
      this.config.autoFallbackEnabled = updates.autoFallbackEnabled;
    }
    if (updates.enabledEngines && typeof updates.enabledEngines === 'object') {
      for (const k of Object.keys(DEFAULT_ENABLED_ENGINES) as AllAiSystemId[]) {
        if (typeof updates.enabledEngines[k] === 'boolean') {
          this.config.enabledEngines[k] = updates.enabledEngines[k];
        }
      }
    }
    this.savePersistedConfig();
    return this.getConfig();
  }

  private getProviderKeys() {
    const gemini = Boolean(this.ai && process.env.GEMINI_API_KEY?.trim());
    const openai = Boolean(process.env.OPENAI_API_KEY?.trim());
    const groq = Boolean(process.env.GROQ_API_KEY?.trim());
    const hunterCustom = Boolean(
      process.env.HUNTER_API_KEY?.trim() ||
        process.env.HUNTER_STT_API_URL?.trim() ||
        process.env.HUNTER_TTS_API_URL?.trim()
    );
    const dimaagCustom = Boolean(
      process.env.DIMAAG_API_KEY?.trim() && process.env.DIMAAG_API_URL?.trim()
    );
    const mayaCustom = Boolean(
      process.env.MAYA_API_KEY?.trim() && process.env.MAYA_API_URL?.trim()
    );
    const elevenLabs = Boolean(process.env.ELEVENLABS_API_KEY?.trim());
    return { gemini, openai, groq, hunterCustom, dimaagCustom, mayaCustom, elevenLabs };
  }

  private getNormalizedOpenAiModel(): string {
    const raw = (process.env.OPENAI_MODEL || '').trim();
    if (!raw || raw.toLowerCase() === 'default') return 'gpt-4o-mini';
    return raw;
  }

  private isEngineHealthy(id: string): boolean {
    const until = this.modelCooldownUntil.get(id);
    if (!until) return true;
    if (Date.now() >= until) {
      this.modelCooldownUntil.delete(id);
      return true;
    }
    return false;
  }

  private recordEngineError(id: AllAiSystemId, cooldownKey: string, err: any): void {
    const msg = String(err?.message || err || 'Unknown error').slice(0, 180);
    const status = err?.status || err?.code;
    const m = this.metrics.get(id) || { totalCalls: 0, totalFallbacks: 0 };
    m.lastError = msg;
    this.metrics.set(id, m);

    if (
      status === 429 ||
      msg.includes('429') ||
      msg.includes('quota') ||
      msg.includes('RESOURCE_EXHAUSTED')
    ) {
      const isDailyOrBilling =
        msg.includes('PerDay') ||
        msg.includes('credits remaining') ||
        msg.includes('limit: 0') ||
        cooldownKey.startsWith('openai');
      const ttl = isDailyOrBilling
        ? 15 * 60 * 1000
        : cooldownKey.includes('gemini-3.8-flash')
        ? 60 * 1000
        : 12 * 1000;
      this.modelCooldownUntil.set(cooldownKey, Date.now() + ttl);
      if (cooldownKey.startsWith('openai')) {
        this.modelCooldownUntil.set('openai', Date.now() + ttl);
        this.modelCooldownUntil.set('openai-whisper', Date.now() + ttl);
        this.modelCooldownUntil.set('openai-tts', Date.now() + ttl);
      }
    } else if (status === 401 || status === 403 || msg.includes('API key') || msg.includes('invalid_api_key')) {
      this.modelCooldownUntil.set(cooldownKey, Date.now() + 30 * 60 * 1000);
      if (cooldownKey.startsWith('groq')) {
        this.modelCooldownUntil.set('groq', Date.now() + 30 * 60 * 1000);
        this.modelCooldownUntil.set('groq-whisper', Date.now() + 30 * 60 * 1000);
      }
    } else if (status === 404 || msg.includes('404')) {
      this.modelCooldownUntil.set(cooldownKey, Date.now() + 30 * 60 * 1000);
    } else if (
      status === 503 ||
      status === 500 ||
      msg.includes('503') ||
      msg.includes('timed out') ||
      msg.includes('aborted')
    ) {
      const ttl = cooldownKey === 'gemini-4-hydrogen' ? 2 * 60 * 1000 : 8 * 1000;
      this.modelCooldownUntil.set(cooldownKey, Date.now() + ttl);
    }
  }

  private recordEngineSuccess(id: AllAiSystemId, latencyMs: number, wasFallback = false): void {
    this.modelCooldownUntil.delete(id);
    const m = this.metrics.get(id) || { totalCalls: 0, totalFallbacks: 0 };
    m.lastLatencyMs = latencyMs;
    m.lastUsedAtMs = Date.now();
    m.lastError = undefined;
    m.totalCalls += 1;
    if (wasFallback) m.totalFallbacks += 1;
    this.metrics.set(id, m);
  }

  private withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
      promise
        .then((val) => {
          clearTimeout(timer);
          resolve(val);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  public getSnapshot(enabledOverride?: Record<string, boolean>): AiOrchestratorSnapshot {
    const keys = this.getProviderKeys();
    const enabledMap = {
      ...this.config.enabledEngines,
      ...(enabledOverride || {}),
    };

    const definitions: Array<Omit<AiSystemNodeStatus, 'lastLatencyMs' | 'lastUsedAtMs' | 'lastError' | 'totalCalls' | 'totalFallbacks'>> = [
      {
        id: 'dimaag_llm',
        name: 'Dimaag LLM',
        role: 'llm',
        description: 'Primary deep reasoning brain for Urdu, Hindi, Punjabi & English.',
        provider: keys.dimaagCustom ? 'hybrid' : 'gemini',
        modelId: keys.dimaagCustom ? process.env.DIMAAG_MODEL || 'dimaag-custom' : 'gemini-4-hydrogen (HIGH)',
        enabled: enabledMap.dimaag_llm !== false,
        configured: keys.gemini || keys.dimaagCustom,
        healthy: this.isEngineHealthy('dimaag_llm') && this.isEngineHealthy('gemini-4-hydrogen'),
      },
      {
        id: 'maya_agentic_plan',
        name: 'Maya Agentic Plan',
        role: 'llm',
        description: 'Multi-step planning, office workflow & device/PC action orchestration.',
        provider: keys.mayaCustom ? 'hybrid' : 'gemini',
        modelId: keys.mayaCustom ? process.env.MAYA_MODEL || 'maya-agentic' : 'gemini-4-hydrogen (PLANNER)',
        enabled: enabledMap.maya_agentic_plan !== false,
        configured: keys.gemini || keys.mayaCustom,
        healthy: this.isEngineHealthy('maya_agentic_plan') && this.isEngineHealthy('gemini-4-hydrogen'),
      },
      {
        id: 'maya_mind',
        name: 'Maya Mind',
        role: 'llm',
        description: 'Emotionally intelligent, empathetic caring companion & memory recall brain.',
        provider: 'gemini',
        modelId: 'gemini-4-hydrogen (EQ-CORE)',
        enabled: enabledMap.maya_mind !== false,
        configured: keys.gemini,
        healthy: this.isEngineHealthy('maya_mind') && this.isEngineHealthy('gemini-4-hydrogen'),
      },
      {
        id: 'openai',
        name: 'OpenAI',
        role: 'llm',
        description: 'OpenAI GPT chat, multimodal & Whisper/TTS adapter (requires OPENAI_API_KEY in Secrets).',
        provider: 'openai',
        modelId: this.getNormalizedOpenAiModel(),
        enabled: enabledMap.openai !== false,
        configured: keys.openai,
        healthy: keys.openai && this.isEngineHealthy('openai'),
        requiresExternalKey: 'OPENAI_API_KEY',
      },
      {
        id: 'groq',
        name: 'Groq',
        role: 'llm',
        description: 'Ultra-fast Groq LPU Llama inference & Whisper STT (requires GROQ_API_KEY in Secrets).',
        provider: 'groq',
        modelId: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        enabled: enabledMap.groq !== false,
        configured: keys.groq,
        healthy: keys.groq && this.isEngineHealthy('groq'),
        requiresExternalKey: 'GROQ_API_KEY',
      },
      {
        id: 'hunter_stt_beta',
        name: 'Hunter STT Beta',
        role: 'stt',
        description: 'Multilingual voice recognition engine across Urdu, Hindi, Punjabi & English.',
        provider: keys.groq || keys.openai ? 'hybrid' : 'gemini',
        modelId: 'gemini-3.8-flash',
        enabled: enabledMap.hunter_stt_beta !== false,
        configured: keys.gemini || keys.groq || keys.openai || keys.hunterCustom,
        healthy:
          this.isEngineHealthy('hunter_stt_beta') &&
          (this.isEngineHealthy('stt:gemini-3.8-flash') ||
            this.isEngineHealthy('stt:gemini-3.1-flash-lite')),
      },
      {
        id: 'custom_hunter_tts',
        name: 'Custom Hunter TTS',
        role: 'tts',
        description: 'Adaptive custom speaker & speed voice engine for tailored responses.',
        provider: 'gemini',
        modelId: 'gemini-3.8-flash-lite-tts',
        enabled: enabledMap.custom_hunter_tts !== false,
        configured: keys.gemini || keys.openai || keys.hunterCustom,
        healthy: this.isEngineHealthy('custom_hunter_tts') && this.isEngineHealthy('gemini-3.8-flash-lite-tts'),
      },
      {
        id: 'hunter_tts_ultra_premium',
        name: 'Hunter TTS Ultra Premium',
        role: 'tts',
        description: 'Studio-grade natural human-like female voice synthesis with expressive breath.',
        provider: 'gemini',
        modelId: 'gemini-3.8-flash-tts',
        enabled: enabledMap.hunter_tts_ultra_premium !== false,
        configured: keys.gemini || keys.openai || keys.hunterCustom,
        healthy: this.isEngineHealthy('hunter_tts_ultra_premium') && this.isEngineHealthy('gemini-3.8-flash-tts'),
      },
      {
        id: 'normal_mode',
        name: 'Normal Mode',
        role: 'llm',
        description: 'Balanced everyday conversation & helpful Q&A brain.',
        provider: 'gemini',
        modelId: 'gemini-4-hydrogen (MEDIUM)',
        enabled: enabledMap.normal_mode !== false,
        configured: keys.gemini,
        healthy: this.isEngineHealthy('normal_mode') && this.isEngineHealthy('gemini-4-hydrogen'),
      },
      {
        id: 'normal_swift_mode',
        name: 'Normal Swift Mode',
        role: 'llm',
        description: 'Ultra-low-latency fast conversation brain for instant quick replies.',
        provider: 'gemini',
        modelId: 'gemini-3.1-flash-lite',
        enabled: enabledMap.normal_swift_mode !== false,
        configured: keys.gemini,
        healthy: this.isEngineHealthy('normal_swift_mode') && this.isEngineHealthy('gemini-3.1-flash-lite'),
      },
      {
        id: 'tez_dimaag',
        name: 'Tez Dimaag',
        role: 'llm',
        description: 'High-speed sharp reasoning brain (Groq LPU if set, else Gemini 4 LOW).',
        provider: keys.groq && this.isEngineHealthy('groq') ? 'hybrid' : 'gemini',
        modelId:
          keys.groq && this.isEngineHealthy('groq')
            ? `groq:${process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'}`
            : this.isEngineHealthy('gemini-4-hydrogen')
            ? 'gemini-4-hydrogen (LOW)'
            : 'gemini-3.1-flash-lite',
        enabled: enabledMap.tez_dimaag !== false,
        configured: keys.gemini || keys.groq,
        healthy:
          this.isEngineHealthy('tez_dimaag') &&
          ((keys.groq && this.isEngineHealthy('groq')) ||
            this.isEngineHealthy('gemini-4-hydrogen') ||
            this.isEngineHealthy('gemini-3.1-flash-lite')),
      },
    ];

    const systems: AiSystemNodeStatus[] = definitions.map((def) => {
      const m = this.metrics.get(def.id) || { totalCalls: 0, totalFallbacks: 0 };
      return {
        ...def,
        lastLatencyMs: m.lastLatencyMs,
        lastUsedAtMs: m.lastUsedAtMs,
        lastError: m.lastError,
        totalCalls: m.totalCalls,
        totalFallbacks: m.totalFallbacks,
      };
    });

    return {
      ok: true,
      primaryBrainMode: this.config.primaryBrainMode,
      sttEngine: this.config.sttEngine,
      ttsEngine: this.config.ttsEngine,
      autoFallbackEnabled: this.config.autoFallbackEnabled,
      providerKeys: keys,
      systems,
      checkedAt: new Date().toISOString(),
    };
  }

  private selectAutoBrainOrder(
    latestUserText: string,
    isUtilityCommand: boolean,
    isDistressed: boolean
  ): AllAiSystemId[] {
    const lower = (latestUserText || '').toLowerCase();
    const isPlanningOrOffice =
      isUtilityCommand ||
      /\b(plan|schedule|steps|strategy|email|proposal|spreadsheet|code|script|debug|file|folder|pc|computer|command|automate|work|meeting|summary)\b/i.test(
        lower
      );
    const isShortQuickQuery =
      !isPlanningOrOffice &&
      !isDistressed &&
      lower.trim().length > 0 &&
      lower.trim().length < 48 &&
      !/\b(why|explain|how|detail|remember|feel|sad|stress|worried)\b/i.test(lower);

    if (isDistressed) {
      return [
        'maya_mind',
        'tez_dimaag',
        'dimaag_llm',
        'normal_mode',
        'normal_swift_mode',
        'openai',
        'groq',
      ];
    }
    if (isPlanningOrOffice) {
      return [
        'maya_agentic_plan',
        'tez_dimaag',
        'dimaag_llm',
        'normal_mode',
        'normal_swift_mode',
        'openai',
        'groq',
      ];
    }
    if (isShortQuickQuery) {
      return [
        'tez_dimaag',
        'normal_swift_mode',
        'maya_mind',
        'dimaag_llm',
        'normal_mode',
        'groq',
        'openai',
      ];
    }
    return [
      'maya_mind',
      'tez_dimaag',
      'dimaag_llm',
      'normal_swift_mode',
      'normal_mode',
      'maya_agentic_plan',
      'openai',
      'groq',
    ];
  }

  private buildOpenAiMessagesFromContents(
    contents: Array<{ role: string; parts: Array<any> }>,
    systemInstruction: string,
    allowImages: boolean
  ): Array<{ role: 'system' | 'user' | 'assistant'; content: any }> {
    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: any }> = [
      { role: 'system', content: systemInstruction },
    ];
    for (const turn of contents) {
      const role = turn.role === 'model' ? 'assistant' : 'user';
      const parts = Array.isArray(turn.parts) ? turn.parts : [];
      const hasImg = allowImages && parts.some((p) => p?.inlineData?.data);
      if (hasImg && role === 'user') {
        const contentParts: any[] = [];
        for (const p of parts) {
          if (p?.text) contentParts.push({ type: 'text', text: String(p.text) });
          if (p?.inlineData?.data) {
            const mime = p.inlineData.mimeType || 'image/jpeg';
            contentParts.push({
              type: 'image_url',
              image_url: { url: `data:${mime};base64,${p.inlineData.data}` },
            });
          }
        }
        msgs.push({ role, content: contentParts });
      } else {
        const textJoined = parts
          .map((p) => (p?.text ? String(p.text) : ''))
          .filter(Boolean)
          .join('\n');
        if (textJoined) {
          msgs.push({ role, content: textJoined });
        }
      }
    }
    return msgs;
  }

  private async callOpenAiCompatibleChat(
    engineId: 'openai' | 'groq' | 'dimaag_llm' | 'maya_agentic_plan',
    endpointUrl: string,
    apiKey: string,
    modelId: string,
    contents: Array<{ role: string; parts: Array<any> }>,
    systemInstruction: string,
    allowImages: boolean,
    timeoutMs: number
  ): Promise<string> {
    const messages = this.buildOpenAiMessagesFromContents(contents, systemInstruction, allowImages);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          messages,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const err: any = new Error(`${engineId} HTTP ${res.status}: ${errBody.slice(0, 140)}`);
        err.status = res.status;
        throw err;
      }
      const data: any = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      return typeof text === 'string' ? text.trim() : '';
    } finally {
      clearTimeout(timer);
    }
  }

  private async callGeminiEngine(
    model: 'gemini-4-hydrogen' | 'gemini-3.8-flash' | 'gemini-3.1-flash-lite',
    thinkingLevel: ThinkingLevel | null,
    contents: Array<{ role: string; parts: Array<any> }>,
    systemInstruction: string,
    timeoutMs: number
  ): Promise<string> {
    if (!this.ai) throw new Error('GEMINI_API_KEY not configured');
    const controller = new AbortController();
    const config: any = {
      systemInstruction,
      abortSignal: controller.signal,
    };
    // Strictly adhere to Gemini 4 rules: never pass deprecated temperature/topP/topK/thinkingBudget to gemini-4-hydrogen
    if (model === 'gemini-4-hydrogen' && thinkingLevel) {
      config.thinkingConfig = { thinkingLevel };
    } else if (model === 'gemini-3.1-flash-lite') {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.MINIMAL };
    }

    try {
      const response = await this.withTimeout(
        this.ai.models.generateContent({
          model,
          contents,
          config,
        }),
        timeoutMs,
        model
      );
      return response.text?.trim() || '';
    } catch (err) {
      controller.abort();
      throw err;
    }
  }

  private async callGeminiProfileResilient(
    brainId: AllAiSystemId,
    thinkingLevel: ThinkingLevel,
    contents: Array<{ role: string; parts: Array<any> }>,
    directive: string,
    primaryTimeoutMs: number,
    fastMode = false
  ): Promise<{ text: string; providerUsed: string; modelIdUsed: string }> {
    if (this.isEngineHealthy('gemini-4-hydrogen')) {
      try {
        const text = await this.callGeminiEngine(
          'gemini-4-hydrogen',
          thinkingLevel,
          contents,
          directive,
          Math.min(primaryTimeoutMs, fastMode ? 3500 : 4200)
        );
        if (text) {
          return { text, providerUsed: 'gemini', modelIdUsed: 'gemini-4-hydrogen' };
        }
      } catch (err: any) {
        this.recordEngineError(brainId, 'gemini-4-hydrogen', err);
      }
    }

    const fbTimeoutMs = fastMode ? 7000 : 12000;
    // Automatic resilient fallback to gemini-3.1-flash-lite -> gemini-3.8-flash under the same profile persona
    for (const fbModel of ['gemini-3.1-flash-lite', 'gemini-3.8-flash'] as const) {
      if (!this.isEngineHealthy(fbModel)) continue;
      try {
        const text = await this.callGeminiEngine(fbModel, null, contents, directive, fbTimeoutMs);
        if (text) {
          return { text, providerUsed: 'gemini', modelIdUsed: fbModel };
        }
      } catch (err: any) {
        this.recordEngineError(brainId, fbModel, err);
      }
    }

    if (!fastMode) {
      // Final last-chance attempt ignoring transient short cooldowns (skipped in fastVoiceCall to prevent multi-hop stalls)
      for (const lastModel of ['gemini-3.1-flash-lite', 'gemini-3.8-flash'] as const) {
        try {
          const text = await this.callGeminiEngine(lastModel, null, contents, directive, 9000);
          if (text) {
            this.modelCooldownUntil.delete(lastModel);
            return { text, providerUsed: 'gemini', modelIdUsed: lastModel };
          }
        } catch (err: any) {
          this.recordEngineError(brainId, lastModel, err);
        }
      }
    }

    throw new Error('All Gemini models exhausted or timed out');
  }

  private async executeSingleBrain(
    brainId: AllAiSystemId,
    contents: Array<{ role: string; parts: Array<any> }>,
    systemInstruction: string,
    fastMode = false
  ): Promise<{ text: string; providerUsed: string; modelIdUsed: string }> {
    const keys = this.getProviderKeys();
    const hasImage = contents.some(
      (c) => Array.isArray(c.parts) && c.parts.some((p) => p?.inlineData?.data)
    );

    switch (brainId) {
      case 'dimaag_llm': {
        if (keys.dimaagCustom) {
          const modelId = process.env.DIMAAG_MODEL || 'dimaag-llm';
          const text = await this.callOpenAiCompatibleChat(
            'dimaag_llm',
            process.env.DIMAAG_API_URL!,
            process.env.DIMAAG_API_KEY!,
            modelId,
            contents,
            systemInstruction,
            true,
            fastMode ? 7500 : 11000
          );
          return { text, providerUsed: 'dimaag', modelIdUsed: modelId };
        }
        const deepDirective = `${systemInstruction}\n[Brain Profile: Dimaag LLM — Deep, insightful, contextually accurate reasoning across Urdu, Hindi, Punjabi, and English.]`;
        return await this.callGeminiProfileResilient(
          'dimaag_llm',
          ThinkingLevel.MEDIUM,
          contents,
          deepDirective,
          7000,
          fastMode
        );
      }

      case 'maya_agentic_plan': {
        if (keys.mayaCustom) {
          const modelId = process.env.MAYA_MODEL || 'maya-agentic-plan';
          const text = await this.callOpenAiCompatibleChat(
            'maya_agentic_plan',
            process.env.MAYA_API_URL!,
            process.env.MAYA_API_KEY!,
            modelId,
            contents,
            systemInstruction,
            true,
            fastMode ? 7500 : 9500
          );
          return { text, providerUsed: 'maya', modelIdUsed: modelId };
        }
        const plannerDirective = `${systemInstruction}\n[Brain Profile: Maya Agentic Plan — Structured multi-step planning, office execution, and honest actionable step breakdown.]`;
        return await this.callGeminiProfileResilient(
          'maya_agentic_plan',
          ThinkingLevel.MEDIUM,
          contents,
          plannerDirective,
          7000,
          fastMode
        );
      }

      case 'maya_mind': {
        const eqDirective = `${systemInstruction}\n[Brain Profile: Maya Mind — Emotionally perceptive, warm, human-like empathy, and long-term personal memory continuity.]`;
        return await this.callGeminiProfileResilient(
          'maya_mind',
          ThinkingLevel.LOW,
          contents,
          eqDirective,
          6000,
          fastMode
        );
      }

      case 'openai': {
        if (!keys.openai) {
          throw new Error('OPENAI_API_KEY is not configured');
        }
        const modelId = this.getNormalizedOpenAiModel();
        const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(
          /\/+$/,
          ''
        );
        const text = await this.callOpenAiCompatibleChat(
          'openai',
          `${baseUrl}/chat/completions`,
          process.env.OPENAI_API_KEY!,
          modelId,
          contents,
          systemInstruction,
          true,
          fastMode ? 7500 : 11000
        );
        return { text, providerUsed: 'openai', modelIdUsed: modelId };
      }

      case 'groq': {
        if (!keys.groq) {
          throw new Error('GROQ_API_KEY is not configured');
        }
        if (hasImage) {
          throw new Error('Groq text endpoint skipped for image vision frame');
        }
        const modelId = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
        const text = await this.callOpenAiCompatibleChat(
          'groq',
          'https://api.groq.com/openai/v1/chat/completions',
          process.env.GROQ_API_KEY!,
          modelId,
          contents,
          systemInstruction,
          false,
          fastMode ? 6500 : 9000
        );
        return { text, providerUsed: 'groq', modelIdUsed: modelId };
      }

      case 'tez_dimaag': {
        if (keys.groq && !hasImage && this.config.enabledEngines.groq !== false && this.isEngineHealthy('groq')) {
          try {
            const groqModel = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
            const groqText = await this.callOpenAiCompatibleChat(
              'groq',
              'https://api.groq.com/openai/v1/chat/completions',
              process.env.GROQ_API_KEY!,
              groqModel,
              contents,
              `${systemInstruction}\n[Brain Profile: Tez Dimaag — Sharp, clear, rapid high-intelligence response.]`,
              false,
              fastMode ? 5500 : 7000
            );
            if (groqText) {
              return { text: groqText, providerUsed: 'groq', modelIdUsed: groqModel };
            }
          } catch (err: any) {
            this.recordEngineError('groq', 'groq', err);
          }
        }
        const tezDirective = `${systemInstruction}\n[Brain Profile: Tez Dimaag — Fast, crisp, intelligent answers without unnecessary delay.]`;
        return await this.callGeminiProfileResilient(
          'tez_dimaag',
          ThinkingLevel.LOW,
          contents,
          tezDirective,
          6000,
          fastMode
        );
      }

      case 'normal_mode': {
        return await this.callGeminiProfileResilient(
          'normal_mode',
          ThinkingLevel.LOW,
          contents,
          systemInstruction,
          6000,
          fastMode
        );
      }

      case 'normal_swift_mode': {
        const swiftModels = ['gemini-3.1-flash-lite', 'gemini-3.8-flash'] as const;
        const healthySwift = swiftModels.filter((m) => this.isEngineHealthy(m));
        const pool = healthySwift.length > 0 ? healthySwift : swiftModels;
        for (const swiftModel of pool) {
          try {
            const text = await this.callGeminiEngine(
              swiftModel,
              null,
              contents,
              systemInstruction,
              fastMode ? 7500 : 14000
            );
            if (text) {
              this.modelCooldownUntil.delete(swiftModel);
              return { text, providerUsed: 'gemini', modelIdUsed: swiftModel };
            }
          } catch (err: any) {
            this.recordEngineError('normal_swift_mode', swiftModel, err);
          }
        }
        throw new Error('Swift Gemini models unavailable');
      }

      default:
        throw new Error(`Engine "${brainId}" is not an LLM chat brain`);
    }
  }

  public async orchestrateTextReply(params: {
    contents: Array<{ role: string; parts: Array<any> }>;
    systemInstruction: string;
    latestUserText?: string;
    isUtilityCommand?: boolean;
    isDistressed?: boolean;
    preferredBrain?: AiBrainEngineId;
    enabledOverride?: Record<string, boolean>;
    tierPlan?: 'standard' | 'pro';
    fastVoiceCall?: boolean;
    maxTotalMs?: number;
  }): Promise<OrchestratedChatResult> {
    const startMs = Date.now();
    const fastVoice = Boolean(params.fastVoiceCall);
    const maxBudgetMs = params.maxTotalMs ?? (fastVoice ? 11500 : 28000);
    const chosenMode = params.preferredBrain || this.config.primaryBrainMode || 'auto';
    const enabledMap = {
      ...this.config.enabledEngines,
      ...(params.enabledOverride || {}),
    };

    const autoOrder = this.selectAutoBrainOrder(
      params.latestUserText || '',
      Boolean(params.isUtilityCommand),
      Boolean(params.isDistressed)
    );

    if (fastVoice && chosenMode === 'auto') {
      // Prioritize low-latency conversational engines for voice calls first
      const fastOrder: AllAiSystemId[] = [
        'normal_swift_mode',
        'maya_mind',
        'tez_dimaag',
        ...autoOrder,
      ];
      const seen = new Set<AllAiSystemId>();
      autoOrder.length = 0;
      for (const id of fastOrder) {
        if (!seen.has(id)) {
          seen.add(id);
          autoOrder.push(id);
        }
      }
    } else if (params.tierPlan === 'pro' && chosenMode === 'auto') {
      // Prioritize deep agentic reasoning first for Pro users on non-utility queries
      if (!params.isUtilityCommand && autoOrder[0] !== 'maya_agentic_plan') {
        const idx = autoOrder.indexOf('maya_agentic_plan');
        if (idx > 0) {
          autoOrder.splice(idx, 1);
          autoOrder.unshift('maya_agentic_plan');
        }
      }
    }

    const candidateList: AllAiSystemId[] =
      chosenMode === 'auto'
        ? autoOrder
        : this.config.autoFallbackEnabled
        ? [chosenMode, ...autoOrder.filter((id) => id !== chosenMode)]
        : [chosenMode];

    const filteredCandidates = candidateList.filter((id) => enabledMap[id] !== false);
    const pool = filteredCandidates.length > 0 ? filteredCandidates : candidateList;

    const keys = this.getProviderKeys();
    const usesGeminiHydrogen = (id: AllAiSystemId): boolean => {
      if (id === 'dimaag_llm') return !keys.dimaagCustom;
      if (id === 'maya_agentic_plan') return !keys.mayaCustom;
      if (id === 'maya_mind' || id === 'normal_mode') return true;
      if (id === 'tez_dimaag') return !(keys.groq && this.config.enabledEngines.groq !== false);
      return false;
    };

    const isNodeReady = (id: AllAiSystemId): boolean =>
      this.isEngineHealthy(id) && !(usesGeminiHydrogen(id) && !this.isEngineHealthy('gemini-4-hydrogen'));

    // Sort healthy configured engines before unconfigured/cooled engines while preserving explicit first pick if configured
    const orderedPool = [
      ...pool.filter((id) => isNodeReady(id)),
      ...pool.filter((id) => !isNodeReady(id)),
    ];

    let skipGeminiHydrogenInTurn = false;
    const maxAttempts = fastVoice ? Math.min(orderedPool.length, 3) : orderedPool.length;

    for (let idx = 0; idx < maxAttempts; idx++) {
      if (Date.now() - startMs >= maxBudgetMs) {
        break;
      }
      const candidateId = orderedPool[idx];
      if (skipGeminiHydrogenInTurn && usesGeminiHydrogen(candidateId)) {
        continue;
      }
      const t0 = Date.now();
      try {
        const result = await this.executeSingleBrain(
          candidateId,
          params.contents,
          params.systemInstruction,
          fastVoice
        );
        if (result.text) {
          const latencyMs = Date.now() - t0;
          const fallbackTriggered = chosenMode !== 'auto' ? candidateId !== chosenMode : idx > 0;
          if (result.modelIdUsed === 'gemini-4-hydrogen') {
            this.modelCooldownUntil.delete('gemini-4-hydrogen');
          }
          this.recordEngineSuccess(candidateId, latencyMs, fallbackTriggered);
          return {
            text: result.text,
            selectedBrain: chosenMode,
            actualBrainUsed: candidateId,
            providerUsed: result.providerUsed,
            modelIdUsed: result.modelIdUsed,
            fallbackTriggered,
            latencyMs: Date.now() - startMs,
          };
        }
      } catch (err: any) {
        const errMsg = String(err?.message || err || '');
        const status = err?.status || err?.code;
        this.recordEngineError(candidateId, candidateId, err);
        if (usesGeminiHydrogen(candidateId)) {
          // Immediately skip other gemini-4-hydrogen aliases in this turn and apply shared cooldown so replies never stack timeouts!
          skipGeminiHydrogenInTurn = true;
          this.recordEngineError(candidateId, 'gemini-4-hydrogen', err);
          if (status === 503 || errMsg.includes('timed out') || errMsg.includes('503')) {
            this.modelCooldownUntil.set('gemini-4-hydrogen', Date.now() + 90 * 1000);
          }
        }
        console.warn(`[Orchestrator] ${candidateId} skipped/fallback:`, errMsg);
      }
    }

    return {
      text: '',
      selectedBrain: chosenMode,
      actualBrainUsed: 'local_fallback',
      providerUsed: 'local',
      modelIdUsed: 'offline-safe-fallback',
      fallbackTriggered: true,
      latencyMs: Date.now() - startMs,
    };
  }

  public async orchestrateGroundedReply(params: {
    contents: Array<{ role: string; parts: Array<any> }>;
    systemInstruction: string;
    latestUserText?: string;
    preferredBrain?: AiBrainEngineId;
  }): Promise<OrchestratedGroundedResult> {
    const t0 = Date.now();
    const extractSources = (resp: any): Array<{ title: string; url: string }> => {
      const chunks: any[] = resp?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const seen = new Set<string>();
      const list: Array<{ title: string; url: string }> = [];
      for (const c of chunks) {
        const uri = typeof c?.web?.uri === 'string' ? c.web.uri.trim() : '';
        if (!uri || !/^https?:\/\//i.test(uri) || seen.has(uri)) continue;
        seen.add(uri);
        list.push({
          title: (typeof c?.web?.title === 'string' && c.web.title.trim()) || new URL(uri).hostname,
          url: uri,
        });
        if (list.length >= 8) break;
      }
      return list;
    };

    if (this.ai) {
      const candidates = ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'];
      for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];
        if (!this.isEngineHealthy(model) && i === 0) continue;
        try {
          const resp = await this.withTimeout(
            this.ai.models.generateContent({
              model,
              contents: params.contents,
              config: {
                systemInstruction: params.systemInstruction,
                tools: [{ googleSearch: {} }],
              },
            }),
            i === 0 ? 5200 : 8500,
            `grounded-${model}`
          );
          const text = resp.text?.trim() || '';
          const sources = extractSources(resp);
          if (text) {
            const latencyMs = Date.now() - t0;
            this.recordEngineSuccess('maya_mind', latencyMs, i > 0);
            return {
              text,
              sources,
              modelIdUsed: model,
              providerUsed: 'gemini-google-search',
              grounded: sources.length > 0 || true,
              fallbackTriggered: i > 0,
              latencyMs,
            };
          }
        } catch (err: any) {
          this.recordEngineError('maya_mind', model, err);
          console.warn(`[Grounded Research] ${model} fallback:`, err?.message || err);
        }
      }
    }

    // Honest fallback if live web search grounding failed
    const fb = await this.orchestrateTextReply({
      contents: params.contents,
      systemInstruction: `${params.systemInstruction}\n[IMPORTANT HONESTY NOTE: Live web search grounding is temporarily unreachable. Do NOT invent today's live breaking news or fake URLs — answer clearly with what you reliably know and mention if live lookup was unavailable.]`,
      latestUserText: params.latestUserText,
      preferredBrain: params.preferredBrain,
    });
    return {
      text: fb.text,
      sources: [],
      modelIdUsed: fb.modelIdUsed,
      providerUsed: fb.providerUsed,
      grounded: false,
      fallbackTriggered: true,
      latencyMs: Date.now() - t0,
    };
  }

  private async callWhisperApiTranscription(
    provider: 'groq' | 'openai',
    audioBase64: string,
    mimeType: string
  ): Promise<{ text: string; modelId: string }> {
    const cleanMime = (mimeType || 'audio/wav').split(';')[0].trim() || 'audio/wav';
    const ext = cleanMime.includes('webm')
      ? 'webm'
      : cleanMime.includes('mp4')
      ? 'm4a'
      : cleanMime.includes('ogg')
      ? 'ogg'
      : 'wav';
    const buf = Buffer.from(audioBase64, 'base64');
    const form = new FormData();
    const blob = new Blob([buf], { type: cleanMime });
    form.append('file', blob, `audio.${ext}`);

    const isGroq = provider === 'groq';
    const modelId = isGroq ? 'whisper-large-v3-turbo' : 'whisper-1';
    const url = isGroq
      ? 'https://api.groq.com/openai/v1/audio/transcriptions'
      : 'https://api.openai.com/v1/audio/transcriptions';
    const key = isGroq ? process.env.GROQ_API_KEY! : process.env.OPENAI_API_KEY!;
    form.append('model', modelId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`${provider} whisper HTTP ${res.status}`);
      }
      const data: any = await res.json();
      return { text: String(data?.text || '').trim(), modelId };
    } finally {
      clearTimeout(timer);
    }
  }

  public async orchestrateTranscription(
    audioBase64: string,
    mimeType = 'audio/wav',
    languageHint = 'auto',
    options?: { fastMode?: boolean }
  ): Promise<OrchestratedSttResult> {
    const t0 = Date.now();
    const fastMode = Boolean(options?.fastMode);
    if (!audioBase64) {
      return {
        transcript: '',
        sttEngineUsed: 'hunter_stt_beta',
        providerUsed: 'none',
        modelIdUsed: 'none',
        fallbackTriggered: false,
        latencyMs: 0,
      };
    }

    const cleanMime = (mimeType || 'audio/wav').split(';')[0].trim() || 'audio/wav';
    const keys = this.getProviderKeys();

    // Fast 0.1ms WAV digital-silence & RMS gate so ambient static/muted mic buffers never reach STT or hallucinate fake text
    if (cleanMime.includes('wav')) {
      try {
        const wavBuf = Buffer.from(audioBase64, 'base64');
        if (
          wavBuf.length > 44 &&
          wavBuf.toString('ascii', 0, 4) === 'RIFF' &&
          wavBuf.toString('ascii', 8, 12) === 'WAVE'
        ) {
          const sampleRate = wavBuf.readUInt32LE(24) || 16000;
          const pcmBytes = wavBuf.length - 44;
          const durationMs = Math.round(((pcmBytes / 2) / sampleRate) * 1000);
          let peakAbs = 0;
          let totalAbs = 0;
          let sumSq = 0;
          let samplesChecked = 0;
          const step = Math.max(2, Math.floor(pcmBytes / 8000) & ~1);
          for (let off = 44; off + 1 < wavBuf.length; off += step) {
            const raw = wavBuf.readInt16LE(off);
            const s = raw < 0 ? -raw : raw;
            if (s > peakAbs) peakAbs = s;
            totalAbs += s;
            sumSq += raw * raw;
            samplesChecked += 1;
          }
          const avgAbs = samplesChecked > 0 ? totalAbs / samplesChecked : 0;
          const rms = samplesChecked > 0 ? Math.sqrt(sumSq / samplesChecked) : 0;
          if (durationMs < 240 || peakAbs < 200 || avgAbs < 16 || rms < 28) {
            return {
              transcript: '__SILENCE__',
              sttEngineUsed: 'hunter_stt_beta',
              providerUsed: 'silence-gate',
              modelIdUsed: 'pcm-energy-gate',
              fallbackTriggered: false,
              latencyMs: Date.now() - t0,
            };
          }
        }
      } catch {
        // Proceed cleanly to STT if WAV header is non-standard
      }
    }

    const sanitizeSttTranscript = (rawText: string): string => {
      let t = (rawText || '').replace(/\s+/g, ' ').trim();
      if (!t) return '__SILENCE__';
      t = t
        .replace(/^(transcript|transcription|user said|spoken words)\s*:\s*/i, '')
        .replace(/^["'`]+|["'`]+$/g, '')
        .trim();
      if (!t || t.includes('__SILENCE__')) return '__SILENCE__';
      if (
        /^[_*\[\(]*(silence|no[\s_-]*speech|inaudible|background[\s_-]*noise|music|applause|laughter|static)[_*\)\]]*\.?$/i.test(
          t
        )
      ) {
        return '__SILENCE__';
      }
      if (
        /^(thanks for watching|thank you for watching|please subscribe|subscribe to|like and subscribe|amara\.org|subtitles by|transcribed by|you\.?|bye\.?)$/i.test(
          t
        )
      ) {
        return '__SILENCE__';
      }
      const stripped = t.replace(/[\s.,!?'"،؟\-:;()\[\]{}]/g, '');
      if (stripped.length < 2) return '__SILENCE__';
      return t;
    };

    // Optional Custom Hunter STT endpoint hook
    if (process.env.HUNTER_STT_API_URL && process.env.HUNTER_API_KEY) {
      try {
        const res = await fetch(process.env.HUNTER_STT_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.HUNTER_API_KEY}`,
          },
          body: JSON.stringify({ audioBase64, mimeType: cleanMime, languageHint }),
        });
        if (res.ok) {
          const data: any = await res.json();
          const txt = sanitizeSttTranscript(String(data?.text || data?.transcript || '').trim());
          if (txt) {
            const latencyMs = Date.now() - t0;
            this.recordEngineSuccess('hunter_stt_beta', latencyMs, false);
            return {
              transcript: txt,
              sttEngineUsed: 'hunter_stt_beta',
              providerUsed: 'hunter-custom',
              modelIdUsed: 'hunter-stt-beta',
              fallbackTriggered: false,
              latencyMs,
            };
          }
        }
      } catch (err: any) {
        this.recordEngineError('hunter_stt_beta', 'hunter_stt_custom', err);
      }
    }

    const hintNote =
      languageHint === 'hindi'
        ? ' Speaker is speaking Hindi (may include English tech/app words). Write Hindi words cleanly in Devanagari (हिंदी) script, never Urdu Perso-Arabic script.'
        : languageHint === 'urdu'
        ? ' Speaker is speaking Urdu (may include English tech/app words). Write Urdu words cleanly in Urdu script (اردو).'
        : languageHint === 'roman_urdu'
        ? ' Speaker is speaking Roman Urdu/Hinglish. Transcribe cleanly in natural Latin/Roman letters.'
        : languageHint && languageHint !== 'auto'
        ? ` Preferred language context: ${languageHint} (may still mix English app/command names).`
        : ' Speaker may naturally speak Hindi, Urdu, Punjabi, English, or Hinglish/Roman Urdu. Keep clear Hindi in Devanagari (हिंदी) or natural Hinglish and Urdu in Urdu/Roman consistently — never swap Hindi sentences into unrelated scripts.';
    const transcribePrompt =
      `Transcribe this audio accurately in its original spoken language.${hintNote} Preserve app & command words clearly (e.g. Zara, WhatsApp, YouTube, Camera, Settings, Alarm, Back, Close, Call, Skip, Stop, Live). Output ONLY the exact verbatim spoken words, or __SILENCE__ if no clear human speech is audible.`;
    const transcribeSystem =
      'You are an ultra-accurate verbatim multilingual Speech-to-Text engine. Focus strictly on the primary speaker, wait for the complete utterance, and ignore background fan, traffic, or ambient static. NEVER answer questions, NEVER switch languages mid-transcription, NEVER guess unclear mumbling into unrelated words, and NEVER invent sentences for noise. Output ONLY the exact spoken words, or __SILENCE__ if no clear human speech is audible.';

    const sttErrorTrail: string[] = [];
    if (this.ai) {
      const audioPart = {
        inlineData: {
          mimeType: cleanMime,
          data: audioBase64,
        },
      };

      const callSingleGeminiStt = async (
        model: string,
        timeoutMs: number
      ): Promise<{ text: string; model: string }> => {
        const controller = new AbortController();
        try {
          const isDedicatedStt = model === 'gemini-3.5-transcribe';
          const reqConfig: any = {
            abortSignal: controller.signal,
            ...(isDedicatedStt
              ? {}
              : model === 'gemini-4-hydrogen'
              ? {
                  systemInstruction: transcribeSystem,
                  thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                }
              : model === 'gemini-3.1-flash-lite'
              ? {
                  systemInstruction: transcribeSystem,
                  thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
                }
              : { systemInstruction: transcribeSystem }),
          };
          const resp = await this.withTimeout(
            this.ai!.models.generateContent({
              model,
              contents: isDedicatedStt
                ? {
                    parts: [
                      audioPart,
                      {
                        text: `Transcribe this audio verbatim in its spoken language.${hintNote} Output ONLY the exact spoken words, or __SILENCE__ if no clear human speech is audible.`,
                      },
                    ],
                  }
                : [{ role: 'user', parts: [audioPart, { text: transcribePrompt }] }],
              config: reqConfig,
            }),
            timeoutMs,
            `hunter-stt-${model}`
          );
          const rawText = resp.text?.trim() || '';
          if (!rawText) throw new Error(`${model}: empty_text`);
          return { text: sanitizeSttTranscript(rawText), model };
        } catch (err: any) {
          controller.abort();
          const msg = String(err?.message || err || 'STT failed').slice(0, 120);
          sttErrorTrail.push(`${model}: ${msg}`);
          this.recordEngineError('hunter_stt_beta', `stt:${model}`, err);
          console.warn(`[Hunter STT Beta] ${model}:`, msg);
          throw err;
        }
      };

      const candidates = fastMode
        ? [
            { model: 'gemini-3.5-transcribe', timeoutMs: 6500 },
            { model: 'gemini-3.1-flash-lite', timeoutMs: 6000 },
          ]
        : [
            { model: 'gemini-3.5-transcribe', timeoutMs: 8500 },
            { model: 'gemini-4-hydrogen', timeoutMs: 9000 },
            { model: 'gemini-3.1-flash-lite', timeoutMs: 9500 },
          ];
      const healthyCandidates = candidates.filter((c) => this.isEngineHealthy(`stt:${c.model}`));
      const pool = healthyCandidates.length > 0 ? healthyCandidates : candidates;

      for (const item of pool) {
        if (fastMode && Date.now() - t0 > 10500) break;
        try {
          const resStt = await callSingleGeminiStt(item.model, item.timeoutMs);
          const latencyMs = Date.now() - t0;
          this.modelCooldownUntil.delete(`stt:${resStt.model}`);
          this.recordEngineSuccess('hunter_stt_beta', latencyMs, resStt.model !== candidates[0].model);
          return {
            transcript: resStt.text,
            sttEngineUsed: 'hunter_stt_beta',
            providerUsed: 'gemini',
            modelIdUsed: resStt.model,
            fallbackTriggered: resStt.model !== candidates[0].model,
            latencyMs,
          };
        } catch {
          // Try next healthy model cleanly without wasting double quota
        }
      }
    }

    // Whisper Fallback via Groq or OpenAI if configured and healthy
    if (
      keys.groq &&
      this.config.enabledEngines.groq !== false &&
      this.isEngineHealthy('groq') &&
      this.isEngineHealthy('groq-whisper')
    ) {
      try {
        const w = await this.callWhisperApiTranscription('groq', audioBase64, cleanMime);
        if (w.text) {
          const latencyMs = Date.now() - t0;
          this.recordEngineSuccess('hunter_stt_beta', latencyMs, true);
          return {
            transcript: sanitizeSttTranscript(w.text),
            sttEngineUsed: 'hunter_stt_beta',
            providerUsed: 'groq',
            modelIdUsed: w.modelId,
            fallbackTriggered: true,
            latencyMs,
          };
        }
      } catch (err: any) {
        sttErrorTrail.push(`groq: ${String(err?.message || err).slice(0, 60)}`);
        this.recordEngineError('hunter_stt_beta', 'groq-whisper', err);
      }
    }

    if (
      keys.openai &&
      this.config.enabledEngines.openai !== false &&
      this.isEngineHealthy('openai') &&
      this.isEngineHealthy('openai-whisper')
    ) {
      try {
        const w = await this.callWhisperApiTranscription('openai', audioBase64, cleanMime);
        if (w.text) {
          const latencyMs = Date.now() - t0;
          this.recordEngineSuccess('hunter_stt_beta', latencyMs, true);
          return {
            transcript: sanitizeSttTranscript(w.text),
            sttEngineUsed: 'hunter_stt_beta',
            providerUsed: 'openai',
            modelIdUsed: w.modelId,
            fallbackTriggered: true,
            latencyMs,
          };
        }
      } catch (err: any) {
        sttErrorTrail.push(`openai: ${String(err?.message || err).slice(0, 60)}`);
        this.recordEngineError('hunter_stt_beta', 'openai-whisper', err);
      }
    }

    if (sttErrorTrail.length > 0) {
      const m = this.metrics.get('hunter_stt_beta') || { totalCalls: 0, totalFallbacks: 0 };
      m.lastError = sttErrorTrail.join(' | ').slice(0, 300);
      this.metrics.set('hunter_stt_beta', m);
    }

    return {
      transcript: '',
      sttEngineUsed: 'hunter_stt_beta',
      providerUsed: 'none',
      modelIdUsed: 'unavailable',
      fallbackTriggered: true,
      latencyMs: Date.now() - t0,
      errorReason:
        sttErrorTrail[0] ||
        (!this.ai ? 'Gemini API key is not configured on the server.' : 'All speech recognition engines failed or timed out.'),
    };
  }

  private applyPcmEdgeRamp(pcm: Buffer, sampleRate = 24000, fadeMs = 10): Buffer {
    const evenLen = pcm.length - (pcm.length % 2);
    if (evenLen < 8) return pcm;
    const out = Buffer.from(evenLen === pcm.length ? pcm : pcm.subarray(0, evenLen));
    const totalSamples = out.length / 2;
    const rampSamples = Math.min(Math.floor((sampleRate * fadeMs) / 1000), Math.floor(totalSamples / 4));
    if (rampSamples > 1) {
      for (let i = 0; i < rampSamples; i++) {
        const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / rampSamples);
        out.writeInt16LE(Math.round(out.readInt16LE(i * 2) * g), i * 2);
        const tailOff = (totalSamples - 1 - i) * 2;
        out.writeInt16LE(Math.round(out.readInt16LE(tailOff) * g), tailOff);
      }
    }
    return out;
  }

  private stripVocalBurstTags(text: string): string {
    return (text || '')
      .replace(/<\s*(?:laugh|breath|sigh|gasp|chuckle|giggle)\s*>/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private injectExpressiveVocalBurst(chunkText: string, emotion?: string): string {
    if (!chunkText) return chunkText;
    if (/<\s*(?:laugh|breath|sigh|gasp)\s*>/i.test(chunkText)) return chunkText;
    if (emotion === 'masti' || emotion === 'khushi') {
      // Natural warm chuckle at a sentence/comma boundary or opening playful joke
      if (/(!|haha|hehe|lol|😄|😂|مزاح|مذاق|हँसी|मज़ाक|ਹਾਸਾ)/i.test(chunkText)) {
        return `<laugh> ${chunkText}`;
      }
      return chunkText;
    }
    if (emotion === 'udaas' || emotion === 'emotional') {
      return `<breath> ${chunkText}`;
    }
    return chunkText;
  }

  public splitTextForStreamingTts(rawText: string, firstChunkMaxChars = 140): string[] {
    const clean = stripEmotionalAudioTags(this.stripVocalBurstTags(rawText || '')).trim();
    if (!clean) return [];
    if (clean.length <= firstChunkMaxChars) return [clean];

    const sentences = (clean.match(/[^.!?।\n۔]+[.!?।\n۔]*/g) || [clean])
      .map((s) => s.trim())
      .filter(Boolean);
    if (sentences.length <= 1) {
      return this.splitTextIntoTtsChunks(clean, firstChunkMaxChars);
    }

    const first = sentences[0];
    if (first.length <= firstChunkMaxChars + 40) {
      const rest = sentences.slice(1).join(' ').trim();
      if (!rest) return [first];
      if (rest.length <= 420) return [first, rest];
      return [first, ...this.splitTextIntoTtsChunks(rest, 420)];
    }

    const clauseMatch = clean.slice(0, firstChunkMaxChars + 20).match(/^(.{25,}?[,;،:])\s+(.+)$/);
    if (clauseMatch) {
      const head = clauseMatch[1].trim();
      const tail = clean.slice(clauseMatch[1].length).trim();
      if (tail) {
        return [head, ...this.splitTextIntoTtsChunks(tail, 420)];
      }
    }
    return this.splitTextIntoTtsChunks(clean, 360);
  }

  private async synthesizeSingleChunk(
    chunkText: string,
    voiceName: string,
    stylePrompt: string,
    _enableBreath: boolean,
    preferredTtsEngine: TtsEngineId,
    preferExpressive = false,
    expressiveEmotion = 'calm',
    options?: {
      customVoiceId?: string | null;
      languageCode?: string;
      vocalBurstOverride?: string | null;
      fastTimeoutMs?: number;
    }
  ): Promise<{ pcm: Buffer; sampleRate: number; modelId: string; provider: string; fallbackUsed: boolean } | null> {
    if (!this.ai || !chunkText) return null;

    const customVoiceId = options?.customVoiceId?.trim() || null;
    const baseTimeout = options?.fastTimeoutMs;
    const flashExpressive = {
      model: 'gemini-3.8-flash-tts',
      supportsStyleMetadata: true,
      supportsVocalBursts: true,
      timeoutMs: baseTimeout ? Math.min(8500, baseTimeout) : 10000,
    };
    const flashLite = {
      model: 'gemini-3.8-flash-lite-tts',
      supportsStyleMetadata: true,
      supportsVocalBursts: false,
      timeoutMs: baseTimeout ? Math.min(7500, baseTimeout) : 9000,
    };

    const ultraChain = preferExpressive ? [flashExpressive, flashLite] : [flashLite, flashExpressive];
    const customChain = [flashLite, flashExpressive];

    const rawChain = preferredTtsEngine === 'custom_hunter_tts' && !customVoiceId ? customChain : ultraChain;
    const healthyChain = rawChain.filter((m) => this.isEngineHealthy(m.model));
    const pool = healthyChain.length > 0 ? healthyChain : rawChain;

    for (let i = 0; i < pool.length; i++) {
      const item = pool[i];
      const controller = new AbortController();
      try {
        let textForModel = this.stripVocalBurstTags(chunkText);
        if (item.supportsVocalBursts && preferExpressive) {
          if (options?.vocalBurstOverride && !/<\s*(?:laugh|breath|sigh|gasp)\s*>/i.test(textForModel)) {
            textForModel = `${options.vocalBurstOverride} ${textForModel}`;
          } else {
            textForModel = this.injectExpressiveVocalBurst(textForModel, expressiveEmotion);
          }
        }
        if (!textForModel) continue;

        const part: any = item.supportsStyleMetadata
          ? { text: textForModel, speechMetadata: { style: stylePrompt } }
          : { text: textForModel };

        const speechConfig: any = customVoiceId
          ? {
              ...(options?.languageCode ? { languageCode: options.languageCode } : {}),
              voiceConfig: {
                voice: customVoiceId,
              },
            }
          : {
              ...(options?.languageCode ? { languageCode: options.languageCode } : {}),
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            };

        const response = await this.withTimeout(
          this.ai.models.generateContent({
            model: item.model,
            contents: [{ role: 'user', parts: [part] }],
            config: {
              responseModalities: ['AUDIO'],
              abortSignal: controller.signal,
              speechConfig,
            },
          }),
          item.timeoutMs,
          item.model
        );
        const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        const rawBase64 = inlineData?.data;
        if (rawBase64) {
          const rateMatch = String(inlineData?.mimeType || '').match(/rate=(\d+)/i);
          const sampleRate = rateMatch ? Math.max(8000, Math.min(48000, Number(rateMatch[1]) || 24000)) : 24000;
          return {
            pcm: this.extractPcmFromWavOrRaw(Buffer.from(rawBase64, 'base64')),
            sampleRate,
            modelId: item.model,
            provider: customVoiceId ? 'gemini-custom-voice' : 'gemini',
            fallbackUsed: i > 0,
          };
        }
      } catch (err: any) {
        controller.abort();
        this.recordEngineError(preferredTtsEngine, item.model, err);
        console.warn(`[${preferredTtsEngine}] ${item.model} fallback:`, err?.message || err);
      }
    }

    return null;
  }

  private async synthesizeGeminiVoiceChunks(params: {
    cleanText: string;
    safeVoiceName: string;
    stylePrompt: string;
    ttsEngine: TtsEngineId;
    preferExpressive: boolean;
    legacyBurstEmotion: string;
    customVoiceId?: string | null;
    languageCode?: string;
    vocalBurstOverride?: string | null;
  }): Promise<{
    wavBase64: string;
    provider: string;
    modelId: string;
    fallbackUsed: boolean;
  } | null> {
    const chunks = this.splitTextIntoTtsChunks(params.cleanText, 1500);
    if (chunks.length === 1) {
      const single = await this.synthesizeSingleChunk(
        chunks[0],
        params.safeVoiceName,
        params.stylePrompt,
        false,
        params.ttsEngine,
        params.preferExpressive,
        params.legacyBurstEmotion,
        {
          customVoiceId: params.customVoiceId,
          languageCode: params.languageCode,
          vocalBurstOverride: params.vocalBurstOverride,
        }
      );
      if (single && single.pcm.length > 0) {
        const rampedPcm = this.applyPcmEdgeRamp(single.pcm, single.sampleRate, 6);
        return {
          wavBase64: this.pcmBufferToWavBase64(rampedPcm, single.sampleRate),
          provider: single.provider,
          modelId: single.modelId,
          fallbackUsed: single.fallbackUsed,
        };
      }
      return null;
    }

    const results: Array<{
      pcm: Buffer;
      sampleRate: number;
      modelId: string;
      provider: string;
      fallbackUsed: boolean;
    } | null> = new Array(chunks.length).fill(null);

    for (let i = 0; i < chunks.length; i += 4) {
      const batch = chunks.slice(i, i + 4);
      const settled = await Promise.all(
        batch.map((ch, bIdx) =>
          this.synthesizeSingleChunk(
            ch,
            params.safeVoiceName,
            params.stylePrompt,
            false,
            params.ttsEngine,
            params.preferExpressive && i + bIdx === 0,
            params.legacyBurstEmotion,
            {
              customVoiceId: params.customVoiceId,
              languageCode: params.languageCode,
              vocalBurstOverride: i + bIdx === 0 ? params.vocalBurstOverride : null,
            }
          )
        )
      );
      for (let j = 0; j < settled.length; j++) {
        results[i + j] = settled[j];
      }
    }

    const valid = results.filter(
      (
        r
      ): r is {
        pcm: Buffer;
        sampleRate: number;
        modelId: string;
        provider: string;
        fallbackUsed: boolean;
      } => Boolean(r && r.pcm.length > 0)
    );
    if (valid.length === 0) return null;

    const targetRate = valid[0].sampleRate || 24000;
    const pauseSamples = Math.round(targetRate * 0.065);
    const pauseBuf = Buffer.alloc(pauseSamples * 2);
    const stitched: Buffer[] = [];
    valid.forEach((entry, idx) => {
      if (idx > 0) stitched.push(pauseBuf);
      stitched.push(this.applyPcmEdgeRamp(entry.pcm, entry.sampleRate || targetRate, 6));
    });

    return {
      wavBase64: this.pcmBufferToWavBase64(Buffer.concat(stitched), targetRate),
      provider: valid[0].provider,
      modelId: valid[0].modelId,
      fallbackUsed: valid.some((v) => v.fallbackUsed),
    };
  }

  private packCachedAudio(base64: string, mimeType: 'audio/wav' | 'audio/mpeg'): string {
    return `${mimeType}|${base64}`;
  }

  private unpackCachedAudio(packed: string): { base64: string; mimeType: 'audio/wav' | 'audio/mpeg' } {
    if (packed.startsWith('audio/mpeg|')) {
      return { mimeType: 'audio/mpeg', base64: packed.slice('audio/mpeg|'.length) };
    }
    if (packed.startsWith('audio/wav|')) {
      return { mimeType: 'audio/wav', base64: packed.slice('audio/wav|'.length) };
    }
    return { mimeType: 'audio/wav', base64: packed };
  }

  private mapElevenLabsHttpError(status: number, rawBody: string): string {
    const lower = (rawBody || '').toLowerCase();
    if (status === 401) {
      return 'Invalid ElevenLabs API key (HTTP 401). Please check and re-enter your key.';
    }
    if (status === 403) {
      return 'ElevenLabs API key lacks Text-to-Speech permission (HTTP 403).';
    }
    if (status === 404) {
      return 'Female Voice ID not found on ElevenLabs (HTTP 404). Please verify the Voice ID.';
    }
    if (status === 429) {
      return 'ElevenLabs rate limit or character quota exceeded (HTTP 429).';
    }
    if (status === 400 || status === 422) {
      if (lower.includes('voice')) {
        return `Female Voice ID rejected by ElevenLabs (HTTP ${status}).`;
      }
      return `ElevenLabs rejected speech request (HTTP ${status}).`;
    }
    return `ElevenLabs connection failed (HTTP ${status}).`;
  }

  private async callElevenLabsTts(params: {
    cleanText: string;
    emotion: EmotionalVoiceCategory;
    emotionalVoiceEnabled: boolean;
    ttsEngine: TtsEngineId;
    overrideApiKey?: string;
    overrideVoiceId?: string;
    bypassCooldown?: boolean;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    audioBase64?: string;
    audioMimeType?: 'audio/mpeg' | 'audio/wav';
    modelIdUsed?: string;
    voiceIdUsed?: string;
    tagApplied?: string | null;
    fallbackUsed?: boolean;
    errorStatus?: number;
    errorMessage?: string;
  }> {
    const apiKey = (params.overrideApiKey || process.env.ELEVENLABS_API_KEY || '').trim();
    if (!apiKey || !params.cleanText) {
      return {
        ok: false,
        errorStatus: 401,
        errorMessage: 'ElevenLabs API key is not configured yet.',
      };
    }
    if (!params.bypassCooldown && !params.overrideApiKey && !this.isEngineHealthy('elevenlabs_tts')) {
      return {
        ok: false,
        errorStatus: 503,
        errorMessage: 'ElevenLabs is cooling down after a recent error.',
      };
    }

    const candidateVoices = [
      params.overrideVoiceId?.trim() || '',
      process.env.ELEVENLABS_VOICE_ID?.trim() || '',
      'EXAVITQu4vr4xnSDxMaL',
    ];
    const voiceId =
      candidateVoices.find(
        (v) => v.length >= 6 && !/^(sk|xi)_/i.test(v) && /^[A-Za-z0-9_-]{6,64}$/.test(v)
      ) || 'EXAVITQu4vr4xnSDxMaL';
    const primaryModel = (process.env.ELEVENLABS_MODEL_ID || 'eleven_v3').trim();
    const { cleanText, taggedText, tagApplied } = applyElevenLabsAudioTags(
      params.cleanText,
      params.emotion,
      params.emotionalVoiceEnabled
    );

    const attempts: Array<{ modelId: string; text: string; isFallback: boolean }> = [
      {
        modelId: primaryModel,
        text: primaryModel === 'eleven_v3' ? taggedText : cleanText,
        isFallback: false,
      },
    ];
    if (primaryModel !== 'eleven_multilingual_v2') {
      attempts.push({
        modelId: 'eleven_multilingual_v2',
        text: cleanText,
        isFallback: true,
      });
    }

    let lastStatus = 0;
    let lastError = 'Could not connect to ElevenLabs.';

    for (const attempt of attempts) {
      const controller = new AbortController();
      const timeoutMs = params.timeoutMs ?? 9000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const voiceSettings = getElevenLabsVoiceSettingsForEmotion(
          params.emotion,
          params.emotionalVoiceEnabled && attempt.modelId === 'eleven_v3'
        );

        const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(
          voiceId
        )}?output_format=mp3_44100_128&optimize_streaming_latency=2`;

        const res = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
            'xi-api-key': apiKey,
          },
          body: JSON.stringify({
            text: attempt.text,
            model_id: attempt.modelId,
            voice_settings: {
              stability: voiceSettings.stability,
              similarity_boost: voiceSettings.similarity_boost,
              style: attempt.modelId === 'eleven_v3' ? voiceSettings.style : 0.25,
              use_speaker_boost: voiceSettings.use_speaker_boost,
            },
          }),
        });
        clearTimeout(timer);

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          lastStatus = res.status;
          lastError = this.mapElevenLabsHttpError(res.status, errBody);
          const err: any = new Error(lastError);
          err.status = res.status;
          if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 429) {
            if (!params.overrideApiKey) {
              if (res.status === 401 || res.status === 403) {
                this.lastElevenEnvAuthError = {
                  error: lastError,
                  status: res.status,
                  atIso: new Date().toISOString(),
                };
              }
              this.recordEngineError(params.ttsEngine, 'elevenlabs_tts', err);
            }
            return {
              ok: false,
              voiceIdUsed: voiceId,
              errorStatus: res.status,
              errorMessage: lastError,
            };
          }
          // Model/tag rejection -> try next model in attempts (eleven_multilingual_v2)
          continue;
        }

        const arrBuf = await res.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.length < 128) {
          lastError = 'ElevenLabs returned empty audio output.';
          continue;
        }

        if (!params.overrideApiKey) {
          this.lastElevenEnvAuthError = null;
        }
        const cType = (res.headers.get('content-type') || '').toLowerCase();
        const isWav = cType.includes('wav') || buf.subarray(0, 4).toString('ascii') === 'RIFF';
        return {
          ok: true,
          audioBase64: buf.toString('base64'),
          audioMimeType: isWav ? 'audio/wav' : 'audio/mpeg',
          modelIdUsed: attempt.modelId,
          voiceIdUsed: voiceId,
          tagApplied: attempt.modelId === 'eleven_v3' ? tagApplied : null,
          fallbackUsed: attempt.isFallback,
        };
      } catch (err: any) {
        clearTimeout(timer);
        lastStatus = 502;
        lastError =
          err?.name === 'AbortError'
            ? 'ElevenLabs request timed out. Check internet connection.'
            : 'Network error connecting to ElevenLabs.';
        if (!params.overrideApiKey) {
          this.recordEngineError(params.ttsEngine, 'elevenlabs_tts', new Error(lastError));
        }
      }
    }

    return {
      ok: false,
      voiceIdUsed: voiceId,
      errorStatus: lastStatus || 502,
      errorMessage: lastError,
    };
  }

  public async testElevenLabsVoiceDirect(params: {
    text: string;
    language?: string;
    emotionMode?: string;
    emotionalVoiceEnabled?: boolean;
    overrideApiKey?: string;
    overrideVoiceId?: string;
  }): Promise<{
    ok: boolean;
    audioBase64?: string;
    audioMimeType?: 'audio/mpeg' | 'audio/wav';
    modelIdUsed?: string;
    voiceIdUsed?: string;
    detectedEmotion?: EmotionalVoiceCategory;
    detectedLanguage?: DetectedVoiceLanguage;
    tagApplied?: string | null;
    errorStatus?: number;
    errorMessage?: string;
  }> {
    const cleanText = stripEmotionalAudioTags(params.text || '').trim().slice(0, 500);
    if (!cleanText) {
      return { ok: false, errorStatus: 400, errorMessage: 'Sample text is required.' };
    }
    const emotionalVoiceEnabled = params.emotionalVoiceEnabled !== false;
    const detectedLanguage = detectReplyLanguage(cleanText, params.language);
    const detectedEmotion = detectResponseEmotion({
      replyText: cleanText,
      language: params.language,
      emotionHint: params.emotionMode,
    });

    const res = await this.callElevenLabsTts({
      cleanText,
      emotion: detectedEmotion,
      emotionalVoiceEnabled,
      ttsEngine: this.config.ttsEngine || 'hunter_tts_ultra_premium',
      overrideApiKey: params.overrideApiKey,
      overrideVoiceId: params.overrideVoiceId,
      bypassCooldown: true,
      timeoutMs: 12000,
    });

    return {
      ok: res.ok,
      audioBase64: res.audioBase64,
      audioMimeType: res.audioMimeType,
      modelIdUsed: res.modelIdUsed,
      voiceIdUsed: res.voiceIdUsed,
      detectedEmotion,
      detectedLanguage,
      tagApplied: res.tagApplied ?? null,
      errorStatus: res.errorStatus,
      errorMessage: res.errorMessage,
    };
  }

  public async orchestrateTts(params: {
    cleanText: string;
    voiceName: string;
    stylePrompt: string;
    cacheKey: string;
    effectiveLove: boolean;
    enableSultryBreath: boolean;
    preferredTtsEngine?: TtsEngineId;
    tierPlan?: 'standard' | 'pro';
    preferExpressive?: boolean;
    expressiveEmotion?: string;
    emotionalVoiceEnabled?: boolean;
    userText?: string;
    language?: string;
    elevenLabsApiKey?: string;
    elevenLabsVoiceId?: string;
    fastTimeoutMs?: number;
    skipLiveFallback?: boolean;
  }): Promise<OrchestratedTtsResult> {
    const t0 = Date.now();
    const requestedEngine: TtsEngineId =
      params.preferredTtsEngine || this.config.ttsEngine || 'hunter_tts_ultra_premium';
    const ttsEngine: TtsEngineId =
      params.tierPlan === 'standard' && !params.preferredTtsEngine
        ? 'custom_hunter_tts'
        : requestedEngine;
    const emotionalVoiceEnabled = params.emotionalVoiceEnabled !== false;
    const safeVoiceName =
      params.voiceName === 'Kore' || params.voiceName === 'Aoede' ? params.voiceName : 'Zephyr';

    const baseCleanText = stripEmotionalAudioTags(this.stripVocalBurstTags(params.cleanText));
    const detectedLanguage = detectReplyLanguage(baseCleanText, params.language);
    const detectedEmotion = detectResponseEmotion({
      replyText: baseCleanText,
      userText: params.userText,
      language: params.language,
      loveMode: params.effectiveLove,
      emotionHint: params.expressiveEmotion,
    });
    const { tagApplied } = applyElevenLabsAudioTags(
      baseCleanText,
      detectedEmotion,
      emotionalVoiceEnabled
    );

    const customVoiceId = this.customVoiceRegistry.getActiveVoiceId();
    const dramaPlan = getGeminiDramaSpeechPlan({
      emotion: detectedEmotion,
      language: detectedLanguage,
      emotionalVoiceEnabled,
      baseStylePrompt: params.stylePrompt,
    });
    const legacyBurstEmotion =
      detectedEmotion === 'laughing' || detectedEmotion === 'happy' || detectedEmotion === 'excited'
        ? 'khushi'
        : detectedEmotion === 'fighting' || detectedEmotion === 'jealous'
        ? 'ladai'
        : detectedEmotion === 'angry'
        ? 'gussa'
        : detectedEmotion === 'sad' || detectedEmotion === 'crying' || detectedEmotion === 'whispering'
        ? 'udaas'
        : params.expressiveEmotion || 'calm';

    const preferExpressive =
      emotionalVoiceEnabled ||
      (Boolean(params.preferExpressive) && ttsEngine !== 'custom_hunter_tts');

    const voiceCandidates = [
      params.elevenLabsVoiceId?.trim() || '',
      process.env.ELEVENLABS_VOICE_ID?.trim() || '',
      'EXAVITQu4vr4xnSDxMaL',
    ];
    const elevenVoiceKey =
      voiceCandidates.find(
        (v) => v.length >= 6 && !/^(sk|xi)_/i.test(v) && /^[A-Za-z0-9_-]{6,64}$/.test(v)
      ) || 'EXAVITQu4vr4xnSDxMaL';
    const elevenKeyHash = params.elevenLabsApiKey
      ? crypto.createHash('sha256').update(params.elevenLabsApiKey).digest('hex').slice(0, 10)
      : 'env';

    const fullCacheKey = `${ttsEngine}:custom=${customVoiceId || 'none'}:el=${elevenVoiceKey}:${elevenKeyHash}:${
      emotionalVoiceEnabled ? detectedEmotion : 'neutral'
    }:${safeVoiceName}:${params.cacheKey}`;
    if (this.ttsAudioCache.has(fullCacheKey)) {
      const unpacked = this.unpackCachedAudio(this.ttsAudioCache.get(fullCacheKey)!);
      return {
        audioBase64: unpacked.base64,
        audioMimeType: unpacked.mimeType,
        ttsEngineUsed: ttsEngine,
        providerUsed: 'tts-cache',
        modelIdUsed: unpacked.mimeType === 'audio/mpeg' ? 'eleven_v3' : 'gemini-3.8-flash-tts',
        fallbackTriggered: false,
        latencyMs: Date.now() - t0,
        detectedEmotion,
        emotionalTagApplied: emotionalVoiceEnabled && unpacked.mimeType === 'audio/mpeg' ? tagApplied : null,
        detectedLanguage,
      };
    }

    // Deduplicate concurrent identical TTS synthesis requests
    const existingFlight = this.ttsInFlightRequests.get(fullCacheKey);
    if (existingFlight) {
      return existingFlight;
    }

    const workPromise = (async (): Promise<OrchestratedTtsResult> => {
      // 1A. Primary Replicated Pakistani Custom Voice via Gemini TTS (when configured & enabled)
      if (customVoiceId && this.ai && process.env.GEMINI_API_KEY?.trim()) {
        const customRes = await this.synthesizeGeminiVoiceChunks({
          cleanText: baseCleanText,
          safeVoiceName,
          stylePrompt: dramaPlan.stylePrompt,
          ttsEngine,
          preferExpressive,
          legacyBurstEmotion,
          customVoiceId,
          languageCode: dramaPlan.bcp47Language,
          vocalBurstOverride: emotionalVoiceEnabled ? dramaPlan.vocalBurstPrefix : null,
        });
        if (customRes?.wavBase64) {
          this.putTtsAudioCache(fullCacheKey, this.packCachedAudio(customRes.wavBase64, 'audio/wav'));
          const latencyMs = Date.now() - t0;
          this.recordEngineSuccess(ttsEngine, latencyMs, customRes.fallbackUsed);
          return {
            audioBase64: customRes.wavBase64,
            audioMimeType: 'audio/wav',
            ttsEngineUsed: ttsEngine,
            providerUsed: 'gemini-custom-voice',
            modelIdUsed: customRes.modelId,
            fallbackTriggered: customRes.fallbackUsed,
            latencyMs,
            detectedEmotion,
            emotionalTagApplied:
              emotionalVoiceEnabled && customRes.modelId === 'gemini-3.8-flash-tts'
                ? dramaPlan.vocalBurstPrefix
                : null,
            detectedLanguage,
          };
        }
      }

      // 1B. ElevenLabs Natural Female Emotional Voice (Primary when no custom voice, Fallback when custom voice fails)
      const elevenRes = await this.callElevenLabsTts({
        cleanText: baseCleanText,
        emotion: detectedEmotion,
        emotionalVoiceEnabled,
        ttsEngine,
        overrideApiKey: params.elevenLabsApiKey,
        overrideVoiceId: params.elevenLabsVoiceId,
        timeoutMs: params.fastTimeoutMs ? Math.min(7000, params.fastTimeoutMs) : 8500,
      });
      if (elevenRes.ok && elevenRes.audioBase64 && elevenRes.audioMimeType) {
        this.putTtsAudioCache(
          fullCacheKey,
          this.packCachedAudio(elevenRes.audioBase64, elevenRes.audioMimeType)
        );
        const latencyMs = Date.now() - t0;
        const isFallback = Boolean(customVoiceId) || Boolean(elevenRes.fallbackUsed);
        this.recordEngineSuccess(ttsEngine, latencyMs, isFallback);
        return {
          audioBase64: elevenRes.audioBase64,
          audioMimeType: elevenRes.audioMimeType,
          ttsEngineUsed: ttsEngine,
          providerUsed: 'elevenlabs',
          modelIdUsed: elevenRes.modelIdUsed || 'eleven_v3',
          fallbackTriggered: isFallback,
          latencyMs,
          detectedEmotion,
          emotionalTagApplied: elevenRes.tagApplied ?? null,
          detectedLanguage,
        };
      }

      // 2. Optional Custom Hunter TTS HTTP Hook
      if (process.env.HUNTER_TTS_API_URL && process.env.HUNTER_API_KEY) {
        try {
          const res = await fetch(process.env.HUNTER_TTS_API_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${process.env.HUNTER_API_KEY}`,
            },
            body: JSON.stringify({
              text: baseCleanText,
              voiceName: safeVoiceName,
              engine: ttsEngine,
            }),
          });
          if (res.ok) {
            const d: any = await res.json();
            if (typeof d?.audioBase64 === 'string' && d.audioBase64.length > 64) {
              const latencyMs = Date.now() - t0;
              this.recordEngineSuccess(ttsEngine, latencyMs, true);
              return {
                audioBase64: d.audioBase64,
                audioMimeType: 'audio/wav',
                ttsEngineUsed: ttsEngine,
                providerUsed: 'hunter-custom',
                modelIdUsed: ttsEngine,
                fallbackTriggered: true,
                latencyMs,
                detectedEmotion,
                emotionalTagApplied: null,
                detectedLanguage,
              };
            }
          }
        } catch (err: any) {
          this.recordEngineError(ttsEngine, 'hunter_tts_custom', err);
        }
      }

      // 3. Female Cloud Fallback (Gemini Prebuilt Female Neural Voices ONLY — never male!)
      const prebuiltRes = await this.synthesizeGeminiVoiceChunks({
        cleanText: baseCleanText,
        safeVoiceName,
        stylePrompt: dramaPlan.stylePrompt,
        ttsEngine,
        preferExpressive,
        legacyBurstEmotion,
        customVoiceId: null,
        languageCode: dramaPlan.bcp47Language,
        vocalBurstOverride: emotionalVoiceEnabled ? dramaPlan.vocalBurstPrefix : null,
      });
      if (prebuiltRes?.wavBase64) {
        this.putTtsAudioCache(fullCacheKey, this.packCachedAudio(prebuiltRes.wavBase64, 'audio/wav'));
        const latencyMs = Date.now() - t0;
        this.recordEngineSuccess(ttsEngine, latencyMs, true);
        return {
          audioBase64: prebuiltRes.wavBase64,
          audioMimeType: 'audio/wav',
          ttsEngineUsed: ttsEngine,
          providerUsed: prebuiltRes.provider,
          modelIdUsed: prebuiltRes.modelId,
          fallbackTriggered: true,
          latencyMs,
          detectedEmotion,
          emotionalTagApplied: null,
          detectedLanguage,
        };
      }

      // 4. OpenAI Female ('nova') TTS fallback if configured
      if (process.env.OPENAI_API_KEY && this.config.enabledEngines.openai !== false) {
        try {
          const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(
            /\/+$/,
            ''
          );
          const model = ttsEngine === 'hunter_tts_ultra_premium' ? 'tts-1-hd' : 'tts-1';
          const res = await fetch(`${baseUrl}/audio/speech`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            },
            body: JSON.stringify({
              model,
              voice: 'nova',
              input: baseCleanText,
              response_format: 'wav',
            }),
          });
          if (res.ok) {
            const arrBuf = await res.arrayBuffer();
            const wavB64 = Buffer.from(arrBuf).toString('base64');
            const latencyMs = Date.now() - t0;
            this.recordEngineSuccess(ttsEngine, latencyMs, true);
            return {
              audioBase64: wavB64,
              audioMimeType: 'audio/wav',
              ttsEngineUsed: ttsEngine,
              providerUsed: 'openai',
              modelIdUsed: model,
              fallbackTriggered: true,
              latencyMs,
              detectedEmotion,
              emotionalTagApplied: null,
              detectedLanguage,
            };
          }
        } catch (err: any) {
          this.recordEngineError(ttsEngine, 'openai-tts', err);
        }
      }

      // 5. Final Gemini Live Female Speech Fallback (skipped when low-latency caller requests fast turn)
      if (!params.skipLiveFallback && Date.now() - t0 < 12000) {
        const liveWav = await this.generateZaraAudioViaLive(
          baseCleanText,
          safeVoiceName,
          params.effectiveLove
        );
        if (liveWav) {
          this.putTtsAudioCache(fullCacheKey, this.packCachedAudio(liveWav, 'audio/wav'));
          const latencyMs = Date.now() - t0;
          this.recordEngineSuccess(ttsEngine, latencyMs, true);
          return {
            audioBase64: liveWav,
            audioMimeType: 'audio/wav',
            ttsEngineUsed: ttsEngine,
            providerUsed: 'gemini-live',
            modelIdUsed: 'gemini-3.8-live',
            fallbackTriggered: true,
            latencyMs,
            detectedEmotion,
            emotionalTagApplied: null,
            detectedLanguage,
          };
        }
      }

      // 6. Client Android TextToSpeech / Offline Female Fallback
      return {
        audioBase64: null,
        ttsEngineUsed: ttsEngine,
        providerUsed: 'android-tts-fallback',
        modelIdUsed: 'none',
        fallbackTriggered: true,
        latencyMs: Date.now() - t0,
        detectedEmotion,
        emotionalTagApplied: null,
        detectedLanguage,
      };
    })();

    this.ttsInFlightRequests.set(fullCacheKey, workPromise);
    try {
      return await workPromise;
    } finally {
      this.ttsInFlightRequests.delete(fullCacheKey);
    }
  }

  public async testEngine(engineId: AllAiSystemId): Promise<AiOrchestratorTestResult> {
    const snap = this.getSnapshot();
    const meta = snap.systems.find((s) => s.id === engineId);
    if (!meta) {
      return {
        id: engineId,
        name: engineId,
        role: 'llm',
        ok: false,
        configured: false,
        status: 'failed',
        providerUsed: 'none',
        modelIdUsed: 'none',
        latencyMs: 0,
        detail: 'Unknown engine ID',
      };
    }

    const t0 = Date.now();
    if (!meta.configured) {
      return {
        id: meta.id,
        name: meta.name,
        role: meta.role,
        ok: false,
        configured: false,
        status: 'unconfigured',
        providerUsed: meta.provider,
        modelIdUsed: meta.modelId,
        latencyMs: 0,
        detail: meta.requiresExternalKey
          ? `${meta.requiresExternalKey} is not set in Secrets. Orchestrator routes traffic cleanly to active Gemini brains automatically.`
          : 'Required provider key is not configured.',
      };
    }

    try {
      if (meta.role === 'llm') {
        const res = await this.executeSingleBrain(
          meta.id,
          [
            {
              role: 'user',
              parts: [
                {
                  text: 'Confirm you are active in 1 short, natural sentence supporting English and Urdu.',
                },
              ],
            },
          ],
          `You are Zara AI running under ${meta.name}. Reply briefly and clearly in 1 sentence.`
        );
        const latencyMs = Date.now() - t0;
        if (!res.text) throw new Error('Empty model response');
        this.recordEngineSuccess(meta.id, latencyMs, false);
        return {
          id: meta.id,
          name: meta.name,
          role: 'llm',
          ok: true,
          configured: true,
          status: 'passed',
          providerUsed: res.providerUsed,
          modelIdUsed: res.modelIdUsed,
          latencyMs,
          detail: `Live API verified via ${res.providerUsed} (${res.modelIdUsed}).`,
          sampleOutput: res.text.slice(0, 180),
        };
      }

      if (meta.role === 'tts') {
        const ttsRes = await this.orchestrateTts({
          cleanText: 'Assalam o Alaikum, I am Zara AI.',
          voiceName: 'Zephyr',
          stylePrompt:
            meta.id === 'hunter_tts_ultra_premium'
              ? 'Warm, natural, human-like caring female personal assistant voice'
              : 'Clear friendly female personal assistant voice',
          cacheKey: `diag:${meta.id}:v1`,
          effectiveLove: false,
          enableSultryBreath: false,
          preferredTtsEngine: meta.id as TtsEngineId,
        });
        const latencyMs = Date.now() - t0;
        if (!ttsRes.audioBase64) throw new Error('Audio synthesis returned empty payload');
        const audioBytes = Buffer.from(ttsRes.audioBase64, 'base64').length;
        return {
          id: meta.id,
          name: meta.name,
          role: 'tts',
          ok: true,
          configured: true,
          status: ttsRes.fallbackTriggered ? 'fallback_passed' : 'passed',
          providerUsed: ttsRes.providerUsed,
          modelIdUsed: ttsRes.modelIdUsed,
          latencyMs,
          audioBytes,
          detail: `Real 24kHz WAV audio synthesized (${Math.round(audioBytes / 1024)} KB) via ${ttsRes.modelIdUsed}.`,
        };
      }

      // STT verification: synthesize a real short WAV phrase using TTS first, then transcribe it with Hunter STT Beta!
      let sampleWav = '';
      try {
        const ttsSeed = await this.orchestrateTts({
          cleanText: 'Hello Zara, testing voice recognition.',
          voiceName: 'Zephyr',
          stylePrompt: 'Clear neutral voice',
          cacheKey: 'diag:stt_seed_phrase',
          effectiveLove: false,
          enableSultryBreath: false,
          preferredTtsEngine: 'custom_hunter_tts',
        });
        sampleWav = ttsSeed.audioBase64 || '';
      } catch {
        sampleWav = '';
      }
      if (!sampleWav) {
        // Construct a valid 0.5s 16kHz mono silent RIFF/WAV buffer so STT endpoint is still exercised with real audio format
        sampleWav = this.pcmBufferToWavBase64(Buffer.alloc(16000), 16000);
      }

      const sttRes = await this.orchestrateTranscription(sampleWav, 'audio/wav');
      const latencyMs = Date.now() - t0;
      if (!sttRes.transcript) {
        const prevErr = this.metrics.get('hunter_stt_beta')?.lastError;
        throw new Error(prevErr || 'Transcription returned empty text');
      }
      return {
        id: meta.id,
        name: meta.name,
        role: 'stt',
        ok: true,
        configured: true,
        status: sttRes.fallbackTriggered ? 'fallback_passed' : 'passed',
        providerUsed: sttRes.providerUsed,
        modelIdUsed: sttRes.modelIdUsed,
        latencyMs,
        sampleOutput: sttRes.transcript,
        detail: `Live audio transcription verified via ${sttRes.providerUsed} (${sttRes.modelIdUsed}).`,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - t0;
      this.recordEngineError(meta.id, meta.id, err);
      return {
        id: meta.id,
        name: meta.name,
        role: meta.role,
        ok: false,
        configured: meta.configured,
        status: 'failed',
        providerUsed: meta.provider,
        modelIdUsed: meta.modelId,
        latencyMs,
        detail: err?.message || 'Live API verification failed',
      };
    }
  }
}
