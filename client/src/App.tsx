import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
// Muse's default avatar image (Jolly), bundled with the client.
// Shown as a display-only fallback for the is_default profile when it
// has no image of its own; stored profile data is never changed.
import jollyImage from "./assets/jolly.jpg";

const FIELDS = actionFields<typeof Actions>();

// 読み込み中・生成中の表示に添える小さなスピナー。色は周りの文字色に
// 合わせる（currentColor）ので、ボタンの中でもバッジの中でも使える。
// アニメーション本体は theme.css の .ui-spinner（動きを減らす設定では
// ゆっくり回る）。
function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="ui-spinner inline-block shrink-0 rounded-full"
      style={{
        width: size,
        height: size,
        border: "2px solid color-mix(in srgb, currentColor 25%, transparent)",
        borderTopColor: "currentColor",
      }}
    />
  );
}

// 「読み込み中…」の静止テキストの代わりに使う、スピナー付きの表示。
function LoadingNote({
  text = "読み込み中…",
  className = "",
}: {
  text?: string;
  className?: string;
}) {
  return (
    <p
      className={`ui-fade-in flex items-center gap-2 text-sm ${className}`}
      style={{ color: "var(--dim)" }}
      role="status"
      aria-live="polite"
    >
      <Spinner />
      {text}
    </p>
  );
}

type Profile = ApiResponse<typeof api, "listProfiles">["profiles"][number];
type SwitchRequest = ApiResponse<
  typeof api,
  "listProfiles"
>["switch_requests"][number];
type GenRequest = ApiResponse<
  typeof api,
  "listGenerationRequests"
>["requests"][number];

type Elements = Profile["image_base"]["elements"];
// Fixed element keys the form edits (elements may also carry free-form
// keys from elsewhere, preserved untouched — hence the index signature
// on Elements and this explicit union for the editor).
type ElementKey =
  | "性別の印象" | "年齢層" | "髪型・髪色" | "目の色" | "眼鏡・目の見え方"
  | "体型" | "服装" | "頭部装飾" | "持ち物・小物" | "メインカラー"
  | "雰囲気・表情" | "画風" | "自由記述" | "背景";
type Tuning = Profile["speech"]["tuning"];
type SpeechSources = Profile["speech"]["sources"];
type SpeechSource = "auto" | "manual" | null;
type FlavorTrait = Profile["flavor"]["traits"][number];
type CharacterRelation = Profile["character_relations"][number];

// CR-08: 反応・振る舞いの特徴（キャラクターらしさ）の量バーの段階説明。
// 0=出さない、1〜2=ここぞの場面だけ、3=節目に自然に（デフォルト）、4〜5=頻繁に。
export const FLAVOR_LEVEL_DESCRIPTIONS: Record<number, string> = {
  0: "出さない（用件だけの応対になります）",
  1: "ここぞの場面だけ（ごく控えめ）",
  2: "ここぞの場面だけ",
  3: "節目に自然に（デフォルト）",
  4: "頻繁に出す",
  5: "頻繁に出す（強め）",
};

export const FLAVOR_SCENE_PRESETS = [
  "挨拶時",
  "完了時",
  "成功時",
  "失敗時",
  "ふだん",
] as const;

function newFlavorTraitId(): string {
  return `ft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// CR-14: per-trait frequency. frequency null/undefined = follow the
// global level; a number 0-5 overrides it for that trait only.
export function effectiveFlavorFrequency(
  trait: { frequency?: number | null },
  globalLevel: number,
): number {
  return trait.frequency ?? globalLevel;
}

export function flavorFrequencyIsCustom(
  trait: { frequency?: number | null },
  globalLevel: number,
): boolean {
  return trait.frequency != null && trait.frequency !== globalLevel;
}

// CR-10: カードの色 — mirrors the server-side acquisition rules.
// "auto" = acquired from the representative image's dominant color
// (extractDominantColor below) or inferred from the appearance elements;
// "manual" = picked by the user (never overwritten by image changes);
// "default" = fallback when nothing could be acquired.
export const DEFAULT_THEME_COLOR = "#64748b";

type ThemeColorSource = "auto" | "manual" | "default";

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

export function deriveThemeColorFromElements(
  elements: Elements,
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

export function isValidThemeColor(v: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(v);
}

// Extract an image's dominant color as #rrggbb. The image is drawn to a
// small canvas and pixels are bucketed by hue, weighted by saturation
// (near-gray / near-white / near-black pixels barely count), so the
// result is the character's main color rather than the background's.
// Cross-origin images without CORS taint the canvas; that (and any load
// failure) resolves to null and the caller falls back to the elements /
// default color.
export function extractDominantColor(src: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    const timer = setTimeout(() => resolve(null), 5000);
    img.onload = () => {
      clearTimeout(timer);
      try {
        const size = 40;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx2d = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx2d) {
          resolve(null);
          return;
        }
        ctx2d.drawImage(img, 0, 0, size, size);
        const { data } = ctx2d.getImageData(0, 0, size, size);
        type Bucket = { r: number; g: number; b: number; w: number };
        const buckets = new Map<number, Bucket>();
        const fallback: Bucket = { r: 0, g: 0, b: 0, w: 0 };
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3] ?? 0;
          if (a < 128) continue;
          const r = data[i] ?? 0;
          const g = data[i + 1] ?? 0;
          const b = data[i + 2] ?? 0;
          fallback.r += r;
          fallback.g += g;
          fallback.b += b;
          fallback.w += 1;
          const mx = Math.max(r, g, b);
          const mn = Math.min(r, g, b);
          const sat = mx === 0 ? 0 : (mx - mn) / mx;
          if (sat < 0.18) continue;
          const d = mx - mn;
          let h = 0;
          if (d !== 0) {
            if (mx === r) h = ((g - b) / d) % 6;
            else if (mx === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h *= 60;
            if (h < 0) h += 360;
          }
          const bin = Math.floor(h / 30);
          const wgt = sat * (0.35 + 0.65 * (mx / 255));
          const bk = buckets.get(bin) ?? { r: 0, g: 0, b: 0, w: 0 };
          bk.r += r * wgt;
          bk.g += g * wgt;
          bk.b += b * wgt;
          bk.w += wgt;
          buckets.set(bin, bk);
        }
        let best: Bucket | null = null;
        for (const bk of buckets.values()) {
          if (!best || bk.w > best.w) best = bk;
        }
        let chosen: { r: number; g: number; b: number } | null = null;
        if (best && best.w > 0) {
          chosen = { r: best.r / best.w, g: best.g / best.w, b: best.b / best.w };
        } else if (fallback.w > 0) {
          chosen = {
            r: fallback.r / fallback.w,
            g: fallback.g / fallback.w,
            b: fallback.b / fallback.w,
          };
        }
        if (!chosen) {
          resolve(null);
          return;
        }
        let { r, g, b } = chosen;
        // Keep the color usable as a card border/band: clamp luminance
        // into a mid range (too light reads as no color, too dark as
        // black) while preserving the hue.
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (lum > 0.68 && lum > 0) {
          const f = 0.68 / lum;
          r *= f;
          g *= f;
          b *= f;
        } else if (lum < 0.14) {
          const t = 0.25;
          r += (255 - r) * t;
          g += (255 - g) * t;
          b += (255 - b) * t;
        }
        const hex =
          "#" +
          [r, g, b]
            .map((v) =>
              Math.round(Math.max(0, Math.min(255, v)))
                .toString(16)
                .padStart(2, "0"),
            )
            .join("");
        resolve(hex);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = src;
  });
}

function ThemeSourceBadge({ source }: { source: ThemeColorSource }) {
  if (source === "manual") {
    return (
      <span
        className="inline-block rounded-full px-2 py-0.5 text-xs font-bold text-white"
        style={{ background: "var(--gold)" }}
      >
        手で指定
      </span>
    );
  }
  if (source === "auto") {
    return (
      <span
        className="inline-block rounded-full px-2 py-0.5 text-xs font-bold text-white"
        style={{ background: "var(--teal)" }}
      >
        自動取得
      </span>
    );
  }
  return (
    <span
      className="inline-block rounded-full px-2 py-0.5 text-xs font-semibold"
      style={{ border: "1px solid var(--border)", color: "var(--dim)" }}
    >
      デフォルト
    </span>
  );
}

// Preset chips are general-purpose starting points only (2026-12-21:
// character-specific presets were removed). Any value already stored
// on a profile — preset or not — keeps showing in the free-input
// field below the chips and re-saves unchanged.
//
// `label` is the on-screen name when it differs from the stored JSON
// key: 「性別の印象」 keeps its key for compatibility with other
// environments and profile exchange, but is displayed as 「性別」.
export const ELEMENT_DEFS: {
  key: ElementKey;
  label?: string;
  presets: string[];
}[] = [
  { key: "性別の印象", label: "性別", presets: ["男性", "女性", "中性的"] },
  { key: "年齢層", presets: ["子ども", "若者", "成人", "中年", "高齢", "不明"] },
  { key: "髪型・髪色", presets: ["ショート", "ボブ", "ロング", "ポニーテール", "ツインテール", "お団子", "三つ編み", "黒", "茶", "金", "銀", "赤", "青", "ピンク", "なし"] },
  { key: "目の色", presets: ["黒", "茶", "青", "緑", "赤", "紫", "金", "見えない"] },
  { key: "眼鏡・目の見え方", presets: ["なし", "眼鏡", "サングラス", "片眼鏡", "目が大きい", "目が細い", "垂れ目", "つり目"] },
  { key: "体型", presets: ["標準", "スリム", "がっしり", "筋肉質", "ふくよか", "小柄", "大柄", "長身"] },
  { key: "服装", presets: ["カジュアル", "スーツ", "制服", "和装", "ドレス", "ワンピース", "パーカー", "メイド服"] },
  { key: "頭部装飾", presets: ["なし", "帽子", "ベレー帽", "リボン", "カチューシャ", "ヘアピン", "動物耳", "花飾り"] },
  { key: "持ち物・小物", presets: ["なし", "本", "傘", "バッグ", "タブレット", "マイク", "ステッキ"] },
  { key: "メインカラー", presets: ["赤", "青", "水色", "緑", "黄", "オレンジ", "紫", "黒", "白", "ピンク"] },
  { key: "雰囲気・表情", presets: ["明るい笑顔", "穏やか", "クール", "威厳がある", "元気", "恥ずかしがり", "儚げ", "無表情"] },
  { key: "画風", presets: ["アニメ調", "リアル調", "3D CG調", "ドット絵", "水彩風", "厚塗り", "ちびキャラ調"] },
  // 自由記述: no presets — a multi-line free-text field, always shown
  // last in ElementsEditor (see there).
  { key: "自由記述", presets: [] },
  { key: "背景", presets: ["白（固定）"] },
];

const IMAGE_NOTICE =
  "既存作品の複製・公式画像・実在の人物の再現は、作れない場合があります。";

// CR-07: 「私との関係」 preset chips. A chip simply fills the free-text
// field; complex relationships are written out as a sentence there.
export const USER_RELATIONSHIP_PRESETS = [
  "主人",
  "雇い主",
  "友達",
  "先輩",
  "後輩",
] as const;

type FormState = {
  name: string;
  summary: string;
  greeting: string;
  favorite: boolean;
  bgText: string;
  bgLinks: string[];
  linkSummary: string;
  // CR-17: 参考動画URL (background.video_urls) — kept separate from the
  // reference links; the chat side fetches each video's transcript and
  // uses the dialogue as tone reference material.
  bgVideoUrls: string[];
  // CR-07: 「私との関係」 (background.user_relationship) — optional.
  userRelationship: string;
  // CR-19: 「演じる時期・状況」 (background.portrayal_focus) — optional.
  // Empty = unused: no bias anywhere, exactly as before.
  portrayalFocus: string;
  // 他キャラとの関係 (character_relations) — edited in the edit form
  // (人物設定の直下、折りたたみ内); array order is the saved order.
  characterRelations: CharacterRelation[];
  callUserAs: string;
  speechStyle: string;
  // CR-06 structured speech fields + per-field source (auto/manual).
  speechFirstPerson: string;
  speechSecondPerson: string;
  speechMemo: string;
  speechSources: SpeechSources;
  tuning: Tuning;
  // CR-08: 反応・振る舞いの特徴の設定（量レベル＋項目リスト）。
  flavorLevel: number;
  flavorTraits: FlavorTrait[];
  // CR-10: カードの色（値＋出自 auto/manual/default）。
  themeColor: string;
  themeColorSource: ThemeColorSource;
  avatarMemory: string;
  // F-3: the avatar_memory revision as loaded with the profile. It is
  // sent back unchanged with the save; if a generation write-back
  // advanced the stored revision in the meantime, the server keeps
  // the newer stored memory instead of this form's stale text.
  avatarMemoryRevision: number;
  imageBaseType: "image" | "elements" | "none";
  imageRef: string;
  elements: Elements;
};

function emptyElements(): Elements {
  return {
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
  };
}

// The stored key is 「性別の印象」 (displayed as 「性別」). The server
// folds the short-lived 「性別」 alias key into it on every parse, but
// client-side draft JSON persisted while the key itself was 「性別」
// can still carry the alias — fold it into 「性別の印象」 here so a
// restored draft shows and re-saves the value under the stored key.
function normalizeElements(raw: unknown): Elements {
  const src = (raw ?? {}) as Record<string, unknown>;
  const out: Elements = { ...emptyElements() };
  // Free-form keys (authored on the character-chat side) ride along
  // untouched so a form save never drops them.
  for (const [key, v] of Object.entries(src)) {
    if (typeof v === "string") out[key] = v;
  }
  if (!out["性別の印象"] && typeof src["性別"] === "string")
    out["性別の印象"] = src["性別"];
  delete out["性別"];
  return out;
}

// L-10: drafts persisted before the 口癖 integration carry a separate
// speechCatchphrase field. Fold its items into the 話し方 text's
// 特徴的な言い回し line (exact-match dedupe, canonical half-width
// colon — the same rules the server applies) so a restored draft
// shows them instead of silently dropping the field.
function foldCatchphraseIntoStyleText(
  style: string,
  catchphrase: string,
): string {
  const bodyLines: string[] = [];
  const items: string[] = [];
  const addItems = (value: string) => {
    for (const item of value.split(/[／\r\n]+/)) {
      const trimmed = item.trim();
      if (trimmed && !items.includes(trimmed)) items.push(trimmed);
    }
  };
  for (const line of style.split("\n")) {
    const m = /^\s*特徴的な言い回し\s*[:：]\s*(.*)$/.exec(line);
    if (m) addItems(m[1] ?? "");
    else bodyLines.push(line);
  }
  addItems(catchphrase);
  const body = bodyLines.join("\n").trimEnd();
  const room = 6100 - body.length - (body ? 1 : 0) - "特徴的な言い回し: ".length;
  let joined = "";
  for (const item of items) {
    const next = joined ? `${joined}／${item}` : item;
    if (next.length > Math.min(1000, Math.max(room, 0))) break;
    joined = next;
  }
  const line = joined ? `特徴的な言い回し: ${joined}` : "";
  return body && line ? `${body}\n${line}` : body || line;
}

function legacyDraftCatchphrase(form: unknown): string {
  const v = (form as Record<string, unknown> | null)?.speechCatchphrase;
  return typeof v === "string" ? v : "";
}

function normalizeDraftForm<T extends object>(
  form: T,
  markStyleManual: boolean,
): T {
  const raw = { ...(form as Record<string, unknown>) };
  const legacy = legacyDraftCatchphrase(raw);
  delete raw.speechCatchphrase;
  if (!legacy.trim()) return raw as T;
  raw.speechStyle = foldCatchphraseIntoStyleText(
    typeof raw.speechStyle === "string" ? raw.speechStyle : "",
    legacy,
  );
  if (markStyleManual) {
    const sources =
      raw.speechSources && typeof raw.speechSources === "object"
        ? (raw.speechSources as Record<string, unknown>)
        : {};
    raw.speechSources = { ...sources, style: "manual", catchphrase: null };
  }
  return raw as T;
}

function emptyForm(): FormState {
  return {
    name: "",
    summary: "",
    greeting: "",
    favorite: false,
    bgText: "",
    bgLinks: [],
    linkSummary: "",
    bgVideoUrls: [],
    userRelationship: "",
    portrayalFocus: "",
    characterRelations: [],
    callUserAs: "",
    speechStyle: "",
    speechFirstPerson: "",
    speechSecondPerson: "",
    speechMemo: "",
    speechSources: {
      first_person: null,
      second_person: null,
      call_user_as: null,
      catchphrase: null,
      memo: null,
      style: null,
    },
    tuning: { free_note: "" },
    flavorLevel: 3,
    flavorTraits: [],
    themeColor: DEFAULT_THEME_COLOR,
    themeColorSource: "default",
    avatarMemory: "",
    avatarMemoryRevision: 0,
    imageBaseType: "none",
    imageRef: "",
    elements: emptyElements(),
  };
}

function formFromProfile(p: Profile): FormState {
  return {
    name: p.name,
    summary: p.summary,
    greeting: p.greeting ?? "",
    favorite: p.favorite,
    bgText: p.background.text,
    bgLinks: [...p.background.links],
    linkSummary: p.background.link_summary ?? "",
    bgVideoUrls: [...(p.background.video_urls ?? [])],
    userRelationship: p.background.user_relationship ?? "",
    portrayalFocus: p.background.portrayal_focus ?? "",
    characterRelations: (p.character_relations ?? []).map((r) => ({ ...r })),
    callUserAs: p.call_user_as ?? "",
    speechStyle: p.speech.style ?? "",
    speechFirstPerson: p.speech.structured.first_person ?? "",
    speechSecondPerson: p.speech.structured.second_person ?? "",
    speechMemo: p.speech.structured.memo ?? "",
    speechSources: { ...p.speech.sources },
    tuning: { free_note: p.speech.tuning.free_note ?? "" },
    flavorLevel: p.flavor?.level ?? 3,
    flavorTraits: (p.flavor?.traits ?? []).map((t) => ({
      ...t,
      examples: [...t.examples],
      scenes: [...t.scenes],
      // CR-14: legacy traits have no frequency — normalize to null
      // (follow global).
      frequency: t.frequency ?? null,
    })),
    themeColor: isValidThemeColor(p.theme_color ?? "")
      ? (p.theme_color as string).toLowerCase()
      : DEFAULT_THEME_COLOR,
    themeColorSource: p.theme_color_source ?? "default",
    avatarMemory: p.avatar_memory,
    // F-3: hold the revision exactly as loaded (see FormState).
    avatarMemoryRevision: p.avatar_memory_revision ?? 0,
    imageBaseType: p.image_base.type,
    imageRef: p.image_base.image_ref ?? "",
    elements: normalizeElements(p.image_base.elements),
  };
}

// Rows whose target was never chosen are dropped on save; every other
// row is kept verbatim (including an empty attitude and the auxiliary
// target_character_id carried from the other app), in form order.
function normalizedCharacterRelations(f: FormState): CharacterRelation[] {
  return (f.characterRelations ?? [])
    .filter((r) => r.target_name.trim())
    .map((r) => ({ ...r }));
}

function formToData(f: FormState, existing?: Profile) {
  return {
    summary: f.summary.trim(),
    greeting: f.greeting ?? "",
    greeting_source: existing?.greeting_source ?? null,
    character_relations: normalizedCharacterRelations(f),
    preparation: existing?.preparation ?? {
      image: "none" as const,
      link_summary: "none" as const,
      greeting: "pending" as const,
      video: "none" as const,
      status: "preparing" as const,
    },
    background: {
      text: f.bgText,
      links: f.bgLinks.map((l) => l.trim()).filter(Boolean),
      link_summary: f.linkSummary.trim() ? f.linkSummary.trim() : null,
      unreadable_links: existing?.background.unreadable_links ?? [],
      user_relationship: f.userRelationship.trim()
        ? f.userRelationship.trim()
        : null,
      // CR-19: 「演じる時期・状況」 — free text, null when unused.
      portrayal_focus: f.portrayalFocus.trim()
        ? f.portrayalFocus.trim()
        : null,
      // CR-21: the portrayal check state is generation-managed (like
      // the video fields below) — carried through from the stored
      // profile untouched; the server resets it when the focus value
      // itself changes.
      portrayal_focus_status:
        existing?.background.portrayal_focus_status ?? "unknown",
      portrayal_focus_failure_reason:
        existing?.background.portrayal_focus_failure_reason ?? null,
      portrayal_focus_checks: existing?.background
        .portrayal_focus_checks ?? { link_summary: null, video_transcript: null },
      // CR-17: reference video URLs are user input; the transcript
      // findings (video_notes / unreadable_videos / processed marks)
      // are generation-managed and carried through from the stored
      // profile, exactly like unreadable_links.
      video_urls: f.bgVideoUrls.map((l) => l.trim()).filter(Boolean),
      video_notes: existing?.background.video_notes ?? null,
      video_notes_source:
        existing?.background.video_notes_source ?? null,
      unreadable_videos: existing?.background.unreadable_videos ?? [],
      video_processed_urls: existing?.background.video_processed_urls ?? [],
    },
    images: (existing?.images ?? []).map((img) => ({
      id: img.id,
      file: img.file,
      blob_key: img.blob_key,
      is_primary: img.is_primary,
      source: img.source,
    })),
    image_base: {
      type: f.imageBaseType,
      image_ref: f.imageRef.trim() ? f.imageRef.trim() : null,
      elements: f.elements,
    },
    call_user_as: f.callUserAs.trim() ? f.callUserAs.trim() : null,
    speech: {
      style: f.speechStyle.trim() ? f.speechStyle.trim() : null,
      tuning: f.tuning,
      structured: {
        first_person: f.speechFirstPerson.trim() ? f.speechFirstPerson.trim() : null,
        second_person: f.speechSecondPerson.trim() ? f.speechSecondPerson.trim() : null,
        catchphrase: null,
        memo: f.speechMemo.trim() ? f.speechMemo.trim() : null,
      },
      // CR-06 sources: empty value -> no source; unchanged value -> the
      // stored source stands; a typed/changed value is manual (the form
      // also updates speechSources live while typing).
      sources: (() => {
        const resolve = (
          value: string,
          existingValue: string | null | undefined,
          formSource: SpeechSource,
          existingSource: SpeechSource | undefined,
        ): SpeechSource => {
          if (!value.trim()) return null;
          if (existing && (existingValue ?? "") === value.trim())
            return existingSource ?? formSource;
          return formSource ?? "manual";
        };
        return {
          first_person: resolve(f.speechFirstPerson, existing?.speech.structured.first_person, f.speechSources.first_person, existing?.speech.sources.first_person),
          second_person: resolve(f.speechSecondPerson, existing?.speech.structured.second_person, f.speechSources.second_person, existing?.speech.sources.second_person),
          call_user_as: resolve(f.callUserAs, existing?.call_user_as, f.speechSources.call_user_as, existing?.speech.sources.call_user_as),
          catchphrase: null,
          memo: resolve(f.speechMemo, existing?.speech.structured.memo, f.speechSources.memo, existing?.speech.sources.memo),
          style: resolve(f.speechStyle, existing?.speech.style, f.speechSources.style, existing?.speech.sources.style),
        };
      })(),
    },
    // CR-08: flavor — traits with an empty label are dropped; example /
    // scene lists are trimmed. Sources are carried through as recorded
    // in the form (edits flip a trait to manual in the editor itself).
    flavor: {
      level: Math.min(5, Math.max(0, Math.round(f.flavorLevel))),
      traits: f.flavorTraits
        .filter((t) => t.label.trim())
        .map((t) => ({
          id: t.id || newFlavorTraitId(),
          label: t.label.trim(),
          examples: t.examples.map((e) => e.trim()).filter(Boolean),
          scenes: t.scenes.map((s) => s.trim()).filter(Boolean),
          enabled: t.enabled,
          source: t.source,
          // CR-12: 「例文を自動生成」フラグ（手動追加の既定はオフ）。
          auto_examples: t.auto_examples ?? false,
          // CR-14: per-trait frequency — null = follow global.
          frequency:
            t.frequency == null
              ? null
              : Math.min(5, Math.max(0, Math.round(t.frequency))),
        })),
    },
    // CR-10: theme color — an invalid hex in the form falls back to the
    // default color/source so a save can never store a broken value.
    theme_color: isValidThemeColor(f.themeColor.trim())
      ? f.themeColor.trim().toLowerCase()
      : DEFAULT_THEME_COLOR,
    theme_color_source: isValidThemeColor(f.themeColor.trim())
      ? f.themeColorSource
      : ("default" as const),
    avatar_memory: f.avatarMemory,
    switch_settings: {
      pass_conversation_summary: false as const,
    },
    origin: existing?.origin ?? { type: "app" as const, chat_link: null },
    candidate_id: existing?.candidate_id ?? null,
    // In-app generation preview is server-managed; the merge keeps the
    // stored value whatever the form sends. Same for the
    // representative image's generation-elements snapshot.
    image_preview: null,
    representative_image_elements:
      existing?.representative_image_elements ?? null,
    // CR-24: the 「キャラチャットに反映する」 preference and the last
    // reflection time are managed outside the form (the checkbox state
    // travels as the save call's sync_to_chara_chat argument, and the
    // synced-at stamp is written only by sync write-backs) — carried
    // through from the stored profile untouched.
    chara_chat_sync: existing?.chara_chat_sync ?? null,
    chara_chat_synced_at: existing?.chara_chat_synced_at ?? null,
    // Server-managed 未生成 flags, carried through for the edit-form
    // duplicate path (createProfile preserve_auto_generation_stale);
    // the update merge keeps the stored value whatever the form sends.
    auto_generation_stale: existing?.auto_generation_stale ?? {
      background: false,
      links: false,
      video: false,
      portrayal: false,
      memory_repair: false,
    },
  };
}

function fmtDate(iso: string | null): string {
  if (!iso) return "未設定";
  const d = new Date(iso);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// Card / tile image is always the avatar's own representative photo, derived
// automatically: the images entry flagged is_primary, else image_base.image_ref
// (when it is a renderable URL, or matches a stored image). There is no
// separate card-image setting anywhere in the UI.
// Human-readable label for an image entry's stored source. Generated
// images are recorded as source "generated" by the image_generation
// write-back; older generated entries registered before that recording
// existed are corrected to "generated" server-side on read (matched
// against completed image_generation results), so manual uploads are
// the ones that still read "アップロード".
function imageSourceLabel(source: string): string {
  if (source === "generated") return "生成した画像";
  if (source === "upload") return "アップロードした画像";
  if (source === "url") return "URLの画像";
  return source;
}

// Image generation is triggered ONLY by the 「画像を生成」 button next
// to the element specification. Saving or filing a switch request
// never generates an image: element edits alone deliberately leave
// the representative image unchanged, and these warnings say so
// wherever that could surprise (element editor, save buttons, switch
// button). Element edits also do not count as unsaved changes (they
// affect neither tone nor a switch).
const ELEMENTS_CHANGED_NOTE =
  "⚠ 外見の特徴が変わっています。保存だけでは画像は変わりません。画像も変える場合は「画像を生成」を押し、プレビューを採用してください。";
const ELEMENTS_CHANGED_NOTE_AUTO_ADOPT =
  "⚠ 外見の特徴が変わっています。保存だけでは画像は作られません。「画像を生成」を押すと、完了時に代表画像になります。";
// Saved elements already differ from the elements the representative
// image was generated from (changed and saved without regenerating).
const ELEMENTS_IMAGE_MISMATCH_NOTE =
  "⚠ 外見の特徴と代表画像が合っていません。保存だけでは画像は変わりません。画像も変える場合は「画像を生成」を押し、プレビューを採用してください。";
// Elements are specified but there is no representative image at all.
const ELEMENTS_NO_IMAGE_NOTE =
  "⚠ 画像はまだ作られていません。保存だけでは作られません。「画像を生成」を押すと、完了時に代表画像になります。";

function ElementsChangedNote({ text = ELEMENTS_CHANGED_NOTE }: { text?: string }) {
  return (
    <p
      className="rounded-lg p-3 text-sm font-semibold"
      style={{
        background: "var(--surface-alt)",
        border: "1.5px solid var(--gold)",
      }}
      role="status"
    >
      {text}
    </p>
  );
}

// Whether two element specifications are the same (all keys,
// 背景 included — it is part of the generation snapshot).
function elementsEqual(
  a: Elements | null | undefined,
  b: Elements | null | undefined,
): boolean {
  if (!a || !b) return false;
  return ELEMENT_DEFS.every(
    ({ key }) => (a[key] ?? "") === (b[key] ?? ""),
  );
}

function elementsFilledOf(elements: Elements): boolean {
  return ELEMENT_DEFS.some(
    ({ key }) => key !== "背景" && (elements[key] ?? "").trim().length > 0,
  );
}

function filledElementCountOf(elements: Elements): number {
  return ELEMENT_DEFS.filter(
    ({ key }) => key !== "背景" && (elements[key] ?? "").trim().length > 0,
  ).length;
}

// Whether two id lists hold the same set (category selection dirty
// checks compare selections order-insensitively).
function sameIdSet(a: string[], b: string[]): boolean {
  return [...a].sort().join(",") === [...b].sort().join(",");
}

// Edit-screen unsaved-state comparisons, shared by the render-time
// indicator, the draft persistence, and the refetch merge. Element
// edits alone are not "dirty" (formDirtyOf ignores elements;
// elementsChangedOf tracks them separately for the warning).
function parseBaselineForm(
  baselineFormJson: string | null,
): FormState | null {
  if (baselineFormJson === null) return null;
  try {
    return JSON.parse(baselineFormJson) as FormState;
  } catch {
    return null;
  }
}

function formDirtyOf(
  form: FormState,
  baseline: FormState | null,
  baselineFormJson: string,
): boolean {
  if (!baseline) return JSON.stringify(form) !== baselineFormJson;
  return (
    JSON.stringify({ ...form, elements: baseline.elements }) !==
    baselineFormJson
  );
}

function elementsChangedOf(
  form: FormState,
  baseline: FormState | null,
): boolean {
  if (!baseline) return false;
  return ELEMENT_DEFS.some(
    ({ key }) =>
      (form.elements[key] ?? "") !== (baseline.elements[key] ?? ""),
  );
}

function syncDirtyOf(
  syncOverride: boolean | null,
  profile: Profile,
  charaAvailable: boolean | undefined,
): boolean {
  return (
    syncOverride !== null &&
    syncOverride !== (profile.chara_chat_sync ?? charaAvailable ?? false)
  );
}

// The 「画像を生成」 panel that lives next to the element
// specification on both the create screen (draft generation before
// the profile exists; saving registers the preview) and the edit
// screen (preview -> adopt when a representative image exists,
// auto-adopt on completion when it does not). One component so the
// button, generating state, preview, failure/retry, and the
// stale-elements warning read the same in both places.
function ImageGenerationPanel({
  status,
  previewUrl,
  error,
  elementsFilled,
  description,
  readyNote,
  staleWarning,
  generatingNote,
  generatePending,
  onGenerate,
  onAdopt,
  adoptPending = false,
  onDiscard,
  discardPending = false,
  previewAlt,
}: {
  status: "generating" | "ready" | "failed" | null;
  previewUrl: string | null;
  error: string | null;
  elementsFilled: boolean;
  description: string;
  readyNote: string;
  staleWarning?: string | null;
  generatingNote: string;
  generatePending: boolean;
  onGenerate: () => void;
  // Edit screen with a representative image only; the create screen
  // registers the preview on save instead of an adoption tap.
  onAdopt?: () => void;
  adoptPending?: boolean;
  onDiscard: () => void;
  discardPending?: boolean;
  previewAlt: string;
}) {
  const generating = status === "generating";
  return (
    <div
      className="rounded-xl p-3"
      style={{ background: "var(--surface)", border: "1.5px solid var(--border)" }}
      aria-label="外見の特徴から画像を生成"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label="画像を生成"
          className="inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-bold text-white shadow-sm transition hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
          style={{ background: "var(--accent)", border: "1.5px solid var(--accent)" }}
          disabled={!elementsFilled || generatePending || generating}
          title={
            elementsFilled
              ? undefined
              : "外見の特徴が未入力のため、画像を生成できません"
          }
          onClick={onGenerate}
        >
          {(generating || generatePending) && <Spinner size={14} />}
          {generating ? "生成中…" : generatePending ? "開始中…" : "画像を生成"}
        </button>
        <p className="min-w-0 flex-1 text-xs" style={{ color: "var(--dim)" }}>
          {elementsFilled
            ? description
            : "外見の特徴を入力すると生成できます。"}
        </p>
      </div>
      {generating && (
        <div className="mt-3">
          <p className="ui-fade-in flex items-center gap-2 rounded-lg p-3 text-sm font-semibold" style={{ background: "var(--surface-alt)" }} role="status">
            <Spinner />
            {generatingNote}
          </p>
          <button
            type="button"
            aria-label="生成を中止する"
            className="mt-2 rounded-lg px-3 py-2 text-sm font-semibold disabled:opacity-50"
            style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
            disabled={discardPending}
            onClick={onDiscard}
          >
            生成を中止する
          </button>
        </div>
      )}
      {status === "ready" && (
        <div className="ui-fade-in mt-3" role="status" aria-label="生成プレビュー">
          <p className="text-sm font-bold">{readyNote}</p>
          {previewUrl ? (
            <img
              src={previewUrl}
              alt={previewAlt}
              className="mt-2 h-56 w-56 max-w-full rounded-xl object-contain"
              style={{ background: "var(--surface-alt)", border: "2px solid var(--gold)" }}
            />
          ) : (
            <p className="mt-2 text-sm" style={{ color: "var(--accent)" }}>
              プレビュー画像を表示できませんでした。破棄して、もう一度生成してください。
            </p>
          )}
          {staleWarning && (
            <p className="mt-2">
              <ElementsChangedNote text={staleWarning} />
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {onAdopt && (
              <button
                type="button"
                aria-label="この画像を代表画像にする"
                className="rounded-lg px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
                style={{ background: "var(--teal)" }}
                disabled={adoptPending || discardPending}
                onClick={onAdopt}
              >
                {adoptPending ? "採用中…" : "この画像を代表画像にする"}
              </button>
            )}
            <button
              type="button"
              aria-label="プレビューを破棄する"
              className="rounded-lg px-3 py-2 text-sm font-semibold disabled:opacity-50"
              style={{ border: "1.5px solid var(--accent)", color: "var(--accent)", background: "var(--surface)" }}
              disabled={adoptPending || discardPending}
              onClick={onDiscard}
            >
              破棄
            </button>
          </div>
          <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
            気に入らなければ、外見の特徴を直して「画像を生成」で作り直せます。
          </p>
        </div>
      )}
      {status === "failed" && (
        <div className="ui-fade-in mt-3 rounded-lg p-3" style={{ background: "var(--surface-alt)", border: "1.5px solid var(--accent)" }} role="status" aria-label="画像生成の失敗">
          <p className="text-sm font-bold" style={{ color: "var(--accent)" }}>
            画像の生成に失敗しました
          </p>
          {error && (
            <p className="mt-1 text-sm break-words">理由: {error}</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              aria-label="画像をもう一度生成する"
              className="rounded-lg px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
              style={{ background: "var(--accent)" }}
              disabled={!elementsFilled || generatePending}
              onClick={onGenerate}
            >
              {generatePending ? "開始中…" : "もう一度生成"}
            </button>
            <button
              type="button"
              aria-label="失敗表示を消す"
              className="rounded-lg px-3 py-2 text-sm font-semibold disabled:opacity-50"
              style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
              disabled={discardPending}
              onClick={onDiscard}
            >
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// The effective primary entry: the one flagged is_primary, else the
// one image_base.image_ref points at. (primaryImageSrc keeps its own
// order — an is_primary entry wins there without the ref match, and
// a bare ref URL is renderable on its own.)
function primaryEntryOf(
  p: Profile,
): Profile["images"][number] | undefined {
  const ref = p.image_base.image_ref;
  return (
    p.images.find((i) => i.is_primary) ??
    (ref
      ? p.images.find((i) => i.blob_key === ref || i.file === ref)
      : undefined)
  );
}

// Whether the profile has a representative image, mirroring the
// server's auto-adoption test (hasRepresentativeImage in actions.ts):
// a displayable effective primary entry, or a renderable image_ref
// URL. No representative image = a generation auto-adopts on
// completion; with one, it stays a preview for manual adoption.
function hasRepresentativeImage(p: Profile): boolean {
  const ref = p.image_base.image_ref;
  const primary = primaryEntryOf(p);
  if (primary && (primary.blob_key || /^https?:\/\//.test(primary.file)))
    return true;
  return !!ref && /^https?:\/\//.test(ref);
}

function primaryImageSrc(p: Profile): string | null {
  const renderable = (img: Profile["images"][number]): string | null => {
    if (img.url) return img.url;
    // A generated image registered from a URL keeps the URL in `file`
    // with source "generated", so any http(s) file is renderable.
    if (/^https?:\/\//.test(img.file)) return img.file;
    return null;
  };
  const primary = p.images.find((i) => i.is_primary);
  if (primary) return renderable(primary);
  const ref = p.image_base.image_ref;
  if (ref) {
    if (/^https?:\/\//.test(ref)) return ref;
    const match = p.images.find((i) => i.blob_key === ref || i.file === ref);
    if (match) return renderable(match);
  }
  return null;
}

// CR-25: thumbnail version of the primary image (server-generated
// WebP, max 768px, pre-generated at profile creation / update / switch
// time and stored as a blob — see pregeneratePrimaryThumb in
// actions.ts). List cards, focus view, peeks, and tiles render THIS
// instead of the full-size original, so the list no longer downloads
// every original just to show small cards. Falls back to the original
// (primaryImageSrc) whenever no thumbnail exists, so a display never
// breaks; the detail screen's image grid keeps the originals.
function primaryThumbSrc(p: Profile): string | null {
  const entry = primaryEntryOf(p);
  if (entry?.thumb_url) return entry.thumb_url;
  const src = primaryImageSrc(p);
  if (src) return src;
  // Default-avatar fallback: the is_default profile (Muse（既定）) with
  // no image of its own shows Muse's default avatar image (Jolly) in
  // list / grid / focus / detail. Display only — data is untouched, and
  // any real image takes priority above.
  if (p.is_default && p.images.length === 0) return jollyImage;
  return null;
}

// CR-23: a YouTube playlist URL (youtube.com/playlist?list=…) can be a
// 参考動画URL — the chat side transcribes every video in the list.
// Mirrors the server-side detection in actions.ts.
function isYouTubePlaylistUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase();
    if (
      host !== "youtube.com" &&
      host !== "www.youtube.com" &&
      host !== "m.youtube.com" &&
      host !== "music.youtube.com"
    )
      return false;
    return u.pathname === "/playlist" && !!u.searchParams.get("list");
  } catch {
    return false;
  }
}

function statusLabel(s: string): string {
  switch (s) {
    case "pending":
      return "実行待ち";
    case "processing":
      return "実行中";
    case "completed":
      return "完了";
    case "failed":
      return "失敗";
    default:
      return s;
  }
}

function fileToBase64(file: File): Promise<{ dataBase64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve({
        dataBase64: comma >= 0 ? result.slice(comma + 1) : result,
        mimeType: file.type,
      });
    };
    reader.onerror = () => reject(new Error("ファイルの読み取りに失敗しました。"));
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------------------
// Small shared UI pieces
// ---------------------------------------------------------------------------

function StatusChip({ status }: { status: string }) {
  const color =
    status === "completed"
      ? "var(--teal)"
      : status === "failed"
        ? "var(--accent)"
        : "var(--gold)";
  return (
    <span
      className="inline-block rounded-full px-2 py-0.5 text-xs font-semibold"
      style={{ border: `1.5px solid ${color}`, color }}
    >
      {statusLabel(status)}
    </span>
  );
}


// Failure reasons stored by the chat side can be technical (error codes,
// stack fragments). The screen shows a plain-language sentence first and
// keeps the raw reason folded under 「詳細」 for anyone who needs it.
function FailureReason({
  reason,
  message,
}: {
  reason?: string | null;
  message: string;
}) {
  return (
    <span className="block">
      <span>{message}</span>
      {reason && (
        <details className="mt-1">
          <summary
            className="cursor-pointer text-xs font-semibold"
            style={{ color: "var(--dim)" }}
          >
            詳細
          </summary>
          <span
            className="mt-0.5 block text-xs break-all whitespace-pre-wrap"
            style={{ color: "var(--dim)" }}
          >
            {reason}
          </span>
        </details>
      )}
    </span>
  );
}

// A request-history panel that starts folded, with the item count on its
// heading so pending/failed work is visible without opening it.
function CollapsiblePanel({
  title,
  count,
  ariaLabel,
  defaultOpen = false,
  children,
}: {
  title: string;
  count: number;
  ariaLabel: string;
  // Open on first render (e.g. a 切替待ち panel whose phrase the user
  // still has to paste into chat must not start folded away).
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <details aria-label={ariaLabel} className="mt-4" open={defaultOpen}>
      <summary className="flex cursor-pointer flex-wrap items-center gap-2">
        <span className="font-display text-base font-bold">{title}</span>
        <span
          className="rounded-full px-2 py-0.5 text-xs font-bold text-white"
          style={{ background: "var(--gold)" }}
        >
          {count}件
        </span>
      </summary>
      {children}
    </details>
  );
}

// CR-15: requests that may be discarded from the request lists — the
// unprocessed ones (pending / processing) and the failed ones. Completed
// requests stay as history and get no delete button.
function canDeleteRequest(status: string): boolean {
  return status === "pending" || status === "processing" || status === "failed";
}

function genKindLabel(kind: GenRequest["kind"]): string {
  switch (kind) {
    case "image_generation":
      return "画像生成";
    case "link_summary":
      return "参考リンクのまとめ";
    case "profile_apply":
      return "今のアバターへの反映";
    case "flavor_examples":
      return "反応・振る舞いの特徴の発話例";
    case "video_transcript":
      return "参考動画の取り込み";
    case "chara_chat_sync":
      return "キャラチャットへの反映";
    default:
      return "挨拶の例・口調・反応・振る舞いの特徴";
  }
}

// CR-15: two-step delete for a queued request. The first tap only arms
// the confirmation (「削除」→「本当に削除しますか？」＋「削除する」／「やめる」),
// so a request is never discarded by a single accidental tap. On success
// every request/profile query is invalidated, so the lists and the
// profiles' 反映待ち badges/counts update together.
function RequestDeleteButton({
  ariaSubject,
  deleteFn,
  onDeleted,
}: {
  ariaSubject: string;
  deleteFn: () => Promise<{ ok: boolean }>;
  // Called after a successful delete so the owner can drop any local
  // state tied to the removed request (e.g. the just-created canned
  // phrase shown at the top of the screen).
  onDeleted?: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const delMut = useMutation({
    mutationFn: async () => await deleteFn(),
    onSuccess: () => {
      setConfirming(false);
      setError("");
      onDeleted?.();
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
      void queryClient.invalidateQueries({ queryKey: ["gen-open"] });
      void queryClient.invalidateQueries({ queryKey: ["gen-requests"] });
      void queryClient.invalidateQueries({ queryKey: ["pending-switches"] });
      void queryClient.invalidateQueries({ queryKey: ["profile"] });
    },
    onError: (e) => {
      setConfirming(false);
      setError(e instanceof Error ? e.message : "削除に失敗しました。");
    },
  });
  if (!confirming) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label={`${ariaSubject}を削除`}
          className="rounded-lg px-2.5 py-1 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
          style={{
            border: "1.5px solid var(--accent)",
            color: "var(--accent)",
            background: "var(--surface)",
          }}
          disabled={delMut.isPending}
          onClick={() => {
            setError("");
            setConfirming(true);
          }}
        >
          削除
        </button>
        {error && (
          <span className="text-xs" style={{ color: "var(--accent)" }}>
            {error}
          </span>
        )}
      </span>
    );
  }
  return (
    <span className="ui-pop-in inline-flex flex-wrap items-center gap-2">
      <span className="text-xs font-bold" style={{ color: "var(--accent)" }}>
        本当に削除しますか？
      </span>
      <button
        type="button"
        aria-label={`${ariaSubject}の削除を確定する`}
        className="rounded-lg px-2.5 py-1 text-xs font-bold text-white shadow-sm transition hover:opacity-90 active:scale-[0.98]"
        style={{ background: "var(--accent)" }}
        disabled={delMut.isPending}
        onClick={() => delMut.mutate()}
      >
        {delMut.isPending ? "削除中…" : "削除する"}
      </button>
      <button
        type="button"
        aria-label="削除をやめる"
        className="rounded-lg px-2.5 py-1 text-xs font-semibold"
        style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
        disabled={delMut.isPending}
        onClick={() => setConfirming(false)}
      >
        やめる
      </button>
    </span>
  );
}

// 自動生成ボタン化 (2026-12-21): saving no longer starts
// auto-generation, so a preparation item deriving as "pending" with
// no open request behind it is 未生成 (the 「自動生成」 button has not
// been pressed), not 準備中. Items whose inputs changed since the
// last queued generation (auto_generation_stale) are likewise
// 未生成の変更 even when older content is on file.
function autoGenerationRunningLabels(p: Profile): string[] {
  const open = p.open_auto_generation_kinds ?? [];
  const labels: string[] = [];
  if (p.preparation.image === "pending") labels.push("画像");
  if (open.includes("link_summary")) labels.push("参考リンクのまとめ");
  if (open.includes("trial_conversation")) labels.push("挨拶の例・口調・反応・振る舞いの特徴");
  if (open.includes("flavor_examples")) labels.push("反応・振る舞いの特徴の発話例");
  if (open.includes("video_transcript")) labels.push("参考動画の取り込み");
  return labels;
}

function autoGenerationNotGeneratedLabels(p: Profile): string[] {
  const open = p.open_auto_generation_kinds ?? [];
  const stale = p.auto_generation_stale;
  const labels: string[] = [];
  if (
    !open.includes("link_summary") &&
    ((p.preparation.link_summary === "pending" &&
      p.background.links.length > 0) ||
      stale?.links ||
      (stale?.portrayal && p.background.links.length > 0))
  )
    labels.push("参考リンクのまとめ");
  if (
    !open.includes("trial_conversation") &&
    (p.preparation.greeting === "pending" || stale?.background)
  )
    labels.push("挨拶の例・口調・反応・振る舞いの特徴");
  if (
    !open.includes("flavor_examples") &&
    (p.flavor?.traits ?? []).some((t) => traitNeedsAutoExamples(t))
  )
    labels.push("反応・振る舞いの特徴の発話例");
  if (
    !open.includes("video_transcript") &&
    ((p.preparation.video === "pending" &&
      (p.background.video_urls ?? []).length > 0) ||
      stale?.video ||
      (stale?.portrayal && (p.background.video_urls ?? []).length > 0))
  )
    labels.push("参考動画の取り込み");
  return labels;
}

function preparationFailedLabels(p: Profile): string[] {
  const labels: string[] = [];
  if (p.preparation.image === "failed") labels.push("画像");
  if (p.preparation.link_summary === "failed") labels.push("参考リンクのまとめ");
  if (p.preparation.greeting === "failed") labels.push("挨拶の例");
  if (p.preparation.video === "failed") labels.push("参考動画の取り込み");
  return labels;
}

function PreparationBadge({ profile, showDetail = false }: { profile: Profile; showDetail?: boolean }) {
  const isReady = profile.preparation.status === "ready";
  const needsAttention = profile.preparation.status === "needs_attention";
  const running = autoGenerationRunningLabels(profile);
  const notGenerated = autoGenerationNotGeneratedLabels(profile);
  const failed = preparationFailedLabels(profile);
  // Nothing actually running and something waiting for the button:
  // the honest state is 未生成, not 準備中.
  const isNotGenerated =
    !isReady && !needsAttention && running.length === 0 && notGenerated.length > 0;
  return (
    <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1">
      <span
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold text-white"
        style={{ background: isReady ? "var(--teal)" : needsAttention ? "var(--accent)" : "var(--gold)" }}
      >
        {!isReady && !needsAttention && !isNotGenerated && (
          <Spinner size={11} />
        )}
        {isReady ? "✓ 準備完了" : needsAttention ? "失敗あり" : isNotGenerated ? "未作成" : "作成中"}
      </span>
      {needsAttention && failed.length > 0 && (
        <span className="text-xs" style={{ color: "var(--accent)" }}>
          失敗: {failed.join("・")}{showDetail ? "" : "（詳細で確認できます）"}
        </span>
      )}
      {!needsAttention && running.length > 0 && (
        <span className="inline-flex items-center gap-1 text-xs" style={{ color: "var(--dim)" }}>
          <Spinner size={11} />
          生成中: {running.join("・")}
        </span>
      )}
      {!needsAttention && notGenerated.length > 0 && (
        <span
          className="inline-block rounded-full px-2 py-0.5 text-xs font-bold"
          style={{ border: "1.5px solid var(--gold)", color: "var(--text)" }}
        >
          作り直しが必要: {notGenerated.join("・")}
        </span>
      )}
    </span>
  );
}

// CR-03: open switch / profile_apply requests targeting this profile.
// A pending switch gets its own 「切替待ち」 badge instead of being
// folded into the generic 反映待ち label: an old switch request that
// only read 反映待ち（切替） was easy to miss entirely (2026-12-20,
// デデデ大王(アニメ) pending since 2026-12-02). When both kinds are
// open, both badges show side by side.
function PendingApplyBadge({ profile }: { profile: Profile }) {
  if (profile.pending_apply_count === 0 && profile.pending_switch_count === 0)
    return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {profile.pending_switch_count > 0 && (
        <span
          className="inline-block rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap text-white"
          style={{ background: "var(--gold)" }}
          aria-label={`切替待ち: ${profile.pending_switch_count}件`}
        >
          ⏳ 切替待ち
          {profile.pending_switch_count > 1 &&
            `（${profile.pending_switch_count}件）`}
        </span>
      )}
      {profile.pending_apply_count > 0 && (
        <span
          className="inline-block rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap text-white"
          style={{ background: "var(--gold)" }}
          aria-label={`反映待ち: ${profile.pending_apply_count}件`}
        >
          ⏳ 反映待ち
          {profile.pending_apply_count > 1 &&
            `（${profile.pending_apply_count}件）`}
        </span>
      )}
    </span>
  );
}

// CR-21: shown while the profile's 「演じる時期・状況」 specification
// could not be honored by its source material (portrayal check state
// "failed"). The bias is inactive then — the profile is built and acted
// from all material as usual — and this badge is how the user learns
// the specification did not take effect. Warning color matches the
// other failure indicators (preparation 要対応 uses the same accent).
function PortrayalFailedBadge({ profile }: { profile: Profile }) {
  if (profile.background.portrayal_focus_status !== "failed") return null;
  return (
    <span
      className="inline-block rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap text-white"
      style={{ background: "var(--accent)" }}
      aria-label="指定した姿・状況は使われていません（合う資料がありませんでした）"
    >
      ⚠ 指定した姿・状況は無効です
    </span>
  );
}

// CR-21: which source kinds the portrayal verdict was based on, for
// the detail screen ("判定に使った資料").
function portrayalCheckedLabels(profile: Profile): string[] {
  const checks = profile.background.portrayal_focus_checks;
  const labels: string[] = [];
  if (checks?.link_summary) labels.push("参考リンク");
  if (checks?.video_transcript) labels.push("参考動画URL");
  return labels;
}

function PreparationChecklist({ profile }: { profile: Profile }) {
  const open = profile.open_auto_generation_kinds ?? [];
  const stale = profile.auto_generation_stale;
  const rows: {
    label: string;
    state: string;
    reason: string | null;
    running: boolean;
    staleChange: boolean;
  }[] = [
    { label: "画像", state: profile.preparation.image, reason: profile.preparation_errors.image, running: profile.preparation.image === "pending", staleChange: false },
    { label: "参考リンクのまとめ", state: profile.preparation.link_summary, reason: profile.preparation_errors.link_summary, running: open.includes("link_summary"), staleChange: !!(stale?.links || (stale?.portrayal && profile.background.links.length > 0)) },
    { label: "挨拶の例", state: profile.preparation.greeting, reason: profile.preparation_errors.greeting, running: open.includes("trial_conversation"), staleChange: !!stale?.background },
    { label: "参考動画の取り込み", state: profile.preparation.video, reason: profile.preparation_errors.video, running: open.includes("video_transcript"), staleChange: !!(stale?.video || (stale?.portrayal && (profile.background.video_urls ?? []).length > 0)) },
  ];
  const labelFor = (r: (typeof rows)[number]) =>
    r.state === "failed"
      ? "失敗"
      : r.running
        ? "生成中"
        : r.state === "pending"
          ? "まだ作られていません（「自動生成」でプレビューを作り、保存で採用できます）"
          : r.state === "done"
            ? r.staleChange
              ? "完了（作り直しが必要な変更があります）"
              : "完了"
            : "対象外";
  const notGenerated = autoGenerationNotGeneratedLabels(profile);
  return (
    <ul className="mt-2 space-y-1 text-sm">
      {rows.map((r) => (
        <li key={r.label} className="flex flex-wrap items-center gap-2">
          {r.running ? (
            <Spinner size={13} />
          ) : (
            <span aria-hidden="true">{r.state === "done" && !r.staleChange ? "✓" : r.state === "failed" ? "✕" : r.state === "none" ? "−" : "…"}</span>
          )}
          <span>{r.label}: {labelFor(r)}</span>
          {r.state === "failed" && (
            <span style={{ color: "var(--accent)" }}>
              <FailureReason
                reason={r.reason}
                message={r.label === "画像" ? "画像の生成に失敗しました。「見た目」の「画像を生成」で作り直せます。" : `${r.label}の生成に失敗しました。キャラクター設定欄の下の「自動生成」で作り直せます（プレビュー表示、保存で採用）。`}
              />
            </span>
          )}
        </li>
      ))}
      <li className="pt-1 font-semibold">
        {profile.preparation.status === "needs_attention"
          ? "失敗した項目があります。下の「失敗した項目」から作り直せます"
          : notGenerated.length > 0
            ? "作り直しが必要な項目があります。キャラクター設定欄の下の「自動生成」でプレビューを作り、保存で採用できます"
            : profile.preparation.status === "ready"
              ? "全て完了しています"
              : "生成が完了すると「準備完了」になります"}
      </li>
    </ul>
  );
}

// 自動生成プレビュー方式 (2026-12-21): the single 「自動生成」 button
// — on both the create and edit screens directly under the
// キャラクター設定 section — no longer saves first. Pressing it
// generates a PREVIEW from the form input exactly as typed (create:
// no profile is made and no card appears; edit: the stored profile
// is untouched), the result is shown as a preview in the panel, and
// it reaches the profile only when the user saves （採用するには
// 保存が必要です). Discarding the preview means a later save
// applies nothing. Saving alone never starts auto-generation, and
// manual fields are never overwritten by an adopted preview.
type AutoGenPreviewRequest = ApiResponse<
  typeof api,
  "getAutoGenerationPreview"
>["requests"][number];
type AutoGenPreviewKind = AutoGenPreviewRequest["kind"];

const AUTO_GEN_KIND_LABELS: Record<AutoGenPreviewKind, string> = {
  link_summary: "参考リンクのまとめ",
  trial_conversation: "挨拶の例・口調・反応・振る舞いの特徴",
  flavor_examples: "反応・振る舞いの特徴の発話例",
  video_transcript: "参考動画の取り込み",
};

// Preview state shared by the create and edit screens: the preview
// group id (+ the form snapshot it was generated from, for the
// stale-input warning), polling while generation runs, and the
// start / discard / adopt-on-save operations. The group id is also
// persisted in the create/edit drafts by the screens, so a reload
// during generation restores the preview.
function useAutoGenerationPreview() {
  const queryClient = useQueryClient();
  const [group, setGroup] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["autogen-preview", group],
    queryFn: () =>
      api.getAutoGenerationPreview({ preview_group: group as string }),
    enabled: !!group,
    refetchInterval: (q) =>
      (q.state.data?.requests ?? []).some(
        (r) =>
          !r.discarded &&
          !r.adopted &&
          (r.status === "pending" || r.status === "processing"),
      )
        ? 3000
        : false,
  });
  const requests = (query.data?.requests ?? []).filter((r) => !r.discarded);
  const active = requests.filter((r) => !r.adopted);
  const running = active.some(
    (r) => r.status === "pending" || r.status === "processing",
  );
  const clear = () => {
    setGroup(null);
    setSnapshot(null);
    setError("");
  };
  const start = async (
    profileId: string | null,
    name: string,
    data: ReturnType<typeof formToData>,
    snapshotJson: string,
  ) => {
    setStarting(true);
    setError("");
    try {
      // A previous preview (failed, or completed but not adopted) is
      // discarded first: the new press is a fresh preview of the
      // current input, and the old one must not be adopted by a
      // later save.
      if (group) {
        await api
          .discardAutoGenerationPreview({ preview_group: group })
          .catch(() => undefined);
      }
      const r = await api.startAutoGenerationPreview({
        profile_id: profileId,
        name,
        data,
      });
      setGroup(r.preview_group);
      setSnapshot(snapshotJson);
      void queryClient.invalidateQueries({
        queryKey: ["autogen-preview", r.preview_group],
      });
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "自動生成を開始できませんでした。もう一度お試しください。",
      );
    } finally {
      setStarting(false);
    }
  };
  const discard = async () => {
    if (!group) return;
    setDiscarding(true);
    setError("");
    try {
      await api.discardAutoGenerationPreview({ preview_group: group });
      clear();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "プレビューの破棄に失敗しました。",
      );
    } finally {
      setDiscarding(false);
    }
  };
  // Adopt the preview into the just-saved profile. Completed items
  // apply; pending ones stay in the group so a later save (after
  // they complete) adopts them. When nothing adoptable remains —
  // only failures, or everything adopted — the leftovers are
  // discarded and the preview clears.
  const applyAndSettle = async (
    profileId: string,
  ): Promise<{
    appliedKinds: AutoGenPreviewKind[];
    remaining: { kind: AutoGenPreviewKind; status: string }[];
  } | null> => {
    if (!group) return null;
    const r = await api.applyAutoGenerationPreview({
      profile_id: profileId,
      preview_group: group,
    });
    const fresh = await query.refetch().catch(() => null);
    const left = (fresh?.data?.requests ?? []).filter(
      (x) => !x.discarded && !x.adopted,
    );
    const keep = left.some(
      (x) =>
        x.status === "pending" ||
        x.status === "processing" ||
        x.status === "completed",
    );
    if (!keep) {
      await api
        .discardAutoGenerationPreview({ preview_group: group })
        .catch(() => undefined);
      clear();
    }
    return { appliedKinds: r.applied_kinds, remaining: r.remaining };
  };
  const restore = (g: string | null, snap: string | null) => {
    if (!g) return;
    setGroup(g);
    setSnapshot(snap);
  };
  return {
    group,
    snapshot,
    setSnapshot,
    requests,
    active,
    running,
    starting,
    discarding,
    error,
    setError,
    start,
    discard,
    clear,
    restore,
    applyAndSettle,
  };
}

type AutoGenPreviewState = ReturnType<typeof useAutoGenerationPreview>;

// Manual fields of the form on screen: an adopted preview never
// overwrites these, and the preview annotates them as such.
function manualSpeechKeysOf(form: FormState): Set<string> {
  const out = new Set<string>();
  for (const [key, source] of Object.entries(form.speechSources)) {
    if (source === "manual") out.add(key);
  }
  return out;
}

function manualFlavorLabelsOf(form: FormState): Set<string> {
  return new Set(
    form.flavorTraits
      .filter((t) => t.source === "manual" && t.label.trim())
      .map((t) => t.label.trim()),
  );
}

// One completed preview result, rendered readably: summary, greeting,
// speech fields (manual ones annotated as not adopted), flavor
// traits, video notes, example lines, unreadable URLs.
function AutoGenPreviewResult({
  request,
  manualSpeechKeys,
  manualFlavorLabels,
}: {
  request: AutoGenPreviewRequest;
  manualSpeechKeys: Set<string>;
  manualFlavorLabels: Set<string>;
}) {
  let parsed: Record<string, unknown> = {};
  if (request.result) {
    try {
      const v = JSON.parse(request.result) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v))
        parsed = v as Record<string, unknown>;
    } catch {
      if (request.kind === "trial_conversation")
        parsed = { greeting: request.result };
    }
  }
  const str = (v: unknown): string =>
    typeof v === "string" && v.trim() ? v.trim() : "";
  const strList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string" && !!x.trim())
      : [];
  const speechObj =
    parsed.speech &&
    typeof parsed.speech === "object" &&
    !Array.isArray(parsed.speech)
      ? (parsed.speech as Record<string, unknown>)
      : {};
  const speechRows: { key: string; label: string; value: string }[] = [
    { key: "first_person", label: "一人称", value: str(parsed.first_person) || str(speechObj.first_person) },
    { key: "second_person", label: "一般的な二人称", value: str(parsed.second_person) || str(speechObj.second_person) },
    { key: "call_user_as", label: "私の呼び方", value: str(parsed.call_user_as) || str(speechObj.call_user_as) },
    { key: "catchphrase", label: "特徴的な言い回し", value: str(parsed.catchphrase) || str(speechObj.catchphrase) },
    { key: "memo", label: "話し方の補足規則", value: str(parsed.memo) || str(speechObj.memo) },
    { key: "style", label: "話し方", value: str(parsed.style) || str(speechObj.style) },
  ].filter((r) => r.value);
  const flavorObj =
    parsed.flavor &&
    typeof parsed.flavor === "object" &&
    !Array.isArray(parsed.flavor)
      ? (parsed.flavor as Record<string, unknown>)
      : null;
  const traitList = (
    Array.isArray(parsed.flavor_traits)
      ? parsed.flavor_traits
      : flavorObj && Array.isArray(flavorObj.traits)
        ? flavorObj.traits
        : Array.isArray(parsed.traits)
          ? parsed.traits
          : []
  ).filter(
    (t): t is Record<string, unknown> =>
      !!t && typeof t === "object" && !Array.isArray(t),
  );
  // Flavor example lines, keyed by trait id (or label for traits the
  // preview itself created); the payload targets map ids to labels.
  const targetLabels = new Map<string, string>();
  try {
    const payload = JSON.parse(request.payload) as Record<string, unknown>;
    if (Array.isArray(payload.targets)) {
      for (const t of payload.targets as Record<string, unknown>[]) {
        if (typeof t.id === "string" && typeof t.label === "string")
          targetLabels.set(t.id, t.label);
      }
    }
  } catch {
    // Labels fall back to the result keys.
  }
  const examplesByTrait: { label: string; lines: string[] }[] = [];
  const examplesObj =
    parsed.examples_by_trait &&
    typeof parsed.examples_by_trait === "object" &&
    !Array.isArray(parsed.examples_by_trait)
      ? (parsed.examples_by_trait as Record<string, unknown>)
      : parsed.flavor_examples &&
          typeof parsed.flavor_examples === "object" &&
          !Array.isArray(parsed.flavor_examples)
        ? (parsed.flavor_examples as Record<string, unknown>)
        : null;
  if (examplesObj) {
    for (const [key, v] of Object.entries(examplesObj)) {
      const lines = strList(v);
      if (lines.length > 0)
        examplesByTrait.push({ label: targetLabels.get(key) ?? key, lines });
    }
  }
  let payloadObj: Record<string, unknown> = {};
  try {
    const v = JSON.parse(request.payload) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v))
      payloadObj = v as Record<string, unknown>;
  } catch {
    // No markers to read.
  }
  const greeting =
    str(parsed.greeting) ||
    str(parsed.text) ||
    str(parsed.trial_text) ||
    str(parsed.greeting_text);
  const catchphrases = strList(parsed.catchphrases);
  const unreadable = [
    ...strList(parsed.unreadable_links),
    ...strList(parsed.unreadable_videos),
  ];
  const hasContent =
    !!str(parsed.summary) ||
    !!greeting ||
    speechRows.length > 0 ||
    traitList.length > 0 ||
    !!str(parsed.video_notes) ||
    catchphrases.length > 0 ||
    examplesByTrait.length > 0 ||
    unreadable.length > 0 ||
    !!str(parsed.avatar_memory) ||
    parsed.portrayal_focus_no_match === true;
  if (!hasContent)
    return (
      <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
        （表示できる内容がありませんでした）
      </p>
    );
  return (
    <div className="mt-1 space-y-2 text-sm">
      {str(parsed.summary) && (
        <div>
          <p className="font-semibold">参考リンクのまとめ</p>
          <p className="whitespace-pre-wrap break-words">{str(parsed.summary)}</p>
        </div>
      )}
      {greeting && (
        <div>
          <p className="font-semibold">
            挨拶の例
            {payloadObj.preview_replaces_manual_greeting === true && (
              <span className="ml-1 text-xs font-semibold" style={{ color: "var(--accent)" }}>
                （保存して採用すると、手で書いた挨拶の例がこの案に置き換わります）
              </span>
            )}
          </p>
          <p className="whitespace-pre-wrap break-words">{greeting}</p>
        </div>
      )}
      {speechRows.length > 0 && (
        <ul className="space-y-0.5">
          {speechRows.map((r) => (
            <li key={r.key} className="break-words">
              <span style={{ color: "var(--dim)" }}>{r.label}:</span>{" "}
              {r.value}
              {manualSpeechKeys.has(r.key) && (
                <span className="ml-1 text-xs font-semibold" style={{ color: "var(--gold)" }}>
                  （手で入力したため上書きされません）
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {catchphrases.length > 0 && (
        <p className="break-words">
          <span style={{ color: "var(--dim)" }}>特徴的な言い回しの候補:</span>{" "}
          {catchphrases.join("／")}
          {manualSpeechKeys.has("style") && (
            <span className="ml-1 text-xs font-semibold" style={{ color: "var(--gold)" }}>
              （話し方を手で入力したため反映されません）
            </span>
          )}
        </p>
      )}
      {traitList.length > 0 && (
        <div>
          <p className="font-semibold">反応・振る舞いの特徴の項目</p>
          <ul className="list-disc space-y-1 pl-5">
            {traitList.map((t, i) => {
              const label = str(t.label) || str(t.name) || "（名前なし）";
              const examples = strList(t.examples);
              const scenes = strList(t.scenes);
              return (
                <li key={`${label}-${i}`} className="break-words">
                  {label}
                  {manualFlavorLabels.has(label) && (
                    <span className="ml-1 text-xs font-semibold" style={{ color: "var(--gold)" }}>
                      （手で作った項目のため上書きされません）
                    </span>
                  )}
                  {scenes.length > 0 && (
                    <span style={{ color: "var(--dim)" }}>
                      （場面: {scenes.join("・")}）
                    </span>
                  )}
                  {examples.length > 0 && (
                    <span className="block" style={{ color: "var(--dim)" }}>
                      例文: {examples.join("／")}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {examplesByTrait.length > 0 && (
        <div>
          <p className="font-semibold">反応・振る舞いの特徴の発話例</p>
          <ul className="list-disc space-y-1 pl-5">
            {examplesByTrait.map((e) => (
              <li key={e.label} className="break-words">
                {e.label}: {e.lines.join("／")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {str(parsed.video_notes) && (
        <div>
          <p className="font-semibold">
            動画メモ
            {payloadObj.preview_replaces_manual_video_notes === true && (
              <span className="ml-1 text-xs font-semibold" style={{ color: "var(--accent)" }}>
                （保存して採用すると、手で書いた動画メモがこの案に置き換わります）
              </span>
            )}
          </p>
          <p className="whitespace-pre-wrap break-words">{str(parsed.video_notes)}</p>
        </div>
      )}
      {str(parsed.avatar_memory) && (
        <div>
          <p className="font-semibold">過去の出来事・思い出（整理後）</p>
          <p className="whitespace-pre-wrap break-words">{str(parsed.avatar_memory)}</p>
        </div>
      )}
      {unreadable.length > 0 && (
        <div>
          <p className="font-semibold" style={{ color: "var(--accent)" }}>
            読み取れなかったURL
          </p>
          <ul className="list-disc space-y-0.5 pl-5">
            {unreadable.map((u) => (
              <li key={u} className="break-all">{u}</li>
            ))}
          </ul>
        </div>
      )}
      {parsed.portrayal_focus_no_match === true && (
        <p className="font-semibold" style={{ color: "var(--accent)" }}>
          ⚠ 指定した姿・状況に合う資料がありませんでした
          {str(parsed.portrayal_focus_no_match_reason) &&
            `（${str(parsed.portrayal_focus_no_match_reason)}）`}
          。内容は資料全体から作られています。
        </p>
      )}
    </div>
  );
}

function AutoGenerationPanel({
  onRun,
  running,
  starting,
  disabled,
  notGeneratedLabels,
  failedItems,
  error,
  note,
  preview,
  previewStaleInput,
  manualSpeechKeys,
  manualFlavorLabels,
}: {
  onRun: () => void;
  running: boolean;
  starting: boolean;
  disabled?: boolean;
  notGeneratedLabels: string[];
  failedItems: { label: string; reason: string | null }[];
  error?: string;
  note: string;
  preview: AutoGenPreviewState;
  previewStaleInput: boolean;
  manualSpeechKeys: Set<string>;
  manualFlavorLabels: Set<string>;
}) {
  const previewFailed = preview.active.filter((r) => r.status === "failed");
  // 人物設定を変えた作り直しのプレビューは、採用（保存）で手書きの
  // 挨拶の例・動画メモも置き換える。置き換わる前に知らせる
  // (payload marker set by startAutoGenerationPreview).
  const replacesManual = preview.active.filter((r) => {
    if (r.adopted || r.status === "failed") return false;
    try {
      const payload = JSON.parse(r.payload) as Record<string, unknown>;
      return (
        payload.preview_replaces_manual_greeting === true ||
        payload.preview_replaces_manual_video_notes === true
      );
    } catch {
      return false;
    }
  });
  const replacesManualLabels = [
    ...(replacesManual.some((r) => {
      try {
        return (
          (JSON.parse(r.payload) as Record<string, unknown>)
            .preview_replaces_manual_greeting === true
        );
      } catch {
        return false;
      }
    })
      ? ["挨拶の例"]
      : []),
    ...(replacesManual.some((r) => {
      try {
        return (
          (JSON.parse(r.payload) as Record<string, unknown>)
            .preview_replaces_manual_video_notes === true
        );
      } catch {
        return false;
      }
    })
      ? ["動画メモ"]
      : []),
  ];
  const previewRunning = preview.running;
  const hasPreview = preview.requests.length > 0;
  return (
    <section
      aria-label="自動生成"
      className="mt-3 rounded-xl p-3"
      style={{
        border: "2px solid var(--gold)",
        background: "color-mix(in srgb, var(--gold) 8%, var(--surface))",
      }}
    >
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-label="自動生成する"
          className="inline-flex items-center justify-center gap-2 rounded-lg px-5 py-2.5 text-sm font-bold text-white disabled:opacity-60"
          style={{ background: "var(--accent)" }}
          disabled={disabled || running || starting || previewRunning}
          onClick={onRun}
        >
          {(starting || running || previewRunning) && <Spinner size={14} />}
          {starting
            ? "開始中…"
            : running || previewRunning
              ? "生成中…"
              : failedItems.length > 0 || previewFailed.length > 0
                ? "自動生成（作り直す）"
                : "自動生成"}
        </button>
        <p className="min-w-0 flex-1 text-sm">
          参考リンクのまとめ・挨拶の例・口調・反応・振る舞いの特徴・参考動画の取り込みを、必要なものだけまとめて生成し、プレビュー表示します。
          <span className="font-semibold">
            採用するには保存が必要です。
          </span>
        </p>
      </div>
      <p className="mt-1.5 text-xs" style={{ color: "var(--dim)" }}>
        {note}
      </p>
      {notGeneratedLabels.length > 0 && !running && !previewRunning && (
        <p
          className="mt-2 rounded-lg px-3 py-2 text-sm font-bold"
          style={{
            background: "color-mix(in srgb, var(--gold) 16%, var(--surface))",
            border: "1.5px solid var(--gold)",
          }}
          role="status"
        >
          ⚠ 作り直しが必要な項目があります（{notGeneratedLabels.join("・")}）。「自動生成」でプレビューを作れます。
        </p>
      )}
      {(running || previewRunning) && (
        <p className="ui-fade-in mt-2 flex items-center gap-2 text-sm font-semibold" role="status">
          <Spinner />
          生成中です。完了するとプレビューが表示されます（まだ保存されていません）。
        </p>
      )}
      {failedItems.length > 0 && !running && !hasPreview && (
        <div
          className="mt-2 rounded-lg px-3 py-2 text-sm"
          style={{
            background: "var(--surface)",
            border: "1.5px solid var(--accent)",
          }}
          role="status"
        >
          <p className="font-bold" style={{ color: "var(--accent)" }}>
            自動生成に失敗した項目があります。「自動生成」で作り直せます。
          </p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {failedItems.map((f) => (
              <li key={f.label}>
                {f.label}:{" "}
                <FailureReason
                  reason={f.reason}
                  message="生成に失敗しました。"
                />
              </li>
            ))}
          </ul>
        </div>
      )}
      {hasPreview && (
        <div
          className="ui-fade-in mt-3 rounded-lg p-3"
          style={{
            background: "var(--surface)",
            border: "2px solid var(--teal)",
          }}
          aria-label="自動生成プレビュー"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-display text-base font-bold">
              自動生成プレビュー
            </h4>
            <span
              className="rounded-full px-2 py-0.5 text-xs font-bold text-white"
              style={{ background: "var(--gold)" }}
            >
              未保存
            </span>
            <span className="min-w-0 flex-1" />
            <button
              type="button"
              aria-label="プレビューを破棄する"
              className="rounded-lg px-3 py-1.5 text-xs font-bold disabled:opacity-60"
              style={{
                border: "1.5px solid var(--border)",
                background: "var(--surface-alt)",
              }}
              disabled={preview.discarding}
              onClick={() => void preview.discard()}
            >
              {preview.discarding ? "破棄中…" : "プレビューを破棄"}
            </button>
          </div>
          <p className="mt-1 text-sm font-bold">
            採用するには保存が必要です。破棄すると、保存しても反映されません。
          </p>
          {replacesManualLabels.length > 0 && (
            <p
              className="mt-2 rounded-lg px-3 py-2 text-sm font-bold"
              style={{
                background:
                  "color-mix(in srgb, var(--accent) 10%, var(--surface))",
                border: "1.5px solid var(--accent)",
              }}
              role="alert"
            >
              ⚠ 人物設定を変更したため、保存して採用すると手で書いた
              {replacesManualLabels.join("・")}
              も新しい案に置き換わります。残したい場合はプレビューを破棄してください。
            </p>
          )}
          {previewStaleInput && (
            <p
              className="mt-2 rounded-lg px-3 py-2 text-sm font-semibold"
              style={{
                background:
                  "color-mix(in srgb, var(--gold) 16%, var(--surface))",
                border: "1.5px solid var(--gold)",
              }}
              role="status"
            >
              ⚠ 入力が変わっています。プレビューは変更前の入力で作られた内容で、このまま保存するとその内容が採用されます。作り直す場合は「自動生成」を押してください。
            </p>
          )}
          <ul className="mt-2 space-y-3">
            {preview.requests.map((r) => (
              <li
                key={r.id}
                className="rounded-lg p-2.5"
                style={{ border: "1px solid var(--border)" }}
              >
                <p className="flex flex-wrap items-center gap-2 text-sm font-bold">
                  {AUTO_GEN_KIND_LABELS[r.kind]}
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold text-white"
                    style={{
                      background: r.adopted
                        ? "var(--teal)"
                        : r.status === "completed"
                          ? "var(--teal)"
                          : r.status === "failed"
                            ? "var(--accent)"
                            : "var(--gold)",
                    }}
                  >
                    {!r.adopted &&
                      r.status !== "completed" &&
                      r.status !== "failed" && <Spinner size={11} />}
                    {r.adopted
                      ? "採用済み"
                      : r.status === "completed"
                        ? "プレビュー"
                        : r.status === "failed"
                          ? "失敗"
                          : "生成中…"}
                  </span>
                </p>
                {r.status === "completed" && (
                  <AutoGenPreviewResult
                    request={r}
                    manualSpeechKeys={manualSpeechKeys}
                    manualFlavorLabels={manualFlavorLabels}
                  />
                )}
                {r.status === "failed" && !r.adopted && (
                  <p className="mt-1 text-sm" style={{ color: "var(--accent)" }}>
                    <FailureReason
                      reason={r.reason}
                      message="生成に失敗しました。"
                    />
                    保存してもこの項目は採用されません。「自動生成」で作り直せます。
                  </p>
                )}
                {(r.status === "pending" || r.status === "processing") && (
                  <p className="mt-1 flex items-center gap-2 text-sm" style={{ color: "var(--dim)" }}>
                    <Spinner size={14} />
                    生成中です。完了前に保存してもこの項目は採用されません。完了後にもう一度保存すると採用されます。
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(error || preview.error) && (
        <p className="mt-2 text-sm font-semibold" style={{ color: "var(--accent)" }} role="alert">
          {error || preview.error}
        </p>
      )}
    </section>
  );
}

function AvatarTile({
  profile,
  size,
}: {
  profile: Profile;
  size: number;
}) {
  const src = primaryThumbSrc(profile);
  const color = profile.theme_color || DEFAULT_THEME_COLOR;
  if (src) {
    return (
      <img
        src={src}
        alt={`${profile.name}の画像`}
        loading="lazy"
        decoding="async"
        className="shrink-0 rounded-xl object-cover"
        style={{ width: size, height: size, border: `2px solid ${color}` }}
      />
    );
  }
  return (
    <div
      aria-label={`${profile.name}の画像は未設定`}
      className="font-display flex shrink-0 flex-col items-center justify-center rounded-xl"
      style={{
        width: size,
        height: size,
        background: `color-mix(in srgb, ${color} 10%, var(--surface-alt))`,
        border: `2px solid ${color}`,
        color: "var(--accent)",
        fontSize: size * 0.36,
        lineHeight: 1.1,
      }}
    >
      <span>{profile.name.slice(0, 1) || "?"}</span>
      {size >= 64 && (
        <span
          className="mt-0.5 px-1 text-center"
          style={{ fontSize: 10, color: "var(--dim)", fontFamily: "inherit" }}
        >
          画像未設定
        </span>
      )}
    </div>
  );
}

// CR-10: list-card image — like the focus view, the WHOLE image fits
// inside a fixed-size frame (object-contain over a blurred copy of
// itself); nothing is cropped. The frame is tinted/bordered with the
// profile's theme color. The no-image placeholder occupies exactly the
// same frame so card sizes never depend on the image.
function CardAvatarImage({
  profile,
  size,
}: {
  profile: Profile;
  size: number;
}) {
  const src = primaryThumbSrc(profile);
  const color = profile.theme_color || DEFAULT_THEME_COLOR;
  if (src) {
    return (
      <div
        className="relative shrink-0 overflow-hidden rounded-xl"
        style={{
          width: size,
          height: size,
          background: `color-mix(in srgb, ${color} 12%, var(--surface-alt))`,
          border: `1.5px solid ${color}`,
        }}
      >
        <FramedImage
          src={src}
          alt={`${profile.name}の画像`}
          blurClass="blur-lg"
        />
      </div>
    );
  }
  return (
    <div
      aria-label={`${profile.name}の画像は未設定`}
      className="font-display flex shrink-0 flex-col items-center justify-center rounded-xl"
      style={{
        width: size,
        height: size,
        background: `color-mix(in srgb, ${color} 10%, var(--surface-alt))`,
        border: `1.5px solid ${color}`,
        color: "var(--accent)",
        fontSize: size * 0.36,
        lineHeight: 1.1,
      }}
    >
      <span>{profile.name.slice(0, 1) || "?"}</span>
      <span
        className="mt-0.5 px-1 text-center"
        style={{ fontSize: 10, color: "var(--dim)", fontFamily: "inherit" }}
      >
        画像未設定
      </span>
    </div>
  );
}

// Copy helper with fallbacks. The artifact runs in a sandboxed iframe
// inside the Muse shell, where the async Clipboard API is commonly denied
// by the iframe permissions policy (NotAllowedError) even from a user
// gesture — a clipboard-only implementation silently copies nothing there.
// Order: (1) navigator.clipboard.writeText, (2) select the visible
// read-only textarea + document.execCommand("copy"), (3) leave the text
// selected and tell the user to copy it manually (long-press / Ctrl+C).
async function copyPhraseText(
  text: string,
  textEl: HTMLTextAreaElement | null,
): Promise<"copied" | "manual"> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return "copied";
    } catch {
      // fall through to the execCommand fallback
    }
  }
  if (textEl) {
    try {
      textEl.focus();
      textEl.select();
      textEl.setSelectionRange(0, text.length);
      if (document.execCommand("copy")) return "copied";
    } catch {
      // fall through to manual selection
    }
    // Keep the phrase selected so a manual copy is one gesture away.
    try {
      textEl.focus();
      textEl.select();
      textEl.setSelectionRange(0, text.length);
    } catch {
      // selection is best-effort only
    }
  }
  return "manual";
}

// 今のアバターを取り込む canned phrase: the Space cannot read the
// live avatar, so pasting this into chat is how the current avatar
// gets registered as a profile (and switching to it makes it active).
const IMPORT_CURRENT_AVATAR_PHRASE =
  "アバター総合管理で現在のアバターの取り込みリクエストを作成しました。チャットで現在のアバターをプロファイルとして取り込んでください。";

// CR-04: canned-phrase box. Pasting the phrase into chat is the formal
// trigger for switch / apply requests (no polling). Shown right after a
// request is created and, while the request stays open, on the detail
// screen and in the list's pending panels so it can be re-copied later.
function PhraseBox({
  phrase,
  kind = "switch",
}: {
  phrase: string;
  // "import" is the 今のアバターを取り込む request phrase shown from
  // the list screen; the chat side does the actual import. Image
  // generation needs no phrase anymore (it runs in-app, preview ->
  // adopt), so there is no image phrase kind.
  kind?: "switch" | "apply" | "import";
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">(
    "idle",
  );
  const textRef = useRef<HTMLTextAreaElement | null>(null);

  // A new phrase (or a remount for another request) starts un-copied.
  useEffect(() => {
    setCopyState("idle");
  }, [phrase]);

  // "コピーしました" is transient feedback; return to the plain label.
  useEffect(() => {
    if (copyState !== "copied") return;
    const t = setTimeout(() => setCopyState("idle"), 3000);
    return () => clearTimeout(t);
  }, [copyState]);

  return (
    <div
      className="ui-fade-in mt-2 rounded-lg p-3"
      style={{ background: "var(--surface-alt)", border: "1.5px solid var(--gold)" }}
    >
      <p className="text-sm font-semibold">
        {kind === "import"
          ? "この文をチャットに貼ると、今のアバターが登録されます。"
          : kind === "apply"
              ? "この文をチャットに貼って送信すると、今のアバターに反映されます。"
              : "この文をチャットに貼って送信すると、切り替わります。"}
      </p>
      <textarea
        ref={textRef}
        aria-label="チャットに貼る文"
        readOnly
        value={phrase}
        rows={3}
        onFocus={(e) => e.currentTarget.select()}
        className="mt-1 w-full resize-none rounded-md p-2 text-sm"
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          color: "var(--text)",
        }}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label="文をコピー"
          className="rounded-lg px-3 py-1.5 text-sm font-semibold text-white"
          style={{ background: "var(--accent)" }}
          onClick={async () => {
            setCopyState(await copyPhraseText(phrase, textRef.current));
          }}
        >
          {copyState === "copied" ? "コピーしました" : "文をコピー"}
        </button>
        {copyState === "copied" && (
          <span className="text-xs font-semibold" style={{ color: "var(--teal)" }}>
            ✓ コピーできました。チャットに貼って送信してください
          </span>
        )}
      </div>
      {copyState === "manual" && (
        <p className="mt-2 text-xs font-semibold" style={{ color: "var(--accent)" }}>
          自動でコピーできませんでした。選択中の文をコピー（スマホは長押し、PCは Ctrl+C / ⌘+C）して、チャットに貼ってください。
        </p>
      )}
    </div>
  );
}

function SwitchStatusPanel({
  requests,
  onRequestDeleted,
}: {
  requests: SwitchRequest[];
  onRequestDeleted?: (r: SwitchRequest) => void;
}) {
  if (requests.length === 0) return null;
  const isOpen = (r: SwitchRequest) =>
    r.status === "pending" || r.status === "processing";
  const openCount = requests.filter(isOpen).length;
  // Open requests first: the panel also carries recent history, and a
  // pending switch must not sit buried under completed ones. The
  // heading count is the open count (history included in the list
  // below is labelled as such), so 「切替待ち 6件」 never overstates
  // how many switches are actually waiting.
  const ordered = [
    ...requests.filter(isOpen),
    ...requests.filter((r) => !isOpen(r)),
  ];
  return (
    <CollapsiblePanel
      title={
        openCount > 0
          ? `切替待ち（履歴を含む全${requests.length}件）`
          : "切り替えの履歴"
      }
      count={openCount > 0 ? openCount : requests.length}
      ariaLabel="切り替えの状態"
      defaultOpen={openCount > 0}
    >
      <ul className="mt-2 space-y-2">
        {ordered.map((r) => (
          <li
            key={r.id}
            className="rounded-xl p-3"
            style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">{r.profile_name}</span>
              <StatusChip status={r.status} />
              <span className="text-xs" style={{ color: "var(--dim)" }}>
                {fmtDate(r.created_at)}
              </span>
              {canDeleteRequest(r.status) && (
                <span className="ml-auto">
                  <RequestDeleteButton
                    ariaSubject={`「${r.profile_name}」への切り替え`}
                    deleteFn={async () =>
                      await api.deleteSwitchRequest({ request_id: r.id })
                    }
                    onDeleted={() => onRequestDeleted?.(r)}
                  />
                </span>
              )}
            </div>
            {r.status === "failed" && (
              <p className="mt-1 text-sm" style={{ color: "var(--accent)" }}>
                <FailureReason
                  reason={r.reason}
                  message="切り替えに失敗しました。一覧のカードからもう一度切り替えてください。"
                />
              </p>
            )}
            {(r.status === "pending" || r.status === "processing") && (
              <PhraseBox phrase={r.phrase} />
            )}
          </li>
        ))}
      </ul>
    </CollapsiblePanel>
  );
}

// ---------------------------------------------------------------------------
// Shared profile form (create wizard + edit)
// ---------------------------------------------------------------------------

// CR-06: per-field origin badge for the structured speech fields.
// "auto" = generated from the background links/name by the chat side;
// "manual" = typed/corrected by the user (wins over auto generation).
function SpeechSourceBadge({
  source,
  hasValue,
}: {
  source: SpeechSource;
  hasValue: boolean;
}) {
  if (!hasValue) {
    return (
      <span
        className="inline-block rounded-full px-2 py-0.5 text-xs font-semibold"
        style={{ border: "1px solid var(--border)", color: "var(--dim)" }}
      >
        未設定
      </span>
    );
  }
  const isManual = source !== "auto";
  return (
    <span
      className="inline-block rounded-full px-2 py-0.5 text-xs font-bold text-white"
      style={{ background: isManual ? "var(--gold)" : "var(--teal)" }}
    >
      {isManual ? "手で入力" : "自動生成"}
    </span>
  );
}

// CR-12: badge shown on a trait whose examples will be auto-generated:
// 「例文を自動生成」 is on but no example line is stored yet. The
// 「自動生成」 button queues a flavor_examples request for it; the
// badge clears once examples are written back (or typed by hand).
export function AutoExamplesPendingBadge() {
  return (
    <span
      className="inline-block rounded-full px-2 py-0.5 text-xs font-bold text-white"
      style={{ background: "var(--gold)" }}
    >
      例文は未作成
    </span>
  );
}

export function traitNeedsAutoExamples(t: FlavorTrait): boolean {
  return (
    (t.auto_examples ?? false) &&
    !t.examples.some((e) => e.trim())
  );
}

// CR-08: flavor trait list editor. Every edit the user makes here flips
// the trait's source to "manual" (manual traits are never overwritten by
// generation write-backs). Auto traits keep their 自動生成 badge until
// touched.
// CR-14: each trait also has a per-trait frequency control — a slider
// 0-5 when individually set, or "全体に従う" (frequency null).
function FlavorTraitsEditor({
  traits,
  onChange,
  globalLevel = 3,
}: {
  traits: FlavorTrait[];
  onChange: (t: FlavorTrait[]) => void;
  globalLevel?: number;
}) {
  const inputCls = "w-full rounded-lg px-3 py-2 text-sm";
  const inputStyle = { background: "var(--surface)", border: "1px solid var(--border)" };
  const update = (idx: number, patch: Partial<FlavorTrait>) => {
    onChange(
      traits.map((t, i) =>
        i === idx ? { ...t, ...patch, source: "manual" as const } : t,
      ),
    );
  };
  return (
    <div className="space-y-3">
      {traits.length === 0 && (
        <p className="text-sm" style={{ color: "var(--dim)" }}>
          まだ項目がありません。「自動生成」で作るか、下のボタンから追加できます。
        </p>
      )}
      {traits.map((t, idx) => {
        const effFreq = effectiveFlavorFrequency(t, globalLevel);
        const freqDiffers = flavorFrequencyIsCustom(t, globalLevel);
        return (
        <div
          key={t.id || idx}
          className="rounded-lg p-3 space-y-2"
          style={{
            border: freqDiffers ? "2px solid var(--gold)" : "1px solid var(--border)",
            background: freqDiffers ? "color-mix(in srgb, var(--gold) 6%, var(--surface))" : "var(--surface)",
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex min-h-9 items-center gap-2 text-sm font-semibold">
              <input
                type="checkbox"
                className="h-5 w-5"
                checked={t.enabled}
                aria-label={`反応・振る舞いの特徴の項目「${t.label || "名前未設定"}」を有効にする`}
                onChange={(e) => update(idx, { enabled: e.target.checked })}
              />
              有効
            </label>
            <SpeechSourceBadge source={t.source} hasValue={!!t.label.trim() || t.examples.length > 0} />
            {traitNeedsAutoExamples(t) && <AutoExamplesPendingBadge />}
            <span className="flex-1" />
            <button
              type="button"
              aria-label={`反応・振る舞いの特徴の項目「${t.label || "名前未設定"}」を削除`}
              className="rounded-lg px-2.5 py-1 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
              style={{ border: "1.5px solid var(--accent)", color: "var(--accent)", background: "var(--surface)" }}
              onClick={() => onChange(traits.filter((_, i) => i !== idx))}
            >
              削除
            </button>
          </div>
          <div>
            <label htmlFor={`ft-label-${idx}`} className="text-sm font-semibold">項目名</label>
            <input
              id={`ft-label-${idx}`}
              className={inputCls}
              style={inputStyle}
              value={t.label}
              maxLength={200}
              placeholder="例: 相手を褒める／得意分野で饒舌になる"
              onChange={(e) => update(idx, { label: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`ft-examples-${idx}`} className="text-sm font-semibold">例文（1行に1つ、複数可）</label>
            <textarea
              id={`ft-examples-${idx}`}
              className={inputCls}
              style={inputStyle}
              rows={2}
              value={t.examples.join("\n")}
              placeholder={"例: よく頑張ったね"}
              onChange={(e) => update(idx, { examples: e.target.value.split("\n") })}
            />
          </div>
          <div>
            <label className="flex min-h-9 items-center gap-2 text-sm font-semibold">
              <input
                type="checkbox"
                className="h-5 w-5"
                checked={t.auto_examples ?? false}
                aria-label={`反応・振る舞いの特徴の項目「${t.label || "名前未設定"}」の例文を自動で作る`}
                onChange={(e) => update(idx, { auto_examples: e.target.checked })}
              />
              例文を自動で作る
            </label>
            <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
              例文が空の項目は「自動生成」で作れます。手で入れた例文は上書きされません。
            </p>
          </div>
          <div className="rounded-lg p-2" style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold">この項目の頻度</span>
              <span className="text-xs font-semibold" style={{ color: freqDiffers ? "var(--gold)" : "var(--dim)" }}>
                現在の頻度 {effFreq}/5 — {FLAVOR_LEVEL_DESCRIPTIONS[effFreq] ?? ""}
                {t.frequency == null ? "（全体に従う）" : freqDiffers ? "（全体と異なる）" : "（個別）"}
              </span>
            </div>
            {t.frequency == null ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="text-sm" style={{ color: "var(--dim)" }}>全体の頻度に従います。全体の設定を変えると、この項目も変わります。</span>
                <button
                  type="button"
                  aria-label={`反応・振る舞いの特徴の項目「${t.label || "名前未設定"}」の頻度を個別に設定する`}
                  className="rounded-lg px-3 py-1.5 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                  style={{ border: "1.5px solid var(--border)", background: "var(--surface)" }}
                  onClick={() => update(idx, { frequency: globalLevel })}
                >
                  個別に設定する
                </button>
              </div>
            ) : (
              <div className="mt-2">
                <label className="flex items-center justify-between text-sm font-semibold">
                  <span>個別の頻度</span>
                  <span aria-hidden="true">{"●".repeat(t.frequency)}{"○".repeat(5 - t.frequency)} {t.frequency}/5</span>
                </label>
                <input
                  type="range"
                  min={0}
                  max={5}
                  step={1}
                  value={t.frequency}
                  aria-label={`反応・振る舞いの特徴の項目「${t.label || "名前未設定"}」の頻度（0から5）`}
                  className="w-full"
                  onChange={(e) => update(idx, { frequency: Number(e.target.value) })}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs" style={{ color: "var(--dim)" }}>0: この項目は出さない ／ 3: 節目に自然に ／ 5: 頻繁に</span>
                  <button
                    type="button"
                    aria-label={`反応・振る舞いの特徴の項目「${t.label || "名前未設定"}」の頻度を全体に従うに戻す`}
                    className="rounded-lg px-3 py-1.5 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                    style={{ border: "1.5px solid var(--teal)", color: "var(--teal)", background: "var(--surface)" }}
                    onClick={() => update(idx, { frequency: null })}
                  >
                    全体に従うに戻す
                  </button>
                </div>
              </div>
            )}
          </div>
          <div>
            <span className="text-sm font-semibold">出る場面</span>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {FLAVOR_SCENE_PRESETS.map((scene) => {
                const active = t.scenes.includes(scene);
                return (
                  <button
                    key={scene}
                    type="button"
                    aria-label={`出る場面「${scene}」を${active ? "外す" : "加える"}`}
                    aria-pressed={active}
                    className="rounded-full px-2.5 py-1 text-xs font-semibold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                    style={{
                      border: "1.5px solid var(--border)",
                      background: active ? "var(--accent)" : "var(--surface)",
                      color: active ? "var(--accent-ink)" : "var(--text)",
                    }}
                    onClick={() =>
                      update(idx, {
                        scenes: active
                          ? t.scenes.filter((s) => s !== scene)
                          : [...t.scenes, scene],
                      })
                    }
                  >
                    {scene}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        );
      })}
      <button
        type="button"
        aria-label="反応・振る舞いの特徴の項目を追加"
        className="rounded-lg px-3 py-2 text-sm font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
        style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }}
        onClick={() =>
          onChange([
            ...traits,
            {
              id: newFlavorTraitId(),
              label: "",
              examples: [],
              scenes: [],
              enabled: true,
              source: "manual",
              // CR-12: hand-added traits default to auto_examples off;
              // the user opts in per trait with the checkbox.
              auto_examples: false,
              // CR-14: hand-added traits follow the global level by default.
              frequency: null,
            },
          ])
        }
      >
        ＋ 反応・振る舞いの特徴の項目を追加
      </button>
    </div>
  );
}

function ElementsEditor({
  elements,
  onChange,
  disabled = false,
}: {
  elements: Elements;
  onChange: (e: Elements) => void;
  // 画像URL指定中は外見の特徴を使えない（相互排他）。
  disabled?: boolean;
}) {
  // Only filled items (plus ones the user explicitly added) are expanded;
  // the rest stay behind 「＋項目を追加」 chips so the editor stays short.
  // The 背景 item is fixed to white and never shown, but its stored
  // value is carried through untouched in `elements`.
  const [added, setAdded] = useState<Set<string>>(new Set());
  const defs = ELEMENT_DEFS.filter(({ key }) => key !== "背景");
  // 画風 is always shown first (preset chips + free input) and 自由記述
  // (multi-line free text for features no fixed item covers) always
  // last, after the 「＋項目を追加」 chips; every other item keeps the
  // add-on-demand behaviour in between.
  const styleDef = defs.find(({ key }) => key === "画風");
  const freeDef = defs.find(({ key }) => key === "自由記述");
  const restDefs = defs.filter(
    ({ key }) => key !== "画風" && key !== "自由記述",
  );
  const isVisible = (key: ElementKey) =>
    (elements[key] ?? "").trim().length > 0 || added.has(key);
  const visibleRest = restDefs.filter(({ key }) => isVisible(key));
  const visible = [...(styleDef ? [styleDef] : []), ...visibleRest];
  const hidden = restDefs.filter(({ key }) => !isVisible(key));
  const update = (key: ElementKey, value: string) => {
    setAdded((prev) => new Set(prev).add(key));
    onChange({ ...elements, [key]: value });
  };
  const renderDef = ({ key, label = key, presets }: (typeof defs)[number]) => {
        const value = elements[key] ?? "";
        if (key === "自由記述") {
          return (
            <div key={key}>
              <label htmlFor={`el-${key}`} className="text-sm font-semibold">
                その他の特徴
              </label>
              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                上の項目にない特徴を書けます。画像の生成に使われます。
              </p>
              <textarea
                id={`el-${key}`}
                aria-label="その他の特徴"
                className="mt-1.5 w-full rounded-lg px-3 py-2 text-sm"
                style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
                rows={3}
                value={value}
                disabled={disabled}
                maxLength={1000}
                placeholder="例: 背中に白い天使の翼、左手首に黒いシュシュ"
                onChange={(e) => update(key, e.target.value)}
              />
            </div>
          );
        }
        return (
          <div key={key}>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={`el-${key}`} className="text-sm font-semibold">
                {label}
              </label>
              {key !== "画風" && !value.trim() && (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`${label}の項目を閉じる`}
                  className="rounded-full px-2 py-0.5 text-xs font-semibold"
                  style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
                  onClick={() =>
                    setAdded((prev) => {
                      const next = new Set(prev);
                      next.delete(key);
                      return next;
                    })
                  }
                >
                  閉じる
                </button>
              )}
            </div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={disabled}
                  aria-label={`${label}を「${preset}」にする`}
                  aria-pressed={value === preset}
                  className="rounded-full px-2.5 py-1 text-xs"
                  style={{
                    border: "1px solid var(--border)",
                    background: value === preset ? "var(--accent)" : "var(--surface)",
                    color: value === preset ? "var(--accent-ink)" : "var(--text)",
                  }}
                  onClick={() => update(key, preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
            <input
              id={`el-${key}`}
              aria-label={`${label}（自由入力）`}
              className="mt-1.5 w-full rounded-lg px-3 py-2 text-sm"
              style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
              value={value}
              disabled={disabled}
              placeholder="候補から選ぶか、自由に入力"
              onChange={(e) => update(key, e.target.value)}
            />
          </div>
        );
  };
  return (
    <div className={`space-y-4 ${disabled ? "opacity-50" : ""}`}>
      {visibleRest.length === 0 && (
        <p className="text-sm" style={{ color: "var(--dim)" }}>
          画風以外は、指定したい項目だけ追加できます。
        </p>
      )}
      {visible.map(renderDef)}
      {hidden.length > 0 && (
        <div>
          <p className="text-sm font-semibold">＋項目を追加</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {hidden.map(({ key, label = key }) => (
              <button
                key={key}
                type="button"
                disabled={disabled}
                aria-label={`${label}の項目を追加`}
                className="rounded-full px-2.5 py-1 text-xs font-semibold shadow-sm transition hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed"
                style={{ border: "1.5px dashed var(--border)", background: "var(--surface-alt)" }}
                onClick={() => setAdded((prev) => new Set(prev).add(key))}
              >
                ＋ {label}
              </button>
            ))}
          </div>
        </div>
      )}
      {freeDef && renderDef(freeDef)}
    </div>
  );
}

function UploadIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d="M12 16V4" />
      <path d="m6 10 6-6 6 6" />
      <path d="M4 20h16" />
    </svg>
  );
}

export const uploadButtonClass =
  "inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-bold shadow-sm transition hover:opacity-90 hover:shadow active:scale-[0.98] active:opacity-80 focus-visible:outline-2";

// Form sections (4区分): 1 キャラクター設定（手動入力・デフォルトで
// 展開、畳める） 2 口調・特徴（自動入力・畳む） 3 参考資料（任意・畳む）
// 4 オプション（畳む）. The role name is the heading; 手動/自動 is a small
// supplement on the right. Manual input reads as the main path: the
// 人物設定 text starts visible, and URL fields live folded away in 参考資料.
// Folding only hides the fields — values live in form state, so collapsing
// never loses input or affects saving.

function ProfileFormFields({
  form,
  setForm,
  showOptional,
  onToggleOptional,
  hasImage = false,
  backgroundRegenNote = false,
  appearanceSlot,
  categorySlot,
  relationsSlot,
  optionsSlot,
  imageUrl,
  onImageUrlChange,
  editImageUrlInput,
  uploadSelected = false,
  imageTab,
  onImageTabChange,
  elementsNote,
  elementsChanged = false,
  elementsChangedNote,
  elementsSlot,
  afterCharacterSlot,
}: {
  form: FormState;
  setForm: (f: FormState) => void;
  showOptional?: boolean;
  onToggleOptional?: () => void;
  hasImage?: boolean;
  // CR-32: edit form only — under the 人物設定 text field, note that
  // a changed text is re-created into the auto-input fields by the
  // 「自動生成」 button (saving alone does not regenerate).
  backgroundRegenNote?: boolean;
  // Caller-owned blocks placed inside the sections: the image base UI
  // （見た目, section 1), the category picker (section 1), and extra
  // option items such as the chara-chat sync toggle (section 4).
  appearanceSlot?: ReactNode;
  categorySlot?: ReactNode;
  // 他キャラとの関係の編集UI（編集画面のみが渡す）。人物設定の
  // 直下、折りたたみの中に置く。
  relationsSlot?: ReactNode;
  optionsSlot?: ReactNode;
  // 画像URL指定は参考資料セクションに置く（作成画面のみが渡す。編集画面
  // では画像の追加・差し替えは詳細画面側の既存UIが担うため渡さない）。
  // 相互排他: 画像URL入力中はアップロード／外見の特徴の両タブと入力を
  // 非活性にし、アップロード選択中または外見の特徴入力中は画像URL欄を
  // 非活性にする。排他判定はタブの選択ではなく実際に値があるかで行う。
  imageUrl?: string;
  onImageUrlChange?: (v: string) => void;
  // 編集画面の「画像を追加（URL）」欄の入力値（詳細画面側の既存UIが担う
  // ため、参考資料セクションには欄を出さない）。編集画面ではアップロード
  // 追加は常に許可し、外見の特徴とURL追加だけを競合させない: URL入力中は
  // 外見の特徴の入力を非活性にする（タブ自体は切り替えられる）。逆向き
  // （外見の特徴入力中はURL追加を非活性）は詳細画面側で判定する。
  editImageUrlInput?: string;
  uploadSelected?: boolean;
  // 画像指定は「アップロード」「外見の特徴」のタブで選ぶ。作成画面は
  // 保存時の画像モードと連動させるため controlled で渡し、編集画面は
  // 未設定（内部状態）。初期選択は、外見の特徴に値があり画像が無い場合
  // のみ「外見の特徴」、それ以外は「アップロード」。タブを切り替えても
  // 入力済みの値（選択ファイル・要素入力）は保持される。
  imageTab?: "upload" | "elements";
  onImageTabChange?: (tab: "upload" | "elements") => void;
  // 外見の特徴タブの補足（作成画面のみ）。
  elementsNote?: string;
  // 外見の特徴が保存済みの内容と違う／代表画像とずれているとき、
  // 外見の特徴の直上に「保存／切替申請では画像は変わらない」警告を
  // 出す（未保存表示とは別枠）。文言は呼び出し側が渡す。
  elementsChanged?: boolean;
  elementsChangedNote?: string;
  // 「画像を生成」パネル（外見の特徴の直下）。生成のトリガーはこの
  // ボタンだけなので、作成・編集とも外見の特徴付近に置く。
  elementsSlot?: ReactNode;
  // キャラクター設定セクションの直下（口調・特徴の直前）に置く
  // ブロック。作成・編集両画面の「自動生成」パネル用。
  afterCharacterSlot?: ReactNode;
}) {
  const [internalShowOptional, setInternalShowOptional] = useState(false);
  const [characterOpen, setCharacterOpen] = useState(true);
  const [toneOpen, setToneOpen] = useState(false);
  const [refsOpen, setRefsOpen] = useState(false);
  const effectiveShowOptional = showOptional !== undefined ? showOptional : internalShowOptional;
  const toggleOptional = onToggleOptional ?? (() => setInternalShowOptional(!internalShowOptional));
  const set = (patch: Partial<FormState>) => setForm({ ...form, ...patch });
  const inputCls = "w-full rounded-lg px-3 py-2 text-sm";
  const inputStyle = { background: "var(--surface)", border: "1px solid var(--border)" };
  const filledElementCount = filledElementCountOf(form.elements);
  const elementsFilled = filledElementCount > 0;
  const [internalImageTab, setInternalImageTab] = useState<"upload" | "elements">(
    elementsFilled && !hasImage ? "elements" : "upload",
  );
  const activeImageTab = imageTab ?? internalImageTab;
  const selectImageTab = (tab: "upload" | "elements") => {
    setInternalImageTab(tab);
    onImageTabChange?.(tab);
  };
  const imageUrlSpecified = (imageUrl ?? "").trim().length > 0;
  const editImageUrlSpecified = (editImageUrlInput ?? "").trim().length > 0;
  // 編集画面で外見の特徴とURL入力の両方に値がある状態（未保存の要素クリア後に
  // アップロードして保存済み要素が戻る等）では、どちらも消せなくならない
  // よう外見の特徴は活性のままにする。URL追加ボタン側は詳細画面で止める。
  const editElementsDisabled = editImageUrlSpecified && !elementsFilled;
  const elementsDisabled = imageUrlSpecified || editElementsDisabled;
  // Edit screen: image add/replace lives in the detail screen's own
  // 「アバター画像」 block (upload always allowed), so there is no upload
  // tab here — only the elements editor is shown.
  const isEditAppearance = editImageUrlInput !== undefined;
  const imageUrlDisabled = uploadSelected || elementsFilled;
  const elementsDescription = imageUrlSpecified
    ? "画像URLを指定しているため使えません。"
    : editElementsDisabled
      ? "URLで画像を追加しようとしているため使えません。どちらか一方だけ使えます。"
      : (elementsNote ??
        "下の「画像を生成」で、この指定から新しい画像を作れます。保存だけでは画像は変わりません。");
  const refCount =
    form.bgLinks.filter((l) => l.trim()).length +
    form.bgVideoUrls.filter((l) => l.trim()).length +
    (imageUrlSpecified ? 1 : 0);
  return (
    <div className="space-y-6">
      {/* 1. キャラクター設定（手動入力・デフォルトで展開、畳める） */}
      <section
        aria-label="キャラクター設定"
        className="rounded-xl p-3"
        style={{ border: "2px solid var(--teal)", background: "var(--surface)" }}
      >
        <button
          type="button"
          aria-label={characterOpen ? "キャラクター設定を隠す" : "キャラクター設定を表示"}
          aria-expanded={characterOpen}
          className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-left"
          onClick={() => setCharacterOpen(!characterOpen)}
        >
          <span className="font-display text-lg font-bold">キャラクター設定</span>
          <span className="text-xs font-semibold" style={{ color: "var(--dim)" }}>手で入力</span>
          <span aria-hidden="true" className="ml-auto text-sm" style={{ color: "var(--dim)" }}>
            {characterOpen ? "▲" : "▼"}
          </span>
        </button>
        {characterOpen && (
        <div className="mt-3 space-y-4">
        <div>
          <label htmlFor="f-name" className="text-sm font-semibold">名前（必須）</label>
          <input id="f-name" className={inputCls} style={inputStyle} value={form.name} maxLength={100} onChange={(e) => set({ name: e.target.value })} />
        </div>
        <div>
          <label htmlFor="f-summary" className="text-sm font-semibold">人物概要</label>
          <input id="f-summary" className={inputCls} style={inputStyle} value={form.summary} maxLength={300} placeholder="例: 明るく世話好きな鍛冶屋の娘" onChange={(e) => set({ summary: e.target.value })} />
        </div>
        <div>
          <label htmlFor="f-bg" className="text-sm font-semibold">人物設定</label>
          <textarea id="f-bg" className={inputCls} style={inputStyle} rows={5} value={form.bgText} placeholder="性格・経歴・話し方など、キャラクターの設定を書いてください" onChange={(e) => set({ bgText: e.target.value })} />
          {backgroundRegenNote && (
            <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>人物設定を変えたら、「自動生成」で口調・挨拶の例・反応・振る舞いの特徴を作り直せます（保存だけでは作り直されません）。</p>
          )}
        </div>
        {/* 他キャラとの関係（手動入力）: 人物設定の直下に置くが、
            アバター管理側では重要度が低いので折りたたみに入れて
            初期状態は閉じておく。展開すれば従来通り編集できる。 */}
        {relationsSlot && (
          <details
            id="relations-editor-section"
            className="scroll-mt-4 rounded-xl p-3"
            style={{ border: "1.5px solid var(--teal)", background: "var(--surface)" }}
          >
            <summary
              aria-label="他キャラとの関係を展開する"
              className="flex cursor-pointer flex-wrap items-baseline gap-x-2"
            >
              <span className="font-display text-base font-bold">他キャラとの関係</span>
              <span className="text-xs font-semibold" style={{ color: "var(--dim)" }}>
                手動入力
              </span>
              {form.characterRelations.length > 0 && (
                <span className="text-xs font-semibold" style={{ color: "var(--dim)" }}>
                  {form.characterRelations.length}件
                </span>
              )}
            </summary>
            <div className="mt-3">{relationsSlot}</div>
          </details>
        )}
        <div>
          <label htmlFor="f-user-relationship" className="text-sm font-semibold">私との関係（任意）</label>
          <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>このキャラクターから見た、あなたとの関係です。空欄なら人物設定から決まります。</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {USER_RELATIONSHIP_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-label={`私との関係を「${preset}」にする`}
                aria-pressed={form.userRelationship.trim() === preset}
                className="rounded-full px-2.5 py-1 text-xs font-semibold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                style={{
                  border: "1.5px solid var(--border)",
                  background: form.userRelationship.trim() === preset ? "var(--accent)" : "var(--surface)",
                  color: form.userRelationship.trim() === preset ? "var(--accent-ink)" : "var(--text)",
                }}
                onClick={() => set({ userRelationship: preset })}
              >
                {preset}
              </button>
            ))}
          </div>
          <textarea id="f-user-relationship" className={`${inputCls} mt-1.5`} style={inputStyle} rows={3} value={form.userRelationship} maxLength={2000} placeholder="例: 幼なじみで、対等に接する関係" onChange={(e) => set({ userRelationship: e.target.value })} />
        </div>
        <div>
          <label htmlFor="f-portrayal-focus" className="text-sm font-semibold">演じる時期・状況（任意）</label>
          <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>指定すると、その姿・状況に合う設定を中心に作ります。合う設定がなければ全体から作ります。</p>
          <textarea id="f-portrayal-focus" className={`${inputCls} mt-1.5`} style={inputStyle} rows={2} value={form.portrayalFocus} maxLength={2000} placeholder="例: 中学生の時のみ／闇落ちした状態／もしも〜だったら、など" onChange={(e) => set({ portrayalFocus: e.target.value })} />
        </div>
        {categorySlot}
        <div className="space-y-3">
          <p className="font-display text-base font-bold">見た目</p>
          {!isEditAppearance && (
          <div>
            <div role="tablist" aria-label="画像の決め方" className="flex gap-1 rounded-lg p-1" style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}>
              {(
                [
                  { tab: "upload" as const, label: "アップロード", badge: uploadSelected ? "選択済み" : null },
                  { tab: "elements" as const, label: "外見の特徴", badge: elementsFilled ? `入力済み（${filledElementCount}項目）` : null },
                ]
              ).map(({ tab, label, badge }) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-label={label}
                  aria-selected={activeImageTab === tab}
                  disabled={imageUrlSpecified}
                  className="flex min-h-9 flex-1 flex-wrap items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-bold transition disabled:cursor-not-allowed disabled:opacity-50"
                  style={{
                    background: activeImageTab === tab ? "var(--accent)" : "transparent",
                    color: activeImageTab === tab ? "var(--accent-ink)" : "var(--text)",
                  }}
                  onClick={() => selectImageTab(tab)}
                >
                  {label}
                  {badge && (
                    <span className="rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: "var(--teal)" }}>
                      {badge}
                    </span>
                  )}
                </button>
              ))}
            </div>
            {imageUrlSpecified && (
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                画像URLを指定しているため使えません。
              </p>
            )}
          </div>
          )}
          {!isEditAppearance && activeImageTab === "upload" ? (
            appearanceSlot ?? (
              <p className="text-sm" style={{ color: "var(--dim)" }}>
                画像の追加・差し替えは、上の「アバター画像」から行えます。
              </p>
            )
          ) : (
            <fieldset className="space-y-3">
              <legend className="text-sm font-semibold">外見の特徴</legend>
              <p className="text-xs" style={{ color: "var(--dim)" }}>
                {elementsDescription}
              </p>
              {elementsChanged && <ElementsChangedNote text={elementsChangedNote} />}
              <ElementsEditor elements={form.elements} disabled={elementsDisabled} onChange={(elements) => set({ elements })} />
              {elementsSlot}
            </fieldset>
          )}
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">カードの色</legend>
            <p className="text-xs" style={{ color: "var(--dim)" }}>
              代表画像や外見の特徴から自動で決まります。手で変えた色は上書きされません。
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <span
                aria-hidden="true"
                className="h-11 w-11 shrink-0 rounded-lg shadow-sm"
                style={{
                  background: isValidThemeColor(form.themeColor)
                    ? form.themeColor
                    : DEFAULT_THEME_COLOR,
                  border: "1.5px solid var(--border)",
                }}
              />
              <div>
                <label htmlFor="f-theme-color" className="text-sm font-semibold">
                  カードの色を選ぶ
                </label>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    id="f-theme-color"
                    type="color"
                    aria-label="カードの色を選ぶ"
                    className="h-10 w-14 shrink-0 cursor-pointer rounded-lg"
                    style={{ border: "1.5px solid var(--border)", background: "var(--surface)" }}
                    value={
                      isValidThemeColor(form.themeColor)
                        ? form.themeColor.toLowerCase()
                        : DEFAULT_THEME_COLOR
                    }
                    onChange={(e) =>
                      set({ themeColor: e.target.value, themeColorSource: "manual" })
                    }
                  />
                  <input
                    aria-label="カードの色（カラーコード）"
                    className="w-24 rounded-lg px-2 py-1.5 text-sm"
                    style={inputStyle}
                    value={form.themeColor}
                    maxLength={7}
                    placeholder="#64748b"
                    onChange={(e) => {
                      const v = e.target.value;
                      set({
                        themeColor: v,
                        themeColorSource: isValidThemeColor(v.trim())
                          ? "manual"
                          : form.themeColorSource,
                      });
                    }}
                  />
                  <ThemeSourceBadge source={form.themeColorSource} />
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-label="カードの色を自動に戻す"
                className="rounded-lg px-3 py-1.5 text-sm font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }}
                onClick={() => {
                  const derived = deriveThemeColorFromElements(form.elements);
                  set({
                    themeColor: derived ?? DEFAULT_THEME_COLOR,
                    themeColorSource: derived ? "auto" : "default",
                  });
                }}
              >
                自動に戻す（外見の特徴から）
              </button>
              <span className="text-xs" style={{ color: "var(--dim)" }}>
                画像を変えると自動で変わります（手で指定した場合は除く）。
              </span>
            </div>
          </fieldset>
        </div>
        </div>
        )}
      </section>

      {afterCharacterSlot}

      {/* 2. 口調・特徴（自動入力・デフォルトで畳む） */}
      <section
        aria-label="口調・特徴"
        className="space-y-3 rounded-xl p-3"
        style={{ border: "2px solid var(--gold)", background: "var(--surface)" }}
      >
        <button
          type="button"
          aria-label={toneOpen ? "口調・特徴を隠す" : "口調・特徴を表示"}
          aria-expanded={toneOpen}
          className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-left"
          onClick={() => setToneOpen(!toneOpen)}
        >
          <span className="font-display text-lg font-bold">口調・特徴</span>
          <span
            className="rounded-full px-2 py-0.5 text-xs font-bold"
            style={{
              background: "color-mix(in srgb, var(--gold) 22%, var(--surface))",
              color: "var(--text)",
              border: "1px solid var(--gold)",
            }}
          >
            自動生成・手直し可
          </span>
          <span aria-hidden="true" className="ml-auto text-sm" style={{ color: "var(--dim)" }}>
            {toneOpen ? "▲" : "▼"}
          </span>
        </button>
        <p
          className="rounded-lg px-3 py-2 text-sm font-bold"
          style={{
            background: "color-mix(in srgb, var(--gold) 16%, var(--surface))",
            border: "1.5px solid var(--gold)",
            color: "var(--text)",
          }}
        >
          人物設定から「自動生成」で作れます（プレビュー表示、保存で採用）。手で直すこともできます。
          <span className="font-semibold">手で直した項目は上書きされません。</span>
        </p>
        {toneOpen && (
        <div className="space-y-4">
        <fieldset className="space-y-3">
          <legend className="font-display text-base font-bold">口調</legend>
          {(
            [
              { id: "f-first-person", label: "一人称", field: "speechFirstPerson" as const, sourceKey: "first_person" as const, value: form.speechFirstPerson, placeholder: "例: わたし / 僕 / 私", maxLength: 500 },
              { id: "f-second-person", label: "一般的な二人称", field: "speechSecondPerson" as const, sourceKey: "second_person" as const, value: form.speechSecondPerson, placeholder: "例: あなた / 君", maxLength: 500 },
              { id: "f-call", label: "私の呼び方", field: "callUserAs" as const, sourceKey: "call_user_as" as const, value: form.callUserAs, placeholder: "空欄ならデフォルトの呼び方", maxLength: 500 },
            ]
          ).map((row) => (
            <div key={row.id}>
              <div className="flex items-center gap-2">
                <label htmlFor={row.id} className="text-sm font-semibold">{row.label}</label>
                <SpeechSourceBadge source={form.speechSources[row.sourceKey] ?? (row.value.trim() ? "manual" : null)} hasValue={!!row.value.trim()} />
              </div>
              <input
                id={row.id}
                className={inputCls}
                style={inputStyle}
                value={row.value}
                maxLength={row.maxLength}
                placeholder={row.placeholder}
                onChange={(e) =>
                  set({
                    [row.field]: e.target.value,
                    speechSources: {
                      ...form.speechSources,
                      [row.sourceKey]: e.target.value.trim() ? "manual" : null,
                    },
                  } as Partial<FormState>)
                }
              />
            </div>
          ))}
          <div>
            <div className="flex items-center gap-2">
              <label htmlFor="f-speech-memo" className="text-sm font-semibold">話し方の補足規則（自由記述）</label>
              <SpeechSourceBadge source={form.speechSources.memo ?? (form.speechMemo.trim() ? "manual" : null)} hasValue={!!form.speechMemo.trim()} />
            </div>
            <textarea id="f-speech-memo" className={inputCls} style={inputStyle} rows={2} value={form.speechMemo} maxLength={2000} placeholder="例: 語尾は〜だよ。明るく短く話す" onChange={(e) => set({ speechMemo: e.target.value, speechSources: { ...form.speechSources, memo: e.target.value.trim() ? "manual" : null } })} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <label htmlFor="f-speech" className="text-sm font-semibold">話し方（任意）</label>
              <SpeechSourceBadge source={form.speechSources.style ?? (form.speechStyle.trim() ? "manual" : null)} hasValue={!!form.speechStyle.trim()} />
            </div>
            <textarea id="f-speech" className={inputCls} style={inputStyle} rows={3} maxLength={6100} value={form.speechStyle} placeholder="口調全体の説明。空欄なら未設定" onChange={(e) => set({ speechStyle: e.target.value, speechSources: { ...form.speechSources, style: e.target.value.trim() ? "manual" : null } })} />
          </div>
          <div>
            <label htmlFor="f-freenote" className="text-sm font-semibold">追加の指示</label>
            <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>応答のたびに効く指示です。挨拶の例や口調の自動生成にも使われます。</p>
            <input id="f-freenote" className={inputCls} style={inputStyle} value={form.tuning.free_note} maxLength={1000} placeholder="例: 敬語は使わず「〜だ」という言い方で" onChange={(e) => set({ tuning: { ...form.tuning, free_note: e.target.value } })} />
          </div>
        </fieldset>
        <div>
          <label htmlFor="f-linksum" className="text-sm font-semibold">参考リンクのまとめ</label>
          <textarea id="f-linksum" className={inputCls} style={inputStyle} rows={3} value={form.linkSummary} placeholder="参考資料がある場合、「自動生成」で作れます" onChange={(e) => set({ linkSummary: e.target.value })} />
          <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>参考リンクを変えたら、「自動生成」で作り直せます（保存だけでは作り直されません）。</p>
        </div>
        <fieldset className="space-y-3">
          <legend className="font-display text-base font-bold">反応・振る舞いの特徴（キャラクターらしさ）</legend>
          <p className="text-xs" style={{ color: "var(--dim)" }}>
            そのキャラクターらしい振る舞いの設定です。
          </p>
          <div>
            <label className="flex items-center justify-between text-sm font-semibold">
              <span>特徴の出やすさ</span>
              <span aria-hidden="true">
                {"●".repeat(form.flavorLevel)}
                {"○".repeat(5 - form.flavorLevel)} {form.flavorLevel}/5
              </span>
            </label>
            <input
              type="range"
              min={0}
              max={5}
              step={1}
              value={form.flavorLevel}
              aria-label="特徴の出やすさ（0から5）"
              className="w-full"
              onChange={(e) => set({ flavorLevel: Number(e.target.value) })}
            />
            <p className="text-sm font-semibold" style={{ color: "var(--gold)" }}>
              全体: {form.flavorLevel} — {FLAVOR_LEVEL_DESCRIPTIONS[form.flavorLevel] ?? ""}
            </p>
            <div className="flex justify-between text-xs" style={{ color: "var(--dim)" }}>
              <span>0: 出さない</span>
              <span>3: 節目に自然に</span>
              <span>5: 頻繁に</span>
            </div>
            <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
              「全体に従う」項目の頻度です。個別に設定した項目は、その値が優先されます。
            </p>
            {form.flavorTraits.filter((t) => t.label.trim()).length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  aria-label="全項目を全体の値にそろえる"
                  className="rounded-lg px-3 py-1.5 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                  style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }}
                  onClick={() =>
                    set({
                      flavorTraits: form.flavorTraits.map((t) => ({
                        ...t,
                        frequency: form.flavorLevel,
                        source: "manual" as const,
                      })),
                    })
                  }
                >
                  全項目を全体の値にそろえる（{form.flavorLevel}/5）
                </button>
                <button
                  type="button"
                  aria-label="全項目を全体に従うに戻す"
                  className="rounded-lg px-3 py-1.5 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                  style={{ border: "1.5px solid var(--teal)", color: "var(--teal)", background: "var(--surface)" }}
                  onClick={() =>
                    set({
                      flavorTraits: form.flavorTraits.map((t) => ({
                        ...t,
                        frequency: null,
                      })),
                    })
                  }
                >
                  全項目を全体に従うに戻す
                </button>
              </div>
            )}
          </div>
          <FlavorTraitsEditor
            traits={form.flavorTraits}
            onChange={(flavorTraits) => set({ flavorTraits })}
            globalLevel={form.flavorLevel}
          />
        </fieldset>
        </div>
        )}
      </section>

      {/* 3. 参考資料（任意・畳む） */}
      <section
        aria-label="参考資料"
        className="rounded-xl p-3"
        style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
      >
        <button
          type="button"
          aria-label={refsOpen ? "参考資料を隠す" : "参考資料を表示"}
          aria-expanded={refsOpen}
          className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-left"
          onClick={() => setRefsOpen(!refsOpen)}
        >
          <span className="font-display text-lg font-bold">参考資料</span>
          <span className="text-xs font-semibold" style={{ color: "var(--dim)" }}>任意</span>
          {refCount > 0 && (
            <span className="rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: "var(--teal)" }}>
              {refCount}件
            </span>
          )}
          <span aria-hidden="true" className="ml-auto text-sm" style={{ color: "var(--dim)" }}>
            {refsOpen ? "▲" : "▼"}
          </span>
        </button>
        {refsOpen && (
          <div className="mt-3 space-y-4">
            <p className="text-xs" style={{ color: "var(--dim)" }}>
              参考資料・参考動画は「自動生成」の材料に使われます。空欄でも保存できます。
            </p>
            {onImageUrlChange && (
              <div>
                <label htmlFor="f-imgurl" className="text-sm font-semibold">画像URL（任意）</label>
                <input
                  id="f-imgurl"
                  {...FIELDS.addImageByUrl.url}
                  aria-label="画像URL（任意）"
                  className={`${inputCls} mt-1 ${imageUrlDisabled ? "opacity-50" : ""}`}
                  style={inputStyle}
                  value={imageUrl ?? ""}
                  placeholder="https://…"
                  disabled={imageUrlDisabled}
                  onChange={(e) => onImageUrlChange(e.target.value)}
                />
                <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                  アップロード・外見の特徴とは併用できません。
                </p>
                {imageUrlSpecified && (
                  <img src={(imageUrl ?? "").trim()} alt="URLで指定した画像のプレビュー" className="mt-2 h-32 w-32 rounded-xl object-contain" style={{ background: "var(--surface-alt)" }} onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
                )}
              </div>
            )}
            <div>
              <span className="text-sm font-semibold">参考リンク（複数可）</span>
              {form.bgLinks.length === 0 && (
                <div className="mt-2 flex gap-2">
                  <input aria-label="参考リンク 1" className={inputCls} style={inputStyle} value="" placeholder="https://…" onChange={(e) => set({ bgLinks: [e.target.value] })} />
                </div>
              )}
              {form.bgLinks.map((link, i) => (
                <div key={i} className="mt-2 flex gap-2">
                  <input aria-label={`参考リンク ${i + 1}`} className={inputCls} style={inputStyle} value={link} placeholder="https://…" onChange={(e) => { const next = [...form.bgLinks]; next[i] = e.target.value; set({ bgLinks: next }); }} />
                  <button type="button" aria-label={`参考リンク ${i + 1} を削除`} className="shrink-0 rounded-lg px-3 text-sm font-semibold shadow-sm transition hover:opacity-90 active:scale-[0.98]" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={() => set({ bgLinks: form.bgLinks.filter((_, j) => j !== i) })}>削除</button>
                </div>
              ))}
              <button type="button" aria-label="参考リンクを追加" className="mt-2 rounded-lg px-3 py-1.5 text-sm font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={() => set({ bgLinks: [...form.bgLinks, ""] })}>＋ URLを追加</button>
            </div>
            <div>
              <span className="text-sm font-semibold">参考動画URL（複数可）</span>
              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>字幕のある動画を指定してください（YouTube推奨、再生リスト可）。取り込みは「自動生成」で行います（保存だけでは取り込まれません）。</p>
              {form.bgVideoUrls.length === 0 && (
                <div className="mt-2 flex gap-2">
                  <input aria-label="参考動画URL 1" className={inputCls} style={inputStyle} value="" placeholder="https://…（YouTubeの動画URL／再生リストURL）" onChange={(e) => set({ bgVideoUrls: [e.target.value] })} />
                </div>
              )}
              {form.bgVideoUrls.map((link, i) => (
                <div key={i} className="mt-2">
                  <div className="flex gap-2">
                    <input aria-label={`参考動画URL ${i + 1}`} className={inputCls} style={inputStyle} value={link} placeholder="https://…" onChange={(e) => { const next = [...form.bgVideoUrls]; next[i] = e.target.value; set({ bgVideoUrls: next }); }} />
                    <button type="button" aria-label={`参考動画URL ${i + 1} を削除`} className="shrink-0 rounded-lg px-3 text-sm font-semibold shadow-sm transition hover:opacity-90 active:scale-[0.98]" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={() => set({ bgVideoUrls: form.bgVideoUrls.filter((_, j) => j !== i) })}>削除</button>
                  </div>
                  {isYouTubePlaylistUrl(link) && (
                    <p className="mt-1 text-xs font-semibold" style={{ color: "var(--teal)" }}>再生リストです（中の動画を取り込みます）</p>
                  )}
                </div>
              ))}
              <button type="button" aria-label="参考動画URLを追加" className="mt-2 rounded-lg px-3 py-1.5 text-sm font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={() => set({ bgVideoUrls: [...form.bgVideoUrls, ""] })}>＋ 動画URLを追加</button>
            </div>
          </div>
        )}
      </section>

      {/* 4. オプション（畳む） */}
      <section
        aria-label="その他の設定"
        className="rounded-xl p-3"
        style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
      >
        <button
          type="button"
          aria-label={effectiveShowOptional ? "その他の設定を隠す" : "その他の設定を表示"}
          aria-expanded={effectiveShowOptional}
          className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-left"
          onClick={toggleOptional}
        >
          <span className="font-display text-lg font-bold">その他の設定</span>
          <span aria-hidden="true" className="ml-auto text-sm" style={{ color: "var(--dim)" }}>
            {effectiveShowOptional ? "▲" : "▼"}
          </span>
        </button>
        {effectiveShowOptional && (
          <div className="mt-3 space-y-4">
            <label className="flex min-h-9 items-center gap-2 text-sm">
              <input type="checkbox" className="h-5 w-5" checked={form.favorite} onChange={(e) => set({ favorite: e.target.checked })} />
              一覧の上にピン留めする
            </label>
            <fieldset className="space-y-3">
              <legend className="font-display text-base font-bold">過去の出来事・思い出</legend>
              <div>
                <label htmlFor="f-memory" className="text-sm font-semibold">記憶の内容</label>
                <textarea id="f-memory" className={inputCls} style={inputStyle} rows={3} value={form.avatarMemory} onChange={(e) => set({ avatarMemory: e.target.value })} />
              </div>
              <p className="text-xs" style={{ color: "var(--dim)" }}>会話履歴は他のアバターに引き継がれません。</p>
            </fieldset>
            {optionsSlot}
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// List / switch view
// ---------------------------------------------------------------------------

type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "detail"; id: string }
  | { kind: "trash" };

// The whole image inside its frame: a blurred copy fills the frame
// behind the object-contain original, so nothing is cropped. The
// caller owns the frame element (size, border, background); this is
// the image pair inside it.
function FramedImage({
  src,
  alt,
  blurClass,
  lazy = true,
}: {
  src: string;
  alt: string;
  blurClass: string;
  lazy?: boolean;
}) {
  return (
    <>
      <img
        src={src}
        alt=""
        aria-hidden="true"
        loading={lazy ? "lazy" : undefined}
        decoding="async"
        className={`absolute inset-0 h-full w-full scale-110 object-cover opacity-40 ${blurClass}`}
      />
      <img
        src={src}
        alt={alt}
        loading={lazy ? "lazy" : undefined}
        decoding="async"
        className="relative h-full w-full object-contain"
      />
    </>
  );
}

function ActiveBadge({ compact = false }: { compact?: boolean }) {
  return (
    <span
      className={
        compact
          ? "shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap text-white"
          : "rounded-full px-2 py-0.5 text-xs font-bold text-white"
      }
      style={{ background: "var(--teal)" }}
    >
      ● 使用中
    </span>
  );
}

function DefaultBadge({ compact = false }: { compact?: boolean }) {
  return (
    <span
      className={
        compact
          ? "shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold whitespace-nowrap"
          : "rounded-full px-2 py-0.5 text-xs font-semibold"
      }
      style={{ border: "1px solid var(--border)", color: "var(--dim)" }}
    >
      デフォルト
    </span>
  );
}

// The switch / pin mutations every card shape shares (list card,
// focus view, grid tile): requestSwitch shows the canned phrase via
// onPhrase (CR-04); both refresh the profile list on success and
// report failures through the caller's error state.
function useProfileQuickActions(
  profile: Profile,
  onPhrase: (phrase: string) => void,
  setError: (msg: string) => void,
) {
  const queryClient = useQueryClient();
  const switchMut = useMutation({
    mutationFn: async () => await api.requestSwitch({ profile_id: profile.id }),
    onSuccess: (r) => {
      onPhrase(r.phrase);
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "切り替えの準備に失敗しました。"),
  });
  const favMut = useMutation({
    mutationFn: async () =>
      await api.toggleFavorite({ id: profile.id, favorite: !profile.favorite }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["profiles"] }),
    onError: (e) =>
      setError(e instanceof Error ? e.message : "ピン留めの変更に失敗しました。"),
  });
  return { switchMut, favMut };
}

function ProfileCard({
  profile,
  onOpen,
  onPhrase,
}: {
  profile: Profile;
  onOpen: () => void;
  onPhrase: (phrase: string) => void;
}) {
  const [error, setError] = useState("");
  const { switchMut, favMut } = useProfileQuickActions(
    profile,
    onPhrase,
    setError,
  );

  // CR-10: every list card has the SAME fixed height (h-64) regardless of
  // the profile — long names/greetings/summaries are truncated inside
  // their fixed slots (line-clamp / truncate) and the action row is
  // pinned to the bottom, so nothing can grow or shrink a card. The card
  // is tinted and bordered with the profile's theme color, with a theme
  // band on top; text keeps the normal text color for readability.
  const color = profile.theme_color || DEFAULT_THEME_COLOR;
  return (
    <article
      className="flex h-64 flex-col overflow-hidden rounded-2xl"
      style={{
        background: `color-mix(in srgb, ${color} 6%, var(--surface))`,
        border: `2px solid ${color}`,
      }}
    >
      <div aria-hidden="true" className="h-1.5 shrink-0" style={{ background: color }} />
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <div className="flex items-start gap-3">
          <CardAvatarImage profile={profile} size={96} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              <h3 className="font-display min-w-0 flex-1 truncate text-lg font-bold">
                {profile.name}
              </h3>
              <button
                type="button"
                aria-label={profile.favorite ? `${profile.name}のピン留めを外す` : `${profile.name}をピン留めする`}
                aria-pressed={profile.favorite}
                className="shrink-0 rounded-full px-1.5 text-xl"
                style={{ color: profile.favorite ? "var(--gold)" : "var(--dim)" }}
                onClick={() => favMut.mutate()}
              >
                {profile.favorite ? "★" : "☆"}
              </button>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              {profile.is_active && <ActiveBadge compact />}
              {profile.is_default && <DefaultBadge compact />}
              <span className="shrink-0">
                <PreparationBadge profile={profile} />
              </span>
              <span className="shrink-0">
                <PendingApplyBadge profile={profile} />
              </span>
              <span className="shrink-0">
                <PortrayalFailedBadge profile={profile} />
              </span>
            </div>
            <p
              className="mt-1 line-clamp-2 h-10 text-sm leading-5 break-words"
              style={{ color: "var(--text)" }}
            >
              {profile.greeting
                ? `「${profile.greeting}」`
                : "挨拶の例は未設定です"}
            </p>
          </div>
        </div>
        <div className="mt-2 min-w-0">
          <p className="truncate text-sm" style={{ color: "var(--dim)" }}>
            {profile.summary ||
              (profile.background.text
                ? profile.background.text.split("\n")[0]
                : "未設定")}
          </p>
          <p className="mt-0.5 truncate text-xs" style={{ color: "var(--dim)" }}>
            呼び方: {profile.call_user_as ?? "未設定（デフォルト）"} ／ 最終使用:{" "}
            {profile.last_used_at ? fmtDate(profile.last_used_at) : "未使用"}
            {profile.categories.length > 0 &&
              ` ／ カテゴリ: ${profile.categories.map((p) => p.join("/")).join("、")}`}
          </p>
        </div>
        {error && (
          <p className="mt-1 truncate text-xs" style={{ color: "var(--accent)" }}>
            {error}
          </p>
        )}
        <div className="mt-auto flex gap-2 pt-2">
          {!profile.is_active ? (
            <button
              type="button"
              aria-label={`${profile.name}に切り替える`}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-bold text-white disabled:opacity-60"
              style={{ background: "var(--accent)" }}
              disabled={switchMut.isPending || profile.pending_switch_count > 0}
              onClick={() => switchMut.mutate()}
            >
              {switchMut.isPending && <Spinner size={14} />}
              {switchMut.isPending
                ? "切り替え中…"
                : profile.pending_switch_count > 0
                  ? "切替待ち"
                  : "切り替える"}
            </button>
          ) : (
            <span
              className="flex flex-1 items-center justify-center rounded-lg px-3 py-2 text-sm font-semibold"
              style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
            >
              今のアバターです
            </span>
          )}
          <button
            type="button"
            aria-label={`${profile.name}の詳細・編集を開く`}
            className="rounded-lg px-3 py-2 text-sm font-semibold"
            style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
            onClick={onOpen}
          >
            詳細・編集
          </button>
        </div>
      </div>
    </article>
  );
}

// CR-09: フォーカス — one profile fills the screen: a large avatar
// image, the name and main status badges, and a framed overview of the
// character background (link summary first, else an excerpt of the
// handwritten background text, else the profile summary; key points such
// as 私との関係 / 呼び方 are listed inside the same frame). Prev/next arrow
// buttons move through the same ordered list as リスト and wrap around
// at both ends. The main actions （切り替え / 詳細・編集 / ピン留め） work
// exactly like on the list cards.
// CR-09 follow-up 2: the image is NEVER cropped — the whole image fits
// inside a fixed-size frame (object-contain) over a blurred copy of
// itself, so portrait / landscape / square sources all show in full.
// Both frames (image and overview) have the same fixed size for every
// profile; overview content that does not fit scrolls inside its frame
// instead of resizing it.
// CR-11: carousel presentation — the edges of the previous/next
// profiles' cards peek in, semi-transparent, on both sides of the center
// card (absolutely positioned, so the center card's layout and fixed
// frame sizes never change). Switching slides the new card in from the
// travel direction while fading it in (theme.css keyframes; disabled
// under prefers-reduced-motion, loop wraps included). The arrow buttons
// have NO box at all — no border, no background — just a floating
// semi-transparent glyph over the peek area, with a generous tap target
// that grows slightly more opaque on hover/press.
function FocusView({
  profile,
  index,
  total,
  direction,
  prevProfile,
  nextProfile,
  onPrev,
  onNext,
  onOpen,
  onPhrase,
}: {
  profile: Profile;
  index: number;
  total: number;
  direction: "next" | "prev";
  prevProfile: Profile | null;
  nextProfile: Profile | null;
  onPrev: () => void;
  onNext: () => void;
  onOpen: () => void;
  onPhrase: (phrase: string) => void;
}) {
  const [error, setError] = useState("");
  const { switchMut, favMut } = useProfileQuickActions(
    profile,
    onPhrase,
    setError,
  );

  const src = primaryThumbSrc(profile);
  // CR-10: the focus card is tinted/bordered with the theme color too.
  const color = profile.theme_color || DEFAULT_THEME_COLOR;
  const overviewRaw =
    profile.background.link_summary ||
    profile.background.text ||
    profile.summary ||
    "";
  const overview =
    overviewRaw.length > 400 ? `${overviewRaw.slice(0, 400)}…` : overviewRaw;

  // CR-11: floating arrows — no border, no background, no box. Only the
  // glyph, semi-transparent at rest and more opaque on hover/press, with
  // a 48px-wide, tall tap target floating over the peek strip.
  const arrowClass =
    "absolute top-1/2 z-20 flex w-12 -translate-y-1/2 items-center justify-center text-5xl font-bold opacity-50 transition hover:opacity-90 active:scale-110 active:opacity-100";
  const arrowStyle = {
    background: "transparent",
    border: "none",
    boxShadow: "none",
    color: "var(--accent)",
    height: 96,
    minHeight: 96,
    textShadow: "0 1px 6px var(--bg), 0 0 2px var(--bg)",
  } as const;

  // CR-11: a peek sliver of a neighbouring profile's card — a fixed-size
  // mini card (theme band + whole image + name) shifted so only its edge
  // shows inside the side strip, semi-transparent, purely decorative.
  const renderPeek = (p: Profile, side: "left" | "right") => {
    const pSrc = primaryThumbSrc(p);
    const pColor = p.theme_color || DEFAULT_THEME_COLOR;
    return (
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 z-0 w-7 overflow-hidden sm:w-10"
        style={side === "left" ? { left: 0 } : { right: 0 }}
      >
        <div
          className="absolute inset-y-2 w-36 overflow-hidden rounded-2xl opacity-45"
          style={{
            background: `color-mix(in srgb, ${pColor} 5%, var(--surface))`,
            border: `2px solid ${pColor}`,
            ...(side === "left"
              ? { left: 0, transform: "translateX(-72%)" }
              : { right: 0, transform: "translateX(72%)" }),
          }}
        >
          <div className="h-1.5 w-full" style={{ background: pColor }} />
          {pSrc ? (
            <img
              src={pSrc}
              alt=""
              loading="lazy"
              decoding="async"
              className="h-28 w-full object-contain"
              style={{
                background: `color-mix(in srgb, ${pColor} 12%, var(--surface-alt))`,
              }}
            />
          ) : (
            <div
              className="font-display flex h-28 w-full items-center justify-center"
              style={{
                background: `color-mix(in srgb, ${pColor} 12%, var(--surface-alt))`,
                color: "var(--accent)",
                fontSize: 40,
              }}
            >
              {p.name.slice(0, 1) || "?"}
            </div>
          )}
          <p className="truncate p-2 text-sm font-bold">{p.name}</p>
        </div>
      </div>
    );
  };

  return (
    <section aria-label="フォーカス" className="mt-4">
      {/* overflow-x-clip: the slide-in animation translates the card
          56px sideways; without clipping that widens the page and it
          scrolls horizontally at phone width. */}
      <div className="relative overflow-x-clip">
        {total > 1 && prevProfile && renderPeek(prevProfile, "left")}
        {total > 1 && nextProfile && renderPeek(nextProfile, "right")}
        <div className="relative z-10 px-7 sm:px-10">
        <article
          key={profile.id}
          className={`min-w-0 overflow-hidden rounded-2xl ${
            direction === "next" ? "focus-slide-next" : "focus-slide-prev"
          }`}
          style={{
            background: `color-mix(in srgb, ${color} 5%, var(--surface))`,
            border: `2px solid ${color}`,
          }}
        >
          <div aria-hidden="true" className="h-1.5 w-full" style={{ background: color }} />
          {src ? (
            <div
              className="relative h-60 w-full overflow-hidden sm:h-80"
              style={{
                background: `color-mix(in srgb, ${color} 12%, var(--surface-alt))`,
              }}
            >
              <FramedImage
                src={src}
                alt={`${profile.name}の画像`}
                blurClass="blur-xl"
                lazy={false}
              />
            </div>
          ) : (
            <div
              aria-label={`${profile.name}の画像は未設定`}
              className="font-display flex h-60 w-full flex-col items-center justify-center sm:h-80"
              style={{
                background: `color-mix(in srgb, ${color} 12%, var(--surface-alt))`,
                color: "var(--accent)",
                fontSize: 96,
                lineHeight: 1.1,
              }}
            >
              <span>{profile.name.slice(0, 1) || "?"}</span>
              <span
                className="mt-1 px-1 text-center"
                style={{ fontSize: 12, color: "var(--dim)", fontFamily: "inherit" }}
              >
                画像未設定
              </span>
            </div>
          )}
          <div className="p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-2xl font-bold break-all">
                {profile.name}
              </h2>
              {profile.is_active && <ActiveBadge />}
              {profile.is_default && <DefaultBadge />}
              <PreparationBadge profile={profile} showDetail />
              <PendingApplyBadge profile={profile} />
              <PortrayalFailedBadge profile={profile} />
              <button
                type="button"
                aria-label={profile.favorite ? `${profile.name}のピン留めを外す` : `${profile.name}をピン留めする`}
                aria-pressed={profile.favorite}
                className="ml-auto shrink-0 rounded-full px-2 text-2xl"
                style={{ color: profile.favorite ? "var(--gold)" : "var(--dim)" }}
                disabled={favMut.isPending}
                onClick={() => favMut.mutate()}
              >
                {profile.favorite ? "★" : "☆"}
              </button>
            </div>

            <div
              className="mt-3 h-72 overflow-y-auto rounded-xl p-3 sm:h-80"
              style={{
                background: `color-mix(in srgb, ${color} 7%, var(--surface-alt))`,
                border: `1.5px solid ${color}`,
              }}
            >
              <h3 className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                人物設定
              </h3>
              <dl className="mt-2 text-sm">
                <div
                  className="grid grid-cols-[5.5rem_1fr] gap-x-3 py-1.5"
                  style={{ borderTop: "1px solid var(--border)" }}
                >
                  <dt className="font-semibold" style={{ color: "var(--dim)" }}>
                    挨拶の例
                  </dt>
                  <dd className="break-words">
                    {profile.greeting ? `「${profile.greeting}」` : "未設定"}
                  </dd>
                </div>
                <div
                  className="grid grid-cols-[5.5rem_1fr] gap-x-3 py-1.5"
                  style={{ borderTop: "1px solid var(--border)" }}
                >
                  <dt className="font-semibold" style={{ color: "var(--dim)" }}>
                    人物概要
                  </dt>
                  <dd className="break-words whitespace-pre-wrap">
                    {overview || "未設定"}
                  </dd>
                </div>
                <div
                  className="grid grid-cols-[5.5rem_1fr] gap-x-3 py-1.5"
                  style={{ borderTop: "1px solid var(--border)" }}
                >
                  <dt className="font-semibold" style={{ color: "var(--dim)" }}>
                    私との関係
                  </dt>
                  <dd className="break-words">
                    {profile.background.user_relationship ??
                      "未設定（人物設定から決まります）"}
                  </dd>
                </div>
                <div
                  className="grid grid-cols-[5.5rem_1fr] gap-x-3 py-1.5"
                  style={{ borderTop: "1px solid var(--border)" }}
                >
                  <dt className="font-semibold" style={{ color: "var(--dim)" }}>
                    呼び方
                  </dt>
                  <dd className="break-words">
                    {profile.call_user_as ?? "未設定（デフォルト）"}
                  </dd>
                </div>
                <div
                  className="grid grid-cols-[5.5rem_1fr] gap-x-3 py-1.5"
                  style={{ borderTop: "1px solid var(--border)" }}
                >
                  <dt className="font-semibold" style={{ color: "var(--dim)" }}>
                    最終使用
                  </dt>
                  <dd>
                    {profile.last_used_at ? fmtDate(profile.last_used_at) : "未使用"}
                  </dd>
                </div>
              </dl>
            </div>

            {error && (
              <p className="mt-2 text-sm" style={{ color: "var(--accent)" }}>
                {error}
              </p>
            )}
            <div className="mt-3 flex gap-2">
              {!profile.is_active ? (
                <button
                  type="button"
                  aria-label={`${profile.name}に切り替える`}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-bold text-white disabled:opacity-60"
                  style={{ background: "var(--accent)" }}
                  disabled={switchMut.isPending || profile.pending_switch_count > 0}
                  onClick={() => switchMut.mutate()}
                >
                  {switchMut.isPending && <Spinner size={14} />}
                  {switchMut.isPending
                    ? "切り替え中…"
                    : profile.pending_switch_count > 0
                      ? "切替待ち"
                      : "切り替える"}
                </button>
              ) : (
                <span
                  className="flex flex-1 items-center justify-center rounded-lg px-3 py-2.5 text-sm font-semibold"
                  style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                >
                  今のアバターです
                </span>
              )}
              <button
                type="button"
                aria-label={`${profile.name}の詳細・編集を開く`}
                className="rounded-lg px-3 py-2.5 text-sm font-semibold"
                style={{ border: "1px solid var(--border)" }}
                onClick={onOpen}
              >
                詳細・編集
              </button>
            </div>
          </div>
        </article>
        </div>
        {total > 1 && (
          <>
            <button
              type="button"
              aria-label="前のアバター"
              className={`${arrowClass} left-0`}
              style={arrowStyle}
              onClick={onPrev}
            >
              ‹
            </button>
            <button
              type="button"
              aria-label="次のアバター"
              className={`${arrowClass} right-0`}
              style={arrowStyle}
              onClick={onNext}
            >
              ›
            </button>
          </>
        )}
      </div>

      <p className="mt-3 text-center text-sm font-semibold" aria-live="polite">
        {index + 1} / {total}
      </p>
    </section>
  );
}

// CR-26: グリッド — profiles in a 5-column grid (横5×縦n). Each
// tile shows the thumbnail and the name, so many profiles can be
// scanned at a glance. Tapping the thumbnail/name area opens that
// profile's detail/edit screen, same as the list and focus cards.
// The thumbnail follows the same whole-image rule as the other views
// (object-contain over a blurred copy of itself; a monogram
// placeholder occupies the identical square frame when no image is
// set).
// CR-27: each tile also carries a compact 切替 button under the name,
// wired to the same requestSwitch flow as the list/focus cards (the
// canned phrase surfaces in the shared PhraseBox above the grid).
// The active profile shows a 使用中 label instead of the button, and
// a profile with an open switch request shows 切替待ち (disabled).
function GridTile({
  profile,
  onOpen,
  onPhrase,
}: {
  profile: Profile;
  onOpen: () => void;
  onPhrase: (phrase: string) => void;
}) {
  const [error, setError] = useState("");
  const { switchMut } = useProfileQuickActions(profile, onPhrase, setError);
  const src = primaryThumbSrc(profile);
  const color = profile.theme_color || DEFAULT_THEME_COLOR;
  const switchPending = profile.pending_switch_count > 0;
  // One status badge per tile, by priority:
  // 要対応 > 切替待ち > 反映待ち > 準備中.
  // 切替待ち outranks the generic 反映待ち because it is the explicit
  // switch the user asked for and still has to trigger from chat —
  // folding it into 反映待ち hid an old pending switch. 要対応 stays
  // first (a failure needs fixing before anything else), and even
  // then the tile's button below still reads 切替待ち, so a pending
  // switch is never fully hidden.
  const tileStatus =
    profile.preparation.status === "needs_attention" ||
    profile.background.portrayal_focus_status === "failed"
      ? { label: "失敗あり", background: "var(--accent)" }
      : profile.pending_switch_count > 0
        ? { label: "切替待ち", background: "var(--gold)" }
        : profile.pending_apply_count > 0
          ? { label: "反映待ち", background: "var(--gold)" }
          : profile.preparation.status === "preparing"
            ? autoGenerationRunningLabels(profile).length > 0
              ? { label: "作成中", background: "var(--gold)" }
              : { label: "未作成", background: "var(--gold)" }
            : autoGenerationNotGeneratedLabels(profile).length > 0
              ? { label: "作り直しが必要", background: "var(--gold)" }
              : null;
  return (
    <div
      className="flex min-w-0 flex-col overflow-hidden rounded-xl"
      style={{
        background: `color-mix(in srgb, ${color} 6%, var(--surface))`,
        border: `1.5px solid ${color}`,
      }}
    >
      <button
        type="button"
        aria-label={`${profile.name}の詳細・編集を開く`}
        title={profile.name}
        className="block w-full text-left transition hover:opacity-90 active:scale-[0.98]"
        onClick={onOpen}
      >
        <span className="relative block aspect-square w-full overflow-hidden" style={{ background: `color-mix(in srgb, ${color} 12%, var(--surface-alt))` }}>
          {tileStatus && (
            <span
              className="absolute top-1 right-1 z-10 rounded-full px-1.5 py-0.5 text-[10px] font-bold whitespace-nowrap text-white sm:text-xs"
              style={{ background: tileStatus.background }}
              aria-label={`状態: ${tileStatus.label}`}
            >
              {tileStatus.label}
            </span>
          )}
          {src ? (
            <FramedImage
              src={src}
              alt={`${profile.name}の画像`}
              blurClass="blur-lg"
            />
          ) : (
            <span
              aria-label={`${profile.name}の画像は未設定`}
              className="font-display flex h-full w-full items-center justify-center"
              style={{ color: "var(--accent)", fontSize: 28, lineHeight: 1.1 }}
            >
              {profile.name.slice(0, 1) || "?"}
            </span>
          )}
        </span>
        <span className="flex w-full items-center justify-center gap-0.5 px-1 py-1.5 text-[11px] leading-4 font-semibold sm:px-1.5 sm:text-sm sm:leading-5">
          {profile.favorite && (
            <span aria-label="ピン留め中" style={{ color: "var(--gold)" }}>
              ★
            </span>
          )}
          <span className="min-w-0 truncate">{profile.name}</span>
        </span>
      </button>
      <div className="mt-auto px-1 pb-1.5 sm:px-1.5">
        {profile.is_active ? (
          <span
            className="flex items-center justify-center rounded-md px-1 py-1 text-[11px] font-bold whitespace-nowrap text-white sm:text-xs"
            style={{ background: "var(--teal)" }}
          >
            ● 使用中
          </span>
        ) : (
          <button
            type="button"
            aria-label={`${profile.name}に切り替える`}
            className="inline-flex w-full items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-bold whitespace-nowrap text-white disabled:opacity-60 sm:text-xs"
            style={{ background: "var(--accent)" }}
            disabled={switchMut.isPending || switchPending}
            onClick={() => switchMut.mutate()}
          >
            {switchMut.isPending && <Spinner size={11} />}
            {switchMut.isPending ? "切り替え中…" : switchPending ? "切替待ち" : "切り替え"}
          </button>
        )}
        {error && (
          <p className="mt-1 text-center text-[10px] leading-3" style={{ color: "var(--accent)" }}>
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

function GridView({
  profiles,
  onOpen,
  onPhrase,
}: {
  profiles: Profile[];
  onOpen: (id: string) => void;
  onPhrase: (phrase: string) => void;
}) {
  return (
    <section aria-label="グリッド" className="ui-fade-in mt-4">
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 sm:gap-3">
        {profiles.map((p) => (
          <GridTile
            key={p.id}
            profile={p}
            onOpen={() => onOpen(p.id)}
            onPhrase={onPhrase}
          />
        ))}
      </div>
    </section>
  );
}

// Kana-insensitive matching for the name search: hiragana is folded to
// katakana on both sides, so 「らいす」 finds ライスシャワー and
// 「ライス」 finds a hiragana name alike.
function foldKana(s: string): string {
  return s.replace(/[ぁ-ゖ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60),
  );
}

function nameMatchesSearch(name: string, query: string): boolean {
  return foldKana(name).includes(foldKana(query));
}

// ---------------------------------------------------------------------------
// Categories (same mechanism as the chara-chat app): the server stores
// an adjacency list (parent_id); the tree, ancestors, and descendants
// are derived here for display. Profiles carry only the name paths of
// their directly assigned categories plus the local ids.
// ---------------------------------------------------------------------------

type Category = ApiResponse<typeof api, "listCategories">["categories"][number];

type CategoryNode = { category: Category; children: CategoryNode[] };

function buildCategoryTree(categories: Category[]): CategoryNode[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const nodes = new Map<string, CategoryNode>(
    categories.map((c) => [c.id, { category: c, children: [] }]),
  );
  const roots: CategoryNode[] = [];
  for (const c of categories) {
    const node = nodes.get(c.id);
    if (!node) continue;
    const parent =
      c.parent_id && byId.has(c.parent_id) ? nodes.get(c.parent_id) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function categoryDescendantIdSet(
  categories: Category[],
  id: string,
): Set<string> {
  const out = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    for (const c of categories) {
      if (c.parent_id === cur && !out.has(c.id)) {
        out.add(c.id);
        queue.push(c.id);
      }
    }
  }
  return out;
}

function categoryAncestorIds(categories: Category[], id: string): string[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = byId.get(id)?.parent_id ?? null;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = byId.get(cur)?.parent_id ?? null;
  }
  return out;
}

function categoryPathLabel(categories: Category[], id: string): string {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const names: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const row = byId.get(cur);
    if (!row) break;
    names.unshift(row.name);
    cur = row.parent_id;
  }
  return names.join(" / ");
}

// Flattened tree order (for select options), each with its full path.
function flattenCategoryTree(
  categories: Category[],
): { id: string; label: string; depth: number }[] {
  const out: { id: string; label: string; depth: number }[] = [];
  const walk = (nodes: CategoryNode[], depth: number) => {
    for (const n of nodes) {
      out.push({
        id: n.category.id,
        label: categoryPathLabel(categories, n.category.id),
        depth,
      });
      walk(n.children, depth + 1);
    }
  };
  walk(buildCategoryTree(categories), 0);
  return out;
}

function CategoryChips({ paths }: { paths: string[][] }) {
  if (paths.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {paths.map((p) => (
        <span
          key={p.join("/")}
          className="inline-block rounded-full px-2 py-0.5 text-xs font-semibold"
          style={{
            background: "var(--surface-alt)",
            border: "1px solid var(--border)",
            color: "var(--text)",
          }}
        >
          {p.join(" / ")}
        </span>
      ))}
    </span>
  );
}

// 他キャラとの関係の編集UI（編集フォーム内）。相手の選択肢は
// キャラチャットと同じ並び: カテゴリ名を見出し（optgroup）にして、
// 編集中キャラと同じカテゴリの区画を優先して上に出し、各区画内は
// 五十音順。複数カテゴリの相手は各区画に現れ、カテゴリが無い相手は
// 「未分類」区画へ入る（未分類は最後。ただし編集中キャラ自身が
// 未分類の時は同じカテゴリとして先頭）。自分自身は選択肢から除き、
// 既に追加済みの相手は選択不可にして重複を防ぐ。選択肢に無い既存の
// 相手名（改名・削除された等）は勝手にリセットせず
// 「（未登録）名前」の一時選択肢として保持する。並び替えは↑↓で、
// 配列順がそのまま保存・書き出しの順になる。削除は関係文が空の行は
// 確認なしで即削除し、入っている行のみ確認を出す。変更は保存する
// まで反映されない（既存フォームの形）。
function CharacterRelationsEditor({
  relations,
  onChange,
  selfId,
  selfCategoryIds,
}: {
  relations: CharacterRelation[];
  onChange: (relations: CharacterRelation[]) => void;
  selfId: string;
  selfCategoryIds: string[];
}) {
  const profilesQuery = useQuery({
    queryKey: ["profiles", "name", ""],
    queryFn: () => api.listProfiles({ sort: "name" }),
  });
  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => api.listCategories({}),
  });
  const [confirmDeleteIndex, setConfirmDeleteIndex] = useState<number | null>(
    null,
  );
  const inputCls = "w-full rounded-lg px-3 py-2 text-sm";
  const inputStyle = {
    background: "var(--surface)",
    border: "1px solid var(--border)",
  };

  const candidates = (profilesQuery.data?.profiles ?? [])
    .filter((p) => p.id !== selfId)
    .map((p) => ({ id: p.id, name: p.name, category_ids: p.category_ids }));
  const candidateNames = new Set(candidates.map((c) => c.name));

  const groups = (() => {
    const categories = categoriesQuery.data?.categories ?? [];
    const categoryIds = new Set(categories.map((c) => c.id));
    const byCategory = new Map<string, typeof candidates>();
    const unclassified: typeof candidates = [];
    for (const c of candidates) {
      const assigned = [...new Set(c.category_ids)].filter((id) =>
        categoryIds.has(id),
      );
      if (assigned.length === 0) {
        unclassified.push(c);
      } else {
        for (const id of assigned) {
          const arr = byCategory.get(id) ?? [];
          arr.push(c);
          byCategory.set(id, arr);
        }
      }
    }
    const byGojuon = (
      a: (typeof candidates)[number],
      b: (typeof candidates)[number],
    ) => {
      const byName = a.name.localeCompare(b.name, "ja");
      return byName !== 0 ? byName : a.id.localeCompare(b.id);
    };
    const selfCategoryIdSet = new Set(selfCategoryIds);
    const sections = flattenCategoryTree(categories)
      .filter(({ id }) => (byCategory.get(id)?.length ?? 0) > 0)
      .map(({ id, label }) => ({
        key: `cat-${id}`,
        label,
        sameCategory: selfCategoryIdSet.has(id),
        chars: [...(byCategory.get(id) ?? [])].sort(byGojuon),
      }));
    const ordered = [
      ...sections.filter((sec) => sec.sameCategory),
      ...sections.filter((sec) => !sec.sameCategory),
    ];
    if (unclassified.length > 0) {
      const section = {
        key: "cat-none",
        label: "未分類",
        sameCategory: selfCategoryIds.length === 0,
        chars: [...unclassified].sort(byGojuon),
      };
      if (section.sameCategory) ordered.unshift(section);
      else ordered.push(section);
    }
    return ordered;
  })();

  const updateRelation = (idx: number, patch: Partial<CharacterRelation>) =>
    onChange(relations.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  const moveRelation = (idx: number, direction: -1 | 1) => {
    const target = idx + direction;
    if (target < 0 || target >= relations.length) return;
    const next = [...relations];
    const [moved] = next.splice(idx, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    setConfirmDeleteIndex(null);
    onChange(next);
  };
  const deleteRelation = (idx: number) => {
    setConfirmDeleteIndex(null);
    onChange(relations.filter((_, j) => j !== idx));
  };

  return (
    <div className="space-y-3">
      <p className="text-xs" style={{ color: "var(--dim)" }}>
        特定の相手に対する関係性・呼び方・接し方を設定します。既定では同席するグループチャットや小説でのみ反映されます。変更は下の保存ボタンで保存されます。
      </p>
      {profilesQuery.isPending || categoriesQuery.isPending ? (
        <LoadingNote />
      ) : (
        <>
          {relations.length === 0 && (
            <p className="text-sm" style={{ color: "var(--dim)" }}>
              未設定です。「＋ 相手を追加」から追加できます。
            </p>
          )}
          {relations.map((r, i) => {
            const isUnregistered =
              r.target_name.trim() !== "" && !candidateNames.has(r.target_name);
            const addedElsewhere = new Set(
              relations
                .filter((_, j) => j !== i)
                .map((other) => other.target_name)
                .filter((name) => name.trim() !== ""),
            );
            return (
              <div
                key={i}
                className="space-y-2 rounded-xl p-3"
                style={{
                  background: "var(--surface-alt)",
                  border: "1px solid var(--border)",
                }}
              >
                <div className="flex items-center gap-1.5">
                  <select
                    aria-label={`他キャラとの関係${i + 1}の相手`}
                    className="min-w-0 flex-1 rounded-lg px-3 py-2 text-sm"
                    style={inputStyle}
                    value={r.target_name}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      updateRelation(i, {
                        target_name: nextName,
                        // 相手を変えたら他アプリ側の補助IDは引き継がない。
                        // 同じ相手を選び直した場合は元のIDを保持する。
                        target_character_id:
                          nextName === r.target_name
                            ? (r.target_character_id ?? null)
                            : null,
                      });
                    }}
                  >
                    <option value="">相手を選択</option>
                    {isUnregistered && (
                      <option value={r.target_name}>
                        （未登録）{r.target_name}
                      </option>
                    )}
                    {groups.map((group) => (
                      <optgroup key={group.key} label={group.label}>
                        {group.chars.map((c) => (
                          <option
                            key={`${group.key}-${c.id}`}
                            value={c.name}
                            disabled={addedElsewhere.has(c.name)}
                          >
                            {c.name}
                            {addedElsewhere.has(c.name) ? "（追加済み）" : ""}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label={`他キャラとの関係${i + 1}を上へ移動`}
                    disabled={i === 0}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-base font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30"
                    style={{
                      border: "1.5px solid var(--border)",
                      background: "var(--surface)",
                    }}
                    onClick={() => moveRelation(i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`他キャラとの関係${i + 1}を下へ移動`}
                    disabled={i === relations.length - 1}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-base font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30"
                    style={{
                      border: "1.5px solid var(--border)",
                      background: "var(--surface)",
                    }}
                    onClick={() => moveRelation(i, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label={`他キャラとの関係${i + 1}を削除`}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-base font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                    style={{
                      border: "1.5px solid var(--accent)",
                      color: "var(--accent)",
                      background: "var(--surface)",
                    }}
                    onClick={() => {
                      if (r.attitude.trim()) setConfirmDeleteIndex(i);
                      else deleteRelation(i);
                    }}
                  >
                    ×
                  </button>
                </div>
                {confirmDeleteIndex === i && (
                  <div
                    className="ui-pop-in flex flex-wrap items-center gap-2 rounded-lg p-2"
                    style={{
                      background: "var(--surface)",
                      border: "1.5px solid var(--gold)",
                    }}
                    role="alert"
                  >
                    <span className="text-sm font-semibold">
                      「{r.target_name || "相手未選択"}」との関係を削除しますか？
                    </span>
                    <button
                      type="button"
                      aria-label={`他キャラとの関係${i + 1}の削除を確定する`}
                      className="rounded-lg px-3 py-1.5 text-sm font-bold text-white"
                      style={{ background: "var(--accent)" }}
                      onClick={() => deleteRelation(i)}
                    >
                      削除する
                    </button>
                    <button
                      type="button"
                      aria-label={`他キャラとの関係${i + 1}の削除をやめる`}
                      className="rounded-lg px-3 py-1.5 text-sm font-semibold"
                      style={{
                        border: "1px solid var(--border)",
                        background: "var(--surface)",
                      }}
                      onClick={() => setConfirmDeleteIndex(null)}
                    >
                      やめる
                    </button>
                  </div>
                )}
                <div>
                  <label
                    htmlFor={`relation-attitude-${i}`}
                    className="text-sm font-semibold"
                  >
                    関係性・呼び方・接し方
                  </label>
                  <textarea
                    id={`relation-attitude-${i}`}
                    aria-label={`他キャラとの関係${i + 1}の接し方`}
                    className={`${inputCls} mt-1`}
                    style={inputStyle}
                    rows={2}
                    maxLength={2000}
                    value={r.attitude}
                    placeholder="関係性・呼び方・接し方・口調の違い（例：敬愛する主君。「殿」と呼び、常に敬語で話す）"
                    onChange={(e) =>
                      updateRelation(i, { attitude: e.target.value })
                    }
                  />
                </div>
                <label className="flex min-h-9 items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    aria-label={`他キャラとの関係${i + 1}を常時含む`}
                    className="mt-0.5 h-5 w-5 shrink-0"
                    checked={r.always_include}
                    onChange={(e) =>
                      updateRelation(i, { always_include: e.target.checked })
                    }
                  />
                  <span>
                    <span className="font-semibold">
                      常時含む（相手が不在でも設定に含める）
                    </span>
                    <span
                      className="block text-xs"
                      style={{ color: "var(--dim)" }}
                    >
                      主君・家族・相棒など、その場に居なくても常に前提としたい相手向け
                    </span>
                  </span>
                </label>
              </div>
            );
          })}
          <button
            type="button"
            aria-label="他キャラとの関係の相手を追加"
            disabled={relations.length >= 200}
            className="rounded-lg px-3 py-2 text-sm font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              border: "1.5px solid var(--border)",
              background: "var(--surface-alt)",
            }}
            onClick={() =>
              onChange([
                ...relations,
                {
                  target_name: "",
                  target_character_id: null,
                  attitude: "",
                  always_include: false,
                },
              ])
            }
          >
            ＋ 相手を追加
          </button>
        </>
      )}
    </div>
  );
}

// Hierarchical checkbox tree for assigning categories to a profile.
// Ancestor exclusion: checking a category unchecks its ancestors, and
// a category with a checked descendant cannot be checked (disabled) —
// the server applies the same normalization on save.
function CategoryTreeCheckboxes({
  categories,
  selected,
  onChange,
}: {
  categories: Category[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const tree = useMemo(() => buildCategoryTree(categories), [categories]);
  if (categories.length === 0) {
    return (
      <p className="text-sm" style={{ color: "var(--dim)" }}>
        カテゴリはまだありません。一覧の「カテゴリ管理」から作れます。
      </p>
    );
  }
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) {
      next.add(id);
      for (const anc of categoryAncestorIds(categories, id)) next.delete(anc);
    } else {
      next.delete(id);
    }
    onChange([...next]);
  };
  const renderNodes = (nodes: CategoryNode[], depth: number) => (
    <ul className={depth > 0 ? "ml-5 space-y-1" : "space-y-1"}>
      {nodes.map((n) => {
        const id = n.category.id;
        const checked = selected.includes(id);
        const blockedByDescendant =
          !checked &&
          selected.some((s) => categoryDescendantIdSet(categories, id).has(s));
        return (
          <li key={id}>
            <label
              className="flex min-h-9 items-center gap-2 text-sm"
              style={
                blockedByDescendant
                  ? { color: "var(--dim)" }
                  : undefined
              }
            >
              <input
                type="checkbox"
                className="h-5 w-5 shrink-0"
                aria-label={`カテゴリ「${n.category.name}」を付ける`}
                checked={checked}
                disabled={blockedByDescendant}
                onChange={(e) => toggle(id, e.target.checked)}
              />
              <span className="break-all">{n.category.name}</span>
              {blockedByDescendant && (
                <span className="text-xs">（子カテゴリが選択中）</span>
              )}
            </label>
            {n.children.length > 0 && renderNodes(n.children, depth + 1)}
          </li>
        );
      })}
    </ul>
  );
  return renderNodes(tree, 0);
}

// One row of the category manager: name + profile count, with inline
// controls for adding a child, renaming, changing the parent, and
// deleting (children are reparented to this category's parent).
function CategoryManagerRow({
  node,
  categories,
  depth,
  onError,
}: {
  node: CategoryNode;
  categories: Category[];
  depth: number;
  onError: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const c = node.category;
  const [addingChild, setAddingChild] = useState(false);
  const [childName, setChildName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(c.name);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Parent change is staged locally and applied with the save button,
  // like renaming (not immediately on select).
  const [parentId, setParentId] = useState(c.parent_id ?? "");
  useEffect(() => {
    setParentId(c.parent_id ?? "");
  }, [c.parent_id]);
  const parentDirty = parentId !== (c.parent_id ?? "");

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["categories"] });
    void queryClient.invalidateQueries({ queryKey: ["profiles"] });
  };
  const createMut = useMutation({
    mutationFn: async () =>
      await api.createCategory({ name: childName.trim(), parent_id: c.id }),
    onSuccess: () => {
      setChildName("");
      setAddingChild(false);
      invalidate();
    },
    onError: (e) =>
      onError(e instanceof Error ? e.message : "カテゴリの作成に失敗しました。"),
  });
  const updateMut = useMutation({
    mutationFn: async (args: { name?: string; parent_id?: string | null }) =>
      await api.updateCategory({ id: c.id, ...args }),
    onSuccess: () => {
      setRenaming(false);
      invalidate();
    },
    onError: (e) =>
      onError(e instanceof Error ? e.message : "カテゴリの変更に失敗しました。"),
  });
  const deleteMut = useMutation({
    mutationFn: async () => await api.deleteCategory({ id: c.id }),
    onSuccess: () => invalidate(),
    onError: (e) =>
      onError(e instanceof Error ? e.message : "カテゴリの削除に失敗しました。"),
  });

  // Valid parents: everything except this category and its descendants.
  const descendants = categoryDescendantIdSet(categories, c.id);
  const parentOptions = flattenCategoryTree(categories).filter(
    (o) => o.id !== c.id && !descendants.has(o.id),
  );
  const inputCls = "rounded-lg px-2 py-1.5 text-sm";
  const inputStyle = {
    background: "var(--surface)",
    border: "1px solid var(--border)",
  };

  return (
    <li>
      <div
        className="rounded-lg p-2"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        <div className="flex flex-wrap items-center gap-2">
          {renaming ? (
            <>
              <label htmlFor={`cat-rename-${c.id}`} className="sr-only">
                カテゴリ名
              </label>
              <input
                id={`cat-rename-${c.id}`}
                {...FIELDS.updateCategory.name}
                className={`${inputCls} min-w-32 flex-1`}
                style={inputStyle}
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
              />
              <button
                type="button"
                aria-label={`「${c.name}」の名前を保存`}
                className="rounded-lg px-3 py-1.5 text-sm font-bold text-white"
                style={{ background: "var(--accent)" }}
                disabled={!renameText.trim() || updateMut.isPending}
                onClick={() => updateMut.mutate({ name: renameText.trim() })}
              >
                保存
              </button>
              <button
                type="button"
                aria-label="名前の変更をやめる"
                className="rounded-lg px-3 py-1.5 text-sm"
                style={{ border: "1px solid var(--border)" }}
                onClick={() => {
                  setRenameText(c.name);
                  setRenaming(false);
                }}
              >
                やめる
              </button>
            </>
          ) : (
            <>
              <span className="min-w-0 flex-1 break-all text-sm font-semibold">
                {c.name}
                <span
                  className="ml-2 text-xs font-normal"
                  style={{ color: "var(--dim)" }}
                >
                  {c.profile_count}件
                </span>
              </span>
              <button
                type="button"
                aria-label={`「${c.name}」に子カテゴリを追加`}
                className="rounded-lg px-2.5 py-1.5 text-sm"
                style={{ border: "1px solid var(--border)" }}
                onClick={() => setAddingChild((v) => !v)}
              >
                子カテゴリを追加
              </button>
              <button
                type="button"
                aria-label={`「${c.name}」の名前を変更`}
                className="rounded-lg px-2.5 py-1.5 text-sm"
                style={{ border: "1px solid var(--border)" }}
                onClick={() => {
                  setRenameText(c.name);
                  setRenaming(true);
                }}
              >
                名前を変更
              </button>
              <button
                type="button"
                aria-label={`「${c.name}」を削除`}
                className="rounded-lg px-2.5 py-1.5 text-sm font-semibold"
                style={{ border: "1px solid var(--accent)", color: "var(--accent)" }}
                onClick={() => setConfirmingDelete(true)}
              >
                削除
              </button>
            </>
          )}
        </div>
        {!renaming && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label
              htmlFor={`cat-parent-${c.id}`}
              className="text-xs"
              style={{ color: "var(--dim)" }}
            >
              親カテゴリ
            </label>
            <select
              id={`cat-parent-${c.id}`}
              className={`${inputCls} max-w-full flex-1`}
              style={inputStyle}
              value={parentId}
              disabled={updateMut.isPending}
              onChange={(e) => setParentId(e.target.value)}
            >
              <option value="">（親なし）</option>
              {parentOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            {parentDirty && (
              <>
                <button
                  type="button"
                  aria-label={`「${c.name}」の親カテゴリを保存`}
                  className="rounded-lg px-3 py-1.5 text-sm font-bold text-white"
                  style={{ background: "var(--accent)" }}
                  disabled={updateMut.isPending}
                  onClick={() =>
                    updateMut.mutate({
                      parent_id: parentId === "" ? null : parentId,
                    })
                  }
                >
                  {updateMut.isPending ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  aria-label="親カテゴリの変更をやめる"
                  className="rounded-lg px-3 py-1.5 text-sm"
                  style={{ border: "1px solid var(--border)" }}
                  disabled={updateMut.isPending}
                  onClick={() => setParentId(c.parent_id ?? "")}
                >
                  やめる
                </button>
              </>
            )}
          </div>
        )}
        {addingChild && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label htmlFor={`cat-child-${c.id}`} className="sr-only">
              子カテゴリ名
            </label>
            <input
              id={`cat-child-${c.id}`}
              {...FIELDS.createCategory.name}
              className={`${inputCls} min-w-32 flex-1`}
              style={inputStyle}
              placeholder="子カテゴリ名"
              value={childName}
              onChange={(e) => setChildName(e.target.value)}
            />
            <button
              type="button"
              aria-label={`「${c.name}」に子カテゴリを作成`}
              className="rounded-lg px-3 py-1.5 text-sm font-bold text-white"
              style={{ background: "var(--accent)" }}
              disabled={!childName.trim() || createMut.isPending}
              onClick={() => createMut.mutate()}
            >
              作成
            </button>
          </div>
        )}
        {confirmingDelete && (
          <div
            className="ui-pop-in mt-2 rounded-lg p-2 text-sm"
            style={{ background: "var(--surface-alt)" }}
            role="alert"
          >
            <p>
              「{c.name}」を削除します。子カテゴリは
              {c.parent_id
                ? "親カテゴリの下へ移ります"
                : "最上位へ移ります"}
              。このカテゴリが付いたアバターからは外れます。
            </p>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                aria-label={`「${c.name}」の削除を確定`}
                className="rounded-lg px-3 py-1.5 text-sm font-bold text-white"
                style={{ background: "var(--accent)" }}
                disabled={deleteMut.isPending}
                onClick={() => deleteMut.mutate()}
              >
                削除する
              </button>
              <button
                type="button"
                aria-label="削除をやめる"
                className="rounded-lg px-3 py-1.5 text-sm"
                style={{ border: "1px solid var(--border)" }}
                onClick={() => setConfirmingDelete(false)}
              >
                やめる
              </button>
            </div>
          </div>
        )}
      </div>
      {node.children.length > 0 && (
        <ul className="mt-2 ml-4 space-y-2">
          {node.children.map((child) => (
            <CategoryManagerRow
              key={child.category.id}
              node={child}
              categories={categories}
              depth={depth + 1}
              onError={onError}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

// Category management panel (create / rename / reparent / delete),
// shown from the list screen.
function CategoryManager() {
  const queryClient = useQueryClient();
  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => api.listCategories({}),
  });
  const categories = categoriesQuery.data?.categories ?? [];
  const tree = useMemo(() => buildCategoryTree(categories), [categories]);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState("");
  const createMut = useMutation({
    mutationFn: async () =>
      await api.createCategory({ name: newName.trim(), parent_id: null }),
    onSuccess: () => {
      setNewName("");
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["categories"] });
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "カテゴリの作成に失敗しました。"),
  });

  return (
    <section
      aria-label="カテゴリ管理"
      className="ui-fade-in mt-3 rounded-2xl p-3"
      style={{ background: "var(--surface)", border: "1.5px solid var(--border)" }}
    >
      <h2 className="font-display text-base font-bold">カテゴリ管理</h2>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        カテゴリは親子に分けられます。削除すると、子カテゴリはその親の下へ移ります。
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label htmlFor="cat-new-root" className="sr-only">
          新しいカテゴリ名
        </label>
        <input
          id="cat-new-root"
          {...FIELDS.createCategory.name}
          className="min-w-40 flex-1 rounded-lg px-3 py-2 text-sm"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          placeholder="新しいカテゴリ名"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <button
          type="button"
          aria-label="カテゴリを作成"
          className="rounded-lg px-4 py-2 text-sm font-bold text-white"
          style={{ background: "var(--accent)" }}
          disabled={!newName.trim() || createMut.isPending}
          onClick={() => createMut.mutate()}
        >
          カテゴリを作成
        </button>
      </div>
      {error && (
        <p className="mt-2 text-sm" style={{ color: "var(--accent)" }} role="alert">
          {error}
        </p>
      )}
      {categoriesQuery.isPending && <LoadingNote className="mt-3" />}
      {categoriesQuery.data && categories.length === 0 && (
        <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
          カテゴリはまだありません。上の欄から作れます。
        </p>
      )}
      {tree.length > 0 && (
        <ul className="mt-3 space-y-2">
          {tree.map((n) => (
            <CategoryManagerRow
              key={n.category.id}
              node={n}
              categories={categories}
              depth={0}
              onError={setError}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

// The detail screen's category assignment editor. Selection is owned by
// DetailView and saved together with the profile body by the form's save
// buttons — there is no separate category save.
function ProfileCategoryEditor({
  profile,
  selected,
  onChange,
}: {
  profile: Profile;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => api.listCategories({}),
  });
  const categories = categoriesQuery.data?.categories ?? [];
  return (
    <section aria-label="カテゴリ">
      <p className="text-sm font-semibold">カテゴリ（任意）</p>
      {profile.categories.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-xs" style={{ color: "var(--dim)" }}>付いているカテゴリ:</span>
          <CategoryChips paths={profile.categories} />
        </div>
      ) : (
        <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
          カテゴリは付いていません。
        </p>
      )}
      <div className="mt-3">
        {categoriesQuery.isPending ? (
          <LoadingNote />
        ) : (
          <CategoryTreeCheckboxes
            categories={categories}
            selected={selected}
            onChange={onChange}
          />
        )}
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        子カテゴリを選ぶと親は選べません。変更は保存ボタンで一緒に保存されます。
        {categories.length > 0 &&
          "カテゴリの作成・変更は、一覧の「カテゴリ管理」から行えます。"}
      </p>
    </section>
  );
}

// The list screen's display mode and sort order persist server-side
// (ui_settings via getUiSettings/setUiSetting) so a reload restores the
// last-used view. localStorage cannot be used for this: the artifact
// runs in a sandboxed iframe where storage access is denied, so the
// previous localStorage-based persistence silently never saved.
type ListMode = "list" | "focus" | "grid";
type ListSort = "last_used" | "name" | "created";

function ListView({ navigate }: { navigate: (v: View) => void }) {
  const queryClient = useQueryClient();
  const [sort, setSortState] = useState<ListSort>("last_used");
  const [search, setSearch] = useState("");
  const [phrase, setPhrase] = useState<string | null>(null);
  // 今のアバターを取り込む: the Space cannot read the live avatar, so
  // the button shows the canned phrase and the chat side imports it.
  const [showImportPhrase, setShowImportPhrase] = useState(false);
  const [importError, setImportError] = useState("");
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  // First-run guide (shown once, right after the default 「Muse」
  // profile is seeded in a fresh environment): local hide for instant
  // feedback; the server records the dismissal so it never reappears.
  const [guideDismissed, setGuideDismissed] = useState(false);
  const [guideError, setGuideError] = useState("");
  const importRef = useRef<HTMLInputElement>(null);
  // CR-09: display mode. Default is the classic list; focus mode shows one
  // profile large with prev/next arrows. CR-26 adds grid mode (5-column
  // tiles, thumbnail + name only). All modes share the same search/sort
  // state, and focusId survives mode switches.
  const [mode, setModeState] = useState<ListMode>("list");

  // Restore the persisted display mode / sort order once, when the
  // server-side settings arrive. A ref guards the restore so a refetch
  // can never override a choice the user made in this session.
  const uiSettings = useQuery({
    queryKey: ["ui-settings"],
    queryFn: () => api.getUiSettings({}),
    staleTime: Infinity,
  });
  const prefsRestoredRef = useRef(false);
  useEffect(() => {
    if (prefsRestoredRef.current || !uiSettings.data) return;
    prefsRestoredRef.current = true;
    if (uiSettings.data.list_mode) setModeState(uiSettings.data.list_mode);
    if (uiSettings.data.list_sort) setSortState(uiSettings.data.list_sort);
  }, [uiSettings.data]);

  const savePrefMut = useMutation({
    mutationFn: async (args: {
      key: "list_mode" | "list_sort";
      value: string;
    }) => await api.setUiSetting(args),
  });
  const setSort = (v: ListSort) => {
    prefsRestoredRef.current = true;
    setSortState(v);
    savePrefMut.mutate({ key: "list_sort", value: v });
  };
  const setMode = (v: ListMode) => {
    prefsRestoredRef.current = true;
    setModeState(v);
    savePrefMut.mutate({ key: "list_mode", value: v });
  };
  // Category filter: the selected category plus all its descendants
  // (the server expands the set). "" = no filter.
  const [categoryFilter, setCategoryFilter] = useState("");
  const [showCategoryManager, setShowCategoryManager] = useState(false);
  // Phone header: search + create stay on the first row; everything else
  // folds into this menu (always shown inline on wider screens).
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  // 取込 menu (top of the list): JSON import and 今のアバターを取り込む
  // live behind this one button instead of taking two slots in the
  // header row. Closes on item selection, outside click, or Escape.
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const importMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!importMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        importMenuRef.current &&
        !importMenuRef.current.contains(e.target as Node)
      )
        setImportMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setImportMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [importMenuOpen]);
  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => api.listCategories({}),
  });
  const categoryOptions = useMemo(
    () => flattenCategoryTree(categoriesQuery.data?.categories ?? []),
    [categoriesQuery.data],
  );
  const [focusId, setFocusId] = useState<string | null>(null);
  // CR-11: travel direction of the last focus move, driving the
  // slide+fade animation direction in the focus carousel.
  const [focusDir, setFocusDir] = useState<"next" | "prev">("next");

  const list = useQuery({
    queryKey: ["profiles", sort, categoryFilter],
    queryFn: () =>
      api.listProfiles({
        sort,
        ...(categoryFilter ? { category_id: categoryFilter } : {}),
      }),
  });

  // CR-15: recent generation requests are fetched including failed ones
  // (not only open), so failed requests can be dismissed from the list
  // screen too. Open profile_apply requests keep their own 反映待ち panel
  // below; every other deletable request (open or failed) is listed in
  // the 生成リクエスト panel.
  const openGen = useQuery({
    queryKey: ["gen-open"],
    queryFn: () =>
      api.listGenerationRequests({ only_open: false, limit: 30 }),
    // Poll while requests are open so in-app auto-generation
    // completion/failure reflects on the list without a reload.
    refetchInterval: (query) =>
      (query.state.data?.requests ?? []).some(
        (r) => r.status === "pending" || r.status === "processing",
      )
        ? 5000
        : false,
  });
  const openApplies = (openGen.data?.requests ?? []).filter(
    (r) =>
      r.kind === "profile_apply" &&
      (r.status === "pending" || r.status === "processing"),
  );
  const dismissibleGen = (openGen.data?.requests ?? []).filter(
    (r) =>
      canDeleteRequest(r.status) &&
      !(
        r.kind === "profile_apply" &&
        (r.status === "pending" || r.status === "processing")
      ),
  );

  const importMut = useMutation({
    mutationFn: async (json: string) => await api.importProfile({ json }),
    onSuccess: (r) => {
      setImportError("");
      setImportWarnings(r.warnings ?? []);
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
    },
    onError: (e) => {
      setImportWarnings([]);
      setImportError(e instanceof Error ? e.message : "読み込みに失敗しました。");
    },
  });

  const profiles = useMemo(() => {
    const all = list.data?.profiles ?? [];
    const q = search.trim();
    if (!q) return all;
    return all.filter((p) => nameMatchesSearch(p.name, q));
  }, [list.data, search]);

  const active = (list.data?.profiles ?? []).find((p) => p.is_active);
  const rest = profiles.filter((p) => p.id !== active?.id);
  const shownActive =
    active && (!search.trim() || nameMatchesSearch(active.name, search.trim()))
      ? active
      : undefined;
  const defaultProfile = (list.data?.profiles ?? []).find((p) => p.is_default);
  // The switch-request panel lives at the bottom of the card list
  // (user preference). Visibility of a pending switch does not depend
  // on that placement: the profile itself carries a 「切替待ち」 badge
  // in every view, and the panel starts expanded with its open count
  // on the heading while a request is unprocessed, so the copyable
  // phrase stays reachable at the bottom.

  // CR-09: focus navigation runs over the same filtered/sorted sequence
  // the list shows (active profile included). When focusId is unset or no
  // longer in the sequence, focus starts at the active profile (or the
  // first one). Prev/next wrap around at both ends.
  const focusIndex = useMemo(() => {
    if (profiles.length === 0) return 0;
    const byId = profiles.findIndex((p) => p.id === focusId);
    if (byId >= 0) return byId;
    const byActive = profiles.findIndex((p) => p.is_active);
    return byActive >= 0 ? byActive : 0;
  }, [profiles, focusId]);
  const focusProfile = profiles[focusIndex];
  const focusStep = (delta: number) => {
    if (profiles.length === 0) return;
    setFocusDir(delta >= 0 ? "next" : "prev");
    const next =
      profiles[(focusIndex + delta + profiles.length) % profiles.length];
    if (next) setFocusId(next.id);
  };
  // CR-11: neighbours whose card edges peek in on both sides (wrapping
  // around at the ends, same as the navigation itself).
  const focusPrevProfile =
    profiles.length > 1
      ? (profiles[(focusIndex - 1 + profiles.length) % profiles.length] ?? null)
      : null;
  const focusNextProfile =
    profiles.length > 1
      ? (profiles[(focusIndex + 1) % profiles.length] ?? null)
      : null;

  // Arrow keys also move focus (ignored while typing in a field).
  useEffect(() => {
    if (mode !== "focus") return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable)
      )
        return;
      if (e.key === "ArrowLeft") focusStep(-1);
      else if (e.key === "ArrowRight") focusStep(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // focusStep closes over the current sequence/index.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, focusIndex, profiles]);

  const resetMut = useMutation({
    mutationFn: async () =>
      await api.requestSwitch({ profile_id: defaultProfile?.id ?? "" }),
    onSuccess: (r) => {
      setPhrase(r.phrase);
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
    },
  });

  const dismissGuideMut = useMutation({
    mutationFn: async () => await api.dismissFirstRunGuide({}),
    onSuccess: () => {
      setGuideDismissed(true);
      setGuideError("");
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
    },
    onError: (e) =>
      setGuideError(
        e instanceof Error ? e.message : "案内を閉じられませんでした。",
      ),
  });

  // When a switch request is created from any card / tile / focus view
  // (or the reset-to-default button), the canned-phrase box with its
  // copy button appears at the top of this screen, while the button
  // just pressed may sit far down the list. Scroll the page back to
  // the top so the phrase is visible right away. Both calls are made:
  // window.scrollTo covers plain document scrolling, and
  // scrollIntoView on this screen's root reaches the scroller even
  // when the host page is the one that scrolls.
  const topRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!phrase) return;
    const reduce =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior = reduce ? "auto" : "smooth";
    window.scrollTo({ top: 0, behavior });
    topRef.current?.scrollIntoView({ behavior, block: "start" });
  }, [phrase]);

  return (
    <div ref={topRef}>
      {/* Row 1 (all widths): search + create. On phones the rest of the
          controls fold into the その他 menu below; on wider screens they
          form the second row. */}
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="search" className="sr-only">
            名前で検索
          </label>
          <input
            id="search"
            className="w-full rounded-lg px-3 py-2 text-sm"
            style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            placeholder="名前で検索"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <button
          type="button"
          aria-label="新しいアバターを作成"
          className="shrink-0 rounded-lg px-4 py-2 text-sm font-bold text-white"
          style={{ background: "var(--accent)" }}
          onClick={() => navigate({ kind: "create" })}
        >
          ＋ 作成
        </button>
        <button
          type="button"
          aria-label="その他の操作"
          aria-expanded={headerMenuOpen}
          className="shrink-0 rounded-lg px-3 py-2 text-sm font-semibold sm:hidden"
          style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
          onClick={() => {
            setImportMenuOpen(false);
            setHeaderMenuOpen((v) => !v);
          }}
        >
          その他 {headerMenuOpen ? "▲" : "▼"}
        </button>
      </div>

      <div
        className={`${headerMenuOpen ? "ui-pop-in flex" : "hidden"} mt-2 flex-col gap-2 sm:flex sm:flex-row sm:flex-wrap sm:items-center`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div>
            <label htmlFor="sort" className="sr-only">
              並べ替え
            </label>
            <select
              id="sort"
              className="rounded-lg px-2 py-2 text-sm"
              style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
            >
              <option value="last_used">最終使用順</option>
              <option value="name">名前順</option>
              <option value="created">作成順</option>
            </select>
          </div>
          <div>
            <label htmlFor="category-filter" className="sr-only">
              カテゴリで絞り込み
            </label>
            <select
              id="category-filter"
              className="max-w-56 rounded-lg px-2 py-2 text-sm"
              style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
            >
              <option value="">全カテゴリ</option>
              {categoryOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div
            className="inline-flex overflow-hidden rounded-lg"
            style={{ border: "1.5px solid var(--border)" }}
            role="group"
            aria-label="表示の仕方"
          >
            {(
              [
                ["list", "リスト"],
                ["focus", "フォーカス"],
                ["grid", "グリッド"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                aria-label={label}
                aria-pressed={mode === m}
                className="px-3 py-2 text-sm font-bold sm:px-4"
                style={
                  mode === m
                    ? { background: "var(--accent)", color: "var(--accent-ink)" }
                    : { background: "var(--surface)", color: "var(--dim)" }
                }
                onClick={() => setMode(m)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {/* Top of the list keeps only the everyday actions: カテゴリ管理
            and the 取込 menu. ゴミ箱 sits below the card list and above
            the switch-request panel, and デフォルトアバターに戻す at
            the very bottom, away from the other buttons. */}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-label="カテゴリ管理を開く"
            aria-expanded={showCategoryManager}
            className="rounded-lg px-3 py-1.5 text-sm font-semibold"
            style={
              showCategoryManager
                ? { background: "var(--accent)", color: "var(--accent-ink)", border: "1px solid var(--accent)" }
                : { border: "1px solid var(--border)" }
            }
            onClick={() => setShowCategoryManager((v) => !v)}
          >
            カテゴリ管理
          </button>
          <div ref={importMenuRef} className="relative">
            <button
              type="button"
              aria-label="取り込みメニュー"
              aria-haspopup="true"
              aria-expanded={importMenuOpen}
              className="rounded-lg px-3 py-1.5 text-sm font-semibold"
              style={
                importMenuOpen || showImportPhrase
                  ? { background: "var(--accent)", color: "var(--accent-ink)", border: "1px solid var(--accent)" }
                  : { border: "1px solid var(--border)" }
              }
              onClick={() => setImportMenuOpen((v) => !v)}
            >
              取り込み {importMenuOpen ? "▲" : "▼"}
            </button>
            {importMenuOpen && (
              <div
                aria-label="取り込み"
                className="ui-pop-in absolute left-0 top-full z-30 mt-1 flex w-64 max-w-[calc(100vw-2rem)] flex-col gap-1 rounded-xl p-1.5 shadow-lg"
                style={{
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                }}
              >
                <button
                  type="button"
                  aria-label="書き出したファイル（JSON）を読み込む"
                  className="rounded-lg px-3 py-2 text-left text-sm font-semibold transition hover:opacity-80"
                  style={{ background: "var(--surface-alt)" }}
                  onClick={() => {
                    setImportMenuOpen(false);
                    importRef.current?.click();
                  }}
                >
                  ファイルから読み込む（JSON）
                </button>
                <button
                  type="button"
                  aria-label="今のアバターを取り込む"
                  aria-expanded={showImportPhrase}
                  className="rounded-lg px-3 py-2 text-left text-sm font-semibold transition hover:opacity-80"
                  style={
                    showImportPhrase
                      ? { background: "var(--accent)", color: "var(--accent-ink)" }
                      : { background: "var(--surface-alt)" }
                  }
                  onClick={() => {
                    setImportMenuOpen(false);
                    setShowImportPhrase((v) => !v);
                  }}
                >
                  今のアバターを取り込む
                </button>
              </div>
            )}
          </div>
          <input
            ref={importRef}
            type="file"
            accept="application/json,.json"
            aria-label="読み込むファイル（JSON）"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              const text = await file.text();
              importMut.mutate(text);
            }}
          />
        </div>
      </div>
      {list.data?.first_run_guide && !guideDismissed && (
        <section
          aria-label="初回案内"
          className="mt-3 rounded-xl p-4"
          style={{
            background: "var(--surface)",
            border: "1.5px solid var(--gold)",
          }}
        >
          <h2 className="text-base font-bold">
            はじめに：今のアバターを取り込みましょう
          </h2>
          <p className="mt-1 text-sm">
            デフォルトのアバター「Muse」を登録しました。
            今のアバターが「Muse」でない場合は、
            下の文をチャットに貼って取り込んでください。
            取り込んだ後、そのアバターに切り替えると使えます。
            デフォルトのままの場合は、この案内を閉じてそのまま使えます。
          </p>
          <PhraseBox kind="import" phrase={IMPORT_CURRENT_AVATAR_PHRASE} />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="初回案内を閉じる"
              className="rounded-lg px-3 py-1.5 text-sm font-semibold"
              style={{ border: "1px solid var(--border)" }}
              disabled={dismissGuideMut.isPending}
              onClick={() => dismissGuideMut.mutate()}
            >
              案内を閉じる
            </button>
            {guideError && (
              <span className="text-xs font-semibold" style={{ color: "var(--accent)" }}>
                {guideError}
              </span>
            )}
          </div>
        </section>
      )}
      {list.data && (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }} aria-live="polite">
          {search.trim()
            ? `「${search.trim()}」の検索結果: ${profiles.length}件`
            : `表示中: ${profiles.length}件`}
        </p>
      )}
      {importError && (
        <p className="mt-2 text-sm" style={{ color: "var(--accent)" }}>
          {importError}
        </p>
      )}
      {importWarnings.length > 0 && (
        <div
          className="mt-2 rounded-lg px-3 py-2 text-sm"
          style={{
            background: "color-mix(in srgb, var(--gold) 14%, var(--surface))",
            border: "1.5px solid var(--gold)",
          }}
          role="status"
        >
          <p className="font-bold">
            読み込みは完了しましたが、形式が合わない項目を調整しました。
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {importWarnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {phrase && <PhraseBox phrase={phrase} />}
      {showImportPhrase && (
        <PhraseBox kind="import" phrase={IMPORT_CURRENT_AVATAR_PHRASE} />
      )}
      {importMut.isPending && (
        <LoadingNote text="取り込み中…" className="mt-3" />
      )}

      {showCategoryManager && <CategoryManager />}

      {list.isPending && <LoadingNote className="mt-10 justify-center" />}
      {list.error && (
        <p className="mt-6 text-sm" style={{ color: "var(--accent)" }}>
          読み込みに失敗しました。再度お試しください。
        </p>
      )}
      {list.data && list.data.profiles.length === 0 && !categoryFilter && (
        <p className="mt-6 text-sm" style={{ color: "var(--dim)" }}>
          アバターがまだありません。「＋ 作成」から作れます。
        </p>
      )}
      {list.data && search.trim() && profiles.length === 0 && (
        <div
          className="mt-6 rounded-xl p-4 text-center"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
        >
          <p className="text-sm font-semibold">
            「{search.trim()}」に一致するアバターはありません
          </p>
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
            検索語を変えるか、検索を消して全て表示してください。
          </p>
          <button
            type="button"
            aria-label="検索を消す"
            className="mt-3 rounded-lg px-4 py-2 text-sm font-bold text-white"
            style={{ background: "var(--accent)" }}
            onClick={() => setSearch("")}
          >
            検索を消す
          </button>
        </div>
      )}
      {list.data && !search.trim() && categoryFilter && profiles.length === 0 && (
        <p className="mt-6 text-sm" style={{ color: "var(--dim)" }}>
          このカテゴリ（子カテゴリを含む）のアバターはありません。絞り込みを解除するか、アバターの詳細でカテゴリを付けてください。
        </p>
      )}

      {mode === "focus" && focusProfile && (
        <FocusView
          profile={focusProfile}
          index={focusIndex}
          total={profiles.length}
          direction={focusDir}
          prevProfile={focusPrevProfile}
          nextProfile={focusNextProfile}
          onPrev={() => focusStep(-1)}
          onNext={() => focusStep(1)}
          onOpen={() => navigate({ kind: "detail", id: focusProfile.id })}
          onPhrase={(ph) => setPhrase(ph)}
        />
      )}

      {mode === "grid" && profiles.length > 0 && (
        <GridView
          profiles={profiles}
          onOpen={(id) => navigate({ kind: "detail", id })}
          onPhrase={(ph) => setPhrase(ph)}
        />
      )}

      {/* CR-10: the active profile uses the SAME unified ProfileCard as
          every other profile (same fixed height, whole-image frame,
          theme color) — it is only marked 使用中 inside the card. */}
      {mode === "list" && shownActive && (
        <section aria-label="使用中のアバター" className="ui-fade-in mt-4">
          <ProfileCard
            profile={shownActive}
            onOpen={() => navigate({ kind: "detail", id: shownActive.id })}
            onPhrase={(ph) => setPhrase(ph)}
          />
        </section>
      )}

      {mode === "list" && (
        <div className="ui-fade-in mt-4 space-y-3">
          {rest.map((p) => (
            <ProfileCard
              key={p.id}
              profile={p}
              onOpen={() => navigate({ kind: "detail", id: p.id })}
              onPhrase={(ph) => setPhrase(ph)}
            />
          ))}
        </div>
      )}

      {/* ゴミ箱 sits below the card list and above the request panels,
          instead of in the header row. */}
      <div className="mt-6 flex flex-wrap gap-2">
        <button
          type="button"
          aria-label="ゴミ箱を開く"
          className="rounded-lg px-3 py-1.5 text-sm"
          style={{ border: "1px solid var(--border)" }}
          onClick={() => navigate({ kind: "trash" })}
        >
          ゴミ箱
        </button>
      </div>

      {/* Request panels sit below the card list (and ゴミ箱) in every
          display mode. */}
      {list.data && (
        <SwitchStatusPanel
          requests={list.data.switch_requests}
          onRequestDeleted={(r) => {
            // The top phrase box belongs to the request just created;
            // when that request is deleted, its phrase goes with it.
            if (phrase !== null && phrase === r.phrase) setPhrase(null);
          }}
        />
      )}

      {openApplies.length > 0 && (
        <CollapsiblePanel
          title="今のアバターへの反映待ち"
          count={openApplies.length}
          ariaLabel="今のアバターへの反映待ち"
        >
          <ul className="mt-2 space-y-2">
            {openApplies.map((r) => (
              <li
                key={r.id}
                className="rounded-xl p-3"
                style={{
                  background: "var(--surface)",
                  border: "1.5px solid var(--gold)",
                }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="inline-block rounded-full px-2 py-0.5 text-xs font-bold text-white"
                    style={{ background: "var(--gold)" }}
                  >
                    ⏳ 反映待ち
                  </span>
                  <span className="text-sm font-semibold">
                    {r.profile_name ?? "（名前不明のアバター）"}
                  </span>
                  <StatusChip status={r.status} />
                  <span className="text-xs" style={{ color: "var(--dim)" }}>
                    {fmtDate(r.created_at)}
                  </span>
                  <span className="ml-auto">
                    <RequestDeleteButton
                      ariaSubject={`「${r.profile_name ?? "名前不明のアバター"}」の今のアバターへの反映`}
                      deleteFn={async () =>
                        await api.deleteGenerationRequest({ request_id: r.id })
                      }
                    />
                  </span>
                </div>
                <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
                  「保存して今すぐ反映」の分です。下の文をチャットに貼ると反映されます。
                </p>
                {r.phrase && <PhraseBox phrase={r.phrase} kind="apply" />}
              </li>
            ))}
          </ul>
        </CollapsiblePanel>
      )}

      {/* CR-15: every other deletable generation request (open or failed,
          any kind except the open profile_apply ones shown above) can be
          discarded from here. Completed requests are history and are not
          listed. */}
      {dismissibleGen.length > 0 && (
        <CollapsiblePanel
          title="実行待ち・失敗の記録"
          count={dismissibleGen.length}
          ariaLabel="実行待ち・失敗の記録"
        >
          <ul className="mt-2 space-y-2">
            {dismissibleGen.map((r) => (
              <li
                key={r.id}
                className="rounded-xl p-3"
                style={{
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">
                    {genKindLabel(r.kind)}
                  </span>
                  <span className="text-sm">
                    {r.profile_name ?? "（名前不明のアバター）"}
                  </span>
                  <StatusChip status={r.status} />
                  <span className="text-xs" style={{ color: "var(--dim)" }}>
                    {fmtDate(r.created_at)}
                  </span>
                  <span className="ml-auto">
                    <RequestDeleteButton
                      ariaSubject={`「${r.profile_name ?? "名前不明のアバター"}」の${genKindLabel(r.kind)}の記録`}
                      deleteFn={async () =>
                        await api.deleteGenerationRequest({ request_id: r.id })
                      }
                    />
                  </span>
                </div>
                {r.status === "failed" && (
                  <p className="mt-1 text-sm" style={{ color: "var(--accent)" }}>
                    <FailureReason
                      reason={r.reason}
                      message={`${genKindLabel(r.kind)}に失敗しました。作り直すか、この記録を削除してください。`}
                    />
                  </p>
                )}
                {(r.status === "pending" || r.status === "processing") && (
                  <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
                    自動で実行しています。削除すると取り消されます。
                  </p>
                )}
              </li>
            ))}
          </ul>
        </CollapsiblePanel>
      )}

      {/* デフォルトアバターに戻す sits alone at the very bottom,
          separated by a divider and generous spacing so it is not
          tapped by mistake. On success the phrase box appears at the
          top and the page scrolls there (see the phrase effect
          above). */}
      {defaultProfile && !defaultProfile.is_active && (
        <div
          className="mt-12 border-t pb-2 pt-6"
          style={{ borderColor: "var(--border)" }}
        >
          <button
            type="button"
            aria-label="デフォルトアバターに戻す"
            className="rounded-lg px-3 py-1.5 text-sm font-semibold"
            style={{ border: "1px solid var(--border)" }}
            disabled={resetMut.isPending}
            onClick={() => resetMut.mutate()}
          >
            デフォルトアバターに戻す
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create wizard
// ---------------------------------------------------------------------------

// CR-24: 「キャラチャットに反映する」 checkbox for the create/edit
// forms. The reflection destination is discovered by the server under
// the receiver interop contract (a getAvatarReceiverInfo
// self-introduction, or the legacy import interface) — never a fixed
// app. While the status is loading the checkbox stays off and
// disabled; when a target exists it is auto-checked (the caller
// computes the effective checked state) and shows 「自動反映可能」;
// when none exists it stays off and disabled with 「自動反映不可」,
// and saving is completely unaffected.
type CharaSyncStatus = {
  available: boolean;
  target_slug: string | null;
  target_name: string | null;
  discovery_method: "handshake" | "legacy" | null;
};

function CharaChatSyncField({
  status,
  checked,
  onChange,
  lastSyncedAt,
}: {
  status: CharaSyncStatus | undefined;
  checked: boolean;
  onChange: (v: boolean) => void;
  lastSyncedAt?: string | null;
}) {
  const loading = status === undefined;
  const available = !!status?.available;
  const targetLabel = status?.target_name ?? status?.target_slug ?? null;
  return (
    <fieldset
      className="rounded-xl p-3"
      style={{ border: "1.5px solid var(--teal)", background: "var(--surface)" }}
    >
      <legend className="font-display px-1 text-base font-bold">
        キャラチャットへの反映
      </legend>
      <label className="flex min-h-9 items-center gap-2 text-sm font-semibold">
        <input
          type="checkbox"
          aria-label="キャラチャットに反映する"
          className="h-5 w-5 shrink-0"
          checked={available && checked}
          disabled={!available}
          onChange={(e) => onChange(e.target.checked)}
        />
        キャラチャットに反映する
        {loading ? (
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold"
            style={{ border: "1.5px solid var(--border)", color: "var(--dim)" }}
          >
            <Spinner size={11} />
            確認中…
          </span>
        ) : available ? (
          <span
            className="rounded-full px-2 py-0.5 text-xs font-bold text-white"
            style={{ background: "var(--teal)" }}
          >
            反映できます
          </span>
        ) : (
          <span
            className="rounded-full px-2 py-0.5 text-xs font-bold"
            style={{ border: "1.5px solid var(--accent)", color: "var(--accent)" }}
          >
            反映できません
          </span>
        )}
      </label>
      {loading ? null : available ? (
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          チェックしたまま保存すると{targetLabel ? `「${targetLabel}」` : "キャラチャット"}へ自動で反映されます。
          {lastSyncedAt
            ? `前回反映した日時: ${fmtDate(lastSyncedAt)}`
            : "まだ反映されていません。"}
        </p>
      ) : (
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          キャラチャットが見つからないため使えません。保存には影響しません。
        </p>
      )}
    </fieldset>
  );
}

function CreateView({ navigate }: { navigate: (v: View) => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<FormState>(emptyForm());
  const [showOptional, setShowOptional] = useState(false);
  const [imageMode, setImageMode] = useState<"upload" | "url" | "elements" | "none">("none");
  // 画像指定タブ（アップロード／外見の特徴）。タブ切替で imageMode を
  // 連動させるが、選択ファイル・要素入力の値は保持する。画像URL入力中
  // はタブが非活性になり、URLを空に戻すとタブ側のモードへ復帰する。
  const [imageTab, setImageTab] = useState<"upload" | "elements">("upload");
  const [pendingUpload, setPendingUpload] = useState<{
    dataBase64: string;
    mimeType: "image/png" | "image/jpeg" | "image/webp";
    preview: string;
  } | null>(null);
  const [imageUrl, setImageUrl] = useState("");
  const [nameError, setNameError] = useState("");
  const [saveError, setSaveError] = useState("");
  // 自動生成プレビュー方式: 「自動生成」は保存せずプレビューを作り、
  // 保存で採用される。
  const preview = useAutoGenerationPreview();
  const [saving, setSaving] = useState(false);
  // CR-24: chara-chat auto-sync. The status query asks the server
  // whether a receiver app was discovered in this environment; the
  // checkbox follows availability (auto-checked) until the user
  // explicitly toggles it (syncOverride).
  const charaStatus = useQuery({
    queryKey: ["chara-sync-status"],
    queryFn: () => api.getCharaChatSyncStatus({}),
  });
  const [syncOverride, setSyncOverride] = useState<boolean | null>(null);
  const syncChecked = syncOverride ?? charaStatus.data?.available ?? false;
  // Category assignment for the new profile (local ids; the server
  // applies ancestor exclusion on save).
  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => api.listCategories({}),
  });
  const [categoryIds, setCategoryIds] = useState<string[]>([]);
  // Draft image generation (「画像を生成」 next to the element
  // specification): runs before the profile exists; the ready
  // preview is registered as the representative image on save.
  // Saving / switching without generating saves the profile
  // imageless — the warnings below say so. The state is server-side,
  // so leaving and returning restores generating/ready/failed.
  const draftImageQuery = useQuery({
    queryKey: ["draft-image"],
    queryFn: () => api.getDraftImageGeneration({}),
    refetchInterval: (query) =>
      query.state.data?.draft?.status === "generating" ? 3000 : false,
  });
  const draftImage = draftImageQuery.data?.draft ?? null;
  const draftGenerating = draftImage?.status === "generating";
  const draftReady = draftImage?.status === "ready";
  const elementsFilled = elementsFilledOf(form.elements);
  const draftStale =
    draftReady && !elementsEqual(form.elements, draftImage.elements);
  const draftGenMut = useMutation({
    mutationFn: async () =>
      await api.startDraftImageGeneration({
        elements: form.elements,
        name: form.name.trim() || undefined,
      }),
    onSuccess: () => {
      setSaveError("");
      void queryClient.invalidateQueries({ queryKey: ["draft-image"] });
    },
    onError: (e) =>
      setSaveError(
        e instanceof Error ? e.message : "画像生成を開始できませんでした。",
      ),
  });
  const draftDiscardMut = useMutation({
    mutationFn: async () => await api.discardDraftImageGeneration({}),
    onSuccess: () => {
      setSaveError("");
      void queryClient.invalidateQueries({ queryKey: ["draft-image"] });
    },
    onError: (e) =>
      setSaveError(
        e instanceof Error ? e.message : "プレビュー画像の破棄に失敗しました。",
      ),
  });
  // Unsaved create-form draft, persisted server-side like the edit
  // draft: leaving the screen (or a reload while draft generation
  // completes) restores the input, elements included. The selected
  // upload file itself is not persisted.
  const createDraftQuery = useQuery({
    queryKey: ["create-draft"],
    queryFn: () => api.getCreateDraft({}),
    staleTime: Infinity,
  });
  const createDraftRestoredRef = useRef(false);
  const createSavedRef = useRef(false);
  const lastPersistedCreateDraftRef = useRef<string | null | undefined>(
    undefined,
  );
  useEffect(() => {
    if (createDraftRestoredRef.current || createDraftQuery.isPending)
      return;
    createDraftRestoredRef.current = true;
    const raw = createDraftQuery.data?.draft;
    if (!raw) return;
    try {
      const draft = JSON.parse(raw) as {
        v: 1;
        form: FormState;
        imageMode: "upload" | "url" | "elements" | "none";
        imageTab: "upload" | "elements";
        imageUrl: string;
        categoryIds: string[];
        syncOverride: boolean | null;
        showOptional: boolean;
        previewGroup?: string | null;
        previewSnapshot?: string | null;
      };
      if (draft?.v !== 1 || !draft.form) return;
      const restoredForm = normalizeDraftForm(draft.form, true);
      setForm({
        ...emptyForm(),
        ...restoredForm,
        elements: normalizeElements(restoredForm.elements),
      });
      setImageTab(draft.imageTab === "elements" ? "elements" : "upload");
      setImageMode(
        draft.imageMode === "elements" || draft.imageMode === "url"
          ? draft.imageMode
          : "none",
      );
      setImageUrl(draft.imageUrl ?? "");
      setCategoryIds(draft.categoryIds ?? []);
      setSyncOverride(draft.syncOverride ?? null);
      setShowOptional(!!draft.showOptional);
      preview.restore(
        draft.previewGroup ?? null,
        draft.previewSnapshot ?? null,
      );
      lastPersistedCreateDraftRef.current = raw;
    } catch {
      // A broken draft is ignored; the empty form loads as usual.
    }
  }, [createDraftQuery.isPending, createDraftQuery.data]);
  useEffect(() => {
    if (!createDraftRestoredRef.current || createSavedRef.current)
      return;
    const draft = {
      v: 1 as const,
      form,
      imageMode,
      imageTab,
      imageUrl,
      categoryIds,
      syncOverride,
      showOptional,
      previewGroup: preview.group,
      previewSnapshot: preview.snapshot,
    };
    const empty = {
      v: 1 as const,
      form: emptyForm(),
      imageMode: "none" as const,
      imageTab: "upload" as const,
      imageUrl: "",
      categoryIds: [] as string[],
      syncOverride: null,
      showOptional: false,
      previewGroup: null,
      previewSnapshot: null,
    };
    const target =
      JSON.stringify(draft) === JSON.stringify(empty)
        ? null
        : JSON.stringify(draft);
    if (target === lastPersistedCreateDraftRef.current) return;
    const t = setTimeout(() => {
      if (createSavedRef.current) return;
      if (target === lastPersistedCreateDraftRef.current) return;
      void api
        .saveCreateDraft({ draft: target })
        .then(() => {
          lastPersistedCreateDraftRef.current = target;
        })
        .catch(() => undefined);
    }, 700);
    return () => clearTimeout(t);
  }, [form, imageMode, imageTab, imageUrl, categoryIds, syncOverride, showOptional, preview.group, preview.snapshot]);
  const resetCreateForm = () => {
    setForm(emptyForm());
    setImageMode("none");
    setImageTab("upload");
    setPendingUpload(null);
    setImageUrl("");
    setCategoryIds([]);
    setSyncOverride(null);
    setShowOptional(false);
    setNameError("");
    setSaveError("");
    lastPersistedCreateDraftRef.current = null;
    void api.saveCreateDraft({ draft: null }).catch(() => undefined);
    if (preview.group) void preview.discard();
    if (draftImage) draftDiscardMut.mutate();
  };
  // 画像指定の相互排他: 画像URL（参考資料）入力中はアップロードと
  // 外見の特徴を非活性にし、アップロード選択中・外見の特徴入力中は
  // 画像URL欄を非活性にする（ProfileFormFields 側で判定）。排他判定は
  // タブの選択ではなく実際に値があるかで行うため、外見の特徴タブ表示中
  // でも選択済みファイルがあれば画像URL欄は非活性のままになる。
  const imageUrlSpecified = imageUrl.trim().length > 0;
  const uploadSelected = !!pendingUpload;

  // CR-10: live theme-color acquisition while creating. When a base
  // image is chosen (upload preview or a readable URL), its dominant
  // color becomes the theme color (auto) so the user can confirm it in
  // the カードの色 section before saving; without an image, the color
  // is inferred from the appearance elements. A manual pick is never
  // touched by either path.
  const themeSourceRef = useRef(form.themeColorSource);
  themeSourceRef.current = form.themeColorSource;
  useEffect(() => {
    const src =
      imageMode === "upload"
        ? (pendingUpload?.preview ?? null)
        : imageMode === "url" && imageUrl.trim()
          ? imageUrl.trim()
          : imageMode === "elements" && draftReady
            ? (draftImage?.url ?? null)
            : null;
    if (!src) return;
    let cancelled = false;
    void extractDominantColor(src).then((hex) => {
      if (cancelled || !hex) return;
      if (themeSourceRef.current === "manual") return;
      setForm((prev) =>
        prev.themeColorSource === "manual" || prev.themeColor === hex
          ? prev
          : { ...prev, themeColor: hex, themeColorSource: "auto" },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [pendingUpload?.preview, imageMode, imageUrl, draftReady, draftImage?.url]);
  useEffect(() => {
    if ((imageMode === "upload" && pendingUpload) || (imageMode === "url" && imageUrl.trim()) || (imageMode === "elements" && draftReady)) return;
    if (themeSourceRef.current === "manual") return;
    const derived = deriveThemeColorFromElements(form.elements);
    setForm((prev) => {
      if (prev.themeColorSource === "manual") return prev;
      const next = derived ?? DEFAULT_THEME_COLOR;
      const nextSource: ThemeColorSource = derived ? "auto" : "default";
      if (prev.themeColor === next && prev.themeColorSource === nextSource)
        return prev;
      return { ...prev, themeColor: next, themeColorSource: nextSource };
    });
  }, [form.elements, imageMode, pendingUpload, imageUrl, draftReady]);

  // 自動生成プレビュー方式: save only saves (no auto-generation is
  // started, no switch request — switch issuance lives on the list
  // cards). If an auto-generation preview exists, saving adopts its
  // completed items into the new profile; items still generating or
  // failed are not applied, and the preview group is handed to the
  // edit screen's draft so they can be adopted by a later save there.
  async function save() {
    if (!form.name.trim()) {
      setNameError("名前は必須です。");
      return;
    }
    if (imageMode === "url" && imageUrl.trim() && !/^https?:\/\//.test(imageUrl.trim())) {
      setSaveError("画像URLの形式が正しくありません。");
      return;
    }
    if (draftGenerating) {
      setSaveError(
        "画像を生成中です。完了を待つか、生成を中止してから保存してください。",
      );
      return;
    }
    // Saving never generates an image: with element specification
    // but no ready draft preview, the profile is saved imageless
    // (the warnings on this screen say so beforehand).
    setSaving(true);
    setSaveError("");
    try {
      const registerDraftImage = imageMode === "elements" && draftReady;
      const effectiveImageMode =
        imageMode === "url" && !imageUrl.trim()
          ? "none"
          : imageMode === "elements" && !elementsFilled && !registerDraftImage
            ? "none"
            : imageMode;
      const data = formToData({
        ...form,
        imageBaseType:
          effectiveImageMode === "elements" ? "elements" : effectiveImageMode === "none" ? "none" : "image",
        imageRef:
          effectiveImageMode === "url" ? imageUrl : form.imageRef,
      });
      // CR-10: final theme acquisition at save time — if the user did
      // not pick a color manually and a base image exists, extract its
      // dominant color now (the live effect usually already did; this
      // covers a just-pasted URL). The same candidate is passed to the
      // image registration calls below, which re-apply it server-side.
      let themeCandidate: string | null = null;
      if (form.themeColorSource !== "manual") {
        const srcForColor =
          effectiveImageMode === "upload"
            ? (pendingUpload?.preview ?? "")
            : effectiveImageMode === "url"
              ? imageUrl.trim()
              : registerDraftImage
                ? (draftImage?.url ?? "")
                : "";
        if (srcForColor) {
          themeCandidate = await extractDominantColor(srcForColor);
          if (themeCandidate) {
            data.theme_color = themeCandidate;
            data.theme_color_source = "auto";
          }
        }
      }
      // Initial preparation hints: server will recompute, but set greeting pending
      data.preparation = {
        image: effectiveImageMode === "none" || (effectiveImageMode === "elements" && !registerDraftImage) ? "none" : "done",
        link_summary: form.bgLinks.some((l) => l.trim()) ? "pending" : "none",
        greeting: "pending",
        video: form.bgVideoUrls.some((l) => l.trim()) ? "pending" : "none",
        status: "preparing",
      };
      const created = await api.createProfile({ name: form.name.trim(), data, favorite: form.favorite, sync_to_chara_chat: syncChecked, category_ids: categoryIds, register_draft_image: registerDraftImage });
      const id = created.id;
      if (effectiveImageMode === "upload" && pendingUpload) {
        await api.uploadImage({
          profile_id: id,
          data_base64: pendingUpload.dataBase64,
          mime_type: pendingUpload.mimeType,
          make_primary: true,
          theme_color_candidate: themeCandidate,
        });
      }
      const urlToRegister = effectiveImageMode === "url" ? imageUrl.trim() : "";
      if (urlToRegister.length > 0) {
        await api.addImageByUrl({
          profile_id: id,
          url: urlToRegister,
          make_primary: true,
          theme_color_candidate: themeCandidate,
        });
      }
      // 自動生成プレビュー方式: neither this save nor createProfile
      // queues link_summary / trial_conversation / flavor_examples /
      // video_transcript. A preview made with 「自動生成」 is adopted
      // here, after the image registration and before the chara-chat
      // sync queueing, so the reflection carries the adopted content.
      // An adoption failure does not undo the creation: the preview
      // group is handed to the edit screen (below), where saving
      // again adopts it.
      let previewRemaining = false;
      if (preview.group) {
        try {
          const applied = await preview.applyAndSettle(id);
          previewRemaining = (applied?.remaining ?? []).some(
            (r) => r.status === "pending" || r.status === "processing",
          );
        } catch {
          previewRemaining = true;
        }
      }
      // R-4 (CR-24): createProfile only stores the sync preference —
      // the chara_chat_sync request is queued HERE, after the image
      // registration follow-up step has completed. A failure of this
      // call does not fail the creation; the sync simply stays
      // unqueued.
      if (syncChecked) {
        try {
          await api.createGenerationRequest({
            profile_id: id,
            kind: "chara_chat_sync",
            payload: "{}",
          });
        } catch {
          // Best-effort: creation stands without the sync queue.
        }
      }
      if (previewRemaining && preview.group) {
        // Hand the still-generating preview to the edit screen: its
        // draft carries the group, so the preview shows there and a
        // later save adopts the completed items.
        const editDraft = {
          v: 1 as const,
          form,
          baselineFormJson: JSON.stringify(form),
          categoryIds,
          baselineCategoryIds: categoryIds,
          syncOverride,
          memoryChoice: "keep" as const,
          previewGroup: preview.group,
          previewSnapshot: preview.snapshot,
        };
        await api
          .saveEditDraft({
            profile_id: id,
            draft: JSON.stringify(editDraft),
          })
          .catch(() => undefined);
      }
      createSavedRef.current = true;
      lastPersistedCreateDraftRef.current = null;
      queryClient.setQueryData(["create-draft"], { draft: null });
      void api.saveCreateDraft({ draft: null }).catch(() => undefined);
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
      void queryClient.invalidateQueries({ queryKey: ["draft-image"] });
      navigate({ kind: "detail", id });
    } catch (e) {
      setSaveError(
        e instanceof Error ? e.message : "保存に失敗しました。もう一度お試しください。",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <div className="flex items-center gap-2">
        <button type="button" aria-label="一覧に戻る" className="rounded-lg px-3 py-2 text-sm" style={{ border: "1px solid var(--border)" }} onClick={() => navigate({ kind: "list" })}>← 一覧</button>
        <h2 className="font-display text-xl font-bold">新しいアバターを作成</h2>
      </div>
      <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>名前だけ必須です。入力内容は自動で下書き保存されます。口調・特徴は「自動生成」でプレビューを作り、保存で採用できます。</p>
      <div className="mt-2">
        <button type="button" aria-label="入力を消す" className="rounded-lg px-3 py-1.5 text-xs font-bold" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={resetCreateForm}>入力を消す</button>
      </div>
      <p className="mt-3 rounded-xl p-3 text-xs leading-relaxed" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>{IMAGE_NOTICE}</p>

      <div className="mt-4 space-y-6">
        <ProfileFormFields
          form={form}
          setForm={setForm}
          showOptional={showOptional}
          onToggleOptional={() => setShowOptional(!showOptional)}
          hasImage={imageMode === "upload" || imageMode === "url"}
          imageUrl={imageUrl}
          uploadSelected={uploadSelected}
          imageTab={imageTab}
          onImageTabChange={(tab) => {
            setImageTab(tab);
            setImageMode(tab === "elements" ? "elements" : pendingUpload ? "upload" : "none");
          }}
          elementsNote="「画像を生成」で画像を作ってプレビュー表示します。保存すると代表画像になります。保存だけでは作られません。"
          elementsChanged={imageMode === "elements" && elementsFilled && !draftReady && !draftGenerating}
          elementsChangedNote="⚠ 画像はまだ作られていません。このまま保存すると画像なしで保存されます。作る場合は下の「画像を生成」を押してください。"
          elementsSlot={
            <ImageGenerationPanel
              status={draftImage?.status ?? null}
              previewUrl={draftImage?.url ?? null}
              error={draftImage?.error ?? null}
              elementsFilled={elementsFilled}
              description="この指定で画像を作り、プレビュー表示します。保存すると代表画像になります。"
              readyNote="生成プレビュー（保存すると代表画像になります）"
              staleWarning={
                draftStale
                  ? "⚠ 外見の特徴が変わっています。プレビューは変更前の指定で作られた画像で、このまま保存すると代表画像になります。作り直す場合は「画像を生成」を押してください。"
                  : null
              }
              generatingNote="生成中です（数十秒かかる場合があります）。完了するとプレビューが表示されます。生成が終わるまで保存できません。"
              generatePending={draftGenMut.isPending}
              onGenerate={() => draftGenMut.mutate()}
              onDiscard={() => draftDiscardMut.mutate()}
              discardPending={draftDiscardMut.isPending}
              previewAlt="生成した画像のプレビュー"
            />
          }
          onImageUrlChange={(v) => {
            setImageUrl(v);
            if (v.trim()) setImageMode("url");
            else if (imageMode === "url")
              setImageMode(imageTab === "elements" ? "elements" : pendingUpload ? "upload" : "none");
          }}
          appearanceSlot={
            <div className="space-y-3">
              <div>
                <span className="text-sm font-semibold">画像ファイル（PNG/JPG/WebP・10MBまで）</span>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <label htmlFor="c-upload" aria-disabled={imageUrlSpecified} className={`${uploadButtonClass} ${imageUrlSpecified ? "cursor-not-allowed opacity-50" : ""}`} style={{ background: "var(--accent)", color: "var(--accent-ink)", border: "1.5px solid var(--accent)" }}>
                    <UploadIcon />
                    画像ファイルを選ぶ
                  </label>
                  <input id="c-upload" type="file" accept="image/png,image/jpeg,image/webp" aria-label="画像ファイルをアップロード" className="sr-only" disabled={imageUrlSpecified} onChange={async (e) => { const file = e.target.files?.[0]; e.target.value = ""; if (!file) return; const { dataBase64, mimeType } = await fileToBase64(file); if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp") { setSaveError("対応形式は PNG / JPG / WebP です。"); return; } setPendingUpload({ dataBase64, mimeType, preview: URL.createObjectURL(file) }); setImageMode("upload"); }} />
                  <span className="text-sm" style={{ color: "var(--dim)" }}>{uploadSelected ? "選択済みです（保存時に登録）" : imageUrlSpecified ? "画像URLを指定しているため使えません" : "まだ選ばれていません"}</span>
                  {uploadSelected && (
                    <button type="button" aria-label="アップロードする画像の選択を取り消す" className="rounded-lg px-3 py-1.5 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={() => { setPendingUpload(null); setImageMode("none"); }}>選択を取り消す</button>
                  )}
                </div>
                {uploadSelected && pendingUpload && <img src={pendingUpload.preview} alt="アップロードする画像のプレビュー" className="mt-2 h-32 w-32 rounded-xl object-contain" style={{ background: "var(--surface-alt)" }} />}
              </div>
              {!uploadSelected && !imageUrlSpecified && (
                <p className="text-sm" style={{ color: "var(--dim)" }}>画像なしでも保存できます。あとから詳細で追加できます。</p>
              )}
            </div>
          }
          categorySlot={
            <div className="space-y-2">
              <p className="text-sm font-semibold">カテゴリ（任意）</p>
              {categoriesQuery.isPending ? (
                <LoadingNote />
              ) : (
                <CategoryTreeCheckboxes
                  categories={categoriesQuery.data?.categories ?? []}
                  selected={categoryIds}
                  onChange={setCategoryIds}
                />
              )}
              {(categoriesQuery.data?.categories ?? []).length > 0 && (
                <p className="text-xs" style={{ color: "var(--dim)" }}>
                  子カテゴリを選ぶと親は選べません。カテゴリの作成・変更は、一覧の「カテゴリ管理」から行えます。
                </p>
              )}
            </div>
          }
          optionsSlot={
            <CharaChatSyncField
              status={charaStatus.data}
              checked={syncChecked}
              onChange={(v) => setSyncOverride(v)}
            />
          }
          afterCharacterSlot={
            <AutoGenerationPanel
              onRun={() =>
                void preview.start(
                  null,
                  form.name.trim(),
                  formToData(form),
                  JSON.stringify(form),
                )
              }
              running={false}
              starting={preview.starting}
              disabled={saving || !form.name.trim()}
              notGeneratedLabels={
                preview.requests.length > 0
                  ? []
                  : [
                      ...(form.bgLinks.some((l) => l.trim())
                        ? ["参考リンクのまとめ"]
                        : []),
                      ...(form.bgText.trim() ||
                      form.bgLinks.some((l) => l.trim())
                        ? ["挨拶の例・口調・反応・振る舞いの特徴"]
                        : []),
                      ...(form.flavorTraits.some((t) =>
                        traitNeedsAutoExamples(t),
                      )
                        ? ["反応・振る舞いの特徴の発話例"]
                        : []),
                      ...(form.bgVideoUrls.some((l) => l.trim())
                        ? ["参考動画の取り込み"]
                        : []),
                    ]
              }
              failedItems={[]}
              note="押しても保存されず、アバターもカードも作られません。手で直した項目は上書きされません。名前が未入力の間は押せません。"
              preview={preview}
              previewStaleInput={
                !!preview.snapshot &&
                preview.snapshot !== JSON.stringify(form)
              }
              manualSpeechKeys={manualSpeechKeysOf(form)}
              manualFlavorLabels={manualFlavorLabelsOf(form)}
            />
          }
        />
        {nameError && <p className="text-sm" style={{ color: "var(--accent)" }}>{nameError}</p>}

        {/* Confirmation summary */}
        <section aria-label="確認" className="space-y-2 rounded-xl p-4 text-sm" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          <h3 className="font-display text-base font-bold">確認</h3>
          <p>名前: {form.name || "（未設定）"} ／ 人物概要: {form.summary || "未設定"} ／ 参考リンク: {form.bgLinks.filter((l) => l.trim()).length}件 ／ 参考動画URL: {form.bgVideoUrls.filter((l) => l.trim()).length}件 ／ 画像: {imageMode === "upload" ? (pendingUpload ? "選択済み（保存時に登録）" : "未選択") : imageMode === "url" ? (imageUrl ? "URL指定済み" : "URL未入力（画像なし）") : imageMode === "elements" ? (draftReady ? "外見の特徴（プレビューあり。保存すると代表画像になります）" : draftGenerating ? "外見の特徴（画像を生成中）" : "外見の特徴（画像は未作成。このまま保存すると画像なし）") : "画像なし"}</p>
          <p className="flex flex-wrap items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-4 w-4 rounded"
              style={{ background: form.themeColor, border: "1px solid var(--border)" }}
            />
            カードの色: {form.themeColor}
            <ThemeSourceBadge source={form.themeColorSource} />
            <span>／ 特徴の出やすさ: {form.flavorLevel}/5（{FLAVOR_LEVEL_DESCRIPTIONS[form.flavorLevel] ?? ""}）／ 反応・振る舞いの特徴の項目: {form.flavorTraits.filter((t) => t.label.trim()).length}件</span>
          </p>
          {form.userRelationship.trim() && <p>私との関係: {form.userRelationship.trim()}</p>}
          {form.portrayalFocus.trim() && <p>演じる時期・状況: {form.portrayalFocus.trim()}</p>}
          <p className="text-xs" style={{ color: "var(--dim)" }}>保存だけでは自動生成も画像生成も行われません。自動生成はキャラクター設定欄の下の「自動生成」（プレビュー表示、保存で採用）、画像生成は「見た目」の「画像を生成」から行います。{syncChecked && charaStatus.data?.available ? "キャラチャットへの反映は保存時に行われます。" : ""}</p>
          <p className="text-xs" style={{ color: "var(--dim)" }}>自動生成していない項目は「未作成」と表示され、全て完了すると「準備完了」になります。</p>
        </section>

        {imageMode === "elements" && elementsFilled && !draftReady && !draftGenerating && (
          <ElementsChangedNote text="⚠ 画像はまだ作られていません。このまま保存すると画像なしで保存されます。作る場合は「見た目」の「画像を生成」を押してください。" />
        )}
        {draftStale && imageMode === "elements" && (
          <ElementsChangedNote text="⚠ 外見の特徴が変わっています。このまま保存すると、変更前の指定で作られたプレビュー画像が代表画像になります。" />
        )}
        {saveError && <p className="text-sm" style={{ color: "var(--accent)" }}>{saveError}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" aria-label="保存する" className="inline-flex items-center justify-center gap-2 rounded-lg px-5 py-2.5 text-sm font-bold text-white" style={{ background: "var(--accent)" }} disabled={saving || draftGenerating} onClick={() => void save()}>{saving && <Spinner size={14} />}{saving ? "保存中…" : draftGenerating ? "生成中は保存できません" : "保存する"}</button>
          <button type="button" aria-label="一覧へ戻る" className="rounded-lg px-4 py-2 text-sm font-bold" style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }} onClick={() => navigate({ kind: "list" })}>一覧へ戻る</button>
        </div>
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>保存後は編集画面へ移動します。切り替えは、一覧のカードから行えます。</p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail / edit view
// ---------------------------------------------------------------------------

// Unsaved edit-form draft, persisted server-side (getEditDraft /
// saveEditDraft) so in-progress edits survive an iframe reload —
// which can happen while an in-app image generation runs/completes
// and invalidates queries. Without this, editing fields and then
// pressing 「画像を生成」 lost the edits when the screen reloaded:
// the generating state is server-side, but the form was memory-only.
type EditDraft = {
  v: 1;
  form: FormState;
  baselineFormJson: string;
  categoryIds: string[];
  baselineCategoryIds: string[];
  syncOverride: boolean | null;
  memoryChoice: "keep" | "reset" | "duplicate";
  // 自動生成プレビュー方式: the unadopted preview group, so a reload
  // during generation (or a create-screen save with items still
  // generating) restores the preview on this screen.
  previewGroup?: string | null;
  previewSnapshot?: string | null;
};

function DetailView({
  id,
  navigate,
}: {
  id: string;
  navigate: (v: View) => void;
}) {
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: ["profile", id],
    queryFn: () => api.getProfile({ id }),
    // In-app generation: poll while an image preview is generating
    // or an auto-generation request is actually open, so
    // completion/failure reflects on this screen on its own without
    // leaving the edit screen. A merely 未生成 item (no open
    // request) does not poll.
    refetchInterval: (query) => {
      const prof = query.state.data?.profile;
      if (!prof) return false;
      return prof.image_preview?.status === "generating" ||
        (prof.open_auto_generation_kinds ?? []).length > 0
        ? 3000
        : false;
    },
  });
  const profile = detail.data?.profile;
  const [form, setForm] = useState<FormState | null>(null);
  const [saveMsg, setSaveMsg] = useState("");
  const [greetingMsg, setGreetingMsg] = useState("");
  const [saveError, setSaveError] = useState("");
  // 自動生成プレビュー方式: 「自動生成」は保存せずプレビューを作り、
  // 保存で採用される。
  const preview = useAutoGenerationPreview();
  const [confirmDelete, setConfirmDelete] = useState(false);
  // CR-04: phrase created by the action just taken (switch or apply).
  // CR-13: `origin` records which button created the phrase so it can be
  // shown directly under that button — a phrase from 「保存して今すぐ反映」
  // renders under the save buttons (origin "save"), not at the top of the
  // detail screen; a phrase from the 切り替える button keeps its
  // original top position (origin "switch"), near that button.
  const [phrase, setPhrase] = useState<{
    text: string;
    kind: "switch" | "apply";
    origin: "save" | "switch";
  } | null>(null);
  const [urlInput, setUrlInput] = useState("");
  // Unsaved-change tracking: the form snapshot as loaded (baseline) and
  // the category selection (saved together with the profile body).
  const [baselineFormJson, setBaselineFormJson] = useState<string | null>(null);
  const [categoryIds, setCategoryIds] = useState<string[]>([]);
  const [baselineCategoryIds, setBaselineCategoryIds] = useState<string[]>([]);
  const categoryLoadedForRef = useRef<string | null>(null);
  const [confirmBack, setConfirmBack] = useState(false);
  const [showOptionalDetail, setShowOptionalDetail] = useState(false);
  const [memoryChoice, setMemoryChoice] = useState<"keep" | "reset" | "duplicate">("keep");
  // CR-24: chara-chat auto-sync. The checkbox state follows, in order:
  // the user's explicit toggle in this session, the profile's stored
  // preference, then availability (auto-checked when a receiver app is
  // discovered in this environment).
  const charaStatus = useQuery({
    queryKey: ["chara-sync-status"],
    queryFn: () => api.getCharaChatSyncStatus({}),
  });
  const [syncOverride, setSyncOverride] = useState<boolean | null>(null);
  const syncChecked =
    syncOverride ??
    profile?.chara_chat_sync ??
    charaStatus.data?.available ??
    false;
  // CR-13: anchor for the phrase shown under the save buttons; used to
  // gently scroll it into view right after it appears.
  const savePhraseRef = useRef<HTMLDivElement | null>(null);
  // Persisted unsaved-edit draft (see EditDraft above). Loaded once;
  // the form initialization below waits for it so restored edits are
  // in place from the first render of the form.
  const draftQuery = useQuery({
    queryKey: ["edit-draft", id],
    queryFn: () => api.getEditDraft({ profile_id: id }),
    staleTime: Infinity,
  });
  const draftRestoredRef = useRef(false);
  const lastPersistedDraftRef = useRef<string | null | undefined>(undefined);

  // updated_at of the profile version the form was loaded from, so
  // an in-app auto-generation write-back landing while this screen
  // is open can refresh an untouched form (below).
  const formLoadedUpdatedAtRef = useRef<string | null>(null);
  useEffect(() => {
    if (!profile || form !== null) return;
    // Wait for the persisted draft so restored edits are present
    // from the form's first render (a draft fetch error just means
    // starting from the saved profile, as before).
    if (draftQuery.isPending) return;
    const fresh = formFromProfile(profile);
    let loaded = fresh;
    let baseline = fresh;
    let restoredCategoryIds = profile.category_ids;
    const rawDraft = draftQuery.data?.draft;
    if (rawDraft && !draftRestoredRef.current) {
      try {
        const draft = JSON.parse(rawDraft) as EditDraft;
        if (draft?.v === 1 && draft.form && draft.baselineFormJson) {
          const draftBaseline = JSON.parse(
            draft.baselineFormJson,
          ) as FormState;
          // Drafts persisted while the element key itself was 性別
          // carry the alias key; normalize both sides so the value
          // shows under 性別 (stored as 性別の印象) and comparisons
          // stay apples-to-apples.
          const draftLegacyCatchphrase = legacyDraftCatchphrase(draft.form);
          const baselineLegacyCatchphrase =
            legacyDraftCatchphrase(draftBaseline);
          draft.form = normalizeDraftForm(
            {
              ...draft.form,
              elements: normalizeElements(draft.form.elements),
            },
            false,
          );
          Object.assign(
            draftBaseline,
            normalizeDraftForm(
              {
                ...draftBaseline,
                elements: normalizeElements(draftBaseline.elements),
              },
              false,
            ),
          );
          // Apply only the fields the user actually changed onto the
          // fresh profile: server-side updates that landed meanwhile
          // (generated/adopted image, theme color, auto-filled
          // fields) stay fresh, and the user's edits — including
          // the element specification — come back exactly as typed.
          loaded = { ...fresh };
          for (const key of Object.keys(fresh) as (keyof FormState)[]) {
            if (
              JSON.stringify(draft.form[key]) !==
              JSON.stringify(draftBaseline[key])
            ) {
              (loaded as Record<string, unknown>)[key] = draft.form[key];
            }
          }
          if (
            draftLegacyCatchphrase !== baselineLegacyCatchphrase &&
            loaded.speechStyle.trim()
          ) {
            // The user edited the old 口癖 field in the draft: the
            // folded 話し方 is their hand-written text.
            loaded = {
              ...loaded,
              speechSources: { ...loaded.speechSources, style: "manual" },
            };
          }
          baseline = { ...fresh };
          // If generation already saved the edited elements, the
          // fresh elements equal the draft's and the baseline is
          // fresh too (no stale 外見の特徴が変わっています guidance);
          // otherwise keep the draft baseline elements so the
          // guidance still shows for the unsaved element edit.
          if (
            JSON.stringify(fresh.elements) !==
            JSON.stringify(draft.form.elements)
          ) {
            baseline = { ...baseline, elements: draftBaseline.elements };
          }
          if (
            !sameIdSet(draft.categoryIds, draft.baselineCategoryIds)
          ) {
            restoredCategoryIds = draft.categoryIds;
          }
          if (draft.syncOverride !== undefined)
            setSyncOverride(draft.syncOverride);
          if (draft.memoryChoice) setMemoryChoice(draft.memoryChoice);
          preview.restore(
            draft.previewGroup ?? null,
            draft.previewSnapshot ?? null,
          );
        }
      } catch {
        // A broken draft is ignored; the saved profile loads as usual.
      }
    }
    draftRestoredRef.current = true;
    setForm(loaded);
    setBaselineFormJson(JSON.stringify(baseline));
    formLoadedUpdatedAtRef.current = profile.updated_at;
    if (categoryLoadedForRef.current !== profile.id) {
      categoryLoadedForRef.current = profile.id;
      setCategoryIds(restoredCategoryIds);
      setBaselineCategoryIds(profile.category_ids);
    }
  }, [profile, form, draftQuery.isPending, draftQuery.data]);

  // A server-side write landing while the edit screen is open (in-app
  // image generation start/completion, preview adoption, auto-filled
  // 要約・挨拶の例・口調・反応・振る舞いの特徴) refetches the profile. That must
  // never overwrite unsaved edits: an untouched form reloads whole
  // (so auto-filled fields show up), while a form with unsaved edits
  // merges only the fields the user has not touched — preview state
  // and the representative image render from the profile itself, and
  // e.g. the adopted image's theme color / image_ref fold into the
  // form without disturbing typed input or the 未保存 indicator.
  useEffect(() => {
    if (!profile || form === null || baselineFormJson === null) return;
    if (formLoadedUpdatedAtRef.current === profile.updated_at) return;
    const baseline = parseBaselineForm(baselineFormJson);
    if (!baseline) return;
    const fresh = formFromProfile(profile);
    const categoryDirtyNow =
      !sameIdSet(categoryIds, baselineCategoryIds);
    const syncDirtyNow = syncDirtyOf(
      syncOverride,
      profile,
      charaStatus.data?.available,
    );
    if (
      JSON.stringify(form) === baselineFormJson &&
      !categoryDirtyNow &&
      !syncDirtyNow &&
      memoryChoice === "keep"
    ) {
      setForm(fresh);
      setBaselineFormJson(JSON.stringify(fresh));
      setCategoryIds(profile.category_ids);
      setBaselineCategoryIds(profile.category_ids);
      formLoadedUpdatedAtRef.current = profile.updated_at;
      return;
    }
    const mergedForm = { ...form };
    const mergedBaseline = { ...baseline };
    let changed = false;
    for (const key of Object.keys(form) as (keyof FormState)[]) {
      if (
        JSON.stringify(form[key]) === JSON.stringify(baseline[key]) &&
        JSON.stringify(fresh[key]) !== JSON.stringify(baseline[key])
      ) {
        (mergedForm as Record<string, unknown>)[key] = fresh[key];
        (mergedBaseline as Record<string, unknown>)[key] = fresh[key];
        changed = true;
      }
    }
    formLoadedUpdatedAtRef.current = profile.updated_at;
    if (changed) {
      setForm(mergedForm);
      setBaselineFormJson(JSON.stringify(mergedBaseline));
    }
  }, [
    profile,
    form,
    baselineFormJson,
    categoryIds,
    baselineCategoryIds,
    syncOverride,
    memoryChoice,
    charaStatus.data,
  ]);

  // Draft persistence: while anything is unsaved (form fields other
  // than elements, the element specification itself, categories,
  // the sync toggle, the memory choice), keep the draft saved
  // server-side (debounced); when everything is clean again, clear
  // it. Generation/adoption/discard flush it immediately first, so
  // a reload during those operations restores the edits.
  const draftState = ():
    | { kind: "skip" }
    | { kind: "clean" }
    | { kind: "dirty"; draft: string } => {
    if (!profile || form === null || baselineFormJson === null)
      return { kind: "skip" };
    const baseline = parseBaselineForm(baselineFormJson);
    if (!baseline) return { kind: "skip" };
    const formDirtyNow = formDirtyOf(form, baseline, baselineFormJson);
    const elementsChangedNow = elementsChangedOf(form, baseline);
    const categoryDirtyNow =
      !sameIdSet(categoryIds, baselineCategoryIds);
    const syncDirtyNow = syncDirtyOf(
      syncOverride,
      profile,
      charaStatus.data?.available,
    );
    if (
      !formDirtyNow &&
      !elementsChangedNow &&
      !categoryDirtyNow &&
      !syncDirtyNow &&
      memoryChoice === "keep" &&
      !preview.group
    ) {
      return { kind: "clean" };
    }
    const draft: EditDraft = {
      v: 1,
      form,
      baselineFormJson,
      categoryIds,
      baselineCategoryIds,
      syncOverride,
      memoryChoice,
      previewGroup: preview.group,
      previewSnapshot: preview.snapshot,
    };
    return { kind: "dirty", draft: JSON.stringify(draft) };
  };
  const flushDraft = async () => {
    const s = draftState();
    if (s.kind !== "dirty") return;
    if (s.draft === lastPersistedDraftRef.current) return;
    try {
      await api.saveEditDraft({ profile_id: id, draft: s.draft });
      lastPersistedDraftRef.current = s.draft;
    } catch {
      // Best effort: the debounced persistence below retries.
    }
  };
  const clearDraft = () => {
    lastPersistedDraftRef.current = null;
    queryClient.setQueryData(["edit-draft", id], { draft: null });
    void api
      .saveEditDraft({ profile_id: id, draft: null })
      .catch(() => undefined);
  };
  useEffect(() => {
    const s = draftState();
    if (s.kind === "skip") return;
    const target = s.kind === "dirty" ? s.draft : null;
    if (target === lastPersistedDraftRef.current) return;
    const t = setTimeout(() => {
      if (target === lastPersistedDraftRef.current) return;
      void api
        .saveEditDraft({ profile_id: id, draft: target })
        .then(() => {
          lastPersistedDraftRef.current = target;
        })
        .catch(() => undefined);
    }, 700);
    return () => clearTimeout(t);
    // draftState reads the same values listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    profile,
    form,
    baselineFormJson,
    categoryIds,
    baselineCategoryIds,
    syncOverride,
    memoryChoice,
    charaStatus.data,
    preview.group,
    preview.snapshot,
    id,
  ]);

  // CR-13: after a save-created phrase appears under the save buttons,
  // nudge the view so the phrase (and its copy button) is visible without
  // the user hunting for it. `block: "nearest"` keeps this minimal when
  // it is already on screen. Runs again when the form remounts after the
  // post-save refetch (form is briefly null), when the ref re-attaches.
  useEffect(() => {
    if (!phrase || phrase.origin !== "save") return;
    const t = setTimeout(() => {
      const el = savePhraseRef.current;
      if (!el) return;
      const reduce =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" });
    }, 80);
    return () => clearTimeout(t);
  }, [phrase, form]);

  const genList = useQuery({
    queryKey: ["gen-requests", id],
    queryFn: () =>
      api.listGenerationRequests({ profile_id: id, only_open: false, limit: 20 }),
    // Poll while an in-app auto-generation request is open so its
    // status （処理待ち→処理中→完了/失敗） updates in place.
    refetchInterval: (query) =>
      (query.state.data?.requests ?? []).some(
        (r) => r.status === "pending" || r.status === "processing",
      )
        ? 3000
        : false,
  });
  // CR-04: open switch requests for this profile, so their canned phrases
  // stay visible (and re-copyable) on the detail screen until closed.
  const pendingSwitches = useQuery({
    queryKey: ["pending-switches"],
    queryFn: () => api.listPendingSwitchRequests({}),
  });
  const openSwitchesForProfile = (pendingSwitches.data?.requests ?? []).filter(
    (r) => r.profile_id === id,
  );
  const openAppliesForProfile = (genList.data?.requests ?? []).filter(
    (r) =>
      r.kind === "profile_apply" &&
      (r.status === "pending" || r.status === "processing"),
  );
  const history = useQuery({
    queryKey: ["history", id],
    queryFn: () => api.listHistory({ profile_id: id }),
  });

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["profiles"] });
    void queryClient.invalidateQueries({ queryKey: ["profile", id] });
    void queryClient.invalidateQueries({ queryKey: ["gen-requests", id] });
    void queryClient.invalidateQueries({ queryKey: ["history", id] });
    void queryClient.invalidateQueries({ queryKey: ["pending-switches"] });
    void queryClient.invalidateQueries({ queryKey: ["gen-open"] });
  };

  // The save itself. Saving alone never starts auto-generation;
  // if an auto-generation preview exists, saving adopts its
  // completed items into the saved profile （自動生成プレビュー方式).
  const performSave = async (applyNow: boolean) => {
      const previewFailedKinds = preview.active
        .filter((r) => r.status === "failed")
        .map((r) => r.kind);
      const previewHasCompleted = preview.active.some(
        (r) => r.status === "completed",
      );
      // Adopt the preview into a just-saved profile. A failure keeps
      // the preview group so saving again retries the adoption.
      const adoptPreview = async (targetId: string) => {
        if (!preview.group)
          return {
            appliedKinds: [] as AutoGenPreviewKind[],
            remaining: [] as { kind: AutoGenPreviewKind; status: string }[],
          };
        try {
          const applied = await preview.applyAndSettle(targetId);
          // The form reloads with the adopted content; the stale-input
          // comparison no longer applies to any remaining items.
          preview.setSnapshot(null);
          return (
            applied ?? {
              appliedKinds: [] as AutoGenPreviewKind[],
              remaining: [],
            }
          );
        } catch (e) {
          throw new Error(
            `保存はできましたが、自動生成プレビューの採用に失敗しました。もう一度保存してください。${e instanceof Error ? `（${e.message}）` : ""}`,
          );
        }
      };
      if (!form || !profile) throw new Error("編集画面の準備ができていません。");
      await flushDraft();
      let f = form;
      if (memoryChoice === "duplicate") {
        // F-13: unify the duplicate routes — like the server-side
        // duplicateProfile, the copy must not inherit candidate_id
        // (it belongs to the original's apply flow) or the chara-chat
        // synced state (chara_chat_synced_at: the copy itself has
        // never been reflected). formToData carries both through from
        // the original, so they are explicitly reset here. The sync
        // preference itself is governed by the checkbox below.
        const data = {
          ...formToData(form, profile),
          candidate_id: null,
          chara_chat_synced_at: null,
        };
        const created = await api.createProfile({
          name: `${form.name.trim()} のコピー`,
          data,
          favorite: form.favorite,
          sync_to_chara_chat: syncChecked,
          // The copy keeps the original's 未生成 state.
          preserve_auto_generation_stale: true,
          // The copy keeps the category assignments as edited in this
          // form (saved together with the body).
          category_ids: categoryIds,
        });
        // 自動生成プレビュー方式: a preview made on this screen is
        // adopted into the copy this save created.
        const adoptedDup = await adoptPreview(created.id);
        // R-4: createProfile defers the chara_chat_sync queueing to
        // the caller (it returns null now) — queue it here so a
        // duplicate made with the sync checkbox on is still reflected,
        // exactly as before. A failure leaves charaSyncQueued false
        // and does not fail the duplication.
        let charaSyncQueued = false;
        if (syncChecked) {
          try {
            await api.createGenerationRequest({
              profile_id: created.id,
              kind: "chara_chat_sync",
              payload: "{}",
            });
            charaSyncQueued = true;
          } catch {
            charaSyncQueued = false;
          }
        }
        return {
          duplicatedTo: created.id,
          charaSyncQueued,
          applyKind: null as "profile_apply" | "switch" | null,
          applyPhrase: null as string | null,
          previewAppliedKinds: adoptedDup.appliedKinds,
          previewRemaining: adoptedDup.remaining,
          previewFailedKinds,
        };
      }
      if (memoryChoice === "reset") f = { ...form, avatarMemory: "" };
      const bigChange =
        form.name.trim() !== profile.name ||
        form.bgText !== profile.background.text;
      // Fields the user emptied on purpose must actually clear; everything
      // else the form did not carry keeps its stored value server-side
      // (partial update, D-02).
      const allowClear: string[] = [];
      if (memoryChoice === "reset" || (profile.avatar_memory && !f.avatarMemory))
        allowClear.push("avatar_memory");
      if (profile.background.link_summary && !f.linkSummary.trim())
        allowClear.push("link_summary");
      // The server preserves any field the payload leaves empty (D-02);
      // fields the user emptied on purpose in this form must be listed so
      // the clear actually happens.
      if (profile.summary && !f.summary.trim()) allowClear.push("summary");
      if (profile.greeting && !f.greeting) allowClear.push("greeting");
      if (profile.background.text && !f.bgText) allowClear.push("background_text");
      // CR-07: 「私との関係」 emptied on purpose must actually clear.
      if (profile.background.user_relationship && !f.userRelationship.trim())
        allowClear.push("user_relationship");
      // CR-19: 「演じる時期・状況」 emptied on purpose must actually clear.
      if (profile.background.portrayal_focus && !f.portrayalFocus.trim())
        allowClear.push("portrayal_focus");
      if (profile.background.links.length > 0 && f.bgLinks.every((l) => !l.trim()))
        allowClear.push("links");
      // CR-17: 参考動画URLを全て消した場合は実際に消す（サーバー側の保持ルールへの明示）。
      if ((profile.background.video_urls ?? []).length > 0 && f.bgVideoUrls.every((l) => !l.trim()))
        allowClear.push("video_urls");
      if (profile.call_user_as && !f.callUserAs.trim()) allowClear.push("call_user_as");
      if (profile.speech.style && !f.speechStyle.trim()) allowClear.push("speech_style");
      // CR-06: structured speech fields the user emptied on purpose.
      if (profile.speech.structured.first_person && !f.speechFirstPerson.trim()) allowClear.push("speech_first_person");
      if (profile.speech.structured.second_person && !f.speechSecondPerson.trim()) allowClear.push("speech_second_person");
      if (profile.speech.structured.memo && !f.speechMemo.trim()) allowClear.push("speech_memo");
      // CR-08: flavor traits deleted down to zero on purpose must
      // actually clear (otherwise the server preserves them, D-02 rule).
      if ((profile.flavor?.traits ?? []).length > 0 && f.flavorTraits.filter((t) => t.label.trim()).length === 0)
        allowClear.push("flavor_traits");
      // 他キャラとの関係を全て消した場合は実際に消す（サーバー側の
      // 保持ルールへの明示。空のペイロードだけでは消えない）。
      if (
        (profile.character_relations ?? []).length > 0 &&
        normalizedCharacterRelations(f).length === 0
      )
        allowClear.push("character_relations");
      // CR-10: a theme color the user changed (or returned to automatic)
      // in this form must actually apply — the server otherwise protects
      // a stored manual color from any non-manual payload.
      if (
        f.themeColor.toLowerCase() !== (profile.theme_color ?? "").toLowerCase() ||
        f.themeColorSource !== profile.theme_color_source
      )
        allowClear.push("theme_color");
      for (const { key } of ELEMENT_DEFS) {
        if (profile.image_base.elements[key] && !f.elements[key])
          allowClear.push(`elements:${key}`);
      }
      // With a completed preview to adopt, the immediate-apply
      // request must be built from the adopted content, so apply_now
      // is deferred to a second save of the fresh profile below.
      const deferApplyNow = applyNow && previewHasCompleted;
      const updated = await api.updateProfile({
        id,
        name: form.name.trim(),
        data: formToData(f, profile),
        favorite: form.favorite,
        change_label: bigChange ? "名前・設定の変更" : "編集",
        allow_clear: allowClear,
        apply_now: deferApplyNow ? false : applyNow,
        sync_to_chara_chat: syncChecked,
        // F-3: the revision this form loaded — a stale form cannot
        // roll back a memory a generation write-back repaired since.
        avatar_memory_revision: form.avatarMemoryRevision,
      });
      // Categories save together with the profile body (no separate
      // category save button).
      const categoriesDirty =
        !sameIdSet(categoryIds, baselineCategoryIds);
      if (categoriesDirty) {
        try {
          await api.setProfileCategories({
            profile_id: id,
            category_ids: categoryIds,
          });
        } catch (e) {
          throw new Error(
            `保存はできましたが、カテゴリの保存に失敗しました。もう一度保存してください。${e instanceof Error ? `（${e.message}）` : ""}`,
          );
        }
      }
      // 自動生成プレビュー方式: adopt the completed preview items
      // into the just-saved profile.
      const adopted = await adoptPreview(id);
      let applyKind = updated.apply_kind;
      let applyPhrase = updated.apply_phrase;
      let charaSyncQueued = !!updated.chara_chat_sync_request_id;
      if (deferApplyNow) {
        // Re-save the fresh (adopted) profile with apply_now so the
        // immediate-apply payload carries the adopted tone/flavor;
        // the chara-chat sync rides along with that save too.
        const fresh = (await api.getProfile({ id })).profile;
        const reapplied = await api.updateProfile({
          id,
          name: fresh.name,
          data: formToData(formFromProfile(fresh), fresh),
          favorite: fresh.favorite,
          change_label: "自動生成プレビューの採用",
          allow_clear: [],
          apply_now: true,
          sync_to_chara_chat: syncChecked,
          avatar_memory_revision: fresh.avatar_memory_revision,
        });
        applyKind = reapplied.apply_kind;
        applyPhrase = reapplied.apply_phrase;
        charaSyncQueued =
          charaSyncQueued || !!reapplied.chara_chat_sync_request_id;
      } else if (adopted.appliedKinds.length > 0 && syncChecked) {
        // The sync queued by the save may carry pre-adoption content;
        // queue it again so the reflection includes the adopted
        // preview. A failure leaves the earlier queue standing.
        try {
          await api.createGenerationRequest({
            profile_id: id,
            kind: "chara_chat_sync",
            payload: "{}",
          });
          charaSyncQueued = true;
        } catch {
          // Keep the save's own sync state.
        }
      }
      return {
        duplicatedTo: null as string | null,
        // CR-24: a chara_chat_sync request was queued/refreshed by this save.
        charaSyncQueued,
        applyKind,
        applyPhrase,
        previewAppliedKinds: adopted.appliedKinds,
        previewRemaining: adopted.remaining,
        previewFailedKinds,
      };
  };

  const saveMut = useMutation({
    mutationFn: performSave,
    onSuccess: (r) => {
      setSaveError("");
      setBaselineCategoryIds(categoryIds);
      setConfirmBack(false);
      if (r.duplicatedTo) {
        setSaveMsg(
          "複製して新しいアバターとして保存しました。" +
            (r.previewAppliedKinds.length > 0
              ? `自動生成プレビューを採用しました（${r.previewAppliedKinds.map((k) => AUTO_GEN_KIND_LABELS[k]).join("・")}）。`
              : ""),
        );
        invalidateAll();
        navigate({ kind: "detail", id: r.duplicatedTo });
        return;
      }
      // CR-04: show the new request's canned phrase right away.
      // CR-13: it renders directly under the save buttons (origin "save").
      if (r.applyPhrase) {
        setPhrase({
          text: r.applyPhrase,
          kind: r.applyKind === "profile_apply" ? "apply" : "switch",
          origin: "save",
        });
      }
      const baseMsg =
        r.applyKind === "profile_apply"
          ? "保存しました。下の文をチャットに貼ると、今のアバターに反映されます。"
          : r.applyKind === "switch"
            ? "保存しました。下の文をチャットに貼ると切り替わります。"
            : profile?.is_active
              ? "保存しました（次に切り替えたときに反映されます）。今すぐ反映したい場合は「保存して今すぐ反映」を押してください。"
              : "保存しました（次に切り替えたときに反映されます）。";
      const previewPending = r.previewRemaining.some(
        (x) => x.status === "pending" || x.status === "processing",
      );
      setSaveMsg(
        baseMsg +
          (r.previewAppliedKinds.length > 0
            ? `自動生成プレビューを採用しました（${r.previewAppliedKinds.map((k) => AUTO_GEN_KIND_LABELS[k]).join("・")}）。`
            : "") +
          (previewPending
            ? "生成中の項目はまだ採用されていません。完了後にもう一度保存すると採用されます。"
            : "") +
          (r.previewFailedKinds.length > 0 &&
          r.previewAppliedKinds.length === 0
            ? "失敗した項目は採用されていません。"
            : "") +
          (r.charaSyncQueued
            ? " キャラチャットへ自動で反映しています。"
            : ""),
      );
      // Saved: the unsaved-edit draft has served its purpose —
      // unless preview items are still generating, whose group the
      // draft carries so they can be adopted by a later save.
      if (!previewPending) clearDraft();
      setForm(null);
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "保存に失敗しました。"),
  });

  // 自動生成プレビュー方式: the 「自動生成」 button under the
  // キャラクター設定 section. It does NOT save: generation runs on
  // the form input exactly as typed and the result shows as a
  // preview in the panel; 保存 adopts it, 破棄 drops it. Unsaved
  // edits are never lost (the draft persists them and the preview
  // group). Switch issuance is NOT here — it lives on the list cards.
  const startPreview = async () => {
    if (!form || !profile) return;
    await flushDraft();
    setSaveMsg("");
    await preview.start(
      id,
      form.name.trim(),
      formToData(form, profile),
      JSON.stringify(form),
    );
  };

  const dupMut = useMutation({
    mutationFn: async () => await api.duplicateProfile({ id }),
    onSuccess: (r) => {
      invalidateAll();
      navigate({ kind: "detail", id: r.id });
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "複製に失敗しました。"),
  });

  const delMut = useMutation({
    mutationFn: async () => await api.deleteProfile({ id }),
    onSuccess: () => {
      invalidateAll();
      navigate({ kind: "list" });
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "削除に失敗しました。"),
  });

  const genMut = useMutation({
    mutationFn: async (args: { kind: "link_summary" | "trial_conversation" | "video_transcript" | "chara_chat_sync"; payload: string }) =>
      await api.createGenerationRequest({ profile_id: id, kind: args.kind, payload: args.payload }),
    onSuccess: () => invalidateAll(),
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "生成の開始に失敗しました。"),
  });

  // 「画像を生成」: in-app generation. The edited elements travel
  // with the start call and are saved server-side (elements only —
  // other unsaved form edits stay unsaved). With no representative
  // image the result auto-adopts as primary on completion; with one
  // it comes back as a preview and the representative changes only
  // when the user adopts it. No canned phrase: generation runs
  // inside the app, and this button is its only trigger — saving or
  // switching never generates an image.
  const imageGenMut = useMutation({
    mutationFn: async () => {
      if (!profile) throw new Error("アバターの内容を読み込めていません。");
      // Persist unsaved edits first: a reload while generation runs
      // or completes must restore them (elements-only saving and
      // the 未保存 state for other fields are unchanged).
      await flushDraft();
      const elements = form?.elements ?? profile.image_base.elements;
      const r = await api.startImagePreviewGeneration({
        profile_id: id,
        elements,
      });
      return { elements, requestId: r.request_id };
    },
    onSuccess: (r) => {
      setSaveError("");
      // The elements are now saved; fold them into the baseline so
      // only other unsaved edits (if any) keep the indicator on, and
      // the elements-changed guidance hides. The form itself is left
      // untouched, so those edits survive.
      setBaselineFormJson((prev) => {
        if (!prev) return prev;
        try {
          const baseline = JSON.parse(prev) as FormState;
          return JSON.stringify({ ...baseline, elements: r.elements });
        } catch {
          return prev;
        }
      });
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(
        e instanceof Error ? e.message : "画像生成を開始できませんでした。",
      ),
  });

  // Adopt the ready preview as the representative image (source
  // 生成). The theme color re-acquires from the new image unless the
  // user set it manually (server-side rule, same as uploads).
  const adoptPreviewMut = useMutation({
    mutationFn: async () => {
      await flushDraft();
      const url = profile?.image_preview?.url ?? null;
      const candidate = url ? await extractDominantColor(url) : null;
      return await api.adoptImagePreview({
        profile_id: id,
        theme_color_candidate: candidate,
      });
    },
    onSuccess: () => {
      setSaveError("");
      setSaveMsg(
        "代表画像にしました。反映するには、一覧のカードからの切り替えか「保存して今すぐ反映」を行ってください。",
      );
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(
        e instanceof Error ? e.message : "プレビュー画像の採用に失敗しました。",
      ),
  });

  const discardPreviewMut = useMutation({
    mutationFn: async () => {
      await flushDraft();
      return await api.discardImagePreview({ profile_id: id });
    },
    onSuccess: () => {
      setSaveError("");
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(
        e instanceof Error ? e.message : "プレビュー画像の破棄に失敗しました。",
      ),
  });

  // Greeting re-creation: same trial_conversation flow as at creation
  // time, with the note reworded for a re-creation. On success the
  // request joins the normal generation-request queue (the greeting
  // turns pending server-side and is replaced when the chat side
  // completes the request).
  const greetingRegenMut = useMutation({
    mutationFn: async (payload: string) =>
      await api.createGenerationRequest({
        profile_id: id,
        kind: "trial_conversation",
        payload,
      }),
    onSuccess: () => {
      setGreetingMsg(
        "挨拶の例を作り直しています。完了すると置き換わります。",
      );
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(
        e instanceof Error ? e.message : "挨拶の例の再作成の開始に失敗しました。",
      ),
  });

  // A-09 alternative: give up on the image and use the profile without one.
  const imageNoneMut = useMutation({
    mutationFn: async () => {
      await flushDraft();
      if (!profile) throw new Error("アバターの内容を読み込めていません。");
      for (const img of profile.images) {
        await api.removeImage({ profile_id: id, image_id: img.id });
      }
      const base = formFromProfile(profile);
      const data = formToData({ ...base, imageBaseType: "none", imageRef: "" }, profile);
      data.images = [];
      data.image_base = { type: "none", image_ref: null, elements: data.image_base.elements };
      return await api.updateProfile({
        id,
        name: profile.name,
        data,
        favorite: profile.favorite,
        change_label: "画像なしに変更",
        allow_clear: ["images", "image_ref"],
      });
    },
    onSuccess: () => {
      setSaveMsg("画像なしで利用する設定にしました。");
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "画像なしへの変更に失敗しました。"),
  });

  const uploadMut = useMutation({
    mutationFn: async (file: File) => {
      await flushDraft();
      const { dataBase64, mimeType } = await fileToBase64(file);
      if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp")
        throw new Error("対応形式は PNG / JPG / WebP です。");
      // CR-10: extract the new image's dominant color; the server makes
      // it the theme color unless the user set one manually.
      const objUrl = URL.createObjectURL(file);
      const candidate = await extractDominantColor(objUrl);
      URL.revokeObjectURL(objUrl);
      return await api.uploadImage({
        profile_id: id,
        data_base64: dataBase64,
        mime_type: mimeType,
        make_primary: true,
        theme_color_candidate: candidate,
      });
    },
    onSuccess: () => {
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "画像の登録に失敗しました。"),
  });

  const addUrlMut = useMutation({
    mutationFn: async () => {
      await flushDraft();
      // CR-10: best-effort dominant color for the URL image (null when
      // the image is not readable from here, e.g. CORS — the server then
      // keeps the current auto/default color).
      const candidate = await extractDominantColor(urlInput.trim());
      return await api.addImageByUrl({
        profile_id: id,
        url: urlInput.trim(),
        make_primary: true,
        theme_color_candidate: candidate,
      });
    },
    onSuccess: () => {
      setUrlInput("");
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "URLの画像の登録に失敗しました。"),
  });

  const primaryMut = useMutation({
    mutationFn: async (imageId: string) => {
      await flushDraft();
      // CR-10: switching the representative image re-acquires the theme
      // color from the new primary (server skips this for manual colors).
      const img = profile?.images.find((i) => i.id === imageId);
      const imgSrc = img ? (img.url ?? (/^https?:\/\//.test(img.file) ? img.file : null)) : null;
      const candidate = imgSrc ? await extractDominantColor(imgSrc) : null;
      return await api.setPrimaryImage({
        profile_id: id,
        image_id: imageId,
        theme_color_candidate: candidate,
      });
    },
    onSuccess: () => {
      invalidateAll();
    },
  });
  const removeImgMut = useMutation({
    mutationFn: async (imageId: string) => {
      await flushDraft();
      return await api.removeImage({ profile_id: id, image_id: imageId });
    },
    // CR-28: the form carries image_base.image_ref as load-time
    // state; the partial merge on profile refetch folds the fresh
    // image_ref into form and baseline (the user never edits it),
    // so keeping the form no longer re-submits a deleted image's
    // reference — and unsaved edits survive image operations.
    onSuccess: () => {
      invalidateAll();
    },
  });

  const restoreMut = useMutation({
    mutationFn: async (historyId: number) =>
      await api.restoreHistory({ profile_id: id, history_id: historyId }),
    onSuccess: () => {
      clearDraft();
      setForm(null);
      invalidateAll();
    },
    onError: (e) =>
      setSaveError(e instanceof Error ? e.message : "元に戻すのに失敗しました。"),
  });

  async function exportJson(includePersonal: boolean) {
    try {
      const r = await api.exportProfile({ id, include_personal: includePersonal });
      const blob = new Blob([r.json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = r.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "書き出しに失敗しました。");
    }
  }

  if (detail.isPending)
    return <LoadingNote className="mt-10 justify-center" />;
  if (detail.error || !profile)
    return (
      <p className="mt-6 text-sm" style={{ color: "var(--accent)" }}>
        アバターが見つかりませんでした。
      </p>
    );

  const trialResults = (genList.data?.requests ?? []).filter(
    (r) => r.kind === "trial_conversation",
  );
  // An unfinished trial_conversation means a (re-)creation is
  // already queued — block duplicates in the UI as well (the server
  // upserts too). A greeting merely deriving as pending with no open
  // request is 未生成 and does not block re-creation.
  const greetingRequestOpen = trialResults.some(
    (r) => r.status === "pending" || r.status === "processing",
  );
  const inputCls = "w-full rounded-lg px-3 py-2 text-sm";
  const inputStyle = { background: "var(--surface)", border: "1px solid var(--border)" };
  // 編集画面の排他: アップロード追加は常に許可し、外見の特徴とURL追加だけを
  // 競合させない。外見の特徴に値がある間（保存済みの値を含む）はURL追加を
  // 非活性にする。既存画像の表示・代表切替・削除は排他の対象にしない。
  // 両方に値がある状態では、URL欄だけは消せるよう活性に残し、追加ボタン
  // は止めたままにする（外見の特徴側も同様に消せる状態を保つ）。
  const currentElements = form?.elements ?? profile.image_base.elements;
  const elementsFilled = elementsFilledOf(currentElements);
  // Auto-adoption test, mirroring the server: no representative
  // image means a generation completes straight into primary (and
  // the thumbnail); with one, it lands as a preview to adopt.
  const profileHasRepresentativeImage = hasRepresentativeImage(profile);
  const urlAddInputDisabled = elementsFilled && !urlInput.trim();
  const urlAddButtonDisabled =
    elementsFilled || !urlInput.trim() || addUrlMut.isPending;
  const categoryDirty =
    !sameIdSet(categoryIds, baselineCategoryIds);
  // Element-specification edits alone do not count as unsaved changes:
  // they do not affect tone etc., so a switch request would change
  // nothing — and pressing 「画像を生成」 saves the elements along
  // with the generation start. The comparison therefore ignores `elements`;
  // every other field keeps the usual unsaved tracking (indicator and
  // back-confirmation alike, both driven by isDirty below).
  const baselineForm = parseBaselineForm(baselineFormJson);
  const formDirty =
    form !== null && baselineFormJson !== null
      ? formDirtyOf(form, baselineForm, baselineFormJson)
      : false;
  const syncDirty = syncDirtyOf(
    syncOverride,
    profile,
    charaStatus.data?.available,
  );
  const isDirty =
    formDirty || categoryDirty || syncDirty || memoryChoice !== "keep";
  // Separate from isDirty: the element specification differing from
  // the saved (baseline) one shows the "saving / switching does not
  // change the image" warning instead of counting as an unsaved
  // change. Reverting the elements to the saved values hides it, and
  // 「画像を生成」 folds the saved elements into the baseline (see
  // imageGenMut), hiding it too.
  const elementsChanged =
    form !== null ? elementsChangedOf(form, baselineForm) : false;
  // The warning shown in the element editor and next to the save /
  // switch buttons. Three states, all meaning "the image will not
  // change unless 「画像を生成」 is pressed": elements edited but not
  // yet saved; saved elements already differing from the elements
  // the representative image was generated from (changed and saved
  // without regenerating — this one persists after saving); and
  // elements specified with no representative image at all.
  const savedElementsMismatch =
    profileHasRepresentativeImage &&
    !!profile.representative_image_elements &&
    !elementsEqual(
      profile.image_base.elements,
      profile.representative_image_elements,
    );
  const savedElementsNoImage =
    !profileHasRepresentativeImage &&
    elementsFilledOf(profile.image_base.elements) &&
    profile.image_preview?.status !== "generating";
  const elementsWarning = !elementsFilled
    ? null
    : elementsChanged
      ? profileHasRepresentativeImage
        ? ELEMENTS_CHANGED_NOTE
        : ELEMENTS_CHANGED_NOTE_AUTO_ADOPT
      : savedElementsMismatch
        ? ELEMENTS_IMAGE_MISMATCH_NOTE
        : savedElementsNoImage
          ? ELEMENTS_NO_IMAGE_NOTE
          : null;
  const previewStale =
    profile.image_preview?.status === "ready" &&
    !!profile.image_preview.elements &&
    !!form &&
    !elementsEqual(form.elements, profile.image_preview.elements);
  // 自動生成プレビュー方式: panel state. 未生成 labels combine the
  // saved profile's stale/pending state with generation-input edits
  // still unsaved in the form (the button previews from exactly that
  // input, without saving); kinds already covered by the current
  // preview drop out of the warning.
  const autoGenRunning =
    (profile.open_auto_generation_kinds ?? []).length > 0;
  const autoGenNotGeneratedLabels = (() => {
    const labels = new Set(autoGenerationNotGeneratedLabels(profile));
    if (form && baselineFormJson) {
      try {
        const baseline = JSON.parse(baselineFormJson) as FormState;
        const norm = (xs: string[]) =>
          xs.map((x) => x.trim()).filter(Boolean).join("\n");
        if (form.bgText !== baseline.bgText && form.bgText.trim())
          labels.add("挨拶の例・口調・反応・振る舞いの特徴");
        if (
          norm(form.bgLinks) !== norm(baseline.bgLinks) &&
          norm(form.bgLinks)
        )
          labels.add("参考リンクのまとめ");
        if (
          norm(form.bgVideoUrls) !== norm(baseline.bgVideoUrls) &&
          norm(form.bgVideoUrls)
        )
          labels.add("参考動画の取り込み");
        if (form.portrayalFocus !== baseline.portrayalFocus) {
          if (norm(form.bgLinks)) labels.add("参考リンクのまとめ");
          if (norm(form.bgVideoUrls)) labels.add("参考動画の取り込み");
        }
        if (form.flavorTraits.some((t) => traitNeedsAutoExamples(t)))
          labels.add("反応・振る舞いの特徴の発話例");
      } catch {
        // Baseline parse failure: saved-state labels still show.
      }
    }
    for (const r of preview.active) {
      if (r.status === "completed" || r.status === "pending" || r.status === "processing")
        labels.delete(AUTO_GEN_KIND_LABELS[r.kind]);
    }
    return [...labels];
  })();
  const previewUnadopted = preview.active.length > 0;
  const autoGenFailedItems = [
    ...(profile.preparation.link_summary === "failed"
      ? [{ label: "参考リンクのまとめ", reason: profile.preparation_errors.link_summary }]
      : []),
    ...(profile.preparation.greeting === "failed"
      ? [{ label: "挨拶の例・口調・反応・振る舞いの特徴", reason: profile.preparation_errors.greeting }]
      : []),
    ...(profile.preparation.video === "failed"
      ? [{ label: "参考動画の取り込み", reason: profile.preparation_errors.video }]
      : []),
  ];

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label="一覧に戻る"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ border: "1px solid var(--border)" }}
          onClick={() => {
            if (isDirty || previewUnadopted) setConfirmBack(true);
            else navigate({ kind: "list" });
          }}
        >
          ← 一覧
        </button>
        <h2 className="font-display min-w-32 flex-1 text-xl font-bold break-all">
          {profile.name}
        </h2>
        {profile.is_active && <ActiveBadge />}
        <PreparationBadge profile={profile} showDetail />
        <PendingApplyBadge profile={profile} />
        <PortrayalFailedBadge profile={profile} />
      </div>

      {confirmBack && isDirty && (
        <div
          className="ui-pop-in mt-3 rounded-lg p-3"
          style={{ background: "var(--surface-alt)", border: "1.5px solid var(--gold)" }}
          role="alert"
        >
          <p className="text-sm font-semibold">
            未保存の変更{previewUnadopted ? "や、採用していない自動生成プレビュー" : ""}があります。保存せずに一覧へ戻りますか？入力とプレビューは下書きに残ります。
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              aria-label="保存せずに一覧へ戻る"
              className="rounded-lg px-3 py-2 text-sm font-bold text-white"
              style={{ background: "var(--accent)" }}
              onClick={() => navigate({ kind: "list" })}
            >
              保存せずに戻る
            </button>
            <button
              type="button"
              aria-label="編集を続ける"
              className="rounded-lg px-3 py-2 text-sm font-semibold"
              style={{ border: "1px solid var(--border)", background: "var(--surface)" }}
              onClick={() => setConfirmBack(false)}
            >
              編集を続ける
            </button>
          </div>
        </div>
      )}

      {(profile.pending_apply_count > 0 || profile.pending_switch_count > 0) && (
        <div
          className="mt-3 rounded-lg p-3"
          style={{ background: "var(--surface-alt)", border: "1.5px solid var(--gold)" }}
          role="status"
        >
          <p className="text-sm font-semibold">
            {profile.pending_switch_count > 0
              ? `⏳ 切替待ちです（${profile.pending_switch_count}件）`
              : "今のアバターへの反映待ちがあります"}
            {profile.pending_apply_count > 0 &&
              `（反映待ち ${profile.pending_apply_count}件）`}
            。下の文をチャットに貼ると実行されます。
          </p>
          {/* CR-04: open requests' phrases stay here for re-copying. */}
          {openSwitchesForProfile.map((r) => (
            <div key={r.id}>
              <PhraseBox phrase={r.phrase} kind="switch" />
              <div className="mt-1 flex justify-end">
                <RequestDeleteButton
                  ariaSubject={`「${r.profile_name}」への切り替え`}
                  deleteFn={async () =>
                    await api.deleteSwitchRequest({ request_id: r.id })
                  }
                  onDeleted={() => {
                    if (
                      phrase &&
                      phrase.kind === "switch" &&
                      phrase.text === r.phrase
                    )
                      setPhrase(null);
                  }}
                />
              </div>
            </div>
          ))}
          {openAppliesForProfile.map(
            (r) =>
              r.phrase && (
                <div key={r.id}>
                  <PhraseBox phrase={r.phrase} kind="apply" />
                  <div className="mt-1 flex justify-end">
                    <RequestDeleteButton
                      ariaSubject={`「${r.profile_name ?? profile.name}」の今のアバターへの反映`}
                      deleteFn={async () =>
                        await api.deleteGenerationRequest({ request_id: r.id })
                      }
                      onDeleted={() => {
                        if (
                          phrase &&
                          phrase.kind === "apply" &&
                          phrase.text === r.phrase
                        )
                          setPhrase(null);
                      }}
                    />
                  </div>
                </div>
              ),
          )}
        </div>
      )}

      {/* Preview */}
      <section aria-label="保存済みの設定" className="mt-4 rounded-2xl p-4" style={{ background: `color-mix(in srgb, ${profile.theme_color || DEFAULT_THEME_COLOR} 4%, var(--surface))`, border: `2px solid ${profile.theme_color || DEFAULT_THEME_COLOR}` }}>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-display text-lg font-bold">保存済みの設定</h3>
          <span
            className="rounded-full px-2 py-0.5 text-xs font-bold"
            style={{ border: "1.5px solid var(--teal)", color: "var(--teal)" }}
          >
            編集中の変更は未反映
          </span>
        </div>
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
          下のフォームで変えた内容は、保存するまでここには出ません。
        </p>
        <div className="mt-3 flex flex-col gap-4 sm:flex-row">
          <div className="shrink-0">
            <AvatarTile profile={profile} size={128} />
            <p className="mt-1 text-center text-xs" style={{ color: "var(--dim)" }}>{profile.images.length === 0 && !profile.image_base.image_ref ? "画像未設定" : profile.image_base.image_ref && profile.images.length === 0 ? `画像の参照先: ${profile.image_base.image_ref}` : "代表画像"}</p>
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">挨拶の例</p>
            {profile.preparation.greeting === "failed" ? (
              <p className="mt-1 rounded-lg p-3 text-sm" style={{ background: "var(--surface-alt)", color: "var(--accent)" }}>
                <FailureReason
                  reason={profile.preparation_errors.greeting}
                  message="挨拶の例の作成に失敗しました。「挨拶の例を再作成」から作り直せます。"
                />
                {profile.greeting && <span className="block mt-1" style={{ color: "var(--text)" }}>前回の挨拶の例: 「{profile.greeting}」</span>}
              </p>
            ) : profile.greeting ? (
              <p className="mt-1 rounded-lg p-3 text-sm whitespace-pre-wrap" style={{ background: "var(--surface-alt)" }}>「{profile.greeting}」</p>
            ) : profile.preparation.greeting === "pending" ? (
              <p className="mt-1 flex items-center gap-2 rounded-lg p-3 text-sm" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>{greetingRequestOpen && <Spinner size={14} />}{greetingRequestOpen ? "挨拶の例を作成中です。完了するとここに表示されます。" : "挨拶の例はまだ作られていません。「自動生成」でプレビューを作り、保存で採用できます。"}</p>
            ) : (
              <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>未設定</p>
            )}
            <div className="mt-2">
              <button
                type="button"
                aria-label="挨拶の例を再作成する"
                className="inline-flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold"
                style={{ border: "1px solid var(--border)" }}
                disabled={greetingRequestOpen || greetingRegenMut.isPending}
                onClick={() => {
                  setGreetingMsg("");
                  greetingRegenMut.mutate(
                    JSON.stringify({
                      name: profile.name,
                      // Top-level: the server reads this flag to let an
                      // explicit re-creation replace even a hand-written
                      // greeting (ordinary generation never does).
                      explicit_greeting_regeneration: true,
                      speech_style: profile.speech.style,
                      tuning: profile.speech.tuning,
                      call_user_as: profile.call_user_as,
                      speech_structured: {
                        first_person: profile.speech.structured.first_person,
                        second_person: profile.speech.structured.second_person,
                        call_user_as: profile.call_user_as,
                        memo: profile.speech.structured.memo,
                      },
                      speech_sources: profile.speech.sources,
                      background: profile.background.text,
                      user_relationship: profile.background.user_relationship ?? null,
                      flavor_level: profile.flavor?.level ?? 3,
                      flavor_traits: (profile.flavor?.traits ?? []).map((t) => ({
                        ...t,
                        frequency: t.frequency ?? null,
                        effective_frequency: effectiveFlavorFrequency(t, profile.flavor?.level ?? 3),
                      })),
                      links: profile.background.links,
                      note: "挨拶の例（greeting）を再作成してください。短い自己紹介・挨拶を生成し、結果は {greeting: string} で返してください。口調の構造化欄のうち手動指定（speech_sources が manual）の欄は変更せず、未設定・自動の欄は背景から推定して result の speech に含めて返してください。user_relationship（私との関係）が指定されている場合は、その関係性に倣った接し方で挨拶の例を作ってください。speech.tuning.free_note はユーザーの追加の指示です。空でなければ、挨拶の例・口調の生成ではこの指示に従ってください。反応・振る舞いの特徴の項目を推定できる場合は result の flavor_traits に含めて返してください（手動指定の項目は変更しないでください）。各反応・振る舞いの特徴の項目は effective_frequency（実効頻度）に従ってください（0の項目は出さない）。",
                    }),
                  );
                }}
              >
                {(greetingRegenMut.isPending || greetingRequestOpen) && (
                  <Spinner size={14} />
                )}
                {greetingRegenMut.isPending
                  ? "作成中…"
                  : greetingRequestOpen
                    ? "再作成中…"
                    : "挨拶の例を再作成"}
              </button>
              {greetingMsg && (
                <p className="mt-2 rounded-lg p-3 text-sm" style={{ background: "var(--surface-alt)" }} role="status">
                  {greetingMsg}
                </p>
              )}
            </div>
            <p className="mt-3 text-sm font-semibold">口調</p>
            <ul className="mt-1 space-y-1 text-sm">
              {(
                [
                  { label: "一人称", value: profile.speech.structured.first_person, source: profile.speech.sources.first_person },
                  { label: "一般的な二人称", value: profile.speech.structured.second_person, source: profile.speech.sources.second_person },
                  { label: "私の呼び方", value: profile.call_user_as, source: profile.speech.sources.call_user_as },
                  { label: "話し方の補足規則", value: profile.speech.structured.memo, source: profile.speech.sources.memo },
                  { label: "話し方", value: profile.speech.style, source: profile.speech.sources.style },
                ] as const
              ).map((row) => (
                <li key={row.label} className="flex flex-wrap items-center gap-2">
                  <span style={{ color: "var(--dim)" }}>{row.label}:</span>
                  <span className="break-words">{row.value ?? "未設定"}</span>
                  <SpeechSourceBadge source={row.source} hasValue={!!row.value} />
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* Preparation / portrayal / video status (kept out of the slim
          preview above; the editable values live in the form below). */}
      <section aria-label="自動生成の状況" className="mt-4 rounded-2xl p-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
        <h3 className="font-display text-lg font-bold">自動生成の状況</h3>
            <PreparationChecklist profile={profile} />
        {profile.background.portrayal_focus && (
          <div className="mt-3">
            <p className="text-sm font-semibold">演じる時期・状況が使えているか</p>
                {profile.background.portrayal_focus_status === "failed" && (
                  <div className="mt-2 rounded-lg p-3 text-sm" style={{ background: "var(--surface-alt)", border: "1.5px solid var(--accent)" }} role="status">
                    <PortrayalFailedBadge profile={profile} />
                    <p className="mt-2">
                      理由: {profile.background.portrayal_focus_failure_reason ?? "指定の姿・状況に当たる資料がありませんでした"}
                    </p>
                    {portrayalCheckedLabels(profile).length > 0 && (
                      <p className="mt-1" style={{ color: "var(--dim)" }}>
                        確認した資料: {portrayalCheckedLabels(profile).join("・")}
                      </p>
                    )}
                    <p className="mt-1" style={{ color: "var(--dim)" }}>
                      この指定は使われていないため、全体の姿で応答します。資料に合う部分が見つかれば、自動で有効に戻ります。
                    </p>
                  </div>
                )}
                {profile.background.portrayal_focus_status === "ok" && (
                  <p className="mt-1 text-sm" style={{ color: "var(--teal)" }}>
                    ✓ 指定に合う資料が見つかりました（使えています
                    {portrayalCheckedLabels(profile).length > 0 && `／確認した資料: ${portrayalCheckedLabels(profile).join("・")}`}
                    ）
                  </p>
                )}
          </div>
        )}
        {(profile.background.video_urls ?? []).length > 0 && (
          <div className="mt-3">
            <p className="text-sm font-semibold">参考動画の取り込み</p>
                <p className="mt-1 flex flex-wrap items-center gap-1.5 text-sm">
                  状態:{" "}
                  {profile.preparation.video === "done"
                    ? "完了"
                    : profile.preparation.video === "pending"
                      ? (profile.open_auto_generation_kinds ?? []).includes(
                          "video_transcript",
                        )
                        ? "取り込み中"
                        : "まだ取り込まれていません（「自動生成」でプレビューを作り、保存で採用できます）"
                      : profile.preparation.video === "failed"
                        ? "失敗"
                        : "対象外"}
                  {profile.preparation.video === "pending" &&
                    (profile.open_auto_generation_kinds ?? []).includes(
                      "video_transcript",
                    ) && <Spinner size={13} />}
                  {profile.preparation.video === "failed" && (
                    <span style={{ color: "var(--accent)" }}>
                      <FailureReason
                        reason={profile.preparation_errors.video}
                        message="参考動画の取り込みに失敗しました。URLを確認して、「自動生成」で作り直してください。"
                      />
                    </span>
                  )}
                </p>
                {profile.background.video_notes && (
                  <>
                    <p className="mt-2 text-sm font-semibold">動画メモ</p>
                    <p className="mt-1 rounded-lg p-3 text-sm whitespace-pre-wrap" style={{ background: "var(--surface-alt)" }}>{profile.background.video_notes}</p>
                  </>
                )}
                {(profile.background.unreadable_videos ?? []).length > 0 && (
                  <div className="mt-2">
                    <p className="text-sm font-semibold" style={{ color: "var(--accent)" }}>取り込めなかった動画</p>
                    <ul className="mt-1 list-disc pl-5 text-sm space-y-1" style={{ color: "var(--accent)" }}>
                      {(profile.background.unreadable_videos ?? []).map((u) => (
                        <li key={u} className="break-all">{u}</li>
                      ))}
                    </ul>
                  </div>
                )}
          </div>
        )}
        {(profile.background.video_urls ?? []).length === 0 &&
          profile.background.video_notes && (
            <div className="mt-3">
              <p className="text-sm font-semibold">動画メモ</p>
              <p className="mt-1 rounded-lg p-3 text-sm whitespace-pre-wrap" style={{ background: "var(--surface-alt)" }}>{profile.background.video_notes}</p>
            </div>
          )}
            {profile.preparation.status === "needs_attention" && (
              <div className="mt-3 rounded-lg p-3" style={{ border: "1.5px solid var(--accent)" }} aria-label="失敗した項目">
                <p className="text-sm font-bold" style={{ color: "var(--accent)" }}>失敗した項目</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {profile.preparation.image === "failed" && (
                    <button type="button" aria-label="画像をもう一度生成する" className="rounded-lg px-3 py-2 text-sm font-semibold text-white" style={{ background: "var(--accent)" }} disabled={imageGenMut.isPending || profile.image_preview?.status === "generating"} onClick={() => imageGenMut.mutate()}>
                      画像を作り直す
                    </button>
                  )}
                  {profile.preparation.link_summary === "failed" && (
                    <button type="button" aria-label="参考リンクのまとめを作り直す" className="rounded-lg px-3 py-2 text-sm font-semibold text-white" style={{ background: "var(--accent)" }} disabled={genMut.isPending} onClick={() => genMut.mutate({ kind: "link_summary", payload: JSON.stringify({ links: profile.background.links }) })}>
                      参考リンクのまとめを作り直す
                    </button>
                  )}
                  {profile.preparation.greeting === "failed" && (
                    <button type="button" aria-label="挨拶の例を作り直す" className="rounded-lg px-3 py-2 text-sm font-semibold text-white" style={{ background: "var(--accent)" }} disabled={genMut.isPending} onClick={() => genMut.mutate({ kind: "trial_conversation", payload: JSON.stringify({ name: profile.name, speech_style: profile.speech.style, tuning: profile.speech.tuning, call_user_as: profile.call_user_as, background: profile.background.text, user_relationship: profile.background.user_relationship ?? null, video_notes: profile.background.video_notes ?? null, note: "失敗した挨拶の例生成の再試行" }) })}>
                      挨拶の例を作り直す
                    </button>
                  )}
                  {profile.preparation.video === "failed" && (
                    <button type="button" aria-label="参考動画を取り込み直す" className="rounded-lg px-3 py-2 text-sm font-semibold text-white" style={{ background: "var(--accent)" }} disabled={genMut.isPending} onClick={() => genMut.mutate({ kind: "video_transcript", payload: JSON.stringify({ video_urls: profile.background.video_urls ?? [] }) })}>
                      参考動画を取り込み直す
                    </button>
                  )}
                </div>
                {profile.preparation.image === "failed" && (
                  <div className="mt-3">
                    <p className="text-sm font-semibold">画像が作れない場合</p>
                    <ul className="mt-1 list-disc pl-5 text-sm space-y-1">
                      <li>外見の特徴を直して、下の「見た目」にある「画像を生成」で作り直す</li>
                      <li>下の「アバター画像」で別の画像をアップロードする</li>
                      <li>画像なしで利用する</li>
                    </ul>
                    <button type="button" aria-label="画像なしで利用する" className="mt-2 rounded-lg px-3 py-2 text-sm font-semibold" style={{ border: "1px solid var(--border)" }} disabled={imageNoneMut.isPending} onClick={() => imageNoneMut.mutate()}>
                      {imageNoneMut.isPending ? "変更中…" : "画像なしで利用する"}
                    </button>
                  </div>
                )}
              </div>
            )}
      </section>

      <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>
        作成元:{" "}
        {profile.origin.type === "imported"
          ? "取り込んだもの"
          : profile.origin.type === "auto_saved"
            ? "チャットから自動保存"
            : "このアプリで作成"}
        {profile.origin.chat_link ? `（${profile.origin.chat_link}）` : ""} ／ 作成:{" "}
        {fmtDate(profile.created_at)} ／ 更新: {fmtDate(profile.updated_at)} ／ 最終使用:{" "}
        {fmtDate(profile.last_used_at)}
      </p>

      {/* CR-13: only a switch-button phrase stays here (near its button).
          A save-created phrase renders under the save buttons instead —
          see the edit form below. The pending banner above remains the
          re-copy path for every open request. */}
      {phrase && phrase.origin === "switch" && (
        <PhraseBox phrase={phrase.text} kind={phrase.kind} />
      )}
      {saveMsg && (
        <p className="mt-2 rounded-lg p-3 text-sm" style={{ background: "var(--surface-alt)" }}>
          {saveMsg}
        </p>
      )}
      {saveError && (
        <p className="mt-2 text-sm" style={{ color: "var(--accent)" }}>
          {saveError}
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          aria-label="アバターを複製"
          className="rounded-lg px-3 py-2 text-sm font-semibold"
          style={{ border: "1px solid var(--border)" }}
          disabled={dupMut.isPending}
          onClick={() => dupMut.mutate()}
        >
          複製
        </button>
        {!profile.is_default &&
          (confirmDelete ? (
            <span className="ui-pop-in inline-flex flex-wrap items-center gap-2">
              <span className="flex items-center text-sm" style={{ color: "var(--accent)" }}>
                削除しますか？30日間はゴミ箱から戻せます。その後は完全に削除されます。キャラチャット側は消えません。
              </span>
              <button
                type="button"
                aria-label="削除を確定する"
                className="rounded-lg px-3 py-2 text-sm font-bold text-white"
                style={{ background: "var(--accent)" }}
                disabled={delMut.isPending}
                onClick={() => delMut.mutate()}
              >
                削除する
              </button>
              <button
                type="button"
                aria-label="削除をやめる"
                className="rounded-lg px-3 py-2 text-sm"
                style={{ border: "1px solid var(--border)" }}
                onClick={() => setConfirmDelete(false)}
              >
                やめる
              </button>
            </span>
          ) : (
            <button
              type="button"
              aria-label="アバターを削除"
              className="rounded-lg px-3 py-2 text-sm font-semibold"
              style={{ border: "1px solid var(--accent)", color: "var(--accent)" }}
              onClick={() => setConfirmDelete(true)}
            >
              削除
            </button>
          ))}
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        複製・削除はすぐに実行されます。切り替えは、一覧のカードから行えます。
      </p>
      {elementsWarning && (
        <div className="mt-2">
          <ElementsChangedNote text={elementsWarning} />
        </div>
      )}

      {/* Images */}
      <section aria-label="アバター画像" className="mt-6">
        <h3 className="font-display text-lg font-bold">アバター画像</h3>
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
          画像の追加・削除・代表画像の変更はすぐに保存されます。外見の特徴から画像を作る場合は、下の「見た目」にある「画像を生成」を使ってください（保存だけでは画像は変わりません）。
        </p>
        {profile.images.length === 0 && profile.is_default ? (
          <div className="mt-2">
            <img
              src={jollyImage}
              alt={`${profile.name}の画像（デフォルトの画像）`}
              className="h-40 w-40 rounded-xl object-contain"
              style={{ background: "var(--surface-alt)", border: "1.5px solid var(--border)" }}
            />
            <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
              画像が未設定のため、デフォルトの画像を表示しています。
              {profile.image_base.image_ref && (
                <>
                  {" "}
                  画像の参照先: {profile.image_base.image_ref}
                </>
              )}
            </p>
          </div>
        ) : profile.images.length === 0 ? (
          <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
            画像は未設定です。
            {profile.image_base.image_ref && (
              <>
                {" "}
                画像の参照先: {profile.image_base.image_ref}
              </>
            )}
          </p>
        ) : (
          <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {profile.images.map((img) => {
              const src = img.url ?? (/^https?:\/\//.test(img.file) ? img.file : null);
              return (
                <figure
                  key={img.id}
                  className="rounded-xl p-2"
                  style={{
                    background: "var(--surface)",
                    border: img.is_primary
                      ? "2px solid var(--teal)"
                      : "1px solid var(--border)",
                  }}
                >
                  {src ? (
                    <img
                      src={src}
                      alt={`${profile.name}の画像`}
                      className="h-28 w-full rounded-lg object-cover"
                    />
                  ) : (
                    <div
                      className="flex h-28 w-full items-center justify-center rounded-lg text-xs"
                      style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                    >
                      {img.file}
                    </div>
                  )}
                  <figcaption className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                    {img.is_primary
                      ? `代表画像（${imageSourceLabel(img.source)}）`
                      : imageSourceLabel(img.source)}
                  </figcaption>
                  <div className="mt-1 flex gap-1">
                    {!img.is_primary && (
                      <button
                        type="button"
                        aria-label="この画像を代表画像にする"
                        className="rounded-lg px-2 py-1 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                        style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }}
                        onClick={() => primaryMut.mutate(img.id)}
                      >
                        代表画像にする
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="この画像を削除する"
                      className="rounded-lg px-2 py-1 text-xs font-bold shadow-sm transition hover:opacity-90 active:scale-[0.98]"
                      style={{ border: "1.5px solid var(--accent)", color: "var(--accent)", background: "var(--surface)" }}
                      onClick={() => removeImgMut.mutate(img.id)}
                    >
                      削除
                    </button>
                  </div>
                </figure>
              );
            })}
          </div>
        )}
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <span className="text-sm font-semibold">
              アップロードで追加（PNG/JPG/WebP・10MBまで）
            </span>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <label htmlFor="d-upload" className={uploadButtonClass} style={{ background: "var(--accent)", color: "var(--accent-ink)", border: "1.5px solid var(--accent)" }}>
                <UploadIcon />
                画像をアップロード
              </label>
              <input
                id="d-upload"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label="画像ファイルをアップロードして追加"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) uploadMut.mutate(file);
                }}
              />
              {uploadMut.isPending && (
                <span className="inline-flex items-center gap-2 text-sm" style={{ color: "var(--dim)" }} role="status">
                  <Spinner size={14} />
                  アップロード中…
                </span>
              )}
            </div>
          </div>
          <div>
            <label htmlFor="d-imgurl" className="text-sm font-semibold">
              URLで追加
            </label>
            <div className="mt-1 flex gap-2">
              <input
                id="d-imgurl"
                {...FIELDS.addImageByUrl.url}
                aria-label="URLで画像を追加"
                className={`${inputCls} ${urlAddInputDisabled ? "opacity-50" : ""}`}
                style={inputStyle}
                value={urlInput}
                placeholder="https://…"
                disabled={urlAddInputDisabled}
                onChange={(e) => setUrlInput(e.target.value)}
              />
              <button
                type="button"
                aria-label="URLの画像を追加"
                className="shrink-0 rounded-lg px-4 py-2 text-sm font-bold text-white shadow-sm transition hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                style={{ background: "var(--accent)", border: "1.5px solid var(--accent)" }}
                disabled={urlAddButtonDisabled}
                onClick={() => addUrlMut.mutate()}
              >
                ＋ URLで追加
              </button>
            </div>
            <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
              外見の特徴を入力している間は使えません。どちらか一方だけ使えます。
            </p>
          </div>
        </div>
        <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {IMAGE_NOTICE}
        </p>
      </section>

      {/* Edit form */}
      {form && (
        <section aria-label="アバターの編集" className="mt-6">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-display text-lg font-bold">設定の編集</h3>
            {isDirty && (
              <span
                className="rounded-full px-2 py-0.5 text-xs font-bold text-white"
                style={{ background: "var(--gold)" }}
                role="status"
              >
                未保存の変更があります
              </span>
            )}
          </div>
          <div className="mt-3">
            <ProfileFormFields
              form={form}
              setForm={setForm}
              showOptional={showOptionalDetail}
              onToggleOptional={() => setShowOptionalDetail(!showOptionalDetail)}
              hasImage={profile.image_base.type === "image" || profile.images.length > 0}
              editImageUrlInput={urlInput}
              backgroundRegenNote
              elementsNote={
                profileHasRepresentativeImage
                  ? "下の「画像を生成」で新しい画像を作れます。プレビューを採用するまで代表画像は変わりません。"
                  : "下の「画像を生成」で新しい画像を作れます。代表画像がないため、完了すると自動で代表画像になります。"
              }
              elementsChanged={!!elementsWarning}
              elementsChangedNote={elementsWarning ?? undefined}
              elementsSlot={
                <ImageGenerationPanel
                  status={profile.image_preview?.status ?? null}
                  previewUrl={profile.image_preview?.url ?? null}
                  error={profile.image_preview?.error ?? null}
                  elementsFilled={elementsFilled}
                  description={
                    profileHasRepresentativeImage
                      ? "この指定で画像を作ります（編集中の指定は一緒に保存され、他の変更は未保存のままです）。プレビューを採用するまで代表画像は変わりません。"
                      : "この指定で画像を作ります（編集中の指定は一緒に保存され、他の変更は未保存のままです）。代表画像がないため、完了すると自動で代表画像になります。"
                  }
                  readyNote={
                    profileHasRepresentativeImage
                      ? "生成プレビュー（まだ代表画像ではありません）"
                      : "生成プレビュー（「この画像を代表画像にする」で代表画像になります）"
                  }
                  staleWarning={
                    previewStale
                      ? "⚠ 外見の特徴が変わっています。プレビューは変更前の指定で作られた画像で、採用すると代表画像になります。作り直す場合は「画像を生成」を押してください。"
                      : null
                  }
                  generatingNote={
                    profileHasRepresentativeImage
                      ? "生成中です（数十秒かかる場合があります）。完了するとプレビューが表示されます。"
                      : "生成中です（数十秒かかる場合があります）。完了すると自動で代表画像になります。"
                  }
                  generatePending={imageGenMut.isPending}
                  onGenerate={() => imageGenMut.mutate()}
                  onAdopt={() => adoptPreviewMut.mutate()}
                  adoptPending={adoptPreviewMut.isPending}
                  onDiscard={() => discardPreviewMut.mutate()}
                  discardPending={discardPreviewMut.isPending}
                  previewAlt={`${profile.name}の生成した画像のプレビュー`}
                />
              }
              afterCharacterSlot={
                <AutoGenerationPanel
                  onRun={() => void startPreview()}
                  running={autoGenRunning}
                  starting={preview.starting}
                  disabled={!form || saveMut.isPending || !form.name.trim()}
                  notGeneratedLabels={autoGenNotGeneratedLabels}
                  failedItems={autoGenFailedItems}
                  note="押しても保存されず、今のアバターは変わりません。未保存の入力は消えません。手で直した項目は原則上書きされません（人物設定を変えた場合の挨拶の例・動画メモは、プレビューを採用すると置き換わります）。"
                  preview={preview}
                  previewStaleInput={
                    !!preview.snapshot &&
                    preview.snapshot !== JSON.stringify(form)
                  }
                  manualSpeechKeys={manualSpeechKeysOf(form)}
                  manualFlavorLabels={manualFlavorLabelsOf(form)}
                />
              }
              categorySlot={
                <ProfileCategoryEditor
                  profile={profile}
                  selected={categoryIds}
                  onChange={setCategoryIds}
                />
              }
              relationsSlot={
                <CharacterRelationsEditor
                  relations={form.characterRelations ?? []}
                  onChange={(characterRelations) =>
                    setForm({ ...form, characterRelations })
                  }
                  selfId={profile.id}
                  selfCategoryIds={categoryIds}
                />
              }
              optionsSlot={
                <>
          <fieldset className="mt-4">
            <legend className="text-sm font-semibold">
              名前・人物設定を大きく変える場合、過去の出来事・思い出をどうしますか
            </legend>
            <div className="mt-1 flex flex-wrap gap-3 text-sm">
              {(
                [
                  ["keep", "引き継ぐ"],
                  ["reset", "記憶を消す"],
                  ["duplicate", "複製して新しいアバターにする"],
                ] as const
              ).map(([v, label]) => (
                <label key={v} className="flex min-h-9 items-center gap-1.5">
                  <input
                    type="radio"
                    name="memory-choice"
                    className="h-5 w-5"
                    checked={memoryChoice === v}
                    onChange={() => setMemoryChoice(v)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          {/* CR-24: キャラチャットに反映する */}
          <div className="mt-4">
            <CharaChatSyncField
              status={charaStatus.data}
              checked={syncChecked}
              onChange={(v) => setSyncOverride(v)}
              lastSyncedAt={profile.chara_chat_synced_at}
            />
          </div>

                </>
              }
            />
          </div>

          <div className="mt-4 space-y-3">
            <div>
              <h4 className="text-sm font-bold">保存済みの内容を反映</h4>
              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                編集中の変更は含まれません。
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              aria-label="キャラチャットへ反映する"
              className="rounded-lg px-3 py-2 text-sm font-semibold"
              style={{ border: "1px solid var(--border)" }}
              disabled={genMut.isPending || !charaStatus.data?.available}
              title={charaStatus.data?.available ? undefined : "キャラチャットが見つからないため使えません"}
              onClick={() =>
                genMut.mutate({
                  kind: "chara_chat_sync",
                  payload: JSON.stringify({}),
                })
              }
            >
              キャラチャットへ反映する
            </button>
              </div>
            </div>
          </div>

          {isDirty && (
            <p className="mt-4 text-sm font-bold" style={{ color: "var(--gold)" }} role="status">
              未保存の変更があります（カテゴリも一緒に保存されます）
            </p>
          )}
          {elementsWarning && (
            <div className="mt-4">
              <ElementsChangedNote text={elementsWarning} />
            </div>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="保存する（次に切り替えたときに反映）"
              className="inline-flex items-center justify-center gap-2 rounded-lg px-5 py-2.5 text-sm font-bold"
              style={{ border: "2px solid var(--accent)", color: "var(--accent)" }}
              disabled={saveMut.isPending || preview.starting || !form.name.trim()}
              onClick={() => saveMut.mutate(false)}
            >
              {saveMut.isPending && <Spinner size={14} />}
              {saveMut.isPending ? "保存中…" : "保存する（次に切り替えたときに反映）"}
            </button>
            {profile.is_active && (
              <button
                type="button"
                aria-label="保存して今すぐ反映"
                className="inline-flex items-center justify-center gap-2 rounded-lg px-5 py-2.5 text-sm font-bold text-white"
                style={{ background: "var(--accent)" }}
                disabled={saveMut.isPending || preview.starting || !form.name.trim()}
                onClick={() => saveMut.mutate(true)}
              >
                {saveMut.isPending && <Spinner size={14} />}
                {saveMut.isPending ? "保存中…" : "保存して今すぐ反映"}
              </button>
            )}
            <button
              type="button"
              aria-label="一覧へ戻る"
              className="rounded-lg px-4 py-2 text-sm font-bold"
              style={{ border: "1.5px solid var(--border)", background: "var(--surface-alt)" }}
              onClick={() => {
                if (isDirty || previewUnadopted) setConfirmBack(true);
                else navigate({ kind: "list" });
              }}
            >
              一覧へ戻る
            </button>
          </div>
          <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
            保存だけでは自動生成も画像生成も行われません。自動生成はキャラクター設定欄の下の「自動生成」、画像生成は「見た目」の「画像を生成」から行います。
            {profile.is_active
              ? "「保存して今すぐ反映」では、表示される文をチャットに貼ってください。"
              : "切り替えは、一覧のカードから行えます。"}
          </p>
          {!form.name.trim() && (
            <p className="mt-1 text-xs" style={{ color: "var(--accent)" }}>
              名前は必須です。
            </p>
          )}
          {/* CR-13: the phrase created by 「保存して今すぐ反映」 appears
              right here, directly under the button that was pressed, so
              copying it finishes in place. */}
          {phrase && phrase.origin === "save" && (
            <div
              ref={savePhraseRef}
              data-phrase-placement="under-save-button"
              className="mt-3"
            >
              <PhraseBox phrase={phrase.text} kind={phrase.kind} />
            </div>
          )}
        </section>
      )}

      {/* CR-13 fallback: right after a save the form is briefly null
          (until the refetched profile repopulates it); keep the
          save-created phrase visible in the same spot meanwhile. */}
      {!form && phrase && phrase.origin === "save" && (
        <div
          ref={savePhraseRef}
          data-phrase-placement="under-save-button"
          className="mt-3"
        >
          <PhraseBox phrase={phrase.text} kind={phrase.kind} />
        </div>
      )}

      {/* Trial conversation */}
      <section aria-label="挨拶の例の試し作成" className="mt-8">
        <h3 className="font-display text-lg font-bold">挨拶の例の試し作成</h3>
        <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
          保存済みの設定で短い挨拶の例を作ります。完了すると挨拶の例・口調・反応・振る舞いの特徴に反映される場合があります。過去の出来事・思い出には残りません。
        </p>
        <button
          type="button"
          aria-label="試しに挨拶の例を作る"
          className="mt-2 rounded-lg px-4 py-2 text-sm font-semibold text-white"
          style={{ background: "var(--accent)" }}
          disabled={genMut.isPending}
          onClick={() =>
            genMut.mutate({
              kind: "trial_conversation",
              payload: JSON.stringify({
                name: profile.name,
                speech_style: profile.speech.style,
                tuning: profile.speech.tuning,
                call_user_as: profile.call_user_as,
                // No explicit_greeting_regeneration here: a trial
                // creation must not replace a hand-written greeting.
                speech_structured: {
                  first_person: profile.speech.structured.first_person,
                  second_person: profile.speech.structured.second_person,
                  call_user_as: profile.call_user_as,
                  memo: profile.speech.structured.memo,
                },
                speech_sources: profile.speech.sources,
                background: profile.background.text,
                user_relationship: profile.background.user_relationship ?? null,
                video_notes: profile.background.video_notes ?? null,
                flavor_level: profile.flavor?.level ?? 3,
                flavor_traits: (profile.flavor?.traits ?? []).map((t) => ({
                  ...t,
                  frequency: t.frequency ?? null,
                  effective_frequency: effectiveFlavorFrequency(t, profile.flavor?.level ?? 3),
                })),
              }),
            })
          }
        >
          試しに挨拶の例を作る
        </button>
        <ul className="mt-3 space-y-2">
          {trialResults.map((r) => (
            <li
              key={r.id}
              className="rounded-xl p-3 text-sm"
              style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            >
              <div className="flex items-center gap-2">
                <StatusChip status={r.status} />
                <span className="text-xs" style={{ color: "var(--dim)" }}>
                  {fmtDate(r.created_at)}
                </span>
              </div>
              {r.status === "completed" && r.result && (
                <p className="mt-2 whitespace-pre-wrap">{parseTrialText(r.result)}</p>
              )}
              {r.status === "failed" && (
                <p className="mt-2" style={{ color: "var(--accent)" }}>
                  <FailureReason
                    reason={r.reason}
                    message="試しの挨拶の例の作成に失敗しました。もう一度お試しください。"
                  />
                </p>
              )}
            </li>
          ))}
        </ul>
      </section>

      {/* Generation requests for this profile */}
      <section aria-label="生成・反映の記録" className="mt-8">
        <h3 className="font-display text-lg font-bold">生成・反映の記録</h3>
        {(genList.data?.requests ?? []).length === 0 ? (
          <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
            生成・反映の記録はありません。
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {(genList.data?.requests ?? []).map((r) => (
              <li
                key={r.id}
                className="flex flex-wrap items-center gap-2 rounded-xl p-3 text-sm"
                style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
              >
                <span className="font-semibold">{genKindLabel(r.kind)}</span>
                <StatusChip status={r.status} />
                <span className="text-xs" style={{ color: "var(--dim)" }}>
                  {fmtDate(r.created_at)}
                </span>
                {r.status === "failed" && (
                  <span style={{ color: "var(--accent)" }}>
                    <FailureReason
                      reason={r.reason}
                      message={`${genKindLabel(r.kind)}に失敗しました。作り直すか、この記録を削除してください。`}
                    />
                  </span>
                )}
                {canDeleteRequest(r.status) && (
                  <span className="ml-auto">
                    <RequestDeleteButton
                      ariaSubject={`${genKindLabel(r.kind)}の記録`}
                      deleteFn={async () =>
                        await api.deleteGenerationRequest({ request_id: r.id })
                      }
                      onDeleted={() => {
                        if (
                          r.kind === "profile_apply" &&
                          phrase &&
                          phrase.kind === "apply" &&
                          r.phrase &&
                          phrase.text === r.phrase
                        )
                          setPhrase(null);
                      }}
                    />
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Export */}
      <section aria-label="書き出し" className="mt-8">
        <h3 className="font-display text-lg font-bold">ファイルに書き出す</h3>
        <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
          JSONファイルとして書き出します。あなたに関する情報（過去の出来事・思い出・私の呼び方）を含めるか選べます。
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            aria-label="あなたに関する情報を含めて書き出す"
            className="rounded-lg px-3 py-2 text-sm font-semibold"
            style={{ border: "1px solid var(--border)" }}
            onClick={() => void exportJson(true)}
          >
            あなたに関する情報を含めて書き出す
          </button>
          <button
            type="button"
            aria-label="あなたに関する情報を除いて書き出す"
            className="rounded-lg px-3 py-2 text-sm font-semibold"
            style={{ border: "1px solid var(--border)" }}
            onClick={() => void exportJson(false)}
          >
            あなたに関する情報を除いて書き出す
          </button>
        </div>
      </section>

      {/* History */}
      <section aria-label="変更履歴" className="mt-8">
        <h3 className="font-display text-lg font-bold">変更履歴（最新20件）</h3>
        {(history.data?.versions ?? []).length === 0 ? (
          <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
            履歴はまだありません。編集を保存すると、変更前の状態がここに残ります。
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {(history.data?.versions ?? []).map((v) => (
              <li
                key={v.id}
                className="flex flex-wrap items-center gap-2 rounded-xl p-3 text-sm"
                style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
              >
                <span className="font-semibold">{v.label}</span>
                <span style={{ color: "var(--dim)" }}>
                  {v.name} ／ {fmtDate(v.created_at)}
                </span>
                <button
                  type="button"
                  aria-label={`${fmtDate(v.created_at)}の状態に戻す`}
                  className="ml-auto rounded-lg px-3 py-1.5 text-sm font-semibold"
                  style={{ border: "1px solid var(--border)" }}
                  disabled={restoreMut.isPending}
                  onClick={() => restoreMut.mutate(v.id)}
                >
                  この状態に戻す
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function parseTrialText(result: string): string {
  try {
    const parsed = JSON.parse(result) as { text?: string; trial_text?: string; greeting?: string };
    return parsed.greeting ?? parsed.text ?? parsed.trial_text ?? result;
  } catch {
    return result;
  }
}

// ---------------------------------------------------------------------------
// Trash view
// ---------------------------------------------------------------------------

// Days until a trashed profile is purged for good (30 days after
// deletion, floored at 0).
function trashDaysLeft(p: Profile): number {
  const deletedAt = p.deleted_at ? new Date(p.deleted_at).getTime() : Date.now();
  return Math.max(0, 30 - Math.floor((Date.now() - deletedAt) / 86_400_000));
}

function TrashView({ navigate }: { navigate: (v: View) => void }) {
  const queryClient = useQueryClient();
  const trash = useQuery({
    queryKey: ["trash"],
    queryFn: () => api.listTrash({}),
  });
  const [confirmPurge, setConfirmPurge] = useState<string | null>(null);
  const [trashError, setTrashError] = useState("");
  const restoreMut = useMutation({
    mutationFn: async (pid: string) => await api.restoreProfile({ id: pid }),
    onSuccess: () => {
      setTrashError("");
      void queryClient.invalidateQueries({ queryKey: ["trash"] });
      void queryClient.invalidateQueries({ queryKey: ["profiles"] });
    },
    onError: (e) =>
      setTrashError(e instanceof Error ? e.message : "元に戻すのに失敗しました。"),
  });
  const purgeMut = useMutation({
    mutationFn: async (pid: string) => await api.purgeProfile({ id: pid }),
    onSuccess: () => {
      setConfirmPurge(null);
      setTrashError("");
      void queryClient.invalidateQueries({ queryKey: ["trash"] });
    },
    onError: (e) =>
      setTrashError(e instanceof Error ? e.message : "完全削除に失敗しました。"),
  });
  const trashProfiles = trash.data?.profiles ?? [];
  const nearestDaysLeft =
    trashProfiles.length > 0
      ? Math.min(...trashProfiles.map((p) => trashDaysLeft(p)))
      : null;

  return (
    <div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="一覧に戻る"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ border: "1px solid var(--border)" }}
          onClick={() => navigate({ kind: "list" })}
        >
          ← 一覧
        </button>
        <h2 className="font-display text-xl font-bold">ゴミ箱</h2>
      </div>
      <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
        {trash.data && trashProfiles.length > 0
          ? `${trashProfiles.length}件あります。削除から30日で完全に削除されます（最も近い期限まで約${nearestDaysLeft}日）。`
          : "削除から30日を過ぎると、自動で完全に削除されます。"}
      </p>
      {(trashError || trash.error) && (
        <p className="mt-2 text-sm" style={{ color: "var(--accent)" }} role="alert">
          {trashError || "ゴミ箱の読み込みに失敗しました。再度お試しください。"}
        </p>
      )}
      {trash.isPending && <LoadingNote className="mt-6 justify-center" />}
      {trash.data && trash.data.profiles.length === 0 && (
        <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>
          ゴミ箱は空です。
        </p>
      )}
      <div className="mt-4 space-y-3">
        {(trash.data?.profiles ?? []).map((p) => {
          const daysLeft = trashDaysLeft(p);
          return (
            <article
              key={p.id}
              className="flex flex-wrap items-center gap-3 rounded-2xl p-3"
              style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            >
              <AvatarTile profile={p} size={48} />
              <div className="min-w-0 flex-1">
                <h3 className="font-display font-bold break-all">{p.name}</h3>
                <p className="text-xs" style={{ color: "var(--dim)" }}>
                  削除した日: {fmtDate(p.deleted_at)} ／ 戻せる期限まで約{daysLeft}日
                </p>
              </div>
              <button
                type="button"
                aria-label={`${p.name}を戻す`}
                className="rounded-lg px-3 py-2 text-sm font-semibold text-white"
                style={{ background: "var(--teal)" }}
                disabled={restoreMut.isPending}
                onClick={() => restoreMut.mutate(p.id)}
              >
                戻す
              </button>
              {confirmPurge === p.id ? (
                <span className="ui-pop-in inline-flex flex-wrap items-center gap-2">
                  <span className="text-sm" style={{ color: "var(--accent)" }}>
                    完全削除しますか？
                  </span>
                  <button
                    type="button"
                    aria-label={`${p.name}の完全削除を確定する`}
                    className="rounded-lg px-3 py-2 text-sm font-bold text-white"
                    style={{ background: "var(--accent)" }}
                    disabled={purgeMut.isPending}
                    onClick={() => purgeMut.mutate(p.id)}
                  >
                    完全削除
                  </button>
                  <button
                    type="button"
                    aria-label="完全削除をやめる"
                    className="rounded-lg px-3 py-2 text-sm"
                    style={{ border: "1px solid var(--border)" }}
                    onClick={() => setConfirmPurge(null)}
                  >
                    やめる
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  aria-label={`${p.name}を完全削除する`}
                  className="rounded-lg px-3 py-2 text-sm font-semibold"
                  style={{ border: "1px solid var(--accent)", color: "var(--accent)" }}
                  onClick={() => setConfirmPurge(p.id)}
                >
                  完全削除
                </button>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// App root
// ---------------------------------------------------------------------------

export function App() {
  const [view, setView] = useState<View>({ kind: "list" });
  // The current screen persists server-side (ui_settings current_view)
  // and is restored on load: if the iframe reloads while an in-app
  // generation is running/completing, the user stays on the edit
  // screen they were on instead of being dropped back to the list.
  const [viewRestored, setViewRestored] = useState(false);
  const uiSettings = useQuery({
    queryKey: ["ui-settings"],
    queryFn: () => api.getUiSettings({}),
    staleTime: Infinity,
  });
  useEffect(() => {
    if (viewRestored) return;
    if (uiSettings.isPending) return;
    const raw = uiSettings.data?.current_view ?? null;
    if (raw === "create") setView({ kind: "create" });
    else if (raw === "trash") setView({ kind: "trash" });
    else if (raw?.startsWith("detail:"))
      setView({ kind: "detail", id: raw.slice("detail:".length) });
    setViewRestored(true);
  }, [uiSettings.isPending, uiSettings.data, viewRestored]);
  const navigate = (v: View) => {
    setView(v);
    const value =
      v.kind === "detail" ? `detail:${v.id}` : v.kind;
    void api
      .setUiSetting({ key: "current_view", value })
      .catch(() => undefined);
  };

  return (
    <div className="min-h-screen" style={{ background: "var(--bg)", color: "var(--text)" }}>
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pt-4 pb-10">
        {!viewRestored ? (
          <LoadingNote className="mt-16 justify-center" />
        ) : (
          // 画面が切り替わるたびに key が変わって再マウントされ、
          // 短いフェードインで表示される。
          <div
            key={view.kind === "detail" ? `detail:${view.id}` : view.kind}
            className="ui-fade-in"
          >
            {view.kind === "list" && <ListView navigate={navigate} />}
            {view.kind === "create" && <CreateView navigate={navigate} />}
            {view.kind === "detail" && (
              <DetailView key={view.id} id={view.id} navigate={navigate} />
            )}
            {view.kind === "trash" && <TrashView navigate={navigate} />}
          </div>
        )}
      </main>
    </div>
  );
}
