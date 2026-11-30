import {
  AlarmScheduleItem,
  Language,
  MemoryItem,
  SettingsTabId,
} from '../types';
import { format24To12Hour, getMobileClockSnapshot } from './scheduleAndMemoryService';

// ======================== NETWORK ONLINE / OFFLINE MONITOR ========================

const networkListeners = new Set<(online: boolean) => void>();
let networkHookInitialized = false;

function ensureNetworkHooks() {
  if (networkHookInitialized || typeof window === 'undefined') return;
  networkHookInitialized = true;
  const emit = () => {
    const online = isAppOnline();
    networkListeners.forEach((cb) => {
      try {
        cb(online);
      } catch {}
    });
  };
  window.addEventListener('online', emit);
  window.addEventListener('offline', emit);
}

export function isAppOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

export function subscribeNetworkStatus(cb: (online: boolean) => void): () => void {
  ensureNetworkHooks();
  networkListeners.add(cb);
  cb(isAppOnline());
  return () => {
    networkListeners.delete(cb);
  };
}

// ======================== MOBILE HARDWARE LED FLASHLIGHT / TORCH ========================

let torchStream: MediaStream | null = null;
let torchTrack: MediaStreamTrack | null = null;
let flashlightActive = false;
const torchListeners = new Set<(active: boolean) => void>();

function notifyTorchListeners() {
  torchListeners.forEach((cb) => {
    try {
      cb(flashlightActive);
    } catch {}
  });
}

export function getFlashlightState(): boolean {
  return flashlightActive;
}

export function subscribeFlashlightState(cb: (active: boolean) => void): () => void {
  torchListeners.add(cb);
  cb(flashlightActive);
  return () => {
    torchListeners.delete(cb);
  };
}

export function detectFlashlightCommand(
  text: string
): { action: 'on' | 'off' | 'toggle' } | null {
  if (!text) return null;
  const lower = text.toLowerCase().trim();
  const mentionsTorch =
    /\b(flashlight|flash\s*light|torch|led\s*light)\b/i.test(lower) ||
    /(ٹارچ|فلیش\s*لائٹ|موبائل\s*لائٹ|टॉर्च|फ्लैशलाइट|फ्लैश\s*लाइट|मोबाइल\s*लाइट)/i.test(lower);
  if (!mentionsTorch) return null;

  if (
    /\b(off|close|stop|band|bujha)\b/i.test(lower) ||
    /(بند|آف|بجھا|बंद|ऑफ|बुझा)/i.test(lower)
  ) {
    return { action: 'off' };
  }
  if (
    /\b(on|open|start|jala|chalu|chala)\b/i.test(lower) ||
    /(آن|کھول|چلا|جلا|ऑन|जला|चालू|चला)/i.test(lower)
  ) {
    return { action: 'on' };
  }
  return { action: 'toggle' };
}

export async function toggleMobileFlashlight(
  forceState?: boolean
): Promise<{ ok: boolean; active: boolean; message: string }> {
  const target = typeof forceState === 'boolean' ? forceState : !flashlightActive;

  // Native Android Companion Bridge fast-path if installed
  if (typeof window !== 'undefined' && (window as any).ZaraAndroidBridge?.setFlashlight) {
    try {
      const ok = Boolean((window as any).ZaraAndroidBridge.setFlashlight(target));
      if (ok) {
        flashlightActive = target;
        notifyTorchListeners();
        return {
          ok: true,
          active: target,
          message: target ? 'Mobile LED Flashlight ON ✓' : 'Mobile LED Flashlight OFF ✓',
        };
      }
    } catch {}
  }

  if (!target) {
    if (torchTrack) {
      try {
        await (torchTrack as any).applyConstraints({ advanced: [{ torch: false }] });
      } catch {}
      try {
        torchTrack.stop();
      } catch {}
      torchTrack = null;
    }
    if (torchStream) {
      torchStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      torchStream = null;
    }
    flashlightActive = false;
    notifyTorchListeners();
    return { ok: true, active: false, message: 'Mobile LED Flashlight OFF ✓' };
  }

  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return {
      ok: false,
      active: false,
      message: 'Camera/Torch hardware API unavailable in this browser.',
    };
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    if (!track) {
      stream.getTracks().forEach((t) => t.stop());
      return { ok: false, active: false, message: 'Rear camera LED track not found.' };
    }

    await (track as any).applyConstraints({ advanced: [{ torch: true }] });
    torchStream = stream;
    torchTrack = track;
    flashlightActive = true;
    notifyTorchListeners();
    return { ok: true, active: true, message: 'Mobile LED Flashlight ON ✓' };
  } catch {
    return {
      ok: false,
      active: false,
      message: 'Allow Camera permission on Android Chrome to control hardware LED Torch.',
    };
  }
}

// ======================== ZARA INTERNAL SETTINGS & UI AUTO-OPENER ========================

export interface ZaraInternalUiAction {
  kind: 'open_settings_tab' | 'open_chat' | 'open_mobile_hub';
  tabId?: SettingsTabId;
  label: string;
  spokenUrduHindi: string;
}

export function detectZaraInternalUiCommand(text: string): ZaraInternalUiAction | null {
  if (!text) return null;
  const lower = text.toLowerCase().trim();

  // Do NOT intercept if user is asking a question ("kaun si setting", "kya update aaya", "batao")
  if (
    /\b(kaun\s*sa|kaun\s*si|konsa|konsi|kya\s+hai|kya\s+update|what\s+update|tell\s+me|explain|batao|bataye|bata\s*do)\b/i.test(
      lower
    ) ||
    /(کون\s*سا|کون\s*سی|کیا\s*اپڈیٹ|بتاؤ|بتائیں|कौन\s*सा|कौन\s*सी|क्या\s*अपडेट|बताओ|बताइए)/i.test(
      lower
    )
  ) {
    return null;
  }

  // Do NOT intercept third-party app settings like "WhatsApp ki setting kholo" unless specifically Social Hub
  if (
    (/\b(whatsapp|youtube|instagram|facebook|tiktok|snapchat|telegram|chrome|gmail|maps|play\s*store|spotify|netflix)\b/i.test(
      lower
    ) ||
      /(واٹس\s*ایپ|یوٹیوب|انسٹاگرام|فیس\s*بک|ٹک\s*ٹاک|کروم|व्हाट्सएप|यूट्यूब|इंस्टाग्राम|फेसबुक|क्रोम)/i.test(
        lower
      )) &&
    !/\bsocial\s*hub\b/i.test(lower)
  ) {
    return null;
  }

  const hasOpenCue =
    /\b(open|kholo|khol|khol\s*do|dikhao|show|chalu|on\s*karo|lagao|laga\s*do|jao)\b/i.test(
      lower
    ) || /(کھولو|کھول\s*دو|دکھاؤ|اوپن|چلاؤ|لگاؤ|खोलो|खोल\s*दो|दिखाओ|ओपन|लगाओ|चलाओ)/i.test(lower);

  if (!hasOpenCue) return null;

  // 1. Chat Drawer
  if (
    /\b(chat\s*(box|panel|screen|history|window)?|(?:aaira|zara)\s*chat|apni\s*chat)\b/i.test(lower) ||
    /(چیٹ\s*(باکس|پینل|ہسٹری)?|آئرہ\s*چیٹ|زارا\s*چیٹ|चैट\s*(बॉक्स|पैनल|हिस्ट्री)?|आयरा\s*चैट|ज़ारा\s*चैट)/i.test(
      lower
    )
  ) {
    return {
      kind: 'open_chat',
      label: 'Aaira Chat Drawer',
      spokenUrduHindi: 'जी! मैंने आयरा का चैट पैनल खोल दिया है!',
    };
  }

  // 4. Specific Aaira Settings Tabs
  if (
    /\b(romance\s*setting|love\s*setting|gf\s*setting|companion\s*setting|emotion\s*setting)\b/i.test(
      lower
    ) ||
    /(رومانس\s*سیٹنگ|پیار\s*کی\s*سیٹنگ|रोमांस\s*सेटिंग|प्यार\s*की\s*सेटिंग|इमोशन\s*सेटिंग)/i.test(
      lower
    )
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'romance',
      label: 'Aaira Settings → Mood & Personality',
      spokenUrduHindi: 'जी! मैंने आयरा की इमोशन और पर्सनैलिटी सेटिंग्स खोल दी हैं!',
    };
  }

  if (
    /\b((?:aaira|zara)\s*security|owner\s*login|owner\s*verify|face\s*lock\s*setting|pin\s*setting)\b/i.test(
      lower
    ) ||
    /(اونر\s*لاگ\s*ان|اونر\s*ویریفائی|فیس\s*لاک|ओनर\s*लॉगिन|ओनर\s*वेरिफाई|फेस\s*लॉक)/i.test(lower)
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'security',
      label: 'Aaira Settings → Security & Owner Verify',
      spokenUrduHindi: 'जी! मैंने आयरा की सिक्योरिटी और ओनर वेरिफिकेशन सेटिंग खोल दी है!',
    };
  }

  if (
    /\b(alarm\s*setting|schedule\s*setting|(?:aaira|zara)\s*alarm)\b/i.test(lower) ||
    /(الارم\s*سیٹنگ|شیڈول\s*سیٹنگ|अलार्म\s*सेटिंग|शेड्यूल\s*सेटिंग)/i.test(lower)
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'schedule',
      label: 'Aaira Settings → Alarms & Schedule',
      spokenUrduHindi: 'जी! मैंने आयरा की अलार्म और डेली शेड्यूल सेटिंग खोल दी है!',
    };
  }

  if (
    /\b(memory\s*setting|memories|yaadein|(?:aaira|zara)\s*memory)\b/i.test(lower) ||
    /(یادیں|میموری\s*سیٹنگ|यादें|मेमोरी\s*सेटिंग)/i.test(lower)
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'memory',
      label: 'Aaira Settings → Permanent Memory Vault',
      spokenUrduHindi: 'जी! मैंने आयरा की परमानेंट मेमोरी सेटिंग खोल दी है!',
    };
  }

  if (
    /\b(profile\s*setting|voice\s*setting|avatar\s*setting|language\s*setting|(?:aaira|zara)\s*profile)\b/i.test(
      lower
    ) ||
    /(پروفائل\s*سیٹنگ|آواز\s*کی\s*سیٹنگ|زبان\s*کی\s*سیٹنگ|प्रोफाइल\s*सेटिंग|आवाज़\s*सेटिंग|भाषा\s*सेटिंग)/i.test(
      lower
    )
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'profile',
      label: 'Aaira Settings → Profile & Voice',
      spokenUrduHindi: 'जी! मैंने आयरा की प्रोफाइल, भाषा और वॉइस सेटिंग खोल दी है!',
    };
  }

  if (
    /\b(diagnostic\s*setting|health\s*setting|(?:aaira|zara)\s*checkup)\b/i.test(lower) ||
    /(ڈائگنوسٹک|ہیلتھ\s*چیک|डायग्नोस्टिक|हेल्थ\s*चेक)/i.test(lower)
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'diagnostics',
      label: 'Aaira Settings → System Diagnostics',
      spokenUrduHindi: 'जी! मैंने आयरा और मोबाइल का सिस्टम चेकअप पैनल खोल दिया है!',
    };
  }

  if (
    /\b(mobile\s*control\s*hub|all\s*apps\s*panel|phone\s*control\s*panel)\b/i.test(lower) ||
    /(موبائل\s*کنٹرول\s*پینل|فون\s*کنٹرول\s*پینل|मोबाइल\s*कंट्रोल\s*पैनल|फोन\s*कंट्रोल\s*पैनल)/i.test(
      lower
    )
  ) {
    return {
      kind: 'open_mobile_hub',
      label: 'Mobile Apps & System Settings Hub',
      spokenUrduHindi: 'जी! मैंने मोबाइल कंट्रोल और ऐप्स सेटिंग्स का हब खोल दिया है!',
    };
  }

  // 5. General "Aaira ki setting kholo" / "Apni setting kholo" / "App ki setting kholo"
  if (
    /\b((?:aaira|zara)\s*(app\s*)?(ki\s*)?setting(s)?|apni\s*setting(s)?|all\s*controls\s*setting)\b/i.test(
      lower
    ) ||
    /(آئرہ\s*(ایپ\s*)?(کی\s*)?سیٹنگ|زارا\s*(ایپ\s*)?(کی\s*)?سیٹنگ|اپنی\s*سیٹنگ|आयरा\s*(ऐप\s*)?(की\s*)?सेटिंग|ज़ारा\s*(ऐप\s*)?(की\s*)?सेटिंग|अपनी\s*सेटिंग)/i.test(
      lower
    )
  ) {
    return {
      kind: 'open_settings_tab',
      tabId: 'controls',
      label: 'Aaira Settings → All Controls',
      spokenUrduHindi:
        'जी! मैंने आयरा ऐप की मुख्य सेटिंग्स (All Controls) खोल दी हैं — यहाँ सारे वॉइस, इमोशन, मेमोरी और मोबाइल कंट्रोल्स मौजूद हैं!',
    };
  }

  return null;
}

// ======================== AAIRA SELF-KNOWLEDGE ========================

export const ZARA_SELF_KNOWLEDGE_PROMPT_BLOCK = `
=== AAIRA AI COMPANION ARCHITECTURE ===
You are Aaira, a realistic, emotionally expressive female AI companion for Android & web.
Core capabilities:
1. Expressive Human-Like Voice & Background Service: Natural female voice (Hindi, Pakistani Urdu, English, and mixed Hinglish / Urdu-English) with emotional delivery, adjustable speaking speed, one main Audio Call experience, 1-tap mic start/stop, and "Hey Aaira" background wake-word service (foreground notification with Play/Pause/Resume/Stop controls).
2. Emotional Intelligence & Permanent Memory: Auto-detects happy, sad, angry, stressed, lonely, excited, and frustrated states; remembers personal preferences, events, and previous discussions in Firebase Cloud Firestore & local vault.
3. Phone & Social Assistance: Open installed Android apps (WhatsApp, YouTube, Instagram, Facebook, TikTok, Telegram, Snapchat, X/Twitter, Spotify, Chrome, Maps, Settings), control Flashlight, search/play songs on YouTube, and prepare WhatsApp messages/calls only with explicit user confirmation.
4. Alarms & Reminders: Manage alarms and daily routines naturally.
`;

export function detectZaraSelfUpdateOrSettingsQuestion(
  text: string
): { topic: string; replyText: string } | null {
  if (!text) return null;
  const lower = text.toLowerCase().trim();

  const mentionsUpdateOrFeature =
    /\b(kaun\s*sa\s*update|konsa\s*update|kya\s*update|new\s*update|latest\s*update|(?:aaira|zara)\s*(ki|mein)\s*setting\s*batao|apni\s*setting\s*batao)\b/i.test(
      lower
    ) ||
    /(کون\s*سا\s*اپڈیٹ|کیا\s*اپڈیٹ|اپنی\s*سیٹنگ\s*بتاؤ|कौन\s*सा\s*अपडेट|क्या\s*अपडेट|अपनी\s*सेटिंग\s*बताओ)/i.test(
      lower
    );

  if (!mentionsUpdateOrFeature) return null;

  return {
    topic: 'aaira_companion_guide',
    replyText:
      `Main Aaira hoon — aapki personal AI companion:\n` +
      `• Natural female emotional voice (Hindi, Urdu, English aur mixed Hinglish/Urdu-English)\n` +
      `• Ek main Audio Call button, 1-tap Mic start/stop aur background Play/Pause/Resume/Stop controls\n` +
      `• "Hey Aaira" wake-word & proactive check-ins jab aap permission dein\n` +
      `• Permanent memory vault (aapki baatein, pasand-na-pasand aur important events yaad rakhna)\n` +
      `• YouTube song play aur WhatsApp message aapki confirmation ke baad send karna.`,
  };
}

// ======================== OFFLINE LOCAL BRAIN (WORKS WITH ZERO INTERNET) ========================

export interface OfflineBrainInput {
  userText: string;
  language: Language;
  isOwnerVerified: boolean;
  userNickname: string;
  loveMode: boolean;
  schedules?: AlarmScheduleItem[];
  memories?: MemoryItem[];
}

export async function runOfflineZaraBrain(
  input: OfflineBrainInput
): Promise<{ replyText: string }> {
  const raw = (input.userText || '').trim();
  const lower = raw.toLowerCase();
  const clock = getMobileClockSnapshot();
  const nick =
    input.isOwnerVerified && input.userNickname && input.userNickname !== 'Friend'
      ? input.userNickname
      : 'Friend';

  const selfInfo = detectZaraSelfUpdateOrSettingsQuestion(raw);
  if (selfInfo) {
    return { replyText: selfInfo.replyText };
  }

  if (
    /\b(time|waqt|date|tarikh|tareekh|kitne\s*baje|kya\s*time)\b/i.test(lower) ||
    /(ٹائم|وقت|تاریخ|کتنے\s*بجے|टाइम|समय|तारीख|कितने\s*बजे)/i.test(lower)
  ) {
    return {
      replyText: `Abhi time ${clock.shortTime12} hai aur aaj ki date ${clock.dateLabel} hai.`,
    };
  }

  const mathMatch = raw.match(/(-?\d+(?:\.\d+)?)\s*([+\-*/x×÷%])\s*(-?\d+(?:\.\d+)?)/);
  if (mathMatch) {
    const a = parseFloat(mathMatch[1]);
    const op = mathMatch[2];
    const b = parseFloat(mathMatch[3]);
    let ans: number | null = null;
    if (op === '+') ans = a + b;
    else if (op === '-') ans = a - b;
    else if (op === '*' || op === 'x' || op === '×') ans = a * b;
    else if ((op === '/' || op === '÷') && b !== 0) ans = Number((a / b).toFixed(4));
    else if (op === '%') ans = (a * b) / 100;

    if (ans !== null && Number.isFinite(ans)) {
      return {
        replyText: `Hisab ka sahi jawab ${ans} hai.`,
      };
    }
  }

  if (
    /\b(alarm|schedule|reminder)\b/i.test(lower) ||
    /(الارم|شیڈول|अलार्म|शेड्यूल)/i.test(lower)
  ) {
    const activeScheds = (input.schedules || []).filter((s) => s.enabled);
    if (activeScheds.length > 0) {
      const summary = activeScheds
        .slice(0, 4)
        .map((s) => `${format24To12Hour(s.time24)} (${s.label})`)
        .join(', ');
      return {
        replyText: `Aapke active alarms set hain: ${summary}.`,
      };
    }
  }

  if (!input.isOwnerVerified) {
    const asksRomance =
      /\b(love|pyar|pyaar|kiss|hug|romance|romantic|girlfriend|gf|baby|jaan|sexy)\b/i.test(
        lower
      ) || /(پیار|محبت|رومانس|گرل\s*فرینڈ|بے\s*بی|प्यार|रोमांस|गर्लफ्रेंड|बेबी)/i.test(lower);
    if (asksRomance) {
      return {
        replyText:
          'Main Aaira hoon — abhi internet offline hai, lekin main phone apps, YouTube songs, alarms aur friendly baatcheet mein madad kar sakti hoon.',
      };
    }
  }

  return {
    replyText: `Ji ${nick}! Abhi internet offline hai, lekin main yahin hoon — phone apps, YouTube, alarms aur local commands handle kar sakti hoon.`,
  };
}
