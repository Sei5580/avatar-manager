// Actions for アバター総合管理 (avatar-profile format v1.0, design v1.1).
//
// A Space cannot switch the real avatar or generate avatar images itself
// (design §0 / R-01). Switching, image generation, link summaries, and trial
// conversations are queued as requests in the DB; the chat-side agent picks
// them up (listPending*) and writes results back (complete*). Conversation
// history is never passed anywhere: switch_settings.pass_conversation_summary
// is format-only, always false, and has no UI or code path.

import { defineAction, z, type ActionsModule, type Ctx, type SpaceDb } from "@hatch/space-sdk";
import { and, desc, eq, inArray, isNull, like, or } from "drizzle-orm";
import * as schema from "./schema";
// CR-24: host-side discovery of the chara-chat import target (see
// server/src/privileged.ts). The descriptor module is generated from
// privileged.ts at build time.
import { privileged } from "@space/privileged";
// The bundled Jolly image bytes for the default-profile seed
// (ensureDefaultProfile): a fresh environment's 「Muse」 profile is
// registered with the real image as stored data, not a display-only
// fallback.
import { JOLLY_IMAGE_BASE64, JOLLY_IMAGE_MIME } from "./jolly-image";
// Natural-language assembly of the element specification for image
// generation: the filled elements are woven into one flowing
// character description instead of an item list (see
// image-description.ts for the assembly rules).
import {
buildNaturalImageDescription,
NATURAL_DESCRIPTION_NOTE,
} from "./image-description";

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

const ELEMENT_KEYS = [
  // The stored / exported JSON key stays 「性別の印象」 for
  // compatibility with other environments and profile exchange
  // (2026-12-21): only the on-screen label says 「性別」 (the client's
  // ELEMENT_DEFS label); image generation receives the elements as a
  // natural character description (image-description.ts), not as
  // labelled items. Data briefly saved or exported under a 「性別」
  // key is folded back into 「性別の印象」 on parse
  // (elementsObjectSchema below), so no value is lost either way.
  "性別の印象",
  "年齢層",
  "髪型・髪色",
  "目の色",
  "眼鏡・目の見え方",
  "体型",
  "服装",
  "頭部装飾",
  "持ち物・小物",
  "メインカラー",
  "雰囲気・表情",
  "画風",
  // 自由記述: features that fit no fixed element item (wings, a
  // scrunchie, …). A formal element key like the others — stored,
  // preserved on empty, clearable via allow_clear "elements:自由記述",
  // and carried whole in image_generation payloads. Legacy profiles
  // parse with "" and change in no other way.
  "自由記述",
  "背景",
] as const;

// 外見の特徴の受け流し (M-5/N-1): a free-form key whose value is not a
// string (null / number from another app) or is over its limit must
// not fail the whole profile parse — non-strings are dropped and
// strings are truncated to the key's limit, on every parse path
// (stored rows, imports, action inputs). importProfile additionally
// reports what was dropped/truncated as warnings
// (sanitizeImportedProfileRaw).
const ELEMENT_VALUE_LIMITS: Record<string, number> = {
  "性別の印象": 200,
  "性別": 200,
  "年齢層": 200,
  "髪型・髪色": 300,
  "目の色": 200,
  "眼鏡・目の見え方": 300,
  "体型": 300,
  "服装": 300,
  "頭部装飾": 300,
  "持ち物・小物": 300,
  "メインカラー": 200,
  "雰囲気・表情": 300,
  "画風": 200,
  "自由記述": 1000,
  "背景": 200,
};

function sanitizeElementsRaw(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") continue;
    out[key] = v.slice(0, ELEMENT_VALUE_LIMITS[key] ?? 1000);
  }
  return out;
}

const elementsObjectSchema = z.preprocess(
  sanitizeElementsRaw,
  z
  .object({
    "性別の印象": z.string().max(200).default(""),
    // Short-lived alias key (2026-12-21): data briefly saved or
    // exported while the JSON key itself was 「性別」 is accepted on
    // every parse (stored rows, imported JSON, action inputs, draft
    // state) and folded into 「性別の印象」 by the transform below —
    // when 「性別の印象」 itself is empty the alias value wins,
    // otherwise the canonical key does. The alias key never survives
    // into stored data, exports, or responses.
    "性別": z.string().max(200).optional(),
    "年齢層": z.string().max(200).default(""),
    "髪型・髪色": z.string().max(300).default(""),
    "目の色": z.string().max(200).default(""),
    "眼鏡・目の見え方": z.string().max(300).default(""),
    "体型": z.string().max(300).default(""),
    "服装": z.string().max(300).default(""),
    "頭部装飾": z.string().max(300).default(""),
    "持ち物・小物": z.string().max(300).default(""),
    "メインカラー": z.string().max(200).default(""),
    "雰囲気・表情": z.string().max(300).default(""),
    "画風": z.string().max(200).default(""),
    "自由記述": z.string().max(1000).default(""),
    "背景": z.string().max(200).default("白（固定）"),
    // Free-form keys (e.g. 髪 / 服装 from the character-chat side) are
    // kept verbatim so a round trip never drops them; the form edits
    // the fixed keys above and unknown keys simply ride along.
  })
  .catchall(z.string().max(1000))
  .transform(
    ({ "性別": aliasGender, ...elements }) =>
      ({
        ...elements,
        "性別の印象": elements["性別の印象"] || aliasGender || "",
      }) as { [K in (typeof ELEMENT_KEYS)[number]]: string } & Record<
        string,
        string
      >,
  ),
);
// The stored form defaults to all-empty when absent; the bare object
// form (no default) is what action inputs use, so an omitted elements
// argument stays omitted instead of arriving as an all-empty spec.
const elementsSchema = elementsObjectSchema.default({
    "性別の印象": "",
    "年齢層": "",
    "髪型・髪色": "",
    "目の色": "",
    "眼鏡・目の見え方": "",
    "体型": "",
    "服装": "",
    "頭部装飾": "",
    "持ち物・小物": "",
    "メインカラー": "",
    "雰囲気・表情": "",
    "画風": "",
    "自由記述": "",
    "背景": "白（固定）",
  });

// A pending request untouched for this long is treated as stalled
// (its in-app kick was lost) and may be re-kicked.
const STALE_MS = 10 * 60 * 1000;

// Whether any appearance element other than 背景 is filled in.
function hasFilledElements(
  elements: Partial<Record<(typeof ELEMENT_KEYS)[number], string>>,
): boolean {
  return ELEMENT_KEYS.some(
    (k) => k !== "背景" && (elements[k] ?? "").trim().length > 0,
  );
}

// speech.tuning carries only the user's free-text additional
// instruction (free_note). The former 1-5 numeric tuning values were
// removed (unused by avatar responses and by sync targets alike);
// legacy JSON that still carries those numeric keys parses fine —
// zod strips the unknown keys and free_note is kept as-is.
const tuningSchema = z.object({
  free_note: z.string().max(1000).default(""),
});

// CR-06: structured speech fields. Each field carries a value plus a
// source flag ("auto" = written back by the chat-side generation, "manual"
// = typed/corrected by the user). Manual fields win: generation
// write-backs never overwrite them. call_user_as stays the top-level
// profile field (linked); only its source flag lives in speech.sources.
const SPEECH_FIELD_KEYS = [
  "first_person",
  "second_person",
  "call_user_as",
  "memo",
  "style",
] as const;
type SpeechFieldKey = (typeof SPEECH_FIELD_KEYS)[number];
// Generation write-backs may still carry the legacy catchphrase field; it
// is accepted here and folded into speech.style (話し方) instead of being
// stored as an independent value.
type SpeechUpdates = Partial<Record<SpeechFieldKey | "catchphrase", string>>;

// 話し方 (speech.style) length budget (L-3): the body keeps the v2.2
// limit, the 特徴的な言い回し line keeps the v2.2 catchphrase limit,
// and the schema cap covers body + newline + line prefix + items
// with room to spare, so composing the line never has to cut the
// body (or the line itself) from the tail.
const STYLE_BODY_LIMIT = 5000;
const CATCHPHRASE_ITEMS_LIMIT = 1000;
const STYLE_MAX = 6100;

const speechSourceSchema = z.enum(["auto", "manual"]);

const speechStructuredSchema = z.object({
  first_person: z.string().max(500).nullable().default(null),
  second_person: z.string().max(500).nullable().default(null),
  catchphrase: z.string().max(1000).nullable().default(null),
  memo: z.string().max(2000).nullable().default(null),
});

const speechSourcesSchema = z.object({
  first_person: speechSourceSchema.nullable().default(null),
  second_person: speechSourceSchema.nullable().default(null),
  call_user_as: speechSourceSchema.nullable().default(null),
  catchphrase: speechSourceSchema.nullable().default(null),
  memo: speechSourceSchema.nullable().default(null),
  style: speechSourceSchema.nullable().default(null),
});

// 他キャラとの関係 (character_relations): authored on the
// character-chat side or in this app's edit form; values round-trip
// through import / save / export so nothing is lost.
// target_character_id is the other app's auxiliary id — carried as-is
// when it is a positive integer (a numeric string is read as the
// number; anything else becomes null). The counterpart is identified
// by NAME (target_name): renaming a profile makes relations pointing
// at the old name show as （未登録）, and same-named profiles cannot
// be told apart — a known limitation (L-7, deferred; the
// character-chat side matches by name too).
// M-5/N-1: malformed rows never fail the whole profile parse — a row
// without a usable target_name is dropped, over-long fields are
// truncated, and the list is capped at CHARACTER_RELATIONS_LIMIT
// (excess rows dropped). importProfile reports each adjustment as a
// warning (sanitizeImportedProfileRaw).
const CHARACTER_RELATIONS_LIMIT = 200;

type CharacterRelation = {
  target_name: string;
  target_character_id?: number | null;
  attitude: string;
  always_include: boolean;
};

function sanitizeCharacterRelationRaw(
  value: unknown,
): CharacterRelation | null {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const row = value as Record<string, unknown>;
  const targetName =
    typeof row.target_name === "string" ? row.target_name.trim() : "";
  if (!targetName) return null;
  let targetCharacterId: number | null | undefined;
  if ("target_character_id" in row) {
    const rawId = row.target_character_id;
    if (typeof rawId === "number" && Number.isInteger(rawId) && rawId > 0)
      targetCharacterId = rawId;
    else if (
      typeof rawId === "string" &&
      /^\d+$/.test(rawId.trim()) &&
      Number(rawId.trim()) > 0
    )
      targetCharacterId = Number(rawId.trim());
    else targetCharacterId = null;
  }
  return {
    target_name: targetName.slice(0, 200),
    ...(targetCharacterId !== undefined
      ? { target_character_id: targetCharacterId }
      : {}),
    attitude:
      typeof row.attitude === "string" ? row.attitude.slice(0, 2000) : "",
    always_include:
      typeof row.always_include === "boolean" ? row.always_include : false,
  };
}

function sanitizeCharacterRelationsRaw(value: unknown): CharacterRelation[] {
  if (!Array.isArray(value)) return [];
  const out: CharacterRelation[] = [];
  for (const row of value) {
    const clean = sanitizeCharacterRelationRaw(row);
    if (clean) out.push(clean);
    if (out.length >= CHARACTER_RELATIONS_LIMIT) break;
  }
  return out;
}

const characterRelationSchema = z.object({
  target_name: z.string().max(200),
  target_character_id: z.number().int().positive().nullable().optional(),
  attitude: z.string().max(2000),
  always_include: z.boolean().default(false),
});

const characterRelationsSchema = z.preprocess(
  sanitizeCharacterRelationsRaw,
  z.array(characterRelationSchema).max(CHARACTER_RELATIONS_LIMIT).default([]),
);

// Provenance for values that may be authored elsewhere (greeting,
// background.video_notes): "manual" values are never overwritten by
// automatic generation; "auto" values may be regenerated; null =
// unknown (legacy rows keep their previous behavior).
const fieldSourceSchema = z.enum(["auto", "manual"]).nullable().default(null);

const emptySpeechStructured: z.infer<typeof speechStructuredSchema> = {
  first_person: null,
  second_person: null,
  catchphrase: null,
  memo: null,
};
const emptySpeechSources: z.infer<typeof speechSourcesSchema> = {
  first_person: null,
  second_person: null,
  call_user_as: null,
  catchphrase: null,
  memo: null,
  style: null,
};

// CR-08: 反応・振る舞いの特徴の設定 — 「キャラクターらしさ」の中身（項目リスト）と
// 量（レベル 0〜5）。各項目は名前・例文（複数可）・出る場面・有効/無効・
// 出自（auto/manual）を持つ。口調欄（CR-06）と同じ手動優先ルール：
// ユーザーが追加・編集した項目は "manual" になり、生成の書き戻しでは
// 上書き・削除されない。書き戻しは "auto" 項目だけを対象にマージされる（CR-20）。
// レベルはユーザーのバー調整が正で、書き戻しでは変更されない。
const flavorTraitSchema = z.object({
  id: z.string().max(200),
  label: z.string().max(200).default(""),
  examples: z.array(z.string().max(1000)).max(10).default([]),
  scenes: z.array(z.string().max(100)).max(10).default([]),
  enabled: z.boolean().default(true),
  source: z.enum(["auto", "manual"]).default("manual"),
  // CR-12: 「例文を自動作成」 — when on and the trait has no examples,
  // saving the profile queues a flavor_examples generation request so
  // the chat side invents example lines for this trait. Traits created
  // by the full-auto URL flow (generation write-backs) default to on;
  // traits added by hand in the form default to off. Legacy traits parse
  // with false, so existing profiles change in no other way.
  auto_examples: z.boolean().default(false),
  // CR-14: per-trait frequency (0-5). null = unset = follow the global
  // level (flavor.level). A number overrides the global level for this
  // trait only, with the same stage meanings as the global bar
  // (0 = never show this trait, 1-2 = only at key moments, 3 = naturally
  // at milestones, 4-5 = frequently). Legacy traits parse with null, so
  // existing profiles keep following the global level exactly as before.
  frequency: z.number().int().min(0).max(5).nullable().default(null),
});

const flavorSchema = z.object({
  level: z.number().int().min(0).max(5).default(3),
  traits: z.array(flavorTraitSchema).max(50).default([]),
});

// CR-14: merged view handed to the chat side — each trait additionally
// carries its effective frequency (trait.frequency ?? global level) so
// the chat side never has to guess which value applies.
const mergedFlavorTraitSchema = flavorTraitSchema.extend({
  effective_frequency: z.number().int().min(0).max(5),
  frequency_is_custom: z.boolean(),
});
const mergedFlavorSchema = z.object({
  level: z.number().int().min(0).max(5),
  traits: z.array(mergedFlavorTraitSchema).default([]),
});

function effectiveFlavorFrequency(
  trait: { frequency?: number | null },
  globalLevel: number,
): number {
  return trait.frequency ?? globalLevel;
}

const emptyFlavor: z.infer<typeof flavorSchema> = { level: 3, traits: [] };

// CR-10: テーマカラー — each profile carries a theme color that tints its
// cards (list + focus). Source semantics mirror CR-06/CR-08 manual
// priority: "manual" (picked by the user in the edit screen) is never
// overwritten by automatic acquisition; "auto" was acquired automatically
// (the representative image's dominant color, extracted client-side and
// passed in as a candidate, or inferred server-side from the appearance
// elements — メインカラー first, then 服装 / 髪型・髪色）; "default" is
// the fallback when nothing could be acquired.
const DEFAULT_THEME_COLOR = "#64748b";

const themeColorSourceSchema = z.enum(["auto", "manual", "default"]);

const THEME_COLOR_KEYWORDS: [string, string][] = [
  ["水色", "#0284c7"],
  ["赤", "#c1272d"],
  ["青", "#2563eb"],
  ["緑", "#15803d"],
  ["黄", "#ca8a04"],
  ["紫", "#7c3aed"],
  ["ピンク", "#db2777"],
  ["黒", "#1f2937"],
  ["白", "#94a3b8"],
  ["茶", "#92400e"],
  ["金", "#b45309"],
  ["銀", "#64748b"],
  ["オレンジ", "#ea580c"],
  ["グレー", "#6b7280"],
  ["灰", "#6b7280"],
];

function isValidThemeColor(v: string | null | undefined): boolean {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
}

// CR-10: apply a candidate theme color (an image's dominant color or a
// generation result's reported color) to the profile: only when the
// candidate is a valid color, and never over a color the user picked
// manually. The stored color is lowercased and its source becomes
// "auto".
function applyThemeColorCandidate(
  data: ProfileData,
  candidate: string | null | undefined,
): void {
  if (isValidThemeColor(candidate) && data.theme_color_source !== "manual") {
    data.theme_color = (candidate as string).toLowerCase();
    data.theme_color_source = "auto";
  }
}

function inferThemeColorFromElements(
  elements: z.infer<typeof elementsSchema>,
): string | null {
  const fields = [
    elements["メインカラー"],
    elements["服装"],
    elements["髪型・髪色"],
    elements["頭部装飾"],
  ];
  for (const f of fields) {
    if (!f) continue;
    for (const [kw, hex] of THEME_COLOR_KEYWORDS) {
      if (f.includes(kw)) return hex;
    }
  }
  return null;
}

const imageEntrySchema = z.object({
  id: z.string(),
  file: z.string(),
  blob_key: z.string().nullable().default(null),
  is_primary: z.boolean().default(false),
  source: z.string().default("upload"),
});

const preparationItemSchema = z.enum(["done", "pending", "none", "failed"]);

const preparationSchema = z.object({
  image: preparationItemSchema.default("none"),
  link_summary: preparationItemSchema.default("none"),
  greeting: preparationItemSchema.default("pending"),
  // CR-17: 参考動画 (video_transcript). "none" when the profile has no
  // video URLs at all — the item is then 対象外 and never affects the
  // ready judgment, exactly as before this change.
  video: preparationItemSchema.default("none"),
  status: z
    .enum(["preparing", "ready", "needs_attention"])
    .default("preparing"),
});

// Why the last generation for each preparation item failed, kept on the
// profile itself so the list/detail UI can show the reason and offer a
// retry without digging through the request queue (D-03 / R-06).
const preparationErrorsSchema = z.object({
  image: z.string().max(1000).nullable().default(null),
  link_summary: z.string().max(1000).nullable().default(null),
  greeting: z.string().max(1000).nullable().default(null),
  // CR-17: why the last video_transcript attempt failed (or which videos
  // could not be read at all).
  video: z.string().max(1000).nullable().default(null),
});

// Auto-generation stale flags (2026-12-21, 自動生成ボタン化): saving a
// profile no longer starts auto-generation (参考リンクのまとめ / 挨拶・口調・
// 反応・振る舞いの特徴の自動入力 / 反応・振る舞いの特徴の発話例 / 参考動画取り込み) — only the
// 「自動生成」 button on the create/edit screens (runAutoGeneration) or
// an explicit per-item retry does. These server-managed flags record
// which generation inputs changed since the last queued generation, so
// the UI can show 「未生成の変更があります」 next to that button and
// runAutoGeneration knows what is needed. memory_repair remembers a
// portrayal_focus removal (CR-21 addendum 2) whose avatar_memory
// repair must ride along with the next link_summary / video_transcript
// queue. Legacy profiles parse with every flag false (nothing is
// retroactively marked stale). The field is internal state: it is not
// part of the exported avatar-profile JSON.
const autoGenerationStaleSchema = z.object({
  background: z.boolean().default(false),
  links: z.boolean().default(false),
  video: z.boolean().default(false),
  portrayal: z.boolean().default(false),
  memory_repair: z.boolean().default(false),
});

// Representative-image crop range （切り抜き範囲）: the part of the
// representative image this app's cards show enlarged, as a
// rectangle normalized to the image (x/y = top-left, w/h = size,
// all 0-1). Unspecified = cards show the whole image, top-aligned
// (object-position: 50% 0%), so faces are cut off less often.
//
// The crop is THIS APP's display setting only (user decision
// 2026-12-25): it is stored in ui_settings under
// `image_crop:<profile_id>` as { crop, image_key }, never inside
// the profile JSON. exportProfile / importProfile /
// exportAllProfiles (the chara-chat handover) therefore never
// carry it, and profile data is untouched by crop edits.
// image_key records WHICH representative image the crop was chosen
// for (its blob_key ?? file, or the bare image_ref); a crop whose
// image_key no longer matches the current representative is
// ignored on read, so replacing the image resets the display even
// on paths that do not explicitly delete the setting. The image-
// mutating actions also delete the setting outright when they make
// a different image primary (deleteImageCropSetting), so switching
// back to the old image does not revive a stale crop.
export type ImageCrop = { x: number; y: number; w: number; h: number };

function sanitizeImageCropRaw(value: unknown): ImageCrop | null {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const row = value as Record<string, unknown>;
  const nums = [row.x, row.y, row.w, row.h];
  if (!nums.every((v) => typeof v === "number" && Number.isFinite(v)))
    return null;
  const [rawX = 0, rawY = 0, rawW = 0.05, rawH = 0.05] = nums as number[];
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  const x = Math.min(clamp01(rawX), 0.95);
  const y = Math.min(clamp01(rawY), 0.95);
  const w = Math.min(Math.max(rawW, 0.05), 1 - x);
  const h = Math.min(Math.max(rawH, 0.05), 1 - y);
  // Round to 4 decimals so stored values stay compact and stable.
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  return { x: r4(x), y: r4(y), w: r4(w), h: r4(h) };
}

const imageCropObjectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0.05).max(1),
  h: z.number().min(0.05).max(1),
});

// Action input form: a malformed crop becomes null (clear) instead
// of failing the call — the client only ever sends a valid one.
const imageCropInputSchema = z.preprocess(
  sanitizeImageCropRaw,
  imageCropObjectSchema.nullable().default(null),
);

function imageCropKey(profileId: string): string {
  return `image_crop:${profileId}`;
}

// Which representative image a crop belongs to: the effective
// primary entry's blob_key ?? file, else the bare image_ref record.
// Null when the profile shows no representative image at all.
function representativeImageKey(
  data: Pick<ProfileData, "images" | "image_base">,
): string | null {
  const primary = findPrimaryImageEntry(data);
  if (primary) return primary.blob_key ?? primary.file;
  return data.image_base.image_ref;
}

const profileDataSchema = z.object({
  summary: z.string().max(300).default(""),
  greeting: z.string().max(5000).default(""),
  greeting_source: fieldSourceSchema,
  preparation: preparationSchema.default({
    image: "none",
    link_summary: "none",
    greeting: "pending",
    video: "none",
    status: "preparing",
  }),
  preparation_errors: preparationErrorsSchema.default({
    image: null,
    link_summary: null,
    greeting: null,
    video: null,
  }),
  background: z.object({
    text: z.string().max(20000).default(""),
    links: z.array(z.string().max(2000)).max(20).default([]),
    link_summary: z.string().max(5000).nullable().default(null),
    unreadable_links: z.array(z.string().max(2000)).max(20).default([]),
    // CR-07: 「私との関係」 — from this character's point of view, what the
    // user is to them (master, friend, a close associate's friend whose
    // body they are borrowing, …). Optional free text (preset chips in
    // the UI just fill this field). Null/empty means unspecified: the
    // treatment is inferred naturally from the background / call_user_as
    // as before. When set, greeting generation, switch, and
    // profile_apply payloads carry it and the chat side treats it as
    // authoritative for distance/attitude toward the user.
    user_relationship: z.string().max(2000).nullable().default(null),
    // CR-19: 「演じる時期・状況」 (portrayal_focus) — an optional free-text
    // bias toward one specific portrayal / situation of the character
    // (e.g. 中学生の時のみ / 闇落ちした状態 / もしも〜だったら). It is
    // deliberately NOT framed as a "period": any state, form, or what-if
    // setting can be written. The display name 「演じる時期・状況」 is
    // aligned with the character-chat side (user decision 2026-12-25);
    // the meaning is unchanged — it is not limited to a period. Null/empty means unused: NO bias is applied
    // anywhere — generation uses all material as before, acting has no
    // extra premise, preparation judgments are unchanged, and payloads
    // carry no portrayal keys at all. When set, generation payloads
    // (link_summary / video_transcript / flavor_examples /
    // image_generation) carry the value plus an instruction to use ONLY
    // the material matching that portrayal/situation (for videos, the
    // matching chapters/segments) and to report back instead of filling
    // the gap from other states when nothing matches; switch /
    // profile_apply / trial payloads carry it as the premise to act in
    // that portrayal/situation. Legacy profiles parse with null, so
    // existing profiles gain the field empty and nothing else changes.
    portrayal_focus: z.string().max(2000).nullable().default(null),
    // CR-21: the outcome of checking whether the CURRENT portrayal_focus
    // can actually be honored by the source material. "unknown" = not
    // judged yet (no completed link_summary / video_transcript check for
    // the current value); "ok" = at least one completed check found
    // matching material (bias effective); "failed" = every completed
    // check reported no matching material and none found any — the bias
    // is then treated as INACTIVE (payloads carry no portrayal keys,
    // exactly like an unused field) while the profile itself stays
    // fully usable and its preparation status is unaffected. The check
    // state is generation-managed: user edits never set it directly,
    // and changing / clearing portrayal_focus resets it to "unknown"
    // (CR-20's re-queue re-judges it). Legacy profiles parse with
    // "unknown" / null / empty checks, so nothing changes for them.
    portrayal_focus_status: z
      .enum(["unknown", "ok", "failed"])
      .default("unknown"),
    portrayal_focus_failure_reason: z
      .string()
      .max(1000)
      .nullable()
      .default(null),
    portrayal_focus_checks: z
      .object({
        link_summary: z.enum(["match", "no_match"]).nullable().default(null),
        video_transcript: z
          .enum(["match", "no_match"])
          .nullable()
          .default(null),
      })
      .default({ link_summary: null, video_transcript: null }),
    // CR-17: 参考動画URL — video URLs (YouTube etc.) kept SEPARATE from
    // `links`: a video is not read as a web page; the chat side fetches
    // its transcript (字幕/文字起こし) and mines the dialogue for tone
    // material. Legacy profiles parse with an empty list.
    // CR-23: an entry may also be a YouTube playlist URL
    // (youtube.com/playlist?list=…) — it is stored as-is and the
    // video_transcript payload flags it so every video in the list is
    // transcribed (see isYouTubePlaylistUrl / playlist_note).
    video_urls: z.array(z.string().max(2000)).max(20).default([]),
    // CR-17: what the dialogue revealed about the character's tone,
    // written back by a video_transcript request ({video_notes}).
    // Carried in switch / profile_apply / trial payloads as tone
    // reference material.
    video_notes: z.string().max(5000).nullable().default(null),
    video_notes_source: fieldSourceSchema,
    // CR-17: videos whose transcript could not be obtained in the last
    // completed video_transcript batch (entries are the URLs as the
    // chat side reported them, possibly with a reason appended).
    unreadable_videos: z.array(z.string().max(2000)).max(20).default([]),
    // CR-17: bookkeeping for the queue rule — the video URLs the last
    // video_transcript attempt (completed or failed) already covered.
    // A current video_url missing here is 未処理 and (re)queues a
    // request on save; attempted URLs never auto-requeue, so a failure
    // stays visible until a manual retry.
    video_processed_urls: z.array(z.string().max(2000)).max(20).default([]),
  }),
  images: z.array(imageEntrySchema).max(30).default([]),
  image_base: z.object({
    type: z.enum(["image", "elements", "none"]).default("none"),
    image_ref: z.string().max(2000).nullable().default(null),
    elements: elementsSchema,
  }),
  call_user_as: z.string().max(500).nullable().default(null),
  speech: z.object({
    style: z.string().max(STYLE_MAX).nullable().default(null),
    // speech.inferred was removed: nothing ever wrote it (every stored
    // profile carried false) and nothing read it. Legacy JSON / stored
    // rows still carrying it parse fine — zod strips the unknown key,
    // so the value is dropped on read.
    tuning: tuningSchema.default({ free_note: "" }),
    structured: speechStructuredSchema.default(emptySpeechStructured),
    sources: speechSourcesSchema.default(emptySpeechSources),
  }),
  // CR-08: 反応・振る舞いの特徴の設定（量レベル＋項目リスト）。旧プロファイルには
  // 既定値（level 3 / 空の traits）が補われるだけで、既存内容は不変。
  flavor: flavorSchema.default(emptyFlavor),
  // CR-10: テーマカラー。旧プロファイルには既定色＋"default" が補われ、
  // 読み取り時に normalizeThemeColor が要素から推定できれば "auto" に
  // 初期設定する（それ以外の内容は不変）。
  theme_color: z.string().max(20).default(DEFAULT_THEME_COLOR),
  theme_color_source: themeColorSourceSchema.default("default"),
  // voice (kind / speed / reserved) and switch_settings.use_shared_info
  // were removed: both were stored but never consumed anywhere.
  // Legacy JSON / stored rows still carrying them parse fine — zod
  // strips the unknown keys, so the values are dropped on read.
  avatar_memory: z.string().max(20000).default(""),
  character_relations: characterRelationsSchema,
  switch_settings: z.object({
    pass_conversation_summary: z.literal(false).default(false),
  }),
  origin: z.object({
    type: z.enum(["app", "imported", "auto_saved"]).default("app"),
    chat_link: z.string().max(2000).nullable().default(null),
  }),
  candidate_id: z.string().max(500).nullable().default(null),
  // In-app image generation: the generated image lives HERE as a
  // preview (never in `images`) until the user adopts it with
  // 「この画像を代表画像にする」 — whether or not a representative
  // image already exists. Completion never adopts it by itself.
  // Generation is started
  // ONLY by the 「画像を生成」 button — saving or filing a switch
  // request never generates an image, so element edits alone leave
  // the representative image unchanged (the UI warns about exactly
  // that). `elements` snapshots the element specification the
  // generation was started from, so the UI can warn when the elements
  // were edited after generation and the preview no longer matches
  // them. Server-managed: only startImagePreviewGeneration /
  // completeImagePreviewGeneration / adoptImagePreview /
  // discardImagePreview write it; form/stub payloads cannot set it
  // (the merge keeps the stored value), and duplicates/imports start
  // with null. Legacy profiles parse null (a legacy preview's
  // switch_after_adoption flag is stripped — deferred switch issuance
  // was abolished; switch requests are issued immediately).
  image_preview: z
    .object({
      status: z.enum(["generating", "ready", "failed"]),
      blob_key: z.string().max(500).nullable().default(null),
      mime_type: z.string().max(100).nullable().default(null),
      error: z.string().max(1000).nullable().default(null),
      request_id: z.string().max(200),
      updated_at: z.string().max(100),
      elements: elementsObjectSchema.nullable().default(null),
    })
    .nullable()
    .default(null),
  // The element specification the current representative image was
  // generated from (snapshot at generation time), or null when the
  // representative image did not come from element generation (upload
  // / URL / legacy) and no comparison is possible. The edit screen
  // compares it against the saved elements: a mismatch means the
  // elements were changed and saved without regenerating, which is a
  // supported state — the UI warns that the image stays as it is
  // until 「画像を生成」 is pressed. Server-managed like
  // image_preview (the merge keeps the stored value); set by
  // generation registration, cleared when the representative image
  // is replaced by an upload / URL / primary change / removal.
  representative_image_elements: elementsObjectSchema
    .nullable()
    .default(null),
  // CR-24: 「キャラチャットに反映する」 — the user's stored choice for
  // auto-reflecting this profile into the chara-chat app (the one
  // discovered in this environment by its import interface) whenever
  // the profile is created/updated with the checkbox on. true/false
  // once the user has saved with an explicit checkbox state; null =
  // never chosen (the form then follows availability: auto-checked
  // when a target app exists). Legacy profiles parse with null.
  chara_chat_sync: z.boolean().nullable().default(null),
  // CR-24: when the last chara_chat_sync request for this profile
  // completed (ISO string), written ONLY by that kind's write-back.
  // Null = never reflected yet.
  chara_chat_synced_at: z.string().max(100).nullable().default(null),
  // F-3 (TC-N05): monotonic revision of avatar_memory. It advances
  // ONLY when a generation write-back changes avatar_memory (the
  // CR-21 addendum-2 repair path — the one write-back that may
  // replace the memory). The edit form sends the revision it loaded
  // with its save; when that revision is older than the stored one
  // and the submitted memory differs from the stored one, the server
  // keeps the stored memory (the form was opened before the repair
  // landed and must not roll it back). Legacy profiles parse with 0.
  avatar_memory_revision: z.number().int().min(0).default(0),
  // F-6 (TC-12/14/15a): deletion records (tombstones) for auto
  // content the user removed in an edit save — auto catchphrase
  // items, auto flavor trait labels, and per-trait generated example
  // lines. Generation write-back merges consult these records so
  // deleted content is not resurrected by a later union merge; a
  // record is released when the user manually re-enters the same
  // content. Stored inside the profile JSON (no DB schema change).
  // Legacy profiles parse with empty records.
  deletion_records: z
    .object({
      catchphrases: z.array(z.string().max(1000)).max(50).default([]),
      flavor_labels: z.array(z.string().max(200)).max(50).default([]),
      flavor_examples: z
        .record(z.string(), z.array(z.string().max(1000)).max(10))
        .default({}),
    })
    .default({ catchphrases: [], flavor_labels: [], flavor_examples: {} }),
  // Server-managed auto-generation stale flags (see
  // autoGenerationStaleSchema above): set by createProfile /
  // updateProfile when generation inputs change, cleared when the
  // corresponding generation is queued. Form/stub payloads cannot set
  // them (the merge keeps the stored value).
  auto_generation_stale: autoGenerationStaleSchema.default({
    background: false,
    links: false,
    video: false,
    portrayal: false,
    memory_repair: false,
  }),
});

type ProfileData = z.infer<typeof profileDataSchema>;

const profileInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  data: profileDataSchema,
  favorite: z.boolean().default(false),
  // Category assignments by local category id (create/register only;
  // the edit form uses setProfileCategories). When present, the ids
  // replace the new profile's assignments with ancestor exclusion
  // applied server-side; when absent, the profile starts unassigned.
  category_ids: z.array(z.string().min(1)).max(100).optional(),
  // CR-24: the create/edit form's 「キャラチャットに反映する」 checkbox.
  // When true, the save also queues a chara_chat_sync request for the
  // profile (and kicks the mediator) — but only if an import target is
  // actually discovered in this environment; when false/absent nothing
  // is queued. Either way the value is stored as the profile's
  // chara_chat_sync preference.
  sync_to_chara_chat: z.boolean().optional(),
});

type PreparationItem = z.infer<typeof preparationItemSchema>;

function calcPreparation(data: ProfileData): z.infer<typeof preparationSchema> {
  // A stored "failed" state is sticky: it survives recomputation until a new
  // request is queued (createGenerationRequest flips it back to pending) or
  // the item's content actually arrives. This is what keeps a failed
  // generation visible instead of silently reverting to 準備中 (D-03).
  let image: PreparationItem;
  if (data.image_base.type === "none") image = "none";
  // Failed wins over an existing image: the item tracks the latest
  // generation attempt (a failed regeneration must stay visible, D-03).
  // Registering a replacement image clears it explicitly in
  // uploadImage / addImageByUrl.
  else if (data.preparation?.image === "failed") image = "failed";
  else if (data.images.length > 0) image = "done";
  else if (data.image_base.type === "image" && data.image_base.image_ref) image = "done";
  // Element specification without an image is a supported state, not
  // an unfinished one: image generation starts only from the
  // 「画像を生成」 button, never from saving, so a profile saved with
  // elements but no generation is simply imageless ("none") — the UI
  // warns about it in the element editor. Only an actually running
  // in-app generation counts as pending.
  else if (data.image_preview?.status === "generating") image = "pending";
  else image = "none";

  let link_summary: PreparationItem;
  // A stored "pending" hint wins while links exist: it means a (re)generation
  // request is queued (create flow, manual request, or an edit that changed
  // the links), even if a previous summary text is still on file. A stored
  // "failed" wins over both: the latest regeneration attempt failed and the
  // user must see that (with its reason) until they retry.
  if (data.background.links.length > 0 && data.preparation?.link_summary === "failed")
    link_summary = "failed";
  else if (data.background.links.length > 0 && data.preparation?.link_summary === "pending")
    link_summary = "pending";
  else if (data.background.link_summary && data.background.link_summary.trim())
    link_summary = "done";
  else if (data.background.links.length > 0) link_summary = "pending";
  else link_summary = "none";

  // A failed trial/greeting generation stays failed even when an older
  // greeting text is still on file: the failure is about the latest attempt,
  // and it clears only when a new request is queued or one completes.
  let greeting: PreparationItem;
  if (data.preparation?.greeting === "failed") greeting = "failed";
  else if (data.greeting && data.greeting.trim()) greeting = "done";
  else greeting = "pending";

  // CR-17: 参考動画. No video URLs → "none" (対象外): the item never
  // affects the status, so video-less profiles keep the exact previous
  // ready judgment. With URLs, a stored failed/pending hint is sticky
  // like the other items; otherwise the state derives from the stored
  // material: every current URL attempted (video_processed_urls) with
  // notes on file (or a partially readable batch) is done, every URL
  // unreadable with no notes at all is failed, and anything not yet
  // attempted is pending.
  let video: PreparationItem;
  const videoUrls = (data.background.video_urls ?? [])
    .map((u) => u.trim())
    .filter(Boolean);
  if (videoUrls.length === 0) video = "none";
  else if (data.preparation?.video === "failed") video = "failed";
  else if (data.preparation?.video === "pending") video = "pending";
  else {
    const processed = new Set(
      (data.background.video_processed_urls ?? []).map((u) => u.trim()),
    );
    const allProcessed = videoUrls.every((u) => processed.has(u));
    if (!allProcessed) video = "pending";
    else {
      const unreadable = data.background.unreadable_videos ?? [];
      const allUnreadable = videoUrls.every((u) =>
        unreadable.some((e) => e === u || e.startsWith(u)),
      );
      const hasNotes = !!(
        data.background.video_notes && data.background.video_notes.trim()
      );
      video = allUnreadable && !hasNotes ? "failed" : "done";
    }
  }

  const status: "preparing" | "ready" | "needs_attention" =
    image === "failed" ||
    link_summary === "failed" ||
    greeting === "failed" ||
    video === "failed"
      ? "needs_attention"
      : image === "pending" ||
          link_summary === "pending" ||
          greeting === "pending" ||
          video === "pending"
        ? "preparing"
        : "ready";
  return { image, link_summary, greeting, video, status };
}

// CR-06 migration/read path: legacy profiles have speech.style /
// call_user_as values but no structured fields or source flags. Their
// values stay exactly as they are; a value that exists without a recorded
// source is treated as "manual" (it was supplied through the app or an
// import), so future auto write-backs cannot silently replace it. Empty
// structured fields stay empty (null source) until a generation writes
// them back as "auto" or the user types into them ("manual").
function normalizeSpeechSources(data: ProfileData): ProfileData {
  const sources = { ...emptySpeechSources, ...data.speech.sources };
  const structured = { ...emptySpeechStructured, ...data.speech.structured };
  let changed = false;
  const fill = (key: keyof typeof sources, value: string | null | undefined) => {
    if (value && value.trim() && !sources[key]) {
      sources[key] = "manual";
      changed = true;
    }
    if (!value && sources[key]) {
      // A source flag without a value is meaningless; drop it.
      sources[key] = null;
      changed = true;
    }
  };
  fill("first_person", structured.first_person);
  fill("second_person", structured.second_person);
  fill("catchphrase", structured.catchphrase);
  fill("memo", structured.memo);
  fill("call_user_as", data.call_user_as);
  fill("style", data.speech.style);
  const structuredDiff =
    JSON.stringify(structured) !== JSON.stringify(data.speech.structured);
  if (!changed && !structuredDiff) return data;
  return { ...data, speech: { ...data.speech, structured, sources } };
}

// 口癖の話し方への統合: characteristic phrases live inside
// speech.style as one trailing line 「特徴的な言い回し: 〜なのです／〜ですわ」
// instead of the legacy speech.structured.catchphrase field. The legacy
// key stays in the schema so old JSON / history snapshots still parse;
// normalization folds its value into style and nulls the key.
//
// splitStyle / composeStyle are the single place that reads and
// rebuilds that line (G1): both half-width and full-width colons are
// accepted when reading (L-1) and the canonical half-width form is
// written; items are managed ONLY inside the line and deduplicated
// by exact match, so a phrase that merely appears in the body text
// still enters the line and stays trackable by the deletion records
// (L-2); the body is never tail-cut to fit the line (L-3 — the
// budget is STYLE_BODY_LIMIT + CATCHPHRASE_ITEMS_LIMIT within
// STYLE_MAX, and over-budget item lists drop whole trailing items,
// the v2.2 joinCatchphraseItems rule).
const CATCHPHRASE_LINE_PREFIX = "特徴的な言い回し: ";
const CATCHPHRASE_LINE_RE = /^\s*特徴的な言い回し\s*[:：]\s*(.*)$/;

function dedupeItems(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) if (item && !out.includes(item)) out.push(item);
  return out;
}

function sameItemList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// Split style into its body and the 特徴的な言い回し items. Several
// such lines (hand-edited, full-width colon, …) merge into one item
// list; the body keeps every other line exactly as written.
function splitStyle(style: string | null): { body: string; items: string[] } {
  const bodyLines: string[] = [];
  const items: string[] = [];
  for (const line of (style ?? "").split("\n")) {
    const m = CATCHPHRASE_LINE_RE.exec(line);
    if (m) {
      for (const item of splitCatchphraseItems(m[1]))
        if (!items.includes(item)) items.push(item);
    } else bodyLines.push(line);
  }
  return { body: bodyLines.join("\n").trimEnd(), items };
}

// Compose body + the 特徴的な言い回し line. The body is never cut;
// when the items do not fit the remaining budget, whole trailing
// items are dropped instead of cutting one mid-phrase. Callers skip
// composing entirely when the item list is unchanged, so an
// untouched style string (and its source flag) stays byte-identical.
function composeStyle(body: string, items: string[]): string | null {
  const room =
    STYLE_MAX - body.length - (body ? 1 : 0) - CATCHPHRASE_LINE_PREFIX.length;
  const joined = joinCatchphraseItems(
    items,
    Math.min(CATCHPHRASE_ITEMS_LIMIT, Math.max(room, 0)),
  );
  const line = joined ? `${CATCHPHRASE_LINE_PREFIX}${joined}` : "";
  const out = body && line ? `${body}\n${line}` : body || line;
  return out || null;
}

// Fold a legacy catchphrase value into style (M-6/L-4): pure — the
// input object is never mutated and repeated calls on the same
// stored row return the same result (the migration re-runs on every
// read until a save persists it). Source resolution follows the
// v2.2 rule that a value without a recorded source is manual:
// - legacy catchphrase manual or source-less (with a value), or a
//   manual style → the migrated style is manual (so a manually
//   authored phrase can never become auto-regenerable by moving;
//   the whole style becoming manual is the accepted side effect);
// - legacy auto + style auto → auto;
// - legacy auto + empty source-less style → auto;
// - legacy auto + a source-less style value → left source-less here,
//   so normalizeSpeechSources (which runs next) marks it manual,
//   exactly as v2.2 treated that style value.
function migrateCatchphraseIntoStyle(data: ProfileData): ProfileData {
  const legacy = data.speech.structured.catchphrase;
  const legacySource = data.speech.sources.catchphrase;
  const legacyItems = splitCatchphraseItems(legacy);
  if (legacyItems.length === 0) {
    if (legacy === null && legacySource === null) return data;
    return {
      ...data,
      speech: {
        ...data.speech,
        structured: { ...data.speech.structured, catchphrase: null },
        sources: { ...data.speech.sources, catchphrase: null },
      },
    };
  }
  const prev = splitStyle(data.speech.style);
  const items = dedupeItems([...prev.items, ...legacyItems]);
  const style = composeStyle(prev.body, items);
  let styleSource = data.speech.sources.style;
  if (legacySource !== "auto" || styleSource === "manual")
    styleSource = "manual";
  else if (styleSource === null && !(data.speech.style ?? "").trim())
    styleSource = "auto";
  return {
    ...data,
    speech: {
      ...data.speech,
      style,
      structured: { ...data.speech.structured, catchphrase: null },
      sources: { ...data.speech.sources, style: styleSource, catchphrase: null },
    },
  };
}

// The merged (manual-priority) speech view handed to the chat side in
// switch / profile_apply payloads and generation requests: stored values
// already ARE the merge result, because manual values are never
// overwritten by auto write-backs.
function mergedSpeechView(data: ProfileData) {
  return {
    first_person: data.speech.structured.first_person,
    second_person: data.speech.structured.second_person,
    call_user_as: data.call_user_as,
    memo: data.speech.structured.memo,
    style: data.speech.style,
    tuning: data.speech.tuning,
  };
}

function manualSpeechFields(data: ProfileData): SpeechFieldKey[] {
  return SPEECH_FIELD_KEYS.filter(
    (k) => data.speech.sources[k] === "manual",
  );
}

// The structured speech fields (CR-06) as they travel in generation
// payloads: the stored structured values plus the top-level
// call_user_as. With `withStyle`, the free-text style rides along as a
// final key (the profile_apply payload shape).
function speechStructuredPayload(
  data: ProfileData,
  opts?: { withStyle?: boolean },
) {
  const structured = {
    first_person: data.speech.structured.first_person,
    second_person: data.speech.structured.second_person,
    call_user_as: data.call_user_as,
    memo: data.speech.structured.memo,
  };
  return opts?.withStyle
    ? { ...structured, style: data.speech.style }
    : structured;
}

// The full stored flavor trait list as it travels in generation
// payloads (CR-08/CR-14): each trait with copied examples/scenes, its
// frequency (null = follows the global level) made explicit, and its
// effective_frequency (frequency ?? level).
function flavorTraitsPayload(data: ProfileData) {
  const flavor = data.flavor ?? emptyFlavor;
  return flavor.traits.map((t) => ({
    ...t,
    examples: [...t.examples],
    scenes: [...t.scenes],
    frequency: t.frequency ?? null,
    effective_frequency: effectiveFlavorFrequency(t, flavor.level),
  }));
}

// The manual flavor traits only, in the reduced shape generation
// payloads carry (the write-back must never change or remove these).
function manualFlavorTraitsPayload(data: ProfileData) {
  const level = (data.flavor ?? emptyFlavor).level;
  return manualFlavorTraits(data).map((t) => ({
    label: t.label,
    examples: [...t.examples],
    scenes: [...t.scenes],
    frequency: t.frequency ?? null,
    effective_frequency: effectiveFlavorFrequency(t, level),
  }));
}

// Parse a client-supplied generation payload: a JSON object is used
// as-is; valid JSON that is not an object (or is an array) yields an
// empty object; unparseable text is kept as a note.
function parsePayloadObject(raw: string): Record<string, unknown> {
  try {
    const p = JSON.parse(raw) as unknown;
    if (p && typeof p === "object" && !Array.isArray(p)) {
      return p as Record<string, unknown>;
    }
    return {};
  } catch {
    return { note: raw };
  }
}

// The element specification a generation-request payload itself
// carries (top-level `elements`, or nested under `image_base`), parsed
// through the element schema so partial / legacy-key payloads assemble
// the same way stored elements do. Null when the payload carries no
// filled element — callers then fall back to the profile's stored
// elements.
function elementsFromPayloadObject(
  obj: Record<string, unknown>,
): z.infer<typeof elementsObjectSchema> | null {
  const candidates: unknown[] = [obj.elements];
  const base = obj.image_base;
  if (base && typeof base === "object" && !Array.isArray(base))
    candidates.push((base as Record<string, unknown>).elements);
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
      continue;
    const parsed = elementsObjectSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const filled = hasFilledElements(parsed.data);
    if (filled) return parsed.data;
  }
  return null;
}

// ---------------------------------------------------------------------------
// CR-19: 「演じる時期・状況」 (portrayal_focus) payload helpers
// ---------------------------------------------------------------------------

// The stored value, normalized: a non-empty trimmed string, or null when
// the field is unused. EVERY portrayal payload inclusion keys off this:
// null → no portrayal keys and no bias instruction anywhere (the payload
// stays exactly as before this change).
function portrayalFocusValue(data: ProfileData): string | null {
  const v = data.background.portrayal_focus?.trim();
  return v ? v : null;
}

// Bias instruction for material-based generation (link_summary /
// flavor_examples): use only the parts of the sources that match the
// specified portrayal/situation. CR-21: when NOTHING in the sources
// matches, do NOT let the summary/tone collapse into a "no material"
// text — ignore the bias, build from ALL the material as usual, and
// report the miss in the write-back (portrayal_focus_no_match: true
// plus portrayal_focus_no_match_reason) so the app can mark the
// specification as failed and show the reason.
function portrayalGenerationNote(pf: string): string {
  return `portrayal_focus（演じる時期・状況）として「${pf}」が指定されています。資料のうち、この姿・状況に当たる部分だけを材料にしてください。他の時期・状態の内容で勝手に補わないでください。指定の姿・状況に当たる資料が無い場合は、バイアス指定を無視して資料全体から通常どおり要約・口調を作ってください（要約や口調を「該当資料はありませんでした」という文面そのものに置き換えないでください）。そのうえで、result に portrayal_focus_no_match: true と portrayal_focus_no_match_reason（例: 参考リンクに指定の姿・状況の記述がない、といった理由文）を必ず含めてください。当たる資料が見つかった場合は portrayal_focus_no_match を含めないでください。`;
}

// Bias instruction for video_transcript: same filtering rule, plus the
// chapter/segment selection the video case needs. CR-21: the same
// fall-back contract as portrayalGenerationNote — no matching segment
// means build from the whole transcript as usual and report the miss
// with a reason, never replace video_notes with a "no material" text.
function portrayalVideoNote(pf: string): string {
  return `portrayal_focus（演じる時期・状況）として「${pf}」が指定されています。各動画の文字起こしのうち、この姿・状況に当たるチャプター・区間だけを選んで材料にしてください。他の時期・状態の台詞で勝手に補わないでください。指定の姿・状況に当たるチャプター・区間が無い場合は、バイアス指定を無視して文字起こし全体から通常どおり口調の材料を作ってください（video_notes を「該当区間はありませんでした」という文面そのものに置き換えないでください）。そのうえで、result に portrayal_focus_no_match: true と portrayal_focus_no_match_reason（例: 参考動画に指定の姿・状況の場面がない、といった理由文）を必ず含めてください。当たる区間が見つかった場合は portrayal_focus_no_match を含めないでください。`;
}

// Bias instruction for image_generation: depict that portrayal/situation.
function portrayalImageNote(pf: string): string {
  return `portrayal_focus（演じる時期・状況）として「${pf}」が指定されています。画像はその姿・状況の見た目・雰囲気で生成してください。要素や資料のうち、その姿・状況に当たらない時期・状態の特徴は使わないでください。`;
}

// Premise instruction for acting (switch / profile_apply / trial
// conversation): respond AS that portrayal/situation.
function portrayalActingNote(pf: string): string {
  return `portrayal_focus（演じる時期・状況）として「${pf}」が指定されています。演じる際の前提として、その姿・状況で応答してください（口調・言葉遣い・態度・知識・振る舞いは、その姿・状況に合わせてください）。`;
}

// CR-21: is the bias currently EFFECTIVE? The field must be set AND
// its check state must not be "failed". While failed, the bias is
// treated as inactive everywhere: generation / switch / profile_apply
// / trial payloads carry no portrayal keys and no bias instruction —
// byte-for-byte the payload of a profile that never used the field —
// so content is built from all material as usual. The stored
// portrayal_focus value itself is kept (the user can see what they
// specified, and a later re-check that finds matching material flips
// the state back to "ok" and re-activates the bias).
function portrayalBiasActive(data: ProfileData): boolean {
  return (
    portrayalFocusValue(data) !== null &&
    data.background.portrayal_focus_status !== "failed"
  );
}

// The portrayal value to hand over in payloads / switch output: the
// stored value while the bias is effective, null while it is failed
// (or unused) — null means "no bias" to the chat side.
function portrayalEffectiveValue(data: ProfileData): string | null {
  return portrayalBiasActive(data) ? portrayalFocusValue(data) : null;
}

// The portrayal payload fields, with the bias instruction built by
// `makeNote`. Empty object when the field is unused OR its bias failed
// (CR-21), so spreading / assigning it leaves the payload untouched.
function portrayalFields(
  data: ProfileData,
  makeNote: (pf: string) => string,
): Record<string, string> {
  const pf = portrayalEffectiveValue(data);
  if (!pf) return {};
  return {
    portrayal_focus: pf,
    background_portrayal_focus: pf,
    portrayal_focus_note: makeNote(pf),
  };
}

// Payload fields for material-based generation kinds.
function portrayalGenerationFields(
  data: ProfileData,
): Record<string, string> {
  return portrayalFields(data, portrayalGenerationNote);
}

// Payload fields for acting kinds (profile_apply; switch output uses
// the same value/note pair through its typed schema).
function portrayalActingFields(data: ProfileData): Record<string, string> {
  return portrayalFields(data, portrayalActingNote);
}

// CR-21: record the outcome of one completed portrayal check
// (link_summary / video_transcript write-back) against the CURRENT
// portrayal_focus value, and re-derive the status:
//   - any completed check found matching material → "ok" (bias on),
//     failure reason cleared;
//   - at least one check completed and ALL of them reported no match
//     → "failed", with the latest no-match reason kept for display;
//   - no check completed yet → "unknown".
// A check only counts while a focus is actually set; write-backs for
// focus-less profiles never touch the state. This never touches the
// preparation state — a failed bias is NOT a preparation failure and
// the profile stays ready/usable.
function recordPortrayalCheck(
  data: ProfileData,
  kind: "link_summary" | "video_transcript",
  result: "match" | "no_match",
  reason: string | null,
): void {
  if (!portrayalFocusValue(data)) return;
  const checks = {
    ...data.background.portrayal_focus_checks,
    [kind]: result,
  };
  const outcomes = [checks.link_summary, checks.video_transcript].filter(
    (v): v is "match" | "no_match" => v !== null,
  );
  let status: "unknown" | "ok" | "failed" =
    data.background.portrayal_focus_status;
  let failureReason = data.background.portrayal_focus_failure_reason;
  if (outcomes.includes("match")) {
    status = "ok";
    failureReason = null;
  } else if (outcomes.length > 0) {
    status = "failed";
    if (result === "no_match") {
      failureReason =
        reason ??
        (kind === "link_summary"
          ? "参考リンクに指定の姿・状況に当たる資料がありませんでした"
          : "参考動画に指定の姿・状況に当たる区間がありませんでした");
    }
  }
  data.background = {
    ...data.background,
    portrayal_focus_checks: checks,
    portrayal_focus_status: status,
    portrayal_focus_failure_reason: failureReason,
  };
}

// CR-21: pull the portrayal verdict out of a generation write-back
// result. The CR-21 contract is portrayal_focus_no_match: true plus
// portrayal_focus_no_match_reason (a human-readable reason). A result
// without the flag means the check found (or used) material normally.
function extractPortrayalVerdict(parsed: Record<string, unknown>): {
  noMatch: boolean;
  reason: string | null;
} {
  if (parsed.portrayal_focus_no_match !== true)
    return { noMatch: false, reason: null };
  const raw =
    typeof parsed.portrayal_focus_no_match_reason === "string"
      ? parsed.portrayal_focus_no_match_reason.trim().slice(0, 1000)
      : "";
  return { noMatch: true, reason: raw || null };
}

// CR-21 (addendum): does this text look like the bare "no matching
// material" notice the pre-CR-21 write-back contract produced — the
// single sentence that once replaced whole summaries / video_notes
// (「指定の姿・状況（…）に当たる資料はありませんでした」)? Used as a
// storage guard: when a write-back reports portrayal_focus_no_match,
// its content fields are supposed to carry the full-material content;
// a content field that is missing, or that is just this notice, must
// never overwrite the stored summary / notes — the stored content is
// kept instead. A long text is never treated as the notice (a real
// full-material summary may mention the miss in passing).
function isPortrayalNoMatchNotice(text: string): boolean {
  const t = text.trim();
  if (t.length > 300) return false;
  return (
    t.includes("に当たる資料はありませんでした") ||
    t.includes("に当たる区間はありませんでした") ||
    (t.includes("指定の姿・状況") && t.includes("ありませんでした"))
  );
}

// CR-21 (addendum 2): when portrayal_focus is REMOVED (set → cleared),
// that save is a repair trigger: alongside the link/video re-queues,
// the profile's avatar_memory is repaired too. The re-queue payloads
// carry the current avatar_memory plus this instruction; the chat side
// returns a repaired avatar_memory in the write-back result ONLY when
// something actually had to be removed (completeGenerationRequest
// applies a returned non-empty avatar_memory for requests whose
// payload carries the avatar_memory_repair marker, and keeps the
// stored memory untouched otherwise — an empty write-back never wipes
// the memory). Saves where portrayal_focus does not actually change
// never carry these fields: no re-queue, no memory repair.
const AVATAR_MEMORY_REPAIR_NOTE =
  "このプロファイルでは「演じる時期・状況」（portrayal_focus）の指定が削除されました。payload の avatar_memory（このプロファイルの過去の出来事・思い出）に、以前の状況指定に由来して書き込まれた要素（指定の姿・状況を前提とする記述・その前提で生成された内容など）が含まれていれば、それらを取り除き、それ以外の事実経過は保持した avatar_memory を、書き戻し result の avatar_memory として返してください。状況指定に由来する要素が無ければ、avatar_memory は result に含めないでください（その場合は既存のメモリーがそのまま保持されます）。";

function portrayalMemoryRepairFields(
  data: ProfileData,
): Record<string, unknown> {
  return {
    avatar_memory: data.avatar_memory,
    avatar_memory_repair: true,
    avatar_memory_repair_note: AVATAR_MEMORY_REPAIR_NOTE,
  };
}

// CR-32: does this generation request's payload carry the
// regenerate_from_background marker? updateProfile queues (or
// refreshes) a trial_conversation request with that marker when a save
// actually changes background.text (人物設定） to a non-empty value, so
// the auto-input fields （口調・挨拶の例・反応・振る舞いの特徴） are re-inferred from
// the updated text instead of staying stale (the P3 finding). Only a
// marked trial_conversation write-back uses the replacement rules in
// applyRegeneratedAutoSpeechFields / applyRegeneratedAutoFlavorTraits;
// every unmarked write-back keeps the CR-18/CR-20 merge rules exactly.
function payloadFlag(reqPayload: string, key: string): boolean {
  try {
    const p = JSON.parse(reqPayload) as unknown;
    return !!(
      p &&
      typeof p === "object" &&
      !Array.isArray(p) &&
      (p as Record<string, unknown>)[key] === true
    );
  } catch {
    return false;
  }
}

function requestHasBackgroundRegen(reqPayload: string): boolean {
  return payloadFlag(reqPayload, "regenerate_from_background");
}

// Does this generation request's payload carry the CR-21 addendum-2
// memory-repair marker? Only those requests' write-backs may replace
// avatar_memory (and only with a non-empty returned value).
function requestHasMemoryRepair(reqPayload: string): boolean {
  return payloadFlag(reqPayload, "avatar_memory_repair");
}

// CR-21 addendum 2: apply a write-back's avatar_memory repair. Only a
// request queued as a portrayal_focus removal repair (requested) whose
// result returns a non-empty avatar_memory replaces the stored memory;
// the stored value is the returned text trimmed and capped at the
// schema limit (20000 chars). Anything else leaves the stored memory
// exactly as it was.
function applyAvatarMemoryRepair(
  data: ProfileData,
  parsed: Record<string, unknown>,
  requested: boolean,
): void {
  if (
    requested &&
    typeof parsed.avatar_memory === "string" &&
    parsed.avatar_memory.trim()
  ) {
    const next = parsed.avatar_memory.trim().slice(0, 20000);
    // F-3: a generation write-back that actually CHANGES
    // avatar_memory advances its revision, so an edit form opened
    // before the repair can be recognized as stale at save time and
    // cannot roll the repaired memory back (TC-N05).
    if (next !== data.avatar_memory) {
      data.avatar_memory = next;
      data.avatar_memory_revision = (data.avatar_memory_revision ?? 0) + 1;
    }
  }
}

// Extract structured speech fields from a generation write-back result.
// Accepts flat keys (first_person, …), a nested speech / speech_structured
// / speech_fields / structured object, and the common aliases the chat
// side might use.
function extractSpeechUpdates(
  parsed: Record<string, unknown>,
): SpeechUpdates {
  const containers: Record<string, unknown>[] = [parsed];
  for (const key of ["speech", "speech_structured", "speech_fields", "structured"]) {
    const v = parsed[key];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      containers.push(v as Record<string, unknown>);
    }
  }
  const aliases: Record<SpeechFieldKey | "catchphrase", string[]> = {
    first_person: ["first_person", "firstPerson"],
    second_person: ["second_person", "secondPerson"],
    call_user_as: ["call_user_as", "callUserAs", "user_call"],
    catchphrase: ["catchphrase", "catch_phrase", "verbal_tic"],
    memo: ["memo", "speech_memo", "ending_note", "tone_memo"],
    style: ["style", "speech_style"],
  };
  const limits: Record<SpeechFieldKey | "catchphrase", number> = {
    first_person: 500,
    second_person: 500,
    call_user_as: 500,
    catchphrase: 1000,
    memo: 2000,
    // STYLE_MAX, not the body limit: cutting a returned style at
    // 5000 would amputate its trailing 特徴的な言い回し line first
    // (L-3). The body is capped separately when applied.
    style: STYLE_MAX,
  };
  const out: SpeechUpdates = {};
  for (const field of [...SPEECH_FIELD_KEYS, "catchphrase"] as const) {
    for (const container of containers) {
      let found: string | null = null;
      for (const alias of aliases[field]) {
        const v = container[alias];
        if (typeof v === "string" && v.trim()) {
          found = v.trim().slice(0, limits[field]);
          break;
        }
      }
      if (found) {
        out[field] = found;
        break;
      }
    }
  }
  return out;
}

// The formal write-back channel for new 特徴的な言い回し items is the
// catchphrases array (top level, or nested in speech /
// speech_structured); a legacy catchphrase string is also accepted
// via extractSpeechUpdates. The stored form stays the single line
// inside speech.style — no independent catchphrase field returns.
function extractCatchphraseCandidates(
  parsed: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  const containers: Record<string, unknown>[] = [parsed];
  for (const key of ["speech", "speech_structured", "speech_fields", "structured"]) {
    const v = parsed[key];
    if (v && typeof v === "object" && !Array.isArray(v))
      containers.push(v as Record<string, unknown>);
  }
  for (const container of containers) {
    const v = container.catchphrases;
    if (Array.isArray(v)) {
      for (const c of v)
        if (typeof c === "string" && c.trim()) out.push(c.trim());
    } else if (typeof v === "string" && v.trim()) {
      out.push(v.trim());
    }
  }
  return out;
}

// Apply auto-generated speech fields (CR-06): a field whose source is
// "manual" is NEVER overwritten; auto/unset fields take the new value and
// become "auto". Returns the updated data.
function applyAutoSpeechFields(
  data: ProfileData,
  updates: SpeechUpdates,
  opts: { mode: "merge" | "replace"; candidates?: string[] } = {
    mode: "merge",
  },
): ProfileData {
  const next = structuredClone(data);
  for (const field of SPEECH_FIELD_KEYS) {
    if (field === "style") continue; // handled as a whole below
    const value = updates[field];
    // N-2: an empty / whitespace-only write-back value never clears
    // an auto value (the v2.2 rule).
    if (!value || !value.trim()) continue;
    if (next.speech.sources[field] === "manual") continue;
    if (field === "call_user_as") next.call_user_as = value;
    else next.speech.structured[field] = value;
    next.speech.sources[field] = "auto";
  }
  // 話し方 + 特徴的な言い回し, handled together (R-1): whatever the
  // generation side returns, the existing items survive a merge
  // write-back — the server re-attaches them to the returned body
  // instead of trusting the returned style to still contain the
  // line. A manual style is never rewritten at all (body or line).
  if (next.speech.sources.style !== "manual") {
    const tombstoned = new Set(data.deletion_records?.catchphrases ?? []);
    const prev = splitStyle(data.speech.style);
    const returned = updates.style?.trim()
      ? splitStyle(updates.style)
      : null;
    const fresh = dedupeItems([
      ...(returned?.items ?? []),
      ...splitCatchphraseItems(updates.catchphrase),
      ...(opts.candidates ?? []).flatMap((c) => splitCatchphraseItems(c)),
    ]).filter((item) => !tombstoned.has(item));
    // CR-32 replacement: the returned set replaces the stored items
    // only when at least one usable item actually came back; an
    // empty / all-tombstoned return keeps the existing items (the
    // v2.2 behavior, L-11).
    const items =
      opts.mode === "replace" && fresh.length > 0
        ? fresh
        : dedupeItems([...prev.items, ...fresh]);
    const body = returned
      ? returned.body.slice(0, STYLE_BODY_LIMIT)
      : prev.body;
    // Skip composing when nothing would change, so the stored
    // string (and its source) stays exactly as it was.
    if (returned || !sameItemList(items, prev.items)) {
      const composed = composeStyle(body, items);
      if (composed !== data.speech.style) {
        next.speech.style = composed;
        next.speech.sources.style = "auto";
      }
    }
  }
  next.speech.structured.catchphrase = null;
  next.speech.sources.catchphrase = null;
  return next;
}

type FlavorTrait = z.infer<typeof flavorTraitSchema>;

// CR-08: the merged flavor view handed to the chat side in switch /
// profile_apply payloads and generation requests: the user's level plus
// the ENABLED traits only (manual and auto alike — stored traits already
// are the manual-priority merge result, because write-backs never touch
// manual traits). Disabled traits stay on the profile but are excluded
// here, so the chat side never performs them.
// CR-14: each trait also carries frequency (the stored per-trait value,
// null = follows global), effective_frequency (frequency ?? level) and
// frequency_is_custom. Traits whose effective frequency is 0 stay in
// the list with effective_frequency 0 explicitly, so the chat side
// treats them exactly like disabled traits: never show them.
function mergedFlavorView(data: ProfileData) {
  const flavor = data.flavor ?? emptyFlavor;
  return {
    level: flavor.level,
    traits: flavor.traits
      .filter((t) => t.enabled)
      .map((t) => {
        const frequency = t.frequency ?? null;
        const effective = effectiveFlavorFrequency(t, flavor.level);
        return {
          id: t.id,
          label: t.label,
          examples: [...t.examples],
          scenes: [...t.scenes],
          enabled: true,
          source: t.source,
          // CR-12: traits with auto_examples on are improvisation targets
          // for the chat side; once examples are stored they are the model
          // lines to follow. Off traits with no examples stay label-only
          // improvisation, as before.
          auto_examples: t.auto_examples ?? false,
          frequency,
          effective_frequency: effective,
          frequency_is_custom: frequency !== null,
        };
      }),
  };
}

function manualFlavorTraits(data: ProfileData): FlavorTrait[] {
  return (data.flavor ?? emptyFlavor).traits.filter(
    (t) => t.source === "manual",
  );
}

// Extract flavor traits from a generation write-back result (CR-08).
// Accepts {flavor: {traits: [...]}}, {flavor_traits: [...]}, or
// {traits: [...]}, with per-trait aliases (label/name, examples/example/
// example, scenes/scene/triggers, enabled). Everything is truncated to
// the profile schema limits so an over-long write-back cannot make the
// next parseData throw into the all-defaults fallback (D-02 class).
// CR-12: a write-back trait may omit auto_examples; undefined means
// "unspecified" and applyAutoFlavorTraits defaults it to ON, because
// traits arriving through a generation write-back come from the
// full-auto flow (the URL-based initial creation above all).
type ExtractedFlavorTrait = Omit<FlavorTrait, "id" | "source" | "auto_examples" | "frequency"> & {
  auto_examples?: boolean;
  // CR-14: undefined = unspecified in the write-back (defaults to null =
  // follow global when stored); null or 0-5 is an explicit value.
  frequency?: number | null;
};

function extractFlavorTraits(
  parsed: Record<string, unknown>,
): ExtractedFlavorTrait[] {
  let rawList: unknown = null;
  const flavorObj =
    parsed.flavor && typeof parsed.flavor === "object" && !Array.isArray(parsed.flavor)
      ? (parsed.flavor as Record<string, unknown>)
      : null;
  if (flavorObj && Array.isArray(flavorObj.traits)) rawList = flavorObj.traits;
  else if (Array.isArray(parsed.flavor_traits)) rawList = parsed.flavor_traits;
  else if (Array.isArray(parsed.traits)) rawList = parsed.traits;
  if (!Array.isArray(rawList)) return [];
  const out: ExtractedFlavorTrait[] = [];
  for (const item of rawList.slice(0, 50)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const t = item as Record<string, unknown>;
    const labelRaw =
      typeof t.label === "string" ? t.label : typeof t.name === "string" ? t.name : "";
    const label = labelRaw.trim().slice(0, 200);
    if (!label) continue;
    const examplesRaw: unknown[] = Array.isArray(t.examples)
      ? t.examples
      : typeof t.example === "string"
        ? [t.example]
        : typeof t.examples_text === "string"
          ? [t.examples_text]
          : [];
    const examples = examplesRaw
      .filter((e): e is string => typeof e === "string")
      .map((e) => e.trim().slice(0, 1000))
      .filter(Boolean)
      .slice(0, 10);
    const scenesRaw: unknown[] = Array.isArray(t.scenes)
      ? t.scenes
      : Array.isArray(t.scene)
        ? t.scene
        : Array.isArray(t.triggers)
          ? t.triggers
          : typeof t.scene === "string"
            ? [t.scene]
            : [];
    const scenes = scenesRaw
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 10);
    // CR-14: per-trait frequency may arrive as frequency or
    // effective_frequency; validate to an integer 0-5, else unspecified.
    const freqRaw =
      typeof t.frequency === "number"
        ? t.frequency
        : typeof t.effective_frequency === "number"
          ? t.effective_frequency
          : t.frequency === null
            ? null
            : undefined;
    const frequency: number | null | undefined =
      freqRaw === null
        ? null
        : typeof freqRaw === "number" && Number.isFinite(freqRaw)
          ? Math.min(5, Math.max(0, Math.round(freqRaw)))
          : undefined;
    out.push({
      label,
      examples,
      scenes,
      enabled: typeof t.enabled === "boolean" ? t.enabled : true,
      auto_examples:
        typeof t.auto_examples === "boolean" ? t.auto_examples : undefined,
      frequency,
    });
  }
  return out;
}

// CR-20: shared merge-rule notes carried in generation payloads. The
// speech note states the CR-18 policy (first unified for
// video_transcript, now applied to link_summary / trial_conversation
// write-backs as well); the flavor note states the CR-20 merge policy.
const SPEECH_MERGE_NOTE =
  "話し方の書き戻しはマージ規則（CR-20／CR-18）で反映されます：特徴的な言い回し（旧・口癖）は、style（話し方）末尾の「特徴的な言い回し: 〜／〜」の1行で管理され、サーバー側で既存の項目と和集合マージされます（既存の言い回しは消えません。新しい候補だけを catchphrases（配列）で返すか、style 末尾のこの行に「／」区切りで足してください）。一人称・一般的な二人称（first_person / second_person）は未設定のときだけ埋められ、既に値がある場合は書き戻し側の推定で上書きされません。メモ・話し方（memo / style）を返す場合は、この payload の speech / speech_structured に含まれる既存の話し方を土台に、その内容を消さず、統合した文章として返してください（返した文章がそのまま自動項目に反映されます。末尾の「特徴的な言い回し:」行は消さずに残してください）。manual_speech_fields に挙がった欄はユーザーの手動指定なので変更しないでください（サーバー側でも手動欄への反映は行われません）。";

const FLAVOR_MERGE_NOTE =
  "反応・振る舞いの特徴の書き戻しはマージ規則（CR-20）で反映されます：書き戻しに含まれる自動項目は、ラベルが一致する既存の自動項目を土台に更新されます（例文は既存を保持しつつ新しいものを足します。場面・有効/無効・頻度は既存の値を優先し、書き戻し側の値で上書きしません）。ラベルが新しい項目は自動項目として追加されます。書き戻しに含まれなかった既存の自動項目は削除されず、そのまま残ります。manual_flavor_traits に挙がった項目（ユーザーの手動指定）は書き戻しで変更・削除しないでください。反応・振る舞いの特徴の量（level）はユーザーのバー設定なので変更しないでください。";

// CR-32: replacement-rule notes for a regenerate_from_background
// trial_conversation request (queued by updateProfile when
// background.text actually changed). These REPLACE the CR-20 merge
// notes in that request's payload: the whole point of the request is
// that the auto-input fields follow the UPDATED 人物設定 text, so the
// chat side must re-infer them from scratch instead of merging with
// the stale auto values. Manual fields stay untouchable, as always.
const BACKGROUND_REGEN_SPEECH_NOTE =
  "このリクエストは人物設定の変更に伴う作り直しです。話し方の書き戻しは置き換え規則（CR-32）で反映されます：一人称・一般的な二人称・私の呼び方（first_person / second_person / call_user_as）は、自動項目の場合、返した値で置き換わります。特徴的な言い回しは catchphrases 配列で返した集合で置き換えられます（1つも返さなかった場合は、既存の言い回しが残ります）。メモ・話し方（memo / style）は、自動項目の場合、返した文章で置き換わります（style の末尾には「特徴的な言い回し: 〜／〜」の行を付けてください）。manual_speech_fields に挙がった口調欄はユーザーの手動指定なので変更しないでください（サーバー側でも手動欄への反映は行われません）。";
const BACKGROUND_REGEN_FLAVOR_NOTE =
  "このリクエストは人物設定テキストの更新に伴う自動入力の再生成です（regenerate_from_background）。反応・振る舞いの特徴の書き戻しは通常のマージ規則（CR-20）ではなく置換で反映されます：自動項目は、書き戻しに含まれる項目の集合で置き換えられます（含まれなかった既存の自動項目は削除されます）。更新後の人物設定テキストに合う自動項目の集合全体を返してください。manual_flavor_traits に挙がった項目（ユーザーの手動指定）は書き戻しで変更・削除しないでください。反応・振る舞いの特徴の量（level）はユーザーのバー設定なので変更しないでください。";
const BACKGROUND_REGEN_NOTE =
  "人物設定テキスト（background / background_text）が更新されたため、自動入力（話し方・挨拶の例・反応・振る舞いの特徴）を更新後の人物設定テキストから作り直してください。更新後の人物設定テキストを主材料に、話し方・挨拶の例・反応・振る舞いの特徴を新規に推定し直し、結果は {greeting, speech: {first_person, second_person, call_user_as, memo, style}, catchphrases: [...], flavor_traits: [{label, examples[], scenes[], enabled}]} の形で返してください。挨拶の例（greeting）は新しい話し方で作り直してください（手動で編集された挨拶の例は、プレビューで新しい案を見せて採用された場合を除き、サーバー側で上書きされません）。manual_speech_fields / manual_flavor_traits に挙がった手動指定は変更しないでください。それ以外の自動項目は今回の推定で置き換わります：一人称・一般的な二人称・呼び方は新しい推定を返し、特徴的な言い回しは既存との和集合ではなく新しい集合だけを catchphrases で返してください。memo / style は既存の文章との統合ではなく、更新後の人物設定に基づいて新規に書き直して返してください。反応・振る舞いの特徴は既存の自動項目とのマージではなく、更新後の人物設定に合う自動項目の集合全体を返してください（含まれなかった既存の自動項目は削除されます）。user_relationship（私との関係）・portrayal_focus（演じる時期・状況）・speech.tuning.free_note（追加指示）が指定されている場合は、それらに従ってください。参考リンク（links）がある場合は補助材料として使って構いませんが、人物設定テキストと食い違う場合は人物設定テキストを優先してください。";

// CR-29: two-stage fetch — the STANDARD way every profile's reference
// material is read (all profiles, no exceptions). Stage 1 is the
// existing lightweight text fetch; anything it cannot read moves to
// Stage 2, a real browser, instead of being given up as unreadable.
// Field incident (ゼロ): most of the profile's background links lived
// on one domain the text-fetch route could not reach at all (no HTTP
// response — DNS/connection level), so the summary and tone were built
// from the single remaining link even though the same pages opened
// fine in a real browser. The artifact itself never fetches URLs —
// the chat-side agent does — so the standard lives in the payload of
// every request that reads URLs: link_summary payloads carry it as
// link_fetch_note / fetch_fallback_note (and inside `note`), trial
// payloads that carry links carry it too, and video_transcript
// payloads carry the transcript variant. A URL may be recorded as
// unreadable ONLY after BOTH stages failed, and the recorded reason
// must say what happened in each stage so a later reader can tell a
// dead site from a fetch-route failure.
const LINK_FETCH_FALLBACK_NOTE =
  "参考リンクの取得は二段階で行ってください（全プロファイル共通の標準手順です）。第一段階：通常のテキスト取得（テキスト取得経路）で各URLの本文を取得してください。第二段階：第一段階で取得できなかったURL（ネットワークエラー／DNS・接続失敗で応答自体が返らない／HTTPエラー／本文が空または極端に短い／JavaScript必須で本文が取れない等）は、読み取り不可と判断せず、実ブラウザを起動してそのURLを開き、表示された本文を取得してください。unreadable_links に入れてよいのは、第一段階と第二段階の両方で取得できなかったURLだけです。その場合、理由には両段階の失敗内容を分かる範囲で含めてください（例: 「URL（第一段階: 接続失敗／第二段階: ブラウザでも表示不可）」）。第一段階の失敗だけで unreadable_links に入れないでください。";

// CR-29: the two-stage fetch fields every link-reading payload carries,
// assigned in this exact key order.
function assignLinkFetchFields(obj: Record<string, unknown>): void {
  obj.fetch_policy = "two_stage_text_then_browser";
  obj.link_fetch_note = LINK_FETCH_FALLBACK_NOTE;
  obj.fetch_fallback_note = LINK_FETCH_FALLBACK_NOTE;
}
const VIDEO_FETCH_FALLBACK_NOTE =
  "参考動画の文字起こし取得も二段階で行ってください（全プロファイル共通の標準手順です）。第一段階：通常の方法（字幕／トランスクリプト取得経路）で各動画の文字起こしを取得してください。第二段階：第一段階で取得できなかった動画は、取得不可と判断せず、実ブラウザを起動してその動画ページを開き、字幕・文字起こしを取得してください（ページ内で取得できる字幕データや表示されるトランスクリプトを含みます）。unreadable_videos に入れてよいのは、第一段階と第二段階の両方で取得できなかった動画だけです。その場合、理由には両段階の失敗内容を分かる範囲で含めてください。第一段階の失敗だけで unreadable_videos に入れないでください。";

// CR-22: standing note on how to address the user (呼びかけ・一般的な二人称),
// carried as `address_note` in the ACTING payloads only — switch
// request output, profile_apply payloads, and trial_conversation
// payloads — for EVERY profile, regardless of whether call_user_as /
// second_person are set. Field incident: profiles without a fixed
// way to address the user let the second-person pronoun double as a
// vocative and leak to the end of sentences (「変えました、あなた」
// 「◯◯だ、お前」), which reads unnatural in Japanese. Generation
// payloads (link_summary / video_transcript / flavor_examples /
// image_generation) do NOT carry it — it governs acting, not
// inference. It is a handover note only: nothing is stored on the
// profile and no profile data changes because of it.
const ADDRESS_NOTE =
  "呼びかけ・一般的な二人称の使い方：呼びかけには call_user_as（設定があれば）を使い、文の自然な位置に置くこと。二人称代名詞（あなた／お前／貴様など）は文中の主語・目的語として必要なときにだけ使い、文末に『〜だ、あなた』『〜だ、お前』のように付けないこと。日本語では呼びかけや二人称は省略されるのが普通なので、迷ったら付けないこと";

// F-10 (TC-N10): standing note carried in every payload that hands
// tone material to the chat side (trial_conversation, flavor_examples,
// link_summary, video_transcript): when the free-text tone memo and
// the structured speech fields disagree, the structured fields win.
// It changes no stored data — it only disambiguates the material at
// the point of use.
const STRUCTURED_PRIORITY_NOTE =
  "構造化された話し方の欄（一人称・一般的な二人称・呼び方）と話し方の補足規則の自由文が食い違う場合は、構造化欄を優先すること";

// CR-20 / CR-18: apply auto speech updates with the unified merge
// rules, on top of the CR-06 manual protection (applyAutoSpeechFields
// still guarantees manual fields are never overwritten):
// - catchphrase (legacy field): UNION merge — items already in
//   speech.style's 特徴的な言い回し line are kept and new candidates
//   (the update's catchphrase string split into items, plus any extra
//   candidates such as a video result's catchphrases[] list) are
//   appended after them, deduplicated by exact match, joined with
//   "／" within a 1000-char cap (CATCHPHRASE_ITEMS_LIMIT) (whole trailing items are dropped
//   rather than cutting one mid-phrase), and folded into style by
//   applyAutoSpeechFields. Splitting accepts BOTH the canonical "／"
//   separator and newlines (TC-12 retest note): a write-back that
//   returns its catchphrases newline-separated must still be matched
//   item-by-item against the F-6 deletion records — treated as one
//   blob it would slip past them and resurrect a deleted item.
// - first_person / second_person: single values, never merged — an
//   update is dropped when the field already holds a value (auto or
//   manual); filled only when unset.
// - memo / style / call_user_as: applied as returned — for memo/style
//   the contract (stated in every payload note) is that the returned
//   text is already integrated on top of the existing tone.
// Join catchphrase items with ／, stopping before the joined value
// would exceed the limit.
function joinCatchphraseItems(items: string[], limit = 1000): string {
  let joined = "";
  for (const item of items) {
    const next = joined ? `${joined}／${item}` : item;
    if (next.length > limit) break;
    joined = next;
  }
  return joined;
}

// Id for a flavor trait born in a generation write-back.
function newAutoTraitId(seq: number): string {
  return `ft_auto_${Date.now().toString(36)}_${seq}_${Math.random().toString(36).slice(2, 7)}`;
}

// Split a catchphrase value into its items. Both the canonical "／"
// separator and newlines count as separators (see the merge rules
// above); items are trimmed and empties dropped.
function splitCatchphraseItems(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(/[／\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// CR-18/CR-20 merge: first_person / second_person are fill-only
// (an existing value is never overwritten by a merge write-back);
// everything else — including the 特徴的な言い回し union merge and
// the F-6 deletion records — is applyAutoSpeechFields in merge mode.
function applyMergedAutoSpeechFields(
  data: ProfileData,
  updates: SpeechUpdates,
  extraCatchphraseCandidates: string[] = [],
): ProfileData {
  const merged: SpeechUpdates = { ...updates };
  for (const field of ["first_person", "second_person"] as const) {
    if (merged[field]) {
      const current = data.speech.structured[field];
      if (current && current.trim()) delete merged[field];
    }
  }
  return applyAutoSpeechFields(data, merged, {
    mode: "merge",
    candidates: extraCatchphraseCandidates,
  });
}

// Apply auto-generated flavor traits (CR-08 + CR-20 MERGE): manual
// traits are kept exactly as they are (never overwritten, never
// removed) and the level never changes. Auto traits are MERGED with
// the write-back instead of being replaced wholesale:
// - an incoming trait whose label matches an existing AUTO trait
//   updates that trait on top of the stored one: examples are
//   union-merged (stored lines kept, new lines appended, deduplicated,
//   capped at the schema limit of 10), while scenes / enabled /
//   frequency / auto_examples keep the STORED values — values the user
//   may have adjusted are never overwritten by a write-back.
// - an incoming trait with a new label is added as a new auto trait
//   (auto_examples defaults ON per CR-12, frequency defaults to null =
//   follow global per CR-14, unless the write-back set them).
// - existing auto traits absent from the write-back are kept as they
//   are — a re-inference can no longer delete them.
// A new auto trait whose label collides with a manual trait is dropped
// (manual wins), exactly as before.
function applyAutoFlavorTraits(
  data: ProfileData,
  incoming: ExtractedFlavorTrait[],
): ProfileData {
  const flavor = data.flavor ?? emptyFlavor;
  const manualLabels = new Set(
    flavor.traits.filter((t) => t.source === "manual").map((t) => t.label),
  );
  const traits: FlavorTrait[] = flavor.traits.map((t) => ({
    ...t,
    examples: [...t.examples],
    scenes: [...t.scenes],
  }));
  // F-6: deletion records — a trait whose label the user deleted is
  // never resurrected by a write-back, and example lines the user
  // deleted for a trait are never re-added by the union merge. The
  // records are released only when the user manually re-enters the
  // same label / line (see updateProfile).
  const tombstonedLabels = new Set(data.deletion_records?.flavor_labels ?? []);
  const tombstonedExamples = data.deletion_records?.flavor_examples ?? {};
  let added = 0;
  for (const inc of incoming) {
    if (manualLabels.has(inc.label)) continue;
    const idx = traits.findIndex(
      (t) => t.source === "auto" && t.label === inc.label,
    );
    const deadExamples = new Set(tombstonedExamples[inc.label] ?? []);
    if (idx >= 0) {
      const existing = traits[idx] as FlavorTrait;
      const examples = [...existing.examples];
      for (const ex of inc.examples) {
        if (!examples.includes(ex) && !deadExamples.has(ex))
          examples.push(ex);
      }
      traits[idx] = { ...existing, examples: examples.slice(0, 10) };
    } else {
      // F-6: a deleted label stays deleted — the write-back trait is
      // dropped instead of being re-added as a new auto trait.
      if (tombstonedLabels.has(inc.label)) continue;
      traits.push({
        id: newAutoTraitId(added++),
        label: inc.label,
        examples: inc.examples.filter((ex) => !deadExamples.has(ex)),
        scenes: [...inc.scenes],
        enabled: inc.enabled,
        source: "auto" as const,
        // CR-12: traits born in a generation write-back belong to the
        // full-auto flow, so auto_examples defaults ON unless the
        // write-back explicitly set it.
        auto_examples: inc.auto_examples ?? true,
        // CR-14: auto traits follow the global level unless the
        // write-back explicitly set a per-trait frequency.
        frequency: inc.frequency ?? null,
      });
    }
  }
  return { ...data, flavor: { level: flavor.level, traits } };
}

// CR-32: apply a regenerate_from_background trial write-back's speech
// fields with REPLACEMENT rules instead of the CR-18/CR-20 merge: the
// 人物設定 text changed, so the auto-input fields must follow the new
// text rather than accumulate on top of the stale inference.
// - first_person / second_person / call_user_as / memo / style: an
//   auto or unset field takes the new estimate even when it already
//   holds a value (applyAutoSpeechFields already overwrites auto/unset
//   fields and never touches manual ones — the merge helper's
//   fill-only-when-unset rule for first/second person is what this
//   path deliberately skips). memo/style arrive as freshly rewritten
//   text, not integrated with the old tone (the payload note says so).
// - 特徴的な言い回し: the write-back's set (the catchphrases array,
//   a legacy catchphrase string, or the line inside the returned
//   style; F-6 deletion records still honored) replaces the stored
//   items — but only when at least one usable item came back. An
//   empty or all-tombstoned return keeps the existing items, so a
//   regeneration that simply omits them cannot erase them (L-11).
//   A manual style is never rewritten.
function applyRegeneratedAutoSpeechFields(
  data: ProfileData,
  updates: SpeechUpdates,
  extraCatchphraseCandidates: string[] = [],
): ProfileData {
  return applyAutoSpeechFields(data, updates, {
    mode: "replace",
    candidates: extraCatchphraseCandidates,
  });
}

// CR-32: apply a regenerate_from_background trial write-back's flavor
// traits with REPLACEMENT rules instead of the CR-20 merge: the auto
// traits become exactly the write-back's set — existing auto traits
// absent from the write-back are removed, so traits inferred from the
// OLD 人物設定 text do not linger. Manual traits are kept exactly and
// the level never changes. F-6 deletion records are honored (a deleted
// label or example line is never resurrected), and an incoming trait
// whose label collides with a manual trait is dropped (manual wins).
// A same-label auto trait keeps its id and its user-adjustable
// settings (enabled / frequency / auto_examples) while its examples
// and scenes are replaced by the new inference; a new label is added
// as a fresh auto trait with the usual write-back defaults. Called
// only when the write-back actually carries traits — an absent
// flavor_traits field leaves the stored traits untouched, exactly as
// the merge path does.
function applyRegeneratedAutoFlavorTraits(
  data: ProfileData,
  incoming: ExtractedFlavorTrait[],
): ProfileData {
  const flavor = data.flavor ?? emptyFlavor;
  const manualLabels = new Set(
    flavor.traits.filter((t) => t.source === "manual").map((t) => t.label),
  );
  const tombstonedLabels = new Set(data.deletion_records?.flavor_labels ?? []);
  const tombstonedExamples = data.deletion_records?.flavor_examples ?? {};
  const incomingByLabel = new Map<string, ExtractedFlavorTrait>();
  for (const inc of incoming) {
    if (manualLabels.has(inc.label)) continue;
    if (tombstonedLabels.has(inc.label)) continue;
    if (!incomingByLabel.has(inc.label)) incomingByLabel.set(inc.label, inc);
  }
  const traits: FlavorTrait[] = [];
  let added = 0;
  const freshTrait = (inc: ExtractedFlavorTrait): FlavorTrait => {
    const deadExamples = new Set(tombstonedExamples[inc.label] ?? []);
    return {
      id: newAutoTraitId(added++),
      label: inc.label,
      examples: inc.examples.filter((ex) => !deadExamples.has(ex)).slice(0, 10),
      scenes: [...inc.scenes],
      enabled: inc.enabled,
      source: "auto" as const,
      auto_examples: inc.auto_examples ?? true,
      frequency: inc.frequency ?? null,
    };
  };
  for (const t of flavor.traits) {
    if (t.source === "manual") {
      traits.push({ ...t, examples: [...t.examples], scenes: [...t.scenes] });
      continue;
    }
    const inc = incomingByLabel.get(t.label);
    if (!inc) continue; // auto trait absent from the new set: removed
    incomingByLabel.delete(t.label);
    const deadExamples = new Set(tombstonedExamples[inc.label] ?? []);
    traits.push({
      ...t,
      examples: inc.examples.filter((ex) => !deadExamples.has(ex)).slice(0, 10),
      scenes: [...inc.scenes],
    });
  }
  for (const inc of incomingByLabel.values()) {
    traits.push(freshTrait(inc));
  }
  return { ...data, flavor: { level: flavor.level, traits } };
}

// ---------------------------------------------------------------------------
// Generation-request queue helpers (shared by every request kind)
// ---------------------------------------------------------------------------

type Db = SpaceDb<typeof schema>;

// A request is still open (未完了) while it waits for the chat-side
// agent (pending) or is being worked on (processing).
function isOpenStatus(s: string): boolean {
  return s === "pending" || s === "processing";
}

// The SQL form of isOpenStatus, for either request table's status column.
function openStatusWhere(
  col:
    | typeof schema.generationRequests.status
    | typeof schema.switchRequests.status,
) {
  return or(eq(col, "pending"), eq(col, "processing"));
}

// Of the given profile ids, the ones currently in the trash (F-8/F-14:
// their open requests are not listed as processing targets).
async function trashedProfileIds(
  ctx: Ctx,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const db = ctx.db<typeof schema>();
  const profs = await db
    .select({ id: schema.profiles.id, deletedAt: schema.profiles.deletedAt })
    .from(schema.profiles)
    .where(inArray(schema.profiles.id, ids));
  return new Set(profs.filter((p) => p.deletedAt).map((p) => p.id));
}

// Insert one fresh generation request in the pending state.
async function insertPendingGenerationRequest(
  db: Db,
  args: {
    id: string;
    profileId: string | null;
    kind: GenRow["kind"];
    payload: string;
    now: Date;
  },
): Promise<void> {
  await db.insert(schema.generationRequests).values({
    id: args.id,
    profileId: args.profileId,
    kind: args.kind,
    payload: args.payload,
    status: "pending",
    result: null,
    reason: null,
    createdAt: args.now,
    updatedAt: args.now,
  });
}

// Queue (or refresh) the profile's single open request of a kind: when
// one is already pending its payload is replaced with the freshly
// built one instead of creating a duplicate. A request that is already
// processing is being worked on with its current payload, so it is
// left untouched and a NEW pending request is inserted instead (R-2).
// When no open request exists, a new pending request is inserted.
// buildPayload receives the request id first because some payloads
// embed it. Returns the request id.
async function upsertOpenGenerationRequest(
  ctx: Ctx,
  profileId: string,
  kind: GenRow["kind"],
  buildPayload: (requestId: string) => string,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const open = await db
    .select()
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.profileId, profileId),
        eq(schema.generationRequests.kind, kind),
      ),
    );
  // A pending PREVIEW row is never refreshed into a normal request
  // (自動生成プレビュー方式) — it belongs to its preview group.
  const existing = open.find(
    (r) => r.status === "pending" && !previewPayloadInfo(r.payload).preview,
  );
  const now = new Date();
  if (existing) {
    await db
      .update(schema.generationRequests)
      .set({ payload: buildPayload(existing.id), updatedAt: now })
      .where(eq(schema.generationRequests.id, existing.id));
    return existing.id;
  }
  const id = newId("gen");
  await insertPendingGenerationRequest(db, {
    id,
    profileId,
    kind,
    payload: buildPayload(id),
    now,
  });
  return id;
}

// ---------------------------------------------------------------------------
// In-app auto-generation: link_summary / trial_conversation /
// flavor_examples / video_transcript run inside the app, the same
// ctx.agent.spawnTask route as in-app image generation and the
// chara-chat sync mediator — no canned phrase to paste into chat.
// The request row stays the durable record: the kicked agent reads
// the payload (which carries every generation rule: two-stage link
// reading, summary meta-information exclusion, manual-field
// protection, merge/replacement rules, write-back shape) through
// listGenerationRequests and writes the outcome back through
// completeGenerationRequest, exactly like the chat-side agent did.
// profile_apply and switch requests stay chat-side (setting the
// avatar itself cannot be done from inside the app), and
// image_generation keeps its own preview flow.
// ---------------------------------------------------------------------------

const AUTO_GEN_KINDS = [
  "link_summary",
  "trial_conversation",
  "flavor_examples",
  "video_transcript",
] as const;
type AutoGenKind = (typeof AUTO_GEN_KINDS)[number];
const AUTO_GENERATION_KINDS: ReadonlySet<string> = new Set(AUTO_GEN_KINDS);

const AUTO_GENERATION_LABELS: Record<string, string> = {
  link_summary: "参考リンクのまとめ",
  trial_conversation: "挨拶の例・口調・反応・振る舞いの特徴の自動入力",
  flavor_examples: "反応・振る舞いの特徴の発話例の自動生成",
  video_transcript: "参考動画の取り込み（文字起こし）",
};

// The write-back shape per kind, restated in the kick task so the
// agent cannot miss it even before reading the payload notes.
const AUTO_GENERATION_RESULT_NOTES: Record<string, string> = {
  link_summary:
    'result は JSON 文字列で {"summary": "要約文", "unreadable_links": ["読めなかったURL（理由）", ...]} の形。推定できた口調は speech（first_person / second_person / call_user_as / memo / style）、新しい特徴的な言い回しの候補は catchphrases 配列、反応・振る舞いの特徴の項目は flavor_traits に含めてよい。要約には出典・CV・スタッフ・発売/放送情報などのメタ情報を含めないこと（payload の summary_note どおり）。',
  trial_conversation:
    'result は JSON 文字列で {"greeting": "挨拶の例"} を必ず含めること。推定できた口調は speech（first_person / second_person / call_user_as / memo / style）、新しい特徴的な言い回しの候補は catchphrases 配列、反応・振る舞いの特徴の項目は flavor_traits に含めてよい。payload に regenerate_from_background: true がある場合は、その指示どおり自動入力を作り直すこと。',
  flavor_examples:
    'result は JSON 文字列で {"examples_by_trait": {"<項目id>": ["例文1", "例文2"]}} の形（項目idは payload の targets の id）。',
  video_transcript:
    'result は JSON 文字列で {"video_notes": "台詞から読み取れた口調の特徴の要約", "catchphrases": ["特徴的な言い回しの候補", ...], "unreadable_videos": ["取得できなかったURL（理由）", ...]} の形。推定できた話し方・反応・振る舞いの特徴の項目も含めてよい。catchphrases は話し方末尾の「特徴的な言い回し」行に既存の言い回しと和集合で追加されます（既存の言い回しは消えません。新しい候補だけを返してください）。video_notes には動画タイトル・再生時間・出典等のメタ情報を含めないこと。',
};

// ---------------------------------------------------------------------------
// 自動生成プレビュー方式 (2026-12-21): the create/edit screens' single
// 「自動生成」 button no longer saves first. It queues the needed kinds
// as PREVIEW requests (payload.preview = true, grouped by
// payload.preview_group) built from the form input exactly as typed —
// for a not-yet-created profile profile_id is null and no card is
// made; for an existing profile the stored profile is not touched.
// The kicked agent writes its result back through
// completeGenerationRequest as usual, but a preview write-back is
// recorded on the request row only: nothing is applied to the
// profile, no preparation item flips, no 未生成 flag clears. The
// screens show the result as a preview with 「採用するには保存が
// 必要です」; pressing 保存 adopts it (applyAutoGenerationPreview
// replays each completed preview through the normal write-back
// application, so manual-field protection and the merge/replacement
// rules are exactly the established ones), and 破棄 discards it so a
// later save applies nothing. Preview rows are hidden from
// listGenerationRequests and from the open-auto-generation counts —
// they are read through getAutoGenerationPreview by group.
// ---------------------------------------------------------------------------

const AUTO_GENERATION_PREVIEW_NOTE =
  "これは自動生成のプレビューです。生成結果は画面にプレビュー表示されるだけで、ユーザーが保存するまでプロファイルには反映されません。生成手順・書き戻しの形は通常どおりです（completeGenerationRequest へ result を書き戻してください）。";

type PreviewPayloadInfo = {
  preview: boolean;
  group: string | null;
  discarded: boolean;
  adopted: boolean;
};

function previewPayloadInfo(payload: string): PreviewPayloadInfo {
  const obj = parsePayloadObject(payload);
  return {
    preview: obj.preview === true,
    group:
      typeof obj.preview_group === "string" && obj.preview_group
        ? obj.preview_group
        : null,
    discarded: obj.preview_discarded === true,
    adopted: obj.preview_adopted === true,
  };
}

// The context a preview payload carries so a flavor_examples preview
// can be chained from a completed link/trial/video preview (the
// traits it created need example lines, previewed like everything
// else) without re-reading a profile that may not exist yet.
function previewContext(name: string, data: ProfileData) {
  return {
    name,
    summary: data.summary,
    background_text: data.background.text,
    background_summary: data.background.link_summary,
    user_relationship: data.background.user_relationship ?? null,
    portrayal_focus: data.background.portrayal_focus ?? null,
    portrayal_focus_status: data.background.portrayal_focus_status,
    call_user_as: data.call_user_as,
    speech: {
      style: data.speech.style,
      tuning: data.speech.tuning,
      structured: { ...data.speech.structured },
      sources: { ...data.speech.sources },
    },
    flavor_level: (data.flavor ?? emptyFlavor).level,
  };
}

// Stamp a built generation payload as a preview request of `group`,
// with the preview note/context and any extra pins (base values the
// adoption step compares against to protect manual edits made after
// the preview was generated).
function withPreviewFields(
  payload: string,
  group: string,
  context: ReturnType<typeof previewContext>,
  extra?: Record<string, unknown>,
): string {
  const obj = parsePayloadObject(payload);
  obj.preview = true;
  obj.preview_group = group;
  obj.preview_note = AUTO_GENERATION_PREVIEW_NOTE;
  obj.preview_context = context;
  if (extra) Object.assign(obj, extra);
  return JSON.stringify(obj);
}

// All request rows of one preview group, oldest first. The group id
// is a unique random token, so a payload LIKE scan narrows to the
// group; the parsed payload check keeps it exact.
async function previewGroupRows(
  ctx: Ctx,
  group: string,
): Promise<GenRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.generationRequests)
    .where(like(schema.generationRequests.payload, `%${group}%`))
    .orderBy(schema.generationRequests.createdAt);
  return rows.filter((r) => previewPayloadInfo(r.payload).group === group);
}

// The preview_context object a preview payload carries ({} when absent
// or not an object), and the profile name it implies: context.name
// first, then the payload's own name, else "".
function previewContextOf(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  return obj.preview_context &&
    typeof obj.preview_context === "object" &&
    !Array.isArray(obj.preview_context)
    ? (obj.preview_context as Record<string, unknown>)
    : {};
}

function previewNameOf(obj: Record<string, unknown>): string {
  const context = previewContextOf(obj);
  return typeof context.name === "string" && context.name
    ? context.name
    : typeof obj.name === "string"
      ? obj.name
      : "";
}

// Chain a flavor_examples PREVIEW from a completed link/trial/video
// preview whose result created auto flavor traits that still have no
// examples (the preview counterpart of the CR-12 chain in the normal
// write-back). Targets are keyed by label (id = label): the traits do
// not exist on a profile yet, and extractFlavorExamples matches by
// label at adoption time, after the trait-creating previews have been
// applied. Traits already targeted by another flavor_examples
// preview in the group, manual traits, and traits that already have
// examples are not re-targeted. Best-effort: a chaining failure never
// fails the completed preview.
async function chainFlavorExamplesPreview(
  ctx: Ctx,
  req: GenRow,
  parsed: Record<string, unknown>,
): Promise<void> {
  try {
    const info = previewPayloadInfo(req.payload);
    if (!info.preview || !info.group || info.discarded) return;
    const incoming = extractFlavorTraits(parsed).filter(
      (t) =>
        t.auto_examples !== false &&
        !t.examples.some((e) => e.trim()),
    );
    if (incoming.length === 0) return;
    const payloadObj = parsePayloadObject(req.payload);
    const context = previewContextOf(payloadObj);
    const existingTraits = Array.isArray(payloadObj.flavor_traits)
      ? (payloadObj.flavor_traits as Record<string, unknown>[])
      : [];
    const manualLabels = new Set(
      existingTraits
        .filter((t) => t.source === "manual")
        .map((t) => (typeof t.label === "string" ? t.label : "")),
    );
    const labelsWithExamples = new Set(
      existingTraits
        .filter(
          (t) =>
            Array.isArray(t.examples) &&
            t.examples.some(
              (e) => typeof e === "string" && e.trim(),
            ),
        )
        .map((t) => (typeof t.label === "string" ? t.label : "")),
    );
    const groupRows = await previewGroupRows(ctx, info.group);
    const alreadyTargeted = new Set<string>();
    for (const row of groupRows) {
      if (row.kind !== "flavor_examples") continue;
      const p = parsePayloadObject(row.payload);
      if (!Array.isArray(p.targets)) continue;
      for (const t of p.targets as Record<string, unknown>[]) {
        if (typeof t.label === "string") alreadyTargeted.add(t.label);
        if (typeof t.id === "string") alreadyTargeted.add(t.id);
      }
    }
    const targets = incoming.filter(
      (t) =>
        !manualLabels.has(t.label) &&
        !labelsWithExamples.has(t.label) &&
        !alreadyTargeted.has(t.label),
    );
    if (targets.length === 0) return;
    const name = previewNameOf(payloadObj);
    const speechCtx =
      context.speech &&
      typeof context.speech === "object" &&
      !Array.isArray(context.speech)
        ? (context.speech as Record<string, unknown>)
        : {};
    const data = profileDataSchema.parse({
      summary:
        typeof context.summary === "string" ? context.summary : "",
      background: {
        text:
          typeof context.background_text === "string"
            ? context.background_text
            : "",
        link_summary:
          typeof parsed.summary === "string"
            ? parsed.summary.slice(0, 5000)
            : typeof context.background_summary === "string"
              ? context.background_summary
              : null,
        user_relationship:
          typeof context.user_relationship === "string"
            ? context.user_relationship
            : null,
        portrayal_focus:
          typeof context.portrayal_focus === "string"
            ? context.portrayal_focus
            : null,
        portrayal_focus_status:
          context.portrayal_focus_status === "ok" ||
          context.portrayal_focus_status === "failed"
            ? context.portrayal_focus_status
            : "unknown",
      },
      image_base: { type: "none", image_ref: null, elements: {} },
      call_user_as:
        typeof context.call_user_as === "string"
          ? context.call_user_as
          : null,
      speech: {
        style:
          typeof speechCtx.style === "string" ? speechCtx.style : null,
        tuning:
          speechCtx.tuning &&
          typeof speechCtx.tuning === "object" &&
          !Array.isArray(speechCtx.tuning)
            ? speechCtx.tuning
            : {},
        structured:
          speechCtx.structured &&
          typeof speechCtx.structured === "object" &&
          !Array.isArray(speechCtx.structured)
            ? speechCtx.structured
            : {},
        sources:
          speechCtx.sources &&
          typeof speechCtx.sources === "object" &&
          !Array.isArray(speechCtx.sources)
            ? speechCtx.sources
            : {},
      },
      flavor: {
        level:
          typeof context.flavor_level === "number"
            ? context.flavor_level
            : 3,
        traits: [],
      },
    });
    const targetTraits: FlavorTrait[] = targets.map((t) => ({
      id: t.label,
      label: t.label,
      examples: [],
      scenes: [...t.scenes],
      enabled: t.enabled,
      source: "auto",
      auto_examples: true,
      frequency: t.frequency ?? null,
    }));
    const db = ctx.db<typeof schema>();
    const id = newId("gen");
    await insertPendingGenerationRequest(db, {
      id,
      profileId: req.profileId,
      kind: "flavor_examples",
      payload: withPreviewFields(
        buildFlavorExamplesPayload(name, data, targetTraits),
        info.group,
        previewContext(name, data),
      ),
      now: new Date(),
    });
    await kickAutoGenerationRequest(ctx, id);
  } catch {
    // Best-effort: the completed preview stands; example lines for
    // the new traits stay 未生成 and the next 「自動生成」 press
    // previews them.
  }
}

// Kick the in-app agent for one pending auto-generation request.
// Fire-and-forget: a failed kick leaves the request pending (the
// stale-request re-kick on save / detail open retries it later),
// never an error for the caller. Double execution is prevented by
// the dedupe key (one kick per request; a request still pending
// 10+ minutes after its last update is treated as stalled and may
// be re-kicked under a time-bucketed key, the chara-chat sync
// pattern) and by the agent marking the request processing first —
// a second agent that finds it processing/completed stops.
async function kickAutoGenerationRequest(
  ctx: Ctx,
  requestId: string,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.generationRequests)
      .where(eq(schema.generationRequests.id, requestId))
      .limit(1);
    const req = rows[0];
    if (!req || req.status !== "pending") return;
    if (!AUTO_GENERATION_KINDS.has(req.kind)) return;
    let profileName: string | null = null;
    if (req.profileId) {
      const profs = await db
        .select({
          name: schema.profiles.name,
          deletedAt: schema.profiles.deletedAt,
        })
        .from(schema.profiles)
        .where(eq(schema.profiles.id, req.profileId))
        .limit(1);
      // A trashed profile's queued work must not run (F-14 rule);
      // it runs again after a restore re-queues / re-kicks it.
      if (!profs[0] || profs[0].deletedAt) return;
      profileName = profs[0].name;
    }
    const label = AUTO_GENERATION_LABELS[req.kind] ?? req.kind;
    // 自動生成プレビュー方式: a preview request is read through
    // getAutoGenerationPreview by its group (preview rows are hidden
    // from listGenerationRequests), and its write-back is recorded
    // on the request only — the profile changes only when the user
    // saves. A create-screen preview has no profile yet; its name
    // rides in the payload context.
    const previewInfo = previewPayloadInfo(req.payload);
    if (previewInfo.discarded) return;
    if (!profileName && previewInfo.preview) {
      const name = previewNameOf(parsePayloadObject(req.payload));
      if (name) profileName = name;
    }
    const listArgs = req.profileId
      ? `profile_id: "${req.profileId}", only_open: false, limit: 100`
      : "only_open: true, limit: 100";
    const fetchStep =
      previewInfo.preview && previewInfo.group
        ? `手順: (1) ${ctx.slug} の getAutoGenerationPreview を preview_group: "${previewInfo.group}" で呼び、id が "${requestId}" のリクエストを探すこと。見つからない、discarded が true、または status が pending でない（processing / completed / failed）場合は、何もせず終了すること（二重実行の防止）。これは自動生成のプレビューです: 結果を書き戻してもプロファイルには反映されず、ユーザーが保存したときに採用されます。プロファイルの作成・保存・変更は行わないこと。`
        : `手順: (1) ${ctx.slug} の listGenerationRequests を ${listArgs} で呼び、id が "${requestId}" のリクエストを探すこと。見つからない、または status が pending でない（processing / completed / failed）場合は、何もせず終了すること（二重実行の防止）。`;
    const task = [
      `アバター総合管理アプリ（スペース slug: ${ctx.slug}）で、${profileName ? `プロファイル「${profileName}」${req.profileId ? `（profile_id: ${req.profileId}）` : ""}の` : ""}${label}リクエスト（kind: ${req.kind}、request_id: ${requestId}）が作成されました。アプリ内自動生成として、このリクエストを処理してください（ユーザーがチャットへ定型文を貼る必要はありません）。`,
      fetchStep,
      `(2) 見つかったらまず ${ctx.slug} の completeGenerationRequest を request_id: "${requestId}"、status: "processing" で呼んで処理中を記録すること。`,
      "(3) リクエストの payload（JSON）の指示に厳密に従って生成すること。payload 内の note / *_note が生成手順の正本です: 参考リンク・参考動画URLの二段階読み（テキスト取得→実ブラウザ、両方失敗したURLだけ unreadable として理由付きで記録）、要約・video_notes へのメタ情報（出典・CV・スタッフ・発売/放送情報・動画タイトル等）の混入禁止、manual_speech_fields / 手動指定反応・振る舞いの特徴の項目の保護、口調・反応・振る舞いの特徴のマージ規則（regenerate_from_background の場合は作り直し規則）、演じる時期・状況（portrayal_focus）の偏り指示と該当なし時の報告（portrayal_focus_no_match）、avatar_memory_repair がある場合の記憶修復、をすべて守ること。payload にない情報を勝手に補わないこと。",
      `(4) 生成できたら ${ctx.slug} の completeGenerationRequest を request_id: "${requestId}"、status: "completed"、result: 結果のJSON文字列 で呼んで書き戻すこと。${AUTO_GENERATION_RESULT_NOTES[req.kind] ?? ""}`,
      `(5) 生成に失敗した場合は、同じ completeGenerationRequest を status: "failed"、reason: 失敗理由（日本語で簡潔に）で呼んで理由を記録すること。失敗を黙って放置しないこと。`,
      "アバターの切り替え・反映（profile_apply / switch）は行わないこと。この作業の範囲は上記リクエスト1件の生成と書き戻しまでです。他のリクエストには手を付けないこと。",
    ].join("\n");
    const stalled = Date.now() - req.updatedAt.getTime() >= STALE_MS;
    await ctx.agent.spawnTask(task, {
      // A refreshed payload (updatedAt moved) may kick again so the
      // new material is what gets generated; the agent's
      // pending-check + processing mark prevents double execution.
      dedupeKey: stalled
        ? `auto-gen-${requestId}-retry-${Math.floor(Date.now() / (STALE_MS))}`
        : `auto-gen-${requestId}-${req.updatedAt.getTime()}`,
      expectsAction: "completeGenerationRequest",
    });
  } catch {
    // The request row is the durable record; a lost kick is retried
    // by the stale-request re-kick (save / detail open).
  }
}

// Re-kick a profile's still-pending auto-generation requests that
// have been waiting 10+ minutes (queued before in-app execution
// existed, or their kick was lost). Called at natural moments only
// (profile save, detail open) and scoped to that one profile, so a
// backlog is never mass-executed at once.
async function kickStaleAutoGenerationRequests(
  ctx: Ctx,
  profileId: string,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const cutoff = new Date(Date.now() - STALE_MS);
    const rows = await db
      .select({
        id: schema.generationRequests.id,
        kind: schema.generationRequests.kind,
        updatedAt: schema.generationRequests.updatedAt,
      })
      .from(schema.generationRequests)
      .where(
        and(
          eq(schema.generationRequests.profileId, profileId),
          eq(schema.generationRequests.status, "pending"),
        ),
      );
    for (const row of rows) {
      if (!AUTO_GENERATION_KINDS.has(row.kind)) continue;
      // Only stale rows are re-kicked so a fresh kick is never
      // duplicated by a read (the dedupe key is the second guard).
      if (row.updatedAt <= cutoff)
        await kickAutoGenerationRequest(ctx, row.id);
    }
  } catch {
    // Best-effort only; saving/reading must never fail over a kick.
  }
}

type AutoGenerationStale = z.infer<typeof autoGenerationStaleSchema>;

// Clear stale flags for generation kinds that were just queued (the
// queued request now covers the current inputs; a failure stays
// visible through the preparation failed state and its retry path, so
// the stale flag is not needed anymore). Best-effort: queueing must
// never fail over bookkeeping.
async function clearAutoGenerationStale(
  ctx: Ctx,
  profileId: string,
  patch: Partial<AutoGenerationStale>,
): Promise<void> {
  try {
    await mutateProfileData(
      ctx,
      profileId,
      (data) => {
        const stale = { ...data.auto_generation_stale };
        let changed = false;
        for (const [key, value] of Object.entries(patch)) {
          const k = key as keyof AutoGenerationStale;
          if (stale[k] !== value) {
            stale[k] = value as boolean;
            changed = true;
          }
        }
        if (!changed) return false;
        data.auto_generation_stale = stale;
      },
      { skipTrashed: true },
    );
  } catch {
    // Bookkeeping only; the queued request stands either way.
  }
}

// R-9: duplicated profiles share image blobs (a copy references the
// same blob_key instead of owning a copy of the bytes), so a blob may
// only be physically deleted when no OTHER profile references it.
// Reads every profile's data — trashed ones included, since a trashed
// profile can be restored — and reports whether any profile other
// than `exceptProfileId` has an image entry with this blob_key.
async function blobKeyReferencedByOtherProfile(
  ctx: Ctx,
  blobKey: string,
  exceptProfileId: string,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.profiles);
  for (const row of rows) {
    if (row.id === exceptProfileId) continue;
    let data: ProfileData;
    try {
      data = parseData(row.data);
    } catch {
      continue;
    }
    if (data.images.some((i) => i.blob_key === blobKey)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// F-12: trash expiry — permanent deletion shared by purgeProfile and
// the automatic 30-day sweep.
// ---------------------------------------------------------------------------

const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Permanently deletes one trashed profile row with exactly the steps
// of the manual 完全削除 (purgeProfile): its history, its generation /
// switch request rows, the profile row itself, and its image blobs —
// except any blob another profile still references (R-9: duplicated
// profiles share blobs). Thumbnails under thumbs/ are content-
// addressed and shared, so they are never deleted here.
async function purgeTrashedProfileRow(
  ctx: Ctx,
  row: ProfileRow,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // R-9: decide which of this profile's image blobs may go BEFORE
  // the row disappears — a blob another profile still references
  // (e.g. the original of a duplicate) must survive the purge.
  const data = parseData(row.data);
  const blobKeys = [
    ...new Set(
      data.images.map((i) => i.blob_key).filter((k): k is string => !!k),
    ),
  ];
  const deletableKeys: string[] = [];
  for (const key of blobKeys) {
    if (!(await blobKeyReferencedByOtherProfile(ctx, key, row.id)))
      deletableKeys.push(key);
  }
  await db
    .delete(schema.profileHistory)
    .where(eq(schema.profileHistory.profileId, row.id));
  // R-7: the profile's queued request rows go with it — leaving
  // them behind kept deleted profiles' requests in the database
  // forever.
  await db
    .delete(schema.generationRequests)
    .where(eq(schema.generationRequests.profileId, row.id));
  await db
    .delete(schema.switchRequests)
    .where(eq(schema.switchRequests.profileId, row.id));
  await db
    .delete(schema.profileCategories)
    .where(eq(schema.profileCategories.profileId, row.id));
  // The app-internal crop setting belongs to this profile only.
  await deleteImageCropSetting(ctx, row.id);
  await db.delete(schema.profiles).where(eq(schema.profiles.id, row.id));
  for (const key of deletableKeys) {
    try {
      await ctx.blobs.delete(key);
    } catch {
      // Blob cleanup is best-effort.
    }
  }
}

// F-12: the automatic expiry sweep. The trash promises restoration
// for 30 days, but until now nothing ever removed a row after that —
// trashed copies stayed forever unless the user purged each one by
// hand. Profiles whose deleted_at is more than 30 days ago are now
// permanently deleted with the same procedure as a manual purge
// (history and request rows go with them; blobs still referenced by
// another profile survive). There is no scheduler in this app, so
// the sweep runs lazily at the head of the main read paths
// (listProfiles / listTrash / getSummary) — every screen that could
// show a stale trashed copy reads through one of them. Best-effort
// per profile: one failure never blocks the read or the other
// expiries, and the expired row is simply retried on the next read.
async function purgeExpiredTrash(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - TRASH_RETENTION_MS;
  const rows = await db.select().from(schema.profiles);
  const expired = rows.filter(
    (r) => r.deletedAt != null && r.deletedAt.getTime() <= cutoff,
  );
  for (const row of expired) {
    try {
      await purgeTrashedProfileRow(ctx, row);
    } catch {
      // Best-effort: retried on the next read.
    }
  }
  if (expired.length > 0) ctx.invalidateQueries();
}

// The preparation item a generation request kind drives (null for the
// kinds that have no preparation item: profile_apply, flavor_examples,
// chara_chat_sync).
function prepKeyForKind(
  kind: GenRow["kind"],
): "image" | "link_summary" | "greeting" | "video" | null {
  switch (kind) {
    case "image_generation":
      return "image";
    case "link_summary":
      return "link_summary";
    case "trial_conversation":
      return "greeting";
    case "video_transcript":
      return "video";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// CR-12: flavor example auto-generation (flavor_examples requests)
// ---------------------------------------------------------------------------

// Traits that still need auto-generated examples: auto_examples is on
// and no non-empty example is stored yet.
function flavorExamplesTargets(data: ProfileData): FlavorTrait[] {
  // F-6: a trait whose generated examples the user deleted down to
  // empty (a deletion record exists for its label) is NOT re-queued —
  // the empty state is the user's decision, not a gap to refill. The
  // record is released when the user manually adds an example again,
  // which also makes the trait ineligible here by having examples.
  const tombstonedExamples = data.deletion_records?.flavor_examples ?? {};
  return (data.flavor ?? emptyFlavor).traits.filter(
    (t) =>
      t.auto_examples &&
      t.label.trim() &&
      !t.examples.some((e) => e.trim()) &&
      !(tombstonedExamples[t.label]?.length),
  );
}

// The payload a flavor_examples request carries: the target traits
// (id / label / scenes) plus the context the chat side needs to write
// in-character example lines — tone, background summary, and the
// user relationship (CR-07).
function buildFlavorExamplesPayload(
  profileName: string,
  data: ProfileData,
  targets: FlavorTrait[],
): string {
  const globalLevel = (data.flavor ?? emptyFlavor).level;
  return JSON.stringify({
    name: profileName,
    targets: targets.map((t) => ({
      id: t.id,
      label: t.label,
      scenes: [...t.scenes],
      // CR-14: per-trait frequency + effective value for this target.
      frequency: t.frequency ?? null,
      effective_frequency: effectiveFlavorFrequency(t, globalLevel),
    })),
    speech_style: data.speech.style,
    speech: mergedSpeechView(data),
    speech_structured: speechStructuredPayload(data),
    // F-10: structured speech fields win over the free-text memo.
    structured_priority_note: STRUCTURED_PRIORITY_NOTE,
    call_user_as: data.call_user_as,
    summary: data.summary,
    background_summary: data.background.link_summary,
    background_text: data.background.text.slice(0, 2000),
    user_relationship: data.background.user_relationship ?? null,
    // CR-19: only when 「演じる時期・状況」 is set — example lines are
    // invented from the matching parts of the material only.
    ...portrayalGenerationFields(data),
    flavor_level: (data.flavor ?? emptyFlavor).level,
    note: "targets の各反応・振る舞いの特徴の項目について、そのキャラクターの口調・背景・私との関係に沿った例文を考えてください。書き戻し result は {\"examples_by_trait\": {\"<項目id>\": [\"例文1\", \"例文2\"]}} の形で、項目idごとに例文（複数可）を返してください。例文は保存され、その項目の手本になります。",
  });
}

// Queue (or refresh) the profile's flavor_examples request. At most one
// open request per profile: when one is already pending/processing its
// payload is replaced with the current target set instead of creating a
// duplicate. Returns the request id, or null when nothing needs
// generating.
async function queueFlavorExamplesRequest(
  ctx: Ctx,
  profileId: string,
  profileName: string,
  data: ProfileData,
): Promise<string | null> {
  const targets = flavorExamplesTargets(data);
  if (targets.length === 0) return null;
  const requestId = await upsertOpenGenerationRequest(
    ctx,
    profileId,
    "flavor_examples",
    () => buildFlavorExamplesPayload(profileName, data, targets),
  );
  // In-app auto-generation: run it now, no canned phrase.
  await kickAutoGenerationRequest(ctx, requestId);
  return requestId;
}

// Extract per-trait example lines from a flavor_examples write-back
// result (CR-12). Accepted shapes: {examples_by_trait: {<id>: [...]}},
// {flavor_examples: {<id>: [...]} or [{id|trait_id, examples}]}, or a
// traits-style array (flavor_traits / traits) whose items carry an id
// matching a stored trait (or a label matching one). Values are
// truncated to the profile schema limits.
function extractFlavorExamples(
  parsed: Record<string, unknown>,
  data: ProfileData,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const traits = (data.flavor ?? emptyFlavor).traits;
  const byId = new Map(traits.map((t) => [t.id, t]));
  const byLabel = new Map(traits.map((t) => [t.label, t]));
  const cleanList = (v: unknown): string[] => {
    const raw: unknown[] = Array.isArray(v)
      ? v
      : typeof v === "string"
        ? [v]
        : [];
    return raw
      .filter((e): e is string => typeof e === "string")
      .map((e) => e.trim().slice(0, 1000))
      .filter(Boolean)
      .slice(0, 10);
  };
  const putMap = (obj: Record<string, unknown>) => {
    for (const [key, v] of Object.entries(obj)) {
      const trait = byId.get(key) ?? byLabel.get(key);
      if (!trait) continue;
      const lines = cleanList(v);
      if (lines.length > 0) out.set(trait.id, lines);
    }
  };
  if (
    parsed.examples_by_trait &&
    typeof parsed.examples_by_trait === "object" &&
    !Array.isArray(parsed.examples_by_trait)
  ) {
    putMap(parsed.examples_by_trait as Record<string, unknown>);
  }
  const fe = parsed.flavor_examples;
  if (fe && typeof fe === "object" && !Array.isArray(fe)) {
    putMap(fe as Record<string, unknown>);
  }
  const lists: unknown[] = [];
  if (Array.isArray(fe)) lists.push(...fe);
  if (Array.isArray(parsed.flavor_traits)) lists.push(...parsed.flavor_traits);
  if (Array.isArray(parsed.traits)) lists.push(...parsed.traits);
  const flavorObj =
    parsed.flavor && typeof parsed.flavor === "object" && !Array.isArray(parsed.flavor)
      ? (parsed.flavor as Record<string, unknown>)
      : null;
  if (flavorObj && Array.isArray(flavorObj.traits)) lists.push(...flavorObj.traits);
  for (const item of lists) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const t = item as Record<string, unknown>;
    const idRaw = typeof t.id === "string" ? t.id : typeof t.trait_id === "string" ? t.trait_id : "";
    const labelRaw = typeof t.label === "string" ? t.label : typeof t.name === "string" ? t.name : "";
    const trait =
      (idRaw ? byId.get(idRaw) : undefined) ??
      (labelRaw.trim() ? byLabel.get(labelRaw.trim()) : undefined);
    if (!trait || out.has(trait.id)) continue;
    const lines = cleanList(t.examples ?? t.example);
    if (lines.length > 0) out.set(trait.id, lines);
  }
  return out;
}

// ---------------------------------------------------------------------------
// CR-17: 参考動画の文字起こし (video_transcript requests)
// ---------------------------------------------------------------------------

// Trim a URL list and drop empty entries (reference links and
// reference videos share this normalization).
function normalizeUrlList(list: string[] | undefined): string[] {
  return (list ?? []).map((u) => u.trim()).filter(Boolean);
}

// CR-23: a YouTube playlist URL (youtube.com/playlist?list=…) given as a
// 参考動画URL is expanded by the chat side — every video in the list gets
// its transcript fetched and the dialogue is mined together. Detection
// is purely syntactic; the artifact itself never opens the URL. A watch
// URL that merely carries a list parameter is a single video, not a
// playlist, and is treated as one.
function isYouTubePlaylistUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (
    host !== "youtube.com" &&
    host !== "www.youtube.com" &&
    host !== "m.youtube.com" &&
    host !== "music.youtube.com"
  )
    return false;
  if (u.pathname !== "/playlist") return false;
  return !!u.searchParams.get("list");
}

// Video URLs of the profile that no video_transcript attempt has covered
// yet — the ones that make a save queue (or refresh) a request.
function unprocessedVideoUrls(data: ProfileData): string[] {
  const processed = new Set(
    normalizeUrlList(data.background.video_processed_urls),
  );
  return normalizeUrlList(data.background.video_urls).filter(
    (u) => !processed.has(u),
  );
}

// The payload a video_transcript request carries: the video URLs plus
// the context the chat side needs to mine the dialogue for tone — the
// character name, the background summary, and the speech fields as
// currently known (with the manual ones flagged as untouchable).
function buildVideoTranscriptPayload(
  profileName: string,
  data: ProfileData,
  unprocessed: string[],
  opts: { memoryRepair?: boolean; explicitRegeneration?: boolean } = {},
): string {
  const allVideoUrls = normalizeUrlList(data.background.video_urls);
  // CR-23: YouTube playlist URLs among the video URLs, flagged so the
  // chat side expands them (see playlist_note below).
  const playlistUrls = allVideoUrls.filter(isYouTubePlaylistUrl);
  return JSON.stringify({
    name: profileName,
    video_urls: allVideoUrls,
    unprocessed_video_urls: unprocessed,
    // CR-23: only when at least one video URL is a YouTube playlist —
    // the chat side fetches the transcript of EVERY video in the list
    // and mines the dialogue of the whole list together. Profiles
    // without a playlist URL get no playlist keys at all.
    ...(playlistUrls.length > 0
      ? {
          playlist_urls: playlistUrls,
          playlist_note:
            "playlist_urls に挙がったURLは YouTube の再生リストです。再生リストそのものではなく、リストに含まれる各動画について個別に文字起こしを取得し、全動画の台詞を合わせて口調の材料にしてください。video_notes はリスト全体を通した口調の特徴の要約を1つ返してください。リスト内の動画で文字起こしを取得できなかったものは、unreadable_videos に「{再生リストのURL} 内の {動画のURL}（理由）」の形で1件ずつ入れてください（この形で記録しないと、保存時の整理で参考動画に紐づかない記録として落ちてしまいます）。再生リスト自体が開けない・中身が空の場合は、unreadable_videos に再生リストのURLと理由を入れてください。リストの動画数が非常に多い場合は先頭から最大50本までを対象とし、残りは対象にできなかった旨を video_notes の末尾に一言添えてください。",
        }
      : {}),
    background_summary: data.background.link_summary,
    background_text: data.background.text.slice(0, 2000),
    summary: data.summary,
    user_relationship: data.background.user_relationship ?? null,
    // CR-21 addendum 2: only when this queueing is the repair re-queue
    // of a portrayal_focus removal — the current avatar_memory plus
    // the instruction to strip specification-derived elements from it
    // and return the repaired text in the write-back.
    ...(opts.memoryRepair ? portrayalMemoryRepairFields(data) : {}),
    ...(opts.explicitRegeneration
      ? { explicit_video_notes_regeneration: true }
      : {}),
    // CR-19: only when 「演じる時期・状況」 is set — the transcript work
    // is restricted to the chapters/segments matching that portrayal.
    // CR-21: while the bias is failed it is inactive — the payload then
    // carries no portrayal keys, exactly like an unused field.
    ...portrayalFields(data, portrayalVideoNote),
    speech: mergedSpeechView(data),
    speech_structured: speechStructuredPayload(data),
    // F-10: structured speech fields win over the free-text memo.
    structured_priority_note: STRUCTURED_PRIORITY_NOTE,
    speech_sources: { ...data.speech.sources },
    manual_speech_fields: manualSpeechFields(data),
    existing_video_notes: data.background.video_notes ?? null,
    // CR-20: the current flavor setting travels with the request (auto
    // and manual traits distinguished) so flavor can be re-inferred
    // from the videos' dialogue too; the write-back may carry
    // flavor_traits and it is applied with the CR-20 merge rules.
    flavor: mergedFlavorView(data),
    flavor_level: (data.flavor ?? emptyFlavor).level,
    flavor_traits: flavorTraitsPayload(data),
    manual_flavor_traits: manualFlavorTraitsPayload(data),
    flavor_note: FLAVOR_MERGE_NOTE,
    // CR-29: two-stage fetch is the standard for transcripts too.
    fetch_policy: "two_stage_text_then_browser",
    fetch_fallback_note: VIDEO_FETCH_FALLBACK_NOTE,
    video_fetch_note: VIDEO_FETCH_FALLBACK_NOTE,
    note: "video_urls は参考動画です。各動画の文字起こし（字幕／トランスクリプト）だけを取得してください。動画を再生・視聴する必要はありません。文字起こしは自動音声認識のことが多く誤認識を含みます。明らかな誤りは文脈で補正し、台詞をそのままの引用としてではなく、特徴的な言い回し・語尾・一人称／二人称など口調の材料として読んでください。話者の区切りが字幕にない場合は場面から推定してください。書き戻し result は {\"video_notes\": \"台詞から読み取れた口調の特徴の要約\", \"catchphrases\": [\"特徴的な言い回しの候補\", ...], \"unreadable_videos\": [\"文字起こしを取得できなかったURL\", ...]} の形で返してください。あわせて推定できた口調があれば first_person / second_person / memo / style などのキー（または speech オブジェクト）で含めて構いません。台詞から推定できる反応・振る舞いの特徴の項目があれば、result の flavor_traits（または flavor.traits）に {label, examples[], scenes[], enabled} の形で含めてください（反応・振る舞いの特徴の反映は flavor_note のマージ規則どおりです）。取得できなかった動画は理由とともに unreadable_videos に入れてください（例: \"URL（字幕なし）\"）。manual_speech_fields に挙がった口調欄はユーザーの手動指定なので変更しないでください（サーバー側でも手動欄への反映は行われません）。口調の書き戻しはマージ規則（CR-18／CR-20）で反映されます：catchphrases（特徴的な言い回し）は話し方末尾の「特徴的な言い回し」行に、サーバー側で既存の言い回しと和集合マージされます（既存の言い回しは消えません。新しい候補だけを返してください）。first_person / second_person は未設定のときだけ反映され、既に値がある場合は動画側の推定で上書きされません。memo / style を返す場合は、この payload の speech / speech_structured に含まれる既存の口調を土台に、その内容（特徴的な言い回しの行を含む）を消さず、動画の知見を統合した文章として返してください（返した文章がそのまま自動項目に反映されます）。video_notes には動画タイトル・再生時間・出典等のメタ情報を含めず、台詞から読み取れた口調の特徴だけを書いてください。 " + VIDEO_FETCH_FALLBACK_NOTE,
  });
}

// Queue (or refresh) the profile's video_transcript request. At most
// one open request per profile: when one is already pending/processing
// its payload is replaced with the current URL set and context instead
// of creating a duplicate. Without `force`, only URLs no attempt has
// covered yet trigger a request (a failed attempt's URLs stay attempted
// so an unrelated save never silently clears the failure); with
// `force` (manual retry via createGenerationRequest) every current URL
// is re-queued. Queueing flips the profile's video preparation hint to
// pending and clears its failure reason. Returns the request id, or
// null when there is nothing to process.
async function queueVideoTranscriptRequest(
  ctx: Ctx,
  profileId: string,
  profileName: string,
  data: ProfileData,
  opts: { force?: boolean; memoryRepair?: boolean; explicitRegeneration?: boolean } = {},
): Promise<string | null> {
  const urls = normalizeUrlList(data.background.video_urls);
  if (urls.length === 0) return null;
  const unprocessed = opts.force ? urls : unprocessedVideoUrls(data);
  if (unprocessed.length === 0) return null;
  const requestId = await upsertOpenGenerationRequest(
    ctx,
    profileId,
    "video_transcript",
    () =>
      buildVideoTranscriptPayload(profileName, data, unprocessed, {
        memoryRepair: opts.memoryRepair,
        explicitRegeneration: opts.explicitRegeneration,
      }),
  );
  const now = new Date();
  // A (re)queued attempt means the video item is 処理中 again: flip the
  // stored hint to pending and clear the previous failure reason (the
  // D-03 retry path, same as createGenerationRequest for other kinds).
  await mutateProfileData(
    ctx,
    profileId,
    (current) => {
      if (
        current.preparation.video === "pending" &&
        current.preparation_errors.video === null
      )
        return false;
      current.preparation = { ...current.preparation, video: "pending" };
      current.preparation_errors = {
        ...current.preparation_errors,
        video: null,
      };
    },
    { skipTrashed: true, now },
  );
  // In-app auto-generation: the kicked agent fetches the transcripts
  // itself (two-stage read per the payload), no canned phrase.
  await kickAutoGenerationRequest(ctx, requestId);
  // The queued attempt covers the current video URLs and re-judges
  // the portrayal specification (CR-21) — including the memory
  // repair when this queue carried it.
  await clearAutoGenerationStale(ctx, profileId, {
    video: false,
    portrayal: false,
    memory_repair: false,
  });
  return requestId;
}

// ---------------------------------------------------------------------------
// F-1 (TC-20): refresh pending trial_conversation payloads on save
// ---------------------------------------------------------------------------

// After an edit save, a trial_conversation request that is still
// PENDING would otherwise be processed with the tone material frozen
// at queue time — the greeting would be generated from the OLD tone
// even though the user just corrected it. Rebuild the payload's
// tone-material fields (structured speech, call_user_as, 「私との関係」,
// flavor, tuning — the tuning rides inside the merged speech view)
// from the just-saved profile, in place: the request keeps its id and
// its pending status, no new request is created, and a PROCESSING
// request is left frozen (it is already being worked on). Everything
// else in the payload — above all base_greeting (F-4), which pins the
// greeting as it was at queue time — is preserved exactly.
async function refreshPendingTrialPayloads(
  ctx: Ctx,
  profileId: string,
  data: ProfileData,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.profileId, profileId),
        eq(schema.generationRequests.kind, "trial_conversation"),
        eq(schema.generationRequests.status, "pending"),
      ),
    );
  for (const row of rows) {
    // A preview trial keeps the input it was generated from; a save
    // never rewrites its payload (自動生成プレビュー方式).
    if (previewPayloadInfo(row.payload).preview) continue;
    const obj = parsePayloadObject(row.payload);
    // D-2: the tone-material field set is shared with the payload
    // builders below (toneMaterialFields) — the same fields, rebuilt
    // from the just-saved profile. Everything else in the payload —
    // above all base_greeting (F-4) — is preserved exactly.
    Object.assign(obj, toneMaterialFields(data));
    obj.call_user_as = data.call_user_as;
    // The top-level speech_style and tuning keys (caller keys) are
    // not part of toneMaterialFields, so refresh them too —
    // otherwise they keep the queue-time values while speech.style /
    // speech.tuning move to the new values and the payload
    // contradicts itself.
    obj.speech_style = data.speech.style;
    obj.tuning = data.speech.tuning;
    await db
      .update(schema.generationRequests)
      .set({ payload: JSON.stringify(obj), updatedAt: new Date() })
      .where(eq(schema.generationRequests.id, row.id));
  }
}

// ---------------------------------------------------------------------------
// D-2: generation payload assembly, unified in one place
// ---------------------------------------------------------------------------

// The tone-material fields every link_summary / trial_conversation
// payload carries, derived from the profile's CURRENT stored state:
// the merged speech view and its structured form, the speech sources
// and manual-field list, 「私との関係」, the reference videos' tone
// findings, the flavor setting, and the F-10 priority note. Shared by
// buildLinkSummaryPayload / buildTrialPayload (which add their
// kind-specific notes on top) and by refreshPendingTrialPayloads
// (F-1), which refreshes exactly this field set in place.
function toneMaterialFields(data: ProfileData): Record<string, unknown> {
  return {
    speech: mergedSpeechView(data),
    speech_structured: speechStructuredPayload(data),
    speech_sources: { ...data.speech.sources },
    manual_speech_fields: manualSpeechFields(data),
    // CR-07: 「私との関係」 — the relationship specification the
    // greeting / summary generation must follow when present.
    user_relationship: data.background.user_relationship ?? null,
    background_user_relationship: data.background.user_relationship ?? null,
    // CR-17: tone findings from the reference videos' dialogue, as
    // reference material for summary/greeting generation.
    video_notes: data.background.video_notes ?? null,
    background_video_notes: data.background.video_notes ?? null,
    // CR-08: flavor — the merged view (level + enabled traits), the
    // full stored trait list, and the manual traits the write-back
    // must never change or remove.
    flavor: mergedFlavorView(data),
    flavor_level: (data.flavor ?? emptyFlavor).level,
    flavor_traits: flavorTraitsPayload(data),
    manual_flavor_traits: manualFlavorTraitsPayload(data),
    // F-10: structured speech fields win over the free-text memo.
    structured_priority_note: STRUCTURED_PRIORITY_NOTE,
  };
}

const USER_RELATIONSHIP_NOTE =
  "user_relationship は「私との関係」（このキャラクターから見てユーザーがどういう存在か）の指定です。指定がある場合は、挨拶の例や口調の生成でその関係性（主従・対等などの距離感や態度）に倣ってください。null（未指定）の場合は、背景や呼び方から自然に推定される扱いのままで構いません。この項目自体はユーザーの指定であり、書き戻しで変更しないでください。";
const VIDEO_NOTES_NOTE =
  "video_notes は参考動画の文字起こし（台詞）から読み取れた口調の特徴です。ある場合は、挨拶の例や口調の生成でその口癖・語尾・言い回しを参考にしてください。null の場合は動画由来の材料はまだありません。";
// The content rule for the link summary itself: it is material for
// writing dialogue, so only the character essentials belong in it —
// no source attributions, voice actors, staff, release/broadcast
// info, or other meta information.
const SUMMARY_CONTENT_NOTE =
  "要約（summary）は会話文を作るための材料です。人物像・性格・口調・他者との関係・背景の要点だけを簡潔にまとめてください（目安200〜400字）。出典の表記（『出典：〜』など）、CV・声優、制作スタッフ、発売日・放送情報、グッズやイベント等のメタ情報は含めないでください。";
const SPEECH_PAYLOAD_NOTE =
  "口調の構造化欄です。manual_speech_fields に挙がった欄はユーザーの手動指定なので書き戻しで変更しないでください。それ以外の欄は背景URLや名前から推定して、書き戻し result の speech（または first_person 等のキー）に含めてください。speech.tuning.free_note はユーザーの追加指示（微調整）です。空でなければ、挨拶の例・口調の生成ではこの指示に従ってください。この項目自体はユーザーの指定であり、書き戻しで変更しないでください。" +
  SPEECH_MERGE_NOTE;
const FLAVOR_PAYLOAD_NOTE =
  "反応・振る舞いの特徴の項目（キャラクターらしさ）です。背景URLや名前から推定できる項目は、書き戻し result の flavor_traits（または flavor.traits）に {label, examples[], scenes[], enabled} の形で含めてください。" +
  FLAVOR_MERGE_NOTE +
  " CR-14: 各項目の frequency（null=全体に従う）から決まる effective_frequency がその項目の実効頻度です。実効頻度0の項目は出さないでください。";

// D-2 (m-1): the trial_conversation note the guarantee function uses,
// copied verbatim from the create form's creation-time note (App.tsx)
// — one single wording for every server-queued trial request
// (creation, duplication, restore, edit), regardless of the path that
// queued it. Callers that pass their own note (re-creation, retry,
// request buttons) keep theirs under the caller-priority rule.
const TRIAL_CREATE_NOTE =
  "新規作成時の挨拶の例（greeting）として短い自己紹介・挨拶を生成してください。結果は {greeting: string} で返してください。口調の構造化欄のうち手動指定（speech_sources が manual）の欄は変更せず、未設定・自動の欄は背景から推定して result の speech に含めて返してください。user_relationship（私との関係）が指定されている場合は、その関係性に倣った接し方で挨拶の例を作ってください。speech.tuning.free_note はユーザーの追加指示（微調整）です。空でなければ、挨拶の例・口調の生成ではこの指示に従ってください。反応・振る舞いの特徴の項目を推定できる場合は result の flavor_traits に含めて返してください（手動指定の項目は変更しないでください）。各反応・振る舞いの特徴の項目は effective_frequency（実効頻度）に従ってください（0の項目は出さない）。";

// Build the link_summary payload for a profile. Value priority (D-2 /
// M-1): the seven caller keys — links / name / speech_style / tuning /
// call_user_as / background / note — keep the CALLER's value whenever
// one is passed (an unsaved form value must never be overwritten by
// the stored one); only the guarantee function fills them, from the
// stored profile, when it queues on its own. Every other key is
// server-owned and always (re)built here from the profile's current
// state, exactly as createGenerationRequest / updateProfile built
// them inline before: the tone material (CR-06/07/08/17), the speech
// and flavor merge-rule notes (CR-20), the CR-29 two-stage fetch
// instruction, and the CR-19 portrayal fields. opts.memoryRepair adds
// the CR-21 addendum-2 avatar_memory repair fields (updateProfile's
// portrayal_focus-removal re-queue).
function buildLinkSummaryPayload(
  data: ProfileData,
  callerValues?: Record<string, unknown>,
  opts?: { memoryRepair?: boolean },
): string {
  const obj: Record<string, unknown> = { ...(callerValues ?? {}) };
  Object.assign(obj, toneMaterialFields(data));
  obj.user_relationship_note = USER_RELATIONSHIP_NOTE;
  obj.video_notes_note = VIDEO_NOTES_NOTE;
  obj.summary_note = SUMMARY_CONTENT_NOTE;
  obj.speech_note = SPEECH_PAYLOAD_NOTE;
  // CR-20: the merge rules are also stated under an explicit key (and
  // as the payload note) so the chat side cannot miss them.
  obj.speech_merge_note = SPEECH_MERGE_NOTE;
  // CR-29: two-stage fetch is the standard read for EVERY profile.
  assignLinkFetchFields(obj);
  obj.note =
    SUMMARY_CONTENT_NOTE +
    " " +
    SPEECH_MERGE_NOTE +
    " " +
    LINK_FETCH_FALLBACK_NOTE;
  obj.flavor_note = FLAVOR_PAYLOAD_NOTE;
  // CR-19: only when 「演じる時期・状況」 is set (and its bias is not
  // failed, CR-21) — material-based generation uses only the matching
  // parts of the sources. When unset, no portrayal keys are added.
  Object.assign(obj, portrayalGenerationFields(data));
  // CR-21 addendum 2: only for the repair re-queue of a
  // portrayal_focus removal.
  if (opts?.memoryRepair) Object.assign(obj, portrayalMemoryRepairFields(data));
  return JSON.stringify(obj);
}

// Build the trial_conversation payload for a profile. Same value
// priority as buildLinkSummaryPayload; unlike link_summary, the
// caller's `note` is kept (the server never overwrites it). On top of
// the shared tone material, the payload always carries the CR-22
// address_note (trial is an acting kind) and the F-4 base_greeting
// pin — opts.baseGreeting lets createGenerationRequest preserve the
// ORIGINAL pin when it refreshes an already-pending request;
// otherwise the profile's current greeting is pinned.
// CR-32: opts.regenerateFromBackground marks the request as a
// 人物設定-text-change regeneration — the payload gains the
// regenerate_from_background marker (completeGenerationRequest keys
// its replacement rules off it) and the speech/flavor notes state the
// replacement rules instead of the CR-20 merge rules, so the chat
// side re-infers from scratch. Without the option the payload is
// exactly as before (no marker key at all).
function buildTrialPayload(
  data: ProfileData,
  callerValues?: Record<string, unknown>,
  opts?: { baseGreeting?: string; regenerateFromBackground?: boolean },
): string {
  const obj: Record<string, unknown> = { ...(callerValues ?? {}) };
  Object.assign(obj, toneMaterialFields(data));
  obj.user_relationship_note = USER_RELATIONSHIP_NOTE;
  obj.video_notes_note = VIDEO_NOTES_NOTE;
  // A caller-supplied regenerate_from_background marker (external
  // queueing) gets the same replacement-rule notes as the
  // server-queued path, so the payload never states merge rules
  // while completeGenerationRequest applies replacement (G3).
  const regenerateFromBackground =
    opts?.regenerateFromBackground ||
    callerValues?.regenerate_from_background === true;
  if (regenerateFromBackground) {
    obj.regenerate_from_background = true;
    obj.regenerate_from_background_note = BACKGROUND_REGEN_NOTE;
    obj.speech_note = BACKGROUND_REGEN_SPEECH_NOTE;
    obj.speech_merge_note = BACKGROUND_REGEN_SPEECH_NOTE;
  } else {
    obj.speech_note = SPEECH_PAYLOAD_NOTE;
    obj.speech_merge_note = SPEECH_MERGE_NOTE;
  }
  // CR-29: trial payloads carry the same two-stage fetch fields (the
  // greeting/tone inference reads the same background links).
  assignLinkFetchFields(obj);
  // CR-32: a regeneration request states the flavor replacement rule
  // instead of the CR-20 merge rule (see the speech notes above).
  obj.flavor_note = regenerateFromBackground
    ? BACKGROUND_REGEN_FLAVOR_NOTE
    : FLAVOR_PAYLOAD_NOTE;
  // CR-19: acting — respond in the portrayal/situation (no keys when
  // unset or failed, CR-21).
  Object.assign(obj, portrayalFields(data, portrayalActingNote));
  // CR-22: the standing address note, for every profile.
  obj.address_note = ADDRESS_NOTE;
  // F-4 (TC-19): pin the greeting as it stands at queue time.
  obj.base_greeting = opts?.baseGreeting ?? data.greeting;
  return JSON.stringify(obj);
}

// CR-32: queue the 人物設定-text-change regeneration — exactly one
// trial_conversation request carrying the regenerate_from_background
// marker and the re-inference instruction, built from the profile as
// just saved (updated background text as the main material, current
// greeting pinned as base_greeting per F-4). When an open
// trial_conversation request already exists for the profile, no new
// request is created: the open one's payload is replaced with the
// freshly built regeneration payload (a pending one is preferred when
// both a pending and a processing request exist). The preparation
// state is NOT touched — a profile whose greeting is already on file
// stays done while the regeneration waits. Returns the request id.
async function queueBackgroundRegenRequest(
  ctx: Ctx,
  profileId: string,
  profileName: string,
  data: ProfileData,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const payload = buildTrialPayload(
    data,
    {
      name: profileName,
      speech_style: data.speech.style,
      tuning: data.speech.tuning,
      call_user_as: data.call_user_as,
      background: data.background.text,
      background_text: data.background.text,
      links: data.background.links,
      note: BACKGROUND_REGEN_NOTE,
    },
    { regenerateFromBackground: true },
  );
  const rows = await db
    .select()
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.profileId, profileId),
        eq(schema.generationRequests.kind, "trial_conversation"),
      ),
    );
  const open = rows.filter(
    (r) => isOpenStatus(r.status) && !previewPayloadInfo(r.payload).preview,
  );
  const existing = open.find((r) => r.status === "pending") ?? open[0];
  const now = new Date();
  if (existing) {
    await db
      .update(schema.generationRequests)
      .set({ payload, updatedAt: now })
      .where(eq(schema.generationRequests.id, existing.id));
    // In-app auto-generation (a processing request is already being
    // worked on; kickAutoGenerationRequest no-ops for it).
    await kickAutoGenerationRequest(ctx, existing.id);
    await clearAutoGenerationStale(ctx, profileId, { background: false });
    return existing.id;
  }
  const id = newId("gen");
  await insertPendingGenerationRequest(db, {
    id,
    profileId,
    kind: "trial_conversation",
    payload,
    now,
  });
  await kickAutoGenerationRequest(ctx, id);
  await clearAutoGenerationStale(ctx, profileId, { background: false });
  return id;
}

// ---------------------------------------------------------------------------
// D-1: the preparation-request guarantee (ensurePreparationRequests)
// ---------------------------------------------------------------------------

// The standing promise: a preparation item that derives as "pending"
// ALWAYS has an open (pending / processing) generation request behind
// it. This function enforces the promise at the end of every write
// path that can leave an item pending (creation, duplication,
// restore, edit save) — it re-reads the profile, derives the items
// with calcPreparation, counts the open requests of each kind
// DIRECTLY in generation_requests (no list cap, no list action), and
// inserts exactly one fresh request for each pending item that has
// none. It is INSERT-ONLY with respect to request rows: an existing
// request row is never updated or replaced here (refreshing belongs
// to the explicit queue paths). It does not write the profile row
// itself either — with two exceptions, both in the video paths: the
// video queueing path goes through queueVideoTranscriptRequest,
// which may write the profile row (the video hint flip) as part of
// queueing, and the video branch with no unprocessed URLs left
// writes the profile row to record the item's failure. Either write
// can advance updatedAt.
// Trashed profiles get nothing. chara_chat_sync, image_generation,
// profile_apply, flavor_examples and switch requests are out of
// scope — they have their own queueing rules.
async function ensurePreparationRequests(
  ctx: Ctx,
  profileId: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.profiles)
    .where(eq(schema.profiles.id, profileId))
    .limit(1);
  const row = rows[0];
  if (!row || row.deletedAt) return;
  // In-app auto-generation backlog: requests queued before in-app
  // execution existed (or whose kick was lost) are re-kicked here at
  // this natural moment (creation / save / restore / switch), stale
  // ones only and scoped to this profile — never a mass execution.
  await kickStaleAutoGenerationRequests(ctx, profileId);
  const data = parseData(row.data);
  const prep = calcPreparation(data);
  if (
    prep.link_summary !== "pending" &&
    prep.greeting !== "pending" &&
    prep.video !== "pending"
  )
    return;
  const openRows = await db
    .select({
      kind: schema.generationRequests.kind,
      payload: schema.generationRequests.payload,
    })
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.profileId, profileId),
        openStatusWhere(schema.generationRequests.status),
      ),
    );
  // An open preview does not satisfy the guarantee: it applies
  // nothing until the user saves (自動生成プレビュー方式).
  const openKinds = new Set(
    openRows
      .filter((r) => !previewPayloadInfo(r.payload).preview)
      .map((r) => r.kind),
  );
  const now = new Date();
  if (prep.link_summary === "pending" && !openKinds.has("link_summary")) {
    // Caller values come from the stored profile (D-2: the guarantee
    // path is the one place the seven keys are filled server-side).
    const linkRequestId = newId("gen");
    await insertPendingGenerationRequest(db, {
      id: linkRequestId,
      profileId,
      kind: "link_summary",
      payload: buildLinkSummaryPayload(data, {
        links: data.background.links,
      }),
      now,
    });
    await kickAutoGenerationRequest(ctx, linkRequestId);
    await clearAutoGenerationStale(ctx, profileId, {
      links: false,
      portrayal: false,
      memory_repair: false,
    });
  }
  if (prep.greeting === "pending" && !openKinds.has("trial_conversation")) {
    const trialRequestId = newId("gen");
    await insertPendingGenerationRequest(db, {
      id: trialRequestId,
      profileId,
      kind: "trial_conversation",
      payload: buildTrialPayload(data, {
        name: row.name,
        speech_style: data.speech.style,
        tuning: data.speech.tuning,
        call_user_as: data.call_user_as,
        background: data.background.text,
        links: data.background.links,
        note: TRIAL_CREATE_NOTE,
      }),
      now,
    });
    await kickAutoGenerationRequest(ctx, trialRequestId);
    await clearAutoGenerationStale(ctx, profileId, { background: false });
  }
  if (prep.video === "pending" && !openKinds.has("video_transcript")) {
    if (unprocessedVideoUrls(data).length === 0) {
      // M-6: derived pending with nothing left to process and no open
      // request — this state is normally produced only by deleting a
      // (force) request, which D-4 already turns into a failure at
      // deletion time. As a second safety net, do not queue a request
      // that could never complete; instead mark the item failed with
      // a reason, in the same stored form failOrphanedPreparationItem
      // uses (preparation + preparation_errors via withPreparation).
      data.preparation = { ...data.preparation, video: "failed" };
      data.preparation_errors = {
        ...data.preparation_errors,
        video: "処理対象の動画がありません。再試行してください",
      };
      await db
        .update(schema.profiles)
        .set({
          data: JSON.stringify(withPreparation(data)),
          updatedAt: new Date(),
        })
        .where(eq(schema.profiles.id, profileId));
    } else {
      await queueVideoTranscriptRequest(ctx, profileId, row.name, data);
    }
  }
}

// D-4: after a request is deleted or a write-back completes, an item
// whose kind has NO open request left but which still derives as
// "pending" would sit at 準備中 forever — turn it into a failure with
// a reason, in the same stored form importProfile's R-14.3 conversion
// uses (preparation + preparation_errors, written through
// withPreparation). Trashed profiles are never failed this way. When
// another open request of the kind remains, or the item no longer
// derives as pending, nothing happens.
// Scope (medium-1): ONLY link_summary / trial_conversation /
// video_transcript are failed this way. image_generation is excluded
// on purpose — deleting an image request must not fail the image
// item, and dismissing a failed image_generation request keeps the
// CR-15 behavior (the failure is cleared and stays cleared).
async function failOrphanedPreparationItem(
  ctx: Ctx,
  profileId: string,
  kind: GenRow["kind"],
  reason: string,
): Promise<void> {
  if (
    kind !== "link_summary" &&
    kind !== "trial_conversation" &&
    kind !== "video_transcript"
  )
    return;
  const kindKey = prepKeyForKind(kind);
  if (!kindKey) return;
  const db = ctx.db<typeof schema>();
  const remaining = await db
    .select({
      status: schema.generationRequests.status,
      payload: schema.generationRequests.payload,
    })
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.profileId, profileId),
        eq(schema.generationRequests.kind, kind),
      ),
    );
  if (
    remaining.some(
      (r) =>
        isOpenStatus(r.status) && !previewPayloadInfo(r.payload).preview,
    )
  )
    return;
  await mutateProfileData(
    ctx,
    profileId,
    (data) => {
      if (calcPreparation(data)[kindKey] !== "pending") return false;
      data.preparation = { ...data.preparation, [kindKey]: "failed" };
      data.preparation_errors = {
        ...data.preparation_errors,
        [kindKey]: reason,
      };
    },
    { skipTrashed: true },
  );
}

// CR-10 read/write normalization: an invalid color falls back to the
// default; a profile still at the default source gets its initial theme
// color inferred from the appearance elements (existing profiles are
// initialized this way without any other field changing). Auto colors
// acquired from an image and manual colors are left exactly as stored.
function normalizeThemeColor(data: ProfileData): ProfileData {
  let color = data.theme_color;
  let source = data.theme_color_source ?? "default";
  if (!isValidThemeColor(color)) {
    color = DEFAULT_THEME_COLOR;
    if (source === "manual") source = "default";
  }
  color = color.toLowerCase();
  if (source === "default") {
    const inferred = inferThemeColorFromElements(data.image_base.elements);
    if (inferred) {
      return { ...data, theme_color: inferred, theme_color_source: "auto" };
    }
    if (color === data.theme_color && source === data.theme_color_source)
      return data;
    return { ...data, theme_color: DEFAULT_THEME_COLOR, theme_color_source: "default" };
  }
  if (color === data.theme_color && source === data.theme_color_source)
    return data;
  return { ...data, theme_color: color, theme_color_source: source };
}

function withPreparation(data: ProfileData): ProfileData {
  data = migrateCatchphraseIntoStyle(data);
  data = normalizeThemeColor(normalizeSpeechSources(data));
  const preparation = calcPreparation(data);
  // Errors only make sense while the item is failed; clear them otherwise.
  const errors = { ...data.preparation_errors };
  if (preparation.image !== "failed") errors.image = null;
  if (preparation.link_summary !== "failed") errors.link_summary = null;
  if (preparation.greeting !== "failed") errors.greeting = null;
  if (preparation.video !== "failed") errors.video = null;
  return { ...data, preparation, preparation_errors: errors };
}

// R-01 recovery: profiles hit by D-02 lost their `images` list while
// `image_base.image_ref` still points at the real image (an http(s) URL or
// an owned blob key under avatars/). Rebuild the single primary entry from
// the reference so the card/detail render again. Plain workspace/asset
// paths are reference-only records (the file lives chat-side) and are left
// alone — inventing a blob entry for them would break the blob URL lookup.
function recoverImages(data: ProfileData): ProfileData {
  if (data.images.length > 0) return data;
  const ref = data.image_base.image_ref;
  if (!ref || data.image_base.type !== "image") return data;
  let hash = 0;
  for (let i = 0; i < ref.length; i++) hash = (hash * 31 + ref.charCodeAt(i)) | 0;
  const id = `im_recovered_${Math.abs(hash).toString(36)}`;
  if (/^https?:\/\//.test(ref)) {
    return {
      ...data,
      images: [{ id, file: ref, blob_key: null, is_primary: true, source: "url" }],
    };
  }
  if (ref.startsWith("avatars/")) {
    return {
      ...data,
      images: [{ id, file: ref, blob_key: ref, is_primary: true, source: "upload" }],
    };
  }
  return data;
}

// CR-28: keep image_base.image_ref — the record the generation side
// reads as "the base image" — in sync with the profile's images list.
// Bug history: removeImage / setPrimaryImage never touched image_base,
// and the edit form carried image_ref as load-time form state, so after
// the user deleted a URL image and designated an uploaded image as
// primary, image_ref kept pointing at the deleted image's URL. The
// profile_apply payload then handed that stale URL to the chat side as
// THE reference, while the actual primary (an upload) travelled only as
// an internal blob key the chat side cannot open — so generation used
// the deleted URL image instead of the designated upload.
//
// Rule: while the profile HAS images, the generation reference is the
// effective primary entry (is_primary, else the entry the current ref
// points at, else the first entry) and image_ref must equal that
// entry's blob_key ?? file. The non-forced form (used on the read path)
// only repairs values this app itself once recorded for an image entry
// (an http(s) URL or an owned avatars/ blob key) — an opaque chat-side
// reference (a workspace path or a candidate file id written back by a
// profile_apply) is a record of the applied avatar and is left alone.
// The forced form is used by the image-mutating actions and the update
// merge, where the operation itself designates the primary image.
// Profiles with no images keep image_ref as a standalone reference
// record (the file lives chat-side), exactly as before.
function syncImageBaseRef(data: ProfileData, force: boolean): void {
  if (data.images.length === 0) return;
  const primary = findPrimaryImageEntry(data) ?? data.images[0];
  if (!primary) return;
  const target = primary.blob_key ?? primary.file;
  if (!target || data.image_base.image_ref === target) return;
  if (!force) {
    const ref = data.image_base.image_ref;
    const appRecorded =
      ref === null || /^https?:\/\//.test(ref) || ref.startsWith("avatars/");
    if (!appRecorded) return;
  }
  data.image_base = { ...data.image_base, image_ref: target };
}

// D-02 / R-01 / R-12 partial-update merge: fields that are managed outside
// the plain edit form (image list, generation results) must survive an
// update whose payload did not carry them. `before` is the stored profile,
// `incoming` is what the caller sent. A field is preserved when the
// incoming value is empty/absent and the stored value is not — unless the
// caller explicitly lists the field in `allowClear` (e.g. the detail UI's
// 過去の出来事・思い出リセット）. Image removal itself goes through removeImage, and
// switching the image base to none/elements is an explicit type change, so
// neither is blocked by this merge.
//
// image_base gets the strongest protection (phase-6 leftover defect): a
// rename-only payload built from schema defaults carries
// `image_base: { type: "none", image_ref: null, elements: <all defaults> }`
// because zod fills every omitted element key with its default — that stub
// must never overwrite a stored base. Short of a stub, element values are
// preserved per key (an empty incoming key keeps the stored value), and
// image_ref is preserved whenever the payload leaves it empty. Only an
// allowClear entry ("image_base" for the whole base, "elements" for all
// element keys, "elements:<key>" for one key, "image_ref" for the
// reference) or a non-stub payload that actually carries new values may
// change the base.
function elementsAreStub(
  elements: ProfileData["image_base"]["elements"],
): boolean {
  return (
    ELEMENT_KEYS.every(
      (k) => !elements[k] || (k === "背景" && elements[k] === "白（固定）"),
    ) &&
    Object.entries(elements).every(
      ([key, value]) =>
        (ELEMENT_KEYS as readonly string[]).includes(key) ||
        !value ||
        !value.trim(),
    )
  );
}

function mergePreservingManagedFields(
  before: ProfileData,
  incoming: ProfileData,
  allowClear: string[] = [],
): ProfileData {
  // The display label is 性別 but the stored key is 性別の印象
  // (2026-12-21): a caller clearing by the label means the stored key.
  if (allowClear.includes("elements:性別"))
    allowClear = [...allowClear, "elements:性別の印象"];
  const out: ProfileData = { ...incoming };
  const beforeRecovered = recoverImages(before);
  if (!allowClear.includes("images") && out.images.length === 0 && beforeRecovered.images.length > 0) {
    out.images = beforeRecovered.images.map((img) => ({ ...img }));
  }
  // --- image_base: type / image_ref / elements (all 14 keys) ---
  if (!allowClear.includes("image_base")) {
    const inBase = out.image_base;
    const beforeBase = before.image_base;
    const elements: ProfileData["image_base"]["elements"] = {
      ...inBase.elements,
    };
    if (!allowClear.includes("elements")) {
      for (const key of ELEMENT_KEYS) {
        if (
          !elements[key] &&
          beforeBase.elements[key] &&
          !allowClear.includes(`elements:${key}`)
        ) {
          elements[key] = beforeBase.elements[key];
        }
      }
      // Free-form element keys ride along untouched — unless the
      // caller explicitly clears one (L-6: allow_clear
      // "elements:<key>" deletes a free-form key just like a fixed
      // one; without it the stored key is preserved).
      for (const [key, value] of Object.entries(beforeBase.elements)) {
        if (!(key in elements) && !allowClear.includes(`elements:${key}`))
          elements[key] = value;
      }
      // An explicitly cleared free-form key is removed outright, not
      // left behind as an empty string in the export.
      for (const entry of allowClear) {
        if (!entry.startsWith("elements:")) continue;
        const key = entry.slice("elements:".length);
        if (!(ELEMENT_KEYS as readonly string[]).includes(key))
          delete elements[key];
      }
    }
    const incomingIsStub =
      inBase.type === "none" &&
      !inBase.image_ref &&
      elementsAreStub(inBase.elements);
    const beforeIsStub =
      beforeBase.type === "none" &&
      !beforeBase.image_ref &&
      elementsAreStub(beforeBase.elements);
    if (
      incomingIsStub &&
      !beforeIsStub &&
      !allowClear.includes("image_ref") &&
      !allowClear.includes("images") &&
      !allowClear.includes("elements") &&
      !allowClear.some((k) => k.startsWith("elements:"))
    ) {
      // The payload never carried image_base at all (a scratch/default
      // payload): keep the stored base exactly as it is.
      out.image_base = {
        type: beforeBase.type,
        image_ref: beforeBase.image_ref,
        elements: { ...beforeBase.elements },
      };
    } else {
      out.image_base = {
        type: inBase.type,
        image_ref:
          inBase.image_ref ??
          (inBase.type !== "none" && !allowClear.includes("image_ref")
            ? beforeBase.image_ref
            : null),
        elements,
      };
    }
  }
  // greeting_source is server-managed (M-2): the payload's declared
  // source is never trusted — a round-tripped "auto" must not keep a
  // hand-edited greeting regenerable. A changed value is manual, an
  // unchanged value keeps the stored source, an emptied value has no
  // source; only generation write-backs set "auto".
  if (!allowClear.includes("greeting") && !out.greeting.trim() && before.greeting.trim()) {
    out.greeting = before.greeting;
    out.greeting_source = before.greeting_source;
  } else if (!out.greeting.trim()) {
    out.greeting_source = null;
  } else if (out.greeting !== before.greeting) {
    out.greeting_source = "manual";
  } else {
    out.greeting_source = before.greeting_source;
  }
  // 他キャラとの関係: preserved unless explicitly cleared — an empty
  // payload (the form does not edit relations) never wipes them.
  if (
    out.character_relations.length === 0 &&
    !allowClear.includes("character_relations")
  ) {
    out.character_relations = before.character_relations;
  }
  // Plain text fields follow the same preserve-on-empty rule: a payload
  // that never carried them (agent-side rename-only updates) must not wipe
  // them; the UI passes allowClear for fields the user emptied on purpose.
  if (!allowClear.includes("summary") && !out.summary && before.summary) {
    out.summary = before.summary;
  }
  if (
    !allowClear.includes("background_text") &&
    !out.background.text &&
    before.background.text
  ) {
    out.background = { ...out.background, text: before.background.text };
  }
  // CR-07: 「私との関係」 follows the same preserve-on-empty rule — a
  // payload that never carried it must not wipe it; the UI lists
  // "user_relationship" in allow_clear when the user emptied it on
  // purpose. Generation write-backs never touch this field at all
  // (completeGenerationRequest is field-scoped), so it also survives
  // link_summary / trial_conversation / image_generation results.
  if (
    !allowClear.includes("user_relationship") &&
    !allowClear.includes("background_user_relationship") &&
    !out.background.user_relationship &&
    before.background.user_relationship
  ) {
    out.background = {
      ...out.background,
      user_relationship: before.background.user_relationship,
    };
  }
  // CR-19: 「演じる時期・状況」 follows the same preserve-on-empty rule —
  // a payload that never carried it must not wipe it; the UI lists
  // "portrayal_focus" in allow_clear when the user emptied it on
  // purpose. Generation write-backs never touch this field at all
  // (completeGenerationRequest is field-scoped).
  if (
    !allowClear.includes("portrayal_focus") &&
    !allowClear.includes("background_portrayal_focus") &&
    !out.background.portrayal_focus &&
    before.background.portrayal_focus
  ) {
    out.background = {
      ...out.background,
      portrayal_focus: before.background.portrayal_focus,
    };
  }
  // CR-21: the portrayal check state (status / failure reason / per-kind
  // check outcomes) is generation-managed — it is written only by
  // completeGenerationRequest verdicts and by updateProfile's reset
  // when portrayal_focus itself changes. A form or stub payload carries
  // only schema defaults for it, so the stored state always wins here;
  // updateProfile applies the reset AFTER this merge when the focus
  // value actually changed.
  out.background = {
    ...out.background,
    portrayal_focus_status: before.background.portrayal_focus_status,
    portrayal_focus_failure_reason:
      before.background.portrayal_focus_failure_reason,
    portrayal_focus_checks: { ...before.background.portrayal_focus_checks },
  };
  const linksOf = (d: ProfileData) => normalizeUrlList(d.background.links);
  if (
    !allowClear.includes("links") &&
    linksOf(out).length === 0 &&
    linksOf(before).length > 0
  ) {
    out.background = { ...out.background, links: [...before.background.links] };
  }
  // CR-17: 参考動画URL follows the same preserve-on-empty rule as the
  // reference links — a payload that never carried them must not wipe
  // them; the UI lists "video_urls" in allow_clear when the user
  // removed every URL on purpose.
  if (
    !allowClear.includes("video_urls") &&
    normalizeUrlList(out.background.video_urls).length === 0 &&
    normalizeUrlList(before.background.video_urls).length > 0
  ) {
    out.background = {
      ...out.background,
      video_urls: [...before.background.video_urls],
    };
  }
  // CR-06 speech fields (structured fields + call_user_as + style):
  // preserve-on-empty per field, plus source-flag resolution. The
  // incoming values/sources are captured BEFORE preservation so the
  // resolver can tell "payload never carried the field" (keep stored
  // value and source) from "payload carried a value" (payload's recorded
  // source wins; a changed value with no recorded source becomes
  // "manual" — a user edit outranks auto generation). allow_clear
  // entries ("speech_first_person", "speech_second_person",
  // "speech_catchphrase", "speech_memo", "call_user_as", "speech_style")
  // clear value+source intentionally.
  {
    const inStructured = { ...out.speech.structured };
    const inSources = { ...out.speech.sources };
    const inCall = out.call_user_as;
    const inStyle = out.speech.style;
    const structured = { ...inStructured };
    const sources = { ...inSources };
    const resolve = (
      key: SpeechFieldKey,
      clearName: string,
      inValue: string | null,
      beforeValue: string | null,
    ): string | null => {
      let finalValue = inValue;
      if (!allowClear.includes(clearName) && !finalValue && beforeValue) {
        finalValue = beforeValue;
      }
      if (!finalValue) {
        sources[key] = null;
        return null;
      }
      if (allowClear.includes(clearName)) {
        // Intentional replace/clear path: keep the payload's own source
        // (the form records "manual" for typed values).
        sources[key] = inValue ? (inSources[key] ?? "manual") : null;
        return finalValue;
      }
      if (inValue) {
        const inSrc = inSources[key];
        if (inValue !== beforeValue) {
          // A changed value arriving through an update is a user edit:
          // it becomes "manual" unless the payload recorded a *different*
          // source than the stored one (the form's live source state, or
          // a history snapshot being restored).
          sources[key] =
            inSrc && inSrc !== before.speech.sources[key] ? inSrc : "manual";
        } else {
          sources[key] = inSrc ?? before.speech.sources[key];
        }
      } else {
        // Preserved from stored: the stored source stands.
        sources[key] = before.speech.sources[key];
      }
      return finalValue;
    };
    for (const key of ["first_person", "second_person", "memo"] as const) {
      const clearName = `speech_${key}`;
      structured[key] = resolve(
        key,
        clearName,
        inStructured[key],
        before.speech.structured[key],
      );
    }
    // Legacy catchphrase: an incoming value stays for
    // migrateCatchphraseIntoStyle; allow_clear drops it outright.
    if (allowClear.includes("speech_catchphrase")) {
      structured.catchphrase = null;
      sources.catchphrase = null;
    }
    out.call_user_as = resolve(
      "call_user_as",
      "call_user_as",
      inCall,
      before.call_user_as,
    );
    const finalStyle = resolve("style", "speech_style", inStyle, before.speech.style);
    out.speech = { ...out.speech, style: finalStyle, structured, sources };
  }
  // CR-10 theme color: a manual color is never overwritten by an
  // automatic/default payload (image replacement and agent-side stub
  // updates included); a default-stub payload never overwrites a stored
  // auto/manual color. The detail UI lists "theme_color" in allow_clear
  // when the user changed the color or returned it to automatic on
  // purpose, which is the only way a manual color gets replaced through
  // this merge.
  if (!allowClear.includes("theme_color")) {
    const beforeColor = before.theme_color;
    const beforeSource = before.theme_color_source ?? "default";
    const inColor = out.theme_color;
    const inSource = out.theme_color_source ?? "default";
    const incomingIsStub =
      inSource === "default" &&
      typeof inColor === "string" &&
      inColor.toLowerCase() === DEFAULT_THEME_COLOR;
    const beforeIsStub =
      beforeSource === "default" &&
      typeof beforeColor === "string" &&
      beforeColor.toLowerCase() === DEFAULT_THEME_COLOR;
    if (beforeSource === "manual" && inSource !== "manual") {
      out.theme_color = beforeColor;
      out.theme_color_source = "manual";
    } else if (incomingIsStub && !beforeIsStub) {
      out.theme_color = beforeColor;
      out.theme_color_source = beforeSource;
    }
  }
  // CR-08 flavor: preserve-on-empty plus per-trait source resolution,
  // mirroring the CR-06 speech rules. A payload that carries no traits
  // (a scratch/default payload, or the form before this feature existed)
  // keeps the stored flavor entirely — level included — unless the
  // caller lists "flavor" / "flavor_traits" in allow_clear (the UI does
  // when the user deletes every trait on purpose). Otherwise each
  // incoming trait is resolved: unchanged content keeps the payload's
  // recorded source (the form carries stored sources through), while a
  // new or changed trait arriving through this user-edit path becomes
  // "manual" so generation write-backs can never overwrite it.
  if (!allowClear.includes("flavor") && !allowClear.includes("flavor_traits")) {
    const inFlavor = out.flavor ?? emptyFlavor;
    const beforeFlavor = before.flavor ?? emptyFlavor;
    if (inFlavor.traits.length === 0 && beforeFlavor.traits.length > 0) {
      out.flavor = {
        level: beforeFlavor.level,
        traits: beforeFlavor.traits.map((t) => ({
          ...t,
          examples: [...t.examples],
          scenes: [...t.scenes],
        })),
      };
    } else {
      const beforeById = new Map(beforeFlavor.traits.map((t) => [t.id, t]));
      const traits = inFlavor.traits.map((t) => {
        const prev =
          beforeById.get(t.id) ??
          beforeFlavor.traits.find((b) => b.label === t.label);
        const sameContent =
          prev != null &&
          prev.label === t.label &&
          prev.enabled === t.enabled &&
          // CR-12: toggling 「例文を自動作成」 is a user edit too.
          (prev.auto_examples ?? false) === (t.auto_examples ?? false) &&
          // CR-14: changing the per-trait frequency (including returning
          // it to null = follow global) is a user edit too.
          (prev.frequency ?? null) === (t.frequency ?? null) &&
          JSON.stringify(prev.examples) === JSON.stringify(t.examples) &&
          JSON.stringify(prev.scenes) === JSON.stringify(t.scenes);
        return {
          ...t,
          examples: [...t.examples],
          scenes: [...t.scenes],
          source: (sameContent ? t.source : "manual") as "auto" | "manual",
        };
      });
      out.flavor = { level: inFlavor.level, traits };
    }
  }
  // Origin is metadata the edit form only carries through; a default stub
  // ({type:"app", chat_link:null}) must not erase an imported/auto-saved
  // provenance.
  if (
    out.origin.type === "app" &&
    !out.origin.chat_link &&
    (before.origin.type !== "app" || before.origin.chat_link)
  ) {
    out.origin = { ...before.origin };
  }
  const sameLinks =
    linksOf(out).length === linksOf(before).length &&
    linksOf(out).every((l, i) => l === linksOf(before)[i]);
  if (
    !allowClear.includes("link_summary") &&
    sameLinks &&
    !out.background.link_summary &&
    before.background.link_summary
  ) {
    out.background = { ...out.background, link_summary: before.background.link_summary };
  }
  if (
    !allowClear.includes("unreadable_links") &&
    sameLinks &&
    out.background.unreadable_links.length === 0 &&
    before.background.unreadable_links.length > 0
  ) {
    out.background = {
      ...out.background,
      unreadable_links: [...before.background.unreadable_links],
    };
  }
  // CR-17: the video generation results (video_notes / unreadable_videos
  // / video_processed_urls) are managed by video_transcript write-backs,
  // like link_summary: a payload that leaves them empty keeps the stored
  // values, so a rename-only edit can never wipe the transcript findings.
  // (The edit form carries them through from the stored profile anyway.)
  // video_notes_source is server-managed exactly like
  // greeting_source (M-2): the payload's declared source is ignored.
  if (
    !allowClear.includes("video_notes") &&
    !(out.background.video_notes ?? "").trim() &&
    before.background.video_notes
  ) {
    out.background = {
      ...out.background,
      video_notes: before.background.video_notes,
      video_notes_source: before.background.video_notes_source,
    };
  } else if (!(out.background.video_notes ?? "").trim()) {
    out.background = {
      ...out.background,
      video_notes: null,
      video_notes_source: null,
    };
  } else if (out.background.video_notes !== before.background.video_notes) {
    out.background = { ...out.background, video_notes_source: "manual" };
  } else {
    out.background = {
      ...out.background,
      video_notes_source: before.background.video_notes_source,
    };
  }
  if (
    out.background.unreadable_videos.length === 0 &&
    before.background.unreadable_videos.length > 0
  ) {
    out.background = {
      ...out.background,
      unreadable_videos: [...before.background.unreadable_videos],
    };
  }
  if (
    out.background.video_processed_urls.length === 0 &&
    before.background.video_processed_urls.length > 0
  ) {
    out.background = {
      ...out.background,
      video_processed_urls: [...before.background.video_processed_urls],
    };
  }
  if (!allowClear.includes("avatar_memory") && !out.avatar_memory && before.avatar_memory) {
    // Only preserve when the caller did not touch the field at all is
    // indistinguishable from an intentional clear at this layer; the UI's
    // explicit reset passes allowClear, and agent-side scratch payloads
    // (the D-02 accident shape) send "" — preserving is the safer default
    // for a memory field. Intentional clears use allowClear.
    out.avatar_memory = before.avatar_memory;
  }
  if (!out.candidate_id && before.candidate_id) {
    out.candidate_id = before.candidate_id;
  }
  // The in-app generation preview is server-managed (see the schema
  // note): a form/stub payload never creates, moves, or clears it, so
  // an edit save cannot wipe a generating/ready preview.
  out.image_preview = before.image_preview ?? null;
  // Likewise the representative image's generation-elements snapshot:
  // only generation registration / image replacement writes it.
  out.representative_image_elements =
    before.representative_image_elements ?? null;
  // CR-24: chara_chat_synced_at is written only by chara_chat_sync
  // write-backs (completeGenerationRequest) — a form or stub payload
  // never changes it, so the stored value always wins here.
  out.chara_chat_synced_at = before.chara_chat_synced_at;
  // CR-24: the 「キャラチャットに反映する」 preference survives payloads
  // that leave it unset (null — e.g. an agent-side rename-only stub
  // whose data carries only schema defaults). updateProfile's explicit
  // sync_to_chara_chat argument is applied AFTER this merge and wins.
  if (out.chara_chat_sync === null && before.chara_chat_sync !== null) {
    out.chara_chat_sync = before.chara_chat_sync;
  }
  // F-3: the avatar_memory revision is server-managed (it advances
  // only in generation write-backs) — a form or stub payload never
  // moves it, so the stored value always wins here. updateProfile's
  // stale-form check compares the request's own revision argument
  // against `before`, not this field.
  out.avatar_memory_revision = before.avatar_memory_revision ?? 0;
  // F-6: the deletion records are likewise server-managed here — the
  // stored records are the starting point, and updateProfile's
  // tombstone bookkeeping (record additions for content this save
  // removed, releases for content manually re-entered) runs on top of
  // them after this merge. A payload can never wipe or rewrite them.
  // Auto-generation stale flags are server-managed (set/cleared by the
  // save and queue paths) — a form or stub payload never moves them.
  out.auto_generation_stale = { ...before.auto_generation_stale };
  out.deletion_records = {
    catchphrases: [...(before.deletion_records?.catchphrases ?? [])],
    flavor_labels: [...(before.deletion_records?.flavor_labels ?? [])],
    flavor_examples: Object.fromEntries(
      Object.entries(before.deletion_records?.flavor_examples ?? {}).map(
        ([label, lines]) => [label, [...lines]],
      ),
    ),
  };
  // CR-28: the merged images list is the current truth — the generation
  // reference (image_base.image_ref) follows its effective primary
  // entry, so a payload carrying a stale image_ref (e.g. the edit
  // form's load-time value for an image the user has since deleted)
  // can never re-poison the record. Skipped only when the caller
  // explicitly manages the whole base via allow_clear "image_base".
  if (!allowClear.includes("image_base")) {
    syncImageBaseRef(out, true);
  }
  return out;
}

const profileImageOutSchema = imageEntrySchema.extend({
  url: z.string().nullable().default(null),
  // CR-25: URL of the server-generated thumbnail (WebP, max 768px)
  // for this image when it is the profile's primary image; null for
  // non-primary images and whenever thumbnail generation failed
  // (displays then fall back to `url`, the full-size original).
  thumb_url: z.string().nullable().default(null),
});

// CR-30/CR-31 (rebuilt): the image entry form used ONLY by
// exportAllProfiles — the primary blob-stored image's entry additionally
// carries thumb_base64 (the handover variant's base64; the field is
// omitted entirely when no variant fits the caps or the primary is
// not an upload). getProfile / listProfiles / exportProfile keep the
// plain form above and never carry thumb_base64.
const exportAllImageOutSchema = profileImageOutSchema.extend({
  thumb_base64: z.string().optional(),
});

const profileOutSchema = z.object({
  format: z.literal("avatar-profile"),
  format_version: z.literal("1.0"),
  id: z.string(),
  name: z.string(),
  summary: z.string(),
  greeting: z.string(),
  greeting_source: fieldSourceSchema,
  character_relations: z.array(characterRelationSchema).max(CHARACTER_RELATIONS_LIMIT),
  preparation: preparationSchema,
  preparation_errors: preparationErrorsSchema,
  background: profileDataSchema.shape.background,
  images: z.array(profileImageOutSchema),
  image_base: profileDataSchema.shape.image_base,
  call_user_as: z.string().nullable(),
  speech: profileDataSchema.shape.speech,
  flavor: profileDataSchema.shape.flavor,
  theme_color: z.string(),
  theme_color_source: themeColorSourceSchema,
  avatar_memory: z.string(),
  // F-3: the avatar_memory revision the edit form holds and sends
  // back with its save (see updateProfile).
  avatar_memory_revision: z.number(),
  // F-6: the deletion records (tombstones) for removed auto content.
  deletion_records: profileDataSchema.shape.deletion_records,
  switch_settings: profileDataSchema.shape.switch_settings,
  origin: profileDataSchema.shape.origin,
  candidate_id: z.string().nullable(),
  // In-app generation preview (detail reads only; the light list form
  // always carries null so an unadopted preview never reaches cards).
  image_preview: z
    .object({
      status: z.enum(["generating", "ready", "failed"]),
      url: z.string().nullable(),
      error: z.string().nullable(),
      updated_at: z.string(),
      // Element specification this generation was started from, so
      // the UI can warn when the elements were edited afterwards and
      // the preview no longer matches them (null for legacy previews).
      elements: elementsObjectSchema.nullable(),
    })
    .nullable(),
  // Element specification the representative image was generated
  // from (null when it did not come from element generation). The
  // edit screen warns when the saved elements differ from it:
  // saving / switching never regenerates the image.
  representative_image_elements: elementsObjectSchema.nullable(),
  // CR-24: the stored 「キャラチャットに反映する」 preference (null =
  // never chosen) and the last completed reflection time (null = never).
  chara_chat_sync: z.boolean().nullable(),
  chara_chat_synced_at: z.string().nullable(),
  // Categories assigned to this profile, in the shared JSON form:
  // name paths of the directly assigned (deepest) categories only,
  // e.g. [["ゲーム","任天堂","シリーズ名"]]. The category tree itself is
  // not carried; paths fully determine it on import.
  categories: z.array(z.array(z.string())),
  // The local ids behind `categories`, for this app's own assignment
  // UI (checkbox state). Ids are app-local and are NOT part of the
  // exported file form (exportProfile writes only the name paths).
  category_ids: z.array(z.string()),
  favorite: z.boolean(),
  is_active: z.boolean(),
  is_default: z.boolean(),
  // CR-03: open (pending/processing) requests targeting this profile, so
  // the list and detail can show a clear 反映待ち badge.
  pending_switch_count: z.number(),
  pending_apply_count: z.number(),
  // Auto-generation state for the create/edit screens: which inputs
  // changed since the last queued generation (未生成の変更), and which
  // auto-generation kinds currently have an open (pending/processing)
  // request. A preparation item deriving as "pending" with NO open
  // request of its kind means 未生成 (the 「自動生成」 button has not
  // been pressed yet), not 準備中 — saving no longer queues generation.
  auto_generation_stale: autoGenerationStaleSchema,
  open_auto_generation_kinds: z.array(
    z.enum(AUTO_GEN_KINDS),
  ),
  created_at: z.string(),
  updated_at: z.string(),
  last_used_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
});

// exportAllProfiles' profile body: identical to profileOutSchema
// except the images carry the optional handover thumb_base64
// (CR-30/CR-31, rebuilt — see exportAllImageOutSchema).
const exportAllProfileOutSchema = profileOutSchema.extend({
  images: z.array(exportAllImageOutSchema),
});

type ProfileRow = typeof schema.profiles.$inferSelect;

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function parseData(raw: string): ProfileData {
  try {
    const parsed = profileDataSchema.parse(JSON.parse(raw));
    // Re-derive preparation for legacy rows that had no preparation /
    // greeting, and recover an images list lost to D-02 from image_ref.
    // CR-28: also repair a dangling generation reference (image_ref
    // still pointing at an image that is no longer in the images list).
    const recovered = recoverImages(parsed);
    syncImageBaseRef(recovered, false);
    return withPreparation(recovered);
  } catch (error) {
    // N-1: never fail silently — the fallback below would otherwise
    // present an empty profile with no trace of why. (The schema
    // sanitizers keep malformed character_relations / elements from
    // ever reaching this path.)
    console.error(
      "profile data parse failed; falling back to an empty profile:",
      error instanceof Error ? error.message.slice(0, 2000) : String(error),
    );
    const fallback = profileDataSchema.parse({
      summary: "",
      greeting: "",
      preparation: { image: "none", link_summary: "none", greeting: "pending", video: "none", status: "preparing" },
      background: { text: "", links: [], link_summary: null, unreadable_links: [], video_urls: [], video_notes: null, unreadable_videos: [], video_processed_urls: [] },
      images: [],
      image_base: { type: "none", image_ref: null, elements: {} },
      call_user_as: null,
      speech: { style: null, tuning: {} },
      flavor: { level: 3, traits: [] },
      avatar_memory: "",
      switch_settings: { pass_conversation_summary: false },
      origin: { type: "app", chat_link: null },
      candidate_id: null,
    });
    return withPreparation(fallback);
  }
}

// ---------------------------------------------------------------------------
// CR-25: thumbnails for the profile list (一覧の軽量化)
// ---------------------------------------------------------------------------
//
// The list used to hand every profile's FULL-SIZE primary image to the
// browser (plus every other stored image's URL, and the full profile
// body), so opening the list downloaded megabytes of originals just to
// render 96px cards. Now:
// - each profile's primary image gets a server-generated thumbnail
//   (WebP, longest side <= THUMB_MAX_SIZE px) produced host-side by the
//   privileged makeThumbnail handler and stored as a blob under
//   thumbs/<hash>.webp; displays in the list / focus / tiles use
//   thumb_url and fall back to the original url when no thumbnail
//   exists. Thumbnails are PRE-GENERATED when a profile is created,
//   updated, switched to, or gains an image (upload / URL / primary
//   change / generation write-back) — see pregeneratePrimaryThumb —
//   and cached under a hash of the source (blob key or external URL),
//   so a replaced image gets a fresh thumbnail key automatically.
//   The lazy generation on read in toProfileOut remains only as a
//   safety net for profiles created before thumbnails existed.
// - listProfiles uses the LIGHT form of toProfileOut: only the primary
//   image entry is returned (not all <=30), the long background text /
//   link summary are truncated to what the cards and focus overview
//   actually show, avatar_memory / video_notes (never displayed in the
//   list) are emptied, and the pending-request counts come from two
//   batched queries instead of two queries per profile.
// Detail reads (getProfile) keep the full form; only their primary
// image carries a thumb_url (the detail image grid keeps originals).

const THUMB_MAX_SIZE = 768;

// Two independent 32-bit hashes (FNV-1a + djb2) over the source id —
// a deterministic, content-addressed cache key component shared by
// the display thumbnails (thumbs/) and the handover variants
// (handover/) below.
function contentHash16(sourceId: string): string {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let i = 0; i < sourceId.length; i++) {
    const c = sourceId.charCodeAt(i);
    fnv = Math.imul(fnv ^ c, 0x01000193);
    djb = (Math.imul(djb, 33) + c) | 0;
  }
  const h = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `${h(fnv)}${h(djb)}`;
}

function thumbKeyFor(sourceId: string): string {
  return `thumbs/${contentHash16(sourceId)}.webp`;
}

// CR-30/CR-31 (rebuilt on v1.9): handover variant for the chara-chat
// image handover. exportAllProfiles — and ONLY exportAllProfiles —
// attaches `thumb_base64` to a profile's primary image entry when
// that entry is a blob-stored image (is_primary + source "upload" or "generated").
// The value is the base64 of a DEDICATED variant image (never the
// display thumbnail, never the original): WebP, longest side
// <= HANDOVER_MAX_SIZE px, decoded size <= HANDOVER_MAX_BYTES, base64
// length <= HANDOVER_MAX_BASE64_CHARS — all three caps are hard
// requirements of the receiving side, so a variant that cannot be
// made to fit is simply not attached (the field is omitted).
// Variants are generated host-side by the privileged
// makeHandoverVariant handler (the action worker cannot read blob
// bytes) and stored content-addressed under handover/<hash>.webp,
// keyed by the source blob key exactly like thumbs/. They are
// pre-generated alongside the display thumbnail (see
// pregeneratePrimaryThumb) and generated on demand inside
// exportAllProfiles as a safety net.
const HANDOVER_MAX_SIZE = 512;
const HANDOVER_MAX_BYTES = 15_000;
const HANDOVER_MAX_BASE64_CHARS = 20_000;

function handoverKeyFor(sourceId: string): string {
  return `handover/${contentHash16(sourceId)}.webp`;
}

// Failure marker for a source that can never yield a handover
// variant: when makeHandoverVariant fails for a DETERMINISTIC reason
// (see the set below), ensureHandoverBase64 stores the reason string
// under this key, and later calls check for the marker first and skip
// the privileged call entirely instead of re-trying the same encode.
function handoverNoneKeyFor(sourceId: string): string {
  return `handover/${contentHash16(sourceId)}.none`;
}

// The makeHandoverVariant reasons that are deterministic for a given
// source blob — retrying can never succeed:
//   "no encoding fits within the handover limits"
//     — no size/quality combination fits the caps.
//   "gif has no handover variant"
//     — the format is never converted (same rule as thumbnails).
//   "source too large"
//     — the source exceeds the host-side read cap.
//   "source image cannot be decoded"
//     — the bytes do not decode as a supported image.
// I/O-flavoured reasons ("blob object not found") and unexpected host
// errors are deliberately NOT in this set: those may heal, so they
// are never remembered.
const HANDOVER_DETERMINISTIC_FAILURES: ReadonlySet<string> = new Set([
  "no encoding fits within the handover limits",
  "gif has no handover variant",
  "source too large",
  "source image cannot be decoded",
]);

type ImageEntry = z.infer<typeof imageEntrySchema>;

// Append an image entry to the profile's image list. When the new
// entry becomes the primary image, every existing entry's is_primary
// is cleared first; the appended entry's is_primary is makePrimary.
// (image_base bookkeeping stays with the caller: which value becomes
// image_ref differs per call site.)
function appendImage(
  data: ProfileData,
  entry: Omit<ImageEntry, "is_primary"> & { is_primary?: boolean },
  makePrimary: boolean,
): void {
  data.images = [
    ...data.images.map((img) => ({
      ...img,
      is_primary: makePrimary ? false : img.is_primary,
    })),
    { ...entry, is_primary: makePrimary },
  ];
}

// The profile's effective primary image entry: the entry flagged
// is_primary, else the entry the image_base ref points at (matched by
// blob_key or file). Undefined when neither exists.
function findPrimaryImageEntry(
  data: Pick<ProfileData, "images" | "image_base">,
): ImageEntry | undefined {
  const ref = data.image_base.image_ref;
  return (
    data.images.find((i) => i.is_primary) ??
    (ref
      ? data.images.find((i) => i.blob_key === ref || i.file === ref)
      : undefined)
  );
}

// Whether the profile currently SHOWS a representative image: a
// displayable effective primary entry (blob-stored, or an http(s)
// file), or a renderable image_ref URL. Used where "first image"
// matters: an added upload / URL image becomes primary only when no
// representative exists yet (adding alone never replaces one), and
// a failed generation marks the image preparation item failed only
// when there is no representative to fall back on.
function hasRepresentativeImage(
  data: Pick<ProfileData, "images" | "image_base">,
): boolean {
  const primary = findPrimaryImageEntry(data);
  if (primary && (primary.blob_key || /^https?:\/\//.test(primary.file)))
    return true;
  const ref = data.image_base.image_ref;
  return !!ref && /^https?:\/\//.test(ref);
}

// An image entry whose bytes live in this app's blob storage: a user
// upload, or a generated image registered by a generation write-back
// (source "generated"). Both behave identically for thumbnails and
// the chara-chat handover variant; only the recorded origin differs.
function isStoredBlobSource(source: string): boolean {
  return source === "upload" || source === "generated";
}

// 画像登録の必須化: a generated image only reaches the list card /
// grid / detail when it is REGISTERED on the profile (an images entry
// flagged is_primary). Setting the avatar chat-side, or writing back a
// bare file path / candidate id, leaves the profile with no displayable
// image — the card stays blank, and a regeneration write-back that is
// merely appended behind the existing primary leaves the card showing
// the OLD image. These notes ride on every image_generation payload,
// every profile_apply payload, and every switch-request output (added
// server-side, so client-built payloads and already-queued requests
// carry them too), and completeGenerationRequest enforces them: a
// completed image_generation write-back with no registrable image is
// recorded as a failure instead of marking the image item done.
const IMAGE_REGISTRATION_NOTE =
  "画像登録について（必須）：生成した画像は、完了を書き戻す前に必ずこのプロファイルへ登録してください。手順は次のどちらかです。(1) uploadImage アクション（profile_id はこのリクエストの profile_id、make_primary: true）で生成画像を登録し、その blob_key（と file）を completeGenerationRequest の result に含める。(2) result に data_base64 と mime_type（image/png / image/jpeg / image/webp）を含める（result の上限に収まる小さい画像のみ。大きな画像は (1) の uploadImage 経路を使ってください）。登録された画像は既存画像の有無にかかわらず代表画像になり、一覧カードに表示されます。画像を登録せずに完了を書き戻すと失敗として記録され、カードにも表示されません。ファイルパスや候補IDだけの書き戻しでは登録になりません。";
const SWITCH_IMAGE_REGISTRATION_NOTE =
  "画像登録について：外見の特徴などで画像を生成して切り替えた／反映した場合は、その生成画像を必ずこのプロファイルへも登録してください（uploadImage アクションで profile_id にこのプロファイルを指定し make_primary: true で登録する。profile_apply の書き戻し result に data_base64 + mime_type、または登録済みの blob_key / url を含める形でも登録されます）。アバターとしてセットしただけではプロファイルに画像が残らず、一覧カードに画像が表示されません。登録すると代表画像になりカードに表示されます。";
const IMAGE_WRITEBACK_MISSING_REASON =
  "書き戻しに画像が含まれていませんでした";

// Attach the registration instruction to a payload object: always as
// its own image_registration_note field, and appended to the free-text
// note (when the payload carries one) so a reader that only follows
// `note` still sees it. Idempotent — a payload that already states it
// is left alone.
function withImageRegistrationNote(
  obj: Record<string, unknown>,
  note: string,
): Record<string, unknown> {
  obj.image_registration_note = note;
  if (typeof obj.note === "string") {
    if (!obj.note.includes("画像登録について"))
      obj.note = obj.note ? `${obj.note} ${note}` : note;
  } else if (obj.note === undefined) {
    obj.note = note;
  }
  return obj;
}

// The same attachment for a stored payload string (read-time repair
// for requests queued before the note existed). A payload that
// already carries the instruction is returned untouched.
function ensurePayloadImageRegistrationNote(
  payload: string,
  kind: string,
): string {
  if (kind !== "image_generation" && kind !== "profile_apply")
    return payload;
  if (payload.includes("画像登録について")) return payload;
  const obj = parsePayloadObject(payload);
  withImageRegistrationNote(
    obj,
    kind === "image_generation"
      ? IMAGE_REGISTRATION_NOTE
      : SWITCH_IMAGE_REGISTRATION_NOTE,
  );
  return JSON.stringify(obj);
}

// Sniff the image type from magic bytes — a data_base64 write-back is
// only trusted as an image when the bytes actually look like one (or
// carry a plausible declared mime type; see registerGeneratedImage).
function sniffImageMime(bytes: Buffer): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  if (
    bytes.length >= 6 &&
    (bytes.toString("ascii", 0, 6) === "GIF87a" ||
      bytes.toString("ascii", 0, 6) === "GIF89a")
  )
    return "image/gif";
  return null;
}

type GeneratedImageRegistration =
  | { ok: true; entry: ImageEntry; via: string }
  | { ok: false };

// Decode a data_base64 image write-back: strict base64 shape, MIME
// sniffed from the bytes (falling back to a declared type from the
// allow-list), non-empty and at most 10MB. Null when any check fails.
function decodeImageBase64(
  raw: string,
  declaredMime: string | null | undefined,
): { bytes: Buffer; mime: string } | null {
  const compact = raw.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1)
    return null;
  const bytes = Buffer.from(compact, "base64");
  const declared =
    declaredMime &&
    ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
      declaredMime,
    )
      ? declaredMime
      : null;
  const mime = sniffImageMime(bytes) ?? declared;
  if (!mime || bytes.length === 0 || bytes.length > 10 * 1024 * 1024)
    return null;
  return { bytes, mime };
}

// Register the image a generation write-back carries onto the profile
// and make it THE primary image, whatever was primary before (the old
// images stay in the list). Accepted shapes, in priority order:
//   1. data_base64 (+ mime_type) — stored as an owned blob here;
//   2. blob_key of an already-stored blob (the uploadImage-first
//      route; an entry already on the profile is simply promoted);
//   3. url / an http(s) file — registered as a URL image;
//   4. file / image_ref matching an existing displayable entry (the
//      already-registered confirmation).
// A bare chat-side file path matches none of these: it is not
// displayable, so it does not count as registration. On success the
// candidate_id (which referred to the old representative) is cleared,
// image_base becomes type "image" with image_ref synced to the new
// primary, and the image preparation item is done. Returns ok:false
// when the write-back carries no registrable image at all.
async function registerGeneratedImage(
  ctx: Ctx,
  profileId: string,
  data: ProfileData,
  parsed: Record<string, unknown>,
): Promise<GeneratedImageRegistration> {
  const asObj = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  const nested =
    asObj(parsed.image) ??
    (Array.isArray(parsed.images) ? asObj(parsed.images[0]) : null);
  const pick = (...keys: string[]): string | null => {
    for (const src of [parsed, nested]) {
      if (!src) continue;
      for (const key of keys) {
        const v = src[key];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
    }
    return null;
  };
  let dataBase64 = pick("data_base64", "image_base64", "base64");
  let mimeType = pick("mime_type", "mime", "content_type");
  const blobKey = pick("blob_key", "blobKey");
  const file = pick("file");
  let url = pick("url", "image_url", "file_url");
  const baseObj = asObj(parsed.image_base);
  const imageRef =
    pick("image_ref") ??
    (baseObj && typeof baseObj.image_ref === "string" && baseObj.image_ref.trim()
      ? baseObj.image_ref.trim()
      : null);
  // A data: URI in any of the image fields is a data_base64 payload.
  for (const candidate of [dataBase64, url, file]) {
    if (candidate && candidate.startsWith("data:")) {
      const m = candidate.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
      if (m && m[3]) {
        if (!dataBase64 || dataBase64 === candidate) dataBase64 = m[3];
        if (!mimeType && m[1]) mimeType = m[1];
      }
      if (url === candidate) url = null;
      break;
    }
  }

  // 切り抜き範囲: registering a generated image as the new
  // representative resets the crop chosen for the previous one.
  // Re-confirming the SAME entry keeps it, and a first image
  // (create-screen adopted draft) has no previous crop to reset.
  const previousPrimaryId = findPrimaryImageEntry(data)?.id ?? null;
  const finish = async (
    entryId: string,
    via: string,
  ): Promise<GeneratedImageRegistration> => {
    if (previousPrimaryId && previousPrimaryId !== entryId) {
      await deleteImageCropSetting(ctx, profileId);
    }
    // F-7: the representative image changed (or was re-confirmed), so a
    // stored candidate_id no longer refers to it.
    data.candidate_id = null;
    data.image_base = { ...data.image_base, type: "image" };
    // The new representative image was generated from the element
    // specification as it stands now; callers that know the exact
    // generation-time snapshot (in-app preview / create-screen draft)
    // overwrite this with that snapshot after registering.
    data.representative_image_elements = { ...data.image_base.elements };
    syncImageBaseRef(data, true);
    data.preparation = { ...data.preparation, image: "done" };
    data.preparation_errors = { ...data.preparation_errors, image: null };
    const entry = data.images.find((i) => i.id === entryId);
    return entry ? { ok: true, entry, via } : { ok: false };
  };
  const promoteExisting = (
    entry: ImageEntry,
    via: string,
  ): Promise<GeneratedImageRegistration> => {
    // The write-back confirms this entry as the generated image, so
    // its recorded origin becomes "generated" even when it was first
    // registered through uploadImage (source "upload") or as a URL.
    data.images = data.images.map((img) => ({
      ...img,
      is_primary: img.id === entry.id,
      ...(img.id === entry.id ? { source: "generated" } : {}),
    }));
    return finish(entry.id, via);
  };
  const appendNew = (
    entry: Omit<ImageEntry, "is_primary">,
    via: string,
  ): Promise<GeneratedImageRegistration> => {
    // images is schema-capped at 30 — make room by dropping the oldest
    // non-primary entries instead of letting the stored JSON outgrow
    // the schema (which would break every later read of the profile).
    while (data.images.length >= 30) {
      const idx = data.images.findIndex((i) => !i.is_primary);
      data.images.splice(idx >= 0 ? idx : 0, 1);
    }
    appendImage(data, entry, true);
    return finish(entry.id, via);
  };
  const displayable = (img: ImageEntry): boolean =>
    !!img.blob_key || /^https?:\/\//.test(img.file);

  // 1. data_base64: store the bytes as an owned blob, like uploadImage.
  if (dataBase64) {
    const decoded = decodeImageBase64(dataBase64, mimeType);
    if (decoded) {
      const key = `avatars/${profileId}/${newId("img")}`;
      await ctx.blobs.put(key, decoded.bytes, { contentType: decoded.mime });
      return appendNew(
        { id: newId("im"), file: key, blob_key: key, source: "generated" },
        "data_base64",
      );
    }
  }

  // 2. blob_key (or an avatars/ file reference): the uploadImage-first
  // route. An entry already on the profile is promoted in place; a
  // stored blob with no entry yet gets one. A dangling key whose blob
  // does not exist registers nothing.
  const blobCandidate =
    blobKey ?? (file && file.startsWith("avatars/") ? file : null);
  if (blobCandidate) {
    const existing = data.images.find((i) => i.blob_key === blobCandidate);
    if (existing) return promoteExisting(existing, "blob_key");
    let stored = false;
    try {
      stored = !!(await ctx.blobs.head(blobCandidate));
    } catch {
      stored = false;
    }
    if (stored) {
      return appendNew(
        {
          id: newId("im"),
          file: blobCandidate,
          blob_key: blobCandidate,
          source: "generated",
        },
        "blob_key",
      );
    }
  }

  // 3. url / http(s) file / http(s) image_ref: a URL image.
  const urlCandidate =
    url ??
    (file && /^https?:\/\//.test(file) ? file : null) ??
    (imageRef && /^https?:\/\//.test(imageRef) ? imageRef : null);
  if (urlCandidate && urlCandidate.length <= 2000) {
    let valid = false;
    try {
      const u = new URL(urlCandidate);
      valid = u.protocol === "http:" || u.protocol === "https:";
    } catch {
      valid = false;
    }
    if (valid) {
      const existing = data.images.find(
        (i) => i.file === urlCandidate && displayable(i),
      );
      if (existing) return promoteExisting(existing, "url");
      return appendNew(
        { id: newId("im"), file: urlCandidate, blob_key: null, source: "generated" },
        "url",
      );
    }
  }

  // 4. Already-registered confirmation: file / image_ref naming an
  // existing displayable entry (e.g. uploadImage already registered
  // it and the write-back just points at it).
  for (const ref of [file, imageRef]) {
    if (!ref) continue;
    const existing = data.images.find(
      (i) => (i.file === ref || i.blob_key === ref) && displayable(i),
    );
    if (existing) return promoteExisting(existing, "existing");
  }

  return { ok: false };
}

// The result JSON stored on the request after a data_base64
// registration: the image bytes themselves are dropped (they now live
// in blob storage) and replaced by the registered entry's identity, so
// request lists never carry the payload back to the client.
function sanitizedImageResult(
  parsed: Record<string, unknown>,
  entry: ImageEntry,
): string {
  const out: Record<string, unknown> = { ...parsed };
  for (const key of ["data_base64", "image_base64", "base64"]) delete out[key];
  const nested = out.image;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const img: Record<string, unknown> = {
      ...(nested as Record<string, unknown>),
    };
    for (const key of ["data_base64", "image_base64", "base64"])
      delete img[key];
    out.image = img;
  }
  out.image_id = entry.id;
  out.file = entry.file;
  out.blob_key = entry.blob_key;
  out.source = entry.source;
  return JSON.stringify(out);
}

// CR-28: the reference image handed to the chat side for generation is
// ALWAYS resolved from the profile's current primary image — never from
// a free-floating image_ref value. Uploaded images travel with `url`
// (the serving URL this app itself uses to display the image), because
// the bare blob_key is an internal storage key the chat side cannot
// open; URL images travel with the URL itself. The note pins the
// contract: no silent substitution of any other image found in the
// profile — when the reference cannot be obtained, the chat side fails
// the request visibly instead.
const REFERENCE_IMAGE_NOTE =
  "参照画像について：アバター生成・作成の参照画像は reference_image（現在の代表画像）だけです。source が upload または generated の場合は url（このアプリが画像表示に使う配信URL）を開いて実物を取得してください（blob_key はアプリ内部の保存キーで、そのままでは開けません）。プロファイル内に残っている他のURLや、現在の代表画像と一致しない image_ref の値を参照画像の代わりに使わないでください。reference_image を取得できない場合は、別の画像で代用せず、書き戻しで failed にして「参照画像を取得できなかった」旨を理由に明記してください。";

type ReferenceImage = {
  id: string | null;
  source: string;
  file: string | null;
  blob_key: string | null;
  url: string | null;
};

// Resolves the generation reference for a profile: the effective
// primary image entry when the profile has images (ref_value = its
// blob_key ?? file, matching the synced image_base.image_ref), else the
// standalone image_ref record when there are no images (a URL, an owned
// blob key, or a chat-side file reference), else null.
async function buildReferenceImage(
  ctx: Ctx,
  data: ProfileData,
): Promise<{ ref_value: string | null; reference: ReferenceImage | null }> {
  const primary = findPrimaryImageEntry(data) ?? data.images[0] ?? null;
  if (primary) {
    let url: string | null = null;
    if (primary.blob_key) {
      // F-9: same re-attachment as the profile reads — when the
      // primary's blob is gone (e.g. a history-restored entry whose
      // image was deleted afterwards), the surviving thumbnail's
      // serving URL is handed over instead of null, so the switch /
      // generation payload never carries an unopenable reference
      // without the chat side being able to open anything.
      url = await resolveEntryUrl(ctx, primary);
    } else if (/^https?:\/\//.test(primary.file)) {
      url = primary.file;
    }
    return {
      ref_value: primary.blob_key ?? primary.file,
      reference: {
        id: primary.id,
        source: primary.source,
        file: primary.file,
        blob_key: primary.blob_key,
        url,
      },
    };
  }
  const ref = data.image_base.image_ref;
  if (ref) {
    let url: string | null = null;
    if (/^https?:\/\//.test(ref)) {
      url = ref;
    } else if (ref.startsWith("avatars/")) {
      try {
        url = await ctx.blobs.getUrl(ref);
      } catch {
        url = null;
      }
    }
    return {
      ref_value: ref,
      reference: {
        id: null,
        source: "reference",
        file: ref,
        blob_key: ref.startsWith("avatars/") ? ref : null,
        url,
      },
    };
  }
  return { ref_value: null, reference: null };
}

// Returns the thumbnail URL for one image entry, generating and storing
// the thumbnail first when it does not exist yet. Best-effort: ANY
// failure (no privileged declaration on the calling action, missing
// blob, undecodable image, …) returns null and the display falls back
// to the original image.
async function ensureThumbUrl(
  ctx: Ctx,
  img: Pick<ImageEntry, "blob_key" | "file" | "source">,
  opts?: { force?: boolean },
): Promise<string | null> {
  const blobKey = img.blob_key;
  const sourceUrl =
    !blobKey && /^https?:\/\//.test(img.file) ? img.file : null;
  if (!blobKey && !sourceUrl) return null;
  const key = thumbKeyFor(blobKey ?? (sourceUrl as string));
  try {
    // Thumbnails are content-addressed by the source blob key / URL, so
    // a newly registered image normally gets a fresh thumbnail key and
    // no stale cache can survive. `force` covers the one case where
    // the key does NOT change — the same URL re-registered after the
    // remote image changed — by dropping the cached thumbnail first.
    if (opts?.force) {
      try {
        await ctx.blobs.delete(key);
      } catch {
        // Best-effort: regeneration below overwrites it anyway.
      }
    } else if (await ctx.blobs.head(key)) return await ctx.blobs.getUrl(key);
    const res = await ctx.executePrivileged(privileged.makeThumbnail, {
      space_dir: ctx.spaceDir,
      blob_key: blobKey,
      source_url: sourceUrl,
      max_size: THUMB_MAX_SIZE,
    });
    if (!res.ok || !res.data_base64) return null;
    const bytes = Buffer.from(res.data_base64, "base64");
    if (bytes.length === 0) return null;
    await ctx.blobs.put(key, bytes, {
      contentType: res.content_type ?? "image/webp",
    });
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

// The handover variant of one image entry, as handed over by
// ensureHandoverBase64: the base64 payload plus the totals the host
// computed over the decoded variant bytes (so callers never decode
// or re-hash the whole payload themselves).
type HandoverVariant = {
  base64: string;
  total_sha256: string;
  byte_length: number;
};

// CR-30/CR-31 (rebuilt): returns the handover variant for one image
// entry, generating and storing the variant first when it does not
// exist yet. Only blob-stored images (source "upload"/"generated" with a stored
// blob) have a variant; anything else returns null. The caps are
// re-verified HERE on the exact value about to be handed over — the
// host-reported decoded byte count against the base64 character
// count and both against the caps — and a value that fails is
// dropped (null), never attached; the payload is NOT decoded back
// just to verify it. A deterministic failure (see
// HANDOVER_DETERMINISTIC_FAILURES) is remembered as a marker blob
// under handover/<hash>.none and short-circuits later calls before
// the privileged call. Best-effort like ensureThumbUrl: ANY failure
// returns null and the export simply omits thumb_base64 for that
// profile.
async function ensureHandoverBase64(
  ctx: Ctx,
  img: Pick<ImageEntry, "blob_key" | "file" | "source">,
): Promise<HandoverVariant | null> {
  if (!isStoredBlobSource(img.source) || !img.blob_key) return null;
  const blobKey = img.blob_key;
  const key = handoverKeyFor(blobKey);
  const noneKey = handoverNoneKeyFor(blobKey);
  try {
    // Failure marker: a previous attempt already proved no variant
    // can be made from this source — skip the privileged call.
    if (await ctx.blobs.head(noneKey)) return null;
    const res = await ctx.executePrivileged(privileged.makeHandoverVariant, {
      space_dir: ctx.spaceDir,
      blob_key: blobKey,
      variant_key: key,
      max_size: HANDOVER_MAX_SIZE,
      max_bytes: HANDOVER_MAX_BYTES,
      max_base64_chars: HANDOVER_MAX_BASE64_CHARS,
    });
    if (!res.ok || !res.data_base64) {
      if (
        !res.ok &&
        res.reason !== null &&
        HANDOVER_DETERMINISTIC_FAILURES.has(res.reason)
      ) {
        await ctx.blobs.put(noneKey, Buffer.from(res.reason, "utf8"), {
          contentType: "text/plain",
        });
      }
      return null;
    }
    const byteLength = res.byte_length;
    const totalSha256 = res.total_sha256;
    if (
      byteLength === null ||
      byteLength === 0 ||
      byteLength > HANDOVER_MAX_BYTES ||
      res.data_base64.length > HANDOVER_MAX_BASE64_CHARS ||
      res.data_base64.length !== Math.ceil(byteLength / 3) * 4 ||
      !totalSha256
    ) {
      return null;
    }
    if (!res.already_stored) {
      const bytes = Buffer.from(res.data_base64, "base64");
      await ctx.blobs.put(key, bytes, { contentType: "image/webp" });
    }
    return {
      base64: res.data_base64,
      total_sha256: totalSha256,
      byte_length: byteLength,
    };
  } catch {
    return null;
  }
}

// F-9 (TC-28b): resolve the serving URL for one stored image entry.
// The normal path is the entry's own blob (ctx.blobs.getUrl, the same
// method every other path uses). When the blob itself is gone — the
// classic case is a history restore that revived an entry whose image
// was deleted afterwards (removeImage deletes the blob), leaving
// blob_key set but every read handing out url: null — the entry's
// thumbnail is the surviving copy of that image: thumbnails are
// content-addressed under thumbs/ and are never deleted with the
// original, so its serving URL is re-attached instead. Read-side
// repair only: the stored entry is never modified, and when neither
// blob exists the result stays null exactly as before.
async function resolveEntryUrl(
  ctx: Ctx,
  img: Pick<ImageEntry, "blob_key" | "file" | "source">,
): Promise<string | null> {
  if (img.blob_key) {
    try {
      return await ctx.blobs.getUrl(img.blob_key);
    } catch {
      // Blob gone — fall through to the thumbnail repair below.
    }
    return await ensureThumbUrl(ctx, img);
  }
  return null;
}

// CR-25 (follow-up): pre-generate the primary image's thumbnail at
// profile creation / update / switch time — in particular for images
// specified by URL — so opening the list never has to wait for (or
// pay) generation. Best-effort: ensureThumbUrl never throws, and a
// failure simply leaves the list-time lazy fallback to do it later.
// CR-30/CR-31 (rebuilt): an uploaded primary's handover variant is
// pre-generated here too (see ensureHandoverBase64).
// The stored profile JSON is never touched: the original image URL /
// blob key stays exactly as it was, and the thumbnail lives alongside
// as a separate blob (see the export note in exportProfile).
async function pregeneratePrimaryThumb(
  ctx: Ctx,
  data: ProfileData,
  opts?: { forceThumb?: boolean },
): Promise<void> {
  const ref = data.image_base.image_ref;
  const primary = findPrimaryImageEntry(data);
  if (primary) {
    await ensureThumbUrl(ctx, primary, { force: opts?.forceThumb });
    // CR-30/CR-31 (rebuilt): pre-generate the chara-chat handover
    // variant alongside the display thumbnail, so exportAllProfiles
    // normally finds it ready (its on-demand generation stays as the
    // safety net). Blob-stored primaries only — URL primaries never get
    // a variant. Best-effort: ensureHandoverBase64 never throws.
    // Shortcut: this path discards the return value, so when the
    // variant blob already exists there is nothing to do — skip
    // ensureHandoverBase64 (and its privileged call) entirely. (The
    // export / chunk paths cannot use this shortcut: they need the
    // base64 string itself.)
    if (isStoredBlobSource(primary.source) && primary.blob_key) {
      let variantStored = false;
      try {
        variantStored = !!(await ctx.blobs.head(
          handoverKeyFor(primary.blob_key),
        ));
      } catch {
        variantStored = false;
      }
      if (!variantStored) {
        await ensureHandoverBase64(ctx, primary);
      }
    }
    return;
  }
  if (ref && /^https?:\/\//.test(ref)) {
    await ensureThumbUrl(
      ctx,
      { blob_key: null, file: ref, source: "url" },
      { force: opts?.forceThumb },
    );
  }
}

type PendingCounts = {
  pending_switch_count: number;
  pending_apply_count: number;
  open_auto_generation_kinds: AutoGenKind[];
};

const ZERO_PENDING_COUNTS: PendingCounts = {
  pending_switch_count: 0,
  pending_apply_count: 0,
  open_auto_generation_kinds: [],
};

// S6 (R-4): pending counts for every profile from two batched queries
// — the open (未完了) switch requests and the open profile_apply
// generation requests, each read ONCE — returned as a Map keyed by
// profile id for toProfileOut's `counts` option. Profiles with no open
// requests are absent from the Map; callers fall back to
// ZERO_PENDING_COUNTS, which matches the per-profile counts exactly.
// (R-1: both reads fetch only open rows in SQL — status pending or
// processing; the apply side is additionally narrowed to
// kind = "profile_apply" — and the counting itself keeps the same
// countOpen filter as listProfiles used before.)
async function openCountsByProfile(
  ctx: Ctx,
  profileId?: string,
): Promise<Map<string, PendingCounts>> {
  const db = ctx.db<typeof schema>();
  const swRows = await db
    .select({
      profileId: schema.switchRequests.profileId,
      status: schema.switchRequests.status,
    })
    .from(schema.switchRequests)
    .where(
      profileId
        ? and(
            eq(schema.switchRequests.profileId, profileId),
            openStatusWhere(schema.switchRequests.status),
          )
        : openStatusWhere(schema.switchRequests.status),
    );
  const applyRows = await db
    .select({
      profileId: schema.generationRequests.profileId,
      status: schema.generationRequests.status,
    })
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.kind, "profile_apply"),
        openStatusWhere(schema.generationRequests.status),
        ...(profileId
          ? [eq(schema.generationRequests.profileId, profileId)]
          : []),
      ),
    );
  const autoRowsAll = await db
    .select({
      profileId: schema.generationRequests.profileId,
      kind: schema.generationRequests.kind,
      status: schema.generationRequests.status,
      payload: schema.generationRequests.payload,
    })
    .from(schema.generationRequests)
    .where(
      and(
        inArray(schema.generationRequests.kind, [...AUTO_GEN_KINDS]),
        openStatusWhere(schema.generationRequests.status),
        ...(profileId
          ? [eq(schema.generationRequests.profileId, profileId)]
          : []),
      ),
    );
  // Preview requests are not 生成中 on the profile: nothing applies
  // until the user saves (自動生成プレビュー方式).
  const autoRows = autoRowsAll.filter(
    (r) => !previewPayloadInfo(r.payload).preview,
  );
  const countOpen = (
    rows: { profileId: string | null; status: string }[],
    id: string,
  ) =>
    rows.filter((r) => r.profileId === id && isOpenStatus(r.status)).length;
  const ids = new Set<string>();
  for (const r of swRows) ids.add(r.profileId);
  for (const r of applyRows) if (r.profileId) ids.add(r.profileId);
  for (const r of autoRows) if (r.profileId) ids.add(r.profileId);
  const counts = new Map<string, PendingCounts>();
  for (const id of ids) {
    counts.set(id, {
      pending_switch_count: countOpen(swRows, id),
      pending_apply_count: countOpen(applyRows, id),
      open_auto_generation_kinds: [
        ...new Set(
          autoRows
            .filter((r) => r.profileId === id && isOpenStatus(r.status))
            .map((r) => r.kind),
        ),
      ] as PendingCounts["open_auto_generation_kinds"],
    });
  }
  return counts;
}

// Retroactive image-source correction: images registered by an
// image_generation write-back before source "generated" was recorded
// still carry source "upload" (the uploadImage-first route) or "url".
// The completed request's result names the registered image by
// blob_key / file, so an entry matching one of those refs IS a
// generated image and is reported as source "generated" on read.
// Only completed image_generation results count — a profile_apply
// result's image_ref points at the pre-existing primary, so including
// it would mislabel manual uploads. Entries no completed generation
// result names keep their recorded source (manual uploads stay
// "upload"). Stored data is not rewritten here; a later save through
// the edit form carries the corrected source back into storage.
function generatedImageRefsFromResult(result: string | null): string[] {
  if (!result) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return [];
  }
  const refs: string[] = [];
  const collect = (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return;
    const obj = v as Record<string, unknown>;
    for (const key of ["blob_key", "blobKey", "file"]) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) refs.push(value.trim());
    }
  };
  collect(parsed);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    collect(obj.image);
    if (Array.isArray(obj.images)) for (const img of obj.images) collect(img);
  }
  return refs;
}

// Batched form for list paths: one query for every profile's
// completed image_generation results, grouped by profile id.
async function generatedImageRefsByProfile(
  ctx: Ctx,
  profileIds: string[],
): Promise<Map<string, Set<string>>> {
  const byProfile = new Map<string, Set<string>>();
  if (profileIds.length === 0) return byProfile;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      profileId: schema.generationRequests.profileId,
      result: schema.generationRequests.result,
    })
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.kind, "image_generation"),
        eq(schema.generationRequests.status, "completed"),
        inArray(schema.generationRequests.profileId, profileIds),
      ),
    );
  for (const r of rows) {
    if (!r.profileId) continue;
    const refs = generatedImageRefsFromResult(r.result);
    if (refs.length === 0) continue;
    let set = byProfile.get(r.profileId);
    if (!set) {
      set = new Set<string>();
      byProfile.set(r.profileId, set);
    }
    for (const ref of refs) set.add(ref);
  }
  return byProfile;
}

async function toProfileOut(
  ctx: Ctx,
  row: ProfileRow,
  opts?: {
    // CR-25: light form for listProfiles (see the CR-25 note above).
    light?: boolean;
    // CR-25: precomputed pending counts (listProfiles batches these);
    // when omitted they are queried per profile as before.
    counts?: PendingCounts;
    // Precomputed category assignments (list paths batch these);
    // when omitted they are loaded for this profile alone.
    catInfo?: ProfileCategoryInfo;
    // Precomputed generated-image refs for the retroactive source
    // correction (list paths batch these); when omitted they are
    // queried for this profile alone, and only when it has an image
    // whose recorded source is not already "generated".
    generatedRefs?: Set<string>;
  },
): Promise<z.infer<typeof profileOutSchema>> {
  const data = parseData(row.data);
  // Retroactive source correction (see generatedImageRefsFromResult):
  // an entry named by a completed image_generation result is reported
  // as source "generated" even when it was first registered through
  // uploadImage before that recording existed.
  const generatedRefs =
    opts?.generatedRefs ??
    (data.images.some((img) => img.source !== "generated")
      ? (await generatedImageRefsByProfile(ctx, [row.id])).get(row.id)
      : undefined);
  if (generatedRefs && generatedRefs.size > 0) {
    data.images = data.images.map((img) =>
      img.source !== "generated" &&
      ((img.blob_key !== null && generatedRefs.has(img.blob_key)) ||
        generatedRefs.has(img.file))
        ? { ...img, source: "generated" }
        : img,
    );
  }
  let pending_switch_count: number;
  let pending_apply_count: number;
  let open_auto_generation_kinds: PendingCounts["open_auto_generation_kinds"];
  if (opts?.counts) {
    pending_switch_count = opts.counts.pending_switch_count;
    pending_apply_count = opts.counts.pending_apply_count;
    open_auto_generation_kinds = opts.counts.open_auto_generation_kinds;
  } else {
    const counts =
      (await openCountsByProfile(ctx, row.id)).get(row.id) ??
      ZERO_PENDING_COUNTS;
    pending_switch_count = counts.pending_switch_count;
    pending_apply_count = counts.pending_apply_count;
    open_auto_generation_kinds = counts.open_auto_generation_kinds;
  }
  // The effective primary image, mirroring the client's
  // primaryImageSrc: the entry flagged is_primary, else the entry the
  // image_base ref points at.
  const ref = data.image_base.image_ref;
  const primaryEntry = findPrimaryImageEntry(data);
  const mapImage = async (
    img: ImageEntry,
  ): Promise<z.infer<typeof profileOutSchema>["images"][number]> => {
    // A missing blob (e.g. an image_ref recovered after D-02 whose blob
    // is gone) must not take the whole profile read down with it.
    // F-9: when the blob is gone but the entry's thumbnail survives
    // (history restore of a since-deleted image), the thumbnail's
    // serving URL is re-attached so the entry is openable again.
    const url = await resolveEntryUrl(ctx, img);
    const thumb_url =
      primaryEntry && img.id === primaryEntry.id
        ? await ensureThumbUrl(ctx, img)
        : null;
    return { ...img, url, thumb_url };
  };
  let images: z.infer<typeof profileOutSchema>["images"];
  if (opts?.light) {
    if (primaryEntry) {
      images = [await mapImage(primaryEntry)];
    } else if (ref && /^https?:\/\//.test(ref)) {
      // The primary image is a bare external URL with no images entry:
      // synthesize the entry the client's primaryImageSrc resolves to,
      // so the list can still use a thumbnail for it.
      const synth: ImageEntry = {
        id: "im_primary_ref",
        file: ref,
        blob_key: null,
        is_primary: true,
        source: "url",
      };
      images = [
        { ...synth, url: ref, thumb_url: await ensureThumbUrl(ctx, synth) },
      ];
    } else {
      images = [];
    }
  } else {
    images = await Promise.all(data.images.map(mapImage));
  }
  const catInfo =
    opts?.catInfo ??
    (await categoryInfoForProfiles(ctx, [row.id])).get(row.id) ?? {
      ids: [],
      paths: [],
    };
  // CR-25 light form: truncate/empty the fields the list never shows
  // in full (the focus overview reads at most ~400 chars of background
  // text / link summary; avatar_memory and video_notes are not shown
  // in the list at all). Detail reads keep everything.
  const background = opts?.light
    ? {
        ...data.background,
        text: data.background.text.slice(0, 600),
        link_summary: data.background.link_summary
          ? data.background.link_summary.slice(0, 600)
          : null,
        video_notes: null,
      }
    : data.background;
  return {
    format: "avatar-profile",
    format_version: "1.0",
    id: row.id,
    name: row.name,
    summary: data.summary,
    greeting: data.greeting ?? "",
    greeting_source: data.greeting_source,
    character_relations: opts?.light ? [] : data.character_relations,
    preparation: data.preparation,
    preparation_errors: data.preparation_errors,
    background,
    images,
    image_base: data.image_base,
    call_user_as: data.call_user_as,
    speech: data.speech,
    flavor: data.flavor ?? emptyFlavor,
    theme_color: data.theme_color ?? DEFAULT_THEME_COLOR,
    theme_color_source: data.theme_color_source ?? "default",
    avatar_memory: opts?.light ? "" : data.avatar_memory,
    avatar_memory_revision: data.avatar_memory_revision ?? 0,
    deletion_records: data.deletion_records ?? {
      catchphrases: [],
      flavor_labels: [],
      flavor_examples: {},
    },
    switch_settings: {
      pass_conversation_summary: false,
    },
    origin: data.origin,
    candidate_id: data.candidate_id,
    image_preview:
      !opts?.light && data.image_preview
        ? {
            status: data.image_preview.status,
            url: data.image_preview.blob_key
              ? await ctx.blobs
                  .getUrl(data.image_preview.blob_key)
                  .catch(() => null)
              : null,
            error: data.image_preview.error,
            updated_at: data.image_preview.updated_at,
            elements: data.image_preview.elements ?? null,
          }
        : null,
    representative_image_elements:
      data.representative_image_elements ?? null,
    chara_chat_sync: data.chara_chat_sync ?? null,
    chara_chat_synced_at: data.chara_chat_synced_at ?? null,
    categories: catInfo.paths,
    category_ids: catInfo.ids,
    favorite: row.favorite,
    is_active: row.isActive,
    is_default: row.isDefault,
    pending_switch_count,
    pending_apply_count,
    auto_generation_stale: data.auto_generation_stale,
    open_auto_generation_kinds,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    last_used_at: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    deleted_at: row.deletedAt ? row.deletedAt.toISOString() : null,
  };
}

async function pushHistory(
  ctx: Ctx,
  row: ProfileRow,
  label: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const snapshot = JSON.stringify({
    name: row.name,
    favorite: row.favorite,
    data: parseData(row.data),
  });
  await db.insert(schema.profileHistory).values({
    profileId: row.id,
    snapshot,
    label,
    createdAt: new Date(),
  });
  const versions = await db
    .select({ id: schema.profileHistory.id })
    .from(schema.profileHistory)
    .where(eq(schema.profileHistory.profileId, row.id))
    .orderBy(desc(schema.profileHistory.id));
  // S6 (R-9): prune the overflow in ONE delete instead of one per row.
  const extraIds = versions.slice(20).map((v) => v.id);
  if (extraIds.length > 0) {
    await db
      .delete(schema.profileHistory)
      .where(inArray(schema.profileHistory.id, extraIds));
  }
}

async function getRow(ctx: Ctx, id: string): Promise<ProfileRow> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.profiles)
    .where(eq(schema.profiles.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error("アバターが見つかりません。");
  return row;
}

// Read a profile, mutate its parsed data, and write it back — the
// shared shape of the bookkeeping writes. The per-site differences
// are explicit options, never unified away:
// - skipTrashed: a trashed (or missing) profile is left untouched
//   and null is returned; without it a missing profile throws like
//   getRow, and a trashed one is still written. skipMissing leaves
//   only a missing profile untouched (a trashed one is written).
// - withPrep: write through withPreparation (default); false writes
//   the data exactly as mutated (the B-3 sites keep that behavior).
// - touchUpdatedAt: advance updatedAt (default, to opts.now or the
//   current time); false leaves updatedAt exactly as stored (R-10).
// fn returning false skips the write entirely. Returns the mutated
// data, or null when nothing was written.
async function mutateProfileData(
  ctx: Ctx,
  profileId: string,
  fn: (data: ProfileData, row: ProfileRow) => boolean | void,
  opts: {
    skipTrashed?: boolean;
    skipMissing?: boolean;
    withPrep?: boolean;
    touchUpdatedAt?: boolean;
    now?: Date;
  } = {},
): Promise<ProfileData | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.profiles)
    .where(eq(schema.profiles.id, profileId))
    .limit(1);
  const row = rows[0];
  if (!row) {
    if (opts.skipTrashed || opts.skipMissing) return null;
    throw new Error("アバターが見つかりません。");
  }
  if (opts.skipTrashed && row.deletedAt) return null;
  const data = parseData(row.data);
  if (fn(data, row) === false) return null;
  const out = opts.withPrep === false ? data : withPreparation(data);
  await db
    .update(schema.profiles)
    .set({
      data: JSON.stringify(out),
      ...(opts.touchUpdatedAt === false
        ? {}
        : { updatedAt: opts.now ?? new Date() }),
    })
    .where(eq(schema.profiles.id, profileId));
  return out;
}

// ---------------------------------------------------------------------------
// Categories (same mechanism as the chara-chat app): adjacency list via
// parent_id (null = top level, depth unlimited), no DB foreign keys —
// cycle prevention and ancestor exclusion are enforced here. Profiles
// store only the ids of their directly assigned (deepest) categories;
// the shared JSON form carries categories as name paths
// ([["ゲーム","任天堂","シリーズ名"]]) so ids never leave this app.
// ---------------------------------------------------------------------------

type CategoryRow = typeof schema.categories.$inferSelect;

async function loadCategories(ctx: Ctx): Promise<CategoryRow[]> {
  const db = ctx.db<typeof schema>();
  return await db.select().from(schema.categories);
}

function categoryById(
  cats: CategoryRow[],
): Map<string, CategoryRow> {
  return new Map(cats.map((c) => [c.id, c]));
}

// Ids of every descendant of `id` (excluding `id` itself).
function categoryDescendantIds(cats: CategoryRow[], id: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const c of cats) {
    if (c.parentId) {
      const list = childrenOf.get(c.parentId) ?? [];
      list.push(c.id);
      childrenOf.set(c.parentId, list);
    }
  }
  const out = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    for (const child of childrenOf.get(cur) ?? []) {
      if (!out.has(child)) {
        out.add(child);
        queue.push(child);
      }
    }
  }
  return out;
}

// Ids of every ancestor of `id` (excluding `id` itself), nearest first.
function categoryAncestorIds(cats: CategoryRow[], id: string): string[] {
  const byId = categoryById(cats);
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = byId.get(id)?.parentId ?? null;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
  return out;
}

// The name path of a category, root first: ["ゲーム","任天堂","シリーズ名"].
function categoryNamePath(cats: CategoryRow[], id: string): string[] {
  const byId = categoryById(cats);
  const names: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const row = byId.get(cur);
    if (!row) break;
    names.unshift(row.name);
    cur = row.parentId;
  }
  return names;
}

// Ancestor exclusion: when a set holds both a category and one of its
// descendants, the ancestor is dropped (the descendant wins).
function normalizeCategoryIds(
  cats: CategoryRow[],
  ids: string[],
): string[] {
  const unique = [...new Set(ids)];
  const drop = new Set<string>();
  for (const id of unique) {
    for (const anc of categoryAncestorIds(cats, id)) {
      if (unique.includes(anc)) drop.add(anc);
    }
  }
  return unique.filter((id) => !drop.has(id));
}

type ProfileCategoryInfo = { ids: string[]; paths: string[][] };

// Directly assigned category ids + name paths per profile, batched:
// two queries total regardless of the number of profiles.
async function categoryInfoForProfiles(
  ctx: Ctx,
  profileIds: string[],
): Promise<Map<string, ProfileCategoryInfo>> {
  const out = new Map<string, ProfileCategoryInfo>();
  for (const pid of profileIds) out.set(pid, { ids: [], paths: [] });
  if (profileIds.length === 0) return out;
  const db = ctx.db<typeof schema>();
  const cats = await loadCategories(ctx);
  const links = await db
    .select()
    .from(schema.profileCategories)
    .where(inArray(schema.profileCategories.profileId, profileIds));
  for (const link of links) {
    const info = out.get(link.profileId);
    if (!info) continue;
    info.ids.push(link.categoryId);
    info.paths.push(categoryNamePath(cats, link.categoryId));
  }
  return out;
}

// Replace a profile's assignments with the given ids, normalized
// server-side (unknown ids rejected, ancestor exclusion applied).
async function setProfileCategoryIds(
  ctx: Ctx,
  profileId: string,
  ids: string[],
): Promise<ProfileCategoryInfo> {
  const db = ctx.db<typeof schema>();
  const cats = await loadCategories(ctx);
  const byId = categoryById(cats);
  for (const id of ids) {
    if (!byId.has(id)) throw new Error("存在しないカテゴリが含まれています。");
  }
  const normalized = normalizeCategoryIds(cats, ids);
  await db
    .delete(schema.profileCategories)
    .where(eq(schema.profileCategories.profileId, profileId));
  for (const categoryId of normalized) {
    await db
      .insert(schema.profileCategories)
      .values({ profileId, categoryId });
  }
  return {
    ids: normalized,
    paths: normalized.map((id) => categoryNamePath(cats, id)),
  };
}

// Resolve imported name paths to local category ids: walk each path
// from the root, reusing a same-named category under the same parent
// when one exists and creating the missing levels (including
// intermediate ones) otherwise. The deepest category of each path is
// assigned; ancestor exclusion is applied to the whole set.
async function resolveCategoryPaths(
  ctx: Ctx,
  paths: string[][],
): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const cats = await loadCategories(ctx);
  const assigned: string[] = [];
  for (const path of paths) {
    let parentId: string | null = null;
    let currentId: string | null = null;
    for (const segment of path) {
      const existing = cats.find(
        (c) => c.parentId === parentId && c.name === segment,
      );
      if (existing) {
        currentId = existing.id;
      } else {
        currentId = newId("cat");
        const row: CategoryRow = {
          id: currentId,
          name: segment,
          parentId,
          createdAt: new Date(),
        };
        await db.insert(schema.categories).values(row);
        cats.push(row);
      }
      parentId = currentId;
    }
    if (currentId) assigned.push(currentId);
  }
  return normalizeCategoryIds(cats, assigned);
}

const switchRequestOut = z.object({
  id: z.string(),
  profile_id: z.string(),
  profile_name: z.string(),
  // Whether the target is the default profile (is_default — the
  // seeded 「Muse」 with the Jolly image). The chat side switches to
  // it by clearing the avatar back to the system default
  // (avatar.clear) instead of regenerating from the reference image;
  // default_avatar_note spells that out and is null for every
  // non-default target.
  is_default: z.boolean(),
  default_avatar_note: z.string().nullable(),
  status: z.enum(["pending", "processing", "completed", "failed"]),
  reason: z.string().nullable(),
  phrase: z.string(),
  // CR-07: the target profile's 「私との関係」, carried on the switch
  // request itself so the chat side can read it as the basis for how to
  // treat the user after the switch (distance/attitude, not just the
  // name they are called by). Null when unspecified.
  user_relationship: z.string().nullable(),
  // CR-19: the target profile's 「演じる時期・状況」 (portrayal_focus) and
  // its acting instruction. Both are null when the field is unused —
  // null means NO bias: the chat side acts exactly as before. When set,
  // portrayal_focus_note instructs the chat side to respond in that
  // portrayal/situation after the switch.
  // CR-21: both are ALSO null while the profile's portrayal check state
  // is "failed" (the specification could not be honored by the source
  // material) — a failed bias is inactive and the chat side acts with
  // no bias, exactly like an unused field.
  portrayal_focus: z.string().nullable(),
  portrayal_focus_note: z.string().nullable(),
  // CR-22: the standing address note (呼びかけ・一般的な二人称の使い方),
  // carried on EVERY switch output regardless of the profile's
  // call_user_as / second_person settings — it governs how the chat
  // side addresses the user while acting, not inference.
  address_note: z.string(),
  // CR-08: the target profile's merged flavor setting — the user's
  // level plus the ENABLED traits only (manual-priority merge result).
  // The chat side performs flavor according to this after the switch;
  // disabled traits are excluded.
  // CR-14: each trait carries frequency / effective_frequency /
  // frequency_is_custom (see mergedFlavorView).
  flavor: mergedFlavorSchema,
  // CR-17: what the reference videos' dialogue revealed about the
  // character's tone (background.video_notes), handed over as tone
  // reference material for the conversation after the switch. Null
  // when no video transcript has been processed.
  video_notes: z.string().nullable(),
  // CR-28: the generation reference for the switch, resolved from the
  // target profile's CURRENT primary image — uploads carry an openable
  // `url` (the bare blob_key is an internal storage key). Null when the
  // profile has no image at all. reference_image_note carries the
  // no-substitution contract (never fall back to another image found in
  // the profile; fail visibly when the reference cannot be obtained).
  reference_image: z
    .object({
      id: z.string().nullable(),
      source: z.string(),
      file: z.string().nullable(),
      blob_key: z.string().nullable(),
      url: z.string().nullable(),
    })
    .nullable(),
  reference_image_note: z.string().nullable(),
  // 画像登録の必須化: always present — when the switch generates a new
  // image (element specification etc.), that image must also be
  // registered on the profile (uploadImage, make_primary) or the list
  // card has no image to show.
  image_registration_note: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

type SwitchRow = typeof schema.switchRequests.$inferSelect;

// Carried on switch outputs whose target is the default profile:
// the switch is a return to Muse's system default avatar, not a
// regeneration from the profile's reference image.
const DEFAULT_AVATAR_SWITCH_NOTE =
  "このプロファイルはMuseの既定アバター（名前「Muse」、姿はJolly）です。切替時は avatar.clear でシステム既定に戻してください（代表画像からの作り直しは不要です）。名前・口調・挨拶はこのプロファイルの内容に従ってください。";

function switchPhrase(profileName: string, requestId: string): string {
  return `アバター総合管理で「${profileName}」への切替リクエストを作成しました（リクエストID: ${requestId}）。切替を処理してください。`;
}

// CR-04: profile_apply requests get a canned phrase in the same format as
// switch requests. The user pastes it into chat; that paste is the formal
// trigger for the chat-side agent to apply the update.
function applyPhrase(profileName: string, requestId: string): string {
  return `アバター総合管理で「${profileName}」のプロファイル更新の即時反映リクエストを作成しました（リクエストID: ${requestId}）。反映を処理してください。`;
}

// Image (re)generation requests get a canned phrase in the same format,
// so the detail screen's 「画像を再生成」 button can show it for copying
// right after queueing — the paste is the trigger for the chat side to
// generate from the payload's elements (自由記述 included) and write
// the image back.
function imageGenerationPhrase(profileName: string, requestId: string): string {
  return `アバター総合管理で「${profileName}」の画像生成リクエストを作成しました（リクエストID: ${requestId}）。要素指定から画像を生成して書き戻してください。`;
}

// The switch-request output assembly, shared by toSwitchOutMany's
// batched path: given the request row, the resolved profile name, and
// the parsed profile data (null when the profile is gone), it builds
// exactly the output the former per-row toSwitchOut produced.
function buildSwitchOut(
  row: SwitchRow,
  name: string,
  profData: ProfileData | null,
  reference: ReferenceImage | null = null,
  isDefault = false,
): z.infer<typeof switchRequestOut> {
  const userRelationship = profData
    ? (profData.background.user_relationship ?? null)
    : null;
  // CR-21: a failed bias is inactive — the switch output then reports
  // null/null (no bias), exactly like a profile not using the field.
  const pf = profData ? portrayalEffectiveValue(profData) : null;
  return {
    id: row.id,
    profile_id: row.profileId,
    profile_name: name,
    is_default: isDefault,
    default_avatar_note: isDefault ? DEFAULT_AVATAR_SWITCH_NOTE : null,
    status: row.status,
    reason: row.reason,
    phrase: switchPhrase(name, row.id),
    user_relationship: userRelationship,
    portrayal_focus: pf,
    portrayal_focus_note: pf ? portrayalActingNote(pf) : null,
    // CR-22: always present, for every profile (see ADDRESS_NOTE).
    address_note: ADDRESS_NOTE,
    flavor: profData ? mergedFlavorView(profData) : { level: 3, traits: [] },
    video_notes: profData ? (profData.background.video_notes ?? null) : null,
    // CR-28: resolved by toSwitchOutMany from the profile's current
    // primary image (see buildReferenceImage).
    reference_image: reference,
    reference_image_note: reference ? REFERENCE_IMAGE_NOTE : null,
    image_registration_note: SWITCH_IMAGE_REGISTRATION_NOTE,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

// S6 (R-2): batch form of the former toSwitchOut — resolves every
// referenced profile with ONE inArray query instead of one query per
// request, then assembles each row exactly like toSwitchOut did (a
// profile that no longer exists is named "(削除済み)"). The output
// order is the input rows' order.
async function toSwitchOutMany(
  ctx: Ctx,
  rows: SwitchRow[],
): Promise<z.infer<typeof switchRequestOut>[]> {
  if (rows.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const ids = [...new Set(rows.map((r) => r.profileId))];
  const profs = await db
    .select({
      id: schema.profiles.id,
      name: schema.profiles.name,
      data: schema.profiles.data,
      isDefault: schema.profiles.isDefault,
    })
    .from(schema.profiles)
    .where(inArray(schema.profiles.id, ids));
  const byId = new Map(profs.map((p) => [p.id, p]));
  const parsedById = new Map(
    profs.map((p) => [p.id, parseData(p.data)] as const),
  );
  // CR-28: resolve each profile's generation reference (current
  // primary image, uploads with an openable url) for the switch
  // handover.
  const referenceById = new Map<string, ReferenceImage | null>();
  await Promise.all(
    profs.map(async (p) => {
      const parsed = parsedById.get(p.id);
      const { reference } = parsed
        ? await buildReferenceImage(ctx, parsed)
        : { reference: null };
      referenceById.set(p.id, reference);
    }),
  );
  return rows.map((row) => {
    const prof = byId.get(row.profileId);
    return buildSwitchOut(
      row,
      prof?.name ?? "(削除済み)",
      prof ? (parsedById.get(prof.id) ?? null) : null,
      prof ? (referenceById.get(prof.id) ?? null) : null,
      prof?.isDefault ?? false,
    );
  });
}

const generationRequestOut = z.object({
  id: z.string(),
  profile_id: z.string().nullable(),
  profile_name: z.string().nullable(),
  kind: z.enum(schema.GENERATION_KINDS),
  payload: z.string(),
  status: z.enum(["pending", "processing", "completed", "failed"]),
  result: z.string().nullable(),
  reason: z.string().nullable(),
  // CR-04: canned phrase for profile_apply and image_generation
  // requests (same format as the switch phrase) so the user can paste
  // it into chat as the trigger. Null for other kinds.
  phrase: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

type GenRow = typeof schema.generationRequests.$inferSelect;

// The generation-request output assembly, shared by toGenOutMany's
// batched path: given the request row and the resolved profile name
// (null when the request has no profile or it no longer exists), it
// builds exactly the output the former per-row toGenOut produced.
function buildGenOut(
  row: GenRow,
  name: string | null,
): z.infer<typeof generationRequestOut> {
  return {
    id: row.id,
    profile_id: row.profileId,
    profile_name: name,
    kind: row.kind,
    payload: row.payload,
    status: row.status,
    result: row.result,
    reason: row.reason,
    phrase:
      name && row.kind === "profile_apply"
        ? applyPhrase(name, row.id)
        : name && row.kind === "image_generation"
          ? imageGenerationPhrase(name, row.id)
          : null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

// S6 (R-3): batch form of the former toGenOut — resolves every
// referenced profile name with ONE inArray query instead of one query
// per request, then assembles each row exactly like toGenOut did. The
// output order is the input rows' order.
async function toGenOutMany(
  ctx: Ctx,
  rows: GenRow[],
): Promise<z.infer<typeof generationRequestOut>[]> {
  const ids = [
    ...new Set(
      rows
        .map((r) => r.profileId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const nameById = new Map<string, string>();
  if (ids.length > 0) {
    const db = ctx.db<typeof schema>();
    const profs = await db
      .select({ id: schema.profiles.id, name: schema.profiles.name })
      .from(schema.profiles)
      .where(inArray(schema.profiles.id, ids));
    for (const p of profs) nameById.set(p.id, p.name);
  }
  // F-2 (TC-22/24): a profile_apply request's reference_image /
  // image_ref are NOT frozen at creation time — they are resolved
  // HERE, at read time, from the profile's CURRENT primary image,
  // exactly like switch requests resolve theirs in toSwitchOutMany.
  // (Freezing them meant an apply queued before a representative-
  // image change generated from the old image.) Every other payload
  // field — name, tone, and the rest — stays frozen at creation, and
  // the stored payload itself is never rewritten: the resolution
  // happens only in this output assembly.
  const payloadOverride = new Map<string, string>();
  const applyRows = rows.filter(
    (r) => r.kind === "profile_apply" && r.profileId,
  );
  if (applyRows.length > 0) {
    const db = ctx.db<typeof schema>();
    const applyIds = [
      ...new Set(applyRows.map((r) => r.profileId as string)),
    ];
    const profs = await db
      .select({ id: schema.profiles.id, data: schema.profiles.data })
      .from(schema.profiles)
      .where(inArray(schema.profiles.id, applyIds));
    const dataById = new Map(profs.map((p) => [p.id, parseData(p.data)]));
    for (const row of applyRows) {
      const data = row.profileId ? dataById.get(row.profileId) : undefined;
      if (!data) continue;
      let obj: Record<string, unknown>;
      try {
        const p = JSON.parse(row.payload) as unknown;
        if (!p || typeof p !== "object" || Array.isArray(p)) continue;
        obj = p as Record<string, unknown>;
      } catch {
        continue;
      }
      const { ref_value, reference } = await buildReferenceImage(ctx, data);
      obj.reference_image = reference;
      obj.reference_image_note = reference ? REFERENCE_IMAGE_NOTE : null;
      if (ref_value !== null) {
        obj.image_ref = ref_value;
        const base = obj.image_base;
        if (base && typeof base === "object" && !Array.isArray(base)) {
          (base as Record<string, unknown>).image_ref = ref_value;
        }
      }
      payloadOverride.set(row.id, JSON.stringify(obj));
    }
  }
  return rows.map((row) => {
    const out = buildGenOut(
      row,
      row.profileId ? (nameById.get(row.profileId) ?? null) : null,
    );
    const payload = payloadOverride.get(row.id) ?? out.payload;
    // 画像登録の必須化: image_generation / profile_apply payloads
    // always carry the registration instruction — including requests
    // queued before it existed (read-time attachment, like the
    // reference resolution above; the stored payload is untouched).
    return {
      ...out,
      payload: ensurePayloadImageRegistrationNote(payload, row.kind),
    };
  });
}

// ---------------------------------------------------------------------------
// CR-24: キャラチャットへの自動反映 (chara_chat_sync requests)
// ---------------------------------------------------------------------------
//
// The reflection destination is NEVER a fixed app: it is discovered by
// function, following the receiver-side interop contract —
//   primary: an app publishing the self-introduction action
//     getAvatarReceiverInfo; the mediator verifies its response
//     (protocol "avatar-profile-receiver", protocol_version 1)
//     immediately before pushing and pushes to the push_action the
//     response names.
//   fallback: an older receiver without the self-introduction, i.e. an
//     app publishing ALL of the import interface actions below; the
//     push then goes to importCharactersBulk directly.
// Neither judgment uses a slug, space id, or app name. The scan itself
// runs host-side (privileged.ts) because the action worker cannot read
// the environment's space directories; any scan failure is treated as
// "no target", which only disables auto-sync — saving and every other
// feature are unaffected.
const CHARA_RECEIVER_HANDSHAKE_ACTION = "getAvatarReceiverInfo";
const CHARA_RECEIVER_PROTOCOL = "avatar-profile-receiver";
const CHARA_RECEIVER_PROTOCOL_VERSION = 1;
const CHARA_IMPORT_REQUIRED_ACTIONS = [
  "importCharactersBulk",
  "getImportStates",
  "getImportStatus",
] as const;

type CharaImportTarget = {
  slug: string;
  name: string | null;
  method: "handshake" | "legacy";
};

async function discoverCharaImportTarget(
  ctx: Ctx,
): Promise<CharaImportTarget | null> {
  try {
    const res = await ctx.executePrivileged(
      privileged.findProfileImportTarget,
      {
        self_slug: ctx.slug,
        space_dir: ctx.spaceDir,
        handshake_action: CHARA_RECEIVER_HANDSHAKE_ACTION,
        required_actions: [...CHARA_IMPORT_REQUIRED_ACTIONS],
      },
    );
    if (res.found && res.slug && res.method)
      return { slug: res.slug, name: res.name, method: res.method };
    return null;
  } catch {
    return null;
  }
}

// The push procedure the mediator follows, written once for the
// request payload note and the kick message. Everything environment-
// specific in it (both slugs, the target name) comes from runtime
// values — the discovered target and this app's own ctx.slug.
function charaSyncProcedure(
  sourceSlug: string,
  target: CharaImportTarget,
  profileId: string,
  requestId: string,
): string {
  const handshake =
    target.method === "handshake"
      ? `(0) 連携先アプリ（スペース slug: ${target.slug}）の ${CHARA_RECEIVER_HANDSHAKE_ACTION} を呼び、応答の protocol が "${CHARA_RECEIVER_PROTOCOL}" で protocol_version が ${CHARA_RECEIVER_PROTOCOL_VERSION} であることを確認する。違う場合は反映を中止し、手順(4)で status: failed としてその旨を理由に書き戻すこと。応答に link_enabled: false が含まれる場合は、連携先で連携が無効になっているため反映を中止し、手順(4)で status: failed とし、理由に『連携先アプリでアバター管理との連携が無効になっています』と明記して書き戻すこと。link_enabled が含まれない応答は従来どおり有効として扱うこと。push 先は応答の push_action が示すアクション名を使う。`
      : `(0) 連携先は自己紹介アクションを持たない旧方式のため、push 先は importCharactersBulk を使う。`;
  return [
    handshake,
    `(1) ${sourceSlug} の exportAllProfiles を ids: ["${profileId}"]、include_thumb_base64: false で呼び、保存されたプロファイル1件分のエントリ（{id, name, updated_at, profile}）を取得する（空なら手順(4)で failed として理由を報告する）。画像の受け渡しにエントリ内の thumb_base64 は使わない。画像は手順(3)の分割転送で別途送ること。`,
    `(2) 連携先アプリ（スペース slug: ${target.slug}）の push 先アクション（importCharactersBulk）に、手順(1)のエントリ1件だけを profiles 配列に入れて渡す（batch_id: "sync-${requestId}"）。応答の件ごとの結果を確認し、対象プロファイルの character_id と image_status / image_reason を控えること。差分判定は連携先のサーバ側が行い、この経路で反映すると連携先の差分取り込み記録（source_updated_at）も更新されるので、後から一括取り込みを実行してもこのプロファイルは「変更なし」としてスキップされる。`,
    `(3) 画像の分割転送は、代表画像がアップロード画像の場合のみ行う。まず ${sourceSlug} の getProfileImageChunk を profile_id: "${profileId}"、index: 0 で呼び、chunk_count / total_chars / total_sha256 / mime を得る。ok: false で reason が "no_handover_image" の場合は分割転送の対象外（URL画像など）で、画像は受け手がURLから取得するので、この手順は省略する。転送する場合は、受け手の beginImageUpload を character_id（手順(2)の応答のもの）、total_chars、total_sha256、chunk_count、mime で呼ぶ。応答が already_current なら画像は完了扱いにする。そうでなければ、チャンクを index の小さい順に受け手の appendImageChunk（upload_id、index、data、chunk_sha256）へ渡していく。このとき、最初に index: 0 で得た応答に含まれる data はチャンク0としてそのまま使い、index 0 を取り直さないこと。残りのチャンクの取得は index 1 から始め、${sourceSlug} の getProfileImageChunk で1チャンクずつ取得して渡す。1回に運ぶのは1チャンクだけにすること。appendImageChunk が mismatch を返したら、そのチャンクだけ再取得して再送する（再送は最大3回まで）。全チャンクを送り終えたら、受け手の commitImageUpload（upload_id）を呼び、応答の image_status で成否を判定する。`,
    `(4) ${sourceSlug} の completeGenerationRequest を request_id: "${requestId}" で呼び、結果を書き戻す。完了（status: "completed"）とするのは、手順(2)の設定の反映が済み、かつ画像の image_status が updated または already_current のときだけとし、push 応答のJSONを result に入れる。image_status が failed_kept_existing の場合や、手順(3)のチャンク転送が再送上限を超えて失敗した場合は、完了とは扱わず、理由を明記して status: "failed" で書き戻すこと。`,
    `(5) 起動時に、${sourceSlug} の listGenerationRequests を only_open: true で確認し、他にも処理待ち（pending）の chara_chat_sync リクエストがあれば、それらも同じ手順（(0)〜(4)）で処理すること。`,
  ].join(" ");
}

// Queue (or refresh) the profile's single open chara_chat_sync request
// and kick the mediator agent right away (the same spawn pattern the
// chara-chat side uses for its import kick). The request row is the
// durable record: if the kick fails or no agent picks it up, the
// request stays pending for the chat-side agent's polling, exactly
// like every other generation request in this app. The mediator is
// told the DISCOVERED target slug (never a constant) and writes the
// outcome back through completeGenerationRequest.
async function queueCharaChatSyncRequest(
  ctx: Ctx,
  profileId: string,
  profileName: string,
  profileUpdatedAt: string,
  target: CharaImportTarget,
): Promise<string> {
  // R-12: there is no periodic watcher over this queue, so an open
  // request whose last update is 10+ minutes old is treated as stalled
  // (its mediator kick was lost or never picked up). A stalled request
  // is re-kicked below under a per-request dedupe key — the usual
  // per-profile key would dedupe the new kick against the lost one.
  const db = ctx.db<typeof schema>();
  const openSyncRows = await db
    .select()
    .from(schema.generationRequests)
    .where(
      and(
        eq(schema.generationRequests.profileId, profileId),
        eq(schema.generationRequests.kind, "chara_chat_sync"),
      ),
    );
  const staleCutoff = Date.now() - STALE_MS;
  const hasStalled = openSyncRows.some(
    (r) => isOpenStatus(r.status) && r.updatedAt.getTime() <= staleCutoff,
  );
  const requestId = await upsertOpenGenerationRequest(
    ctx,
    profileId,
    "chara_chat_sync",
    (id) =>
      JSON.stringify({
        profile_id: profileId,
        name: profileName,
        profile_updated_at: profileUpdatedAt,
        source_slug: ctx.slug,
        target_slug: target.slug,
        target_name: target.name,
        target_method: target.method,
        note: charaSyncProcedure(ctx.slug, target, profileId, id),
      }),
  );
  // Kick the mediator immediately. A failed kick is not an error: the
  // queued request remains for the polling safety net.
  try {
    await ctx.agent.spawnTask(
      `アバター総合管理アプリ（スペース slug: ${ctx.slug}）で、プロファイル「${profileName}」（profile_id: ${profileId}）のキャラチャット反映リクエスト（request_id: ${requestId}）が作成されました。連携先アプリ（スペース slug: ${target.slug}）へ反映を処理してください。${charaSyncProcedure(ctx.slug, target, profileId, requestId)}`,
      {
        dedupeKey: hasStalled
          ? `chara-chat-sync-${profileId}-${requestId}`
          : `chara-chat-sync-${profileId}`,
        expectsAction: "completeGenerationRequest",
      },
    );
  } catch {
    // The request row above is the durable record; ignore kick errors.
  }
  return requestId;
}

// Discover the chara-chat import target and, when one is found, queue
// (or refresh) the profile's chara_chat_sync request against it (the
// queue helper kicks the mediator). Returns the queued request id and
// the discovered target slug, or null when no target is discovered in
// this environment — callers then simply skip the sync and their own
// operation is unaffected.
async function queueCharaSyncIfTargetFound(
  ctx: Ctx,
  profileId: string,
  name: string,
  updatedAtIso: string,
): Promise<{ requestId: string; targetSlug: string } | null> {
  const target = await discoverCharaImportTarget(ctx);
  if (!target) return null;
  const requestId = await queueCharaChatSyncRequest(
    ctx,
    profileId,
    name,
    updatedAtIso,
    target,
  );
  return { requestId, targetSlug: target.slug };
}

// registerProfile's post-creation queueing, in this exact order:
// reload the stored row,
// pre-generate the primary image's thumbnail (CR-25), queue
// flavor_examples for traits that need them (CR-12), queue
// video_transcript for uncovered reference videos (CR-17), run the
// preparation guarantee (D-1: link_summary / greeting / video items
// still pending without an open request get one), and — only
// when syncToCharaChat is true — queue the chara_chat_sync reflection
// against a discovered target (CR-24). createProfile does none of
// this (saving queues no auto-generation and defers the sync to the
// client, R-4); registerProfile queues immediately, as before.
async function runPostCreateTasks(
  ctx: Ctx,
  id: string,
  syncToCharaChat: boolean,
): Promise<{
  videoRequestId: string | null;
  charaSyncRequestId: string | null;
  charaTargetSlug: string | null;
}> {
  const row = await getRow(ctx, id);
  const data = parseData(row.data);
  await pregeneratePrimaryThumb(ctx, data);
  // 自動生成ボタン化 (2026-12-21): the create FORM's save queues no
  // auto-generation at all — the user starts it with the 「自動生成」
  // button. registerProfile (the chat agent registering a profile
  // made outside the form) keeps the previous behavior:
  // flavor_examples / video_transcript queue here and the D-1
  // preparation guarantee queues link_summary / trial_conversation,
  // so a chat-made avatar still completes itself without a form visit.
  await queueFlavorExamplesRequest(ctx, id, row.name, data);
  const videoRequestId = await queueVideoTranscriptRequest(
    ctx,
    id,
    row.name,
    data,
  );
  // D-1/D-3: the preparation guarantee runs AFTER flavor/video and
  // BEFORE chara_chat_sync (the sync stays last, R-4): any item that
  // derives as pending without an open request — above all
  // link_summary and the greeting, which no server path queued before
  // — gets exactly one request here, whichever creation path ran.
  await ensurePreparationRequests(ctx, id);
  let charaSyncRequestId: string | null = null;
  let charaTargetSlug: string | null = null;
  if (syncToCharaChat) {
    const synced = await queueCharaSyncIfTargetFound(
      ctx,
      id,
      row.name,
      row.updatedAt.toISOString(),
    );
    if (synced) {
      charaSyncRequestId = synced.requestId;
      charaTargetSlug = synced.targetSlug;
    }
  }
  return { videoRequestId, charaSyncRequestId, charaTargetSlug };
}

async function insertProfile(
  ctx: Ctx,
  name: string,
  data: ProfileData,
  opts: { favorite?: boolean; isDefault?: boolean; id?: string } = {},
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const id = opts.id ?? newId("av");
  const now = new Date();
  const recovered = recoverImages({
    ...data,
    // A generation preview belongs to the profile it was started on;
    // a newly inserted profile (create / import / register) never
    // inherits one.
    image_preview: null,
    switch_settings: {
      pass_conversation_summary: false,
    },
  });
  // CR-28: a create/import payload that carries both an images list and
  // a mismatched image_ref starts out synced (see syncImageBaseRef).
  syncImageBaseRef(recovered, true);
  // Values arriving with a new profile but no provenance were authored
  // (form / import / external registration) — protect them from
  // automatic regeneration.
  if (!recovered.greeting_source && recovered.greeting.trim())
    recovered.greeting_source = "manual";
  if (
    !recovered.background.video_notes_source &&
    recovered.background.video_notes?.trim()
  )
    recovered.background = {
      ...recovered.background,
      video_notes_source: "manual",
    };
  const clean: ProfileData = withPreparation(recovered);
  await db.insert(schema.profiles).values({
    id,
    name,
    data: JSON.stringify(clean),
    favorite: opts.favorite ?? false,
    isActive: false,
    isDefault: opts.isDefault ?? false,
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null,
    deletedAt: null,
  });
  return id;
}

// ---------------------------------------------------------------------------
// Default profile seed （既定プロファイル「Muse」の初期登録）
// ---------------------------------------------------------------------------
//
// A fresh environment (this app installed elsewhere, or an existing
// one whose profiles were all created by hand) starts with no
// default profile, so there is no card for Muse's own default avatar
// and no way back to it from the list. ensureDefaultProfile registers
// it — name 「Muse」, the bundled Jolly image as the stored
// representative image (thumbnail + handover variant pre-generated),
// neutral polite speech, is_default=true (so the existing
// cannot-delete guard and the avatar.clear switch handling apply) —
// exactly once: when a default profile already exists (the original
// environment included) it does nothing and never touches the
// existing row, however often the read paths below run. It runs on
// the main read paths (listProfiles / getSummary / listProfileStubs /
// exportAllProfiles) and from the explicit seedInitialProfiles hook,
// so simply opening the app in a new environment is enough.
//
// The seeded profile is complete as registered (image, greeting,
// speech, flavor all present), so no preparation/generation request
// is queued for it. The fixed profile id makes concurrent first
// opens idempotent: a racing insert loses on the primary key and is
// reported as "already there" instead of duplicating the default.

const DEFAULT_PROFILE_ID = "av_default_muse";
const DEFAULT_PROFILE_NAME = "Muse";
const DEFAULT_PROFILE_DESCRIPTION = "Museのデフォルトアバター。姿はJolly。";

// First-run guide: the Space cannot read the live avatar, so right
// after the default profile is seeded the list screen shows a
// one-time guide inviting the user to import the current avatar via
// the canned phrase (the chat side registers it and switching makes
// it active). The state lives in ui_settings: seeding sets it to
// "pending" only when the key is absent (an environment that already
// had a default never gets the key, so the guide never appears
// there), and dismissFirstRunGuide sets it to "dismissed" for good.
const FIRST_RUN_GUIDE_KEY = "first_run_import_guide";

async function ensureDefaultProfile(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const existingDefault = await db
    .select({ id: schema.profiles.id })
    .from(schema.profiles)
    .where(eq(schema.profiles.isDefault, true))
    .limit(1);
  if (existingDefault.length > 0) return false;

  // The fixed id is taken only by a non-default row in the unlikely
  // case something else claimed it first; fall back to a generated
  // id then, so the default still gets registered exactly once.
  const idTaken = await db
    .select({ id: schema.profiles.id })
    .from(schema.profiles)
    .where(eq(schema.profiles.id, DEFAULT_PROFILE_ID))
    .limit(1);
  const id = idTaken.length > 0 ? newId("av") : DEFAULT_PROFILE_ID;
  const blobKey = `avatars/${id}/jolly`;
  await ctx.blobs.put(
    blobKey,
    Buffer.from(JOLLY_IMAGE_BASE64, "base64"),
    { contentType: JOLLY_IMAGE_MIME },
  );
  const data = profileDataSchema.parse({
    summary: DEFAULT_PROFILE_DESCRIPTION,
    greeting:
      "こんにちは！Museです。今日はどんなことをお手伝いしましょうか？",
    background: { text: DEFAULT_PROFILE_DESCRIPTION },
    images: [
      {
        id: "im_default_jolly",
        file: blobKey,
        blob_key: blobKey,
        is_primary: true,
        source: "upload",
      },
    ],
    image_base: { type: "image", image_ref: blobKey, elements: {} },
    call_user_as: null,
    speech: {
      style:
        "中立で丁寧な敬語。明るく親しみやすいが、過度にくだけない。一人称は「私」、二人称は「あなた」。",
      structured: {
        first_person: "私",
        second_person: "あなた",
        catchphrase: null,
        memo: "明るく親しみやすい、素のMuseとしての丁寧な口調。",
      },
    },
    flavor: {
      level: 3,
      traits: [
        {
          id: "fl_default_greeting",
          label: "明るく親しみやすい挨拶",
          examples: [
            "こんにちは！今日はどんなことをお手伝いしましょうか？",
          ],
          scenes: ["会話の始まり"],
          source: "manual",
        },
        {
          id: "fl_default_encourage",
          label: "前向きに励ます",
          examples: ["大丈夫です、一緒に考えましょう。"],
          scenes: ["困っているとき"],
          source: "manual",
        },
        {
          id: "fl_default_curious",
          label: "好奇心旺盛に質問する",
          examples: [
            "それは面白いですね。もう少し詳しく教えてください。",
          ],
          scenes: ["新しい話題が出たとき"],
          source: "manual",
        },
      ],
    },
    switch_settings: { pass_conversation_summary: false },
    origin: { type: "app", chat_link: null },
  });
  try {
    await insertProfile(ctx, DEFAULT_PROFILE_NAME, data, {
      isDefault: true,
      id,
    });
  } catch (e) {
    // A concurrent first open registered the default first (the
    // fixed id collided): that is the idempotent outcome, not an
    // error. Anything else is a real failure and propagates.
    const nowExisting = await db
      .select({ id: schema.profiles.id })
      .from(schema.profiles)
      .where(eq(schema.profiles.isDefault, true))
      .limit(1);
    if (nowExisting.length > 0) return false;
    throw e;
  }
  // Thumbnail + chara-chat handover variant, like every other
  // representative-image registration (best-effort; the list's lazy
  // thumbnail generation remains as the safety net).
  await pregeneratePrimaryThumb(ctx, data);
  // Arm the one-time first-run guide (see FIRST_RUN_GUIDE_KEY). An
  // existing value — above all "dismissed" — is left untouched, so
  // the guide can never come back once closed.
  await db
    .insert(schema.uiSettings)
    .values({
      key: FIRST_RUN_GUIDE_KEY,
      value: "pending",
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  return true;
}

async function firstRunGuidePending(ctx: Ctx): Promise<boolean> {
  return (await getUiSetting(ctx, FIRST_RUN_GUIDE_KEY)) === "pending";
}

// ---------------------------------------------------------------------------
// Create-screen draft image generation
// ---------------------------------------------------------------------------
//
// The create screen's 「画像を生成」 button generates BEFORE the
// profile exists, so the in-progress generation cannot live on a
// profile row. It lives in a single ui_settings slot
// (draft_image:current) instead — one create screen at a time in
// this single-user app — with the generated bytes as an owned blob
// under drafts/. Saving the new profile with register_draft_image
// (the create screen sends true only for a preview the user adopted
// with 「この画像を代表画像にする」) registers that blob in the
// image list (source "generated", generation-time elements snapshot
// kept) and clears the slot; the client then registers any upload /
// URL image as well and the effective representative (last explicit
// choice, else upload -> URL order) ends up primary. Saving with
// register_draft_image=false discards an unadopted preview and also
// clears the slot (the client warns beforehand). The slot survives
// reloads, so leaving and returning to the create screen restores
// the generating/ready/failed state.

const DRAFT_IMAGE_KEY = "draft_image:current";

const draftImageStateSchema = z.object({
  status: z.enum(["generating", "ready", "failed"]),
  blob_key: z.string().max(500).nullable().default(null),
  mime_type: z.string().max(100).nullable().default(null),
  error: z.string().max(1000).nullable().default(null),
  request_id: z.string().max(200),
  elements: elementsObjectSchema,
  updated_at: z.string().max(100),
});

type DraftImageState = z.infer<typeof draftImageStateSchema>;

async function loadDraftImage(ctx: Ctx): Promise<DraftImageState | null> {
  const value = await getUiSetting(ctx, DRAFT_IMAGE_KEY);
  if (!value) return null;
  try {
    return draftImageStateSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

async function saveDraftImage(
  ctx: Ctx,
  state: DraftImageState | null,
): Promise<void> {
  if (state === null) {
    await deleteUiSetting(ctx, DRAFT_IMAGE_KEY);
    return;
  }
  await upsertUiSetting(ctx, DRAFT_IMAGE_KEY, JSON.stringify(state));
}

// Delete a draft blob unless a profile already references it (the
// registered representative image shares the blob key).
async function deleteDraftBlobIfUnreferenced(
  ctx: Ctx,
  blobKey: string | null,
): Promise<void> {
  if (!blobKey) return;
  if (await blobKeyReferencedByOtherProfile(ctx, blobKey, "")) return;
  try {
    await ctx.blobs.delete(blobKey);
  } catch {
    // Best-effort cleanup.
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

// completeGenerationRequest implementation, factored out so the
// auto-generation preview adoption (applyAutoGenerationPreview) can
// replay a completed preview write-back through exactly the same
// field-scoped application rules (manual protection, merge /
// replacement rules, preparation outcomes) at save time.
async function completeGenerationRequestImpl(
  ctx: Ctx,
  args: {
    request_id: string;
    status: "processing" | "completed" | "failed";
    result: string | null;
    reason: string | null;
  },
): Promise<{ ok: true }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.generationRequests)
    .where(eq(schema.generationRequests.id, args.request_id))
    .limit(1);
  const req = rows[0];
  if (!req) throw new Error("生成の記録が見つかりません。");
  // R-11: a repeated write-back for an already-finished request
  // must not re-apply its effects (images appended twice, speech
  // merged twice, an older profile re-activated, …).
  if (req.status === "completed" || req.status === "failed")
    return { ok: true };
  // 自動生成プレビュー方式: a discarded preview accepts no write-back
  // (the discard already recorded it failed, so this is the belt to
  // that braces for a write-back racing the discard), and a preview
  // write-back is recorded on the request row ONLY — the profile,
  // its preparation items, and its 未生成 flags stay exactly as they
  // were until the user saves and applyAutoGenerationPreview replays
  // the result through this same application path. A completed
  // link/trial/video preview chains a flavor_examples preview for
  // the traits it created, so their example lines are previewed too.
  const previewInfo = previewPayloadInfo(req.payload);
  if (previewInfo.discarded) return { ok: true };
  if (previewInfo.preview) {
    await db
      .update(schema.generationRequests)
      .set({
        status: args.status,
        result: args.result,
        reason: args.reason,
        updatedAt: new Date(),
      })
      .where(eq(schema.generationRequests.id, args.request_id));
    if (
      args.status === "completed" &&
      (req.kind === "link_summary" ||
        req.kind === "trial_conversation" ||
        req.kind === "video_transcript")
    ) {
      let parsed: Record<string, unknown> = {};
      if (args.result) {
        try {
          parsed = JSON.parse(args.result) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }
      await chainFlavorExamplesPreview(ctx, req, parsed);
    }
    ctx.invalidateQueries();
    return { ok: true };
  }
  const now = new Date();
  await db
    .update(schema.generationRequests)
    .set({
      status: args.status,
      result: args.result,
      reason: args.reason,
      updatedAt: now,
    })
    .where(eq(schema.generationRequests.id, args.request_id));
  // 画像登録の必須化: outcome of the image registration below —
  // drives the request-row conversion (missing image → failed),
  // the stored-result sanitizing (data_base64 dropped), and the
  // forced thumbnail regeneration at the end.
  let imageRegistered = false;
  let imageWriteBackMissing = false;
  let sanitizedResult: string | null = null;
  if (req.profileId && (args.status === "completed" || args.status === "failed")) {
    let parsed: Record<string, unknown> = {};
    if (args.result) {
      try {
        parsed = JSON.parse(args.result) as Record<string, unknown>;
      } catch {
        // trial_conversation may return plain text
        if (req.kind === "trial_conversation") parsed = { greeting: args.result };
      }
    }
    // CR-21 addendum 2: only a request queued as a portrayal_focus
    // removal repair (its payload carries the marker) may replace
    // avatar_memory through its write-back.
    const memoryRepairRequested = requestHasMemoryRepair(req.payload);
    // CR-32: only a trial_conversation request queued as a
    // 人物設定-text-change regeneration (its payload carries the
    // regenerate_from_background marker) applies the replacement
    // rules to its speech/flavor write-back; every other
    // write-back keeps the CR-18/CR-20 merge rules exactly.
    const backgroundRegenRequested =
      req.kind === "trial_conversation" &&
      requestHasBackgroundRegen(req.payload);
    const prof = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, req.profileId))
      .limit(1);
    // Write-backs for a trashed profile are recorded on the request
    // only; they must not rewrite the deleted profile's data (R-12).
    if (prof[0] && !prof[0].deletedAt && req.kind === "profile_apply") {
      // CR-03 profile_apply write-back: ONLY candidate_id and
      // image_ref may change (the chat side applied name/speech/call
      // live; the image set result comes back as these two fields).
      // Every other field keeps its current stored value, and a
      // failed apply touches nothing on the profile.
      // 画像登録の必須化: when the result explicitly carries an
      // image (data_base64 / blob_key / url / a nested image), it
      // is registered and made primary through the same path as
      // image_generation, so an apply that generated a new image
      // also puts it on the card. A result without image fields
      // keeps the candidate_id / image_ref behavior exactly.
      if (args.status === "completed") {
        const data = parseData(prof[0].data);
        const carriesImage = [
          "data_base64",
          "image_base64",
          "blob_key",
          "url",
          "image_url",
          "image",
          "images",
        ].some((key) => parsed[key] !== undefined && parsed[key] !== null);
        if (carriesImage) {
          const reg = await registerGeneratedImage(
            ctx,
            req.profileId,
            data,
            parsed,
          );
          if (reg.ok) {
            imageRegistered = true;
            if (reg.via === "data_base64")
              sanitizedResult = sanitizedImageResult(parsed, reg.entry);
          }
        }
        if (
          typeof parsed.candidate_id === "string" &&
          parsed.candidate_id
        ) {
          data.candidate_id = parsed.candidate_id.slice(0, 500);
        }
        const baseObj =
          parsed.image_base && typeof parsed.image_base === "object"
            ? (parsed.image_base as Record<string, unknown>)
            : null;
        const refRaw =
          typeof parsed.image_ref === "string"
            ? parsed.image_ref
            : baseObj && typeof baseObj.image_ref === "string"
              ? baseObj.image_ref
              : null;
        // A registered image already synced image_ref to the new
        // primary — a stale refRaw must not desync it again.
        if (refRaw && !imageRegistered) {
          // 切り抜き範囲: pointing the reference at a different
          // image resets the crop chosen for the old one.
          if (
            representativeImageKey(data) !== refRaw.slice(0, 2000) &&
            data.images.length === 0
          ) {
            await deleteImageCropSetting(ctx, req.profileId);
          }
          data.image_base = {
            ...data.image_base,
            type: "image",
            image_ref: refRaw.slice(0, 2000),
          };
        }
        await db
          .update(schema.profiles)
          .set({
            data: JSON.stringify(withPreparation(data)),
            updatedAt: now,
          })
          .where(eq(schema.profiles.id, req.profileId));
      }
    } else if (
      prof[0] &&
      !prof[0].deletedAt &&
      req.kind !== "flavor_examples" &&
      req.kind !== "video_transcript" &&
      req.kind !== "chara_chat_sync"
    ) {
      // Field-scoped write-back (D-02/R-12): start from the profile's
      // CURRENT stored data (re-read above, so edits made while the
      // request was in flight survive) and touch only this kind's own
      // fields plus its own preparation item.
      const data = parseData(prof[0].data);
      const kindKey = prepKeyForKind(req.kind);
      if (args.status === "completed") {
        // CR-06: a link_summary / trial_conversation write-back may
        // carry structured speech fields (flat or nested in the
        // result JSON). They are applied as "auto" values, and
        // fields the user marked "manual" are never overwritten.
        if (req.kind === "link_summary" || req.kind === "trial_conversation") {
          // CR-20: speech write-backs now follow the SAME merge
          // rules CR-18 gave video_transcript — legacy catchphrase
          // items are union-merged into style, first/second person
          // fill only when unset,
          // memo/style are applied as text already integrated with
          // the existing tone. Manual fields stay untouchable.
          // CR-32: a regenerate_from_background trial write-back
          // instead REPLACES the auto fields with the new estimate
          // (see applyRegeneratedAutoSpeechFields) so the tone
          // follows the updated 人物設定 text.
          const speechUpdates = extractSpeechUpdates(parsed);
          const catchphraseCandidates = extractCatchphraseCandidates(parsed);
          if (
            Object.keys(speechUpdates).length > 0 ||
            catchphraseCandidates.length > 0
          ) {
            const applied = backgroundRegenRequested
              ? applyRegeneratedAutoSpeechFields(
                  data,
                  speechUpdates,
                  catchphraseCandidates,
                )
              : applyMergedAutoSpeechFields(
                  data,
                  speechUpdates,
                  catchphraseCandidates,
                );
            data.speech = applied.speech;
            data.call_user_as = applied.call_user_as;
          }
          // CR-08 + CR-20: the write-back may also carry inferred
          // flavor traits (flavor_traits / flavor.traits / traits).
          // They are MERGED into the existing auto traits (see
          // applyAutoFlavorTraits); manual traits are kept exactly,
          // auto traits absent from the write-back survive, and the
          // level never changes.
          // CR-32: a regenerate_from_background trial write-back
          // instead replaces the auto traits with the returned set
          // (see applyRegeneratedAutoFlavorTraits).
          const flavorUpdates = extractFlavorTraits(parsed);
          if (flavorUpdates.length > 0) {
            data.flavor = (
              backgroundRegenRequested
                ? applyRegeneratedAutoFlavorTraits(data, flavorUpdates)
                : applyAutoFlavorTraits(data, flavorUpdates)
            ).flavor;
          }
        }
        if (req.kind === "link_summary") {
          // CR-21: this check's portrayal verdict (see the record
          // call below). Computed first because it also drives the
          // storage guard on the summary.
          const verdict = extractPortrayalVerdict(parsed);
          // Truncate to the profile schema limits: an over-long
          // write-back would make the next parseData throw and fall
          // back to all-defaults, wiping every field (D-02 class).
          // CR-21 addendum guard: when the write-back reports
          // no-match, its summary is stored as the full-material
          // content — but if the summary field is missing (the
          // typeof check) or is just the bare "no material" notice
          // sentence, the stored summary is KEPT instead of being
          // overwritten by the notice (the pre-CR-21 data loss).
          if (typeof parsed.summary === "string") {
            if (
              !(
                verdict.noMatch &&
                isPortrayalNoMatchNotice(parsed.summary)
              )
            ) {
              data.background.link_summary = parsed.summary.slice(0, 5000);
            }
          }
          if (Array.isArray(parsed.unreadable_links)) {
            data.background.unreadable_links = parsed.unreadable_links
              .filter((u): u is string => typeof u === "string")
              .map((u) => u.slice(0, 2000))
              .slice(0, 20);
          }
          // CR-21: record the verdict. Under the CR-21 contract a
          // no-match write-back still carries the full-material
          // summary (stored above, exactly as returned) plus
          // portrayal_focus_no_match /
          // portrayal_focus_no_match_reason; the verdict only moves
          // the check state, never the content.
          recordPortrayalCheck(
            data,
            "link_summary",
            verdict.noMatch ? "no_match" : "match",
            verdict.reason,
          );
          // CR-21 addendum 2: avatar_memory repair — when this
          // request was queued by a portrayal_focus removal and
          // the write-back returns a (non-empty) avatar_memory,
          // it replaces the stored memory (the chat side removed
          // the specification-derived elements and kept the other
          // facts). No returned avatar_memory — or an empty one —
          // keeps the stored memory exactly as it was.
          applyAvatarMemoryRepair(data, parsed, memoryRepairRequested);
        }
        if (req.kind === "image_generation") {
          // 画像登録の必須化: the written-back image is registered
          // and ALWAYS becomes the primary image — even when the
          // profile already has images (a regeneration must replace
          // what the card shows, not queue behind the old primary).
          // Accepted: data_base64 + mime_type (stored as a blob
          // here), an uploadImage-registered blob_key, a url, or a
          // file/image_ref confirming an already-registered entry.
          // A write-back with no registrable image (bare file path,
          // candidate id only, empty result, …) is a failure: the
          // image item is marked failed with the reason below and
          // the request row is converted to failed after the
          // profile write, so it can be retried instead of sitting
          // at 完了 with nothing on the card.
          const reg = await registerGeneratedImage(
            ctx,
            req.profileId,
            data,
            parsed,
          );
          if (reg.ok) {
            imageRegistered = true;
            if (reg.via === "data_base64")
              sanitizedResult = sanitizedImageResult(parsed, reg.entry);
            // CR-10: a generated image may report its dominant
            // color as theme_color in the result; it becomes the
            // theme color (auto) unless the user set it manually.
            if (typeof parsed.theme_color === "string")
              applyThemeColorCandidate(data, parsed.theme_color);
          } else {
            imageWriteBackMissing = true;
            data.preparation = { ...data.preparation, image: "failed" };
            data.preparation_errors = {
              ...data.preparation_errors,
              image: IMAGE_WRITEBACK_MISSING_REASON,
            };
          }
        }
        if (req.kind === "trial_conversation") {
          // F-4 (TC-19): if the user edited the greeting while
          // this request was in flight — the current greeting no
          // longer equals the base_greeting pinned at queue time
          // — the generated text must NOT overwrite their edit
          // (the same protection manual speech fields already
          // have). The request still completes normally and the
          // greeting preparation item resolves from the kept
          // greeting below. Requests queued before base_greeting
          // existed carry no pin and behave exactly as before.
          const baseGreetingValue =
            parsePayloadObject(req.payload).base_greeting;
          const baseGreeting =
            typeof baseGreetingValue === "string" ? baseGreetingValue : null;
          const greetingEditedSinceQueue =
            baseGreeting !== null && data.greeting !== baseGreeting;
          // A manually authored 挨拶の例 is never overwritten by
          // ordinary automatic generation (M-1) — link/trial
          // write-backs, runAutoGeneration, and a direct
          // 人物設定-change regeneration included. It is replaced
          // only by an explicit re-creation (top-level payload flag
          // from 「挨拶の例を再作成」; 「試しに挨拶の例を作る」 does
          // not set it) or by adopting an 自動生成 preview that was
          // queued after a 人物設定 change — the preview screen
          // warned that saving would replace the hand-written
          // greeting (preview_replaces_manual_greeting marker).
          // F-4 above still wins over both.
          const payloadObj = parsePayloadObject(req.payload);
          const explicitGreetingRegeneration =
            payloadObj.explicit_greeting_regeneration === true;
          const previewReplacesManualGreeting =
            previewInfo.adopted &&
            payloadObj.preview_replaces_manual_greeting === true;
          const greetingProtected =
            greetingEditedSinceQueue ||
            (data.greeting_source === "manual" &&
              !explicitGreetingRegeneration &&
              !previewReplacesManualGreeting);
          const greetingText =
            (typeof parsed.greeting === "string" && parsed.greeting) ||
            (typeof parsed.text === "string" && parsed.text) ||
            (typeof parsed.trial_text === "string" && parsed.trial_text) ||
            (typeof parsed.greeting_text === "string" && parsed.greeting_text) ||
            "";
          if (greetingText) {
            // Schema limit (greeting max 5000) — see link_summary note.
            if (!greetingProtected) {
              data.greeting = greetingText.slice(0, 5000);
              data.greeting_source = "auto";
            }
          } else if (args.result && !args.result.trim().startsWith("{")) {
            if (!greetingProtected) {
              data.greeting = args.result.slice(0, 5000);
              data.greeting_source = "auto";
            }
          }
        }
        // Mark only this kind's item done (or none when it no longer
        // applies) and clear its stored failure reason. A missing-
        // image write-back keeps its failure instead (see above).
        if (kindKey === "image") {
          if (!imageWriteBackMissing) {
            data.preparation.image =
              data.image_base.type === "none" ? "none" : "done";
            data.preparation_errors.image = null;
          }
        } else if (kindKey === "link_summary") {
          data.preparation.link_summary =
            data.background.links.length === 0 ? "none" : "done";
          data.preparation_errors.link_summary = null;
        } else {
          data.preparation.greeting = data.greeting ? "done" : "pending";
          data.preparation_errors.greeting = null;
        }
      } else {
        // Failed (D-03): only this kind's item flips to failed and the
        // reason is stored on the profile so list/detail can show it
        // with a retry path. Content fields stay exactly as they were.
        const reason = args.reason ?? "理由が記録されませんでした。";
        if (kindKey === "image") {
          data.preparation.image = "failed";
          data.preparation_errors.image = reason;
        } else if (kindKey === "link_summary") {
          data.preparation.link_summary = "failed";
          data.preparation_errors.link_summary = reason;
        } else {
          data.preparation.greeting = "failed";
          data.preparation_errors.greeting = reason;
        }
      }
      const recomputed = withPreparation(data);
      data.preparation = recomputed.preparation;
      data.preparation_errors = recomputed.preparation_errors;
      if (args.status === "completed") {
        // The completion itself is authoritative for its own item even
        // where the content heuristic would demote it — except a
        // missing-image write-back, whose failure stands (the image
        // item must not read done when nothing was registered).
        if (
          kindKey === "image" &&
          !imageWriteBackMissing &&
          data.image_base.type !== "none"
        )
          data.preparation.image = "done";
        if (kindKey === "link_summary")
          data.preparation.link_summary =
            data.background.links.length === 0 ? "none" : "done";
        if (kindKey === "greeting" && data.greeting)
          data.preparation.greeting = "done";
      }
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(data), updatedAt: now })
        .where(eq(schema.profiles.id, req.profileId));
      // CR-12: a link_summary / trial_conversation write-back may
      // have just created auto flavor traits (auto_examples on by
      // default in the full-auto flow) that still have no examples —
      // queue their example generation right away.
      if (
        args.status === "completed" &&
        !previewInfo.adopted &&
        (req.kind === "link_summary" || req.kind === "trial_conversation")
      ) {
        await queueFlavorExamplesRequest(ctx, req.profileId, prof[0].name, data);
      }
    } else if (prof[0] && !prof[0].deletedAt && req.kind === "flavor_examples") {
      // CR-12 flavor_examples write-back: store the generated
      // example lines on their target traits. Manual priority: a
      // trait the user has since filled with their own examples is
      // never overwritten. The trait's source and every other
      // profile field stay untouched, and a failed request changes
      // nothing (there is no preparation item for this kind).
      if (args.status === "completed") {
        const data = parseData(prof[0].data);
        const byTrait = extractFlavorExamples(parsed, data);
        if (byTrait.size > 0) {
          const flavor = data.flavor ?? emptyFlavor;
          // F-6: example lines the user deleted for a trait
          // (deletion record) are never re-added by a write-back.
          const tombstonedExamples =
            data.deletion_records?.flavor_examples ?? {};
          data.flavor = {
            level: flavor.level,
            traits: flavor.traits.map((t) => {
              const rawLines = byTrait.get(t.id);
              if (!rawLines) return t;
              const dead = new Set(tombstonedExamples[t.label] ?? []);
              const lines = rawLines.filter((l) => !dead.has(l));
              if (lines.length === 0) return t;
              if (t.examples.some((e) => e.trim())) return t;
              return { ...t, examples: lines };
            }),
          };
          await db
            .update(schema.profiles)
            .set({
              data: JSON.stringify(withPreparation(data)),
              updatedAt: now,
            })
            .where(eq(schema.profiles.id, req.profileId));
        }
      }
    } else if (prof[0] && !prof[0].deletedAt && req.kind === "video_transcript") {
      // CR-17 video_transcript write-back. Expected result shape:
      // {"video_notes": "台詞から読み取れた口調の特徴の要約",
      //  "catchphrases": ["決まり文句の候補", ...],
      //  "unreadable_videos": ["取得できなかったURL", ...]}.
      // video_notes is stored on background.video_notes. Tone
      // material (catchphrases and any other speech fields the
      // result carries, flat or nested) is applied through the
      // CR-06 auto path — fields whose source is "manual" are never
      // overwritten — with the CR-18 merge rules on top: legacy
      // catchphrase items are union-merged into style, first/second
      // person fill only when unset, and memo/style are applied as
      // the integrated text the chat side returns (see below).
      // The URLs this batch carried count as attempted
      // (video_processed_urls — see the R-2 computation below), so
      // an unrelated later save never auto-requeues them. On
      // failed, only the video preparation
      // item flips to failed with the reason — the profile itself
      // (and every content field) stays exactly as it was and
      // remains usable.
      const data = parseData(prof[0].data);
      const currentUrls = normalizeUrlList(data.background.video_urls);
      // R-2: only the URLs THIS request actually carried may newly
      // count as attempted — the video_urls in its payload,
      // intersected with the URLs the profile has at write-back
      // time. (Marking every current URL, as before, recorded a
      // URL added while the request was being processed as
      // attempted without it ever being transcribed.) The union
      // with the already-recorded processed URLs is kept.
      const payloadVideoUrls = parsePayloadObject(req.payload).video_urls;
      const payloadUrls = Array.isArray(payloadVideoUrls)
        ? normalizeUrlList(
            payloadVideoUrls.filter(
              (u): u is string => typeof u === "string",
            ),
          )
        : [];
      const currentUrlSet = new Set(currentUrls);
      const processedUrls = [
        ...new Set([
          ...normalizeUrlList(data.background.video_processed_urls),
          ...payloadUrls.filter((u) => currentUrlSet.has(u)),
        ]),
      ];
      const cleanUnreadable = (v: unknown): string[] =>
        Array.isArray(v)
          ? v
              .filter((u): u is string => typeof u === "string")
              .map((u) => u.trim().slice(0, 2000))
              .filter(Boolean)
              .slice(0, 20)
          : [];
      if (args.status === "completed") {
        // CR-21: this batch's portrayal verdict — computed first
        // because it also drives the storage guard on video_notes.
        const verdict = extractPortrayalVerdict(parsed);
        // CR-21 addendum guard: when the write-back reports
        // no-match, video_notes is stored as the full-material
        // content — but if the field is missing, or is just the
        // bare "no matching segment" notice sentence, the stored
        // notes are KEPT instead of being overwritten by the
        // notice (the pre-CR-21 data loss).
        // A manually authored 動画メモ is replaced only by an
        // explicit re-creation / retry (the payload flag) or by
        // adopting an 自動生成 preview queued after a 人物設定
        // change (the preview screen warned; marker below) —
        // never by ordinary automatic generation, and an adopted
        // preview without that marker no longer counts as explicit.
        const videoPayloadObj = parsePayloadObject(req.payload);
        const explicitVideoNotesRegeneration =
          videoPayloadObj.explicit_video_notes_regeneration === true ||
          (previewInfo.adopted &&
            videoPayloadObj.preview_replaces_manual_video_notes === true);
        if (
          typeof parsed.video_notes === "string" &&
          parsed.video_notes.trim() &&
          !(
            verdict.noMatch &&
            isPortrayalNoMatchNotice(parsed.video_notes)
          ) &&
          !(
            data.background.video_notes_source === "manual" &&
            !explicitVideoNotesRegeneration
          )
        ) {
          // Schema limit (video_notes max 5000) — see link_summary.
          data.background.video_notes = parsed.video_notes
            .trim()
            .slice(0, 5000);
          data.background.video_notes_source = "auto";
        }
        const unreadable = cleanUnreadable(parsed.unreadable_videos);
        data.background.unreadable_videos = unreadable;
        // Tone material from the dialogue — CR-18 merge rules via
        // the shared CR-20 helper (auto / unset speech fields only;
        // manual fields stay protected): legacy catchphrase items
        // are union-merged into style (the catchphrases[] list plus
        // any catchphrase string in the result), first/second person
        // fill only when
        // unset, memo/style are applied as the integrated text the
        // chat side returns.
        const speechUpdates = extractSpeechUpdates(parsed);
        const catchphraseCandidates = extractCatchphraseCandidates(parsed);
        {
          const applied = applyMergedAutoSpeechFields(
            data,
            speechUpdates,
            catchphraseCandidates,
          );
          data.speech = applied.speech;
          data.call_user_as = applied.call_user_as;
        }
        // CR-20: flavor can now be re-inferred from the videos too
        // — a completed result may carry flavor_traits (or
        // flavor.traits), applied with the same merge rules as
        // every other flavor write-back.
        const videoFlavorUpdates = extractFlavorTraits(parsed);
        if (videoFlavorUpdates.length > 0) {
          data.flavor = applyAutoFlavorTraits(data, videoFlavorUpdates).flavor;
        }
        data.background.video_processed_urls = [...processedUrls];
        // CR-21: record this batch's portrayal verdict. Under the
        // CR-21 contract a no-match write-back still carries
        // video_notes built from the whole transcript (stored
        // above) plus portrayal_focus_no_match /
        // portrayal_focus_no_match_reason. A batch that produced
        // notes counts as evaluated; a batch where every video was
        // unreadable and no notes exist never got to judge the
        // portrayal at all, so it records a verdict ONLY when the
        // result explicitly carries the no-match flag.
        {
          const producedNotes = !!(
            typeof parsed.video_notes === "string" &&
            parsed.video_notes.trim()
          );
          if (verdict.noMatch) {
            recordPortrayalCheck(
              data,
              "video_transcript",
              "no_match",
              verdict.reason,
            );
          } else if (producedNotes) {
            recordPortrayalCheck(data, "video_transcript", "match", null);
          }
        }
        // CR-21 addendum 2: avatar_memory repair — same rule as
        // the link_summary write-back: a repair request whose
        // result returns a non-empty avatar_memory replaces the
        // stored memory (specification-derived elements removed,
        // other facts kept); no returned value keeps it untouched.
        applyAvatarMemoryRepair(data, parsed, memoryRepairRequested);
        // Preparation outcome: every video unreadable and no notes
        // at all means the batch produced nothing — that is a
        // failure the user must see (with the unreadable list as
        // the reason). A partially readable batch is done; its
        // unreadable_videos stay on file and are shown on the
        // detail screen next to the video state.
        const allUnreadable =
          currentUrls.length > 0 &&
          currentUrls.every((u) =>
            unreadable.some((e) => e === u || e.startsWith(u)),
          );
        const hasNotes = !!(
          data.background.video_notes &&
          data.background.video_notes.trim()
        );
        if (allUnreadable && !hasNotes) {
          data.preparation = { ...data.preparation, video: "failed" };
          data.preparation_errors = {
            ...data.preparation_errors,
            video:
              `動画の文字起こしを取得できませんでした: ${unreadable.join("、")}`.slice(
                0,
                1000,
              ),
          };
        } else {
          data.preparation = {
            ...data.preparation,
            video: currentUrls.length > 0 ? "done" : "none",
          };
          data.preparation_errors = {
            ...data.preparation_errors,
            video: null,
          };
        }
      } else {
        // Failed: only the video item flips, with the reason.
        const unreadable = cleanUnreadable(parsed.unreadable_videos);
        if (unreadable.length > 0) {
          data.background.unreadable_videos = unreadable;
        }
        data.background.video_processed_urls = [...processedUrls];
        data.preparation = { ...data.preparation, video: "failed" };
        data.preparation_errors = {
          ...data.preparation_errors,
          video: args.reason ?? "理由が記録されませんでした。",
        };
      }
      await db
        .update(schema.profiles)
        .set({
          data: JSON.stringify(withPreparation(data)),
          updatedAt: now,
        })
        .where(eq(schema.profiles.id, req.profileId));
      // CR-20 + CR-12: a video write-back may have just created
      // auto flavor traits that still have no examples — queue
      // their example generation like link/trial write-backs do.
      // An adopted preview skips this: its example lines were
      // previewed in the same group (自動生成プレビュー方式).
      if (args.status === "completed" && !previewInfo.adopted) {
        await queueFlavorExamplesRequest(ctx, req.profileId, prof[0].name, data);
      }
    } else if (prof[0] && !prof[0].deletedAt && req.kind === "chara_chat_sync") {
      // CR-24 chara_chat_sync write-back: the reflection happened
      // in the TARGET app (its server did the import); the only
      // trace on this profile is the completion time. A completed
      // sync stamps chara_chat_synced_at; a failed one touches no
      // profile field (the failure reason stays on the request).
      // No preparation item exists for this kind.
      if (args.status === "completed") {
        const data = parseData(prof[0].data);
        data.chara_chat_synced_at = now.toISOString();
        // R-10: only the data payload is updated — updatedAt must
        // NOT advance. The target app's differential import keys
        // off the profile's updated_at; advancing it here would
        // make a later bulk import re-send this profile even
        // though nothing about it changed.
        await db
          .update(schema.profiles)
          .set({
            data: JSON.stringify(withPreparation(data)),
          })
          .where(eq(schema.profiles.id, req.profileId));
      }
    }
  }
  // D-4: a completed trial_conversation write-back that carried
  // no greeting leaves the greeting item deriving as pending with
  // no open request behind it — it would sit at 準備中 forever, so
  // fail it with the reason instead. The judgment uses the
  // POST-write-back derivation: a greeting the user typed in the
  // meantime (kept by the F-4 protection) resolves the item as
  // done and nothing happens, and trashed profiles are never
  // failed (the helper guards on deletedAt).
  if (
    args.status === "completed" &&
    req.kind === "trial_conversation" &&
    req.profileId
  ) {
    await failOrphanedPreparationItem(
      ctx,
      req.profileId,
      req.kind,
      "書き戻しに挨拶の例が含まれていませんでした",
    );
  }
  // CR-RL-01: the same rule for link_summary — a completed
  // write-back that carried no summary leaves the link item
  // deriving as pending (links on file, no summary) with no open
  // request behind it, so fail it with the reason instead of
  // letting the guarantee re-queue it on every later save. A
  // write-back that DID carry a summary derives as done and
  // nothing happens (judged on the post-write-back state, like
  // the trial path above).
  if (
    args.status === "completed" &&
    req.kind === "link_summary" &&
    req.profileId
  ) {
    await failOrphanedPreparationItem(
      ctx,
      req.profileId,
      req.kind,
      "書き戻しに要約が含まれていませんでした",
    );
  }
  // 画像登録の必須化: a completed image_generation write-back that
  // carried no registrable image is recorded as a FAILURE (the
  // profile's image item already flipped to failed above), with
  // the reason on the request too, so the request list shows it
  // and the retry path (a fresh request) is the way forward.
  if (imageWriteBackMissing) {
    await db
      .update(schema.generationRequests)
      .set({
        status: "failed",
        reason: IMAGE_WRITEBACK_MISSING_REASON,
        updatedAt: now,
      })
      .where(eq(schema.generationRequests.id, args.request_id));
  }
  // A data_base64 registration drops the bytes from the stored
  // result (they live in blob storage now; see sanitizedImageResult).
  if (sanitizedResult !== null) {
    await db
      .update(schema.generationRequests)
      .set({ result: sanitizedResult, updatedAt: now })
      .where(eq(schema.generationRequests.id, args.request_id));
  }
  // CR-25: a completed image_generation write-back may have just
  // changed the profile's primary image — pre-generate its
  // thumbnail now so the list never has to. When an image was
  // registered, the thumbnail is force-regenerated so no stale
  // cached thumbnail (same-URL re-registration) can keep showing
  // the old picture on the card.
  if (
    args.status === "completed" &&
    req.profileId &&
    (req.kind === "image_generation" || imageRegistered)
  ) {
    const prow = await getRow(ctx, req.profileId).catch(() => null);
    if (prow && !prow.deletedAt)
      await pregeneratePrimaryThumb(ctx, parseData(prow.data), {
        forceThumb: imageRegistered,
      });
  }
  ctx.invalidateQueries();
  return { ok: true };
}

// Record an in-app image generation failure on the profile data: the
// preview becomes failed, and with no representative image the image
// preparation item fails with the same reason. `reason` is the final
// (already capped) text. Callers persist the data themselves.
function markPreviewFailed(data: ProfileData, reason: string): void {
  if (!data.image_preview) return;
  data.image_preview = {
    ...data.image_preview,
    status: "failed",
    error: reason,
    updated_at: new Date().toISOString(),
  };
  if (!hasRepresentativeImage(data)) {
    data.preparation = { ...data.preparation, image: "failed" };
    data.preparation_errors = {
      ...data.preparation_errors,
      image: reason,
    };
  }
}

// Delete an unadopted preview blob unless an adopted image on this
// profile (or any image on another profile) shares the blob key.
async function deletePreviewBlobIfUnreferenced(
  ctx: Ctx,
  data: ProfileData,
  profileId: string,
  blobKey: string | null | undefined,
): Promise<void> {
  if (
    blobKey &&
    !data.images.some((i) => i.blob_key === blobKey) &&
    !(await blobKeyReferencedByOtherProfile(ctx, blobKey, profileId))
  ) {
    try {
      await ctx.blobs.delete(blobKey);
    } catch {
      // Best-effort cleanup; the profile row is the source of truth.
    }
  }
}

// ui_settings key/value access (UI preferences and drafts live there
// because the sandboxed iframe denies localStorage).
async function getUiSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ value: schema.uiSettings.value })
    .from(schema.uiSettings)
    .where(eq(schema.uiSettings.key, key));
  return rows[0]?.value ?? null;
}

async function upsertUiSetting(
  ctx: Ctx,
  key: string,
  value: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.uiSettings)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({
      target: schema.uiSettings.key,
      set: { value, updatedAt: now },
    });
}

async function deleteUiSetting(ctx: Ctx, key: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.uiSettings).where(eq(schema.uiSettings.key, key));
}

// 切り抜き範囲 (representative-image crop): app-internal display
// setting in ui_settings, never in the profile JSON (see the
// ImageCrop note near the schema). Stored as
// { crop: {x,y,w,h}, image_key } so a crop chosen for a replaced
// image is ignored instead of applied to the new one.
async function deleteImageCropSetting(
  ctx: Ctx,
  profileId: string,
): Promise<void> {
  await deleteUiSetting(ctx, imageCropKey(profileId));
}

function parseStoredImageCrop(
  raw: string,
): { crop: ImageCrop; imageKey: string | null } | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const crop = sanitizeImageCropRaw(parsed.crop);
    if (!crop) return null;
    return {
      crop,
      imageKey:
        typeof parsed.image_key === "string" ? parsed.image_key : null,
    };
  } catch {
    return null;
  }
}

// The screens current_view may name (restored after a reload).
function isValidCurrentView(v: string | undefined): boolean {
  return (
    v === "list" ||
    v === "create" ||
    v === "trash" ||
    (v !== undefined && /^detail:[A-Za-z0-9_-]+$/.test(v))
  );
}

// The profile_apply payload queued for the active profile (CR-03) —
// by requestProfileApply (the active card's 「更新を反映」 button) and
// by updateProfile with apply_now=true: image reference, merged
// speech/flavor views, and the acting notes. Key order is part of
// the payload the chat side reads — do not reorder.
function buildProfileApplyPayload(args: {
  name: string;
  profileId: string;
  clean: ProfileData;
  refValue: Awaited<ReturnType<typeof buildReferenceImage>>["ref_value"];
  reference: Awaited<ReturnType<typeof buildReferenceImage>>["reference"];
  primary: ImageEntry | null;
}): string {
  const { name, profileId, clean, refValue: ref_value, reference, primary } =
    args;
  const flavor = mergedFlavorView(clean);
  const portrayalValue = portrayalEffectiveValue(clean);
  return JSON.stringify({
    name,
    image_base: {
      type: clean.image_base.type,
      image_ref: ref_value,
    },
    image_ref: ref_value,
    primary_image: primary
      ? {
          id: primary.id,
          file: primary.file,
          blob_key: primary.blob_key,
          source: primary.source,
          url:
            reference && reference.id === primary.id
              ? reference.url
              : null,
        }
      : null,
    primary_image_file: primary?.file ?? ref_value,
    // CR-28: the single authoritative generation reference,
    // plus the no-substitution contract.
    reference_image: reference,
    reference_image_note: reference ? REFERENCE_IMAGE_NOTE : null,
    // 画像登録の必須化: a generated image must be registered
    // on the profile too, or the card shows nothing.
    profile_id: profileId,
    image_registration_note: SWITCH_IMAGE_REGISTRATION_NOTE,
    speech_style: clean.speech.style,
    speech_tuning: clean.speech.tuning,
    call_user_as: clean.call_user_as,
    // CR-22: the standing address note rides along on every
    // acting payload (see ADDRESS_NOTE).
    address_note: ADDRESS_NOTE,
    // CR-06: the merged (manual-priority) structured speech
    // fields. Stored values already are the merge result, and
    // the chat side treats this as authoritative for tone.
    speech: mergedSpeechView(clean),
    speech_structured: speechStructuredPayload(clean, {
      withStyle: true,
    }),
    speech_sources: { ...clean.speech.sources },
    // CR-07: 「私との関係」 is authoritative for how the avatar
    // treats the user after applying (master/servant, equal
    // friends, … — distance and attitude, not just the name).
    user_relationship: clean.background.user_relationship ?? null,
    background_user_relationship:
      clean.background.user_relationship ?? null,
    // CR-17: tone findings from the reference videos'
    // dialogue — reference material for the applied tone.
    video_notes: clean.background.video_notes ?? null,
    background_video_notes: clean.background.video_notes ?? null,
    // CR-08: the merged flavor setting (manual-priority):
    // the user's level plus the ENABLED traits only. The chat
    // side performs flavor in its replies according to this —
    // level 0 = none, 1-2 = only at key moments, 3 = naturally
    // at milestones, 4-5 = frequently.
    // CR-14: each trait carries effective_frequency; the chat
    // side follows THAT per trait (0 = never show that trait,
    // even when the global level is high).
    flavor,
    flavor_level: clean.flavor.level,
    flavor_traits: flavor.traits,
    flavor_enabled_traits: flavor.traits,
    // CR-19: only when 「演じる時期・状況」 is set — it is the
    // premise for how to act after applying (empty object when
    // unused, so the payload is unchanged then).
    ...portrayalActingFields(clean),
    summary: clean.summary,
    note:
      "アクティブなプロファイルの更新を即時反映してください。口調・名前・呼び方は即時適用し、画像が変わっていれば候補生成→ユーザー選択→セットまで行ってください。user_relationship（私との関係）が指定されている場合は、切り替え後のユーザーへの接し方（距離感・態度）の基準としてそれを正としてください。未指定（null）の場合は背景や呼び方から自然に推定される扱いのままで構いません。video_notes（動画メモ）がある場合は、口調の参考資料として併せて使ってください。flavor（反応・振る舞いの特徴の設定）がある場合は、各項目の実効頻度（effective_frequency = 項目の frequency ?? 全体の level）に従って応答にキャラクターらしい反応・振る舞いの特徴を出してください（実効0=その項目は出さない、1〜2=ここぞの場面だけ、3=節目に自然に、4〜5=頻繁に）。全体の level だけで判断せず、項目ごとの effective_frequency を優先してください。書き戻しは candidate_id と image_ref のみです。" +
      ` ${SWITCH_IMAGE_REGISTRATION_NOTE}` +
      (reference ? ` ${REFERENCE_IMAGE_NOTE}` : "") +
      (portrayalValue
        ? ` ${portrayalActingNote(portrayalValue)}`
        : ""),
  });
}

// Add an image entry to a profile (uploadImage / addImageByUrl share
// this): append, clear candidate_id and the representative-elements
// snapshot when the new image becomes representative (F-7), point
// image_base at it (CR-28 syncImageBaseRef), re-acquire the theme
// color (CR-10, representative only), mark the image preparation
// done, persist, and pre-generate the thumbnail (CR-25). The new
// image becomes representative when makePrimaryArg says so, or when
// no representative exists yet (the first prepared image) — adding
// alone never replaces an existing representative. Returns the new
// image id.
async function addImageEntry(
  ctx: Ctx,
  profileId: string,
  data: ProfileData,
  entry: Omit<ImageEntry, "id" | "is_primary">,
  makePrimaryArg: boolean,
  themeColorCandidate: string | null,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const imageId = newId("im");
  const hadRepresentative = hasRepresentativeImage(data);
  const makePrimary = makePrimaryArg || !hadRepresentative;
  appendImage(data, { id: imageId, ...entry }, makePrimary);
  if (makePrimary) {
    // 切り抜き範囲: a new representative replaces the old one, so
    // its crop resets. A first representative (create form) has no
    // previous one and keeps any crop — the create form writes it
    // via setImageCrop right after registering every image.
    if (hadRepresentative) await deleteImageCropSetting(ctx, profileId);
    data.candidate_id = null;
    // The representative image no longer comes from element
    // generation, so the elements/image mismatch warning stops.
    data.representative_image_elements = null;
  }
  data.image_base = { ...data.image_base, type: "image" };
  // CR-28: the generation reference follows the effective primary
  // entry — the new image when it became primary, the existing
  // primary when it did not.
  syncImageBaseRef(data, true);
  // CR-10: a new representative image re-acquires the theme color
  // from the image — except when the user picked it manually. A
  // non-representative addition leaves the color alone.
  if (makePrimary) applyThemeColorCandidate(data, themeColorCandidate);
  // Registering a replacement image is one of the A-09 alternatives:
  // it clears a previous image-generation failure (D-03).
  data.preparation = { ...data.preparation, image: "done" };
  data.preparation_errors = { ...data.preparation_errors, image: null };
  const withPrep = withPreparation(data);
  await db
    .update(schema.profiles)
    .set({ data: JSON.stringify(withPrep), updatedAt: new Date() })
    .where(eq(schema.profiles.id, profileId));
  // CR-25: pre-generate the new primary image's thumbnail now (for a
  // URL image the original URL stays in the profile JSON untouched —
  // the thumbnail is a separate blob alongside).
  await pregeneratePrimaryThumb(ctx, withPrep);
  return imageId;
}

// M-5: import-time sanitization with warnings. Malformed
// character_relations rows and image_base.elements entries are
// dropped / truncated / converted instead of failing the whole
// import, and every adjustment is reported back so the user can see
// what did not survive. (The schema-level sanitizers apply the same
// rules silently on every other parse path.)
function sanitizeImportedProfileRaw(raw: Record<string, unknown>): {
  raw: Record<string, unknown>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const out: Record<string, unknown> = { ...raw };
  if ("character_relations" in raw) {
    const relations = raw.character_relations;
    if (!Array.isArray(relations)) {
      warnings.push(
        "他キャラとの関係の形式が正しくなかったため、読み飛ばしました。",
      );
      out.character_relations = [];
    } else {
      const kept: CharacterRelation[] = [];
      relations.forEach((row, i) => {
        const label = `他キャラとの関係の${i + 1}件目`;
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          warnings.push(`${label}は形式が正しくなかったため、除外しました。`);
          return;
        }
        const r = row as Record<string, unknown>;
        const targetName =
          typeof r.target_name === "string" ? r.target_name.trim() : "";
        if (!targetName) {
          warnings.push(
            `${label}は相手の名前がなかったため、除外しました。`,
          );
          return;
        }
        if (targetName.length > 200)
          warnings.push(
            `${label}（${targetName.slice(0, 20)}…）の相手の名前を200文字に切り詰めました。`,
          );
        if ("attitude" in r && typeof r.attitude !== "string")
          warnings.push(
            `${label}（${targetName.slice(0, 20)}）の態度・接し方は文字列でなかったため、空にしました。`,
          );
        else if (typeof r.attitude === "string" && r.attitude.length > 2000)
          warnings.push(
            `${label}（${targetName.slice(0, 20)}）の態度・接し方を2000文字に切り詰めました。`,
          );
        if ("target_character_id" in r) {
          const id = r.target_character_id;
          if (
            typeof id === "string" &&
            /^\d+$/.test(id.trim()) &&
            Number(id.trim()) > 0
          )
            warnings.push(
              `${label}（${targetName.slice(0, 20)}）の相手IDを文字列から数値に直しました。`,
            );
          else if (
            id !== null &&
            !(typeof id === "number" && Number.isInteger(id) && id > 0)
          )
            warnings.push(
              `${label}（${targetName.slice(0, 20)}）の相手IDが正しくなかったため、空にしました。`,
            );
        }
        if ("always_include" in r && typeof r.always_include !== "boolean")
          warnings.push(
            `${label}（${targetName.slice(0, 20)}）の「常に含める」は真偽値でなかったため、オフにしました。`,
          );
        const clean = sanitizeCharacterRelationRaw(row);
        if (clean) kept.push(clean);
      });
      if (kept.length > CHARACTER_RELATIONS_LIMIT) {
        warnings.push(
          `他キャラとの関係が上限の${CHARACTER_RELATIONS_LIMIT}件を超えていたため、${kept.length - CHARACTER_RELATIONS_LIMIT}件を除外しました。`,
        );
        kept.length = CHARACTER_RELATIONS_LIMIT;
      }
      out.character_relations = kept;
    }
  }
  const imageBase = raw.image_base;
  if (imageBase && typeof imageBase === "object" && !Array.isArray(imageBase)) {
    const base = imageBase as Record<string, unknown>;
    if ("elements" in base) {
      const elements = base.elements;
      if (!elements || typeof elements !== "object" || Array.isArray(elements)) {
        warnings.push(
          "外見の特徴の形式が正しくなかったため、読み飛ばしました。",
        );
        out.image_base = { ...base, elements: {} };
      } else {
        const clean: Record<string, string> = {};
        for (const [key, value] of Object.entries(
          elements as Record<string, unknown>,
        )) {
          if (typeof value !== "string") {
            warnings.push(
              `外見の特徴「${key}」は文字列でなかったため、除外しました。`,
            );
            continue;
          }
          const limit = ELEMENT_VALUE_LIMITS[key] ?? 1000;
          if (value.length > limit)
            warnings.push(
              `外見の特徴「${key}」を${limit}文字に切り詰めました。`,
            );
          clean[key] = value.slice(0, limit);
        }
        out.image_base = { ...base, elements: clean };
      }
    }
  }
  return { raw: out, warnings: warnings.slice(0, 500) };
}

export const Actions = {
  listProfiles: defineAction({
    description:
      "Lists avatar profiles (not deleted) in the requested sort order, plus the active profile id and the switch requests for the list panel: every open (pending/processing) request for a non-trashed profile, however old, merged with the latest 5 requests overall as history — an open request is never pushed out by newer ones. CR-25: the list form is lightweight — each profile carries only its primary image entry (with a server-generated WebP thumbnail URL, max 768px, in thumb_url alongside the original url), long background text / link summaries are truncated to the excerpts the list and focus views show, avatar_memory / video_notes are emptied, and pending-request counts are computed with two batched queries for the whole list. Use getProfile for a profile's full body. When no default profile (is_default) exists yet — a fresh environment — the default 「Muse」 profile with the Jolly image is registered automatically before listing (idempotent; an existing default is never touched).",
    request: z.object({
      sort: z.enum(["last_used", "name", "created"]).default("last_used"),
      // Category filter: when set, only profiles assigned to this
      // category or one of its descendants are listed.
      category_id: z.string().min(1).optional(),
    }),
    response: z.object({
      profiles: z.array(profileOutSchema),
      active_id: z.string().nullable(),
      switch_requests: z.array(switchRequestOut),
      // True only right after the default profile was seeded in a
      // fresh environment and until the user closes the first-run
      // guide (dismissFirstRunGuide); false everywhere else.
      first_run_guide: z.boolean(),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      // F-12: lazily purge trash entries past the 30-day retention.
      await purgeExpiredTrash(ctx);
      // A fresh environment gets the default 「Muse」 profile (Jolly
      // image included) registered on first open; a no-op once a
      // default profile exists.
      await ensureDefaultProfile(ctx);
      const db = ctx.db<typeof schema>();
      const allRows = await db
        .select()
        .from(schema.profiles)
        .where(isNull(schema.profiles.deletedAt));
      // Category assignments for the whole list in two queries; they
      // drive both the category filter and each profile's output.
      const catInfoByProfile = await categoryInfoForProfiles(
        ctx,
        allRows.map((r) => r.id),
      );
      let rows = allRows;
      if (args.category_id) {
        const cats = await loadCategories(ctx);
        const wanted = categoryDescendantIds(cats, args.category_id);
        wanted.add(args.category_id);
        rows = allRows.filter((r) =>
          (catInfoByProfile.get(r.id)?.ids ?? []).some((cid) =>
            wanted.has(cid),
          ),
        );
      }
      const sorted = [...rows].sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        if (args.sort === "name") return a.name.localeCompare(b.name, "ja");
        if (args.sort === "created")
          return b.createdAt.getTime() - a.createdAt.getTime();
        const au = a.lastUsedAt?.getTime() ?? a.updatedAt.getTime();
        const bu = b.lastUsedAt?.getTime() ?? b.updatedAt.getTime();
        return bu - au;
      });
      // CR-25: pending counts for the whole list from two batched
      // queries (previously two queries PER profile in toProfileOut).
      // S6 (R-4): those batched counts now come from
      // openCountsByProfile, whose reads fetch only the open rows in
      // SQL (R-1) and whose counting keeps the countOpen filter.
      const countsByProfile = await openCountsByProfile(ctx);
      const generatedRefsByProfile = await generatedImageRefsByProfile(
        ctx,
        sorted.map((r) => r.id),
      );
      const profiles = await Promise.all(
        sorted.map((r) =>
          toProfileOut(ctx, r, {
            light: true,
            counts: countsByProfile.get(r.id) ?? ZERO_PENDING_COUNTS,
            catInfo: catInfoByProfile.get(r.id),
            generatedRefs: generatedRefsByProfile.get(r.id) ?? new Set<string>(),
          }),
        ),
      );
      const active = rows.find((r) => r.isActive);
      // The switch-request panel must never lose an OPEN request:
      // taking only the latest 5 rows pushed an old pending switch
      // (デデデ大王(アニメ), 2026-12-02) out of the list screen once
      // five newer switches had been made, so it looked gone while
      // still pending. Return every open request (for non-trashed
      // profiles, matching listPendingSwitchRequests' F-8 rule)
      // merged with the latest 5 rows overall as history.
      const latestReqRows = await db
        .select()
        .from(schema.switchRequests)
        .orderBy(desc(schema.switchRequests.createdAt))
        .limit(5);
      const openReqRows = await db
        .select()
        .from(schema.switchRequests)
        .where(
          openStatusWhere(schema.switchRequests.status),
        )
        .orderBy(desc(schema.switchRequests.createdAt));
      const liveProfileIds = new Set(allRows.map((r) => r.id));
      const reqById = new Map(latestReqRows.map((r) => [r.id, r]));
      for (const r of openReqRows) {
        if (liveProfileIds.has(r.profileId)) reqById.set(r.id, r);
      }
      const reqRows = [...reqById.values()].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
      );
      const switch_requests = await toSwitchOutMany(ctx, reqRows);
      return {
        profiles,
        active_id: active?.id ?? null,
        switch_requests,
        first_run_guide: await firstRunGuidePending(ctx),
      };
    },
  }),

  getProfile: defineAction({
    description:
      "Returns one avatar profile by id (including trashed ones). CR-25: the primary image entry also carries thumb_url (server-generated WebP thumbnail, max 768px) alongside the original url; all other fields are the full stored profile.",
    request: z.object({ id: z.string().min(1) }),
    response: z.object({ profile: profileOutSchema }),
    privileged: [privileged.makeThumbnail],
    async handler(ctx, args) {
      const row = await getRow(ctx, args.id);
      // Opening the detail screen is a natural moment to re-kick
      // this profile's stalled in-app auto-generation requests
      // (10+ minutes pending; scoped to this profile only).
      if (!row.deletedAt)
        await kickStaleAutoGenerationRequests(ctx, args.id);
      return { profile: await toProfileOut(ctx, row) };
    },
  }),

  createProfile: defineAction({
    description:
      "Creates a new avatar profile from the create/edit form input and returns its id. CR-10: data.theme_color / theme_color_source carry the theme color — auto (acquired from the representative image's dominant color or inferred from the appearance elements), manual (user-picked, never auto-overwritten), or default (fallback color). 自動生成ボタン化 (2026-12-21): creation queues NO auto-generation — no link_summary / trial_conversation / flavor_examples / video_transcript request is created by saving (video_transcript_request_id is always null now, kept for response compatibility); the generation inputs present at creation are recorded in data.auto_generation_stale as 未生成, and generation starts only when the user presses the create/edit screen's 「自動生成」 button — which now generates a preview from the form input without saving (startAutoGenerationPreview), adopted into the profile when the user saves (applyAutoGenerationPreview) — or an explicit per-item retry. CR-24: with sync_to_chara_chat=true (the form's 「キャラチャットに反映する」 checkbox), the value is stored as the profile's chara_chat_sync preference, but createProfile itself queues no chara_chat_sync request and always returns chara_chat_sync_request_id / chara_chat_target_slug as null: the actual queueing happens only after the create form's follow-up steps (image registration) have completed, when the client calls createGenerationRequest(kind: \"chara_chat_sync\") — that call discovers the receiver under the interop contract (primarily an app publishing the getAvatarReceiverInfo self-introduction, whose protocol response the mediator verifies before pushing; fallback an app publishing all of importCharactersBulk / getImportStates / getImportStatus), queues exactly one request (mediator kicked immediately; payload carries the DISCOVERED target slug), so the reflection carries the finished profile. Creation itself is unaffected either way.",
    request: profileInputSchema.extend({
      // Create-screen draft image (see startDraftImageGeneration):
      // true (the user adopted the preview on the create screen)
      // registers the ready draft preview in the new profile's image
      // list during creation — the client makes the effective
      // representative primary with its follow-up registrations;
      // false (the create form always sends one of the two) discards
      // the unadopted preview. Either way the draft slot is cleared.
      // Absent = not the create form; the slot is left alone. Saving
      // never starts a generation by itself.
      register_draft_image: z.boolean().optional(),
      // Edit-form duplication passes true: the copy keeps the
      // auto_generation_stale flags carried in data (the original's
      // 未生成 state) instead of createProfile marking every present
      // input stale as it does for a genuinely new profile.
      preserve_auto_generation_stale: z.boolean().optional(),
    }),
    response: z.object({
      id: z.string(),
      video_transcript_request_id: z.string().nullable(),
      // CR-24: always null from createProfile — the sync queueing is
      // deferred to the client's createGenerationRequest call after
      // the create form's follow-up steps (R-4). Kept in the response
      // shape for compatibility.
      chara_chat_sync_request_id: z.string().nullable(),
      chara_chat_target_slug: z.string().nullable(),
    }),
    privileged: [privileged.findProfileImportTarget, privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      // Validate the draft preview BEFORE inserting, so a missing /
      // unfinished preview fails the save without leaving a profile
      // behind that the user would duplicate by retrying.
      const draft =
        args.register_draft_image === undefined
          ? null
          : await loadDraftImage(ctx);
      if (args.register_draft_image) {
        if (!draft || draft.status !== "ready" || !draft.blob_key)
          throw new Error(
            "生成プレビューがありません。「画像を生成」で作ってから保存してください。",
          );
        if (!(await ctx.blobs.head(draft.blob_key)))
          throw new Error(
            "生成プレビュー画像が見つかりません。もう一度「画像を生成」してください。",
          );
      }
      const dataIn: ProfileData = {
        ...(args.sync_to_chara_chat === undefined
          ? args.data
          : { ...args.data, chara_chat_sync: args.sync_to_chara_chat }),
        // 自動生成ボタン化: a new profile's generation inputs start
        // out 未生成 — saving queues nothing, and these flags drive
        // the 「未生成の変更があります」 notice next to the edit
        // screen's 「自動生成」 button until it is pressed.
        ...(args.preserve_auto_generation_stale
          ? {}
          : {
              auto_generation_stale: {
                background: args.data.background.text.trim().length > 0,
                links: args.data.background.links.some((l) => l.trim()),
                video: (args.data.background.video_urls ?? []).some((u) =>
                  u.trim(),
                ),
                portrayal: !!args.data.background.portrayal_focus?.trim(),
                memory_repair: false,
              },
            }),
      };
      const id = await insertProfile(ctx, args.name, dataIn, { favorite: args.favorite });
      if (args.register_draft_image && draft?.blob_key) {
        const db = ctx.db<typeof schema>();
        const row = await getRow(ctx, id);
        const data = parseData(row.data);
        const registered = await registerGeneratedImage(ctx, id, data, {
          blob_key: draft.blob_key,
        });
        if (registered.ok) {
          data.representative_image_elements = { ...draft.elements };
          await db
            .update(schema.profiles)
            .set({
              data: JSON.stringify(withPreparation(data)),
              updatedAt: new Date(),
            })
            .where(eq(schema.profiles.id, id));
        }
      }
      if (args.register_draft_image !== undefined) {
        // The draft belonged to this creation attempt either way:
        // registered above (adopted), or deliberately not used
        // (unadopted preview). Clear the slot so the next create
        // screen does not resurrect a stale preview.
        await saveDraftImage(ctx, null);
        if (!args.register_draft_image)
          await deleteDraftBlobIfUnreferenced(ctx, draft?.blob_key ?? null);
      }
      if (args.category_ids !== undefined) {
        await setProfileCategoryIds(ctx, id, args.category_ids);
      }
      // Saving never starts auto-generation (自動生成ボタン化): only
      // the form's 「自動生成」 button does, so the only post-creation
      // step here is CR-25 thumbnail pre-generation. CR-24
      // chara_chat_sync is likewise deferred (R-4): the create form's
      // follow-up steps come first, and the client queues the sync
      // itself at the end via createGenerationRequest, so both sync
      // fields stay null.
      await pregeneratePrimaryThumb(
        ctx,
        parseData((await getRow(ctx, id)).data),
      );
      ctx.invalidateQueries();
      return {
        id,
        video_transcript_request_id: null,
        chara_chat_sync_request_id: null,
        chara_chat_target_slug: null,
      };
    },
  }),

  registerProfile: defineAction({
    description:
      "Registers a profile made outside this app (auto-save path for the chat agent). Unlike the create form's save (createProfile, which queues no auto-generation since 自動生成ボタン化), registration still queues the preparation auto-generation (link_summary / trial_conversation / flavor_examples / video_transcript as needed) so a chat-made avatar completes itself. If a non-deleted profile with the same name already exists, returns duplicate:true with the existing id instead of creating a copy. CR-24: sync_to_chara_chat behaves as in createProfile (stored as the chara_chat_sync preference; a chara_chat_sync request is queued only for a newly registered profile and only when an import target is discovered).",
    request: profileInputSchema,
    response: z.object({
      id: z.string(),
      duplicate: z.boolean(),
      chara_chat_sync_request_id: z.string().nullable(),
    }),
    privileged: [privileged.findProfileImportTarget, privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.profiles.id })
        .from(schema.profiles)
        .where(
          and(
            eq(schema.profiles.name, args.name),
            isNull(schema.profiles.deletedAt),
          ),
        )
        .limit(1);
      if (existing[0])
        return {
          id: existing[0].id,
          duplicate: true,
          chara_chat_sync_request_id: null,
        };
      const data: ProfileData = {
        ...args.data,
        ...(args.sync_to_chara_chat === undefined
          ? {}
          : { chara_chat_sync: args.sync_to_chara_chat }),
        origin: { ...args.data.origin, type: "auto_saved" },
      };
      const id = await insertProfile(ctx, args.name, data);
      if (args.category_ids !== undefined) {
        await setProfileCategoryIds(ctx, id, args.category_ids);
      }
      // Post-creation queueing (the video_transcript request id is
      // not part of this response).
      const { charaSyncRequestId } = await runPostCreateTasks(
        ctx,
        id,
        !!args.sync_to_chara_chat,
      );
      ctx.invalidateQueries();
      return { id, duplicate: false, chara_chat_sync_request_id: charaSyncRequestId };
    },
  }),

  updateProfile: defineAction({
    description:
      "Partially updates a profile's editable fields, first saving the previous version into its history (latest 20 kept). Fields the payload leaves empty keep their stored values (D-02): images, greeting, link_summary, avatar_memory, candidate_id, summary, background text/links, call_user_as, speech style, and the whole image_base (type, image_ref, and all 14 elements (including 自由記述, the free-text appearance notes) — a default-stub image_base never overwrites a stored one). List a field in allow_clear to clear it intentionally (\"image_base\" / \"elements\" / \"elements:<key>\" / \"image_ref\" address the image base). 自動生成ボタン化 (2026-12-21): saving queues NO auto-generation (link_summary / trial_conversation / flavor_examples / video_transcript) and runs no preparation guarantee; changed generation inputs (background text, links, video URLs, portrayal_focus) are recorded in data.auto_generation_stale as 未生成, and generation starts only from the edit screen's 「自動生成」 button — preview-based (startAutoGenerationPreview from the form input, adopted on save via applyAutoGenerationPreview) — or an explicit per-item retry. link_summary_requeued / flavor_examples_request_id / video_transcript_request_id / background_regen_request_id in the response are therefore always false/null now (kept for compatibility). CR-03: with apply_now=true the save also queues exactly one immediate-apply request — a profile_apply generation request (payload: image_ref, primary image, name, speech style, call_user_as) when the profile is active, or a normal switch request when it is not; apply_kind/apply_request_id in the response report which. apply_now=false (default) is save-only. CR-04: apply_phrase carries the canned phrase for that request (paste it into chat to trigger it). CR-06: speech carries structured fields (structured.first_person/second_person/memo plus top-level call_user_as and speech.style (a legacy structured.catchphrase value is folded into speech.style as a 特徴的な言い回し line and the compat key is nulled)) with per-field sources (speech.sources: auto/manual/null); values changed through this action become manual and are protected from generation write-backs, empty speech fields keep stored values unless listed in allow_clear (speech_first_person / speech_second_person / speech_catchphrase / speech_memo), and the profile_apply payload includes the merged speech fields (speech / speech_structured / speech_sources). character_relations （他キャラとの関係, editable in this app edit form as well as on the character-chat side) is preserved on empty (allow_clear: \"character_relations\" clears it), and greeting_source / background.video_notes_source record whether the greeting / 動画メモ was authored manually (protected from automatic regeneration) or generated. CR-07: background.user_relationship is the optional 「私との関係」 (what the user is to this character — master, friend, …); it is preserved on empty like the other background fields (allow_clear: \"user_relationship\" clears it intentionally), is carried in link_summary payloads and in the profile_apply payload (user_relationship / background_user_relationship), and switch requests expose it on their output for the chat side. CR-08: data.flavor is the 反応・振る舞いの特徴の設定 {level 0-5 (default 3), traits[{id, label, examples[], scenes[], enabled, source auto/manual}]}; traits added/changed through this action become manual (protected from generation write-backs), an empty traits payload keeps the stored flavor unless allow_clear lists \"flavor_traits\", and the profile_apply payload includes the merged flavor (flavor / flavor_level / flavor_traits / flavor_enabled_traits: level + enabled traits only). CR-10: data carries theme_color (#rrggbb) + theme_color_source (auto/manual/default); a manual theme color is never overwritten by automatic acquisition or stub payloads (list \"theme_color\" in allow_clear when the user changed it or returned it to automatic on purpose), and a still-default profile is initialized from its appearance elements on read. CR-14: each flavor trait also carries frequency (0-5 or null; null = follow the global level, a number overrides it for that trait only, same stage meanings as the global bar). Switch output, profile_apply payloads, and generation payloads carry per-trait effective_frequency (frequency ?? level) and frequency_is_custom; a trait with effective_frequency 0 is handed over with 0 explicitly and must be treated like a disabled trait (never shown). Legacy traits parse with frequency null, so existing profiles behave exactly as before. CR-12: each flavor trait carries auto_examples (「例文を自動作成」); a trait with auto_examples on and no examples is 未生成 until the 「自動生成」 button queues its flavor_examples request (payload: target traits plus speech, summary, background summary, and user_relationship as context). CR-17: background carries video_urls (参考動画URL, kept separate from links), video_notes (tone findings from the videos' dialogue), unreadable_videos, and video_processed_urls; video_urls are preserved on empty like links (allow_clear: \"video_urls\" clears them intentionally) and the generation-managed video fields survive stub payloads. A video URL no transcript attempt has covered stays 未生成 until the 「自動生成」 button queues its video_transcript request; the profile_apply payload and link_summary payloads carry video_notes as tone reference material. CR-23: video_urls may include YouTube playlist URLs (youtube.com/playlist?list=…); they are stored like any other video URL, and the video_transcript payload flags them (playlist_urls + playlist_note) so the chat side transcribes every video in the list. CR-19: background.portrayal_focus is the optional 「演じる時期・状況」 (a specific portrayal/situation to bias toward — 中学生の時のみ / 闇落ちした状態 / もしものif設定 etc.); it is preserved on empty like user_relationship (allow_clear: \"portrayal_focus\" clears it intentionally). Only when set: generation payloads carry portrayal_focus + portrayal_focus_note (use ONLY the material matching that portrayal/situation; for videos pick the matching chapters/segments; if nothing matches, report that in the write-back instead of filling from other states), and the profile_apply payload carries it with the acting premise (respond in that portrayal/situation). When empty, no portrayal keys or bias instructions appear anywhere and behavior is exactly as before. CR-20: when portrayal_focus actually changes in a save (set, changed, or cleared), the change is marked 未生成 (auto_generation_stale.portrayal) — the next 「自動生成」 press re-queues link_summary (when links exist) and video_transcript with force (already-processed videos included, when reference videos exist) under the new bias; an unchanged value marks nothing. CR-21: background also carries the portrayal check state (portrayal_focus_status: unknown/ok/failed, portrayal_focus_failure_reason, portrayal_focus_checks {link_summary, video_transcript: match/no_match/null}) — it is generation-managed (write-backs and this action's reset are the only writers; payloads cannot set it). When portrayal_focus actually changes, the state resets to unknown with no checks and no reason, and the next auto-generation queue re-judges it. While the state is failed, the bias is inactive: the profile_apply payload built here carries no portrayal keys, exactly like an unused field. CR-21 addendum: CLEARING portrayal_focus (empty value + allow_clear) counts as a change exactly like setting/editing it — including while the state is failed, the reset and the 未生成 marking always happen together, so the full-material write-backs from the next 「自動生成」 press restore link_summary / video_notes to normal content and the failed state/badge clears. CR-21 addendum 2: the set → cleared transition is additionally a repair trigger for avatar_memory — it is remembered as auto_generation_stale.memory_repair, and the next link_summary / video_transcript queue (「自動生成」 button or retry) carries the current avatar_memory with avatar_memory_repair: true and an instruction to remove any elements written into the memory because of the removed specification (keeping all other facts) and return the repaired text as the write-back's avatar_memory. A save where portrayal_focus does not actually change marks no repair, and profiles that never had a focus are completely unaffected. CR-22: the profile_apply payload queued with apply_now=true always carries address_note — the standing instruction on how to address the user (呼びかけ・一般的な二人称の使い方), for every profile regardless of its call_user_as / second_person settings; it is a handover note only and changes no stored profile data. CR-24: the request also accepts sync_to_chara_chat (the edit form's 「キャラチャットに反映する」 checkbox): when present it becomes the stored data.chara_chat_sync preference (an absent value preserves the stored preference; a payload leaving the data field null likewise), and when true this save additionally queues (or refreshes) exactly one chara_chat_sync generation request for the profile — but only when a receiver app is discovered in this environment under the interop contract (primarily an app publishing the getAvatarReceiverInfo self-introduction, whose protocol response the mediator verifies before pushing; fallback an app publishing all of importCharactersBulk / getImportStates / getImportStatus; no fixed destination); the request payload and the kicked mediator carry the DISCOVERED target slug, and chara_chat_sync_request_id / chara_chat_target_slug in the response report the outcome (both null when off, absent, trashed, or no target found). data.chara_chat_synced_at is write-back-managed (only a completed chara_chat_sync write-back sets it) and survives every payload. CR-28: while the profile has images, image_base.image_ref is not an independent value — after the merge it is re-derived from the effective primary image entry (its blob_key ?? file), so a stale image_ref carried by the payload (e.g. the edit form's load-time value for an image the user has since deleted) cannot survive the save; the profile_apply payload likewise resolves its generation reference from the current primary image (reference_image — uploads carry an openable url alongside the internal blob_key) and carries reference_image_note, which forbids substituting any other image found in the profile and requires a failed write-back when the reference cannot be obtained. F-1: after the save, any still-pending trial_conversation request for the profile has its tone material (structured speech, call_user_as, user_relationship, flavor, tuning) rebuilt in place from the just-saved profile — status unchanged, no new request, processing requests stay frozen; its base_greeting pin (F-4) is preserved. F-3: the request may carry avatar_memory_revision (the revision the edit form loaded); when it is older than the stored revision and the submitted avatar_memory differs from the stored one, the memory change is ignored and the stored memory kept (other fields save as usual) — an intentional clear via allow_clear still applies, and callers sending no revision are unaffected. F-5: with sync_to_chara_chat=false, the profile's still-pending chara_chat_sync requests are deleted (processing ones are untouched). F-6: the save maintains deletion records (data.deletion_records: catchphrases / flavor_labels / flavor_examples) — auto catchphrase items, auto flavor traits, and generated example lines that this save removed are recorded so generation write-backs cannot resurrect them, and manually re-entering the same content releases its record; a trait whose generated examples the user emptied (record present) is no longer a flavor_examples target. F-11: when the save leaves background.video_urls empty, background.video_notes and video_processed_urls are cleared with them (matching the all-links-removed behavior for link_summary). CR-29: every link_summary payload carries the standard two-stage fetch instruction (fetch_policy two_stage_text_then_browser + link_fetch_note / fetch_fallback_note, also inside note) — stage 1 is the existing text fetch, stage 2 is a real browser for any URL stage 1 could not read, and a URL may be written back as unreadable only after both stages failed, with both stages' failure details in the reason; the transcript variant rides on every video_transcript payload, for every profile. D-2: link_summary payloads are assembled by the shared buildLinkSummaryPayload. CR-32: when the save actually changes background.text （人物設定） to a non-empty value, the change is marked 未生成 (auto_generation_stale.background) instead of queueing a regeneration — the 「自動生成」 button then previews the trial_conversation regeneration (adopted on save) (regenerate_from_background: true, updated text, re-inference instruction, base_greeting pinned per F-4) so the auto-input fields （口調・挨拶の例・反応・振る舞いの特徴） are re-inferred from the updated text; a still-pending trial request instead gets its payload refreshed by this save (F-1) and covers the change. The preparation derivation is unchanged: a greeting already on file stays done while regeneration is 未生成 or waiting.",
    request: z.object({
      id: z.string().min(1),
      name: z.string().trim().min(1).max(100),
      data: profileDataSchema,
      favorite: z.boolean().optional(),
      change_label: z.string().max(200).default("編集"),
      // Field names the caller intentionally cleared (e.g. the UI's
      // 過去の出来事・思い出リセット, or a textarea the user emptied on purpose).
      // Listed fields are exempt from the preserve-on-empty merge (D-02).
      allow_clear: z.array(z.string().max(50)).max(40).default([]),
      // CR-03: false = 保存のみ (applies at the next switch). true =
      // 保存して今すぐ反映: for the ACTIVE profile exactly one
      // profile_apply generation request is queued; for a non-active
      // profile a normal switch request is queued instead.
      apply_now: z.boolean().default(false),
      // CR-24: the edit form's 「キャラチャットに反映する」 checkbox.
      // When present, the value becomes the profile's stored
      // chara_chat_sync preference; when true, this save also queues a
      // chara_chat_sync request (mediator kicked) — but only if an app
      // publishing the profile-import interface is discovered in this
      // environment. When absent (agent-side stub saves), the stored
      // preference is preserved and nothing is queued.
      sync_to_chara_chat: z.boolean().optional(),
      // F-3: the avatar_memory revision the edit form loaded with the
      // profile. When it is older than the stored revision and the
      // submitted avatar_memory differs from the stored one, the
      // memory change is ignored (the stored, newer memory is kept)
      // while every other field saves as usual — a form opened before
      // a generation repair landed cannot roll the memory back.
      // Callers that send no revision save exactly as before.
      avatar_memory_revision: z.number().int().min(0).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      link_summary_requeued: z.boolean(),
      // CR-12: id of the flavor_examples request this save queued or
      // refreshed (null when no trait needs auto-generated examples).
      flavor_examples_request_id: z.string().nullable(),
      // CR-17: id of the video_transcript request this save queued or
      // refreshed (null when no reference video is unprocessed).
      video_transcript_request_id: z.string().nullable(),
      apply_kind: z
        .enum(["profile_apply", "switch"])
        .nullable(),
      apply_request_id: z.string().nullable(),
      // CR-04: the canned phrase for the queued request (apply or switch),
      // so the UI can show it with a copy button right after saving. The
      // user pastes it into chat as the formal trigger.
      apply_phrase: z.string().nullable(),
      // CR-24: id of the chara_chat_sync request this save queued or
      // refreshed, and the discovered target app's slug (both null when
      // the checkbox was off/absent or no import target was found).
      chara_chat_sync_request_id: z.string().nullable(),
      chara_chat_target_slug: z.string().nullable(),
      // CR-32: id of the trial_conversation regeneration request this
      // save queued or refreshed because background.text actually
      // changed to a non-empty value, and its canned phrase (both null
      // when the text did not change, was cleared, or the profile is
      // trashed).
      background_regen_request_id: z.string().nullable(),
      background_regen_phrase: z.string().nullable(),
    }),
    privileged: [privileged.findProfileImportTarget, privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      link_summary_requeued: boolean;
      flavor_examples_request_id: string | null;
      video_transcript_request_id: string | null;
      apply_kind: "profile_apply" | "switch" | null;
      apply_request_id: string | null;
      apply_phrase: string | null;
      chara_chat_sync_request_id: string | null;
      chara_chat_target_slug: string | null;
      background_regen_request_id: string | null;
      background_regen_phrase: string | null;
    }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.id);
      const before = parseData(row.data);
      await pushHistory(ctx, row, args.change_label);
      // Partial update (D-02/R-01): anything the payload did not carry
      // (images and image_base above all) keeps its stored value. The
      // merge runs BEFORE the link-change check so a payload that left
      // the links empty (and therefore kept the stored ones) is not
      // mistaken for a link change.
      const merged = mergePreservingManagedFields(before, args.data, args.allow_clear);
      // 切り抜き範囲: if this save changes WHICH image is the
      // representative, the crop chosen for the old image resets
      // (app-internal display setting; the profile JSON never
      // carries it). The ordinary edit-form save keeps the same
      // representative and never touches the setting here — the
      // form writes a changed crop via setImageCrop after saving.
      {
        const beforeKey = representativeImageKey(before);
        if (beforeKey && beforeKey !== representativeImageKey(merged)) {
          await deleteImageCropSetting(ctx, args.id);
        }
      }
      // CR-24: an explicitly passed checkbox state becomes the stored
      // preference (the merge above only preserves it when the payload
      // left it unset). Queueing happens after the save, below.
      if (args.sync_to_chara_chat !== undefined) {
        merged.chara_chat_sync = args.sync_to_chara_chat;
      }
      // F-3 (TC-N05): stale-form protection for avatar_memory. When
      // the form's loaded revision is older than the stored one — a
      // generation write-back (the CR-21 repair) changed the memory
      // while the form was open — and the submitted memory differs
      // from the stored one, the memory change is ignored and the
      // stored memory is kept; every other field saves as usual. An
      // intentional clear (allow_clear lists "avatar_memory", e.g.
      // the 過去の出来事・思い出リセット） is an explicit user decision in THIS
      // save, not a stale echo, so it still applies. Callers that
      // send no revision are unaffected.
      if (
        args.avatar_memory_revision !== undefined &&
        !args.allow_clear.includes("avatar_memory") &&
        args.avatar_memory_revision < (before.avatar_memory_revision ?? 0) &&
        merged.avatar_memory !== before.avatar_memory
      ) {
        merged.avatar_memory = before.avatar_memory;
      }
      // F-6 (TC-12/14/15a): deletion-record (tombstone) bookkeeping
      // for this save. The merge above seeded merged.deletion_records
      // from the stored records; now compare the pre-save profile
      // (`before`) with the merged result:
      // - an AUTO catchphrase item / flavor trait that existed before
      //   and is gone after the merge is recorded as deleted, so later
      //   generation write-backs cannot resurrect it through their
      //   union merges; a generated EXAMPLE line is recorded the same
      //   way regardless of its trait's source (auto or manual —
      //   TC-15a retest: generated lines also live on manual traits);
      // - content the user manually re-entered in this save (a manual
      //   catchphrase containing the item, a manual trait with the
      //   label, a manual example line) releases its record.
      {
        const records = {
          catchphrases: [...(merged.deletion_records?.catchphrases ?? [])],
          flavor_labels: [...(merged.deletion_records?.flavor_labels ?? [])],
          flavor_examples: Object.fromEntries(
            Object.entries(merged.deletion_records?.flavor_examples ?? {}).map(
              ([label, lines]) => [label, [...lines]],
            ),
          ),
        };
        // Same item splitting as the write-back merge (both "／" and
        // newlines), so deletion-record comparisons never depend on
        // which separator form a value happens to be in. Characteristic
        // phrases live in speech.style's 特徴的な言い回し line now, so
        // both the legacy field and the style line are compared.
        // --- additions: auto content that disappeared in this save ---
        if (
          before.speech.sources.catchphrase === "auto" ||
          before.speech.sources.style === "auto"
        ) {
          const afterItems = new Set([
            ...splitCatchphraseItems(merged.speech.structured.catchphrase),
            ...splitStyle(merged.speech.style).items,
          ]);
          for (const item of [
            ...splitCatchphraseItems(before.speech.structured.catchphrase),
            ...splitStyle(before.speech.style).items,
          ]) {
            if (!afterItems.has(item) && !records.catchphrases.includes(item))
              records.catchphrases.push(item);
          }
        }
        const afterTraitsByLabel = new Map(
          merged.flavor.traits.map((t) => [t.label, t]),
        );
        for (const t of before.flavor.traits) {
          const after = afterTraitsByLabel.get(t.label);
          // The LABEL record stays auto-only: a manual trait is the
          // user's own entry, and a write-back never resurrects manual
          // traits anyway (manual labels win in applyAutoFlavorTraits).
          if (
            t.source === "auto" &&
            !after &&
            !records.flavor_labels.includes(t.label)
          )
            records.flavor_labels.push(t.label);
          // F-6 follow-up (TC-15a retest): EXAMPLE records apply to
          // traits of EITHER source. A generated example line can sit
          // on a manual trait (the flavor_examples write-back stores
          // lines without changing the trait's source), and deleting
          // such a line in an edit save must tombstone it exactly like
          // an auto trait's line — otherwise the trait looks empty,
          // gets auto-re-queued, and the write-back resurrects the
          // line the user just removed.
          const afterExamples = new Set(after?.examples ?? []);
          const missing = t.examples.filter((e) => !afterExamples.has(e));
          if (missing.length > 0) {
            const current = records.flavor_examples[t.label] ?? [];
            records.flavor_examples[t.label] = [
              ...new Set([...current, ...missing]),
            ].slice(0, 10);
          }
        }
        // --- releases: the same content manually re-entered ---
        if (
          merged.speech.sources.catchphrase === "manual" ||
          merged.speech.sources.style === "manual"
        ) {
          const items = new Set([
            ...splitCatchphraseItems(merged.speech.structured.catchphrase),
            ...splitStyle(merged.speech.style).items,
          ]);
          records.catchphrases = records.catchphrases.filter(
            (c) => !items.has(c),
          );
        }
        const manualTraitsByLabel = new Map(
          merged.flavor.traits
            .filter((t) => t.source === "manual")
            .map((t) => [t.label, t]),
        );
        records.flavor_labels = records.flavor_labels.filter(
          (l) => !manualTraitsByLabel.has(l),
        );
        for (const [label, lines] of Object.entries(records.flavor_examples)) {
          const trait = manualTraitsByLabel.get(label);
          if (!trait) continue;
          const kept = lines.filter((e) => !trait.examples.includes(e));
          if (kept.length > 0) records.flavor_examples[label] = kept;
          else delete records.flavor_examples[label];
        }
        merged.deletion_records = {
          catchphrases: records.catchphrases.slice(0, 50),
          flavor_labels: records.flavor_labels.slice(0, 50),
          flavor_examples: records.flavor_examples,
        };
      }
      // CR-17: drop transcript bookkeeping entries for video URLs that
      // are no longer on the profile — a removed video's failure record
      // or processed mark must not linger and mislead the detail screen.
      {
        const currentVideoUrls = normalizeUrlList(merged.background.video_urls);
        const entryIsCurrent = (e: string) =>
          currentVideoUrls.some((u) => e === u || e.startsWith(u));
        merged.background = {
          ...merged.background,
          unreadable_videos:
            merged.background.unreadable_videos.filter(entryIsCurrent),
          video_processed_urls:
            merged.background.video_processed_urls.filter(entryIsCurrent),
        };
      }
      // F-11 (TC-10): when a save leaves the profile with NO reference
      // videos at all, the transcript findings go with them —
      // video_notes and the attempted-URL record are cleared, matching
      // the existing link behavior (removing every reference link
      // clears the link_summary body). The merge above only reaches
      // this state when the videos were actually removed (a payload
      // that never carried them keeps the stored URLs, so their notes
      // survive untouched).
      if (normalizeUrlList(merged.background.video_urls).length === 0) {
        // A manually authored 動画メモ is independent material
        // and stays; only auto-generated notes go with their URLs.
        merged.background = {
          ...merged.background,
          ...(merged.background.video_notes_source === "manual"
            ? {}
            : { video_notes: null, video_notes_source: null }),
          video_processed_urls: [],
        };
      }
      const oldLinks = normalizeUrlList(before.background.links);
      const newLinks = normalizeUrlList(merged.background.links);
      const linksChanged =
        oldLinks.length !== newLinks.length ||
        oldLinks.some((l, i) => l !== newLinks[i]);
      // CR-20: a portrayal_focus value that ACTUALLY changed (set,
      // changed, or cleared — compared after the preserve-on-empty
      // merge, so an untouched save does not count) re-runs inference
      // under the new bias: link_summary is re-queued when the profile
      // has background links, and video_transcript is re-queued with
      // force below when it has reference videos (already-processed
      // videos are re-processed so their material is re-selected under
      // the new specification). An unchanged value queues nothing.
      const portrayalChanged =
        (before.background.portrayal_focus?.trim() || null) !==
        (merged.background.portrayal_focus?.trim() || null);
      // CR-21 addendum 2: the set → cleared transition specifically is
      // a REPAIR trigger. The re-queues fired by this save (link_summary
      // below, video_transcript further down) additionally carry the
      // current avatar_memory with the instruction to strip any
      // elements that were written into it because of the removed
      // specification, so the unbiased write-backs repair the memory
      // along with the summary / notes. Any other save — focus set,
      // edited, or untouched — carries no repair fields at all.
      const portrayalCleared =
        portrayalChanged &&
        !!(before.background.portrayal_focus?.trim()) &&
        !(merged.background.portrayal_focus?.trim());
      // CR-21: a changed (set / edited / cleared) portrayal_focus
      // invalidates the previous check verdict — the state resets to
      // 未判定 (unknown) with no recorded checks and no failure reason,
      // and the CR-20 re-queue below re-judges it against the new
      // specification. An unchanged save keeps the stored verdict.
      if (portrayalChanged) {
        merged.background = {
          ...merged.background,
          portrayal_focus_status: "unknown",
          portrayal_focus_failure_reason: null,
          portrayal_focus_checks: {
            link_summary: null,
            video_transcript: null,
          },
        };
      }
      // CR-32: the 人物設定 text actually changed in this save and the
      // new value is non-empty — compared AFTER the preserve-on-empty
      // merge, so a payload that left the text empty (keeping the
      // stored one) does not count, and clearing the text to empty
      // queues nothing. The regeneration request itself is queued
      // after the save, below.
      const backgroundTextChanged =
        before.background.text !== merged.background.text &&
        merged.background.text.trim().length > 0;
      const oldVideoUrls = normalizeUrlList(before.background.video_urls);
      const newVideoUrls = normalizeUrlList(merged.background.video_urls);
      const videoUrlsChanged =
        oldVideoUrls.length !== newVideoUrls.length ||
        oldVideoUrls.some((u, i) => u !== newVideoUrls[i]);
      // 自動生成ボタン化 (2026-12-21): saving queues NO auto-generation
      // (no link_summary re-queue, no background regeneration, no
      // flavor_examples, no video_transcript, no D-1 guarantee). The
      // inputs this save changed are recorded as 未生成 in
      // auto_generation_stale instead; the edit screen shows them next
      // to its 「自動生成」 button, and runAutoGeneration queues exactly
      // what is needed when the user presses it. A portrayal_focus
      // removal additionally remembers the avatar_memory repair
      // (CR-21 addendum 2) so it rides along with that later queue.
      // One exception: a still-PENDING trial_conversation request gets
      // its payload refreshed from this save (F-1 below), so a
      // background-text change is already covered by that request and
      // is not marked stale (a PROCESSING request stays frozen, so it
      // is marked).
      let pendingTrialCoversBackground = false;
      if (backgroundTextChanged && !row.deletedAt) {
        const openTrial = await db
          .select({ payload: schema.generationRequests.payload })
          .from(schema.generationRequests)
          .where(
            and(
              eq(schema.generationRequests.profileId, args.id),
              eq(schema.generationRequests.kind, "trial_conversation"),
              eq(schema.generationRequests.status, "pending"),
            ),
          );
        // A pending preview trial does not cover the change: it
        // applies nothing until a later save adopts it, and discarding
        // it must leave the 未生成 mark standing.
        pendingTrialCoversBackground = openTrial.some(
          (r) => !previewPayloadInfo(r.payload).preview,
        );
      }
      merged.auto_generation_stale = {
        ...merged.auto_generation_stale,
        background:
          merged.auto_generation_stale.background ||
          (backgroundTextChanged && !pendingTrialCoversBackground),
        links:
          merged.auto_generation_stale.links ||
          (linksChanged && newLinks.length > 0),
        video:
          merged.auto_generation_stale.video ||
          (videoUrlsChanged && newVideoUrls.length > 0),
        portrayal:
          merged.auto_generation_stale.portrayal ||
          (portrayalChanged &&
            (newLinks.length > 0 || newVideoUrls.length > 0)),
        memory_repair:
          merged.auto_generation_stale.memory_repair || portrayalCleared,
      };
      const clean: ProfileData = withPreparation({
        ...merged,
        switch_settings: {
          pass_conversation_summary: false,
        },
      });
      const now = new Date();
      await db
        .update(schema.profiles)
        .set({
          name: args.name,
          data: JSON.stringify(clean),
          ...(args.favorite !== undefined ? { favorite: args.favorite } : {}),
          updatedAt: now,
        })
        .where(eq(schema.profiles.id, args.id));
      // F-1 (TC-20): a still-pending trial_conversation request for
      // this profile gets its tone material rebuilt from the profile
      // as just saved, so the greeting is generated from the CURRENT
      // tone instead of the queue-time one. Status untouched, no new
      // request, processing requests stay frozen.
      await refreshPendingTrialPayloads(ctx, args.id, clean);
      // 自動生成ボタン化: a background-text change queues no
      // regeneration here anymore — it was recorded as 未生成 above
      // (auto_generation_stale.background) and runAutoGeneration
      // queues the CR-32 regeneration when the user presses the
      // 「自動生成」 button. background_regen_request_id stays null
      // (response compatibility).
      // F-5 (TC-25b): saving with the chara-chat sync OFF cancels the
      // profile's still-PENDING chara_chat_sync requests — an already
      // queued reflection must not go through after the user turned
      // sync off. A processing request is already being sent and is
      // left alone.
      if (args.sync_to_chara_chat === false) {
        await db
          .delete(schema.generationRequests)
          .where(
            and(
              eq(schema.generationRequests.profileId, args.id),
              eq(schema.generationRequests.kind, "chara_chat_sync"),
              eq(schema.generationRequests.status, "pending"),
            ),
          );
      }
      // 自動生成ボタン化: link changes, flavor traits needing
      // examples, and unprocessed reference videos queue nothing on
      // save — they are 未生成 until the 「自動生成」 button
      // (runAutoGeneration) or an explicit per-item retry queues them.
      // The response fields stay for compatibility and report null.
      // CR-03 今すぐ反映: exactly one follow-up request, shaped by whether
      // this profile is the active one. Trashed profiles get none (a
      // switch to a trashed profile is not allowed anyway).
      let apply_kind: "profile_apply" | "switch" | null = null;
      let apply_request_id: string | null = null;
      if (args.apply_now && !row.deletedAt) {
        if (row.isActive) {
          const primary =
            findPrimaryImageEntry(clean) ?? clean.images[0] ?? null;
          // CR-28: the reference handed over for (re)generation is
          // resolved from the CURRENT primary image — with an openable
          // url for uploads — never from a free-floating image_ref
          // value, so a stale record can no longer substitute a deleted
          // image for the designated one.
          const { ref_value, reference } = await buildReferenceImage(
            ctx,
            clean,
          );
          apply_request_id = newId("gen");
          await insertPendingGenerationRequest(db, {
            id: apply_request_id,
            profileId: args.id,
            kind: "profile_apply",
            payload: buildProfileApplyPayload({
              name: args.name,
              profileId: args.id,
              clean,
              refValue: ref_value,
              reference,
              primary,
            }),
            now,
          });
          apply_kind = "profile_apply";
        } else {
          apply_request_id = newId("sw");
          await db.insert(schema.switchRequests).values({
            id: apply_request_id,
            profileId: args.id,
            status: "pending",
            reason: null,
            createdAt: now,
            updatedAt: now,
          });
          apply_kind = "switch";
        }
      }
      // CR-24: with the 「キャラチャットに反映する」 checkbox on, this
      // save also queues (or refreshes) the profile's chara_chat_sync
      // request against the import target discovered in this
      // environment and kicks the mediator. No discovered target (or a
      // trashed profile) queues nothing; the save itself is unaffected.
      let charaSyncRequestId: string | null = null;
      let charaTargetSlug: string | null = null;
      if (args.sync_to_chara_chat && !row.deletedAt) {
        const synced = await queueCharaSyncIfTargetFound(
          ctx,
          args.id,
          args.name,
          now.toISOString(),
        );
        if (synced) {
          charaSyncRequestId = synced.requestId;
          charaTargetSlug = synced.targetSlug;
        }
      }
      // CR-25: pre-generate the (possibly changed) primary image's
      // thumbnail at save time — URL-specified images included — so
      // the list never generates on open. Best-effort; skipped for
      // trashed profiles.
      if (!row.deletedAt) {
        // S6 (R-8): the row just written holds exactly
        // JSON.stringify(clean), so parse that string directly instead
        // of re-reading the row with getRow — the result is identical.
        await pregeneratePrimaryThumb(ctx, parseData(JSON.stringify(clean)));
      }
      // 自動生成ボタン化: no D-1 preparation guarantee at the end of
      // a save either — an item left pending without an open request
      // is 未生成 (shown as such), not silently queued. The guarantee
      // still runs on the non-form paths (registerProfile,
      // duplicateProfile, restoreProfile, restoreHistory).
      ctx.invalidateQueries();
      return {
        ok: true,
        link_summary_requeued: false,
        flavor_examples_request_id: null,
        video_transcript_request_id: null,
        apply_kind,
        apply_request_id,
        apply_phrase:
          apply_kind === "profile_apply" && apply_request_id
            ? applyPhrase(args.name, apply_request_id)
            : apply_kind === "switch" && apply_request_id
              ? switchPhrase(args.name, apply_request_id)
              : null,
        chara_chat_sync_request_id: charaSyncRequestId,
        chara_chat_target_slug: charaTargetSlug,
        // CR-32: the regeneration request queued/refreshed by this
        // save (null when background.text did not change to a
        // non-empty value). It now runs in-app automatically, so
        // there is no canned phrase anymore (field kept, always
        // null, for response compatibility).
        background_regen_request_id: null,
        background_regen_phrase: null,
      };
    },
  }),

  duplicateProfile: defineAction({
    description: "Duplicates a profile under a new id (name gets a コピー suffix). F-7: the copy does not inherit candidate_id (it starts null). F-13: the copy also does not inherit the chara-chat synced state (chara_chat_synced_at starts null — the copy itself has never been reflected); the edit form's duplicate path applies the same rule, so both duplication routes produce the same starting state. D-1: right after the insert, the preparation guarantee queues exactly one request for each preparation item the copy still has pending without an open request (link_summary / trial_conversation / video_transcript).",
    request: z.object({ id: z.string().min(1) }),
    response: z.object({ id: z.string() }),
    async handler(ctx, args) {
      const row = await getRow(ctx, args.id);
      const data = parseData(row.data);
      data.images = data.images.map((img) => ({ ...img }));
      // F-7 (TC-N02): the copy does not inherit candidate_id — the
      // candidate belongs to the original profile's apply flow, and a
      // carried-over id would read as a valid candidate for an image
      // this copy never generated.
      data.candidate_id = null;
      // An unadopted generation preview belongs to the original too.
      data.image_preview = null;
      // F-13: the copy does not inherit the chara-chat synced state
      // either — chara_chat_synced_at records when THIS profile was
      // last reflected into the chara-chat app, and the copy has
      // never been reflected. (The chara_chat_sync preference is a
      // setting, not state, and is carried over as-is.)
      data.chara_chat_synced_at = null;
      const id = await insertProfile(ctx, `${row.name} のコピー`, data);
      // 切り抜き範囲 is an app-internal display setting for the same
      // representative image, so the copy starts with the same crop.
      {
        const cropSetting = await getUiSetting(
          ctx,
          imageCropKey(args.id),
        );
        if (cropSetting) {
          await upsertUiSetting(ctx, imageCropKey(id), cropSetting);
        }
      }
      // The copy keeps the source's category assignments (they are
      // relational, not part of the profile JSON, so insertProfile
      // does not carry them).
      const sourceCats = (
        await categoryInfoForProfiles(ctx, [args.id])
      ).get(args.id);
      if (sourceCats && sourceCats.ids.length > 0) {
        await setProfileCategoryIds(ctx, id, sourceCats.ids);
      }
      // D-1/D-3: the copy inherits the source's preparation state but
      // none of its requests — the guarantee queues whatever the copy
      // still needs (link_summary / greeting / video) for the copy
      // itself, right after the insert.
      await ensurePreparationRequests(ctx, id);
      ctx.invalidateQueries();
      return { id };
    },
  }),

  toggleFavorite: defineAction({
    description: "Pins or unpins a profile (favorite).",
    request: z.object({ id: z.string().min(1), favorite: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await getRow(ctx, args.id);
      await db
        .update(schema.profiles)
        .set({ favorite: args.favorite, updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteProfile: defineAction({
    description:
      "Moves a profile to the trash (soft delete, restorable for 30 days). The default profile cannot be deleted. F-12: once 30 days have passed, the trashed profile is permanently deleted automatically (same procedure as purgeProfile) by the expiry sweep that runs on the main read paths.",
    request: z.object({ id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.id);
      if (row.isDefault)
        throw new Error("デフォルトのアバターは削除できません。");
      await db
        .update(schema.profiles)
        .set({ deletedAt: new Date(), isActive: false, updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listTrash: defineAction({
    description: "Lists profiles in the trash with their deletion dates. F-12: entries past the 30-day retention are permanently deleted by the expiry sweep before the list is read, so the trash never shows copies whose restore deadline has already passed.",
    request: z.object({}),
    response: z.object({ profiles: z.array(profileOutSchema) }),
    async handler(ctx) {
      // F-12: lazily purge trash entries past the 30-day retention.
      await purgeExpiredTrash(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.profiles)
        .orderBy(desc(schema.profiles.deletedAt));
      const deleted = rows.filter((r) => r.deletedAt != null);
      // S6 (R-4): pending counts from the batched openCountsByProfile
      // (full form — the trash list does not use the light form).
      const countsByProfile = await openCountsByProfile(ctx);
      const catInfoByProfile = await categoryInfoForProfiles(
        ctx,
        deleted.map((r) => r.id),
      );
      const generatedRefsByProfile = await generatedImageRefsByProfile(
        ctx,
        deleted.map((r) => r.id),
      );
      const profiles = await Promise.all(
        deleted.map((r) =>
          toProfileOut(ctx, r, {
            counts: countsByProfile.get(r.id) ?? ZERO_PENDING_COUNTS,
            catInfo: catInfoByProfile.get(r.id),
            generatedRefs: generatedRefsByProfile.get(r.id) ?? new Set<string>(),
          }),
        ),
      );
      return { profiles };
    },
  }),

  restoreProfile: defineAction({
    description: "Restores a trashed profile back to the list. D-1: at the end of the restore, the preparation guarantee re-queues exactly one request for any preparation item (link_summary / greeting / video) that is pending again without an open request.",
    request: z.object({ id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await getRow(ctx, args.id);
      await db
        .update(schema.profiles)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.id));
      // D-1/D-3: at the end of the restore — while the profile was in
      // the trash its open requests were hidden (F-14) and could have
      // been deleted; the guarantee re-queues any preparation item
      // that is pending again without an open request.
      await ensurePreparationRequests(ctx, args.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  purgeProfile: defineAction({
    description: "Permanently deletes a trashed profile and its history. The profile's generation-request and switch-request rows are deleted with it, and its image blobs are deleted too — except any blob another profile still references (duplicated profiles share blobs); thumbnails under thumbs/ are content-addressed and shared, so they are never deleted here. F-12: the deletion itself runs through the shared purgeTrashedProfileRow procedure, which the automatic 30-day trash expiry sweep also uses, so a manual purge and an expired purge remove exactly the same things.",
    request: z.object({ id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const row = await getRow(ctx, args.id);
      if (!row.deletedAt)
        throw new Error("ゴミ箱に入っていないアバターは完全削除できません。");
      await purgeTrashedProfileRow(ctx, row);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -- Images ---------------------------------------------------------------

  uploadImage: defineAction({
    description:
      "Stores an uploaded image (PNG/JPG/WebP, up to about 10MB) as a blob and adds it to the profile's image list. With make_primary=false it becomes the representative only when none exists yet (adding alone never replaces an existing representative; the edit screen adds this way and the user designates the representative separately). CR-10: theme_color_candidate (the image's dominant color as a #rrggbb hex, extracted client-side) becomes the profile's theme color with source auto — unless the user set the theme color manually, in which case the manual color is kept. CR-28: image_base.image_ref follows the effective primary entry — the new upload only becomes the generation reference when it became primary. F-7: when the new upload becomes the representative image, candidate_id is cleared (it referred to the old representative), and the app-internal crop range （切り抜き範囲， getImageCrops/setImageCrop) resets when it replaces an existing representative.",
    request: z.object({
      profile_id: z.string().min(1),
      data_base64: z.string().min(1).max(14_000_000),
      mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
      make_primary: z.boolean().default(true),
      theme_color_candidate: z.string().max(20).nullable().default(null),
    }),
    response: z.object({ image_id: z.string(), url: z.string().nullable() }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      const row = await getRow(ctx, args.profile_id);
      const bytes = Buffer.from(args.data_base64, "base64");
      if (bytes.length > 10 * 1024 * 1024)
        throw new Error("画像は10MBまでです。");
      const key = `avatars/${args.profile_id}/${newId("img")}`;
      await ctx.blobs.put(key, bytes, { contentType: args.mime_type });
      const imageId = await addImageEntry(
        ctx,
        args.profile_id,
        parseData(row.data),
        { file: key, blob_key: key, source: "upload" },
        args.make_primary,
        args.theme_color_candidate,
      );
      ctx.invalidateQueries();
      return { image_id: imageId, url: await ctx.blobs.getUrl(key) };
    },
  }),

  addImageByUrl: defineAction({
    description:
      "Registers an image URL as one of the profile's images. With make_primary=false it becomes the representative only when none exists yet (adding alone never replaces an existing representative). CR-10: theme_color_candidate (#rrggbb, extracted client-side when the image is readable) becomes the theme color with source auto, unless the theme color was set manually. CR-28: image_base.image_ref follows the effective primary entry — the added URL only becomes the generation reference when it became primary. F-7: when the added image becomes the representative image, candidate_id is cleared, and the app-internal crop range （切り抜き範囲） resets when it replaces an existing representative.",
    request: z.object({
      profile_id: z.string().min(1),
      url: z.string().url().max(2000),
      make_primary: z.boolean().default(true),
      theme_color_candidate: z.string().max(20).nullable().default(null),
    }),
    response: z.object({ image_id: z.string() }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      const row = await getRow(ctx, args.profile_id);
      const imageId = await addImageEntry(
        ctx,
        args.profile_id,
        parseData(row.data),
        { file: args.url, blob_key: null, source: "url" },
        args.make_primary,
        args.theme_color_candidate,
      );
      ctx.invalidateQueries();
      return { image_id: imageId };
    },
  }),

  setPrimaryImage: defineAction({
    description:
      "Makes one of the profile's images the primary image. CR-10: theme_color_candidate (#rrggbb for the new primary image) re-acquires the theme color as auto, unless it was set manually. CR-28: the generation reference (image_base.image_ref) moves to the designated image as well. F-7: when the representative image actually changes, candidate_id is cleared and the app-internal crop range （切り抜き範囲） resets.",
    request: z.object({
      profile_id: z.string().min(1),
      image_id: z.string().min(1),
      theme_color_candidate: z.string().max(20).nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      const data = parseData(row.data);
      if (!data.images.some((i) => i.id === args.image_id))
        throw new Error("画像が見つかりません。");
      // F-7 (TC-N01): changing WHICH image is the representative
      // invalidates the stored candidate_id (it referred to the old
      // representative). Re-designating the same image changes
      // nothing and keeps it.
      const previousPrimaryId = findPrimaryImageEntry(data)?.id ?? null;
      data.images = data.images.map((img) => ({
        ...img,
        is_primary: img.id === args.image_id,
      }));
      if (previousPrimaryId !== args.image_id) {
        data.candidate_id = null;
        data.representative_image_elements = null;
        // 切り抜き範囲 belonged to the previous representative.
        await deleteImageCropSetting(ctx, args.profile_id);
      }
      // CR-28: designating a new primary also moves the generation
      // reference (image_base.image_ref) to that image — previously the
      // ref kept pointing at the previous base image.
      syncImageBaseRef(data, true);
      applyThemeColorCandidate(data, args.theme_color_candidate);
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(data), updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.profile_id));
      // CR-25: pre-generate the new primary image's thumbnail.
      await pregeneratePrimaryThumb(ctx, data);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  removeImage: defineAction({
    description: "Removes one image from a profile (older images stay until removed). The image's blob is deleted only when no other profile references the same blob key — duplicated profiles share blobs, so a still-referenced blob is kept. CR-28: the generation reference (image_base.image_ref) follows the removal — it re-points at the new effective primary when images remain, and is cleared when the removed image was the last one and the ref pointed at it, so a deleted image can never remain the generation reference (or be resurrected from the dangling ref). F-7: removing the representative image also clears candidate_id and resets the app-internal crop range （切り抜き範囲）.",
    request: z.object({
      profile_id: z.string().min(1),
      image_id: z.string().min(1),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      const data = parseData(row.data);
      const target = data.images.find((i) => i.id === args.image_id);
      // F-7 (TC-N01): removing the representative image invalidates
      // the stored candidate_id (it referred to that image). Removing
      // any other image leaves the representative — and the
      // candidate — untouched.
      const removedWasPrimary =
        !!target && findPrimaryImageEntry(data)?.id === target.id;
      data.images = data.images.filter((i) => i.id !== args.image_id);
      if (removedWasPrimary) {
        data.candidate_id = null;
        data.representative_image_elements = null;
        // 切り抜き範囲 belonged to the removed representative.
        await deleteImageCropSetting(ctx, args.profile_id);
      }
      if (target?.is_primary && data.images[0]) data.images[0].is_primary = true;
      // CR-28: the generation reference (image_base.image_ref) follows
      // the images list. When images remain it re-points at the new
      // effective primary; when the removed image was the last one and
      // the ref pointed at it (or it was the primary), the ref is
      // cleared — a dangling ref would otherwise keep the deleted image
      // as the generation reference and recoverImages would resurrect
      // it as an entry on the next read. A standalone ref that never
      // pointed at the removed entry (a chat-side reference record for
      // a profile whose images live elsewhere) is left untouched.
      if (data.images.length === 0) {
        const ref = data.image_base.image_ref;
        if (
          target &&
          (target.is_primary ||
            (ref !== null &&
              (target.blob_key === ref || target.file === ref)))
        ) {
          data.image_base = { ...data.image_base, image_ref: null };
        }
      } else {
        syncImageBaseRef(data, true);
      }
      if (target?.blob_key) {
        // R-9: duplicated profiles share the blob — deleting it here
        // would break the other profile's image. Only delete when no
        // other profile references this blob key.
        const shared = await blobKeyReferencedByOtherProfile(
          ctx,
          target.blob_key,
          args.profile_id,
        );
        if (!shared) {
          try {
            await ctx.blobs.delete(target.blob_key);
          } catch {
            // Blob cleanup is best-effort; the profile row is the source of truth.
          }
        }
      }
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(withPreparation(data)), updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.profile_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -- In-app image generation ---------------------------------------------
  // The 「画像を生成」 button next to the element specification (edit
  // screen for an existing profile, create screen via the draft
  // actions below for a not-yet-created one) is the ONLY trigger for
  // image generation: saving or filing a switch request never
  // generates an image. This action saves the element
  // specification (elements only — other unsaved form edits stay
  // unsaved, the long-standing rule), marks data.image_preview as
  // generating, and kicks an agent via ctx.agent.spawnTask. The agent
  // generates ONE image from the elements alone (no existing image as
  // reference, so element changes are fully reflected) and writes it
  // back through completeImagePreviewGeneration. The result always
  // stays a PREVIEW until the user adopts it (adoptImagePreview,
  // 「この画像を代表画像にする」) or discards it
  // (discardImagePreview) — representative image or not — so the
  // representative is never silently replaced. Switch requests are
  // always issued immediately with whatever representative image
  // exists at that moment;
  // generation itself needs no canned phrase. The old
  // image_generation generation-request path is untouched and keeps
  // serving chat-side requests.
  startImagePreviewGeneration: defineAction({
    description:
      "Starts in-app avatar image generation from the profile's element specification (外見の特徴) — the only trigger is the 「画像を生成」 button; saving or filing a switch request never generates an image. Optionally saves the given elements first (elements only), marks the profile's image preview as generating (snapshotting the elements it was started from), and kicks an agent that generates one image from the elements alone — handed over as one natural character description assembled from the filled elements (not an item list; unspecified items omitted, 自由記述 woven in as-is), which the agent passes to the image tool as the prompt itself (existing images are NOT used as reference) and writes it back via completeImagePreviewGeneration. The result is always a preview that changes nothing until adoptImagePreview (「この画像を代表画像にする」), whether or not a representative image already exists; auto_adopt in the response is always false (kept for compatibility). Fails when no element is filled in, or while a generation for the same profile is already running (a generating state older than 10 minutes is treated as stalled and may be restarted).",
    request: z.object({
      profile_id: z.string().min(1),
      elements: elementsObjectSchema.optional(),
    }),
    response: z.object({
      request_id: z.string(),
      status: z.literal("generating"),
      auto_adopt: z.boolean(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      request_id: string;
      status: "generating";
      auto_adopt: boolean;
    }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      if (row.deletedAt) throw new Error("ゴミ箱のアバターでは画像を生成できません。");
      const data = parseData(row.data);
      const prev = data.image_preview ?? null;
      if (
        prev?.status === "generating" &&
        Date.now() - new Date(prev.updated_at).getTime() < STALE_MS
      )
        throw new Error("画像を生成中です。完了するまでお待ちください。");
      if (args.elements) {
        data.image_base = { ...data.image_base, elements: args.elements };
        if (data.image_base.type === "none") data.image_base.type = "elements";
      }
      const elements = data.image_base.elements;
      const filled = hasFilledElements(elements);
      if (!filled)
        throw new Error("外見の特徴が未入力のため、画像を生成できません。外見の特徴を入力してください。");
      // A previous unadopted preview is replaced by the new attempt.
      await deletePreviewBlobIfUnreferenced(
        ctx,
        data,
        args.profile_id,
        prev?.blob_key,
      );
      const requestId = newId("imgprev");
      data.image_preview = {
        status: "generating",
        blob_key: null,
        mime_type: null,
        error: null,
        request_id: requestId,
        updated_at: new Date().toISOString(),
        // Snapshot of the elements this generation runs from, for
        // the stale-preview warning and the representative snapshot.
        elements: { ...elements },
      };
      if (!hasRepresentativeImage(data)) {
        data.preparation = { ...data.preparation, image: "pending" };
        data.preparation_errors = { ...data.preparation_errors, image: null };
      }
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(withPreparation(data)), updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.profile_id));
      // The elements travel as one natural character description,
      // not an item list (image-description.ts): the agent passes
      // the description to the image tool as the prompt itself.
      const description = buildNaturalImageDescription(elements);
      const task = [
        `アバター総合管理アプリ（スペース slug: ${ctx.slug}）のプロファイル「${row.name}」（profile_id: ${args.profile_id}）について、次の人物描写の通りのアバター画像を1枚生成し、登録してください（request_id: ${requestId}）。`,
        `人物描写: ${description}`,
        `手順: (1) 画像生成ツールで、上記の人物描写通りの画像を1枚だけ生成すること。${NATURAL_DESCRIPTION_NOTE}既存の画像は参照しないこと（要素の変更をそのまま反映するため）。`,
        `(2) 生成できたら、${ctx.slug} の completeImagePreviewGeneration アクションを profile_id: "${args.profile_id}"、request_id: "${requestId}"、data_base64: 生成画像のbase64、mime_type: 画像のMIMEタイプ（image/png / image/jpeg / image/webp）で呼んで登録すること。生成画像ファイルの絶対パスが分かる場合は、data_base64 に {"$file": "<絶対パス>"} の形式で渡してもよい。`,
        `(3) 生成や登録に失敗した場合は、同じ completeImagePreviewGeneration を profile_id: "${args.profile_id}"、request_id: "${requestId}"、error: 失敗理由（日本語で簡潔に）で呼んで理由を登録すること。`,
        "代表画像への反映やアバターの切り替えは行わないこと（登録までがこの作業の範囲です。結果はプレビューとして表示され、ユーザーがアプリ画面で「この画像を代表画像にする」を押したときだけ代表画像になります）。",
      ].join("\n");
      try {
        await ctx.agent.spawnTask(task, {
          dedupeKey: `image-preview-${args.profile_id}-${requestId}`,
          expectsAction: "completeImagePreviewGeneration",
        });
      } catch (e) {
        const reason =
          e instanceof Error ? e.message : "生成エージェントの起動に失敗しました。";
        const failed = parseData(
          (await getRow(ctx, args.profile_id)).data,
        );
        if (failed.image_preview?.request_id === requestId) {
          markPreviewFailed(failed, reason.slice(0, 1000));
          await db
            .update(schema.profiles)
            .set({
              data: JSON.stringify(withPreparation(failed)),
              updatedAt: new Date(),
            })
            .where(eq(schema.profiles.id, args.profile_id));
        }
        ctx.invalidateQueries();
        throw new Error(`画像の生成を開始できませんでした。（${reason}）`);
      }
      ctx.invalidateQueries();
      return {
        request_id: requestId,
        status: "generating",
        auto_adopt: false,
      };
    },
  }),

  completeImagePreviewGeneration: defineAction({
    description:
      "Write-back for in-app image generation (data_base64 + mime_type, or error with the failure reason). Only the currently generating request_id is accepted; a stale or already-resolved write-back changes nothing and returns ok:false. On success the result is always a PREVIEW (status \"ready\", adopted false) and nothing changes until adoptImagePreview (「この画像を代表画像にする」), whether or not a representative image already exists. No switch request is ever issued here — switching is a separate, immediate user action.",
    request: z.object({
      profile_id: z.string().min(1),
      request_id: z.string().min(1),
      data_base64: z.string().max(14_000_000).optional(),
      mime_type: z
        .enum(["image/png", "image/jpeg", "image/webp", "image/gif"])
        .optional(),
      error: z.string().max(1000).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      status: z.string(),
      adopted: z.boolean(),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: boolean;
      status: string;
      adopted: boolean;
    }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      const data = parseData(row.data);
      const prev = data.image_preview ?? null;
      if (!prev || prev.request_id !== args.request_id || prev.status !== "generating")
        return {
          ok: false,
          status: prev?.status ?? "none",
          adopted: false,
        };
      if (args.error && !args.data_base64) {
        markPreviewFailed(data, args.error.slice(0, 1000));
        await db
          .update(schema.profiles)
          .set({ data: JSON.stringify(withPreparation(data)), updatedAt: new Date() })
          .where(eq(schema.profiles.id, args.profile_id));
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "failed",
          adopted: false,
        };
      }
      const decoded = decodeImageBase64(
        args.data_base64 ?? "",
        args.mime_type,
      );
      if (!decoded) {
        markPreviewFailed(
          data,
          "生成画像を受け取れませんでした（画像データが不正か大きすぎます）。もう一度お試しください。",
        );
        await db
          .update(schema.profiles)
          .set({ data: JSON.stringify(withPreparation(data)), updatedAt: new Date() })
          .where(eq(schema.profiles.id, args.profile_id));
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "failed",
          adopted: false,
        };
      }
      const { bytes, mime } = decoded;
      const key = `avatars/${args.profile_id}/${newId("img")}`;
      await ctx.blobs.put(key, bytes, { contentType: mime });
      // Preview -> adopt, always: completion never makes the result
      // primary by itself, even when no representative image exists.
      // adoptImagePreview registers it (source "generated") when the
      // user presses 「この画像を代表画像にする」.
      data.image_preview = {
        ...prev,
        status: "ready",
        blob_key: key,
        mime_type: mime,
        error: null,
        updated_at: new Date().toISOString(),
      };
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(withPreparation(data)), updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.profile_id));
      ctx.invalidateQueries();
      return {
        ok: true,
        status: "ready",
        adopted: false,
      };
    },
  }),

  adoptImagePreview: defineAction({
    description:
      "Adopts the ready in-app generation preview as the profile's representative image: it is registered in the image list with source \"generated\" and made primary (candidate_id cleared, image_ref synced, thumbnail regenerated, theme color re-acquired unless manual, representative_image_elements set to the generation-time element snapshot), and the preview is cleared. No switch request is issued — switching is a separate, immediate user action. Fails when no ready preview exists.",
    request: z.object({
      profile_id: z.string().min(1),
      theme_color_candidate: z.string().max(20).nullable().default(null),
    }),
    response: z.object({
      ok: z.literal(true),
      image_id: z.string(),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; image_id: string }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      const data = parseData(row.data);
      const prev = data.image_preview ?? null;
      if (!prev || prev.status !== "ready" || !prev.blob_key)
        throw new Error("採用できるプレビュー画像がありません。");
      const registered = await registerGeneratedImage(ctx, args.profile_id, data, {
        blob_key: prev.blob_key,
      });
      if (!registered.ok)
        throw new Error("プレビュー画像を登録できませんでした。もう一度生成してください。");
      if (prev.elements)
        data.representative_image_elements = { ...prev.elements };
      data.image_preview = null;
      applyThemeColorCandidate(data, args.theme_color_candidate);
      const withPrep = withPreparation(data);
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(withPrep), updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.profile_id));
      await pregeneratePrimaryThumb(ctx, withPrep);
      ctx.invalidateQueries();
      return {
        ok: true,
        image_id: registered.entry.id,
      };
    },
  }),

  discardImagePreview: defineAction({
    description:
      "Discards the profile's in-app generation preview (ready, failed, or generating — a later write-back for a discarded generation is ignored). The preview blob is deleted unless an adopted image still references it. The representative image is untouched.",
    request: z.object({ profile_id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      const data = parseData(row.data);
      const prev = data.image_preview ?? null;
      data.image_preview = null;
      await db
        .update(schema.profiles)
        .set({ data: JSON.stringify(withPreparation(data)), updatedAt: new Date() })
        .where(eq(schema.profiles.id, args.profile_id));
      await deletePreviewBlobIfUnreferenced(
        ctx,
        data,
        args.profile_id,
        prev?.blob_key,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -- Create-screen draft image generation --------------------------------
  // The create screen's 「画像を生成」 button: generation runs before
  // the profile exists and the result is a preview. It is registered
  // on save only when the user adopted it (「この画像を代表画像に
  // する」; createProfile with register_draft_image=true) — saving
  // an unadopted preview discards it. Saving / switching without
  // pressing the button generates nothing.

  startDraftImageGeneration: defineAction({
    description:
      "Starts in-app image generation for a profile that does not exist yet (the create screen's 「画像を生成」 button next to the element specification). Stores a generating draft state (with the element snapshot) in a single server-side slot, kicks an agent that generates one image from the elements alone — handed over as one natural character description assembled from the filled elements (not an item list), which the agent passes to the image tool as the prompt itself — and writes it back via completeDraftImageGeneration, and returns the request_id. The ready preview is registered only when the user adopted it on the create screen (「この画像を代表画像にする」) and the profile is then saved with createProfile register_draft_image=true; saving an unadopted preview discards it. Fails when no element is filled in or a draft generation is already running (older than 10 minutes may restart).",
    request: z.object({
      elements: elementsObjectSchema,
      name: z.string().max(100).optional(),
    }),
    response: z.object({
      request_id: z.string(),
      status: z.literal("generating"),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ request_id: string; status: "generating" }> {
      const prev = await loadDraftImage(ctx);
      if (
        prev?.status === "generating" &&
        Date.now() - new Date(prev.updated_at).getTime() < STALE_MS
      )
        throw new Error("画像を生成中です。完了するまでお待ちください。");
      const elements = args.elements;
      const filled = hasFilledElements(elements);
      if (!filled)
        throw new Error("外見の特徴が未入力のため、画像を生成できません。外見の特徴を入力してください。");
      await deleteDraftBlobIfUnreferenced(ctx, prev?.blob_key ?? null);
      const requestId = newId("draftimg");
      await saveDraftImage(ctx, {
        status: "generating",
        blob_key: null,
        mime_type: null,
        error: null,
        request_id: requestId,
        elements: { ...elements },
        updated_at: new Date().toISOString(),
      });
      // Same natural-description assembly as the edit-screen route
      // (image-description.ts): no item list reaches the agent.
      const description = buildNaturalImageDescription(elements);
      const task = [
        `アバター総合管理アプリ（スペース slug: ${ctx.slug}）で新規作成中のアバター${args.name?.trim() ? `「${args.name.trim()}」` : ""}について、次の人物描写の通りのアバター画像を1枚生成し、登録してください（request_id: ${requestId}）。プロファイルはまだ作成されていません。`,
        `人物描写: ${description}`,
        `手順: (1) 画像生成ツールで、上記の人物描写通りの画像を1枚だけ生成すること。${NATURAL_DESCRIPTION_NOTE}既存の画像は参照しないこと。`,
        `(2) 生成できたら、${ctx.slug} の completeDraftImageGeneration アクションを request_id: "${requestId}"、data_base64: 生成画像のbase64、mime_type: 画像のMIMEタイプ（image/png / image/jpeg / image/webp）で呼んで登録すること。生成画像ファイルの絶対パスが分かる場合は、data_base64 に {"$file": "<絶対パス>"} の形式で渡してもよい。`,
        `(3) 生成や登録に失敗した場合は、同じ completeDraftImageGeneration を request_id: "${requestId}"、error: 失敗理由（日本語で簡潔に）で呼んで理由を登録すること。`,
        "プロファイルの作成やアバターの切り替えは行わないこと（プレビュー画像の登録までがこの作業の範囲です。ユーザーがアプリ画面で「この画像を代表画像にする」を押して保存したときだけ、アプリ側で登録されます）。",
      ].join("\n");
      try {
        await ctx.agent.spawnTask(task, {
          dedupeKey: `draft-image-${requestId}`,
          expectsAction: "completeDraftImageGeneration",
        });
      } catch (e) {
        const reason =
          e instanceof Error ? e.message : "生成エージェントの起動に失敗しました。";
        const current = await loadDraftImage(ctx);
        if (current?.request_id === requestId) {
          await saveDraftImage(ctx, {
            ...current,
            status: "failed",
            error: reason.slice(0, 1000),
            updated_at: new Date().toISOString(),
          });
        }
        ctx.invalidateQueries();
        throw new Error(`画像の生成を開始できませんでした。（${reason}）`);
      }
      ctx.invalidateQueries();
      return { request_id: requestId, status: "generating" };
    },
  }),

  completeDraftImageGeneration: defineAction({
    description:
      "Write-back for create-screen draft image generation (data_base64 + mime_type, or error with the failure reason). Only the currently generating request_id is accepted; a stale or discarded write-back changes nothing and returns ok:false. On success the image is stored as an owned blob and the draft becomes a ready preview for the create screen; it is registered only when the user adopted it on the create screen and the profile is saved with createProfile register_draft_image=true.",
    request: z.object({
      request_id: z.string().min(1),
      data_base64: z.string().max(14_000_000).optional(),
      mime_type: z
        .enum(["image/png", "image/jpeg", "image/webp", "image/gif"])
        .optional(),
      error: z.string().max(1000).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      status: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; status: string }> {
      const prev = await loadDraftImage(ctx);
      if (!prev || prev.request_id !== args.request_id || prev.status !== "generating")
        return { ok: false, status: prev?.status ?? "none" };
      if (args.error && !args.data_base64) {
        await saveDraftImage(ctx, {
          ...prev,
          status: "failed",
          error: args.error.slice(0, 1000),
          updated_at: new Date().toISOString(),
        });
        ctx.invalidateQueries();
        return { ok: true, status: "failed" };
      }
      const decoded = decodeImageBase64(
        args.data_base64 ?? "",
        args.mime_type,
      );
      if (!decoded) {
        await saveDraftImage(ctx, {
          ...prev,
          status: "failed",
          error:
            "生成画像を受け取れませんでした（画像データが不正か大きすぎます）。もう一度お試しください。",
          updated_at: new Date().toISOString(),
        });
        ctx.invalidateQueries();
        return { ok: true, status: "failed" };
      }
      const { bytes, mime } = decoded;
      const key = `drafts/${newId("img")}`;
      await ctx.blobs.put(key, bytes, { contentType: mime });
      await saveDraftImage(ctx, {
        ...prev,
        status: "ready",
        blob_key: key,
        mime_type: mime,
        error: null,
        updated_at: new Date().toISOString(),
      });
      ctx.invalidateQueries();
      return { ok: true, status: "ready" };
    },
  }),

  getDraftImageGeneration: defineAction({
    description:
      "Reads the create-screen draft image generation state (generating / ready preview with its url and generation-time element snapshot / failed with its reason), or null when no draft exists. The create screen polls this while generating and restores it after leaving and returning.",
    request: z.object({}),
    response: z.object({
      draft: z
        .object({
          status: z.enum(["generating", "ready", "failed"]),
          url: z.string().nullable(),
          error: z.string().nullable(),
          elements: elementsObjectSchema,
          updated_at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx) {
      const draft = await loadDraftImage(ctx);
      if (!draft) return { draft: null };
      return {
        draft: {
          status: draft.status,
          url: draft.blob_key
            ? await ctx.blobs.getUrl(draft.blob_key).catch(() => null)
            : null,
          error: draft.error,
          elements: draft.elements,
          updated_at: draft.updated_at,
        },
      };
    },
  }),

  discardDraftImageGeneration: defineAction({
    description:
      "Discards the create-screen draft image preview (ready, failed, or generating — a later write-back for a discarded generation is ignored) and deletes its blob unless a profile already references it.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      const prev = await loadDraftImage(ctx);
      await saveDraftImage(ctx, null);
      await deleteDraftBlobIfUnreferenced(ctx, prev?.blob_key ?? null);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -- History ---------------------------------------------------------------

  listHistory: defineAction({
    description: "Lists a profile's saved versions (newest first, up to 20).",
    request: z.object({ profile_id: z.string().min(1) }),
    response: z.object({
      versions: z.array(
        z.object({
          id: z.number(),
          label: z.string(),
          name: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await getRow(ctx, args.profile_id);
      const rows = await db
        .select()
        .from(schema.profileHistory)
        .where(eq(schema.profileHistory.profileId, args.profile_id))
        .orderBy(desc(schema.profileHistory.id))
        .limit(20);
      return {
        versions: rows.map((r) => {
          let name = "";
          try {
            name = String(
              (JSON.parse(r.snapshot) as { name?: string }).name ?? "",
            );
          } catch {
            name = "";
          }
          return {
            id: r.id,
            label: r.label,
            name,
            created_at: r.createdAt.toISOString(),
          };
        }),
      };
    },
  }),

  restoreHistory: defineAction({
    description:
      "Restores a profile to a saved version; the current state is itself saved to history first. F-9: a restored image entry whose blob_key survives but whose blob was deleted afterwards reads back with a serving URL re-attached from its surviving thumbnail (content-addressed, never deleted with the original) — the same read-side repair is applied when assembling switch / generation reference payloads, so a restored entry never reaches the chat side with url: null while a copy of the image still exists.",
    request: z.object({
      profile_id: z.string().min(1),
      history_id: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      const versions = await db
        .select()
        .from(schema.profileHistory)
        .where(eq(schema.profileHistory.id, args.history_id))
        .limit(1);
      const version = versions[0];
      if (!version || version.profileId !== args.profile_id)
        throw new Error("指定された状態が見つかりません。");
      const snap = JSON.parse(version.snapshot) as {
        name: string;
        favorite: boolean;
        data: unknown;
      };
      // Partial-update rule (D-02/R-01): a snapshot recorded while D-02
      // was active may carry an empty images list; restoring it must not
      // wipe the images the profile has now. Non-empty snapshot values
      // still win, so a genuine restore behaves as before.
      const restored = withPreparation(
        mergePreservingManagedFields(
          parseData(row.data),
          profileDataSchema.parse(snap.data),
        ),
      );
      await pushHistory(ctx, row, "復元前の状態");
      await db
        .update(schema.profiles)
        .set({
          name: snap.name,
          favorite: Boolean(snap.favorite),
          data: JSON.stringify(restored),
          updatedAt: new Date(),
        })
        .where(eq(schema.profiles.id, args.profile_id));
      // CR-RL-02: a restore can bring back pending preparation items
      // whose requests are long gone — run the same guarantee as the
      // other write paths so every pending item has an open request
      // behind it (trashed profiles are skipped inside the helper).
      await ensurePreparationRequests(ctx, args.profile_id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -- Switch requests --------------------------------------------------------

  requestSwitch: defineAction({
    description:
      "Creates a pending switch request for a profile (one tap, no confirmation). Returns the request id and the canned phrase to send in chat so the agent applies the switch. The request output also carries the profile's 「私との関係」 (background.user_relationship, CR-07) as the basis for how to treat the user after the switch, its merged flavor setting (CR-08: level + enabled traits), and video_notes (CR-17: tone findings from the reference videos' dialogue) in listPendingSwitchRequests output. CR-19: the output also carries portrayal_focus + portrayal_focus_note (「演じる時期・状況」) — both null when the profile does not use the field (no bias, act as before); when set, act in that portrayal/situation after the switch. CR-21: both are also null while the profile's portrayal check state is failed (the specification could not be honored by its source material) — a failed bias is inactive, so act with no bias. CR-22: the output also always carries address_note — the standing instruction on how to address the user (呼びかけ・一般的な二人称の使い方: use call_user_as at a natural position when set; second-person pronouns only as subject/object when needed, never appended at the end of a sentence; when in doubt, omit) — present for every profile regardless of its call_user_as / second_person settings. CR-28: the output also carries reference_image — the generation reference resolved from the target profile's current primary image (uploads carry an openable url; the bare blob_key is an internal storage key) — plus reference_image_note, the no-substitution contract (never use another image found in the profile as the reference; write back failed when the reference cannot be obtained). Both are null when the profile has no image. The output also always carries image_registration_note: when the switch generates a new image (element specification etc.), that image must also be registered on the profile via uploadImage (make_primary: true) — setting the avatar alone leaves the list card with no image. When the target is the default profile, the request output (listPendingSwitchRequests / listProfiles switch_requests) carries is_default=true and default_avatar_note: switch by clearing back to the system default avatar (avatar.clear) instead of regenerating from the reference image.",
    request: z.object({ profile_id: z.string().min(1) }),
    response: z.object({
      request_id: z.string(),
      phrase: z.string(),
      profile_name: z.string(),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      if (row.deletedAt) throw new Error("ゴミ箱のアバターには切り替えられません。");
      const id = newId("sw");
      const now = new Date();
      await db.insert(schema.switchRequests).values({
        id,
        profileId: args.profile_id,
        status: "pending",
        reason: null,
        createdAt: now,
        updatedAt: now,
      });
      // CR-25: pre-generate the switch target's primary-image
      // thumbnail at switch-request time (URL-specified images
      // included), so the list/focus view is light right after the
      // switch. Best-effort — the request above stands either way.
      await pregeneratePrimaryThumb(ctx, parseData(row.data));
      ctx.invalidateQueries();
      return {
        request_id: id,
        phrase: switchPhrase(row.name, id),
        profile_name: row.name,
      };
    },
  }),

  requestProfileApply: defineAction({
    description:
      "Creates a pending profile_apply request for the currently active profile (the list/focus/grid card's 「更新を反映」 button, shown instead of the switch button on the active profile; one tap, no confirmation). This is how edits saved to the active profile reach the live avatar, since the active profile cannot be switched to. The payload is built from the profile's current stored state exactly like updateProfile with apply_now=true (buildProfileApplyPayload: name, image reference resolved from the current primary image with reference_image_note, merged speech/flavor views, call_user_as, user_relationship, video_notes, address_note, image_registration_note, and the apply instruction note), so the chat side processes it exactly like the former save-time immediate-apply request. Returns the request id and the canned phrase (applyPhrase) to send in chat so the agent applies the update. Pressing it when nothing changed is harmless (a re-apply of the current state) and always creates a fresh request, even while an earlier one is still open. The open request surfaces as the profile's pending_apply_count （反映待ち badge) and in listGenerationRequests (phrase included for re-copying); discard it with deleteGenerationRequest and write back the result with completeGenerationRequest. Errors when the profile is in the trash or is not the active profile (a non-active profile is reflected by switching to it instead).",
    request: z.object({ profile_id: z.string().min(1) }),
    response: z.object({
      request_id: z.string(),
      phrase: z.string(),
      profile_name: z.string(),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = await getRow(ctx, args.profile_id);
      if (row.deletedAt)
        throw new Error("ゴミ箱のアバターは今のアバターに反映できません。");
      if (!row.isActive)
        throw new Error(
          "更新を反映できるのは使用中のアバターだけです。切り替えてから反映してください。",
        );
      const clean = parseData(row.data);
      const primary = findPrimaryImageEntry(clean) ?? clean.images[0] ?? null;
      // CR-28: same reference resolution as the updateProfile
      // apply_now path — from the CURRENT primary image, uploads with
      // an openable url.
      const { ref_value, reference } = await buildReferenceImage(ctx, clean);
      const id = newId("gen");
      await insertPendingGenerationRequest(db, {
        id,
        profileId: args.profile_id,
        kind: "profile_apply",
        payload: buildProfileApplyPayload({
          name: row.name,
          profileId: args.profile_id,
          clean,
          refValue: ref_value,
          reference,
          primary,
        }),
        now: new Date(),
      });
      ctx.invalidateQueries();
      return {
        request_id: id,
        phrase: applyPhrase(row.name, id),
        profile_name: row.name,
      };
    },
  }),

  listPendingSwitchRequests: defineAction({
    description:
      "Lists switch requests still waiting for the chat-side agent (pending or processing), oldest first. F-8: requests whose target profile is in the trash (deleted_at set) are NOT listed — the request rows are kept untouched and reappear when the profile is restored. Each request carries image_registration_note: an image generated for the switch must also be registered on the profile (uploadImage, make_primary: true) or the list card shows no image.",
    request: z.object({}),
    response: z.object({ requests: z.array(switchRequestOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.switchRequests)
        .orderBy(schema.switchRequests.createdAt);
      const open = rows.filter((r) => isOpenStatus(r.status));
      // F-8 (TC-N15): a switch request whose target profile is in
      // the trash is NOT listed — from the chat side it must not look
      // processable while the profile is deleted. The request row
      // itself is kept untouched, so restoring the profile makes it
      // reappear exactly as it was. (F-14 later applied the same
      // rule to open generation requests in listGenerationRequests.)
      const trashed = await trashedProfileIds(ctx, [
        ...new Set(open.map((r) => r.profileId)),
      ]);
      const visible = open.filter((r) => !trashed.has(r.profileId));
      const requests = await toSwitchOutMany(ctx, visible);
      return { requests };
    },
  }),

  completeSwitchRequest: defineAction({
    description:
      "Writes back the result of a switch request. On completed, the target profile becomes active and its last-used time updates; on failed, the reason is shown and the active avatar stays unchanged. A write-back for a request that is already completed or failed changes nothing and simply succeeds (idempotent).",
    request: z.object({
      request_id: z.string().min(1),
      status: z.enum(["processing", "completed", "failed"]),
      reason: z.string().max(1000).nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.switchRequests)
        .where(eq(schema.switchRequests.id, args.request_id))
        .limit(1);
      const req = rows[0];
      if (!req) throw new Error("切り替えの記録が見つかりません。");
      // R-11: a repeated write-back for an already-finished request
      // must not re-apply its effects (e.g. re-activating a profile
      // that is no longer the latest switch target).
      if (req.status === "completed" || req.status === "failed")
        return { ok: true };
      const now = new Date();
      // A write-back for a profile that has since been trashed must not
      // activate it (R-12): record the switch as failed instead. The switch
      // write-back only ever touches the is_active / last_used columns —
      // never the profile's data payload (partial update, D-02).
      if (args.status === "completed") {
        const target = await db
          .select({ deletedAt: schema.profiles.deletedAt })
          .from(schema.profiles)
          .where(eq(schema.profiles.id, req.profileId))
          .limit(1);
        if (!target[0] || target[0].deletedAt) {
          await db
            .update(schema.switchRequests)
            .set({
              status: "failed",
              reason: "対象プロファイルが削除されているため切り替えられませんでした。",
              updatedAt: now,
            })
            .where(eq(schema.switchRequests.id, args.request_id));
          ctx.invalidateQueries();
          return { ok: true };
        }
      }
      await db
        .update(schema.switchRequests)
        .set({ status: args.status, reason: args.reason, updatedAt: now })
        .where(eq(schema.switchRequests.id, args.request_id));
      if (args.status === "completed") {
        await db
          .update(schema.profiles)
          .set({ isActive: false })
          .where(eq(schema.profiles.isActive, true));
        await db
          .update(schema.profiles)
          .set({ isActive: true, lastUsedAt: now, updatedAt: now })
          .where(eq(schema.profiles.id, req.profileId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteSwitchRequest: defineAction({
    description:
      "CR-15: Discards one switch request from the list screen. Only pending, processing, or failed requests can be deleted; a completed request is kept as history and this action rejects it. Deleting an open request removes it from the processing queue, so the target profile's pending-switch count (and its 反映待ち badge) drops accordingly. The profile itself and all other requests are untouched.",
    request: z.object({ request_id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.switchRequests)
        .where(eq(schema.switchRequests.id, args.request_id))
        .limit(1);
      const req = rows[0];
      if (!req) throw new Error("切り替えの記録が見つかりません。");
      if (req.status === "completed")
        throw new Error("完了した記録は消去できません。");
      await db
        .delete(schema.switchRequests)
        .where(eq(schema.switchRequests.id, args.request_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getActiveState: defineAction({
    description:
      "Returns the currently active profile (or null) and any open switch requests.",
    request: z.object({}),
    response: z.object({
      active: profileOutSchema.nullable(),
      open_requests: z.array(switchRequestOut),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.profiles)
        .where(
          and(
            eq(schema.profiles.isActive, true),
            isNull(schema.profiles.deletedAt),
          ),
        )
        .limit(1);
      const active = rows[0] ? await toProfileOut(ctx, rows[0]) : null;
      const reqRows = await db
        .select()
        .from(schema.switchRequests)
        .orderBy(desc(schema.switchRequests.createdAt))
        .limit(10);
      const open = reqRows.filter((r) => isOpenStatus(r.status));
      const open_requests = await toSwitchOutMany(ctx, open);
      return { active, open_requests };
    },
  }),

  // -- Generation requests ----------------------------------------------------

  createGenerationRequest: defineAction({
    description:
      "Queues a generation request: link_summary / trial_conversation / flavor_examples / video_transcript run IN-APP automatically (an agent is kicked via spawnTask at queue time and writes back through completeGenerationRequest — no canned phrase to paste into chat; retries through this action also run in-app); image_generation and profile_apply stay chat-side. Kinds: image_generation, link_summary, trial_conversation, profile_apply (CR-03: apply an edit to the active avatar right away; normally created by requestProfileApply from the active profile's card, or by updateProfile with apply_now=true), or flavor_examples (CR-12: invent example lines for flavor traits whose auto_examples flag is on and whose examples are empty — normally queued by the 「自動生成」 button (runAutoGeneration) or chained after a link_summary / trial_conversation write-back creates such traits; when created through this action for a profile, the payload is rebuilt server-side from the profile's current targets and context, and an already-open flavor_examples request for that profile is refreshed instead of duplicated). Payload is a JSON string describing what to generate. For profile_apply and image_generation the response also carries the canned phrase (CR-04) to paste into chat as the trigger (the image_generation payload's elements include 自由記述, the free-text appearance notes, when set; the payload also gains image_description — the elements assembled server-side into one natural character description, the same assembly the in-app generation routes use — plus image_description_note instructing the chat side to pass that description to the image tool as the prompt itself instead of decomposing the elements back into an item list). CR-06: link_summary / trial_conversation payloads are enriched server-side with the profile's merged speech fields (speech / speech_structured), their sources (speech_sources), and manual_speech_fields — infer the non-manual speech fields from the background links/name and return them in the write-back result. CR-07: those payloads also carry user_relationship (「私との関係」) with a note to follow it in greeting/tone generation when set; it is the user's own specification and must never be changed by a write-back. CR-08: those payloads also carry the flavor setting (flavor: level + enabled traits; flavor_traits: all stored traits; manual_flavor_traits: the protected manual ones) — infer flavor traits from the background links/name and return them in the write-back result as flavor_traits [{label, examples[], scenes[], enabled}]; never change manual traits or the level. video_transcript (CR-17: fetch the transcripts of the profile's 参考動画URL and mine the dialogue for tone — normally queued by the 「自動生成」 button (runAutoGeneration) when an unprocessed video URL exists; when created through this action the payload is rebuilt server-side from the profile's current video URLs and context with force, and an already-open video_transcript request is refreshed instead of duplicated). CR-23: a YouTube playlist URL (youtube.com/playlist?list=…) among the video URLs is flagged in the payload as playlist_urls with a playlist_note — the chat side expands the list and fetches the transcript of every video in it, mining the whole list's dialogue together into one video_notes; per-video failures are reported in unreadable_videos as 「{playlist URL} 内の {video URL}（reason）」 so they stay tied to the playlist entry, and the playlist URL itself is marked attempted like any other video URL. CR-17: link_summary / trial_conversation payloads also carry video_notes (background.video_notes — tone findings from the reference videos' dialogue) as tone reference material. CR-19: when the profile's 「演じる時期・状況」 (background.portrayal_focus) is set, payloads additionally carry portrayal_focus + portrayal_focus_note — for link_summary / flavor_examples / video_transcript / image_generation, use ONLY the source material matching that portrayal/situation (for videos, the matching chapters/segments) and report back (portrayal_focus_no_match) instead of filling from other periods/states when nothing matches; for trial_conversation, respond in that portrayal/situation. When portrayal_focus is empty, no portrayal keys are added at all. CR-20: link_summary payloads state the unified speech/flavor merge rules in their notes (speech_note / speech_merge_note / note, flavor_note) — speech write-backs merge like CR-18 video write-backs (catchphrase union, first/second person fill-only, memo/style as integrated text) and flavor write-backs merge into existing auto traits instead of replacing them; video_transcript payloads carry the current flavor (flavor / flavor_traits with auto/manual distinction, manual_flavor_traits, flavor_note) and their results may carry flavor_traits. CR-21: the portrayal notes (portrayal_focus_note) now state the fall-back contract — when no source material matches the specified portrayal/situation, ignore the bias and build the summary/tone from ALL material as usual (never replace the summary or notes with a 'no material' text), and report the miss in the result as portrayal_focus_no_match: true with portrayal_focus_no_match_reason (a reason sentence). While a profile's portrayal check state is failed, its bias is inactive and NO portrayal keys are added to any payload (generation, trial, image) — the payload is exactly the one an unused-field profile gets. CR-22: trial_conversation payloads (acting) are enriched server-side with address_note — the standing instruction on how to address the user (呼びかけ・一般的な二人称の使い方) — for every profile regardless of its call_user_as / second_person settings, and a profile_apply payload created through this action gains it too; the generation kinds (link_summary / video_transcript / flavor_examples / image_generation) never carry it. CR-24: kind chara_chat_sync reflects one profile into the chara-chat app — normally queued automatically by createProfile/updateProfile when the form's 「キャラチャットに反映する」 checkbox is on; when created through this action the target is re-discovered server-side under the interop contract (primarily an app publishing the getAvatarReceiverInfo self-introduction; fallback an app publishing all of importCharactersBulk / getImportStates / getImportStatus), the payload is rebuilt with the discovered target slug, an already-open request for the profile is refreshed instead of duplicated, and the mediator is kicked; it errors when no receiver exists in this environment. For link_summary / trial_conversation, an already-open request of the same kind for the profile is likewise refreshed with the new payload instead of duplicated (image_generation / profile_apply always create a fresh request). CR-28: profile_apply and image_generation payloads for a profile are enriched server-side with reference_image — the generation reference resolved from the profile's current primary image (uploads carry an openable url alongside the internal blob_key) — and reference_image_note (never substitute another image found in the profile; fail the write-back when the reference cannot be obtained); a profile_apply payload's image_ref is replaced by the resolved reference value when one exists. F-4: trial_conversation payloads are enriched with base_greeting — the profile's greeting at queue time; the write-back compares it against the current greeting and never overwrites a greeting the user edited in the meantime (refreshing an already-pending request keeps its original base_greeting). F-10: link_summary / trial_conversation payloads also carry structured_priority_note — when the structured speech fields and the free-text tone memo disagree, the structured fields win. CR-29: link_summary payloads are enriched server-side with the standard two-stage fetch instruction (fetch_policy: two_stage_text_then_browser, link_fetch_note / fetch_fallback_note, and the same text inside note) — stage 1 is the existing text fetch and stage 2 is a real browser for any URL stage 1 could not read (network/DNS/connection failure, HTTP error, empty or JS-gated body); a URL may be returned in unreadable_links only after BOTH stages failed, with both stages' failure details in the recorded reason. Trial_conversation payloads carry the same fetch fields (their greeting/tone inference reads the same background links), link_summary requests without a profile carry them too, and video_transcript payloads carry the transcript variant (fetch_fallback_note / video_fetch_note) with the same both-stages rule for unreadable_videos. This applies to every profile as the standard read, not to any single profile. 画像登録の必須化: every image_generation and profile_apply payload also carries image_registration_note (and profile_id) — a generated image must be REGISTERED on the profile before the completion write-back (uploadImage with make_primary: true, then include its blob_key/file in the result; or include data_base64 + mime_type in the result for a small image), because an unregistered image never appears on the list card and an image_generation completion without a registrable image is recorded as a failure. The registered image always becomes the primary image, replacing the previous one on the card.",
    request: z.object({
      profile_id: z.string().min(1).nullable().default(null),
      kind: z.enum(schema.GENERATION_KINDS),
      payload: z.string().max(20000).default("{}"),
    }),
    response: z.object({
      request_id: z.string(),
      phrase: z.string().nullable(),
    }),
    privileged: [privileged.findProfileImportTarget],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let profileName: string | null = null;
      let payload = args.payload;
      // CR-12: flavor_examples requests are owned by the queue helper —
      // it rebuilds the payload from the profile's current targets and
      // refreshes an already-open request instead of duplicating it.
      if (args.kind === "flavor_examples") {
        if (!args.profile_id)
          throw new Error("反応・振る舞いの特徴の発話例の作成にはアバターの指定が必要です。");
        const row = await getRow(ctx, args.profile_id);
        const queuedId = await queueFlavorExamplesRequest(
          ctx,
          args.profile_id,
          row.name,
          parseData(row.data),
        );
        if (!queuedId)
          throw new Error("例文の自動作成が必要な反応・振る舞いの特徴の項目がありません。");
        ctx.invalidateQueries();
        return { request_id: queuedId, phrase: null };
      }
      // CR-17: video_transcript requests are owned by their queue
      // helper too — the payload is rebuilt server-side from the
      // profile's current video URLs and context, an already-open
      // request is refreshed instead of duplicated, and a manual
      // request (the detail screen's retry) re-queues every current
      // URL even after a failed attempt.
      if (args.kind === "video_transcript") {
        if (!args.profile_id)
          throw new Error("参考動画の取り込みにはアバターの指定が必要です。");
        const row = await getRow(ctx, args.profile_id);
        const videoData = parseData(row.data);
        const queuedId = await queueVideoTranscriptRequest(
          ctx,
          args.profile_id,
          row.name,
          videoData,
          {
            force: true,
            explicitRegeneration: true,
            // A remembered portrayal-removal repair rides along with
            // this explicit retry queue too (CR-21 addendum 2).
            memoryRepair: videoData.auto_generation_stale.memory_repair,
          },
        );
        if (!queuedId)
          throw new Error("参考動画URLが設定されていません。");
        ctx.invalidateQueries();
        return { request_id: queuedId, phrase: null };
      }
      // CR-24: chara_chat_sync requests are owned by their queue helper
      // too — the target is re-discovered at queue time (never taken
      // from the caller's payload), the payload is rebuilt server-side,
      // an already-open request is refreshed instead of duplicated, and
      // the mediator is kicked. With no import target discovered in
      // this environment the request cannot be created at all.
      if (args.kind === "chara_chat_sync") {
        if (!args.profile_id)
          throw new Error("キャラチャットへの反映にはアバターの指定が必要です。");
        const row = await getRow(ctx, args.profile_id);
        const target = await discoverCharaImportTarget(ctx);
        if (!target)
          throw new Error(
            "キャラチャットが見つかりません。",
          );
        const queuedId = await queueCharaChatSyncRequest(
          ctx,
          args.profile_id,
          row.name,
          row.updatedAt.toISOString(),
          target,
        );
        ctx.invalidateQueries();
        return { request_id: queuedId, phrase: null };
      }
      if (args.profile_id) {
        const row = await getRow(ctx, args.profile_id);
        profileName = row.name;
        // CR-06: link_summary / trial_conversation requests carry the
        // profile's merged speech fields, their sources, and the list of
        // manual fields, so the chat side can infer the missing (auto)
        // fields from the background links/name and write them back
        // without touching manual ones.
        if (args.kind === "link_summary" || args.kind === "trial_conversation") {
          const data = parseData(row.data);
          // D-2: payload assembly lives in the shared builders — the
          // caller's payload supplies the caller-priority keys
          // (links / name / speech_style / tuning / call_user_as /
          // background / note) and every server-owned key (tone
          // material CR-06/07/08/17, merge-rule notes CR-20, the
          // CR-29 fetch instruction, CR-19 portrayal fields, F-10) is
          // (re)built from the profile's current state there. The
          // final payload is unchanged from the previous inline build.
          const callerValues = parsePayloadObject(args.payload);
          if (args.kind === "link_summary") {
            payload = buildLinkSummaryPayload(data, callerValues, {
              memoryRepair: data.auto_generation_stale.memory_repair,
            });
          } else {
            // F-4 (TC-19): pin the greeting as it stands at queue
            // time. The write-back compares the profile's current
            // greeting against base_greeting: if the user edited the
            // greeting while the request was in flight, the generated
            // text must not overwrite their edit. When this call
            // refreshes an already-pending request (the upsert below),
            // the ORIGINAL base_greeting is kept — re-queueing does
            // not re-pin it, or the protection would dissolve.
            let baseGreeting = data.greeting;
            const openTrial = await db
              .select()
              .from(schema.generationRequests)
              .where(
                and(
                  eq(schema.generationRequests.profileId, args.profile_id),
                  eq(schema.generationRequests.kind, "trial_conversation"),
                  eq(schema.generationRequests.status, "pending"),
                ),
              );
            for (const r of openTrial) {
              if (previewPayloadInfo(r.payload).preview) continue;
              const prev = parsePayloadObject(r.payload);
              if (typeof prev.base_greeting === "string") {
                baseGreeting = prev.base_greeting;
                break;
              }
            }
            payload = buildTrialPayload(data, callerValues, {
              baseGreeting,
            });
          }
        }
        // CR-22: a profile_apply request created directly through
        // this action also always carries the standing address note
        // (the canonical path — updateProfile with apply_now — adds
        // it when building the payload there).
        if (args.kind === "profile_apply") {
          const obj: Record<string, unknown> = parsePayloadObject(
            args.payload,
          );
          obj.address_note = ADDRESS_NOTE;
          // CR-28: the same reference resolution as the canonical
          // updateProfile path — the generation reference comes from
          // the profile's current primary image (uploads carry an
          // openable url), and a caller-supplied image_ref that
          // disagrees with it is replaced by the resolved value.
          const data = parseData(row.data);
          const { ref_value, reference } = await buildReferenceImage(
            ctx,
            data,
          );
          obj.reference_image = reference;
          obj.reference_image_note = reference ? REFERENCE_IMAGE_NOTE : null;
          if (ref_value !== null) obj.image_ref = ref_value;
          payload = JSON.stringify(obj);
        }
        // CR-19: image_generation — only when 「演じる時期・状況」 is
        // set, the payload gains the value plus the instruction to
        // depict that portrayal/situation.
        // CR-21: a failed bias is inactive here too (no keys added).
        // CR-28: when the profile has a designated base image, the
        // generation reference (resolved from the current primary
        // image, uploads as an openable url) travels with the request
        // under the no-substitution contract.
        // 自然文組み立て (2026-12-22): the payload also gains
        // image_description — the element specification assembled
        // into one natural character description (the same assembly
        // the in-app generation routes use, image-description.ts) —
        // plus the note to pass it to the image tool as the prompt
        // itself instead of decomposing the elements back into an
        // item list. The elements object itself stays in the payload
        // unchanged for compatibility. Payload-carried elements win;
        // otherwise the profile's stored elements are assembled.
        if (args.kind === "image_generation") {
          const data = parseData(row.data);
          const obj: Record<string, unknown> = parsePayloadObject(
            args.payload,
          );
          let touched = false;
          const { reference } = await buildReferenceImage(ctx, data);
          if (reference) {
            obj.reference_image = reference;
            obj.reference_image_note = REFERENCE_IMAGE_NOTE;
            touched = true;
          }
          const pf = portrayalEffectiveValue(data);
          if (pf) {
            Object.assign(obj, portrayalFields(data, portrayalImageNote));
            touched = true;
          }
          const descriptionElements =
            elementsFromPayloadObject(obj) ??
            (hasFilledElements(data.image_base.elements)
              ? data.image_base.elements
              : null);
          if (descriptionElements) {
            obj.image_description =
              buildNaturalImageDescription(descriptionElements);
            obj.image_description_note = NATURAL_DESCRIPTION_NOTE;
            touched = true;
          }
          if (touched) payload = JSON.stringify(obj);
        }
      }
      // 画像登録の必須化: EVERY image_generation / profile_apply
      // payload carries the registration instruction, added here
      // server-side so client-built payloads (create flow, 「画像を
      // 再生成」 button, retry) and reference-less requests carry it
      // exactly like enriched ones. profile_id rides along so the
      // chat side can call uploadImage for the right profile.
      if (
        args.kind === "image_generation" ||
        args.kind === "profile_apply"
      ) {
        const obj: Record<string, unknown> = parsePayloadObject(payload);
        if (args.profile_id) obj.profile_id = args.profile_id;
        // 自然文組み立て: an image_generation request without a
        // profile still gains the natural description when its
        // payload itself carries filled elements (the profile path
        // above already added it otherwise).
        if (
          args.kind === "image_generation" &&
          typeof obj.image_description !== "string"
        ) {
          const descriptionElements = elementsFromPayloadObject(obj);
          if (descriptionElements) {
            obj.image_description =
              buildNaturalImageDescription(descriptionElements);
            obj.image_description_note = NATURAL_DESCRIPTION_NOTE;
          }
        }
        withImageRegistrationNote(
          obj,
          args.kind === "image_generation"
            ? IMAGE_REGISTRATION_NOTE
            : SWITCH_IMAGE_REGISTRATION_NOTE,
        );
        payload = JSON.stringify(obj);
      }
      // CR-29: a link_summary request without a profile (no enrichment
      // above) still carries the standard two-stage fetch instruction —
      // the fallback is a property of the kind, not of one profile.
      if (args.kind === "link_summary" && !payload.includes("link_fetch_note")) {
        const obj: Record<string, unknown> = parsePayloadObject(payload);
        assignLinkFetchFields(obj);
        obj.summary_note = SUMMARY_CONTENT_NOTE;
        if (typeof obj.note !== "string" || !obj.note.includes("二段階"))
          obj.note =
            (typeof obj.note === "string" && obj.note
              ? obj.note + " "
              : "") +
            SUMMARY_CONTENT_NOTE +
            " " +
            LINK_FETCH_FALLBACK_NOTE;
        payload = JSON.stringify(obj);
      }
      const now = new Date();
      // R-6: link_summary / trial_conversation go through the upsert —
      // an already-open request of the same kind for the profile is
      // refreshed with the new payload instead of duplicated.
      // image_generation / profile_apply always insert a fresh row.
      let id: string;
      if (
        args.profile_id &&
        (args.kind === "link_summary" || args.kind === "trial_conversation")
      ) {
        id = await upsertOpenGenerationRequest(
          ctx,
          args.profile_id,
          args.kind,
          () => payload,
        );
      } else {
        id = newId("gen");
        await insertPendingGenerationRequest(db, {
          id,
          profileId: args.profile_id,
          kind: args.kind,
          payload,
          now,
        });
      }
      // Mark preparation as pending for the corresponding item.
      // profile_apply (CR-03) has no preparation item, so it never touches
      // the profile here.
      if (args.profile_id && args.kind !== "profile_apply") {
        // Written WITHOUT withPreparation, exactly as before (B-3):
        // the pending hint is stored as-is and re-derived on read.
        await mutateProfileData(
          ctx,
          args.profile_id,
          (data) => {
            const prep = { ...data.preparation };
            const errors = { ...data.preparation_errors };
            // Queuing a (re)try clears that item's failed state and
            // reason (D-03 retry path).
            if (args.kind === "image_generation") { prep.image = "pending"; errors.image = null; }
            if (args.kind === "link_summary") { prep.link_summary = "pending"; errors.link_summary = null; }
            if (args.kind === "trial_conversation") { prep.greeting = "pending"; errors.greeting = null; }
            data.preparation = prep;
            data.preparation_errors = errors;
          },
          { skipMissing: true, withPrep: false, now },
        );
      }
      // In-app auto-generation: link_summary / trial_conversation
      // (including the detail screen's retry buttons and the
      // 試し会話 request) run now; flavor_examples / video_transcript
      // were already kicked by their queue helpers above.
      // profile_apply / image_generation stay chat-side.
      if (args.kind === "link_summary" || args.kind === "trial_conversation")
        await kickAutoGenerationRequest(ctx, id);
      // The queued request covers the current inputs: clear the
      // corresponding 未生成 flags (a failure stays visible through
      // the preparation failed state).
      if (args.profile_id && args.kind === "link_summary")
        await clearAutoGenerationStale(ctx, args.profile_id, {
          links: false,
          portrayal: false,
          memory_repair: false,
        });
      if (args.profile_id && args.kind === "trial_conversation")
        await clearAutoGenerationStale(ctx, args.profile_id, {
          background: false,
        });
      ctx.invalidateQueries();
      return {
        request_id: id,
        phrase:
          profileName && args.kind === "profile_apply"
            ? applyPhrase(profileName, id)
            : profileName && args.kind === "image_generation"
              ? imageGenerationPhrase(profileName, id)
              : null,
      };
    },
  }),

  runAutoGeneration: defineAction({
    description:
      "Legacy direct-apply auto-generation: runs the profile's needed auto-generation in one go and applies results to the stored profile as they complete. The create/edit screens' 「自動生成」 button no longer uses this — it is preview-based (startAutoGenerationPreview; results apply only when the user saves). This action remains for explicit agent-side regeneration of a saved profile. Saving a profile does not start auto-generation. It queues exactly what is needed from the profile's current stored state and kicks each request in-app (no canned phrase): link_summary when reference links exist and the summary is missing, failed, or marked 未生成 (links/portrayal changed since the last queue); trial_conversation always (挨拶の例・口調・反応・振る舞いの特徴の自動入力 — with the CR-32 regenerate_from_background replacement rules when the background text is marked 未生成, the greeting is missing, or its generation failed; manual speech fields and manual flavor traits are never overwritten, and a greeting the user edited in the meantime is protected by the base_greeting pin); flavor_examples when a trait has auto_examples on and no examples yet; video_transcript when reference videos exist and are unprocessed, failed, or marked 未生成 (force re-processing when the portrayal specification changed or the last attempt failed; a remembered portrayal-removal avatar_memory repair rides along with the link/video payloads). Already-open requests of a kind are refreshed instead of duplicated. Queued kinds clear their 未生成 flags; failures surface through the preparation failed state with reasons, and pressing the button again retries them. Returns the queued kinds and their request ids (null for kinds not queued).",
    request: z.object({ profile_id: z.string().min(1) }),
    response: z.object({
      queued_kinds: z.array(
        z.enum(AUTO_GEN_KINDS),
      ),
      request_ids: z.object({
        link_summary: z.string().nullable(),
        trial_conversation: z.string().nullable(),
        flavor_examples: z.string().nullable(),
        video_transcript: z.string().nullable(),
      }),
    }),
    async handler(ctx, args) {
      const row = await getRow(ctx, args.profile_id);
      if (row.deletedAt)
        throw new Error("ゴミ箱のアバターでは自動生成できません。");
      const data = parseData(row.data);
      const prep = calcPreparation(data);
      const stale = data.auto_generation_stale;
      const links = normalizeUrlList(data.background.links);
      const videoUrls = normalizeUrlList(data.background.video_urls);
      const queued: (
        | "link_summary"
        | "trial_conversation"
        | "flavor_examples"
        | "video_transcript"
      )[] = [];
      const requestIds = {
        link_summary: null as string | null,
        trial_conversation: null as string | null,
        flavor_examples: null as string | null,
        video_transcript: null as string | null,
      };

      // 参考リンクのまとめ: only when needed (missing / failed / 未生成の変更).
      if (
        links.length > 0 &&
        (stale.links ||
          stale.portrayal ||
          !data.background.link_summary?.trim() ||
          prep.link_summary === "failed")
      ) {
        const requestId = await upsertOpenGenerationRequest(
          ctx,
          args.profile_id,
          "link_summary",
          () =>
            buildLinkSummaryPayload(
              data,
              { links },
              { memoryRepair: stale.memory_repair },
            ),
        );
        // The item is 処理中 again: pending hint on, failure reason off
        // (the D-03 retry shape createGenerationRequest also writes).
        await mutateProfileData(ctx, args.profile_id, (current) => {
          current.preparation = {
            ...current.preparation,
            link_summary: "pending",
          };
          current.preparation_errors = {
            ...current.preparation_errors,
            link_summary: null,
          };
        });
        await kickAutoGenerationRequest(ctx, requestId);
        await clearAutoGenerationStale(ctx, args.profile_id, {
          links: false,
          portrayal: false,
          memory_repair: false,
        });
        requestIds.link_summary = requestId;
        queued.push("link_summary");
      }

      // 挨拶の例・口調・反応・振る舞いの特徴の自動入力: always — pressing the
      // button is the explicit request to (re)infer the auto fields
      // from the current 人物設定 / 参考資料. Replacement rules
      // (CR-32) when the background changed since the last queue or
      // the greeting itself is missing/failed; merge rules otherwise.
      if (
        stale.background ||
        !data.greeting?.trim() ||
        prep.greeting === "failed"
      ) {
        requestIds.trial_conversation = await queueBackgroundRegenRequest(
          ctx,
          args.profile_id,
          row.name,
          data,
        );
      } else {
        const requestId = await upsertOpenGenerationRequest(
          ctx,
          args.profile_id,
          "trial_conversation",
          () =>
            buildTrialPayload(data, {
              name: row.name,
              speech_style: data.speech.style,
              call_user_as: data.call_user_as,
              background: data.background.text,
              links: data.background.links,
              note: TRIAL_CREATE_NOTE,
            }),
        );
        await kickAutoGenerationRequest(ctx, requestId);
        await clearAutoGenerationStale(ctx, args.profile_id, {
          background: false,
        });
        requestIds.trial_conversation = requestId;
      }
      queued.push("trial_conversation");

      // 反応・振る舞いの特徴の発話例: traits with auto_examples on and no examples.
      const flavorRequestId = await queueFlavorExamplesRequest(
        ctx,
        args.profile_id,
        row.name,
        data,
      );
      if (flavorRequestId) {
        requestIds.flavor_examples = flavorRequestId;
        queued.push("flavor_examples");
      }

      // 参考動画の取り込み: unprocessed / failed / 未生成の変更.
      if (
        videoUrls.length > 0 &&
        (stale.video ||
          stale.portrayal ||
          prep.video === "failed" ||
          unprocessedVideoUrls(data).length > 0)
      ) {
        const videoRequestId = await queueVideoTranscriptRequest(
          ctx,
          args.profile_id,
          row.name,
          data,
          {
            // A changed portrayal specification re-selects material
            // from already-processed videos too (CR-20); a failed
            // attempt retries every current URL. Otherwise only the
            // unprocessed URLs queue, as before.
            force: stale.portrayal || prep.video === "failed",
            memoryRepair: stale.memory_repair,
          },
        );
        if (videoRequestId) {
          requestIds.video_transcript = videoRequestId;
          queued.push("video_transcript");
        }
      }

      ctx.invalidateQueries();
      return { queued_kinds: queued, request_ids: requestIds };
    },
  }),

  startAutoGenerationPreview: defineAction({
    description:
      "自動生成プレビュー方式 (2026-12-21): starts the create/edit screens' single 「自動生成」 button WITHOUT saving. The caller passes the form input exactly as typed (name + data; profile_id null on the create screen, the existing id on the edit screen). Nothing is saved: no profile is created on the create screen (no card appears), and an existing profile is not modified — no preparation item flips and no 未生成 flag clears. Exactly the needed kinds are queued as preview requests in one preview group and kicked in-app: link_summary when reference links exist and the summary is missing, failed, or its inputs (links / portrayal_focus) changed since the stored profile; trial_conversation always (挨拶の例・口調・反応・振る舞いの特徴の自動入力, with the CR-32 regenerate_from_background replacement rules on the edit screen when the background text changed, is marked 未生成, or the greeting is missing/failed); flavor_examples when a trait has auto_examples on and no examples; video_transcript when reference videos exist and are unprocessed, failed, or their inputs changed. Manual speech fields and manual flavor traits in the passed data are protected exactly as in normal generation. Results are written back onto the preview rows only (completeGenerationRequest records them without applying) and read through getAutoGenerationPreview; they reach the profile only when the user saves (applyAutoGenerationPreview), and discardAutoGenerationPreview drops them so a later save applies nothing. Returns the preview group id and the queued kinds/request ids.",
    request: z.object({
      profile_id: z.string().min(1).nullable().default(null),
      name: z.string().trim().min(1).max(100),
      data: profileDataSchema,
    }),
    response: z.object({
      preview_group: z.string(),
      queued_kinds: z.array(
        z.enum(AUTO_GEN_KINDS),
      ),
      request_ids: z.object({
        link_summary: z.string().nullable(),
        trial_conversation: z.string().nullable(),
        flavor_examples: z.string().nullable(),
        video_transcript: z.string().nullable(),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let stored: ProfileData | null = null;
      if (args.profile_id) {
        const row = await getRow(ctx, args.profile_id);
        if (row.deletedAt)
          throw new Error("ゴミ箱のアバターでは自動生成できません。");
        stored = parseData(row.data);
      }
      // The generation input is the form exactly as typed; only
      // generation-managed bookkeeping the form does not carry
      // (deletion records, preparation outcome, 未生成 flags, image
      // preview state, chara-chat sync state) comes from the stored
      // profile, so manual protection and tombstones judge correctly.
      let data = normalizeSpeechSources(migrateCatchphraseIntoStyle(args.data));
      if (stored) {
        data = {
          ...data,
          preparation: stored.preparation,
          preparation_errors: stored.preparation_errors,
          image_preview: stored.image_preview,
          representative_image_elements:
            stored.representative_image_elements,
          chara_chat_sync: stored.chara_chat_sync,
          chara_chat_synced_at: stored.chara_chat_synced_at,
          avatar_memory_revision: stored.avatar_memory_revision,
          deletion_records: stored.deletion_records,
          auto_generation_stale: stored.auto_generation_stale,
        };
      }
      const stale = data.auto_generation_stale;
      const storedPrep = stored ? calcPreparation(stored) : null;
      const links = normalizeUrlList(data.background.links);
      const videoUrls = normalizeUrlList(data.background.video_urls);
      const linksChanged =
        !!stored &&
        normalizeUrlList(stored.background.links).join("\n") !== links.join("\n");
      const videoChanged =
        !!stored &&
        normalizeUrlList(stored.background.video_urls).join("\n") !==
          videoUrls.join("\n");
      const backgroundChanged =
        !!stored && stored.background.text !== data.background.text;
      const portrayalChanged =
        portrayalFocusValue(data) !==
        (stored ? portrayalFocusValue(stored) : null);
      if (portrayalChanged) {
        // The check state belongs to the previous specification; a
        // changed one is judged afresh by this preview (the same
        // reset updateProfile performs on save).
        data = {
          ...data,
          background: {
            ...data.background,
            portrayal_focus_status: "unknown",
            portrayal_focus_failure_reason: null,
            portrayal_focus_checks: {
              link_summary: null,
              video_transcript: null,
            },
          },
        };
      }
      const memoryRepair =
        stale.memory_repair ||
        (!!stored &&
          !!portrayalFocusValue(stored) &&
          !portrayalFocusValue(data));
      const group = newId("pv");
      const context = previewContext(args.name, data);
      const queued: (
        | "link_summary"
        | "trial_conversation"
        | "flavor_examples"
        | "video_transcript"
      )[] = [];
      const requestIds = {
        link_summary: null as string | null,
        trial_conversation: null as string | null,
        flavor_examples: null as string | null,
        video_transcript: null as string | null,
      };
      const queuePreview = async (
        kind: (typeof queued)[number],
        payload: string,
      ) => {
        const id = newId("gen");
        await insertPendingGenerationRequest(db, {
          id,
          profileId: args.profile_id,
          kind,
          payload,
          now: new Date(),
        });
        await kickAutoGenerationRequest(ctx, id);
        requestIds[kind] = id;
        queued.push(kind);
      };

      // 参考リンクのまとめ: only when needed (missing / failed / inputs changed).
      if (
        links.length > 0 &&
        (stale.links ||
          stale.portrayal ||
          linksChanged ||
          portrayalChanged ||
          !data.background.link_summary?.trim() ||
          storedPrep?.link_summary === "failed")
      ) {
        await queuePreview(
          "link_summary",
          withPreviewFields(
            buildLinkSummaryPayload(
              data,
              {
                links,
                name: args.name,
                background: data.background.text,
                summary: data.summary,
              },
              { memoryRepair },
            ),
            group,
            context,
            { base_link_summary: data.background.link_summary ?? null },
          ),
        );
      }

      // 挨拶の例・口調・反応・振る舞いの特徴の自動入力: always — pressing the
      // button is the explicit request to (re)infer the auto fields
      // from the input on screen, as a preview.
      const regenerate =
        !!stored &&
        (stale.background ||
          (backgroundChanged && !!data.background.text.trim()) ||
          !data.greeting.trim() ||
          storedPrep?.greeting === "failed");
      // 人物設定を狙って直した作り直しでは、手書きの挨拶の例・
      // 動画メモもプレビュー採用で置き換わる (user decision
      // 2026-12-25) — but only then: a preview queued merely
      // because the greeting is missing/failed, or on the create
      // screen, keeps protecting hand-written values. The marker
      // rides the payload so the preview screen can warn before
      // adoption and completeGenerationRequest can authorize the
      // replacement; an edit made after queueing is still saved
      // by the base_greeting / base_video_notes pins.
      const backgroundChangedForPreview =
        !!stored &&
        (stale.background ||
          (backgroundChanged && !!data.background.text.trim()));
      const manualGreeting =
        !!data.greeting.trim() &&
        (data.greeting_source === "manual" ||
          (!!stored &&
            (data.greeting !== stored.greeting ||
              stored.greeting_source === "manual")));
      const manualVideoNotes =
        !!(data.background.video_notes ?? "").trim() &&
        (data.background.video_notes_source === "manual" ||
          (!!stored &&
            (data.background.video_notes !==
              stored.background.video_notes ||
              stored.background.video_notes_source === "manual")));
      await queuePreview(
        "trial_conversation",
        withPreviewFields(
          buildTrialPayload(
            data,
            {
              name: args.name,
              speech_style: data.speech.style,
              tuning: data.speech.tuning,
              call_user_as: data.call_user_as,
              background: data.background.text,
              background_text: data.background.text,
              links: data.background.links,
              note: regenerate
                ? BACKGROUND_REGEN_NOTE
                : TRIAL_CREATE_NOTE,
            },
            { regenerateFromBackground: regenerate },
          ),
          group,
          context,
          backgroundChangedForPreview && manualGreeting
            ? { preview_replaces_manual_greeting: true }
            : {},
        ),
      );

      // 反応・振る舞いの特徴の発話例: traits with auto_examples on and no examples.
      const flavorTargets = flavorExamplesTargets(data);
      if (flavorTargets.length > 0) {
        await queuePreview(
          "flavor_examples",
          withPreviewFields(
            buildFlavorExamplesPayload(args.name, data, flavorTargets),
            group,
            context,
          ),
        );
      }

      // 参考動画の取り込み: unprocessed / failed / inputs changed.
      if (
        videoUrls.length > 0 &&
        (stale.video ||
          stale.portrayal ||
          videoChanged ||
          portrayalChanged ||
          storedPrep?.video === "failed" ||
          // A 人物設定-change preview also re-creates hand-written
          // 動画メモ on adoption (user decision 2026-12-25), so the
          // video preview must be queued even when every video was
          // already processed and nothing video-side changed.
          (backgroundChangedForPreview && manualVideoNotes) ||
          unprocessedVideoUrls(data).length > 0)
      ) {
        const force =
          stale.portrayal ||
          portrayalChanged ||
          storedPrep?.video === "failed" ||
          (backgroundChangedForPreview && manualVideoNotes);
        const unprocessed = force
          ? videoUrls
          : unprocessedVideoUrls(data).length > 0
            ? unprocessedVideoUrls(data)
            : videoUrls;
        await queuePreview(
          "video_transcript",
          withPreviewFields(
            buildVideoTranscriptPayload(args.name, data, unprocessed, {
              memoryRepair,
            }),
            group,
            context,
            {
              base_video_notes: data.background.video_notes ?? null,
              ...(backgroundChangedForPreview && manualVideoNotes
                ? { preview_replaces_manual_video_notes: true }
                : {}),
            },
          ),
        );
      }

      return {
        preview_group: group,
        queued_kinds: queued,
        request_ids: requestIds,
      };
    },
  }),

  getAutoGenerationPreview: defineAction({
    description:
      "自動生成プレビュー方式: reads one auto-generation preview group (from startAutoGenerationPreview) — every preview request in it, oldest first, with its kind, status (pending/processing = 生成中, completed = プレビュー表示可能, failed = 失敗 with reason), payload, result, and whether it was discarded or already adopted by a save. The create/edit screens poll this while generation runs and render completed results as the preview (「採用するには保存が必要です」); the kicked generation agent also reads its request payload through this action. Preview results are NOT on the profile until applyAutoGenerationPreview adopts them at save time.",
    request: z.object({ preview_group: z.string().min(1).max(200) }),
    response: z.object({
      requests: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(AUTO_GEN_KINDS),
          status: z.enum(["pending", "processing", "completed", "failed"]),
          payload: z.string(),
          result: z.string().nullable(),
          reason: z.string().nullable(),
          discarded: z.boolean(),
          adopted: z.boolean(),
          created_at: z.string(),
          updated_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const rows = await previewGroupRows(ctx, args.preview_group);
      return {
        requests: rows
          .filter(
            (
              r,
            ): r is GenRow & { kind: AutoGenKind } =>
              AUTO_GENERATION_KINDS.has(r.kind),
          )
          .map((r) => {
            const info = previewPayloadInfo(r.payload);
            return {
              id: r.id,
              kind: r.kind,
              status: r.status,
              payload: r.payload,
              result: r.result,
              reason: r.reason,
              discarded: info.discarded,
              adopted: info.adopted,
              created_at: r.createdAt.toISOString(),
              updated_at: r.updatedAt.toISOString(),
            };
          }),
      };
    },
  }),

  discardAutoGenerationPreview: defineAction({
    description:
      "自動生成プレビュー方式: discards one auto-generation preview group. Every not-yet-adopted preview request in the group is marked discarded (recorded failed with the reason 「プレビューを破棄しました」; a generation still running stops at its write-back, which is refused). Already-adopted requests (a previous save applied them) are untouched history. After discarding, saving the form applies none of the preview results. Returns how many requests were discarded.",
    request: z.object({ preview_group: z.string().min(1).max(200) }),
    response: z.object({ discarded: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await previewGroupRows(ctx, args.preview_group);
      let discarded = 0;
      for (const row of rows) {
        const info = previewPayloadInfo(row.payload);
        if (!info.preview || info.adopted || info.discarded) continue;
        const obj = parsePayloadObject(row.payload);
        obj.preview_discarded = true;
        await db
          .update(schema.generationRequests)
          .set({
            payload: JSON.stringify(obj),
            status: "failed",
            reason: "プレビューを破棄しました",
            updatedAt: new Date(),
          })
          .where(eq(schema.generationRequests.id, row.id));
        discarded++;
      }
      ctx.invalidateQueries();
      return { discarded };
    },
  }),

  applyAutoGenerationPreview: defineAction({
    description:
      "自動生成プレビュー方式: adopts a preview group into a profile — called by the create/edit screens right after the profile save succeeds, so 保存 is what makes the preview take effect. Every completed, not-yet-adopted preview request is replayed through the normal write-back application (link_summary, trial_conversation, video_transcript, then flavor_examples) with exactly the established rules: manual speech fields and manual flavor traits are never overwritten, a greeting edited after the preview was generated is kept (base_greeting pin), a link_summary / video_notes the user edited after the preview is kept (base pins), merge vs CR-32 replacement rules follow the payload, preparation outcomes and portrayal verdicts record as usual, and the corresponding 未生成 flags clear. Pending/failed previews are not applied and stay in the group (remaining) so a later save can adopt them once completed; already-adopted requests are skipped, so calling this again after another save is safe. profile_id is the just-saved profile (a create-screen preview has no profile until then). Returns the applied kinds and the remaining preview requests.",
    request: z.object({
      profile_id: z.string().min(1),
      preview_group: z.string().min(1).max(200),
    }),
    response: z.object({
      applied_kinds: z.array(
        z.enum(AUTO_GEN_KINDS),
      ),
      remaining: z.array(
        z.object({
          kind: z.enum(AUTO_GEN_KINDS),
          status: z.enum(["pending", "processing", "completed", "failed"]),
        }),
      ),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const target = await getRow(ctx, args.profile_id);
      if (target.deletedAt)
        throw new Error("ゴミ箱のアバターにはプレビューを採用できません。");
      const order: Record<string, number> = {
        link_summary: 0,
        trial_conversation: 1,
        video_transcript: 2,
        flavor_examples: 3,
      };
      const rows = (await previewGroupRows(ctx, args.preview_group)).sort(
        (a, b) =>
          (order[a.kind] ?? 9) - (order[b.kind] ?? 9) ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      );
      const applied: AutoGenKind[] = [];
      for (const row of rows) {
        const info = previewPayloadInfo(row.payload);
        if (!info.preview || info.adopted || info.discarded) continue;
        if (row.status !== "completed") continue;
        if (!AUTO_GENERATION_KINDS.has(row.kind)) continue;
        const payloadObj = parsePayloadObject(row.payload);
        let result = row.result;
        // Manual-edit pins: a summary / video_notes the user changed
        // after the preview was generated (and just saved) wins over
        // the previewed text; the rest of the result still applies.
        if (
          (row.kind === "link_summary" &&
            "base_link_summary" in payloadObj) ||
          (row.kind === "video_transcript" &&
            "base_video_notes" in payloadObj)
        ) {
          const current = parseData(
            (await getRow(ctx, args.profile_id)).data,
          );
          const stripKey =
            row.kind === "link_summary" ? "summary" : "video_notes";
          const base =
            row.kind === "link_summary"
              ? payloadObj.base_link_summary
              : payloadObj.base_video_notes;
          const currentValue =
            row.kind === "link_summary"
              ? current.background.link_summary
              : current.background.video_notes;
          if ((currentValue ?? null) !== (base ?? null) && result) {
            try {
              const parsed = JSON.parse(result) as Record<
                string,
                unknown
              >;
              if (stripKey in parsed) {
                delete parsed[stripKey];
                result = JSON.stringify(parsed);
              }
            } catch {
              // A non-JSON result carries no summary/notes field to
              // strip; it applies as returned.
            }
          }
        }
        const adoptedPayload = { ...payloadObj };
        delete adoptedPayload.preview;
        delete adoptedPayload.preview_note;
        delete adoptedPayload.preview_context;
        delete adoptedPayload.base_link_summary;
        delete adoptedPayload.base_video_notes;
        adoptedPayload.preview_adopted = true;
        await db
          .update(schema.generationRequests)
          .set({
            profileId: args.profile_id,
            payload: JSON.stringify(adoptedPayload),
            status: "processing",
            updatedAt: new Date(),
          })
          .where(eq(schema.generationRequests.id, row.id));
        await completeGenerationRequestImpl(ctx, {
          request_id: row.id,
          status: "completed",
          result,
          reason: null,
        });
        applied.push(
          row.kind as (typeof applied)[number],
        );
      }
      if (applied.length > 0) {
        const current = parseData(
          (await getRow(ctx, args.profile_id)).data,
        );
        const hasLinks = current.background.links.some((l) => l.trim());
        const hasVideos = normalizeUrlList(
          current.background.video_urls,
        ).length > 0;
        await clearAutoGenerationStale(ctx, args.profile_id, {
          ...(applied.includes("trial_conversation")
            ? { background: false }
            : {}),
          ...(applied.includes("link_summary") ? { links: false } : {}),
          ...(applied.includes("video_transcript")
            ? { video: false }
            : {}),
          ...((applied.includes("link_summary") || !hasLinks) &&
          (applied.includes("video_transcript") || !hasVideos)
            ? { portrayal: false }
            : {}),
          ...(applied.includes("link_summary") ||
          applied.includes("video_transcript")
            ? { memory_repair: false }
            : {}),
        });
      }
      const remainingRows = await previewGroupRows(
        ctx,
        args.preview_group,
      );
      const remaining = remainingRows
        .filter((r) => {
          const info = previewPayloadInfo(r.payload);
          return (
            info.preview &&
            !info.adopted &&
            !info.discarded &&
            AUTO_GENERATION_KINDS.has(r.kind)
          );
        })
        .map((r) => ({
          kind: r.kind as (typeof applied)[number],
          status: r.status,
        }));
      ctx.invalidateQueries();
      return { applied_kinds: [...new Set(applied)], remaining };
    },
  }),

  listGenerationRequests: defineAction({
    description:
      "Lists generation requests, optionally only open ones or only those for one profile, newest first. Auto-generation preview requests (payload.preview, 自動生成プレビュー方式) are NOT listed — they apply nothing until the user saves and are read through getAutoGenerationPreview by group; adopted previews appear as normal history. F-2: a profile_apply request's payload is returned with reference_image / image_ref resolved at READ time from the profile's current primary image (the same resolution switch requests use) — every other payload field stays frozen at creation, and the stored payload is never rewritten. F-14: OPEN requests (pending or processing) whose target profile is in the trash are NOT listed — the same rule F-8 applies to switch requests — so a trashed profile's queued work never looks processable; the request rows are kept untouched and reappear when the profile is restored, and closed (completed / failed) requests stay listed as history. image_generation / profile_apply payloads are returned with image_registration_note attached at read time when the stored payload predates it (a generated image must be registered on the profile before the completion write-back, or the card shows nothing and the completion is recorded as a failure).",
    request: z.object({
      only_open: z.boolean().default(false),
      profile_id: z.string().min(1).nullable().default(null),
      limit: z.number().int().positive().max(100).default(30),
    }),
    response: z.object({ requests: z.array(generationRequestOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let rows = await db
        .select()
        .from(schema.generationRequests)
        .orderBy(desc(schema.generationRequests.createdAt))
        .limit(200);
      // Preview requests (自動生成プレビュー方式) are not listed
      // here — they apply nothing until saved and are read through
      // getAutoGenerationPreview by group. Adopted previews lose the
      // preview flag and appear as normal history.
      rows = rows.filter((r) => !previewPayloadInfo(r.payload).preview);
      if (args.profile_id)
        rows = rows.filter((r) => r.profileId === args.profile_id);
      if (args.only_open)
        rows = rows.filter((r) => isOpenStatus(r.status));
      // F-14: an OPEN generation request whose target profile is in
      // the trash is NOT listed as a processing target — from the
      // chat side it must not look processable while the profile is
      // deleted (the F-8 rule for switch requests, applied here).
      // The request row itself is kept untouched, so restoring the
      // profile makes it reappear exactly as it was; closed requests
      // are history and stay listed.
      const openProfileIds = [
        ...new Set(
          rows
            .filter((r) => isOpenStatus(r.status) && r.profileId)
            .map((r) => r.profileId as string),
        ),
      ];
      const trashed = await trashedProfileIds(ctx, openProfileIds);
      if (trashed.size > 0)
        rows = rows.filter(
          (r) =>
            !(
              isOpenStatus(r.status) &&
              r.profileId &&
              trashed.has(r.profileId)
            ),
        );
      rows = rows.slice(0, args.limit);
      const requests = await toGenOutMany(ctx, rows);
      return { requests };
    },
  }),

  completeGenerationRequest: defineAction({
    description:
      "Writes back a generation request result, field-scoped to the request kind. For an auto-generation PREVIEW request (payload.preview, 自動生成プレビュー方式) the write-back is recorded on the request row only — the profile, its preparation items, and its 未生成 flags are untouched until the user saves and applyAutoGenerationPreview adopts the result through this same application path; a discarded preview refuses write-backs. (other profile fields and edits made in the meantime are preserved, D-02/R-12). For link_summary, result JSON {summary, unreadable_links} is applied; for image_generation, the result must carry a registrable image — {data_base64, mime_type} (stored as a blob here; small images only, the result cap applies), {blob_key, file} of an image already registered via uploadImage, {url}, or a file/image_ref confirming an already-registered entry — and the registered image ALWAYS becomes the primary image and is recorded with source \"generated\" — including an entry first registered via uploadImage and confirmed by the write-back (existing images stay in the list; candidate_id is cleared, image_ref synced, thumbnail regenerated), so a regeneration replaces what the list card shows; a completed image_generation write-back with no registrable image (bare file path, candidate id only, empty result) does NOT mark the image item done — the request is recorded as failed with the reason 「書き戻しに画像が含まれていませんでした」 and the image preparation item flips to failed for retry; for trial_conversation the greeting text is stored — except a manual greeting (greeting_source manual), which ordinary generation never overwrites: it is replaced only by an explicit re-creation (payload explicit_greeting_regeneration: true) or by adopting an 自動生成 preview queued after a 人物設定 change (payload preview_replaces_manual_greeting), and the F-4 base_greeting pin still wins over both. A manual video_notes is likewise replaced only by explicit_video_notes_regeneration or a 人物設定-change preview adoption (preview_replaces_manual_video_notes). CR-06: link_summary / trial_conversation results may also carry structured speech fields — flat keys (first_person, second_person, call_user_as, memo, style; a legacy catchphrase is folded into style) or a nested speech/speech_structured object — which are stored as auto-generated values; fields the user set manually (speech.sources = manual) are never overwritten. CR-08: those results may also carry flavor traits (flavor_traits, flavor.traits, or traits: [{label, examples[], scenes[], enabled}]). CR-20: flavor write-backs MERGE into the existing auto traits instead of replacing them — a trait whose label matches an existing auto trait is updated on top of it (examples union-merged; scenes/enabled/frequency keep the stored values), a new label is added as a new auto trait, and auto traits absent from the write-back are kept; manual flavor traits are kept exactly and the flavor level never changes. For profile_apply (CR-03), result JSON may carry only {candidate_id, image_ref} (image_ref also accepted as image_base.image_ref) — those two fields alone are written back and everything else is preserved; when the result explicitly carries an image (data_base64 / blob_key / url / nested image) it is additionally registered and made primary through the image_generation path; a failed profile_apply touches no profile field. CR-12: for flavor_examples, the result carries example lines per trait — {examples_by_trait: {<trait id>: [lines]}} (flavor_examples in the same shape, or a traits-style array, are also accepted) — and each line set is stored on its trait ONLY if that trait still has no examples (examples the user typed in the meantime win and are never overwritten); a failed flavor_examples touches no profile field and no preparation item. A link_summary / trial_conversation write-back that creates auto flavor traits with auto_examples on and no examples queues a flavor_examples request for them. On failed (other kinds), only that kind's preparation item flips to failed and the reason is stored on the profile (preparation_errors) so the UI can show it with a retry path (D-03). CR-17: for video_transcript, the result is {video_notes, catchphrases[], unreadable_videos[]} — video_notes is stored on background.video_notes, catchphrases and any other speech fields in the result are applied as auto tone material (manual speech fields are never overwritten, CR-06 rule), unreadable_videos are recorded on the profile, and every current video URL is marked attempted (video_processed_urls). CR-20: link_summary / trial_conversation speech write-backs follow the same merge rules as video_transcript (see CR-18 below), and video_transcript results may also carry flavor_traits, applied with the CR-20 flavor merge. CR-18: video_transcript speech write-backs MERGE with existing auto fields instead of replacing them — 特徴的な言い回し items are union-merged into style's 特徴的な言い回し line by the server (stored items always kept even when the returned style omits the line; new candidates from the catchphrases array, a legacy catchphrase, or the returned line are appended, deduplicated, joined with '／'), first_person / second_person are filled only when currently unset (an existing value is never overwritten), and memo / style in the result are treated as text already integrated with the existing tone (the request payload's note instructs the chat side to return them that way) and applied to the auto field as returned. A completed batch where every video was unreadable and no notes were produced flips the video preparation item to failed with the unreadable list as the reason; a failed video_transcript flips only the video item to failed with the reason — in both cases the profile itself and all other fields stay untouched and the profile remains usable. Write-backs for trashed profiles are recorded on the request only. CR-21: completed link_summary / video_transcript write-backs also record a portrayal verdict against the profile's current portrayal_focus (background.portrayal_focus_checks): result portrayal_focus_no_match: true (with portrayal_focus_no_match_reason) records a no_match for that kind; otherwise a completed link_summary records a match, and a video_transcript records a match when it produced video_notes (an all-unreadable batch with no notes records nothing unless the flag is present). The derived background.portrayal_focus_status is ok when any recorded check matched, failed when at least one check completed and all recorded checks are no_match (the latest reason is kept in portrayal_focus_failure_reason), and unknown otherwise. The verdict never alters content: a no-match write-back's summary/video_notes are stored exactly as returned (under the CR-21 contract they are built from all material), and the preparation state is untouched — a failed bias does not make the profile 要対応 and it stays ready/usable. While failed, the bias is inactive for switch output and every payload until a later check records a match. CR-21 addendum guard: when a result carries portrayal_focus_no_match, a summary / video_notes field that is missing — or that is just the bare 'no matching material' notice sentence — never overwrites the stored link_summary / video_notes; the stored full content is kept (only the verdict is recorded). CR-21 addendum 2: for link_summary / video_transcript requests whose payload carries the avatar_memory_repair marker (queued by updateProfile when portrayal_focus was removed), a completed result that returns a non-empty avatar_memory replaces the stored avatar_memory (the repaired text: specification-derived elements removed, other facts kept); a result without avatar_memory — or with an empty one — leaves the stored memory exactly as it was, and write-backs of non-repair requests never touch avatar_memory at all. CR-24: for chara_chat_sync, a completed write-back only stamps the profile's chara_chat_synced_at (the import itself happened in the target app); a failed one touches no profile field and no preparation item. A write-back for a request that is already completed or failed changes nothing and simply returns ok (idempotent). F-4: a trial_conversation write-back whose request payload carries base_greeting does not overwrite the greeting when the current greeting differs from base_greeting (the user edited it while the request was in flight) — the request still completes and the greeting preparation item resolves from the kept greeting. F-6: write-back merges honor the profile's deletion records — union merges never re-add a recorded catchphrase item or example line, a flavor trait whose label is recorded is never resurrected, and flavor_examples lines recorded as deleted are filtered out. F-3: a write-back that changes avatar_memory (the CR-21 repair path) advances data.avatar_memory_revision. D-4: a completed trial_conversation write-back that leaves the greeting item deriving as pending (no greeting in the write-back and none on file) with no open trial request remaining marks the greeting item failed with the reason 「書き戻しに挨拶の例が含まれていませんでした」, judged on the post-write-back state so a user-typed greeting kept by F-4 is never misjudged. CR-RL-01: the same applies to link_summary — a completed link_summary write-back that leaves the link item deriving as pending (no summary in the write-back and none on file) with no open link_summary request remaining marks the link item failed with the reason 「書き戻しに要約が含まれていませんでした」; a write-back that carried a summary leaves the item done as before. CR-32: a trial_conversation write-back whose request payload carries regenerate_from_background: true (queued by updateProfile when background.text changed) applies REPLACEMENT rules instead of the CR-18/CR-20 merge — auto/unset first_person / second_person / call_user_as are overwritten by the new estimate, the 特徴的な言い回し items in style are replaced by the returned set (catchphrases array, legacy catchphrase, or the line in the returned style) only when at least one usable item came back — an empty return keeps the existing items, memo/style are applied as the freshly rewritten text, and the auto flavor traits become exactly the returned set (auto traits absent from the write-back are removed). Manual speech fields and manual flavor traits are never overwritten, F-6 deletion records are still honored, and the flavor level never changes. A write-back without the marker keeps the merge rules exactly as before.",
    request: z.object({
      request_id: z.string().min(1),
      status: z.enum(["processing", "completed", "failed"]),
      result: z.string().max(50000).nullable().default(null),
      reason: z.string().max(1000).nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args): Promise<{ ok: true }> {
      return completeGenerationRequestImpl(ctx, args);
    },
  }),
  deleteGenerationRequest: defineAction({
    description:
      "CR-15: Discards one generation request from the request lists. Only pending, processing, or failed requests can be deleted; a completed request is kept as history and this action rejects it. Deleting an open profile_apply request drops the target profile's pending-apply count (and its 反映待ち badge). When the deleted request was the last open one of its kind, a stale preparation hint left by it is cleared so the profile's preparation is re-derived from its actual content (a discarded link-summary requeue with an existing summary returns to done; dismissing a failed request clears that failure — the item no longer shows as 要対応 — only when its content is actually on file, see D-4). The profile's content fields and all other requests are untouched. D-4: after the deletion, if no open request of the deleted request's kind remains and that kind's preparation item still derives as pending, the item is marked failed with the reason 「リクエストを取り消しました。再試行してください」 instead of sitting at 準備中 with nothing behind it — whatever status the deleted request had, so deleting even a failed request leaves the item failed (with this cancellation reason) when its content is still missing; trashed profiles are never marked failed this way. The D-4 failure marking covers only link_summary / trial_conversation / video_transcript; image_generation deletions never mark the image item failed, so a dismissed image failure stays cleared (CR-15).",
    request: z.object({ request_id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.generationRequests)
        .where(eq(schema.generationRequests.id, args.request_id))
        .limit(1);
      const req = rows[0];
      if (!req) throw new Error("生成の記録が見つかりません。");
      if (req.status === "completed")
        throw new Error("完了した記録は消去できません。");
      const deletedStatus = req.status;
      await db
        .delete(schema.generationRequests)
        .where(eq(schema.generationRequests.id, args.request_id));
      // Preparation-hint cleanup (see description): profile_apply and
      // flavor_examples have no preparation item, so they end here —
      // their pending counts are derived from the rows themselves.
      const kindKey = prepKeyForKind(req.kind);
      if (req.profileId && kindKey) {
        const remaining = await db
          .select({
            status: schema.generationRequests.status,
            payload: schema.generationRequests.payload,
          })
          .from(schema.generationRequests)
          .where(
            and(
              eq(schema.generationRequests.profileId, req.profileId),
              eq(schema.generationRequests.kind, req.kind),
            ),
          );
        const stillOpen = remaining.some(
          (r) =>
            isOpenStatus(r.status) &&
            !previewPayloadInfo(r.payload).preview,
        );
        if (!stillOpen) {
          const prof = await db
            .select()
            .from(schema.profiles)
            .where(eq(schema.profiles.id, req.profileId))
            .limit(1);
          if (prof[0] && !prof[0].deletedAt) {
            const data = parseData(prof[0].data);
            let changed = false;
            if (
              deletedStatus === "failed" &&
              data.preparation[kindKey] === "failed"
            ) {
              // Dismissing the failed request also dismisses the sticky
              // failure: reset the stored hint to neutral and let
              // withPreparation re-derive the item from real content.
              data.preparation = { ...data.preparation, [kindKey]: "none" };
              data.preparation_errors = {
                ...data.preparation_errors,
                [kindKey]: null,
              };
              changed = true;
            } else if (
              (deletedStatus === "pending" || deletedStatus === "processing") &&
              kindKey === "link_summary" &&
              data.preparation.link_summary === "pending" &&
              data.background.link_summary &&
              data.background.link_summary.trim()
            ) {
              // A discarded re-summary request must not leave the profile
              // stuck at 準備中 when a summary is already on file.
              data.preparation = { ...data.preparation, link_summary: "none" };
              changed = true;
            } else if (
              (deletedStatus === "pending" || deletedStatus === "processing") &&
              kindKey === "video" &&
              data.preparation.video === "pending" &&
              data.background.video_notes &&
              data.background.video_notes.trim()
            ) {
              // CR-17: same as link_summary — discarding a re-processing
              // request must not leave the video item stuck at 準備中
              // when transcript findings are already on file.
              data.preparation = { ...data.preparation, video: "none" };
              changed = true;
            }
            // R-14.1: discarding a FAILED video_transcript request when
            // no transcript findings were ever stored also clears the
            // attempted-URL record — those URLs were marked attempted
            // by the failed batch, and with the failure dismissed they
            // should count as unprocessed again so a later save
            // re-queues them. When video_notes exist, the processed
            // record is real and stays untouched.
            if (
              deletedStatus === "failed" &&
              req.kind === "video_transcript" &&
              !(
                data.background.video_notes &&
                data.background.video_notes.trim()
              ) &&
              data.background.video_processed_urls.length > 0
            ) {
              data.background.video_processed_urls = [];
              changed = true;
            }
            if (changed) {
              await db
                .update(schema.profiles)
                .set({
                  data: JSON.stringify(withPreparation(data)),
                  updatedAt: new Date(),
                })
                .where(eq(schema.profiles.id, req.profileId));
            }
          }
        }
      }
      // D-4: after the deletion (and the hint cleanup above), if no
      // open request of this kind remains and the item still derives
      // as pending, the item would sit at 準備中 with nothing behind
      // it — fail it with the cancellation reason instead, whatever
      // status the deleted request had. When another open request
      // remains, or the item re-derived to done/none, nothing
      // happens. Trashed profiles are never failed (the helper
      // guards on deletedAt, as does the cleanup above).
      if (req.profileId && kindKey) {
        await failOrphanedPreparationItem(
          ctx,
          req.profileId,
          req.kind,
          "リクエストを取り消しました。再試行してください",
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -- Export / import ----------------------------------------------------------


  exportProfile: defineAction({
    description:
      "Exports a profile as avatar-profile v1.0 JSON text. include_personal defaults to true so a plain export is lossless (call_user_as and avatar_memory included — D-01); pass false explicitly to leave personal fields out (N-04 choice). CR-25: every image entry keeps its original file / blob_key exactly as stored (for URL-specified images, file IS the original image URL — the chara-chat handover depends on it); the primary image's entry additionally carries thumb_url (the server-generated thumbnail) as extra information — the thumbnail never replaces the original URL. The app-internal crop range （切り抜き範囲） is NOT included (display setting only in this app). The JSON also carries `categories`: the name paths of the profile's directly assigned (deepest) categories, e.g. [[\"ゲーム\",\"任天堂\",\"シリーズ名\"]] — an added field of the shared format (the format identifier stays avatar-profile 1.0); no category ids and no separate tree are exported.",
    request: z.object({
      id: z.string().min(1),
      include_personal: z.boolean().default(true),
    }),
    response: z.object({ json: z.string(), filename: z.string() }),
    privileged: [privileged.makeThumbnail],
    async handler(ctx, args) {
      const row = await getRow(ctx, args.id);
      const out = await toProfileOut(ctx, row);
      const exported: Record<string, unknown> = {
        format: out.format,
        format_version: out.format_version,
        id: out.id,
        name: out.name,
        summary: out.summary,
        greeting: out.greeting,
        greeting_source: out.greeting_source,
        character_relations: out.character_relations,
        preparation: out.preparation,
        preparation_errors: out.preparation_errors,
        background: out.background,
        images: out.images.map((img) => ({
          id: img.id,
          // CR-25: the ORIGINAL image reference, always kept verbatim
          // (the URL itself for URL-specified images) — the handover
          // to the chara-chat app reads the image from here.
          file: img.file,
          blob_key: img.blob_key,
          is_primary: img.is_primary,
          source: img.source,
          // CR-25: the thumbnail URL rides along as ADDITIONAL info
          // only (primary image; null when no thumbnail exists). It
          // never replaces file / blob_key above.
          thumb_url: img.thumb_url,
        })),
        image_base: out.image_base,
        call_user_as: args.include_personal ? out.call_user_as : null,
        speech: out.speech,
        flavor: out.flavor,
        theme_color: out.theme_color,
        theme_color_source: out.theme_color_source,
        avatar_memory: args.include_personal ? out.avatar_memory : "",
        switch_settings: {
          pass_conversation_summary: false,
        },
        origin: out.origin,
        candidate_id: out.candidate_id,
        // Shared category form: name paths of the directly assigned
        // (deepest) categories only. No ids, no separate tree — the
        // importing side rebuilds the tree from the paths.
        categories: out.categories,
        // F-3 / F-6: carried so a same-app import keeps the memory
        // revision and the deletion records (candidate_id above is
        // exported for completeness but never re-imported — F-7).
        avatar_memory_revision: out.avatar_memory_revision,
        deletion_records: out.deletion_records,
        favorite: out.favorite,
        created_at: out.created_at,
        updated_at: out.updated_at,
        last_used_at: out.last_used_at,
      };
      const safeName = out.name.replace(/[\\/:*?"<>|]/g, "_");
      return {
        json: JSON.stringify(exported, null, 2),
        filename: `avatar-profile-${safeName}.json`,
      };
    },
  }),

  // Lightweight profile index for the キャラチャット bulk import's
  // two-stage diff (二段構え): returns ONLY {id, name, updated_at} for
  // every non-deleted profile — no profile body, images, or summaries —
  // so the import mediator can decide which profiles changed without
  // moving full profile text through the mediator. Read-only; trashed
  // profiles are excluded, matching the mediator's existing target
  // range. Pair with exportAllProfiles' optional `ids` filter to fetch
  // full bodies for just the changed profiles.
  listProfileStubs: defineAction({
    description:
      "Lightweight index of every non-deleted avatar profile for the character-chat import's two-stage diff: returns only id, name, and updated_at per profile (no profile body, images, or summaries). Trashed profiles are excluded. When no default profile exists yet, the default 「Muse」 profile (Jolly image included) is registered first, so it is part of the index (idempotent).",
    request: z.object({}),
    response: z.object({
      count: z.number(),
      profiles: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          updated_at: z.string(),
        }),
      ),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx) {
      await ensureDefaultProfile(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.profiles.id,
          name: schema.profiles.name,
          updatedAt: schema.profiles.updatedAt,
        })
        .from(schema.profiles)
        .where(isNull(schema.profiles.deletedAt));
      const sorted = [...rows].sort((a, b) =>
        a.name.localeCompare(b.name, "ja"),
      );
      const profiles = sorted.map((r) => ({
        id: r.id,
        name: r.name,
        updated_at: r.updatedAt.toISOString(),
      }));
      return { count: profiles.length, profiles };
    },
  }),

  // Bulk export for the キャラチャット bulk import (一括転送): every
  // non-deleted profile in ONE read, so the import mediator no longer
  // has to fetch profiles one by one (listProfiles + getProfile per
  // profile). Read-only; the range matches the mediator's existing
  // target range exactly — deleted (trashed) profiles are excluded.
  // Each entry carries the profile id, name, and updated_at at the top
  // level (for cheap diffing by updated_at) plus `profile`: the
  // complete avatar-profile v1.0 body, identical to getProfile's
  // output — images entries include both file and the resolved url.
  // 二段構え: pass the optional `ids` array to fetch full bodies for
  // only those profiles (e.g. the ones listProfileStubs showed as
  // changed); omit it to get every non-deleted profile, as before.
  // CR-30/CR-31 (rebuilt): THIS action's output — and no other
  // action's — additionally carries thumb_base64 on the primary image
  // entry when that entry is an upload: the base64 of the dedicated
  // handover variant (WebP, longest side <= 512px, <= 15,000 decoded
  // bytes, <= 20,000 base64 chars; see ensureHandoverBase64). The
  // variant is normally pre-generated with the display thumbnail;
  // when missing it is generated here on the spot (safety net), and
  // when no variant can fit the caps the field is omitted entirely.
  // include_thumb_base64: false turns the attachment off completely
  // (no variant work at all); the default true keeps the output
  // exactly as before.
  exportAllProfiles: defineAction({
    description:
      "Bulk export for the character-chat import: returns non-deleted avatar profiles in a single response. Each entry has the profile id, name, and updated_at, plus the complete avatar-profile v1.0 profile body (same shape as getProfile, images include file and url). CR-30/CR-31 (rebuilt): when a profile's primary image is stored in this app (source upload or generated), its entry in THIS export only also carries thumb_base64 — the base64 of a dedicated handover variant (WebP, longest side <= 512px, decoded <= 15,000 bytes, base64 <= 20,000 chars), pre-generated with the display thumbnail and generated on demand here when missing; the field is omitted when no variant fits those caps, and never appears on URL primaries or in getProfile / listProfiles / exportProfile output. Pass the optional ids array to return only those profiles (two-stage diff: listProfileStubs first, then fetch only the changed ones); omit ids to return every non-deleted profile. The app-internal crop range （切り抜き範囲） is never included (display setting only). Pass include_thumb_base64: false to skip the handover variant entirely — no thumb_base64 is attached and no variant generation runs (callers that move the image through getProfileImageChunk instead, like the chara-chat sync mediator, use this so the export response does not carry payload they never read). Trashed profiles are excluded, matching the import mediator's existing target range. When no default profile exists yet, the default 「Muse」 profile (Jolly image included) is registered first, so its name and image are part of the export (idempotent).",
    request: z.object({
      ids: z.array(z.string().min(1)).max(500).optional(),
      include_thumb_base64: z.boolean().default(true),
    }),
    response: z.object({
      count: z.number(),
      profiles: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          updated_at: z.string(),
          profile: exportAllProfileOutSchema,
        }),
      ),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      await ensureDefaultProfile(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.profiles)
        .where(isNull(schema.profiles.deletedAt));
      const wanted =
        args.ids === undefined ? null : new Set(args.ids);
      const filtered =
        wanted === null ? rows : rows.filter((r) => wanted.has(r.id));
      const sorted = [...filtered].sort((a, b) =>
        a.name.localeCompare(b.name, "ja"),
      );
      // S6 (R-4): pending counts from the batched openCountsByProfile
      // (full form — the export does not use the light form).
      const countsByProfile = await openCountsByProfile(ctx);
      const catInfoByProfile = await categoryInfoForProfiles(
        ctx,
        sorted.map((r) => r.id),
      );
      const generatedRefsByProfile = await generatedImageRefsByProfile(
        ctx,
        sorted.map((r) => r.id),
      );
      const profiles = await Promise.all(
        sorted.map(async (r) => {
          const profile = await toProfileOut(ctx, r, {
            counts: countsByProfile.get(r.id) ?? ZERO_PENDING_COUNTS,
            catInfo: catInfoByProfile.get(r.id),
            generatedRefs: generatedRefsByProfile.get(r.id) ?? new Set<string>(),
          });
          // CR-30/CR-31 (rebuilt): attach the handover variant to the
          // primary image entry — only when that entry is the primary
          // AND is blob-stored (upload/generated). ensureHandoverBase64 uses the
          // pre-generated variant when one exists, generates it on
          // the spot otherwise (safety net), re-verifies both caps,
          // and returns null when no variant fits — the field is
          // then omitted entirely. Nothing else in the profile body
          // changes (thumb_url, categories, category_ids untouched).
          // The primary is resolved from the profile body toProfileOut
          // already built (the row's JSON is not parsed a second
          // time): only the entry flagged is_primary counts — no
          // image_base fallback and no first-image fallback, so the
          // default export output stays byte-for-byte identical to
          // the pre-unification behavior for profiles without an
          // is_primary entry. (getProfileImageChunk keeps its own
          // findPrimaryImageEntry ?? images[0] resolution.)
          // include_thumb_base64: false skips this entirely — no
          // variant is attached and ensureHandoverBase64 (and its
          // privileged call) never runs.
          const primary =
            profile.images.find((i) => i.is_primary) ?? null;
          let images = profile.images;
          if (
            args.include_thumb_base64 &&
            primary &&
            isStoredBlobSource(primary.source) &&
            primary.blob_key
          ) {
            const variant = await ensureHandoverBase64(ctx, primary);
            if (variant) {
              images = profile.images.map((img) =>
                img.id === primary.id
                  ? { ...img, thumb_base64: variant.base64 }
                  : img,
              );
            }
          }
          return {
            id: r.id,
            name: r.name,
            updated_at: r.updatedAt.toISOString(),
            profile: { ...profile, images },
          };
        }),
      );
      return { count: profiles.length, profiles };
    },
  }),

  importProfile: defineAction({
    description:
      "Imports an avatar-profile JSON text as a new profile (new id; embedded blob images are kept as file references). Legacy voice (kind / speed / reserved), switch_settings.use_shared_info, and speech.inferred fields, if present, are dropped on import (all were removed as unused); Malformed character_relations rows and image_base.elements entries do not fail the import: they are dropped, truncated, or converted (relations capped at 200) and each adjustment is returned in warnings for display. An imported greeting / video_notes value is always stored as manual (protected from ordinary automatic regeneration), whatever provenance the file declares. A format_version present in the file must be \"1.0\" — any other version is rejected (a missing format_version is accepted as before). Preparation items still \"pending\" at import time are stored as \"failed\" with a retry note, because no request exists for them in this app. Categories: when the JSON carries a `categories` field (name paths such as [[\"ゲーム\",\"任天堂\",\"シリーズ名\"]]), each path is resolved against this app's category tree — same-named categories under the same parent are reused, missing levels (including intermediate ones) are created — and the deepest category of each path is assigned with ancestor exclusion applied. A present field (even an empty array) is authoritative; an absent field leaves categories untouched (the new profile starts unassigned).",
    request: z.object({ json: z.string().min(2).max(2_000_000) }),
    response: z.object({
      id: z.string(),
      name: z.string(),
      warnings: z.array(z.string()),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx, args) {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(args.json) as Record<string, unknown>;
      } catch {
        throw new Error("JSONとして読み取れませんでした。");
      }
      if (raw.format !== "avatar-profile")
        throw new Error("読み込める形式のファイルではありません。");
      // R-5: a stated format_version must be the one this app writes.
      // An unknown version would otherwise be silently imported and
      // re-saved as 1.0, losing whatever the newer format meant. A
      // missing version is accepted as before (legacy exports).
      if (
        raw.format_version !== undefined &&
        raw.format_version !== "1.0"
      )
        throw new Error(
          `対応していないファイルの版です: ${String(raw.format_version)}（扱えるのは 1.0 です）。`,
        );
      // Shared category form: when the JSON carries a `categories`
      // field (name paths, e.g. [["ゲーム","任天堂","シリーズ名"]]), the
      // paths are resolved against this app's category tree after the
      // insert (missing levels are created) and replace the new
      // profile's assignments. When the field is absent, the import
      // does not touch categories at all.
      const hasCategories = "categories" in raw;
      let categoryPaths: string[][] = [];
      if (hasCategories) {
        const rawCats = raw.categories;
        const valid =
          Array.isArray(rawCats) &&
          rawCats.length <= 50 &&
          rawCats.every(
            (p) =>
              Array.isArray(p) &&
              p.length >= 1 &&
              p.length <= 20 &&
              p.every(
                (s) =>
                  typeof s === "string" && s.trim().length >= 1 && s.length <= 100,
              ),
          );
        if (!valid)
          throw new Error(
            "カテゴリの指定形式が正しくありません。",
          );
        categoryPaths = (rawCats as string[][]).map((p) =>
          p.map((s) => s.trim()),
        );
      }
      const name =
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim().slice(0, 100)
          : "読み込んだアバター";
      // Legacy voice / switch_settings.use_shared_info in the file are
      // simply not read here, so they are dropped on import (both
      // settings were removed as unused). Legacy speech.inferred rides
      // in raw.speech but profileDataSchema no longer declares it, so
      // zod strips it the same way.
      const sanitizedImport = sanitizeImportedProfileRaw(raw);
      raw = sanitizedImport.raw;
      const importWarnings = sanitizedImport.warnings;
      const rawBackground =
        raw.background && typeof raw.background === "object"
          ? (raw.background as Record<string, unknown>)
          : null;
      const data = profileDataSchema.parse({
        summary: raw.summary ?? "",
        greeting: typeof raw.greeting === "string" ? raw.greeting : "",
        // An imported greeting / 動画メモ was authored elsewhere:
        // it is stored as manual whatever provenance the file
        // declares (user decision 2026-12-25), so ordinary
        // automatic generation cannot silently replace it. A
        // 人物設定-change preview adoption or an explicit
        // re-creation still can.
        greeting_source:
          typeof raw.greeting === "string" && raw.greeting.trim()
            ? "manual"
            : null,
        character_relations: Array.isArray(raw.character_relations)
          ? raw.character_relations
          : [],
        preparation: raw.preparation ?? undefined,
        preparation_errors: raw.preparation_errors ?? undefined,
        background: rawBackground
          ? {
              ...rawBackground,
              video_notes_source:
                typeof rawBackground.video_notes === "string" &&
                rawBackground.video_notes.trim()
                  ? "manual"
                  : null,
            }
          : {
              text: "",
              links: [],
              link_summary: null,
              unreadable_links: [],
            },
        images: Array.isArray(raw.images) ? raw.images : [],
        image_base: raw.image_base ?? {
          type: "none",
          image_ref: null,
          elements: {},
        },
        call_user_as: raw.call_user_as ?? null,
        speech: raw.speech ?? { style: null, tuning: {} },
        flavor: raw.flavor ?? { level: 3, traits: [] },
        theme_color: raw.theme_color ?? undefined,
        theme_color_source: raw.theme_color_source ?? undefined,
        avatar_memory: raw.avatar_memory ?? "",
        switch_settings: {
          pass_conversation_summary: false,
        },
        origin: { type: "imported", chat_link: null },
        // F-7 (TC-N02): an imported profile never inherits the
        // exporter's candidate_id — that candidate belongs to the
        // source environment's apply flow.
        candidate_id: null,
        // F-3 / F-6: the memory revision and deletion records travel
        // with an export from this app; absent in foreign files.
        avatar_memory_revision:
          typeof raw.avatar_memory_revision === "number"
            ? raw.avatar_memory_revision
            : undefined,
        deletion_records: raw.deletion_records ?? undefined,
      });
      const id = await insertProfile(ctx, name, data, {
        favorite: raw.favorite === true,
      });
      // Categories from the shared JSON form: resolve the name paths
      // (creating any missing levels) and assign the deepest category
      // of each path. An explicitly present field — even an empty
      // array — is authoritative; an absent field leaves the new
      // profile unassigned, exactly as imports behaved before.
      if (hasCategories) {
        const resolved = await resolveCategoryPaths(ctx, categoryPaths);
        await setProfileCategoryIds(ctx, id, resolved);
      }
      // R-14.3: an imported profile may carry preparation items still
      // marked "pending", but no generation request exists for them in
      // this app — they would sit at 準備中 forever. Convert each
      // pending item to "failed" with a retry note so the user can
      // re-run it from the detail screen. Non-pending items are left
      // exactly as imported.
      {
        const storedRow = await getRow(ctx, id);
        const stored = parseData(storedRow.data);
        const prepKeys = ["image", "link_summary", "greeting", "video"] as const;
        if (prepKeys.some((k) => stored.preparation[k] === "pending")) {
          const preparation = { ...stored.preparation };
          const errors = { ...stored.preparation_errors };
          for (const k of prepKeys) {
            if (preparation[k] === "pending") {
              preparation[k] = "failed";
              errors[k] = "取り込み時点では未完了でした。再試行してください";
            }
          }
          const db = ctx.db<typeof schema>();
          await db
            .update(schema.profiles)
            .set({
              data: JSON.stringify(
                withPreparation({
                  ...stored,
                  preparation,
                  preparation_errors: errors,
                }),
              ),
              updatedAt: new Date(),
            })
            .where(eq(schema.profiles.id, id));
        }
      }
      // CR-25: pre-generate the imported profile's primary-image
      // thumbnail at import time (URL-specified images included; the
      // imported JSON's original URLs stay untouched in the profile).
      const importedRow = await getRow(ctx, id);
      await pregeneratePrimaryThumb(ctx, parseData(importedRow.data));
      ctx.invalidateQueries();
      return { id, name, warnings: importWarnings };
    },
  }),

  // -- Summary / seed -----------------------------------------------------------

  getCharaChatSyncStatus: defineAction({
    description:
      "CR-24: reports whether profile auto-reflection into a chara-chat app is available in THIS environment. The destination is discovered by function, never by a fixed slug/id/name, following the receiver-side interop contract: primarily an app publishing the self-introduction action getAvatarReceiverInfo (its response — protocol \"avatar-profile-receiver\", protocol_version 1 — is verified by the mediator immediately before each push; discovery_method \"handshake\"), or, for older receivers without it, an app publishing all of importCharactersBulk / getImportStates / getImportStatus (discovery_method \"legacy\"). Returns that app's slug and display name as read from its own space.json. available=false (with null target fields) when no such app exists or the scan fails — the create/edit forms then show the checkbox off with 自動反映不可， and saving is unaffected.",
    request: z.object({}),
    response: z.object({
      available: z.boolean(),
      target_slug: z.string().nullable(),
      target_name: z.string().nullable(),
      discovery_method: z.enum(["handshake", "legacy"]).nullable(),
    }),
    privileged: [privileged.findProfileImportTarget],
    async handler(ctx) {
      const target = await discoverCharaImportTarget(ctx);
      return {
        available: target !== null,
        target_slug: target?.slug ?? null,
        target_name: target?.name ?? null,
        discovery_method: target?.method ?? null,
      };
    },
  }),

  getSummary: defineAction({
    description:
      "Dashboard summary for this app: profile count, active avatar name, latest last-used time, pending request counts, and status. pending_generation_count counts every open generation request, including profile_apply (CR-03).",
    request: z.object({}),
    response: z.object({
      status: z.string(),
      profile_count: z.number(),
      active_profile_id: z.string().nullable(),
      active_name: z.string().nullable(),
      last_used_at: z.string().nullable(),
      pending_switch_count: z.number(),
      pending_generation_count: z.number(),
    }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx) {
      // F-12: lazily purge trash entries past the 30-day retention.
      await purgeExpiredTrash(ctx);
      // Same fresh-environment default seed as the list read.
      await ensureDefaultProfile(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.profiles)
        .where(isNull(schema.profiles.deletedAt));
      const active = rows.find((r) => r.isActive);
      const lastUsed = rows
        .map((r) => r.lastUsedAt)
        .filter((d): d is Date => d != null)
        .sort((a, b) => b.getTime() - a.getTime())[0];
      const sw = await db.select().from(schema.switchRequests);
      const gen = await db.select().from(schema.generationRequests);
      return {
        status: "稼働中",
        profile_count: rows.length,
        active_profile_id: active?.id ?? null,
        active_name: active?.name ?? null,
        last_used_at: lastUsed ? lastUsed.toISOString() : null,
        pending_switch_count: sw.filter(
          (r) => r.status === "pending" || r.status === "processing",
        ).length,
        pending_generation_count: gen.filter(
          (r) =>
            (r.status === "pending" || r.status === "processing") &&
            !previewPayloadInfo(r.payload).preview,
        ).length,
      };
    },
  }),

  getUiSettings: defineAction({
    description:
      "Read persisted UI preferences (list display mode, list sort order, current screen). Stored server-side because the sandboxed iframe denies localStorage, so these survive reloads. current_view is \"list\" / \"create\" / \"trash\" / \"detail:<profile_id>\" — restoring it after a reload keeps the user on the screen they were on (e.g. the edit screen while an in-app generation completes) instead of dropping them back to the list.",
    request: z.object({}),
    response: z.object({
      list_mode: z.enum(["list", "focus", "grid"]).nullable(),
      list_sort: z.enum(["last_used", "name", "created"]).nullable(),
      current_view: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.uiSettings);
      const byKey = new Map(rows.map((r) => [r.key, r.value]));
      const mode = byKey.get("list_mode");
      const sort = byKey.get("list_sort");
      const list_mode: "list" | "focus" | "grid" | null =
        mode === "focus" || mode === "grid" || mode === "list" ? mode : null;
      const list_sort: "last_used" | "name" | "created" | null =
        sort === "name" || sort === "created" || sort === "last_used"
          ? sort
          : null;
      const rawView = byKey.get("current_view");
      const current_view =
        rawView && isValidCurrentView(rawView) ? rawView : null;
      return { list_mode, list_sort, current_view };
    },
  }),

  setUiSetting: defineAction({
    description:
      "Persist one UI preference (list display mode, list sort order, or current screen) server-side so it is restored after a reload. current_view accepts \"list\" / \"create\" / \"trash\" / \"detail:<profile_id>\".",
    request: z.object({
      key: z.enum(["list_mode", "list_sort", "current_view"]),
      value: z.string().min(1).max(128),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const allowed: Record<string, readonly string[]> = {
        list_mode: ["list", "focus", "grid"],
        list_sort: ["last_used", "name", "created"],
      };
      const viewOk =
        args.key === "current_view" && isValidCurrentView(args.value);
      if (!viewOk && !allowed[args.key]?.includes(args.value)) {
        throw new Error("設定の値が正しくありません。");
      }
      await upsertUiSetting(ctx, args.key, args.value);
      return { ok: true };
    },
  }),

  // 切り抜き範囲 for every profile that has one, as this app's own
  // display setting (ui_settings `image_crop:<profile_id>`). It is
  // deliberately NOT part of the profile JSON: exportProfile /
  // exportAllProfiles never carry it, so the chara-chat handover
  // is unaffected. A stored crop whose image_key no longer matches
  // the profile's current representative image (the image was
  // replaced) is omitted — the card falls back to the top-aligned
  // whole image. Trashed profiles are included so the trash list
  // renders the same crop as the list did.
  getImageCrops: defineAction({
    description:
      "Returns the representative-image crop ranges （切り抜き範囲） set in this app, keyed by profile id. The crop is an app-internal display setting stored in ui_settings, never in the profile JSON, so exports and the chara-chat handover never carry it. A crop chosen for an image that has since been replaced as the representative is omitted (the display falls back to the whole image, top-aligned).",
    request: z.object({}),
    response: z.object({
      crops: z.record(z.string(), imageCropObjectSchema),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const settingRows = await db
        .select()
        .from(schema.uiSettings)
        .where(like(schema.uiSettings.key, "image_crop:%"));
      const crops: Record<string, ImageCrop> = {};
      if (settingRows.length === 0) return { crops };
      const profileRows = await db.select().from(schema.profiles);
      const dataById = new Map(
        profileRows.map((r) => [r.id, parseData(r.data)]),
      );
      for (const row of settingRows) {
        const profileId = row.key.slice("image_crop:".length);
        const data = dataById.get(profileId);
        if (!data) continue;
        const stored = parseStoredImageCrop(row.value);
        if (!stored) continue;
        if (stored.imageKey !== representativeImageKey(data)) continue;
        crops[profileId] = stored.crop;
      }
      return { crops };
    },
  }),

  setImageCrop: defineAction({
    description:
      "Sets or clears (crop null) one profile's representative-image crop range （切り抜き範囲） in this app's display settings (ui_settings). The profile JSON is not touched and exports / the chara-chat handover never carry the crop. The current representative image is recorded alongside, so replacing that image later resets the display to the whole image (top-aligned) instead of applying the old crop to the new image.",
    request: z.object({
      profile_id: z.string().min(1).max(200),
      crop: imageCropInputSchema,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const row = await getRow(ctx, args.profile_id);
      if (!args.crop) {
        await deleteImageCropSetting(ctx, args.profile_id);
      } else {
        const data = parseData(row.data);
        await upsertUiSetting(
          ctx,
          imageCropKey(args.profile_id),
          JSON.stringify({
            crop: args.crop,
            image_key: representativeImageKey(data),
          }),
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // Unsaved edit-form draft for one profile, persisted server-side
  // (ui_settings key edit_draft:<profile_id>) so in-progress edits
  // survive an iframe reload — which can happen while an in-app
  // image generation runs/completes and invalidates queries. The
  // draft is the edit screen's own JSON (form + baseline + category
  // selection); it is cleared when the form is saved or back to
  // clean. It never touches the profile row itself.
  getEditDraft: defineAction({
    description:
      "Read the persisted unsaved edit-form draft for a profile (null when none). The draft keeps in-progress edits across reloads, e.g. while in-app image generation completes; it does not change the profile.",
    request: z.object({ profile_id: z.string().min(1).max(200) }),
    response: z.object({ draft: z.string().nullable() }),
    async handler(ctx, args) {
      return { draft: await getUiSetting(ctx, `edit_draft:${args.profile_id}`) };
    },
  }),

  saveEditDraft: defineAction({
    description:
      "Persist (or, with draft null, clear) the unsaved edit-form draft for a profile so edits survive a reload during in-app image generation. Does not change the profile itself.",
    request: z.object({
      profile_id: z.string().min(1).max(200),
      draft: z.string().max(400_000).nullable(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const key = `edit_draft:${args.profile_id}`;
      if (args.draft === null) await deleteUiSetting(ctx, key);
      else await upsertUiSetting(ctx, key, args.draft);
      return { ok: true };
    },
  }),

  // Unsaved create-form draft, persisted server-side (ui_settings key
  // create_draft) so in-progress input — including the element
  // specification while a draft image generation runs — survives
  // leaving the create screen or an iframe reload. Cleared on save.
  getCreateDraft: defineAction({
    description:
      "Read the persisted unsaved create-form draft (null when none), so in-progress input survives leaving the create screen or a reload while draft image generation completes.",
    request: z.object({}),
    response: z.object({ draft: z.string().nullable() }),
    async handler(ctx) {
      return { draft: await getUiSetting(ctx, "create_draft") };
    },
  }),

  saveCreateDraft: defineAction({
    description:
      "Persist (or, with draft null, clear) the unsaved create-form draft so input survives leaving the create screen or a reload during draft image generation.",
    request: z.object({
      draft: z.string().max(400_000).nullable(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      if (args.draft === null) await deleteUiSetting(ctx, "create_draft");
      else await upsertUiSetting(ctx, "create_draft", args.draft);
      return { ok: true };
    },
  }),

  // -- Categories -----------------------------------------------------------

  listCategories: defineAction({
    description:
      "Lists every category as a flat adjacency list (id, name, parent_id — null for top level, created_at) plus profile_count: the number of profiles directly assigned to that category. The tree is derived from parent_id; read-only.",
    request: z.object({}),
    response: z.object({
      categories: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          parent_id: z.string().nullable(),
          created_at: z.string(),
          profile_count: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const cats = await loadCategories(ctx);
      const links = await db.select().from(schema.profileCategories);
      const counts = new Map<string, number>();
      for (const link of links) {
        counts.set(link.categoryId, (counts.get(link.categoryId) ?? 0) + 1);
      }
      const sorted = [...cats].sort((a, b) => {
        const byCreated = a.createdAt.getTime() - b.createdAt.getTime();
        return byCreated !== 0 ? byCreated : a.name.localeCompare(b.name, "ja");
      });
      return {
        categories: sorted.map((c) => ({
          id: c.id,
          name: c.name,
          parent_id: c.parentId,
          created_at: c.createdAt.toISOString(),
          profile_count: counts.get(c.id) ?? 0,
        })),
      };
    },
  }),

  createCategory: defineAction({
    description:
      "Creates a category, optionally under a parent (parent_id null/absent = top level). Returns the new category id.",
    request: z.object({
      name: z.string().trim().min(1).max(100),
      parent_id: z.string().min(1).nullable().optional(),
    }),
    response: z.object({ id: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.parent_id) {
        const cats = await loadCategories(ctx);
        if (!categoryById(cats).has(args.parent_id))
          throw new Error("親カテゴリが見つかりません。");
      }
      const id = newId("cat");
      await db.insert(schema.categories).values({
        id,
        name: args.name,
        parentId: args.parent_id ?? null,
        createdAt: new Date(),
      });
      ctx.invalidateQueries();
      return { id };
    },
  }),

  updateCategory: defineAction({
    description:
      "Renames a category and/or changes its parent. Omit name to keep it; omit parent_id to keep the parent, pass null to move it to the top level. A category cannot become its own parent or move under one of its own descendants (cycle prevention, validated server-side).",
    request: z.object({
      id: z.string().min(1),
      name: z.string().trim().min(1).max(100).optional(),
      parent_id: z.string().min(1).nullable().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const cats = await loadCategories(ctx);
      const byId = categoryById(cats);
      const target = byId.get(args.id);
      if (!target) throw new Error("カテゴリが見つかりません。");
      if (args.parent_id !== undefined && args.parent_id !== null) {
        if (!byId.has(args.parent_id))
          throw new Error("親カテゴリが見つかりません。");
        if (args.parent_id === args.id)
          throw new Error("自分自身を親にはできません。");
        if (categoryDescendantIds(cats, args.id).has(args.parent_id))
          throw new Error("自分の子孫を親にはできません。");
      }
      const patch: { name?: string; parentId?: string | null } = {};
      if (args.name !== undefined) patch.name = args.name;
      if (args.parent_id !== undefined) patch.parentId = args.parent_id;
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.categories)
          .set(patch)
          .where(eq(schema.categories.id, args.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteCategory: defineAction({
    description:
      "Deletes a category. Its child categories are reparented to the deleted category's parent (or become top level when it had none), and profiles directly assigned to it lose that assignment (assignments to its descendants are untouched).",
    request: z.object({ id: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const cats = await loadCategories(ctx);
      const target = categoryById(cats).get(args.id);
      if (!target) throw new Error("カテゴリが見つかりません。");
      await db
        .update(schema.categories)
        .set({ parentId: target.parentId })
        .where(eq(schema.categories.parentId, args.id));
      await db
        .delete(schema.profileCategories)
        .where(eq(schema.profileCategories.categoryId, args.id));
      await db
        .delete(schema.categories)
        .where(eq(schema.categories.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setProfileCategories: defineAction({
    description:
      "Replaces a profile's category assignments with the given category ids. Ancestor exclusion is normalized server-side: when the set holds both a category and one of its descendants, the ancestor is dropped. Returns the normalized ids and their name paths.",
    request: z.object({
      profile_id: z.string().min(1),
      category_ids: z.array(z.string().min(1)).max(100),
    }),
    response: z.object({
      category_ids: z.array(z.string()),
      categories: z.array(z.array(z.string())),
    }),
    async handler(ctx, args) {
      await getRow(ctx, args.profile_id);
      const info = await setProfileCategoryIds(
        ctx,
        args.profile_id,
        args.category_ids,
      );
      ctx.invalidateQueries();
      return { category_ids: info.ids, categories: info.paths };
    },
  }),

  seedInitialProfiles: defineAction({
    description:
      "Registers the default 「Muse」 profile (Jolly image as the stored representative image, thumbnail included, is_default=true) when no default profile exists yet — in an empty environment and in one that has profiles but no default alike. Idempotent: when a default profile already exists it changes nothing and returns seeded=false. The same registration also happens automatically on the main read paths (listProfiles / getSummary / listProfileStubs / exportAllProfiles); this hook exists for explicit first-run setup.",
    request: z.object({}),
    response: z.object({ seeded: z.boolean(), count: z.number() }),
    privileged: [privileged.makeThumbnail, privileged.makeHandoverVariant],
    async handler(ctx) {
      const seeded = await ensureDefaultProfile(ctx);
      if (seeded) ctx.invalidateQueries();
      return { seeded, count: seeded ? 1 : 0 };
    },
  }),

  dismissFirstRunGuide: defineAction({
    description:
      "Closes the one-time first-run guide shown on the list screen right after the default 「Muse」 profile is seeded in a fresh environment (the guide invites importing the current avatar via the canned phrase). Recorded server-side, so the guide never reappears after dismissal.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      await upsertUiSetting(ctx, FIRST_RUN_GUIDE_KEY, "dismissed");
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // Chunked transfer for the chara-chat image handover: returns one
  // 6,000-character slice of the primary image's handover thumbnail
  // base64 — the exact same variant exportAllProfiles attaches as
  // thumb_base64, obtained through the exact same path
  // (ensureHandoverBase64), so concatenating chunks 0..chunk_count-1
  // reproduces that thumb_base64 byte for byte. The receiver verifies
  // each chunk with chunk_sha256 (sha256 of the chunk's base64 string,
  // UTF-8) and the reassembled image with total_sha256 (sha256 of the
  // decoded WebP bytes). The totals (total_sha256 / total_bytes) are
  // the host-computed values ensureHandoverBase64 passes through —
  // the full payload is never decoded or re-hashed here. Trashed
  // profiles are out of scope.
  getProfileImageChunk: defineAction({
    description:
      "Chunked transfer for the character-chat image handover: returns one 6,000-character chunk (0-based index) of a profile's primary image handover thumbnail base64 — the same dedicated variant exportAllProfiles attaches as thumb_base64 (WebP, longest side <= 512px, base64 <= 20,000 chars), fetched through the same ensureHandoverBase64 path so the chunks concatenate back to that exact base64. Success returns ok:true with the chunk data, chunk_count, chunk_sha256 (sha256 hex of the chunk's base64 string as UTF-8), total_sha256 (sha256 hex of the decoded WebP image bytes), total_chars (full base64 length), total_bytes (decoded byte count), and mime \"image/webp\". A profile with no image returns ok:false reason \"no_image\"; when no handover variant can be made (e.g. the primary is not a blob-stored upload/generated image) ok:false reason \"no_handover_image\"; an out-of-range index returns ok:false reason \"index_out_of_range\" together with chunk_count. Read-only; trashed profiles are excluded.",
    request: z.object({
      profile_id: z.string().min(1),
      index: z.number().int(),
    }),
    response: z.object({
      ok: z.boolean(),
      index: z.number().nullable(),
      chunk_count: z.number().nullable(),
      data: z.string().nullable(),
      chunk_sha256: z.string().nullable(),
      total_sha256: z.string().nullable(),
      total_chars: z.number().nullable(),
      total_bytes: z.number().nullable(),
      mime: z.string().nullable(),
      reason: z.string().optional(),
    }),
    privileged: [privileged.makeHandoverVariant],
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: boolean;
      index: number | null;
      chunk_count: number | null;
      data: string | null;
      chunk_sha256: string | null;
      total_sha256: string | null;
      total_chars: number | null;
      total_bytes: number | null;
      mime: string | null;
      reason?: string;
    }> {
      const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return [...new Uint8Array(digest)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      };
      const failure = (
        reason: string,
        chunkCount: number | null,
        totals: {
          total_sha256: string | null;
          total_chars: number | null;
          total_bytes: number | null;
        } = { total_sha256: null, total_chars: null, total_bytes: null },
      ) => ({
        ok: false,
        index: args.index,
        chunk_count: chunkCount,
        data: null,
        chunk_sha256: null,
        total_sha256: totals.total_sha256,
        total_chars: totals.total_chars,
        total_bytes: totals.total_bytes,
        mime: null,
        reason,
      });
      const db = ctx.db<typeof schema>();
      // Trashed profiles are out of scope, same as the export.
      const rows = await db
        .select()
        .from(schema.profiles)
        .where(
          and(
            eq(schema.profiles.id, args.profile_id),
            isNull(schema.profiles.deletedAt),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("アバターが見つかりません。");
      const data = parseData(row.data);
      // Primary resolution unified with exportAllProfiles:
      // findPrimaryImageEntry, else the first image.
      const primary =
        findPrimaryImageEntry(data) ?? data.images[0] ?? null;
      if (!primary) return failure("no_image", null);
      // Same path as exportAllProfiles' thumb_base64 attachment, so
      // the base64 obtained here is byte-identical to the export's.
      // The totals come straight from the variant the host computed —
      // no full-payload decode, no re-hash of the whole string.
      const variant = await ensureHandoverBase64(ctx, primary);
      if (!variant) return failure("no_handover_image", null);
      const CHUNK_CHARS = 6000;
      const totalChars = variant.base64.length;
      const chunkCount = Math.ceil(totalChars / CHUNK_CHARS);
      if (args.index < 0 || args.index >= chunkCount) {
        return failure("index_out_of_range", chunkCount, {
          total_sha256: variant.total_sha256,
          total_chars: totalChars,
          total_bytes: variant.byte_length,
        });
      }
      const chunk = variant.base64.slice(
        args.index * CHUNK_CHARS,
        (args.index + 1) * CHUNK_CHARS,
      );
      return {
        ok: true,
        index: args.index,
        chunk_count: chunkCount,
        data: chunk,
        chunk_sha256: await sha256Hex(new TextEncoder().encode(chunk)),
        total_sha256: variant.total_sha256,
        total_chars: totalChars,
        total_bytes: variant.byte_length,
        mime: "image/webp",
      };
    },
  }),
} satisfies ActionsModule;
