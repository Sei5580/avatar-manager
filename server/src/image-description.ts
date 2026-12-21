// Natural-language assembly of the element specification (要素指定)
// for image generation (2026-12-22, user decision: 要素指定を自然な
// 文章に組み立ててから渡す).
//
// The in-app generation agent used to receive the elements as an item
// list ("- 画風: アニメ調" / "- 性別: 女性" / …) and had to turn that
// rigid list into an image prompt itself, which made the result feel
// stiffer than chat-side generation. Instead, the filled elements are
// assembled here — deterministically, no model call — into one flowing
// Japanese character description ("アニメ調で描かれた16歳の女性。
// ブロンドのハーフサイドアップテールに、☆の形の髪留めとリボン、猫耳
// が付いている。…"), and the generation instruction tells the agent to
// pass that description to the image tool as-is, without decomposing
// it back into an item list.
//
// Assembly rules:
// - Every filled element's content appears in the description
//   (verbatim, embedded in a natural sentence frame; preset values
//   get their natural inflected form, e.g. 体型「小柄」→「小柄な体型」).
// - Unspecified (empty) items never appear. 「不明」 for 年齢層 / 性別
//   is treated as unspecified and omitted; an explicit 「なし」
//   (頭部装飾 / 持ち物・小物 / 眼鏡・目の見え方 / 髪型・髪色) is a real
//   specification of absence and is stated as such, so the generator
//   does not invent the missing item.
// - 自由記述 is woven in as-is (only sentence-final punctuation is
//   completed when missing).
// - 背景 keeps its long-standing rule: 「白（固定）」 or unspecified
//   means a plain white background; any other value is stated.
//
// This module is shared by every element-based generation route:
// startImagePreviewGeneration (edit screen), startDraftImageGeneration
// (create screen), and the chat-side image_generation request payload
// (image_description). It has no imports so the assembly can be
// exercised directly in tests.

export type ImageElementKey =
  | "性別の印象"
  | "年齢層"
  | "髪型・髪色"
  | "目の色"
  | "眼鏡・目の見え方"
  | "体型"
  | "服装"
  | "頭部装飾"
  | "持ち物・小物"
  | "メインカラー"
  | "雰囲気・表情"
  | "画風"
  | "自由記述"
  | "背景";

export type ImageElements = Partial<Record<ImageElementKey, string>> & {
  // Short-lived alias key (2026-12-21): data briefly saved under
  // 「性別」 is folded into 「性別の印象」 by the element schema, but
  // accept it here too so a raw payload object still assembles.
  性別?: string;
};

// One element value prepared for embedding: whitespace collapsed to a
// single line and trailing sentence punctuation removed (the sentence
// frame supplies its own). The content itself is never altered.
function clean(value: string | undefined): string {
  return (value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。、，,.]+$/u, "")
    .trim();
}

// 自由記述 is incorporated as-is: only whitespace is collapsed and a
// missing sentence-final punctuation mark is completed.
function freeTextSentence(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return /[。！？!?]$/u.test(text) ? text : `${text}。`;
}

function isPredicate(text: string): boolean {
  return /(ある|いる|ている|だ|です|ます)$/u.test(text);
}

// --- Opening: 画風 / 年齢層 / 性別 -------------------------------------------

function genderPhrase(gender: string): string {
  if (gender === "男性" || gender === "女性") return gender;
  if (gender.endsWith("印象")) return `${gender}の人物`;
  if (gender.endsWith("的")) return `${gender}な印象の人物`;
  if (/(らしい|っぽい)$/u.test(gender)) return `${gender}人物`;
  return `${gender}の人物`;
}

function openingSentence(
  style: string,
  age: string,
  gender: string,
): string {
  const usableAge = age && age !== "不明" && age !== "なし" ? age : "";
  const usableGender =
    gender && gender !== "不明" && gender !== "なし" ? gender : "";
  if (!style && !usableAge && !usableGender) return "";
  const subject = usableGender
    ? usableAge
      ? `${usableAge}の${genderPhrase(usableGender)}`
      : genderPhrase(usableGender)
    : usableAge
      ? `${usableAge}の人物`
      : "人物";
  return style ? `${style}で描かれた${subject}。` : `${subject}。`;
}

// --- 髪型・髪色 / 頭部装飾 ---------------------------------------------------

const HAIR_COLOR_PHRASES: Record<string, string> = {
  黒: "黒い髪",
  茶: "茶色の髪",
  金: "金色の髪",
  銀: "銀色の髪",
  赤: "赤い髪",
  青: "青い髪",
  ピンク: "ピンク色の髪",
};

// Hair values that already read as a complete hair noun phrase and
// take no 「の髪」 suffix (ポニーテールに…, お団子に…).
const HAIR_NOUN_SUFFIXES = [
  "テール",
  "お団子",
  "団子",
  "三つ編み",
  "編み込み",
  "アップ",
  "ボブ",
  "ウェーブ",
  "カール",
  "ストレート",
  "アフロ",
  "モヒカン",
  "坊主",
  "長さ",
];

function hairPhrase(hair: string): string {
  const color = HAIR_COLOR_PHRASES[hair];
  if (color) return color;
  if (hair.includes("髪") || hair.includes("ヘア")) return hair;
  if (HAIR_NOUN_SUFFIXES.some((suffix) => hair.endsWith(suffix))) return hair;
  // A longer descriptive phrase (ふわふわした茶色のウェーブ等) already
  // stands on its own; a short preset word (ショート / ロング) reads
  // naturally as 「〜の髪」.
  if (hair.length >= 8) return hair;
  return `${hair}の髪`;
}

function isHat(decoration: string): boolean {
  return /(帽子|帽|キャップ|ハット|ベレー)$/u.test(decoration);
}

function hairSentences(hair: string, decoration: string): string[] {
  const sentences: string[] = [];
  const hairAbsent = hair === "なし";
  const decorationAbsent = decoration === "なし";
  if (hairAbsent) {
    sentences.push("髪はなしで、頭がそのまま見えている。");
  } else if (hair && decoration && !decorationAbsent) {
    // The flowing combined form: 「ブロンドのハーフサイドアップ
    // テールに、☆の形の髪留めとリボン、猫耳が付いている。」
    sentences.push(
      isHat(decoration)
        ? `${hairPhrase(hair)}に${decoration}をかぶっている。`
        : `${hairPhrase(hair)}に、${decoration}が付いている。`,
    );
  } else if (hair) {
    const phrase = hairPhrase(hair);
    sentences.push(
      phrase === hair && !hair.includes("髪") && !hair.includes("ヘア")
        ? `髪は${hair}である。`
        : `${phrase}をしている。`,
    );
  }
  if (decorationAbsent) {
    sentences.push("頭部装飾はなしで、頭には何も付けていない。");
  } else if (decoration && (hairAbsent || !hair)) {
    sentences.push(
      isHat(decoration)
        ? `${decoration}をかぶっている。`
        : `頭には${decoration}が付いている。`,
    );
  }
  return sentences;
}

// --- 目の色 / 眼鏡・目の見え方 ------------------------------------------------

const EYE_COLOR_PHRASES: Record<string, string> = {
  黒: "黒い目",
  茶: "茶色の目",
  青: "青い目",
  緑: "緑色の目",
  赤: "赤い目",
  紫: "紫色の目",
  金: "金色の目",
  ピンク: "ピンク色の目",
};

function eyeColorPhrase(color: string): string {
  const mapped = EYE_COLOR_PHRASES[color];
  if (mapped) return mapped;
  if (color.endsWith("瞳") || color.endsWith("目")) return color;
  if (color.length >= 8) return color;
  return `${color}の目`;
}

function eyeAppearanceSentence(appearance: string): string {
  if (appearance === "眼鏡" || appearance === "サングラス" || appearance === "片眼鏡")
    return `${appearance}をかけている。`;
  if (isPredicate(appearance) || appearance.endsWith("い"))
    return `${appearance}。`;
  return `${appearance}である。`;
}

function eyeSentences(color: string, appearance: string): string[] {
  const appearanceAbsent = appearance === "なし";
  if (color === "見えない") {
    const sentences = ["目は見えない。"];
    if (appearanceAbsent)
      sentences.push("眼鏡はなしで、目元がそのまま見えている。");
    else if (appearance) sentences.push(eyeAppearanceSentence(appearance));
    return sentences;
  }
  if (color && appearance && !appearanceAbsent) {
    const appearancePredicate = eyeAppearanceSentence(appearance).replace(
      /。$/u,
      "",
    );
    return [
      `${eyeColorPhrase(color)}をしており、${appearancePredicate}。`,
    ];
  }
  const sentences: string[] = [];
  if (color) sentences.push(`${eyeColorPhrase(color)}をしている。`);
  if (appearanceAbsent)
    sentences.push("眼鏡はなしで、目がそのまま見えている。");
  else if (appearance) sentences.push(eyeAppearanceSentence(appearance));
  return sentences;
}

// --- 体型 --------------------------------------------------------------------

const BODY_PHRASES: Record<string, string> = {
  標準: "標準的な体型",
  スリム: "スリムな体型",
  がっしり: "がっしりした体型",
  筋肉質: "筋肉質な体型",
  ふくよか: "ふくよかな体型",
  小柄: "小柄な体型",
  大柄: "大柄な体型",
  長身: "長身の体型",
};

function bodySentence(body: string): string {
  const mapped = BODY_PHRASES[body];
  if (mapped) return `${mapped}をしている。`;
  if (body.endsWith("体型")) return `${body}をしている。`;
  if (isPredicate(body)) return `${body}。`;
  return `体型は${body}である。`;
}

// --- 服装 / メインカラー ------------------------------------------------------

function clothingClause(clothing: string): string {
  if (clothing === "カジュアル") return "カジュアルな服装を着ており";
  return `${clothing}を着ており`;
}

function clothingSentences(clothing: string, mainColor: string): string[] {
  if (clothing && mainColor) {
    if (isPredicate(clothing))
      return [
        `${clothing}。`,
        `全体の色合いは${mainColor}を基調としている。`,
      ];
    return [
      `${clothingClause(clothing)}、全体は${mainColor}を基調としている。`,
    ];
  }
  if (clothing) {
    if (isPredicate(clothing)) return [`${clothing}。`];
    return [
      clothing === "カジュアル"
        ? "カジュアルな服装を着ている。"
        : `${clothing}を着ている。`,
    ];
  }
  if (mainColor)
    return [`全体の色合いは${mainColor}を基調としている。`];
  return [];
}

// --- 雰囲気・表情 --------------------------------------------------------------

const MOOD_SENTENCES: Record<string, string> = {
  明るい笑顔: "明るい笑顔を浮かべている。",
  穏やか: "穏やかな雰囲気である。",
  クール: "クールな雰囲気である。",
  威厳がある: "威厳がある。",
  元気: "元気な雰囲気である。",
  恥ずかしがり: "恥ずかしがりな雰囲気である。",
  儚げ: "儚げな雰囲気である。",
  無表情: "無表情である。",
};

function moodSentence(mood: string): string {
  const mapped = MOOD_SENTENCES[mood];
  if (mapped) return mapped;
  if (mood.includes("笑顔") || mood.includes("微笑み"))
    return `${mood}を浮かべている。`;
  if (mood.endsWith("表情") || mood.endsWith("顔"))
    return `${mood}をしている。`;
  if (isPredicate(mood)) return `${mood}。`;
  if (mood.endsWith("佇まい") || mood.endsWith("様子") || mood.endsWith("雰囲気"))
    return `${mood}である。`;
  if (mood.endsWith("い")) return `${mood}雰囲気である。`;
  if (mood.endsWith("な")) return `${mood}雰囲気である。`;
  return `${mood}な雰囲気である。`;
}

// --- 持ち物・小物 --------------------------------------------------------------

function belongingsSentence(belongings: string): string {
  if (belongings === "なし") return "持ち物はなしで、手ぶらである。";
  if (isPredicate(belongings)) return `${belongings}。`;
  return `${belongings}を持っている。`;
}

// --- 背景 ----------------------------------------------------------------------

function backgroundSentence(background: string): string {
  if (!background || background === "白（固定）" || background === "白")
    return "背景は白一色である。";
  if (background.endsWith("背景")) return `${background}である。`;
  if (isPredicate(background)) return `${background}。`;
  return `背景は${background}である。`;
}

// Assemble the filled elements into one natural character description.
// Order follows how a person is described: 画風・年齢・性別 → 髪・頭部
// 装飾 → 目 → 体型 → 服装・メインカラー → 雰囲気・表情 → 持ち物・小物
// → 自由記述 → 背景.
export function buildNaturalImageDescription(
  elements: ImageElements,
): string {
  const get = (key: ImageElementKey): string => clean(elements[key]);
  const sentences: string[] = [];

  const opening = openingSentence(
    get("画風"),
    get("年齢層"),
    get("性別の印象") || clean(elements["性別"]),
  );
  if (opening) sentences.push(opening);

  sentences.push(...hairSentences(get("髪型・髪色"), get("頭部装飾")));
  sentences.push(...eyeSentences(get("目の色"), get("眼鏡・目の見え方")));

  const body = get("体型");
  if (body) sentences.push(bodySentence(body));

  sentences.push(...clothingSentences(get("服装"), get("メインカラー")));

  const mood = get("雰囲気・表情");
  if (mood) sentences.push(moodSentence(mood));

  const belongings = get("持ち物・小物");
  if (belongings) sentences.push(belongingsSentence(belongings));

  const free = freeTextSentence(elements["自由記述"] ?? "");
  if (free) sentences.push(free);

  sentences.push(backgroundSentence(get("背景")));

  return sentences.join("");
}

// The standing instruction that accompanies the description in every
// generation route: hand the description to the image tool as the
// prompt itself, and keep the long-standing constraints (background
// per the description, no text/logo/watermark, one person, face
// clearly visible). The no-reference rule is route-specific (the
// in-app routes forbid referencing existing images; the chat-side
// image_generation route may carry a designated reference image), so
// callers state it separately.
export const NATURAL_DESCRIPTION_NOTE =
  "上記の人物描写文を、そのまま画像生成のプロンプトとして使うこと（要素項目の羅列に分解し直したり、描写にない特徴を足したりしないこと）。背景は描写文の背景指定に従うこと。文字・ロゴ・透かしは入れないこと。人物は1人だけ、顔がはっきり分かる構図にすること。";
