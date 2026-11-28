import fs from 'fs';
import path from 'path';
import type { CustomVoiceStatus } from '../types.ts';

export interface PersistedCustomVoiceRecord {
  voiceId: string;
  enabled: boolean;
  displayName: string;
  languageCode: string;
  source: 'replicated' | 'manual';
  createdAtIso: string;
  expireTime?: string;
}

const VALID_CUSTOM_VOICE_ID_REGEX = /^(?:voice|voicekey)_[A-Za-z0-9._-]{6,1024}$/;

export function isValidGeminiCustomVoiceId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return VALID_CUSTOM_VOICE_ID_REGEX.test(trimmed);
}

export function maskCustomVoiceIdPreview(voiceId: string | null | undefined): string | null {
  const clean = (voiceId || '').trim();
  if (!clean) return null;
  if (clean.length <= 18) return clean;
  return `${clean.slice(0, 12)}...${clean.slice(-4)}`;
}

export class CustomVoiceRegistry {
  private filePath: string;
  private cachedRecord: PersistedCustomVoiceRecord | null = null;

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, '.zara-custom-voice.json');
    this.cachedRecord = this.readFromDisk();
  }

  private readFromDisk(): PersistedCustomVoiceRecord | null {
    try {
      if (!fs.existsSync(this.filePath)) return null;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      const voiceId = typeof raw.voiceId === 'string' ? raw.voiceId.trim() : '';
      if (voiceId && !isValidGeminiCustomVoiceId(voiceId)) return null;
      return {
        voiceId,
        enabled: raw.enabled !== false,
        displayName:
          typeof raw.displayName === 'string' && raw.displayName.trim()
            ? raw.displayName.trim().slice(0, 80)
            : 'Zara Pakistani Female Voice',
        languageCode:
          typeof raw.languageCode === 'string' && raw.languageCode.trim()
            ? raw.languageCode.trim().slice(0, 16)
            : 'ur-PK',
        source: raw.source === 'replicated' ? 'replicated' : 'manual',
        createdAtIso:
          typeof raw.createdAtIso === 'string' && raw.createdAtIso
            ? raw.createdAtIso
            : new Date().toISOString(),
        expireTime: typeof raw.expireTime === 'string' ? raw.expireTime : undefined,
      };
    } catch {
      return null;
    }
  }

  private writeToDisk(record: PersistedCustomVoiceRecord | null): void {
    this.cachedRecord = record;
    try {
      if (!record) {
        if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
        return;
      }
      fs.writeFileSync(this.filePath, JSON.stringify(record, null, 2), 'utf8');
    } catch {
      // Ignore write failures in read-only filesystems; in-memory state remains active
    }
  }

  public getActiveVoiceId(): string | null {
    const envVoiceId = (process.env.GEMINI_CUSTOM_VOICE_ID || '').trim();
    const rec = this.cachedRecord;

    if (rec && rec.voiceId && isValidGeminiCustomVoiceId(rec.voiceId)) {
      return rec.enabled ? rec.voiceId : null;
    }

    if (envVoiceId && isValidGeminiCustomVoiceId(envVoiceId)) {
      if (rec && rec.enabled === false) {
        return null;
      }
      return envVoiceId;
    }

    return null;
  }

  public getPublicStatus(): CustomVoiceStatus {
    const envVoiceId = (process.env.GEMINI_CUSTOM_VOICE_ID || '').trim();
    const rec = this.cachedRecord;

    if (rec && rec.voiceId && isValidGeminiCustomVoiceId(rec.voiceId)) {
      return {
        configured: true,
        enabled: rec.enabled,
        voiceIdPreview: maskCustomVoiceIdPreview(rec.voiceId),
        displayName: rec.displayName,
        languageCode: rec.languageCode,
        source: rec.source,
        createdAtIso: rec.createdAtIso,
        expireTime: rec.expireTime,
      };
    }

    if (envVoiceId && isValidGeminiCustomVoiceId(envVoiceId)) {
      return {
        configured: true,
        enabled: rec ? rec.enabled : true,
        voiceIdPreview: maskCustomVoiceIdPreview(envVoiceId),
        displayName: 'Zara Pakistani Female Voice',
        languageCode: 'ur-PK',
        source: 'env',
      };
    }

    return {
      configured: false,
      enabled: false,
      voiceIdPreview: null,
      displayName: 'Zara Pakistani Female Voice',
      languageCode: 'ur-PK',
      source: 'none',
    };
  }

  public saveCustomVoice(params: {
    voiceId: string;
    displayName?: string;
    languageCode?: string;
    source: 'replicated' | 'manual';
    expireTime?: string;
    enabled?: boolean;
  }): CustomVoiceStatus {
    const trimmed = params.voiceId.trim();
    if (!isValidGeminiCustomVoiceId(trimmed)) {
      throw new Error('Invalid Gemini custom voice ID format (expected voice_... or voicekey_...).');
    }

    const record: PersistedCustomVoiceRecord = {
      voiceId: trimmed,
      enabled: params.enabled !== false,
      displayName: (params.displayName || '').trim().slice(0, 80) || 'Zara Pakistani Female Voice',
      languageCode: (params.languageCode || '').trim().slice(0, 16) || 'ur-PK',
      source: params.source,
      createdAtIso: new Date().toISOString(),
      expireTime: params.expireTime,
    };
    this.writeToDisk(record);
    return this.getPublicStatus();
  }

  public setEnabled(enabled: boolean): CustomVoiceStatus {
    const envVoiceId = (process.env.GEMINI_CUSTOM_VOICE_ID || '').trim();
    if (this.cachedRecord) {
      this.writeToDisk({ ...this.cachedRecord, enabled });
      return this.getPublicStatus();
    }
    if (envVoiceId && isValidGeminiCustomVoiceId(envVoiceId)) {
      this.writeToDisk({
        voiceId: '',
        enabled,
        displayName: 'Zara Pakistani Female Voice',
        languageCode: 'ur-PK',
        source: 'manual',
        createdAtIso: new Date().toISOString(),
      });
    }
    return this.getPublicStatus();
  }

  public clearCustomVoice(): CustomVoiceStatus {
    this.writeToDisk(null);
    return this.getPublicStatus();
  }
}
