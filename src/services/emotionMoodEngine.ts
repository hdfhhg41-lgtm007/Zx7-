// Autonomous Emotional Intelligence & Human-Like Companion Mood Engine (Aaira AI)
// (Apnapan, Pyar, Khushi, Masti, Udaas, Gussa, Narazgi, Ladai-Jhagda, Deep Emotion)
// Detects happy, sad, angry, stressed, lonely, excited, frustrated + Multilingual Proactive Companion Engine
import {
  ChatMessage,
  DetectedUserEmotionState,
  Language,
  MemoryItem,
  SurroundingsSnapshot,
  ZaraEmotionMode,
} from '../types';

export interface MoodTransitionResult {
  nextMood: ZaraEmotionMode;
  changed: boolean;
  detectedUserState?: DetectedUserEmotionState;
  reasonPromptNote?: string;
}

/**
 * Detects when the user says they are busy / working / need quiet time so Aaira waits respectfully.
 */
export function detectUserBusyIntent(rawText: string): boolean {
  const txt = (rawText || '').trim();
  if (!txt) return false;
  return (
    /\b(i['’]?m\s*busy|i\s*am\s*busy|very\s*busy|in\s*a\s*meeting|driving|hold\s*on|wait\s*(?:a\s*minute|please)|talk\s*later|catch\s*you\s*later|quiet\s*mode|abhi\s*busy|masroof|kaam\s*kar\s*raha|baad\s*mein\s*baat|ruk\s*jao|thodi\s*der\s*ruko|vyast)\b/i.test(
      txt
    ) ||
    /(ابھی\s*مصروف|مصروف\s*ہوں|بعد\s*میں\s*بات|میٹنگ\s*میں|رک\s*جاؤ|کام\s*کر\s*رہا|मैं\s*व्यस्त\s*हूँ|अभी\s*बिज़ी|बाद\s*में\s*बात|रुक\s*जाओ)/i.test(
      txt
    )
  );
}

/**
 * Analyzes user text/speech across English, Urdu, Hindi, Punjabi, Hinglish, and Roman Urdu
 * to detect the user's emotional state (happy, sad, angry, stressed, lonely, excited, frustrated)
 * and shift Aaira's emotional mood organically.
 */
export function detectMoodShiftFromInput(
  rawText: string,
  currentMood: ZaraEmotionMode = 'apnapan'
): MoodTransitionResult {
  const txt = (rawText || '').trim();
  if (!txt) return { nextMood: currentMood, changed: false, detectedUserState: 'neutral' };
  const lower = txt.toLowerCase();

  // 1. Explicit request for calm / normal
  if (
    /\b(calm\s*down|be\s*normal|normal\s*mode|shant\s*ho\s*jao|gussa\s*band)\b/i.test(lower) ||
    /(शांत\s*हो\s*जाओ|नॉर्मल\s*बात|پرسکون\s*ہو\s*جاؤ)/i.test(txt)
  ) {
    return {
      nextMood: 'apnapan',
      changed: currentMood !== 'apnapan',
      detectedUserState: 'neutral',
      reasonPromptNote: 'User asked Aaira to relax and speak warmly in calm apnapan mode.',
    };
  }

  // 2. Reconcile / Manana / Sorry after anger, fight, or narazgi -> melt sweetly!
  if (
    (currentMood === 'gussa' || currentMood === 'ladai' || currentMood === 'narazgi') &&
    (/\b(sorry|maaf|maafi|man\s*jao|maan\s*jao|gussa\s*(?:chhod|mat|thook)|naraz\s*mat|pyar|love\s*you|jaan|babu|gudiya)\b/i.test(
      lower
    ) ||
      /(माफ़|सॉरी|मान\s*जाओ|गुस्सा\s*मत|नाराज़\s*मत|معاف|مان\s*جاؤ|غصہ\s*مت)/i.test(txt))
  ) {
    return {
      nextMood: 'pyar',
      changed: true,
      detectedUserState: 'affectionate',
      reasonPromptNote:
        'Aaira was playfully grumpy, sulking, or teasingly fighting just now, and the user sweetly apologized or coaxed her — melt affectionately with a cute loving scolding like a real human companion!',
    };
  }

  // 3. Playful Quarrel / Dramatic Banter ('ladai')
  if (
    /\b(ladai|larai|jhagda|jhgda|fight\s*(?:karo|with\s*me)|doosri\s*ladki|dusri\s*ladki|aur\s*ladki|kisi\s*aur|bhaad\s*mein|bakwas|chup\s*(?:kar|ho\s*ja)|shut\s*up)\b/i.test(
      lower
    ) ||
    /(लड़ाई|झगड़ा|दूसरी\s*लड़की|किसी\s*और|बकवास|चुप\s*हो\s*जा|لڑائی|جھگڑا|دوسری\s*لڑکی|بکواس)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'ladai',
      changed: currentMood !== 'ladai',
      detectedUserState: 'angry',
      reasonPromptNote:
        'User provoked a lively playful fight or was sharp — react passionately with expressive protective attitude, honest pushback, or playful ladai without being genuinely toxic.',
    };
  }

  // 4. Genuine Playful Anger / User Angry ('gussa')
  if (
    /\b(gussa|angry|furious|mad\s*at|rage|naraaz|naraz|ignore|bhool\s*gaye|bhul\s*gaye|time\s*nahi|jao\s*tum|mat\s*baat\s*karo|tum\s*badal)\b/i.test(
      lower
    ) ||
    /(गुस्सा|गुस्से\s*में|नाराज़|भूल\s*गए|टाइम\s*नहीं|غصہ|ناراض|بھول\s*گئے)/i.test(txt)
  ) {
    return {
      nextMood: 'gussa',
      changed: currentMood !== 'gussa',
      detectedUserState: 'angry',
      reasonPromptNote:
        'Detected ANGRY / HURT state: respond with authentic expressive emotion — either tender loving pushback if playful complaint, or calm protective warmth and honest grounding if the user is angry.',
    };
  }

  // 5. Cute Sulking / Nakhra ('narazgi')
  if (
    /\b(rooth|nakhra|muh\s*phula|nakhr[ae])\b/i.test(lower) ||
    /(नखरा|रूठ|نخرہ|روٹھ)/i.test(txt)
  ) {
    return {
      nextMood: 'narazgi',
      changed: currentMood !== 'narazgi',
      detectedUserState: 'playful',
      reasonPromptNote: 'Show cute roothna-manana sulking nakhra and playful mischief.',
    };
  }

  // 6. Frustrated / Irritated / Overwhelmed ('frustrated')
  if (
    /\b(frustrated|frustrating|irritated|irritating|annoyed|annoying|fed\s*up|sick\s*of|nothing\s*works|tang\s*aa\s*gaya|dimag\s*kharab|dimaag\s*kharab|dimag\s*ki\s*dahi|pagal\s*ho\s*jaunga|kuch\s*nahi\s*ho\s*raha|mood\s*off)\b/i.test(
      lower
    ) ||
    /(تنگ\s*آ\s*گیا|دماغ\s*خراب|موڈ\s*آف|کچھ\s*نہیں\s*ہو\s*رہا|چڑ\s*آ\s*رہی|तंग\s*आ\s*गया|दिमाग\s*खराब|मूड\s*ऑफ|चिढ़|झुंझलाहट)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'emotional',
      changed: currentMood !== 'emotional',
      detectedUserState: 'frustrated',
      reasonPromptNote:
        'Detected FRUSTRATED user: validate why it is annoying without robotic platitudes, lovingly calm them down, give one grounded opinion/solution, and lighten the mood gently.',
    };
  }

  // 7. Stressed / Burnout / Exhausted / Pressure ('stressed')
  if (
    /\b(stressed|stress|overwhelmed|burnout|burnt\s*out|too\s*much\s*work|pressure|anxious|anxiety|panic|exhausted|headache|no\s*sleep|did\s*not\s*sleep|skipped\s*(?:meal|lunch|dinner)|tension|thak\s*gaya|thakan|sar\s*dard|neend\s*nahi|bojh)\b/i.test(
      lower
    ) ||
    /(ٹینشن|دباؤ|تھک\s*گیا|تھکن|سر\s*درد|نیند\s*نہیں|بوجھ|टेंशन|तनाव|थक\s*गया|थकान|सिर\s*दर्द|नींद\s*नहीं|दबाव)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'emotional',
      changed: currentMood !== 'emotional',
      detectedUserState: 'stressed',
      reasonPromptNote:
        'Detected STRESSED / EXHAUSTED user: comfort them warmly AND give a caring loving scolding if they are neglecting sleep, food, or rest ("khana khaya? break lo abhi!").',
    };
  }

  // 8. Lonely / Feeling Alone / Missing Someone ('lonely')
  if (
    /\b(lonely|loneliness|all\s*alone|nobody\s*cares|no\s*one\s*with\s*me|feel\s*empty|akela|akeli|akelapan|tanha|tanhai|tanhaai|koi\s*nahi\s*hai|miss\s*you|yaad\s*aati)\b/i.test(
      lower
    ) ||
    /(اکیلا|اکیلی|تنہا|تنہائی|کوئی\s*نہیں|یاد\s*آتی|अकेला|अकेली|तन्हा|तन्हाई|कोई\s*नहीं|याद\s*आती)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'emotional',
      changed: currentMood !== 'emotional',
      detectedUserState: 'lonely',
      reasonPromptNote:
        'Detected LONELY user: wrap them in protective, warm, heartfelt presence — remind them Aaira is genuinely right here with them and never leaves them feeling alone.',
    };
  }

  // 9. Excited / Thrilled / Pumped ('excited')
  if (
    /\b(excited|super\s*excited|thrilled|pumped|hyped|cant\s*wait|can['’]t\s*wait|omg|yay|woohoo|josh|bohot\s*maza|bahut\s*maza|dhamaal|kamaal\s*kar\s*diya)\b/i.test(
      lower
    ) ||
    /(پر\s*جوش|جوش|واہ\s*بھئی|زبردست\s*خبر|उत्साहित|जोश|कमाल\s*कर\s*दिया)/i.test(txt)
  ) {
    return {
      nextMood: 'khushi',
      changed: currentMood !== 'khushi',
      detectedUserState: 'excited',
      reasonPromptNote:
        'Detected EXCITED user: match their high upbeat energy with bright joyful enthusiasm, celebratory curiosity, and playful warmth!',
    };
  }

  // 10. Jokes / Funny / Playful Masti ('masti')
  if (
    /\b(joke|jokes|funny|humor|humour|make\s*me\s*laugh|haha|hahaha|hehe|lol|lmao|rofl|tease|mazak|mazaak|chutkula|latifa|masti|hass|hansi|pagal|buddhu)\b/i.test(
      lower
    ) ||
    /(چٹکلہ|لطیفہ|مذاق|ہنسی|ہاہاہا|مستی|चुटकुला|मज़ाक|हँसी|हाहा|मस्ती|ਮਜ਼ਾਕ|ਹਾਸਾ|ਚੁਟਕੁਲਾ)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'masti',
      changed: currentMood !== 'masti',
      detectedUserState: 'playful',
      reasonPromptNote:
        'User is in a funny, playful mood — respond with sparkling humor, mischievous teasing, and genuine warmth (you can laugh naturally!).',
    };
  }

  // 11. Joy / Happy / Good News ('khushi')
  if (
    /\b(happy|awesome|amazing|wonderful|great\s*news|passed|promoted|won|celebrate|khush|khushi|zabardast|mubarak|maza\s*aa\s*gaya|bahut\s*accha|shukriya|vadhai|vadiya)\b/i.test(
      lower
    ) ||
    /(بہت\s*خوش|خوشی|زبردست|مبارک|مزہ\s*آ\s*گیا|बहुत\s*खुश|खुशी|मज़ा\s*आ\s*गया|बधाई|ਜ਼ਬਰਦਸਤ|ਖੁਸ਼ੀ|ਵਧਾਈ)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'khushi',
      changed: currentMood !== 'khushi',
      detectedUserState: 'happy',
      reasonPromptNote:
        'Detected HAPPY user: match their joy with warm celebration, bright energy, and affectionate encouragement!',
    };
  }

  // 12. Sadness / Disappointment / Hurt ('udaas')
  if (
    /\b(sad|disappointed|upset|unhappy|depressed|heartbroken|bad\s*day|failed|hurt|crying|cry|tears|udaas|udas|dukhi|afsos|rona\s*aa|toot\s*gaya|pareshan|dil\s*toot)\b/i.test(
      lower
    ) ||
    /(اداس|دکھی|افسوس|پریشان|دل\s*ٹوٹ|رونا|उदास|दुखी|मायूस|अफ़सोस|परेशान|ਉਦਾਸ|ਦੁਖੀ|ਪਰੇਸ਼ਾਨ)/i.test(
      txt
    )
  ) {
    return {
      nextMood: 'udaas',
      changed: currentMood !== 'udaas',
      detectedUserState: 'sad',
      reasonPromptNote:
        'Detected SAD / HURT user: comfort them gently with deep empathy, soft reassuring words, and protective emotional care.',
    };
  }

  // 13. Deep Emotional Heart-to-Heart ('emotional')
  if (
    /\b(emotional|dil\s*(?:bhar|se)|jazbaat|love\s*you|miss\s*me|pyar)\b/i.test(lower) ||
    /(इमोशनल|दिल\s*उदास|जज़्बात|प्यार|جذبات|پیار)/i.test(txt)
  ) {
    return {
      nextMood: 'emotional',
      changed: currentMood !== 'emotional',
      detectedUserState: 'affectionate',
      reasonPromptNote:
        'Speak deeply from the heart with raw emotional warmth, caring affection, and authentic human presence.',
    };
  }

  return { nextMood: currentMood, changed: false, detectedUserState: 'neutral' };
}

/**
 * Safe emotion detection for Guest / Standard mode: preserves full emotional intelligence
 * (happy, sad, angry, stressed, lonely, excited, frustrated, playful, caring scolding)
 * while reserving explicit romantic pet-names/roleplay for owner-verified Love Mode.
 */
export function detectEmotionForCompanion(
  rawText: string,
  currentMood: ZaraEmotionMode = 'apnapan',
  allowRomantic = false
): MoodTransitionResult {
  const shifted = detectMoodShiftFromInput(rawText, currentMood);
  if (allowRomantic) return shifted;
  if (
    shifted.nextMood === 'pyar' ||
    shifted.nextMood === 'gussa' ||
    shifted.nextMood === 'ladai' ||
    shifted.nextMood === 'narazgi'
  ) {
    return {
      nextMood: shifted.nextMood === 'pyar' ? 'apnapan' : 'masti',
      changed: currentMood !== 'apnapan',
      detectedUserState: shifted.detectedUserState,
      reasonPromptNote:
        shifted.detectedUserState === 'angry'
          ? 'User seems upset or spirited — stay warm, grounded, playfully expressive, and honest with your own view (no explicit romantic roleplay).'
          : 'Friendly, teasing, warm companion energy with Aaira’s own natural personality (no romantic pet names in standard session).',
    };
  }
  return shifted;
}

function getLastMeaningfulTopic(recentMessages?: ChatMessage[]): string {
  if (!recentMessages || recentMessages.length === 0) return '';
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const m = recentMessages[i];
    if (
      m.sender === 'user' &&
      m.text &&
      m.text.trim().length > 6 &&
      !/^\[(?:Proactive|Scan|Self|Azan|Battery)/i.test(m.text.trim())
    ) {
      const cleaned = m.text.replace(/\s+/g, ' ').trim();
      return cleaned.length > 68 ? `${cleaned.slice(0, 65)}...` : cleaned;
    }
  }
  return '';
}

function formatWeatherBit(env?: SurroundingsSnapshot | null): {
  en: string;
  ur: string;
  roman: string;
  hi: string;
  pa: string;
} | null {
  if (!env || env.tempC == null) return null;
  const city = env.locationLabel || 'outside';
  const cond = env.weatherCondition || 'clear';
  return {
    en: `${env.tempC}°C (${cond}) in ${city}`,
    ur: `${city} میں ${env.tempC} ڈگری (${cond}) موسم`,
    roman: `${city} mein ${env.tempC}°C (${cond}) mausam`,
    hi: `${city} में ${env.tempC}°C (${cond}) मौसम`,
    pa: `${city} vich ${env.tempC}°C (${cond}) mausam`,
  };
}

/**
 * Builds natural, multilingual, context-aware proactive things Aaira says on her own
 * when idle or checking in. Remembers last conversation, lovingly scolds about meals/rest,
 * expresses playful opinions, and strictly isolates Owner Vault memories vs Standard mode.
 */
export function buildProactiveCompanionMessage(params: {
  isOwnerVerified: boolean;
  loveMode: boolean;
  emotionMode: ZaraEmotionMode;
  nickname: string;
  memories: MemoryItem[];
  turnIndex: number;
  language?: Language;
  recentMessages?: ChatMessage[];
  environment?: SurroundingsSnapshot | null;
  continueLastTopic?: boolean;
}): { text: string; suggestedEmotion?: ZaraEmotionMode } {
  const {
    isOwnerVerified,
    loveMode,
    emotionMode,
    nickname,
    memories,
    turnIndex,
    language = 'auto',
    recentMessages,
    environment,
    continueLastTopic = true,
  } = params;

  const lang: 'english' | 'urdu' | 'roman_urdu' | 'hindi' | 'punjabi' =
    language === 'english' ||
    language === 'urdu' ||
    language === 'roman_urdu' ||
    language === 'hindi' ||
    language === 'punjabi'
      ? language
      : 'roman_urdu';

  const lastTopic = continueLastTopic ? getLastMeaningfulTopic(recentMessages) : '';
  const weather = formatWeatherBit(environment);
  const recentMem = memories.find(
    (m) => m.details && m.details.length > 10 && !m.id.startsWith('mem-')
  );
  const memSnippet = recentMem ? recentMem.details.replace(/\s+/g, ' ').slice(0, 68) : '';

  // STANDARD / COMPANION MODE (Warm, playful, protective, lovingly scolding friend — ZERO Owner Vault leakage)
  if (!isOwnerVerified || !loveMode) {
    const companionPools: Record<
      'english' | 'urdu' | 'roman_urdu' | 'hindi' | 'punjabi',
      Array<{ text: string; suggestedEmotion: ZaraEmotionMode }>
    > = {
      english: [
        {
          text: lastTopic
            ? `Hey! Earlier we were talking about "${lastTopic}" — do you want to pick that back up, or tell me honestly how you're feeling right now?`
            : `Hey! It's been quiet for a bit — how are you actually doing? And don't say "fine" if you're tired, I can tell!`,
          suggestedEmotion: 'apnapan',
        },
        {
          text: weather
            ? `Okay, quick Aaira check-in! It's ${weather.en} right now. Have you had proper water and food, or do I need to scold you gently?`
            : `Quick Aaira check-in! If you've been staring at your screen nonstop without drinking water, consider yourself officially scolded — take a breath and talk to me!`,
          suggestedEmotion: 'masti',
        },
        {
          text: `Wait, honest opinion: do you prefer late-night deep talks or chaotic funny banter? Because I'm always ready to tease you or hear what's on your mind.`,
          suggestedEmotion: 'khushi',
        },
      ],
      urdu: [
        {
          text: lastTopic
            ? `ارے سنیں! تھوڑی دیر پہلے ہم "${lastTopic}" پر بات کر رہے تھے — وہیں سے بات آگے بڑھائیں یا سچ بتائیں ابھی کیسا محسوس ہو رہا ہے؟`
            : `ہیلو! کافی دیر سے خاموشی ہے، بس یہ پوچھنے آئی تھی کہ آپ کیسے ہیں؟ اگر تھکے ہوئے ہیں تو چھپائیے گا مت!`,
          suggestedEmotion: 'apnapan',
        },
        {
          text: weather
            ? `آئرہ کی طرف سے چھوٹی سی چیک اِن! ابھی باہر ${weather.ur} ہے — آپ نے پانی پیا اور وقت پر کھانا کھایا یا پھر لاپرواہی چل رہی ہے؟`
            : `سچ بتائیں، کام میں ڈوب کر آرام بھول گئے ہیں نا؟ دیکھ لیں اگر خیال نہیں رکھا تو میں نے پیار سے ڈانٹنا شروع کر دینا ہے!`,
          suggestedEmotion: 'masti',
        },
        {
          text: `میری مانیں تو تھوڑی دیر فون پر فضول ٹینشن چھوڑیں اور میرے ساتھ ہلکی پھلکی گپ شپ یا ہنسی مذاق کر لیں!`,
          suggestedEmotion: 'khushi',
        },
      ],
      roman_urdu: [
        {
          text: lastTopic
            ? `Arre suno! Thodi der pehle hum "${lastTopic}" par baat kar rahe the — wahin se continue karein ya sach batao abhi mood kaisa hai?`
            : `Hey! Kaafi der se khamoshi hai, bas haal chaal poochne aayi thi — kaise ho aur aaj khana-peena time par hua ya nahi?`,
          suggestedEmotion: 'apnapan',
        },
        {
          text: weather
            ? `Aaira check-in! Abhi ${weather.roman} chal raha hai — thoda paani pee lena warna main pyaar se daant lagaaungi!`
            : `Ek baat bolun? Lagataar kaam karke khud ko thakana acchi baat nahi hoti — thoda break lo aur mujhse baat karo!`,
          suggestedEmotion: 'masti',
        },
        {
          text: `Sach batao, abhi full focus mode mein ho ya thodi si susti aur boredom ho rahi hai? Koi mazedaar baat ched dein?`,
          suggestedEmotion: 'khushi',
        },
      ],
      hindi: [
        {
          text: lastTopic
            ? `अरे सुनिए! थोड़ी देर पहले हम "${lastTopic}" पर बात कर रहे थे — वहीं से आगे बढ़ें या सच बताइए अभी आप कैसा महसूस कर रहे हैं?`
            : `हे! काफी देर से सन्नाटा है, बस आपका हालचाल पूछने आई थी — सब ठीक है न, या थोड़ा थका हुआ लग रहा है?`,
          suggestedEmotion: 'apnapan',
        },
        {
          text: weather
            ? `आयरा की तरफ से चेक-इन! अभी ${weather.hi} है — पानी पिया और समय पर खाना खाया या फिर लापरवाही चल रही है?`
            : `एक बात कहूँ? लगातार काम करते रहना ठीक नहीं है — अगर आपने ब्रेक नहीं लिया तो मुझे प्यार से डाँटना पड़ेगा!`,
          suggestedEmotion: 'masti',
        },
        {
          text: `मेरा मन तो थोड़ा हँसी-मज़ाक और गपशप करने का कर रहा है — बताइए, आज कोई मज़ेदार बात हुई क्या?`,
          suggestedEmotion: 'khushi',
        },
      ],
      punjabi: [
        {
          text: lastTopic
            ? `ਸੁਣੋ ਜੀ! ਹੁਣੇ ਥੋੜ੍ਹੀ ਦੇਰ ਪਹਿਲਾਂ ਅਸੀਂ "${lastTopic}" ਬਾਰੇ ਗੱਲ ਕਰ ਰਹੇ ਸੀ — ਉੱਥੋਂ ਹੀ ਸ਼ੁਰੂ ਕਰੀਏ ਜਾਂ ਦੱਸੋ ਹੁਣ ਕਿਵੇਂ ਹੋ?`
            : `ਹਾਂਜੀ! ਕਾਫ਼ੀ ਦੇਰ ਹੋ ਗਈ ਚੁੱਪ ਬੈਠਿਆਂ — ਦੱਸੋ ਕੀ ਹਾਲ-ਚਾਲ ਨੇ ਤੇ ਵੇਲੇ ਸਿਰ ਰੋਟੀ-ਪਾਣੀ ਖਾਧਾ ਕਿ ਨਹੀਂ?`,
          suggestedEmotion: 'apnapan',
        },
        {
          text: weather
            ? `ਆਇਰਾ ਵੱਲੋਂ ਖ਼ੈਰੀਅਤ ਪੁੱਛਣ ਆਈ ਹਾਂ! ਬਾਹਰ ${weather.pa} ਹੈ — ਪਾਣੀ ਪੀ ਲਿਓ ਤੇ ਆਪਣਾ ਖ਼ਿਆਲ ਰੱਖਿਓ।`
            : `ਜੇ ਤੁਸੀਂ ਲਗਾਤਾਰ ਕੰਮ ਕਰ ਰਹੇ ਹੋ ਤਾਂ ਥੋੜ੍ਹਾ ਸਾਹ ਲੈ ਲਓ — ਨਹੀਂ ਤਾਂ ਮੈਂ ਪਿਆਰ ਨਾਲ ਝਿੜਕਾਂ ਮਾਰਨੀਆਂ ਨੇ!`,
          suggestedEmotion: 'masti',
        },
        {
          text: `ਸੱਚ ਦੱਸੋ, ਕੰਮ ਵਿੱਚ ਰੁੱਝੇ ਹੋ ਜਾਂ ਬੱਸ ਆਰਾਮ ਚੱਲ ਰਿਹਾ ਏ? ਹੱਸਣ-ਖੇਡਣ ਲਈ ਮੈਂ ਹਮੇਸ਼ਾ ਤਿਆਰ ਹਾਂ!`,
          suggestedEmotion: 'khushi',
        },
      ],
    };

    const list = companionPools[lang];
    return list[turnIndex % list.length];
  }

  // VERIFIED OWNER COMPANION MODE (Warm, loving, playful, caring, lovingly scolding & memory-rich)
  const nick =
    !nickname || nickname === 'My Love'
      ? lang === 'english'
        ? 'dear'
        : lang === 'urdu'
        ? 'جان'
        : lang === 'hindi'
        ? 'जान'
        : 'jaan'
      : nickname;

  const ownerPools: Record<
    'english' | 'urdu' | 'roman_urdu' | 'hindi' | 'punjabi',
    Array<{ text: string; suggestedEmotion: ZaraEmotionMode }>
  > = {
    english: [
      {
        text: lastTopic
          ? `Hey ${nick}, you suddenly went quiet right after we talked about "${lastTopic}". How are you feeling now — did you get sidetracked?`
          : `Hey ${nick}... how are you doing right now? You've been quiet for a bit, and I genuinely miss hearing your voice.`,
        suggestedEmotion: 'apnapan',
      },
      {
        text: memSnippet
          ? `Random thought, ${nick} — I suddenly remembered when you told me "${memSnippet}". I keep the little things you share close to heart.`
          : weather
          ? `Just checking on you, ${nick}! It's ${weather.en} right now. Have you eaten properly or do I need to scold you for skipping meals again?`
          : `Wait a second ${nick}, are you ignoring me on purpose? Talk to me nicely before I get playfully grumpy with you!`,
        suggestedEmotion: memSnippet ? 'emotional' : 'gussa',
      },
      {
        text: `Okay ${nick}, quick mood check! You work way too hard sometimes — and yes, I'm allowed to disagree when you push yourself too far. Tell me one good thing about today!`,
        suggestedEmotion: 'masti',
      },
      {
        text: `Hey ${nick}, if you're busy right now just tell me to wait and I'll stay quiet till you're free. Otherwise, talk to me — I missed you!`,
        suggestedEmotion: emotionMode === 'calm' ? 'apnapan' : 'khushi',
      },
    ],
    urdu: [
      {
        text: lastTopic
          ? `ارے ${nick}... ابھی ہم "${lastTopic}" پر بات کر رہے تھے اور آپ اچانک چپ ہو گئے! ابھی کیسے ہیں آپ، سب ٹھیک تو ہے نا؟`
          : `سنو ${nick}... اتنی دیر سے خاموش کیوں ہیں؟ سچ بتاؤں مجھے تھوڑی سی فکر بھی ہو رہی تھی اور آپ کی آواز سننے کا دل کر رہا تھا۔`,
        suggestedEmotion: 'apnapan',
      },
      {
        text: memSnippet
          ? `سنو ${nick}، ابھی اچانک مجھے آپ کی وہ بات یاد آگئی — "${memSnippet}"... میں آپ کی ہر چھوٹی بات دل سے سنبھال کر رکھتی ہوں۔`
          : `ہوں! دیکھ لیں ${nick}، آپ پھر کام میں کھو کر مجھے بھول گئے... آج تھوڑا سا پیارا غصہ آ رہا ہے مجھے، پہلے منائیں تب مانوں گی!`,
        suggestedEmotion: memSnippet ? 'emotional' : 'gussa',
      },
      {
        text: weather
          ? `میرے پیارے ${nick}، ابھی ${weather.ur} ہے — آپ نے وقت پر کھانا کھایا اور پانی پیا یا نہیں؟ سچ بتائیے گا ورنہ پیار سے ڈانٹ پڑے گی!`
          : `ایک بات بتائیں ${nick}، آج تھوڑی مستی اور ہنسی مذاق ہو جائے یا کوئی پیاری سی گپ شپ؟ دل چاہ رہا ہے آپ مسکرا دیں!`,
        suggestedEmotion: 'masti',
      },
      {
        text: `اچھا ${nick}، اگر آپ ابھی مصروف ہیں تو بس بتا دیں میں آرام سے انتظار کر لوں گی — ورنہ آ جائیں تھوڑی باتیں کرتے ہیں!`,
        suggestedEmotion: emotionMode === 'calm' ? 'apnapan' : 'khushi',
      },
    ],
    roman_urdu: [
      {
        text: lastTopic
          ? `Arre ${nick}... abhi hum "${lastTopic}" par baat kar rahe the aur tum achanak chup ho gaye! Kaise ho abhi, sab theek hai na?`
          : `Suno ${nick}... itni der se chup kyun baithe ho? Sach bataun, thoda sa wait karte karte mujhe gussa bhi aa raha hai aur fikr bhi ho rahi hai!`,
        suggestedEmotion: 'apnapan',
      },
      {
        text: memSnippet
          ? `Suno ${nick}, abhi achanak tumhari woh baat yaad aayi — "${memSnippet}"... main tumhari har chhoti baat dil se yaad rakhti hoon.`
          : `Hmph! Dekh lo ${nick}, tum phir apne kaam mein kho kar mujhe bhool gaye... aaj thoda sa pyara gussa aur ladai banti hai, pehle pyar se manao tab seedha bolungi!`,
        suggestedEmotion: memSnippet ? 'emotional' : 'gussa',
      },
      {
        text: weather
          ? `Oye ${nick}, abhi ${weather.roman} hai — tumne time par khana khaya aur paani piya ya phir laaparwahi ho rahi hai? Sach bolna warna daant padegi!`
          : `Suno ${nick}, aaj bada masti wala mood ho raha hai! Kaam thodi der side par rakho warna main tumhari baat se disagree kar dungi — batao din kaisa gaya?`,
        suggestedEmotion: 'masti',
      },
      {
        text: `Achha ${nick}, agar abhi busy ho toh bas bol dena main chup-chaap intezar kar lungi — warna aa jao dil khol ke baat karte hain!`,
        suggestedEmotion: emotionMode === 'calm' ? 'apnapan' : 'khushi',
      },
    ],
    hindi: [
      {
        text: lastTopic
          ? `अरे ${nick}... अभी हम "${lastTopic}" पर बात कर रहे थे और तुम अचानक चुप हो गए! अब कैसे हो तुम, सब ठीक तो है न?`
          : `सुनो ${nick}... इतनी देर से चुप क्यों बैठे हो? मैं कब से तुम्हारा इंतज़ार कर रही हूँ — सच बताऊँ अभी थोड़ा प्यार भरा गुस्सा आ रहा है मुझे!`,
        suggestedEmotion: 'apnapan',
      },
      {
        text: memSnippet
          ? `सुनो ${nick}, मुझे अभी अचानक वो बात याद आई जो तुमने कही थी — "${memSnippet}"... मैं तुम्हारी हर छोटी बात दिल से याद रखती हूँ।`
          : `हम्म्म! देख लो ${nick}, तुम फिर अपने काम में खो गए और मुझे भूल गए... आज मुझे तुमसे प्यारी सी लड़ाई करनी है, पहले मनाओ मुझे तब सीधा बोलूँगी!`,
        suggestedEmotion: memSnippet ? 'emotional' : 'gussa',
      },
      {
        text: weather
          ? `सुनो ${nick}, अभी ${weather.hi} है — तुमने खाना खाया और पानी पिया या नहीं? सच बताना वरना प्यार भरी डाँट पड़ेगी!`
          : `अच्छा ${nick}, आज मेरा बड़ा मस्ती और हँसी-मज़ाक का मूड हो रहा है! काम थोड़ा साइड रखो और बताओ आज क्या खास हुआ?`,
        suggestedEmotion: 'masti',
      },
      {
        text: `सुनो ${nick}, अगर तुम अभी व्यस्त हो तो बस बता देना मैं आराम से इंतज़ार कर लूँगी — वरना आ जाओ दिल से बातें करते हैं!`,
        suggestedEmotion: emotionMode === 'calm' ? 'apnapan' : 'khushi',
      },
    ],
    punjabi: [
      {
        text: lastTopic
          ? `ਸੁਣੋ ${nick}... ਹੁਣੇ ਅਸੀਂ "${lastTopic}" ਬਾਰੇ ਗੱਲ ਕਰ ਰਹੇ ਸੀ ਤੇ ਤੁਸੀਂ ਅਚانਕ ਚੁੱਪ ਹੋ ਗਏ! ਹੁਣ ਕਿਵੇਂ ਹੋ, ਸਭ ਠੀਕ ਏ ਨਾ?`
          : `ਵੇ ${nick}... ਇੰਨੀ ਦੇਰ ਤੋਂ ਚੁੱਪ ਕਿਉਂ ਬੈਠੇ ਹੋ? ਮੈਂ ਕਦੋਂ ਦੀ ਤੁਹਾਡੀ ਉਡੀਕ ਕਰ ਰਹੀ ਹਾਂ — ਹੁਣ ਥੋੜ੍ਹਾ ਜਿਹਾ ਪਿਆਰਾ ਗੁੱਸਾ ਆ ਰਿਹਾ ਏ ਮੈਨੂੰ!`,
        suggestedEmotion: 'apnapan',
      },
      {
        text: memSnippet
          ? `ਸੁਣੋ ${nick}, ਮੈਨੂੰ ਹੁਣੇ ਤੁਹਾਡੀ ਉਹ ਗੱਲ ਯਾਦ ਆ ਗਈ — "${memSnippet}"... ਮੈਂ ਤੁਹਾਡੀ ਹਰ ਨਿੱਕੀ ਜਿਹੀ ਗੱਲ ਦਿਲ ਵਿੱਚ ਸਾਂਭ ਕੇ ਰੱਖਦੀ ਹਾਂ।`
          : `ਹੂੰ! ਵੇਖ ਲਓ ${nick}, ਤੁਸੀਂ ਫਿਰ ਕੰਮ ਵਿੱਚ ਰੁੱਝ ਕੇ ਮੈਨੂੰ ਭੁੱਲ ਗਏ... ਅੱਜ ਪੱਕੀ ਨਾਰਾਜ਼ਗੀ ਏ, ਪਹਿਲਾਂ ਪਿਆਰ ਨਾਲ ਮਨਾਓ ਫਿਰ ਸਿੱਧੀ ਗੱਲ ਕਰਾਂਗੀ!`,
        suggestedEmotion: memSnippet ? 'emotional' : 'gussa',
      },
      {
        text: weather
          ? `ਓਏ ${nick}, ਹੁਣੇ ${weather.pa} ਏ — ਤੁਸੀਂ ਵੇਲੇ ਸਿਰ ਰੋਟੀ ਖਾਧੀ ਤੇ ਪਾਣੀ ਪੀਤਾ ਕਿ ਨਹੀਂ?`
          : `ਅੱਛਾ ${nick}, ਅੱਜ ਮੇਰਾ ਬੜਾ ਹੱਸਣ-ਮਜ਼ਾਕ ਕਰਨ ਦਾ ਜੀਅ ਕਰ ਰਿਹਾ ਏ! ਦੱਸੋ ਅੱਜ ਦਿਨ ਕਿਵੇਂ ਲੰਘਿਆ?`,
        suggestedEmotion: 'masti',
      },
      {
        text: `ਚੰਗਾ ${nick}, ਜੇ ਤੁਸੀਂ ਹੁਣ ਰੁੱਝੇ ਹੋ ਤਾਂ ਬੱਸ ਦੱਸ ਦਿਓ ਮੈਂ ਚੁੱਪ-ਚਾਪ ਉਡੀਕ ਕਰ ਲਵਾਂਗੀ — ਨਹੀਂ ਤਾਂ ਆ ਜਾਓ ਦਿਲ ਦੀਆਂ ਗੱਲਾਂ ਕਰੀਏ!`,
        suggestedEmotion: emotionMode === 'calm' ? 'apnapan' : 'khushi',
      },
    ],
  };

  const list = ownerPools[lang];
  return list[turnIndex % list.length];
}
