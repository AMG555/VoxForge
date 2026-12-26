/**
 * Multilingual Voice Cloning Calibration Scripts
 *
 * Curated, phonetically balanced studio passages (10–18 seconds at natural
 * conversational speed, always safely inside the 20s neural reference window).
 * Reading a known native-language script supplies ground-truth `reference_transcript`
 * alignment while spanning wide vowel, plosive, sibilant, liquid, and pitch range.
 */

export interface CalibrationScript {
  id: string;
  langKey: string;
  langLabel: string;
  styleLabel: string;
  text: string;
  targetSecondsRange: [number, number];
  wordCount: number;
  isFallbackEnglish?: boolean;
}

interface RawScriptEntry {
  styleLabel: string;
  text: string;
  targetSecondsRange?: [number, number];
}

const RAW_CALIBRATION_BANK: Record<string, { label: string; scripts: RawScriptEntry[] }> = {
  'en-us': {
    label: 'English (US)',
    scripts: [
      {
        styleLabel: 'Warm Narrative · Balanced Phonemes',
        text: 'Early this morning, pale amber sunlight drifted across the studio desk as rain tapped softly against the tall glass window. "Have you checked the clarity of every syllable?" Sarah asked with a quiet smile, pausing to hear the crisp room tone settle.',
        targetSecondsRange: [11, 16],
      },
      {
        styleLabel: 'Studio Articulation · Numbers & Intonation',
        text: 'Five bright beacons glowed above the harbor bridge while twenty-four brisk cargo vessels glided through calm blue water. Whether whispering close to the microphone or projecting clearly across a crowded hall, balanced breath shapes every vibrant phrase.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  'en-gb': {
    label: 'English (UK)',
    scripts: [
      {
        styleLabel: 'Clear British Cadence',
        text: 'Good morning from the Thames. Notice how crisp alveolar consonants, unhurried pauses, and rich warm vowels bring story narration to life. Would you believe this calm coastal breeze carried chimes all the way from St. Paul’s Cathedral?',
        targetSecondsRange: [11, 16],
      },
      {
        styleLabel: 'Conversational Studio Contrast',
        text: 'Seven classic volumes rested neatly beside the brass barometer on the oak shelf. Taking one measured breath before each clause lets subtle inflection, sharp plosives, and gentle cadence shine through without straining your natural register.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  'en-in': {
    label: 'English (India)',
    scripts: [
      {
        styleLabel: 'Neutral Indian English Cadence',
        text: 'Good morning from Bengaluru. Outside the studio window, fresh monsoon showers cooled the quiet avenue while warm filter coffee steamed beside the console. Can you hear how steady rhythm and clear articulation keep every phrase crisp and natural?',
        targetSecondsRange: [11, 16],
      },
      {
        styleLabel: 'Informative Presentation Mix',
        text: 'Between six thirty and seven forty-five this evening, three passenger express trains crossed the Konkan bridge without delay. Speaking in an easy conversational tone ensures authentic timbre, balanced resonance, and expressive clarity across both questions and statements.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  'en-au': {
    label: 'English (Australia)',
    scripts: [
      {
        styleLabel: 'Relaxed Australian Studio',
        text: 'Morning from Sydney Harbour. Sunlight shimmered over the bright ferries as brisk salty air swept past the promenade. Notice how relaxed rising inflection, clean consonants, and natural pacing give conversational voiceovers an unmistakable human warmth.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  ml: {
    label: 'Malayalam (മലയാളം)',
    scripts: [
      {
        styleLabel: 'Malayalam Natural Studio Passage',
        text: 'ഇന്ന് രാവിലെ മുതൽ മഴ പെയ്യുന്നുണ്ടെങ്കിലും സ്റ്റുഡിയോയിലെ ശബ്ദം വളരെ വ്യക്തവും സ്വാഭാവികവുമാണ്. പുസ്തകങ്ങൾ തുറന്ന് പതുക്കെ വായിക്കുമ്പോൾ ഓരോ അക്ഷരവും ചെറിയ താള വ്യത്യാസവും വ്യക്തമായി കേൾക്കാം. നിങ്ങൾക്ക് ഈ സ്വരം ഇഷ്ടമായോ?',
        targetSecondsRange: [12, 18],
      },
      {
        styleLabel: 'Malayalam Conversational & Phoneme Mix',
        text: 'പ്രഭാതവെയിലിൽ കായലിന്റെ തീരത്തുകൂടി നടക്കുമ്പോൾ കാറ്റും തിരമാലകളും ചേർന്ന് മനോഹരമായൊരു സംഗീതം തീർക്കുന്നു. നാല് ചെറിയ പക്ഷികൾ മരക്കൊമ്പിലിരുന്ന് ഉച്ചത്തിൽ പാടുന്നത് കേട്ട് അവൻ സന്തോഷത്തോടെ പുഞ്ചിരിച്ചു.',
        targetSecondsRange: [12, 18],
      },
    ],
  },
  'ml-latn': {
    label: 'Manglish (Malayalam Romanized)',
    scripts: [
      {
        styleLabel: 'Natural Bilingual Manglish Flow',
        text: 'Innu ravile nalla thanutha kaattum cheriya mazhayum undayirunnu, pakshe studio recording valare clear aayittanu kittunnathu. Oru cup kattan chaya kudichittanu njan ee script vaayikkunnathu. Ningalkku voice quality engane thonnunnu?',
        targetSecondsRange: [11, 17],
      },
    ],
  },
  hi: {
    label: 'Hindi (हिन्दी)',
    scripts: [
      {
        styleLabel: 'Hindi Warm Narrative Passage',
        text: 'सुबह की हल्की धूप में खिड़की के बाहर हरे पेड़ लहरा रहे थे और कमरे में शांत संगीत गूंज रहा था। धीरे और स्पष्ट स्वर में बोलने से हर शब्द की मिठास और गहराई साफ़ सुनाई देती है। क्या यह आवाज़ बिल्कुल स्वाभाविक लगती है?',
        targetSecondsRange: [11, 17],
      },
      {
        styleLabel: 'Hindi Articulation & Vowel Coverage',
        text: 'शाम साढ़े पाँच बजे स्टेशन से तीन तेज़ गाड़ियाँ रवाना हुईं और यात्रियों के चेहरों पर सुकून भरी मुस्कान झलक रही थी। सही विराम और संतुलित सांस के साथ पढ़ा गया हर वाक्य स्वर की असली पहचान उभारता है।',
        targetSecondsRange: [11, 17],
      },
    ],
  },
  'hi-latn': {
    label: 'Hinglish (Hindi Romanized)',
    scripts: [
      {
        styleLabel: 'Natural Bilingual Hinglish Flow',
        text: 'Aaj subah mausam kaafi suhavana tha aur hawa mein thandak thi. Jab aap bina kisi jaldbazi ke aaram se microphone ke saamne bolte hain, toh har shabd ekdum saaf aur natural record hota hai. Kya aapko yeh tone pasand aayi?',
        targetSecondsRange: [11, 17],
      },
    ],
  },
  ta: {
    label: 'Tamil (தமிழ்)',
    scripts: [
      {
        styleLabel: 'Tamil Clear Phonetic Passage',
        text: 'காலை இளவெயில் சாளரத்தின் வழியே உள்ளே நுழைய, அமைதியான அறையில் தெளிவான குரலில் படிக்கத் தொடங்கினோம். ஒவ்வொரு எழுத்தும் ஏற்ற இறக்கமும் இயல்பாக ஒலிக்கும் போது கதை சொல்லல் மிகவும் உயிரோட்டமாக இருக்கும். இந்த உச்சரிப்பு தெளிவாக இருக்கிறதா?',
        targetSecondsRange: [12, 18],
      },
      {
        styleLabel: 'Tamil Story & Consonants Balance',
        text: 'கடற்கரைச் சாலையில் வீசிய மெல்லிய காற்றில் ஐந்து சிறிய படகுகள் அலைகளில் அசைந்து சென்றன. இயல்பான மூச்சும் சீரான வேகமும் குரலின் தனித்துவத்தை அழகாக வெளிப்படுத்துகின்றன.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  'ta-latn': {
    label: 'Tanglish (Tamil Romanized)',
    scripts: [
      {
        styleLabel: 'Natural Bilingual Tanglish Flow',
        text: 'Innaikku kaalaiyil mazhai ninnathum kaathu romba chill-aa veesuchu. Namma studio mike munnadi medhuva pesinaale voice romba clear-aa natural-aa record aagum. Indha audio quality eppadi irukku?',
        targetSecondsRange: [10, 16],
      },
    ],
  },
  te: {
    label: 'Telugu (తెలుగు)',
    scripts: [
      {
        styleLabel: 'Telugu Expressive Calibration',
        text: 'ఉదయాన్నే వెచ్చని సూర్యకిరణాలు కిటికీలోంచి లోపలికి రాగానే, ప్రశాంతమైన స్టూడియోలో స్పష్టమైన స్వరంతో చదవడం ప్రారంభించాము. సరైన విరామం మరియు సహజమైన ఊపిరితో పలికే ప్రతి పదం ఎంతో మధురంగా వినిపిస్తుంది. ఈ ధ్వని మీకు నచ్చిందా?',
        targetSecondsRange: [12, 18],
      },
    ],
  },
  kn: {
    label: 'Kannada (ಕನ್ನಡ)',
    scripts: [
      {
        styleLabel: 'Kannada Rich Vowel & Stop Balance',
        text: 'ಮುಂಜಾನೆಯ ತಂಪಾದ ಗಾಳಿಯಲ್ಲಿ ಕಿಟಕಿಯ ಹೊರಗೆ ಹಸಿರು ಮರಗಳು ತೂಗಾಡುತ್ತಿದ್ದವು. ನಿಧಾನವಾಗಿ ಮತ್ತು ಸ್ಪಷ್ಟವಾಗಿ ಓದಿದಾಗ ಪ್ರತಿಯೊಂದು ಅಕ್ಷರ ಹಾಗೂ ಸ್ವರದ ಏರಿಳಿತ ಅತ್ಯಂತ ಸಹಜವಾಗಿ ದಾಖಲಾಗುತ್ತದೆ. ಈ ಧ್ವನಿ ನಿಮಗೆ ಸ್ಪಷ್ಟವಾಗಿ ಕೇಳಿಸುತ್ತಿದೆಯೇ?',
        targetSecondsRange: [12, 18],
      },
    ],
  },
  bn: {
    label: 'Bengali (বাংলা)',
    scripts: [
      {
        styleLabel: 'Bengali Warm Narrative',
        text: 'ভোরের নরম আলো জানালার কাঁচ পেরিয়ে ঘরে এসে পড়ল, আর শান্ত পরিবেশে কথা বলার সুর যেন আরও মধুর হয়ে উঠল। প্রতিটি শব্দের স্পষ্ট উচ্চারণ আর স্বাভাবিক ছন্দ কণ্ঠস্বরের আসল গভীরতা তুলে ধরে। আপনার কি এই স্বরটি স্পষ্ট মনে হচ্ছে?',
        targetSecondsRange: [12, 18],
      },
    ],
  },
  mr: {
    label: 'Marathi (मराठी)',
    scripts: [
      {
        styleLabel: 'Marathi Clear Studio Reading',
        text: 'सकाळच्या कोवळ्या उन्हात खिडकीबाहेर हिरवी झाडे डोलत होती आणि खोलीत शांत वातावरण होते. संथ आणि स्पष्ट स्वरात वाचल्यामुळे प्रत्येक शब्दाचा उच्चार आणि आवाजाची लय अतिशय नैसर्गिक जाणवते. हा आवाज तुम्हाला कसा वाटला?',
        targetSecondsRange: [12, 18],
      },
    ],
  },
  gu: {
    label: 'Gujarati (ગુજરાતી)',
    scripts: [
      {
        styleLabel: 'Gujarati Balanced Calibration',
        text: 'સવારના સોનેરી તડકામાં બારીની બહાર શાંત પવન લહેરાતો હતો અને સ્ટુડિયોમાં મીઠો રણકાર ગુંજી રહ્યો હતો. સહજ ગતિ અને સ્પષ્ટ ઉચ્ચારણ સાથે બોલાયેલું દરેક વાક્ય અવાજની સાચી ઓળખ પ્રગટ કરે છે.',
        targetSecondsRange: [11, 17],
      },
    ],
  },
  pa: {
    label: 'Punjabi (ਪੰਜਾਬੀ)',
    scripts: [
      {
        styleLabel: 'Punjabi Studio Passage',
        text: 'ਸਵੇਰ ਦੀ ਸੁਨਹਿਰੀ ਧੁੱਪ ਵਿੱਚ ਖਿੜਕੀ ਦੇ ਬਾਹਰ ਠੰਢੀ ਹਵਾ ਵਗ ਰਹੀ ਸੀ ਅਤੇ ਕਮਰੇ ਵਿੱਚ ਸ਼ਾਂਤੀ ਸੀ। ਸਹਿਜ ਰਫ਼ਤਾਰ ਅਤੇ ਸਾਫ਼ ਉਚਾਰਨ ਨਾਲ ਬੋਲਿਆ ਹਰ ਸ਼ਬਦ ਆਵਾਜ਼ ਦੀ ਕੁਦਰਤੀ ਗਹਿਰਾਈ ਨੂੰ ਉਭਾਰਦਾ ਹੈ।',
        targetSecondsRange: [11, 17],
      },
    ],
  },
  ur: {
    label: 'Urdu (اردو)',
    scripts: [
      {
        styleLabel: 'Urdu Expressive Reading',
        text: 'صبح کی سنہری دھوپ میں کھڑکی کے باہر ٹھنڈی ہوا چل رہی تھی اور کمرے میں پُرسکون خاموشی تھی۔ ٹھہرے ہوئے انداز اور واضح تلفظ کے ساتھ پڑھا گیا ہر جملہ آواز کی فطری خوبصورتی کو نکھارتا ہے۔ کیا یہ صدا آپ کو صاف سنائی دے رہی ہے؟',
        targetSecondsRange: [12, 18],
      },
    ],
  },
  ar: {
    label: 'Arabic (العربية)',
    scripts: [
      {
        styleLabel: 'Arabic Clear Articulation Passage',
        text: 'في صباحٍ هادئٍ تسللت خيوط الشمس الذهبية عبر نافذة الاستوديو، بينما امتزج وضوح المخارج العربية بالانسيابية الطبيعية في الأداء الصوتي. هل تلاحظ كيف يمنح التنفس المتوازن كل جملةٍ دفئاً وعمقاً حقيقياً؟',
        targetSecondsRange: [11, 17],
      },
      {
        styleLabel: 'Arabic Conversational Balance',
        text: 'ثلاث مراكب صغيرة أبحرت بهدوء عبر الميناء الأزرق مع نسيم الفجر العليل، حاملةً أخبار الرحلة الجديدة إلى القرية المجاورة قبل حلول المساء.',
        targetSecondsRange: [10, 15],
      },
    ],
  },
  zh: {
    label: 'Mandarin (中文)',
    scripts: [
      {
        styleLabel: 'Mandarin Tonal & Syllable Calibration',
        text: '清晨的第一缕阳光洒在安静的录音室桌面上，窗外微风轻轻吹过树梢。用平稳自然的语速朗读这段文字，可以让四个声调的高低起伏和清晰的辅音吐字完整保留下来，你觉得声音清晰吗？',
        targetSecondsRange: [11, 16],
      },
      {
        styleLabel: 'Mandarin Conversational Warmth',
        text: '下午三点半，五位朋友围坐在暖黄色的灯光下品尝新茶，聊起旅行路上遇到的有趣故事，笑声与温和的讲述声交织在一起。',
        targetSecondsRange: [10, 15],
      },
    ],
  },
  'zh-hk': {
    label: 'Cantonese (粵語)',
    scripts: [
      {
        styleLabel: 'Cantonese Nine-Tone Calibration',
        text: '早晨！今日維港海面吹住微微海風，陽光映照喺平靜嘅水面上顯得格外舒服。用自然平穩嘅語氣慢慢讀出呢段文字，可以令粵語九聲六調同咬字細節更加準確自然。',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  ja: {
    label: 'Japanese (日本語)',
    scripts: [
      {
        styleLabel: 'Japanese Pitch-Accent & Rhythm',
        text: '静かなスタジオの窓から柔らかい朝の光が差し込み、心地よい風が部屋を吹き抜けていきます。自然な息継ぎと落ち着いたイントネーションを意識して話すことで、声の温かみやクリアな発音が美しく再現されます。聞こえ方はいかがでしょうか？',
        targetSecondsRange: [12, 18],
      },
      {
        styleLabel: 'Japanese Narrative Contrast',
        text: '夕方五時になると、港の灯台に明かりが灯り、三隻の小さな船がゆっくりと岸へ戻ってきました。一つひとつの言葉を丁寧に紡ぐと、語りかけるような響きが生まれます。',
        targetSecondsRange: [10, 15],
      },
    ],
  },
  ko: {
    label: 'Korean (한국어)',
    scripts: [
      {
        styleLabel: 'Korean Consonant & Vowel Clarity',
        text: '맑은 아침 햇살이 창문을 통해 스튜디오 안으로 부드럽게 스며들고 있습니다. 편안한 호흡과 자연스러운 억양으로 문장을 또박또박 읽으면 목소리의 고유한 음색과 세밀한 울림이 선명하게 담깁니다. 지금 소리가 잘 들리시나요?',
        targetSecondsRange: [11, 17],
      },
    ],
  },
  fr: {
    label: 'French (Français)',
    scripts: [
      {
        styleLabel: 'French Nasal Vowels & Liaisons',
        text: 'Ce matin, une lumière dorée éclaire doucement le studio tandis qu’une brise légère caresse les toits de Paris. Prenez le temps d’articuler chaque syllabe avec naturel et fluidité : entendez-vous la chaleur de cette intonation équilibrée ?',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  de: {
    label: 'German (Deutsch)',
    scripts: [
      {
        styleLabel: 'German Consonants & Cadence',
        text: 'Am frühen Morgen fällt warmes Licht durch das hohe Studiofenster, während draußen ein ruhiger Wind durch die Bäume zieht. Durch klares Aussprechen von Konsonanten und natürliche Atempausen bleibt der eigene Klangcharakter besonders lebendig.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  es: {
    label: 'Spanish (Español)',
    scripts: [
      {
        styleLabel: 'Spanish Expressive Narrative',
        text: 'Esta mañana la luz dorada entró suavemente por la ventana del estudio mientras una brisa fresca recorría toda la avenida. Al hablar con ritmo natural y pausas claras, cada vocal abierta y cada matiz expresivo suenan auténticos, ¿verdad?',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  it: {
    label: 'Italian (Italiano)',
    scripts: [
      {
        styleLabel: 'Italian Melodic Cadence',
        text: 'Questa mattina una luce calda illumina lo studio di registrazione mentre il vento leggero accarezza la piazza. Parlare con respiro naturale e chiara articolazione permette alle vocali aperte e all’intonazione espressiva di emergere con autenticità.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  pt: {
    label: 'Portuguese (Português)',
    scripts: [
      {
        styleLabel: 'Portuguese Nasal & Melodic Balance',
        text: 'Nesta manhã tranquila, a luz dourada entrou pela janela do estúdio enquanto uma brisa suave soprava sobre o jardim. Quando falamos com ritmo natural e pausas bem medidas, cada vogal e entonação soam muito mais reais.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  ru: {
    label: 'Russian (Русский)',
    scripts: [
      {
        styleLabel: 'Russian Intonation & Articulation',
        text: 'Утренний солнечный свет мягко ложится на стол в тихой студии, а за окном шелестит лёгкий ветер. Спокойное дыхание и чёткое произношение каждого звука помогают передать естественную глубину и выразительность вашего голоса.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  tr: {
    label: 'Turkish (Türkçe)',
    scripts: [
      {
        styleLabel: 'Turkish Vowel Harmony Calibration',
        text: 'Bu sabah gün ışığı stüdyonun penceresinden içeri yumuşak bir şekilde süzülürken dışarıda hafif bir rüzgar esiyordu. Doğal bir nefes ve dengeli tonlamayla okunan her cümle, sesinizin özgün sıcaklığını net biçimde yansıtır.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  vi: {
    label: 'Vietnamese (Tiếng Việt)',
    scripts: [
      {
        styleLabel: 'Vietnamese Six-Tone Calibration',
        text: 'Buổi sáng hôm nay, ánh nắng dịu nhẹ chiếu qua khung cửa sổ phòng thu khi làn gió mát thổi qua hàng cây xanh. Khi đọc tự nhiên và ngắt nghỉ rõ ràng, từng thanh điệu trầm bổng của giọng nói sẽ hiện lên thật ấm áp.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  th: {
    label: 'Thai (ภาษาไทย)',
    scripts: [
      {
        styleLabel: 'Thai Tonal Clarity Passage',
        text: 'เช้านี้แสงแดดอ่อนๆ ส่องผ่านหน้าต่างเข้ามาในห้องบันทึกเสียงอย่างเงียบสงบ การพูดด้วยจังหวะที่เป็นธรรมชาติและออกเสียงวรรณยุกต์ให้ชัดเจน จะช่วยให้เสียงโคลนมีความอบอุ่นและสมจริงยิ่งขึ้น',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  id: {
    label: 'Indonesian (Bahasa Indonesia)',
    scripts: [
      {
        styleLabel: 'Indonesian Studio Calibration',
        text: 'Pagi ini cahaya matahari masuk dengan lembut melalui jendela studio sementara angin sejuk berhembus pelan di luar. Berbicara dengan tempo alami dan artikulasi yang jelas membantu menangkap karakter vokal dan kehangatan suara Anda.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  nl: {
    label: 'Dutch (Nederlands)',
    scripts: [
      {
        styleLabel: 'Dutch Clear Studio Passage',
        text: 'Vanochtend viel zacht licht door het hoge raam van de studio terwijl buiten een frisse wind door de bomen waaide. Rustig ademen en natuurlijk articuleren zorgt ervoor dat elke klank en intonatie helder en levendig klinkt.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
  pl: {
    label: 'Polish (Polski)',
    scripts: [
      {
        styleLabel: 'Polish Sibilants & Cadence',
        text: 'Dziś rano ciepłe promienie słońca wpadły przez okno studia, gdy za szybą delikatnie szumiał wiatr. Naturalne tempo i wyraźna artykulacja sprawiają, że każda głoska oraz barwa głosu brzmią czysto i niezwykle autentycznie.',
        targetSecondsRange: [11, 16],
      },
    ],
  },
};

const ALIAS_KEY_MAP: Record<string, string> = {
  auto: 'en-us',
  yue: 'zh-hk',
  cmn: 'zh',
  zho: 'zh',
  'zh-cn': 'zh',
  'zh-tw': 'zh',
  'zh-sg': 'zh',
  mal: 'ml',
  hin: 'hi',
  tam: 'ta',
  tel: 'te',
  kan: 'kn',
  ben: 'bn',
  mar: 'mr',
  guj: 'gu',
  pan: 'pa',
  urd: 'ur',
  arb: 'ar',
  arz: 'ar',
  jpn: 'ja',
  kor: 'ko',
  fra: 'fr',
  deu: 'de',
  spa: 'es',
  ita: 'it',
  por: 'pt',
  rus: 'ru',
  tur: 'tr',
  vie: 'vi',
  tha: 'th',
  ind: 'id',
  nld: 'nl',
  pol: 'pl',
};

function countScriptWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  // For CJK scripts without spaces, estimate character-cluster count (~2 chars per word unit)
  const spaceTokens = trimmed.split(/\s+/).filter(Boolean);
  if (spaceTokens.length <= 3 && trimmed.length > 24) {
    return Math.max(spaceTokens.length, Math.round(trimmed.length / 3));
  }
  return spaceTokens.length;
}

export function resolveCalibrationLangKey(langCode?: string): {
  key: string;
  isFallbackEnglish: boolean;
} {
  const raw = (langCode || 'AUTO').trim().toLowerCase().replaceAll('_', '-');
  if (!raw || raw === 'auto') {
    return { key: 'en-us', isFallbackEnglish: false };
  }
  if (RAW_CALIBRATION_BANK[raw]) {
    return { key: raw, isFallbackEnglish: false };
  }
  if (ALIAS_KEY_MAP[raw] && RAW_CALIBRATION_BANK[ALIAS_KEY_MAP[raw]]) {
    return { key: ALIAS_KEY_MAP[raw], isFallbackEnglish: false };
  }
  const base = raw.split('-')[0];
  if (RAW_CALIBRATION_BANK[base]) {
    return { key: base, isFallbackEnglish: false };
  }
  if (ALIAS_KEY_MAP[base] && RAW_CALIBRATION_BANK[ALIAS_KEY_MAP[base]]) {
    return { key: ALIAS_KEY_MAP[base], isFallbackEnglish: false };
  }
  return { key: 'en-us', isFallbackEnglish: true };
}

export function getCalibrationScripts(langCode?: string): CalibrationScript[] {
  const { key, isFallbackEnglish } = resolveCalibrationLangKey(langCode);
  const entry = RAW_CALIBRATION_BANK[key] || RAW_CALIBRATION_BANK['en-us'];
  return entry.scripts.map((s, idx) => ({
    id: `${key}-cal-${idx + 1}`,
    langKey: key,
    langLabel: entry.label,
    styleLabel: s.styleLabel,
    text: s.text,
    targetSecondsRange: s.targetSecondsRange || [10, 16],
    wordCount: countScriptWords(s.text),
    isFallbackEnglish,
  }));
}

export function getCalibrationScript(langCode?: string, index = 0): CalibrationScript {
  const scripts = getCalibrationScripts(langCode);
  const safeIndex = ((index % scripts.length) + scripts.length) % scripts.length;
  return scripts[safeIndex];
}

/** Return true if `text` exactly matches any built-in guided calibration script. */
export function isBuiltInCalibrationScript(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  return Object.values(RAW_CALIBRATION_BANK).some((entry) =>
    entry.scripts.some((s) => s.text.trim() === normalized)
  );
}
