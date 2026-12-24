// Privileged (host-side) handlers for アバター総合管理.
//
// CR-24: the キャラチャット auto-sync needs to know whether this
// environment contains an app to reflect profiles INTO. That must not
// depend on any environment-specific value (a fixed slug, space id, or
// app name baked into this artifact): the destination is discovered by
// FUNCTION, following the receiver-side interop contract —
//   primary: an app that publishes the self-introduction action
//     (getAvatarReceiverInfo). Whether it truly is a receiver is
//     decided by that action's RESPONSE (protocol
//     "avatar-profile-receiver", protocol_version 1); the mediator
//     performs that handshake check immediately before pushing, so
//     this scan only has to find the candidates.
//   fallback (older receivers without the self-introduction): an app
//     that publishes all of the import interface actions
//     (importCharactersBulk / getImportStates / getImportStatus).
// Neither judgment uses a slug or app id. A candidate's defined
// actions are collected from EVERY .ts file under its server/src
// (recursively, subfolders included; node_modules / dist / .generated
// and .d.ts files excluded, capped at 300 files read), because a
// receiver may split its action definitions across files (e.g.
// actions-import.ts) instead of keeping them all in actions.ts. The
// sandboxed action worker cannot read the host filesystem, so the
// scan lives here; actions
// reach it through ctx.executePrivileged and fall back to "not
// available" on any error, so a failed scan never breaks saving or
// any other feature.

import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const privileged = definePrivilegedContracts({
  findProfileImportTarget: {
    request: z.object({
      // The calling space's own slug (runtime-provided), excluded from
      // the scan so an app never "discovers" itself.
      self_slug: z.string().min(1).max(200),
      // The calling space's own directory (runtime-provided ctx.spaceDir).
      // The scan roots are derived from it — the folder it lives in
      // holds its sibling spaces — so discovery does not depend on any
      // fixed install path.
      space_dir: z.string().min(1).max(2000),
      // The self-introduction action name (primary discovery method).
      handshake_action: z.string().min(1).max(100),
      // Action names a legacy receiver must ALL publish to qualify
      // under the fallback method.
      required_actions: z.array(z.string().min(1).max(100)).min(1).max(20),
    }),
    response: z.object({
      found: z.boolean(),
      // The discovered space's slug / display name, read from its own
      // space.json at scan time (never a constant of this artifact).
      slug: z.string().nullable(),
      name: z.string().nullable(),
      // Which contract method matched: "handshake" (publishes the
      // self-introduction action; its response is verified by the
      // mediator before pushing) or "legacy" (publishes the import
      // interface actions only).
      method: z.enum(["handshake", "legacy"]).nullable(),
    }),
  },
  // CR-25: thumbnail generation for the profile list. The action worker
  // cannot read blob bytes (ctx.blobs has no read API) and has no image
  // codec, so resizing lives here on the host: read the stored blob
  // object (or fetch an external image URL), downscale with Bun.Image
  // to fit inside max_size × max_size (aspect preserved, never
  // upscaled), re-encode as WebP, and hand the bytes back base64'd so
  // the action can store them as a thumbnail blob via ctx.blobs.put.
  // Every failure is reported as { ok: false } — the caller falls back
  // to the original image URL, so a failed thumbnail never breaks the
  // list.
  makeThumbnail: {
    request: z.object({
      // The calling space's own directory (runtime-provided ctx.spaceDir),
      // under which blobs/objects holds the stored blob bytes.
      space_dir: z.string().min(1).max(2000),
      // Stored blob key to thumbnail (avatars/<profile>/<img>), or null
      // when the source is an external URL instead.
      blob_key: z.string().max(2000).nullable(),
      // External http(s) image URL to thumbnail, or null when blob_key
      // is given.
      source_url: z.string().max(2000).nullable(),
      // Maximum width/height of the thumbnail in pixels.
      max_size: z.number().int().min(16).max(2048),
    }),
    response: z.object({
      ok: z.boolean(),
      data_base64: z.string().nullable(),
      content_type: z.string().nullable(),
      reason: z.string().nullable(),
    }),
  },
  // CR-30/CR-31 (rebuilt on v1.9): the chara-chat handover variant.
  // exportAllProfiles attaches the primary image's data to its output
  // as base64 (thumb_base64) ONLY as a dedicated small variant: WebP,
  // longest side <= max_size px, decoded size <= max_bytes, base64
  // length <= max_base64_chars. The variant is stored content-
  // addressed under handover/<hash>.webp (same key scheme as thumbs/).
  // Like makeThumbnail, all byte IO lives here on the host: when a
  // variant blob already exists at variant_key it is read back,
  // checked against the size caps by length only, and returned as-is
  // (already_stored=true); otherwise the source blob is re-encoded —
  // quality is stepped down first, then the dimensions — until the
  // caps are met, and the caller stores the returned bytes under
  // variant_key via ctx.blobs.put. When no encoding fits, ok=false
  // and the caller simply omits thumb_base64. total_sha256 is the
  // sha256 hex of the decoded variant bytes, computed here on the
  // host on both the read-back and the generation path, so callers
  // never have to decode or re-hash the payload themselves.
  makeHandoverVariant: {
    request: z.object({
      // The calling space's own directory (runtime-provided ctx.spaceDir),
      // under which blobs/objects holds the stored blob bytes.
      space_dir: z.string().min(1).max(2000),
      // Stored blob key of the source (uploaded) image.
      blob_key: z.string().min(1).max(2000),
      // Content-addressed key the variant blob lives under
      // (handover/<hash>.webp).
      variant_key: z.string().min(1).max(2000),
      // Maximum width/height of the variant in pixels.
      max_size: z.number().int().min(16).max(2048),
      // Maximum decoded byte size of the variant.
      max_bytes: z.number().int().min(100).max(1000000),
      // Maximum base64 character length of the variant.
      max_base64_chars: z.number().int().min(100).max(2000000),
    }),
    response: z.object({
      ok: z.boolean(),
      data_base64: z.string().nullable(),
      byte_length: z.number().nullable(),
      // sha256 hex of the decoded variant bytes (null when ok=false).
      total_sha256: z.string().nullable(),
      width: z.number().nullable(),
      height: z.number().nullable(),
      // True when the returned bytes were read back from the already
      // stored variant blob (the caller then stores nothing).
      already_stored: z.boolean(),
      reason: z.string().nullable(),
    }),
  },
});

// R-13: makeThumbnail fetches user-supplied image URLs from the host,
// so it must never reach the host itself or the internal network.
// Block localhost hostnames and IP literals in the loopback / private /
// link-local ranges (checked on the literal host only — no DNS
// resolution happens here).
function isBlockedFetchHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  // IPv4 literal: a.b.c.d
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
    if (a === 0) return true; // 0.0.0.0/8
    return false;
  }
  // IPv6 literal (URL.hostname strips the brackets).
  if (host.includes(":")) {
    if (host === "::1") return true; // loopback
    const first = parseInt(host.split(":")[0] || "0", 16);
    if (Number.isNaN(first)) return false;
    if (first >= 0xfe80 && first <= 0xfebf) return true; // fe80::/10
    if (first >= 0xfc00 && first <= 0xfdff) return true; // fc00::/7
    return false;
  }
  return false;
}

// Reads one stored blob's bytes from the host-side blob store.
// Blob objects live at blobs/objects/<sha256(key)[0:2]>/<sha256(key)>
// (see the runtime's blob client); older stores kept the object at
// blobs/objects/<key> directly, so both paths are tried. Returns null
// when no object exists for the key.
async function readBlobObject(
  spaceDir: string,
  key: string,
): Promise<Buffer | null> {
  const objectsRoot = join(spaceDir, "blobs", "objects");
  const objectId = createHash("sha256").update(key, "utf8").digest("hex");
  const candidates = [join(objectsRoot, objectId.slice(0, 2), objectId)];
  if (!key.includes("..")) {
    candidates.push(join(objectsRoot, key));
  }
  for (const p of candidates) {
    try {
      return await readFile(p);
    } catch {
      // try the next candidate path
    }
  }
  return null;
}

// Action names a space's server sources define, extracted from its
// `name: defineAction(...)` entries. Presence in the source is the
// functional signature the discovery matches on.
function extractDefinedActions(source: string): Set<string> {
  const defined = new Set<string>();
  const re = /([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*defineAction\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const name = m[1];
    if (name) defined.add(name);
  }
  return defined;
}

// Directories never descended into while scanning a candidate's
// server/src: dependency trees and build output cannot hold the
// app's own action definitions.
const SKIPPED_SCAN_DIRS = new Set(["node_modules", "dist", ".generated"]);
// Safety cap on files read per candidate, so a huge source tree
// cannot make the scan unbounded.
const MAX_SCAN_FILES = 300;

// Every action name defined anywhere under a candidate's server/src:
// all .ts files recursively (subfolders included), because a receiver
// may split its action definitions across files (e.g.
// actions-import.ts) instead of keeping them all in actions.ts.
// .d.ts files are excluded (declarations, not definitions). Files in
// a folder are read before descending into its subfolders, so the
// top-level entry files are seen first if the cap ever bites. Any
// read error just skips that file/folder — an unreadable candidate
// simply defines nothing, never an exception. Stops early once the
// handshake action is found: it outranks the legacy interface, so
// nothing later in the tree can change the verdict for this
// candidate.
async function collectDefinedActions(
  serverSrcDir: string,
  handshakeAction: string,
): Promise<Set<string>> {
  const defined = new Set<string>();
  let filesRead = 0;
  async function walk(dir: string): Promise<void> {
    if (filesRead >= MAX_SCAN_FILES || defined.has(handshakeAction)) return;
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (filesRead >= MAX_SCAN_FILES || defined.has(handshakeAction))
        return;
      if (
        !d.isFile() ||
        !d.name.endsWith(".ts") ||
        d.name.endsWith(".d.ts")
      ) {
        continue;
      }
      filesRead++;
      try {
        const source = await readFile(join(dir, d.name), "utf8");
        for (const name of extractDefinedActions(source)) defined.add(name);
      } catch {
        // Unreadable file: treated as defining nothing.
      }
    }
    for (const d of dirents) {
      if (filesRead >= MAX_SCAN_FILES || defined.has(handshakeAction))
        return;
      if (d.isDirectory() && !SKIPPED_SCAN_DIRS.has(d.name)) {
        await walk(join(dir, d.name));
      }
    }
  }
  await walk(serverSrcDir);
  return defined;
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async findProfileImportTarget(args) {
    // Scan roots derived from this app's own location: the folder the
    // calling space lives in holds its sibling spaces (current layout);
    // the legacy layout kept spaces under a sibling "spaces" folder of
    // the parent of that folder.
    const roots = [
      dirname(args.space_dir),
      join(dirname(dirname(args.space_dir)), "spaces"),
    ];
    let legacy: { slug: string; name: string | null } | null = null;
    for (const root of roots) {
      let entries: string[] = [];
      try {
        const dirents = await readdir(root, { withFileTypes: true });
        entries = dirents
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
      } catch {
        continue;
      }
      for (const entry of entries) {
        const dir = join(root, entry);
        let slug = entry;
        let name: string | null = null;
        try {
          const meta = JSON.parse(
            await readFile(join(dir, "space.json"), "utf8"),
          ) as Record<string, unknown>;
          if (typeof meta.slug === "string" && meta.slug) slug = meta.slug;
          if (typeof meta.name === "string" && meta.name) name = meta.name;
        } catch {
          continue;
        }
        if (slug === args.self_slug) continue;
        // Definitions may be split across files, so collect from the
        // candidate's whole server/src tree, not just actions.ts. A
        // missing/unreadable tree yields an empty set, which matches
        // neither method and the scan moves on.
        const defined = await collectDefinedActions(
          join(dir, "server", "src"),
          args.handshake_action,
        );
        // Primary method wins immediately: a self-introduction action
        // marks a current receiver.
        if (defined.has(args.handshake_action)) {
          return { found: true, slug, name, method: "handshake" as const };
        }
        // Fallback: remember the first legacy receiver, but keep
        // scanning — a handshake receiver anywhere outranks it.
        if (
          !legacy &&
          args.required_actions.every((a) => defined.has(a))
        ) {
          legacy = { slug, name };
        }
      }
    }
    if (legacy) {
      return {
        found: true,
        slug: legacy.slug,
        name: legacy.name,
        method: "legacy" as const,
      };
    }
    return { found: false, slug: null, name: null, method: null };
  },

  async makeThumbnail(args) {
    const fail = (reason: string) => ({
      ok: false,
      data_base64: null,
      content_type: null,
      reason,
    });
    const MAX_BYTES = 12 * 1024 * 1024;
    try {
      let bytes: Buffer | Uint8Array | null = null;
      if (args.blob_key) {
        bytes = await readBlobObject(args.space_dir, args.blob_key);
        if (!bytes) return fail("blob object not found");
      } else if (args.source_url) {
        let u: URL;
        try {
          u = new URL(args.source_url);
        } catch {
          return fail("invalid source url");
        }
        if (u.protocol !== "http:" && u.protocol !== "https:")
          return fail("unsupported protocol");
        // R-13: never fetch localhost / internal addresses from the
        // host (SSRF guard — see isBlockedFetchHost).
        if (isBlockedFetchHost(u.hostname))
          return fail("blocked host");
        const resp = await fetch(u, {
          signal: AbortSignal.timeout(15000),
          redirect: "follow",
        });
        if (!resp.ok) return fail(`fetch failed: ${resp.status}`);
        // R-13: a declared Content-Length above the cap fails BEFORE
        // the body is read into memory.
        const declaredLength = Number(resp.headers.get("content-length"));
        if (Number.isFinite(declaredLength) && declaredLength > MAX_BYTES)
          return fail("source too large");
        const ct = resp.headers.get("content-type") ?? "";
        if (ct && !ct.startsWith("image/")) return fail("not an image");
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (buf.length > MAX_BYTES) return fail("source too large");
        bytes = buf;
      } else {
        return fail("no source");
      }
      if (bytes.length > MAX_BYTES) return fail("source too large");
      const img = new Bun.Image(bytes);
      const meta = await img.metadata();
      // An animated GIF would lose its animation as a still WebP; the
      // caller falls back to the original for those.
      if (meta.format === "gif") return fail("gif not thumbnailed");
      const maxDim = Math.max(meta.width, meta.height);
      if (maxDim <= args.max_size && meta.format === "webp") {
        // Already a small WebP: store it as its own thumbnail.
        return {
          ok: true,
          data_base64: Buffer.from(bytes).toString("base64"),
          content_type: "image/webp",
          reason: null,
        };
      }
      const pipeline =
        maxDim > args.max_size
          ? img.resize(args.max_size, args.max_size, { fit: "inside" })
          : img;
      const out = await pipeline.webp({ quality: 80 }).bytes();
      return {
        ok: true,
        data_base64: Buffer.from(out).toString("base64"),
        content_type: "image/webp",
        reason: null,
      };
    } catch (e) {
      return fail(
        e instanceof Error ? e.message.slice(0, 200) : "thumbnail failed",
      );
    }
  },

  async makeHandoverVariant(args) {
    const fail = (reason: string) => ({
      ok: false,
      data_base64: null,
      byte_length: null,
      total_sha256: null,
      width: null,
      height: null,
      already_stored: false,
      reason,
    });
    const MAX_SOURCE_BYTES = 12 * 1024 * 1024;
    const fits = (byteLength: number, base64Length: number) =>
      byteLength <= args.max_bytes && base64Length <= args.max_base64_chars;
    const sha256Hex = (bytes: Buffer | Uint8Array) =>
      createHash("sha256").update(bytes).digest("hex");
    try {
      // Already generated? Read the variant blob back and hand it
      // over as-is when its size still fits the caps. The check is by
      // length only (decoded bytes and base64 characters): the stored
      // bytes are exactly what a previous generation produced and
      // validated, so re-decoding them here would only repeat work.
      // A variant whose length no longer fits falls through to
      // regeneration and the caller overwrites it.
      const existing = await readBlobObject(args.space_dir, args.variant_key);
      if (existing) {
        const b64 = Buffer.from(existing).toString("base64");
        if (fits(existing.length, b64.length)) {
          return {
            ok: true,
            data_base64: b64,
            byte_length: existing.length,
            total_sha256: sha256Hex(existing),
            width: null,
            height: null,
            already_stored: true,
            reason: null,
          };
        }
      }
      const bytes = await readBlobObject(args.space_dir, args.blob_key);
      if (!bytes) return fail("blob object not found");
      if (bytes.length > MAX_SOURCE_BYTES) return fail("source too large");
      // A source that does not decode as an image fails with a stable
      // reason (the caller treats it as deterministic — see
      // HANDOVER_DETERMINISTIC_FAILURES in actions.ts).
      const meta = await new Bun.Image(bytes).metadata().catch(() => null);
      if (!meta) return fail("source image cannot be decoded");
      // Same rule as thumbnails: an animated GIF is not converted.
      if (meta.format === "gif") return fail("gif has no handover variant");
      const maxDim = Math.max(meta.width, meta.height);
      // Dimension ladder: start at the largest allowed size (never
      // upscale), then shrink stepwise. At each size, quality is
      // stepped down before giving up on that size. The resize for a
      // size is built ONCE and only the quality varies between the
      // attempts at that size — verified byte-identical to rebuilding
      // the whole pipeline per attempt (same encoder input, so the
      // same output bytes).
      const startSize = Math.min(args.max_size, maxDim);
      const sizes: number[] = [];
      for (const s of [startSize, 384, 256, 192, 128, 96, 64, 48, 32, 16]) {
        if (s <= startSize && !sizes.includes(s)) sizes.push(s);
      }
      const qualities = [80, 70, 60, 50, 40, 30, 20, 10, 5];
      for (const size of sizes) {
        const img = new Bun.Image(bytes);
        const pipeline =
          size < maxDim
            ? img.resize(size, size, { fit: "inside" })
            : img;
        for (const quality of qualities) {
          const out = await pipeline.webp({ quality }).bytes();
          const b64Length = Math.ceil(out.length / 3) * 4;
          if (!fits(out.length, b64Length)) continue;
          return {
            ok: true,
            data_base64: Buffer.from(out).toString("base64"),
            byte_length: out.length,
            total_sha256: sha256Hex(out),
            // No extra metadata parse just for the dimensions: when
            // no resize happened they are the source's own, otherwise
            // they are not known exactly without re-parsing — null.
            width: size < maxDim ? null : meta.width,
            height: size < maxDim ? null : meta.height,
            already_stored: false,
            reason: null,
          };
        }
      }
      return fail("no encoding fits within the handover limits");
    } catch (e) {
      return fail(
        e instanceof Error
          ? e.message.slice(0, 200)
          : "handover variant failed",
      );
    }
  },
});
