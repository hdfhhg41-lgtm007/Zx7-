export type EmotionalVoiceCategory =
  | 'happy'
  | 'laughing'
  | 'angry'
  | 'fighting'
  | 'jealous'
  | 'sad'
  | 'crying'
  | 'loving'
  | 'caring'
  | 'excited'
  | 'surprised'
  | 'curious'
  | 'whispering'
  | 'calm';

export type DetectedVoiceLanguage = 'hindi' | 'urdu' | 'english';

export const SUPPORTED_EMOTIONAL_VOICE_CATEGORIES: EmotionalVoiceCategory[] = [
  'happy',
  'laughing',
  'angry',
  'fighting',
  'jealous',
  'sad',
  'crying',
  'loving',
  'caring',
  'excited',
  'surprised',
  'curious',
  'whispering',
  'calm',
];

export const ELEVENLABS_AUDIO_TAG_MAP: Record<EmotionalVoiceCategory, string> = {
  happy: '[happy]',
  laughing: '[laughs]',
  angry: '[angry]',
  fighting: '[angry]',
  jealous: '[angry]',
  sad: '[sad]',
  crying: '[sad]',
  loving: '[loving]',
  caring: '[loving]',
  excited: '[excited]',
  surprised: '[surprised]',
  curious: '[curious]',
  whispering: '[whispers]',
  calm: '[calm]',
};

const ALL_TAG_STRIP_REGEX =
  /\[(?:happy|laugh|laughs|laughing|chuckles|giggles|angry|fighting|jealous|sad|crying|sighs|loving|caring|warmly|excited|surprised|gasps|curious|whisper|whispers|whispering|calm)\]|\<\s*(?:laugh|breath|sigh|gasp|chuckle|giggle)\s*\>/gi;

export function stripEmotionalAudioTags(text: string): string {
  return (text || '')
    .replace(ALL_TAG_STRIP_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectReplyLanguage(
  text: string,
  hintLanguage?: string
): DetectedVoiceLanguage {
  const sample = (text || '').trim();
  const hint = (hintLanguage || '').toLowerCase();

  // 1. Script-based authoritative checks first (always override stale hints on mid-conversation switches)
  if (/[\u0900-\u097F]/.test(sample)) {
    return 'hindi';
  }
  if (/[\u0600-\u06FF]/.test(sample)) {
    return 'urdu';
  }

  // 2. Roman script clues distinguishing Roman Urdu (Pakistani conversational) vs Roman Hindi vs English
  const lower = sample.toLowerCase();
  const hasUrduWords =
    /\b(assalam|alaikum|walekum|shukriya|mehrbani|kya haal|theek hoon|thik hoon|aapka|aapki|aapse|mera|meri|batayein|zaroor|khushi|udaas|pyar|bilkul|samajh|karoon|sakoon|sakti|hoon|hain|achha ji|hadd hoti|naraz|rooth|kis se|kahan the|yaad aayi|jaan|khayal|chup|bakwas|nakhre|tang aa|dimag kharab|kardo|karo|rahi|raha|rahe|mujhe|tumhe|hamara|hamari|yaar|zindagi|masla|baat|sunao|suno)\b/i.test(
      lower
    );
  const hasHindiWords =
    /\b(namaste|namaskar|dhanyavaad|dhanyawad|kripaya|kripya|kaise ho|bahut accha|bahut badhiya|samjha|sahayata|chinta|khush|pyaar|dheere|madad karoon|kaise hain|kya haal hai|theek hun|thik hun|bataiye|batao|bharat|bhagwan|kripa|accha|theek hai|kya kar rahe)\b/i.test(
      lower
    );

  // If hint explicitly says 'auto', never let it mask spoken Hindi/Urdu/English detection
  if (hint === 'auto' || !hint) {
    if (hasHindiWords && !hasUrduWords) return 'hindi';
    if (hasUrduWords) return 'urdu';
    if (hasHindiWords) return 'hindi';
    return 'english';
  }

  if (hint === 'hindi') {
    // Only stay Hindi unless clearly Urdu script or strong pure English sentence without Desi markers
    if (!hasHindiWords && !hasUrduWords && /^[a-z0-9\s.,!?'"-]+$/i.test(sample) && sample.split(/\s+/).length >= 3) {
      return 'english';
    }
    return 'hindi';
  }
  if (hint === 'urdu' || hint === 'roman_urdu' || hint === 'punjabi' || hint === 'ur-pk') {
    if (!hasHindiWords && !hasUrduWords && /^[a-z0-9\s.,!?'"-]+$/i.test(sample) && sample.split(/\s+/).length >= 3) {
      return 'english';
    }
    if (hasHindiWords && !hasUrduWords) return 'hindi';
    return 'urdu';
  }
  if (hint === 'english') {
    if (hasUrduWords) return 'urdu';
    if (hasHindiWords && !hasUrduWords) return 'hindi';
    return 'english';
  }

  if (hasHindiWords && !hasUrduWords) return 'hindi';
  if (hasUrduWords) return 'urdu';
  return 'english';
}

export function detectResponseEmotion(params: {
  replyText: string;
  userText?: string;
  language?: string;
  loveMode?: boolean;
  emotionHint?: string;
}): EmotionalVoiceCategory {
  const reply = stripEmotionalAudioTags(params.replyText || '');
  const user = stripEmotionalAudioTags(params.userText || '');
  const combined = `${reply} ${user}`.toLowerCase();

  // 1. Whispering (quiet, secret, late-night intimate hush)
  if (
    /\b(whisper|whispering|whispers|secret|quietly|hush|softly|tiptoe|dheere|chupke|aahista|raaz|poshida|kaan mein)\b/i.test(
      combined
    ) ||
    /(راز|چپکے|آہستہ|سرگوشی|دھیرے|کان میں|धीरे|चुपके|धीमे|फुसफुसा|राज़)/i.test(combined)
  ) {
    return 'whispering';
  }

  // 2. Jealousy (Pakistani companion jealousy / possessiveness)
  if (
    /\b(jealous|jealousy|envious|who was she|who is she|talking to another|another girl|jalan|jal rahi|kis se baat|kis ladki|kis larki|kaun thi|wo ladki|kisi aur|mujhse zyada|ignore kar rahe)\b/i.test(
      combined
    ) ||
    /(جلن|جل رہی|کسی اور|کس لڑکی|کس سے بات|کون تھی|کون ہے وہ|مقابلہ|نظر انداز|ईर्ष्या|जलन|किस लड़की|किससे बात)/i.test(
      combined
    )
  ) {
    return 'jealous';
  }

  // 3. Fighting / Dramatic Argument (intense Pakistani drama scolding & conflict)
  if (
    /\b(fight|fighting|argue|arguing|scold|shut up|leave me alone|hadd hoti|hadd ho gayi|bakwas|tameez|dimagh kharab|bhaad|jhagra|jhagda|larai|ladai|dafa ho|khabardar|chup chaap|dimag)\b/i.test(
      combined
    ) ||
    /(لڑائی|جھگڑا|جھگڑے|حد ہوتی ہے|حد ہو گئی|بکواس|تمیز|دماغ خراب|دفعہ ہو|خبردار|چپ چاپ|लड़ाई|झगड़ा|बकवास|तमीज़)/i.test(
      combined
    ) ||
    params.emotionHint === 'ladai'
  ) {
    return 'fighting';
  }

  // 4. Crying / Deep Hurt (tears, emotional breakdown)
  if (
    /[😢😭💔]|\b(crying|cry|tears|sobbing|heartbroken|ro rahi|rona aa raha|aansu|dil toot|toot gaya|chhod diya)\b/i.test(
      combined
    ) ||
    /(آنسو|رو رہی|رونا|دل ٹوٹ|تڑپ|آہ|आँसू|रो रही|रोना|दिल टूट)/i.test(combined)
  ) {
    return 'crying';
  }

  // 5. Laughing (laughter, jokes, playful amusement)
  if (
    /[😂🤣😆😹]|\b(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|lol|lmao|hilarious|funny|laugh|laughing|giggle|chuckle|joke|kidding|hansi|hasna|mazak|mazaq|latifa|masti)\b/i.test(
      combined
    ) ||
    /(ہنسی|ہاہا|قہقہہ|لطیفہ|مذاق|مزاحیہ|ہنس|हँसी|हंसी|हाहा|मज़ाक|मजाक|चुटकुला)/i.test(combined)
  ) {
    return 'laughing';
  }

  // 6. Angry / Frustrated / Narazgi (frustration, firm displeasure, stern attitude)
  if (
    /[😠😡🤬😒😤]|\b(angry|furious|annoyed|irritated|frustrated|frustrating|fed up|outraged|mad at|stop it|unacceptable|enough|gussa|naraz|naraaz|rooth|khafa|chidh|badtameez|achha ji|baat mat karo|tang aa gaya|dimag kharab)\b/i.test(
      combined
    ) ||
    /(غصہ|غصے|ناراض|روٹھ|خفا|برہم|اچھا جی|بات مت کرو|تنگ آ گیا|دماغ خراب|गुस्सा|नाराज़|नाराज|क्रोध|खफा|चिढ़|तंग आ गया|झुंझलाहट)/i.test(
      combined
    ) ||
    params.emotionHint === 'gussa' ||
    params.emotionHint === 'narazgi'
  ) {
    return 'angry';
  }

  // 7. Sad / Lonely / Stressed (empathy, grief, loneliness, burnout)
  if (
    /[😔😞]|\b(sad|sorry|apologies|apologize|unfortunately|lonely|loneliness|alone|painful|miss you|depressed|worried|stressed|stress|overwhelmed|burnout|exhausted|udaas|udas|dukhi|afsos|gham|pareshan|takleef|akela|tanha|tension|thakan)\b/i.test(
      combined
    ) ||
    /(اداس|افسوس|دکھ|دکھی|غم|تنہا|اکیلا|پریشان|تکلیف|ٹینشن|تھک|उदास|दुख|दुखी|अफसोस|अकेला|तन्हा|परेशान|तकलीफ|तनाव|थक)/i.test(
      combined
    )
  ) {
    return 'sad';
  }

  // 8. Caring (tender concern, checking in, protective warmth, loving scolding)
  if (
    /\b(take care|khayal rakho|khayal rakhna|khana khaya|neend|aaram|thak|fikar|pareshan mat ho|dawai|tabiyat|sukoon|break lo|daant)\b/i.test(
      combined
    ) ||
    /(خیال رکھ|کھانا کھایا|آرام|تھک|فکر|طبیعت|دوائی|سکون|ڈانٹ|ख्याल रख|खाना खाया|आराम|फिक्र|तबीयत|डाँट)/i.test(
      combined
    ) ||
    params.emotionHint === 'apnapan'
  ) {
    return 'caring';
  }

  // 9. Loving (warm affection, romantic tenderness)
  if (
    /[❤️💕💖💗😍🥰😘]|\b(love you|i love|adore|cherish|sweetheart|darling|beloved|deeply care|forever yours|hug|pyar|pyaar|mohabbat|ishq|jaan|jaana|apnapan|dil se|meri jaan)\b/i.test(
      combined
    ) ||
    /(پیار|محبت|عشق|جان|میری جان|دل سے|اپنائیت|عزیز|प्यार|मोहब्बत|दिल से|जान|अपनापन|स्नेह)/i.test(
      combined
    ) ||
    (params.loveMode && params.emotionHint === 'pyar')
  ) {
    return 'loving';
  }

  // 10. Surprised (shock, awe, disbelief, sudden realization)
  if (
    /[😲😮🤯😳]|\b(wow|whoa|oh my god|omg|no way|unbelievable|shocked|surprised|seriously\?|really\?!|are wah|kya baat|hairan|taajub|sach mein)\b/i.test(
      combined
    ) ||
    /!\?|\?!/.test(reply) ||
    /(حیران|حیرت|تعجب|ارے واہ|سچ میں|یقین نہیں|हैरान|आश्चर्य|अरे वाह|सच में|चौंका)/i.test(
      combined
    )
  ) {
    return 'surprised';
  }

  // 11. Excited (enthusiasm, celebration, strong positive energy)
  if (
    /[🎉🥳🔥🤩⚡]|\b(excited|super excited|hyped|pumped|amazing|awesome|fantastic|wonderful|brilliant|congrats|congratulations|yay|woohoo|can't wait|let's go|thrilled|zabardast|shandaar|mubarak|kamaal|badhiya|josh)\b/i.test(
      combined
    ) ||
    (reply.match(/!/g)?.length ?? 0) >= 2 ||
    /(زبردست|شاندار|مبارک|کمال|بے حد خوش|پرجوش|جوش|शानदार|बधाई|कमाल|बहुत बढ़िया|उत्साहित|रोमांचक)/i.test(
      combined
    )
  ) {
    return 'excited';
  }

  // 12. Curious (questions, exploration, intrigue)
  if (
    /[🤔🧐]|\b(curious|wonder|wondering|interesting|fascinating|tell me more|how does|why did|what if|guess what|dilchasp|tajassus|kaise|kyun|kya aap|batao na)\b/i.test(
      combined
    ) ||
    (reply.includes('?') &&
      /\b(what|why|how|when|where|who|which|tell|curious|kaise|kyun|kya|kab|kahan|kaun|क्या|क्यों|कैसे|कब|कहाँ|کیا|کیوں|کیسے|کب)\b/i.test(
        reply
      )) ||
    /(تجسس|دلچسپ|کیوں|کیسے|بتائیے|سوچ رہی|जिज्ञासा|दिलचस्प|क्यों|कैसे|बताइए)/i.test(combined)
  ) {
    return 'curious';
  }

  // 13. Happy (joy, cheerfulness, warm smile, positive help)
  if (
    /[😊😄😁🌟✨👍]|\b(happy|glad|cheerful|delighted|pleased|smile|smiling|good news|great|nice to|welcome|enjoy|khush|khushi|muskurahat|accha|achha|behtareen)\b/i.test(
      combined
    ) ||
    /(خوش|خوشی|مسکراہٹ|بہترین|اچھا|शुक्रिया|खुश|खुशी|मुस्कान|अच्छा|बढ़िया|प्रसन्न)/i.test(
      combined
    )
  ) {
    return 'happy';
  }

  // Fallback map from legacy hint if reply itself was neutral
  if (params.emotionHint === 'khushi') return 'happy';
  if (params.emotionHint === 'masti') return 'laughing';
  if (params.emotionHint === 'udaas' || params.emotionHint === 'emotional') return 'sad';
  if (params.emotionHint === 'gussa' || params.emotionHint === 'narazgi') return 'angry';
  if (params.emotionHint === 'pyar') return 'loving';

  // 14. Default calm, clear, natural human composure
  return 'calm';
}

export function applyElevenLabsAudioTags(
  text: string,
  emotion: EmotionalVoiceCategory,
  emotionalVoiceEnabled: boolean
): {
  cleanText: string;
  taggedText: string;
  tagApplied: string | null;
} {
  const cleanText = stripEmotionalAudioTags(text);
  if (!cleanText || !emotionalVoiceEnabled) {
    return {
      cleanText,
      taggedText: cleanText,
      tagApplied: null,
    };
  }

  const tag = ELEVENLABS_AUDIO_TAG_MAP[emotion] || ELEVENLABS_AUDIO_TAG_MAP.calm;
  return {
    cleanText,
    taggedText: `${tag} ${cleanText}`,
    tagApplied: tag,
  };
}

export interface ElevenLabsVoiceSettings {
  stability: number; // eleven_v3 supports discrete 0.0 (Creative), 0.5 (Natural), 1.0 (Robust)
  similarity_boost: number;
  style: number;
  speed: number;
  use_speaker_boost: boolean;
}

export function getElevenLabsVoiceSettingsForEmotion(
  emotion: EmotionalVoiceCategory,
  emotionalVoiceEnabled: boolean
): ElevenLabsVoiceSettings {
  if (!emotionalVoiceEnabled) {
    return {
      stability: 0.5,
      similarity_boost: 0.78,
      style: 0.0,
      speed: 1.03,
      use_speaker_boost: true,
    };
  }

  switch (emotion) {
    case 'excited':
    case 'surprised':
    case 'laughing':
      return {
        stability: 0.0, // Creative expressive v3 mode for vivid delivery
        similarity_boost: 0.78,
        style: 0.45,
        speed: 1.07,
        use_speaker_boost: true,
      };
    case 'fighting':
    case 'jealous':
    case 'angry':
      return {
        stability: 0.0,
        similarity_boost: 0.8,
        style: 0.55,
        speed: 1.06,
        use_speaker_boost: true,
      };
    case 'happy':
    case 'curious':
      return {
        stability: 0.5,
        similarity_boost: 0.78,
        style: 0.35,
        speed: 1.05,
        use_speaker_boost: true,
      };
    case 'crying':
    case 'sad':
      return {
        stability: 0.5,
        similarity_boost: 0.8,
        style: 0.34,
        speed: 0.94,
        use_speaker_boost: true,
      };
    case 'loving':
    case 'caring':
      return {
        stability: 0.5,
        similarity_boost: 0.82,
        style: 0.36,
        speed: 0.99,
        use_speaker_boost: true,
      };
    case 'whispering':
      return {
        stability: 0.5,
        similarity_boost: 0.82,
        style: 0.25,
        speed: 0.94,
        use_speaker_boost: true,
      };
    case 'calm':
    default:
      return {
        stability: 0.5,
        similarity_boost: 0.78,
        style: 0.18,
        speed: 1.03,
        use_speaker_boost: true,
      };
  }
}

export interface GeminiDramaSpeechPlan {
  bcp47Language: 'ur-PK' | 'hi-IN' | 'en-US';
  stylePrompt: string;
  vocalBurstPrefix: '<laugh>' | '<breath>' | '<gasp>' | null;
}

export function getGeminiDramaSpeechPlan(params: {
  emotion: EmotionalVoiceCategory;
  language: DetectedVoiceLanguage;
  emotionalVoiceEnabled: boolean;
  baseStylePrompt?: string;
}): GeminiDramaSpeechPlan {
  const bcp47Language =
    params.language === 'hindi'
      ? 'hi-IN'
      : params.language === 'english'
      ? 'en-US'
      : 'ur-PK';

  const langFlavor =
    params.language === 'hindi'
      ? 'authentic natural Indian Hindi pronunciation and conversational flow'
      : params.language === 'english'
      ? 'warm natural Pakistani-accented conversational English'
      : 'authentic natural Pakistani Urdu pronunciation, Lahori/Karachi conversational cadence, and expressive intonation';

  if (!params.emotionalVoiceEnabled) {
    return {
      bcp47Language,
      stylePrompt: `Natural, clear, steady Pakistani female voice with ${langFlavor}.`,
      vocalBurstPrefix: null,
    };
  }

  switch (params.emotion) {
    case 'fighting':
      return {
        bcp47Language,
        stylePrompt: `Fiery, high-emotion Pakistani drama argument tone with sharp dramatic scolding, rapid expressive phrasing, offended attitude, and ${langFlavor}.`,
        vocalBurstPrefix: '<gasp>',
      };
    case 'jealous':
      return {
        bcp47Language,
        stylePrompt: `Possessive, sharply jealous yet emotionally invested Pakistani girl tone with pointed suspicious inflections, attitude, and ${langFlavor}.`,
        vocalBurstPrefix: '<gasp>',
      };
    case 'angry':
      return {
        bcp47Language,
        stylePrompt: `Upset, dramatic narazgi and firm scolding Pakistani female tone with pouting frustration and ${langFlavor}.`,
        vocalBurstPrefix: '<breath>',
      };
    case 'crying':
      return {
        bcp47Language,
        stylePrompt: `Trembling, tearful, heartbroken young Pakistani female voice with soft emotional breaks, vulnerable pauses, and ${langFlavor}.`,
        vocalBurstPrefix: '<breath>',
      };
    case 'sad':
      return {
        bcp47Language,
        stylePrompt: `Soft, hurt, deeply empathetic young Pakistani female tone with gentle sorrow and ${langFlavor}.`,
        vocalBurstPrefix: '<breath>',
      };
    case 'loving':
      return {
        bcp47Language,
        stylePrompt: `Deeply affectionate, tender, romantic young Pakistani female companion voice with soft warmth and ${langFlavor}.`,
        vocalBurstPrefix: '<breath>',
      };
    case 'caring':
      return {
        bcp47Language,
        stylePrompt: `Warm, protective, genuinely caring Pakistani female voice checking in with heartfelt concern and ${langFlavor}.`,
        vocalBurstPrefix: null,
      };
    case 'laughing':
      return {
        bcp47Language,
        stylePrompt: `Playful, amused, cheerfully laughing young Pakistani female tone with bright lighthearted energy and ${langFlavor}.`,
        vocalBurstPrefix: '<laugh>',
      };
    case 'happy':
      return {
        bcp47Language,
        stylePrompt: `Joyful, radiant, smiling young Pakistani female voice with warm enthusiasm and ${langFlavor}.`,
        vocalBurstPrefix: null,
      };
    case 'excited':
      return {
        bcp47Language,
        stylePrompt: `Energetic, thrilled, expressive young Pakistani female voice with lively upbeat cadence and ${langFlavor}.`,
        vocalBurstPrefix: '<gasp>',
      };
    case 'surprised':
      return {
        bcp47Language,
        stylePrompt: `Genuinely shocked, wide-eyed surprised Pakistani female reaction with expressive pitch rise and ${langFlavor}.`,
        vocalBurstPrefix: '<gasp>',
      };
    case 'curious':
      return {
        bcp47Language,
        stylePrompt: `Intrigued, inquisitive, engaging young Pakistani female voice leaning into the question with ${langFlavor}.`,
        vocalBurstPrefix: null,
      };
    case 'whispering':
      return {
        bcp47Language,
        stylePrompt: `Soft, hushed, intimate whispering Pakistani female voice spoken gently up close with ${langFlavor}.`,
        vocalBurstPrefix: '<breath>',
      };
    case 'calm':
    default:
      return {
        bcp47Language,
        stylePrompt:
          params.baseStylePrompt?.trim() ||
          `Calm, natural, warm young Pakistani female conversational voice with ${langFlavor}.`,
        vocalBurstPrefix: null,
      };
  }
}
