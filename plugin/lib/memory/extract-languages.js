/**
 * The sentences extract.js keeps, in the app's languages other than Simplified Chinese (T-357). Same classes as the
 * Chinese rules: a lasting preference or dislike, where the user lives or works, what they are called, "from now on",
 * and what the project uses. Same bias: a wrong memory costs the user a deletion, a missed one costs nothing, so
 *   - every rule is anchored to the whole sentence and needs the first person (or "our project");
 *   - "I like it / this" says something about the moment, not about the user;
 *   - "I'd like …", "me gustaría …", "j'aimerais …" are requests: no rule matches the conditional.
 *
 * Patterns run on NFC text with ’ turned into ', case-insensitive, with the `u` flag. `\b` is ASCII-only in
 * JavaScript, so words that may end in another letter close with END.
 */

/** Not followed by a letter: the end of a word in any script. */
const END = "(?![\\p{L}\\p{M}])";
const rx = (source) => new RegExp(source, "iu");
const start = (words, rest = "\\s+\\S.*") => rx(`^(?:${words})${END}${rest}$`);

const PREF = { scope: "shared", confidence: 0.9 };
const RULE = { scope: "shared", confidence: 0.85 };
const SELF = { scope: "shared", confidence: 0.7 };
const LIFE = { scope: "life", confidence: 0.7 };
const WORK = { scope: "work", confidence: 0.75 };

/**
 * One entry per language. `skip`: this sentence is about the moment, or a question without a question mark.
 * `rules`: the first that matches decides the scope.
 * @type {{lang: string, skip: RegExp, rules: {re: RegExp, scope: "work"|"life"|"shared", confidence: number}[]}[]}
 */
export const LANGUAGES = [
  {
    lang: "en",
    skip: rx(`(?:^|\\s)(?:this (?:one|time|way|version|change|approach)|like (?:this|that)|for now|right now|just now|today|temporarily|(?:can|could|would|will) you)${END}|^i (?:\\w+ )?(?:like|love|prefer|enjoy|hate|dislike|don't like|do not like) (?:it|this|that|these|those|how|what|the (?:new|way|idea))${END}`),
    rules: [
      { re: start("i (?:(?:really|usually|generally|always|much) )?(?:prefer|like|love|enjoy)|i (?:usually|always|normally) use|i(?:'m| am) used to"), ...PREF },
      { re: start("i (?:really )?(?:don't|do not) (?:like|enjoy|want to use)|i (?:really )?(?:hate|dislike|can't stand|cannot stand)"), ...PREF },
      { re: start("(?:please )?(?:from now on|going forward|always|never(?! mind))(?:,)?"), ...RULE },
      { re: start("my (?:name|birthday) is|i(?:'m| am) allergic to|i work (?:as|at|for)"), ...SELF },
      { re: rx(`^i(?:'m| am) an? (?:[\\p{L}-]+ ){0,3}(?:engineer|developer|programmer|designer|student|teacher|manager|writer|doctor|nurse|researcher|scientist|freelancer|vegetarian|vegan)${END}.*$`), ...SELF },
      { re: start("i live in"), ...LIFE },
      { re: start("(?:our|the|my) (?:project|team|company|codebase|repo) (?:uses?|runs on|is (?:written|built) (?:in|with|on))"), ...WORK },
    ],
  },
  {
    lang: "zh-Hant",
    skip: /(?:這樣|這次|這個版本|這一版|剛才|現在先|暫時|先這麼)/u,
    rules: [
      { re: /^我?(?:比較)?(?:喜歡|偏好|更願意|習慣用|習慣).+$/u, ...PREF },
      { re: /^我?(?:不喜歡|討厭|受不了|不想用).+$/u, ...PREF },
      { re: /^(?:請)?(?:以後|今後|之後)(?:都|一直|一律)?[^は]+$/u, ...RULE },
      { re: /^我(?:是|在做|從事).{0,30}(?:工程師|開發者?|設計師?|學生|老師)$/u, ...SELF },
      { re: /^我的(?:名字(?:是|叫)|生日是).+$/u, ...SELF },
      { re: /^我(?:住在?.{2,20}|在.{2,20}(?:工作|生活|上班))$/u, ...LIFE },
      { re: /^(?:我們)?的?(?:專案|項目|團隊|公司)(?:用|使用|是用).+$/u, ...WORK },
    ],
  },
  {
    lang: "de",
    skip: rx(`(?:^|\\s)(?:dieses mal|diesmal|im moment|gerade|vorerst|heute|erst ?mal|kannst du|könntest du)${END}|^ich (?:mag|liebe|hasse|bevorzuge) (?:es|das|dies|diese[nrs]?)${END}`),
    rules: [
      { re: start("ich (?:bevorzuge|mag|liebe|hasse)|ich (?:nutze|benutze|verwende) (?:immer|lieber|meistens|normalerweise)|ich arbeite (?:lieber|am liebsten) mit|ich bin gewohnt"), ...PREF },
      { re: rx("^ich kann .+ nicht (?:leiden|ausstehen)$"), ...PREF },
      { re: rx("^ich (?:möchte|will) .+ nicht (?:benutzen|verwenden|nutzen)$"), ...PREF },
      { re: start("(?:bitte )?(?:ab jetzt|ab sofort|von jetzt an|künftig|in zukunft|immer(?! (?:noch|wieder))|niemals)(?:,)?"), ...RULE },
      { re: start("ich hei(?:ß|ss)e|mein name ist|mein geburtstag ist|ich arbeite (?:als|bei)|ich bin allergisch gegen"), ...SELF },
      { re: rx(`^ich bin (?:[\\p{L}-]+ ){0,3}[\\p{L}-]*(?:ingenieur|entwickler|programmierer|designer|student|schüler|lehrer|vegetarier|veganer)(?:in)?$`), ...SELF },
      { re: start("ich (?:wohne|lebe) in"), ...LIFE },
      { re: start("(?:unser|das|mein) (?:projekt|team|unternehmen) (?:nutzt|benutzt|verwendet|läuft auf|basiert auf|setzt auf)"), ...WORK },
    ],
  },
  {
    lang: "es",
    skip: rx(`(?:^|\\s)(?:esta vez|así|por ahora|de momento|ahora mismo|hoy|esta versión|puedes|podrías)${END}|^(?:no )?me (?:gusta|encanta) (?:esto|eso|este|esta|ese|esa|cómo)${END}`),
    rules: [
      { re: start("(?:yo )?(?:prefiero|suelo usar|siempre uso|normalmente uso|estoy acostumbrad[oa] a)|(?:a mí )?me (?:gustan?|encantan?)"), ...PREF },
      { re: start("(?:a mí )?no me gustan?|(?:yo )?(?:odio|detesto|no soporto|no quiero usar)"), ...PREF },
      { re: start("(?:por favor,? )?(?:a partir de ahora|de ahora en adelante|en adelante|siempre(?! que)|nunca)(?:,)?"), ...RULE },
      { re: start("me llamo|mi nombre es|mi cumpleaños es|trabajo (?:como|para)|soy alérgic[oa] a"), ...SELF },
      { re: rx("^soy (?:[\\p{L}-]+ ){0,3}(?:ingenier[oa]|desarrollador[a]?|programador[a]?|diseñador[a]?|estudiante|profesor[a]?|vegetarian[oa]|vegan[oa])(?: .*)?$"), ...SELF },
      { re: start("vivo en"), ...LIFE },
      { re: start("(?:nuestr[oa]|el|la|mi) (?:proyecto|equipo|empresa) (?:usa|utiliza|está escrito en|funciona con)"), ...WORK },
    ],
  },
  {
    lang: "fr",
    skip: rx(`(?:^|\\s)(?:cette fois|comme ça|pour l'instant|pour le moment|en ce moment|aujourd'hui|cette version|peux-tu|pourrais-tu)${END}|^(?:j'aime|j'adore|je préfère|je déteste|je n'aime pas) (?:ça|cela|ceci|ce|cette|cet|ces|comment)${END}`),
    rules: [
      { re: start("je préfère|j'aime|j'adore|j'utilise (?:toujours|plutôt|d'habitude|généralement)|j'ai l'habitude"), ...PREF },
      { re: start("je n'aime pas|je déteste|je ne supporte pas|je ne veux pas utiliser"), ...PREF },
      { re: start("(?:s'il (?:te|vous) plaît,? )?(?:à partir de maintenant|dorénavant|désormais|à l'avenir|toujours|ne jamais|jamais)(?:,)?"), ...RULE },
      { re: start("je m'appelle|mon (?:nom|prénom|anniversaire) est|je travaille (?:comme|chez)|je suis allergique"), ...SELF },
      { re: rx("^je suis (?:[\\p{L}-]+ ){0,3}(?:ingénieure?|développeu(?:r|se)|programmeu(?:r|se)|designer|étudiante?|professeure?|végétarien(?:ne)?|végane?)(?: .*)?$"), ...SELF },
      { re: start("j'habite|je vis (?:à|en|au)"), ...LIFE },
      { re: start("(?:(?:notre|le|mon) (?:projet|équipe|entreprise)|l'(?:équipe|entreprise)) (?:utilise|est écrit en|tourne sur)"), ...WORK },
    ],
  },
  {
    lang: "it",
    skip: rx(`(?:^|\\s)(?:questa volta|così|per ora|al momento|adesso|oggi|questa versione|puoi|potresti)${END}|^(?:non )?mi piace (?:questo|questa|quello|quella|come)${END}`),
    rules: [
      { re: start("(?:io )?(?:preferisco|adoro|uso (?:sempre|di solito)|sono abituat[oa] a)|mi piac(?:e|ciono)"), ...PREF },
      { re: start("non mi piac(?:e|ciono)|(?:io )?(?:odio|detesto|non sopporto|non voglio usare)"), ...PREF },
      { re: start("(?:per favore,? )?(?:d'ora in poi|da ora in poi|da adesso in poi|sempre|mai)(?:,)?"), ...RULE },
      { re: start("mi chiamo|il mio (?:nome|compleanno) è|lavoro (?:come|per|presso)|sono allergic[oa]"), ...SELF },
      { re: rx("^sono (?:un[oa']? ?)?(?:[\\p{L}-]+ ){0,2}(?:ingegnere|sviluppat(?:ore|rice)|programmat(?:ore|rice)|designer|student(?:e|essa)|insegnante|vegetarian[oa]|vegan[oa])(?: .*)?$"), ...SELF },
      { re: start("(?:vivo|abito) (?:a|in)"), ...LIFE },
      { re: start("(?:il nostro|la nostra|il|la|il mio) (?:progetto|team|azienda) (?:usa|utilizza|è scritto in|gira su)"), ...WORK },
    ],
  },
  {
    lang: "ja",
    // A third person's likes ("彼は…") are not the user's; か at the end is a question.
    skip: /(?:今回|このように|この方が|今は|とりあえず|今日|このバージョン)|^(?:これ|それ|あれ)|^(?!(?:私|わたし|僕|ぼく|俺|自分|今後|以後|これから|毎回|うち|[^は]{0,12}(?:プロジェクト|チーム|会社))(?:の[^は]{1,8})?(?:は|も|、))[^は]{1,10}は|か$/u,
    rules: [
      { re: /^.{2,}(?:が|のほうが|の方が)(?:大?好き|好み)(?:なん)?(?:です|だ)?$/u, ...PREF },
      { re: /^.{2,}を(?:好みます|好む|愛用しています|(?:よく|いつも)使(?:います|っています|う))$/u, ...PREF },
      { re: /^.{2,}(?:が|は)(?:大?嫌い|苦手|使いたくない)(?:です|だ)?$/u, ...PREF },
      { re: /^(?:今後|以後)(?:は|も|、).{3,}$/u, ...RULE },
      { re: /^これから(?:は|も).{3,}$/u, ...RULE },
      { re: /^毎回.{3,}ください$/u, ...RULE },
      { re: /^(?:私|わたし|僕|ぼく|俺)の(?:名前|誕生日)は.+$/u, ...SELF },
      { re: /^(?:私|わたし|僕|ぼく|俺)は.+(?:と(?:いい|言い|申し)ます|(?:エンジニア|開発者|プログラマー|デザイナー|学生|教師)(?:です|だ))$/u, ...SELF },
      { re: /^.{2,}に(?:住んでいます|住んでいる|住んでます)$/u, ...LIFE },
      { re: /^.{2,}(?:で働いています|で働いている|に勤めています|に勤めている)$/u, ...LIFE },
      { re: /^[^は]{0,12}(?:プロジェクト|チーム|会社)(?:は|では).+(?:を使っています|を使っている|を使用しています|で書かれています|で動いています)$/u, ...WORK },
    ],
  },
  {
    lang: "ko",
    skip: /(?:이번|이렇게|지금은|일단|임시로|오늘|이 버전)|^(?:저는|나는|전|난) (?:이거|이게|그거|그게|이것|그것)|(?:까|나요|니|을까요|가요)$/u,
    rules: [
      { re: /^(?:저는|나는|전|난|저도|나도) .+(?:좋아(?:해요|합니다|해|함)|선호(?:해요|합니다|해)|(?:즐겨|주로|항상) (?:써요|씁니다|써|사용해요|사용합니다))$/u, ...PREF },
      { re: /^(?:저는|나는|전|난|저도|나도) .+(?:싫어(?:해요|합니다|해)|좋아하지 않(?:아요|습니다|아)|쓰고 싶지 않(?:아요|습니다|아))$/u, ...PREF },
      { re: /^(?:앞으로(?:는)?|이제부터(?:는)?|항상|절대로?) .+$/u, ...RULE },
      { re: /^(?:제|내) (?:이름|생일)은 .+$/u, ...SELF },
      { re: /^(?:저는|나는|전|난) .*(?:개발자|엔지니어|프로그래머|디자이너|학생|교사|선생님)(?:입니다|이에요|예요|야|이야)$/u, ...SELF },
      { re: /^(?:저는|나는|전|난) .+(?:에 (?:살아요|삽니다|살아|살고 있(?:어요|습니다|어))|에서 (?:일해요|일합니다|일해|일하고 있(?:어요|습니다|어)))$/u, ...LIFE },
      { re: /^(?:우리|저희) (?:프로젝트|팀|회사)(?:는|은|에서는|에선) .+(?:사용(?:합니다|해요|해|하고 있(?:어요|습니다))|써요|씁니다|쓰고 있(?:어요|습니다))$/u, ...WORK },
    ],
  },
  {
    lang: "ru",
    skip: rx(`(?:^|\\s)(?:в этот раз|на этот раз|вот так|пока|сейчас|сегодня|эта версия|можешь|не мог бы)${END}|^(?:мне (?:не )?нравится|я (?:не )?люблю) (?:это|этот|эта|так|как)${END}`),
    rules: [
      { re: start("я (?:предпочитаю|люблю|обожаю|(?:обычно|всегда) использую|привыкл?а? к)|мне нрав(?:и|я)тся"), ...PREF },
      { re: start("я (?:не люблю|ненавижу|терпеть не могу|не хочу использовать)|мне не нрав(?:и|я)тся"), ...PREF },
      { re: start("(?:пожалуйста,? )?(?:отныне|впредь|в дальнейшем|с этого момента|всегда|никогда)(?:,)?"), ...RULE },
      { re: start("меня зовут|мо[её] имя|мой день рождения|у меня аллергия на"), ...SELF },
      { re: rx("^я (?:работаю )?(?:[\\p{L}-]+ ){0,2}(?:инженер|разработчик|программист|дизайнер|студент|преподаватель|учитель|вегетариан)(?:\\p{L}*)$"), ...SELF },
      { re: start("я живу в"), ...LIFE },
      { re: start("(?:наш|наша|мой|этот) (?:проект|команда|компания) (?:использует|написан на|работает на)"), ...WORK },
    ],
  },
  {
    lang: "th",
    skip: /(?:ครั้งนี้|แบบนี้|ตอนนี้|ชั่วคราว|วันนี้|เวอร์ชันนี้|อันนี้)|(?:ไหม|มั้ย|หรือเปล่า|หรือไม่|อะไร)(?:ครับ|คะ|ค่ะ)?$/u,
    rules: [
      { re: /^(?:ผม|ฉัน|ดิฉัน|หนู)(?:ชอบ|มักจะใช้|ถนัดใช้|ใช้.+เป็นประจำ).*\S{2,}$/u, ...PREF },
      { re: /^(?:ผม|ฉัน|ดิฉัน|หนู)(?:ไม่ชอบ|เกลียด|ไม่อยากใช้|ทน.+ไม่ได้).*$/u, ...PREF },
      { re: /^(?:ต่อไปนี้|ต่อจากนี้|จากนี้ไป|นับจากนี้)\s*.{3,}$/u, ...RULE },
      { re: /^(?:ผม|ฉัน|ดิฉัน|หนู)(?:ชื่อ|เป็น(?:วิศวกร|นักพัฒนา|โปรแกรมเมอร์|นักออกแบบ|นักเรียน|นักศึกษา|ครู)|ทำงานเป็น).*$/u, ...SELF },
      { re: /^วันเกิดของ(?:ผม|ฉัน|ดิฉัน|หนู).+$/u, ...SELF },
      { re: /^(?:ผม|ฉัน|ดิฉัน|หนู)(?:อาศัยอยู่|อยู่ที่จังหวัด|ทำงานที่|ทำงานอยู่ที่).+$/u, ...LIFE },
      { re: /^(?:โปรเจกต์|โปรเจ็กต์|โครงการ|ทีม|บริษัท)(?:ของ)?(?:เรา|ผม|ฉัน)(?:ใช้|เขียนด้วย).+$/u, ...WORK },
    ],
  },
  {
    lang: "tr",
    skip: rx(`(?:^|\\s)(?:bu sefer|bu kez|(?<!bundan )böyle|şimdilik|bugün|bu sürüm|şu anda)${END}|^(?:bunu|onu|şunu)${END}|(?:^|\\s)m[ıiuü]$`),
    rules: [
      { re: rx("^.{2,}\\s(?:tercih eder(?:im)|tercih ediyorum|severim|seviyorum|hoşlanırım|alışkınım)$"), ...PREF },
      { re: rx("^.{2,}\\s(?:sevmem|sevmiyorum|hoşlanmam|hoşlanmıyorum|nefret ederim|nefret ediyorum|kullanmak istemiyorum)$"), ...PREF },
      { re: start("(?:lütfen )?(?:bundan sonra|bundan böyle|her zaman|asla)(?:,)?"), ...RULE },
      { re: start("(?:benim )?adım|ismim|doğum günüm"), ...SELF },
      { re: rx("^(?:ben )?(?:bir )?(?:[\\p{L}-]+ ){0,3}(?:mühendisiyim|mühendisim|geliştiriciyim|geliştiricisiyim|programcıyım|tasarımcıyım|öğrenciyim|öğretmenim)$"), ...SELF },
      // The apostrophe marks a proper name: "İzmir'de", not "bu dosyada".
      { re: rx("^(?:ben )?\\S+(?: \\S+)?'[dt][ae] (?:yaşıyorum|oturuyorum|çalışıyorum)$"), ...LIFE },
      { re: rx("^(?:projemiz|ekibimiz|şirketimiz|projemizde|ekibimizde|şirketimizde) .+(?:kullanıyor|kullanıyoruz|yazıldı|çalışıyor)$"), ...WORK },
    ],
  },
  {
    lang: "vi",
    skip: rx(`(?:^|\\s)(?:lần này|như thế này|như vậy|tạm thời|hôm nay|phiên bản này|(?<!từ )bây giờ|cái này|cái đó)${END}|(?:^|\\s)(?:không|chưa|gì)$`),
    rules: [
      { re: start("(?:tôi|mình) (?:rất )?(?:thích|ưa|thường dùng|quen dùng|luôn dùng|hay dùng)"), ...PREF },
      { re: start("(?:tôi|mình) (?:rất )?(?:không thích|ghét|không muốn dùng|không chịu được)"), ...PREF },
      { re: start("(?:từ giờ|từ nay|từ bây giờ|về sau|sau này|luôn luôn|đừng bao giờ|không bao giờ)(?: trở đi)?(?:,)?"), ...RULE },
      { re: start("(?:tôi|mình) tên là|tên (?:của )?(?:tôi|mình) là|sinh nhật (?:của )?(?:tôi|mình)|(?:tôi|mình) bị dị ứng|(?:tôi|mình) là (?:kỹ sư|lập trình viên|nhà thiết kế|sinh viên|học sinh|giáo viên)", "(?:\\s+\\S.*)?"), ...SELF },
      { re: start("(?:tôi|mình) (?:sống ở|sống tại|làm việc (?:ở|tại|cho))"), ...LIFE },
      { re: start("(?:dự án|nhóm|công ty)(?: của)? (?:chúng tôi|bọn mình|tôi|mình) (?:dùng|sử dụng|được viết bằng|chạy trên)"), ...WORK },
    ],
  },
];

/** The longest statement kept: more is a story, not a fact (European languages need more letters than Chinese). */
const MAX_STATEMENT = 160;

/**
 * Which rule of which language a sentence matches, or null.
 * @param {string} sentence one line, already trimmed, not a question, not code (extract.js checks those)
 * @returns {{lang: string, scope: "work"|"life"|"shared", confidence: number}|null}
 */
export function matchLanguages(sentence) {
  const text = sentence.normalize("NFC").replace(/[’‘]/g, "'").replace(/[.。!！…~\s]+$/u, "");
  if (text.length > MAX_STATEMENT) return null;
  // More than one sentence is a story: "I like pnpm. By the way, …".
  if (/[.?!…。！？]\s+\S|[。！？]\S/u.test(text)) return null;
  for (const { lang, skip, rules } of LANGUAGES) {
    const hit = rules.find(({ re }) => re.test(text));
    if (!hit) continue;
    if (skip.test(text)) return null;
    return { lang, scope: hit.scope, confidence: hit.confidence };
  }
  return null;
}
