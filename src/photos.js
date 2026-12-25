// Guest photo and short-video gallery: GET/POST /api/photos, media streaming,
// and signed removal.
//
// Storage: R2 binding GUEST_PHOTOS, bucket seaclusion-guest-photos.
// Photos and videos live at photos/<id>.<ext> with custom metadata. A JSON copy
// is also stored at meta/<id>.json. Newest-first listing uses _index/<invTs>-<id>
// so pagination can use R2 list() without scanning the whole bucket.
// Daily upload counts live at _meta/daily-YYYY-MM-DD.json.
// Existing records without kind default to "photo".
//
// Mail uses the same Resend secrets as /api/contact and /api/repair.
// Delete links are HMAC-SHA256 signed with PHOTOS_ADMIN_SECRET when set,
// otherwise with a key derived from RESEND_API_KEY.

import { fromAddress } from "./contact.js";
import { formatCentralTime } from "./repair.js";

const MAX_BODY = 52_000_000;
const MAX_PHOTO_BYTES = 5_000_000;
const MAX_VIDEO_BYTES = 50_000_000;
const MAX_NAME = 80;
const MAX_CAPTION = 140;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const DAILY_UPLOAD_CAP = 50;
const LIST_DEFAULT = 48;
const LIST_MAX = 100;
const DELETE_TTL_SEC = 90 * 24 * 60 * 60;
const MIN_ADMIN_SECRET_BYTES = 32;
const RESEND_URL = "https://api.resend.com/emails";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const SIG_RE = /^[a-f0-9]{64}$/;
const CANONICAL_ORIGIN = "https://seaclusion.house";
const DELETE_DOMAIN = "seaclusion-photos-delete-v1";
const IMAGE_EXTS = ["jpg", "png", "webp"];
const VIDEO_EXTS = ["mp4", "mov", "webm"];
const MEDIA_EXTS = [...IMAGE_EXTS, ...VIDEO_EXTS];
const VIDEO_TYPES = {
  "video/mp4": { mime: "video/mp4", ext: "mp4" },
  "video/quicktime": { mime: "video/quicktime", ext: "mov" },
  "video/mov": { mime: "video/quicktime", ext: "mov" },
  "video/webm": { mime: "video/webm", ext: "webm" },
};
const INDEX_RE = /^_index\/(\d{16})-([A-Za-z0-9_-]{8,80})$/;
const recentHits = new Map();

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function json(body, status, cacheControl = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
    },
  });
}

function htmlPage(title, body, status) {
  const page = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | Seaclusion</title>
  <meta name="robots" content="noindex, nofollow">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main class="photos-admin">
    ${body}
  </main>
</body>
</html>`;
  return new Response(page, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

function rateLimited(ip) {
  const now = Date.now();
  const stamps = (recentHits.get(ip) || []).filter((time) => now - time < WINDOW_MS);
  if (stamps.length >= MAX_PER_WINDOW) {
    recentHits.set(ip, stamps);
    return true;
  }
  stamps.push(now);
  recentHits.set(ip, stamps);
  if (recentHits.size > 1000) {
    for (const [key, times] of recentHits) {
      const fresh = times.filter((time) => now - time < WINDOW_MS);
      if (fresh.length) recentHits.set(key, fresh);
      else recentHits.delete(key);
    }
  }
  return false;
}

function allowedUploadOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  const selfOrigin = new URL(request.url).origin;
  return origin === CANONICAL_ORIGIN || origin === selfOrigin;
}

function singleLine(value) {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function resendApiKey(env) {
  const key = typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  if (!key || /\s/.test(key)) return "";
  return key;
}

function photosBucket(env) {
  const bucket = env && env.GUEST_PHOTOS;
  if (!bucket || typeof bucket.put !== "function" || typeof bucket.get !== "function") return null;
  return bucket;
}

export function validPhotoId(id) {
  return ID_RE.test(String(id || ""));
}

export function sniffImage(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

function hasFtypBox(bytes) {
  return (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  );
}

function hasWebmHeader(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

function isoBrand(bytes) {
  if (bytes.length < 12) return "";
  return String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
}

export function sniffVideo(bytes, declaredType = "", filename = "") {
  const declared = String(declaredType || "").toLowerCase();
  const name = String(filename || "").toLowerCase();
  if (hasFtypBox(bytes)) {
    const wantsMov =
      declared === "video/quicktime" ||
      declared === "video/mov" ||
      (!declared && (name.endsWith(".mov") || isoBrand(bytes) === "qt  "));
    if (wantsMov) return { mime: "video/quicktime", ext: "mov", kind: "video" };
    return { mime: "video/mp4", ext: "mp4", kind: "video" };
  }
  if (hasWebmHeader(bytes)) {
    return { mime: "video/webm", ext: "webm", kind: "video" };
  }
  return null;
}

function declaredMediaType(value) {
  const declared = String(value || "").toLowerCase().trim();
  if (!declared) return "";
  if (declared === "image/jpg") return "image/jpeg";
  if (declared === "video/mov") return "video/quicktime";
  return declared;
}

function mediaKind(record) {
  return record && record.kind === "video" ? "video" : "photo";
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function jpegMarkerHasLength(marker) {
  return marker !== 0xd8 && marker !== 0xd9 && marker !== 0x01 && !(marker >= 0xd0 && marker <= 0xd7);
}

function keepJpegSegment(marker) {
  if (marker === 0xe0) return true;
  if (marker >= 0xe1 && marker <= 0xef) return false;
  if (marker === 0xfe) return false;
  return true;
}

export function stripJpegMetadata(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const parts = [bytes.subarray(0, 2)];
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset];
    const markerStart = offset - 1;
    offset += 1;
    if (marker === 0xd9) {
      parts.push(Uint8Array.of(0xff, 0xd9));
      return concatBytes(parts);
    }
    if (marker === 0xda) {
      if (offset + 1 >= bytes.length) return null;
      const length = (bytes[offset] << 8) | bytes[offset + 1];
      if (length < 2 || offset + length > bytes.length) return null;
      let scan = offset + length;
      let end = bytes.length;
      while (scan < bytes.length - 1) {
        if (bytes[scan] !== 0xff) {
          scan += 1;
          continue;
        }
        const next = bytes[scan + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          scan += 2;
          continue;
        }
        if (next === 0xff) {
          scan += 1;
          continue;
        }
        if (next === 0xd9) {
          end = scan + 2;
          break;
        }
        scan += 1;
      }
      parts.push(bytes.subarray(markerStart, end));
      return concatBytes(parts);
    }
    if (!jpegMarkerHasLength(marker)) {
      parts.push(Uint8Array.of(0xff, marker));
      continue;
    }
    if (offset + 1 >= bytes.length) return null;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return null;
    const segmentEnd = offset + length;
    if (keepJpegSegment(marker)) {
      parts.push(bytes.subarray(markerStart, segmentEnd));
    }
    offset = segmentEnd;
  }
  return null;
}

export function stripPngMetadata(bytes) {
  if (bytes.length < 8) return null;
  const parts = [bytes.subarray(0, 8)];
  let offset = 8;
  const drop = new Set(["eXIf", "tEXt", "iTXt", "zTXt"]);
  while (offset + 12 <= bytes.length) {
    const length = (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 0 || offset + 12 + length > bytes.length) return null;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const end = offset + 12 + length;
    if (!drop.has(type)) parts.push(bytes.subarray(offset, end));
    offset = end;
    if (type === "IEND") return concatBytes(parts);
  }
  return null;
}

function fourCC(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function writeUint32LE(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >> 8) & 0xff;
  bytes[offset + 2] = (value >> 16) & 0xff;
  bytes[offset + 3] = (value >> 24) & 0xff;
}

function readUint32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

export function stripWebpMetadata(bytes) {
  if (bytes.length < 12) return null;
  const parts = [bytes.subarray(0, 12)];
  const riffSize = readUint32LE(bytes, 4);
  const end = Math.min(bytes.length, 8 + riffSize);
  let offset = 12;
  while (offset + 8 <= end) {
    const type = fourCC(bytes, offset);
    const size = readUint32LE(bytes, offset + 4);
    const padded = size + (size % 2);
    if (offset + 8 + padded > end) return null;
    const chunk = bytes.subarray(offset, offset + 8 + padded);
    if (type !== "EXIF" && type !== "XMP ") {
      if (type === "VP8X" && size >= 1) {
        const copy = new Uint8Array(chunk);
        copy[8] = copy[8] & ~0x0c;
        parts.push(copy);
      } else {
        parts.push(chunk);
      }
    }
    offset += 8 + padded;
  }
  const out = concatBytes(parts);
  writeUint32LE(out, 4, out.length - 8);
  return out;
}

export function stripImageMetadata(bytes, sniffed = sniffImage(bytes)) {
  if (!sniffed) return null;
  if (sniffed.ext === "jpg") return stripJpegMetadata(bytes);
  if (sniffed.ext === "png") return stripPngMetadata(bytes);
  if (sniffed.ext === "webp") return stripWebpMetadata(bytes);
  return null;
}

function decodeBase64(value) {
  const cleaned = String(value || "").replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function hexFromBuffer(buffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return hexFromBuffer(signature);
}

function timingSafeEqual(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

function secretBytes(value) {
  return new TextEncoder().encode(String(value || "")).length;
}

export function dedicatedAdminSecret(env = {}) {
  const dedicated = typeof env.PHOTOS_ADMIN_SECRET === "string" ? env.PHOTOS_ADMIN_SECRET.trim() : "";
  if (!dedicated) return "";
  if (secretBytes(dedicated) < MIN_ADMIN_SECRET_BYTES) return "";
  return dedicated;
}

export async function photosSigningKey(env = {}) {
  const dedicated = typeof env.PHOTOS_ADMIN_SECRET === "string" ? env.PHOTOS_ADMIN_SECRET.trim() : "";
  if (dedicated) return dedicatedAdminSecret(env);
  const resend = resendApiKey(env);
  if (!resend) return "";
  return hmacSha256(resend, DELETE_DOMAIN);
}

export function photoDeleteExpiry(now = Date.now()) {
  return Math.floor(now / 1000) + DELETE_TTL_SEC;
}

function parseExpiry(value) {
  const raw = String(value || "").trim();
  if (!/^\d{10,12}$/.test(raw)) return 0;
  return Number(raw);
}

export async function signPhotoDelete(env, id, exp = photoDeleteExpiry()) {
  const key = await photosSigningKey(env);
  if (!key || !validPhotoId(id) || !parseExpiry(exp)) return "";
  return hmacSha256(key, `remove:${id}:${exp}`);
}

export async function verifyPhotoDelete(env, id, sig, exp) {
  const expiry = parseExpiry(exp);
  if (!validPhotoId(id) || !SIG_RE.test(String(sig || "")) || !expiry) return false;
  const now = Math.floor(Date.now() / 1000);
  if (expiry < now) return false;
  if (expiry > now + DELETE_TTL_SEC + 60) return false;
  const expected = await signPhotoDelete(env, id, expiry);
  if (!expected) return false;
  return timingSafeEqual(expected, String(sig));
}

function photoKey(id, ext) {
  return `photos/${id}.${ext}`;
}

function metaKey(id) {
  return `meta/${id}.json`;
}

function indexKey(uploadedAt, id) {
  const inverted = String(10 ** 15 - Date.parse(uploadedAt)).padStart(16, "0");
  return `_index/${inverted}-${id}`;
}

function dailyKey(date = new Date()) {
  return `_meta/daily-${date.toISOString().slice(0, 10)}.json`;
}

function publicPhoto(record) {
  return {
    id: record.id,
    imageUrl: `/api/photos/image/${record.id}`,
    guestName: record.guestName || "",
    caption: record.caption || "",
    uploadedAt: record.uploadedAt || "",
    kind: mediaKind(record),
    contentType: record.contentType || "",
  };
}

function monthYear(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    month: "long",
    year: "numeric",
  }).format(date);
}

async function readJsonObject(bucket, key) {
  const stored = await bucket.get(key);
  if (!stored) return null;
  try {
    const text = typeof stored.text === "function" ? await stored.text() : "";
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function readMeta(bucket, id) {
  const stored = await readJsonObject(bucket, metaKey(id));
  if (stored && stored.id === id) return stored;
  for (const ext of MEDIA_EXTS) {
    const object = typeof bucket.head === "function"
      ? await bucket.head(photoKey(id, ext))
      : await bucket.get(photoKey(id, ext));
    if (!object) continue;
    const meta = object.customMetadata || {};
    return {
      id,
      ext,
      kind: meta.kind || (VIDEO_EXTS.includes(ext) ? "video" : "photo"),
      contentType: meta.contentType || (object.httpMetadata && object.httpMetadata.contentType) || "",
      guestName: meta.guestName || "",
      caption: meta.caption || "",
      uploadedAt: meta.uploadedAt || "",
      size: Number(meta.size || object.size || 0),
      source: meta.source || "",
    };
  }
  return null;
}

async function findPhotoObject(bucket, id, range) {
  const meta = await readMeta(bucket, id);
  const getObject = (ext) => (
    range ? bucket.get(photoKey(id, ext), { range }) : bucket.get(photoKey(id, ext))
  );
  if (meta && meta.ext && MEDIA_EXTS.includes(meta.ext)) {
    const object = await getObject(meta.ext);
    if (object) return { object, meta };
  }
  for (const ext of MEDIA_EXTS) {
    const object = await getObject(ext);
    if (object) {
      return {
        object,
        meta: meta || {
          id,
          ext,
          kind: VIDEO_EXTS.includes(ext) ? "video" : "photo",
          contentType: (object.httpMetadata && object.httpMetadata.contentType) || "",
          guestName: (object.customMetadata && object.customMetadata.guestName) || "",
          caption: (object.customMetadata && object.customMetadata.caption) || "",
          uploadedAt: (object.customMetadata && object.customMetadata.uploadedAt) || "",
        },
      };
    }
  }
  return null;
}

async function listStoredPhotos(bucket, { limit, cursor }) {
  const photos = [];
  if (typeof bucket.list !== "function") return { photos, nextCursor: null };
  const listed = await bucket.list({
    prefix: "_index/",
    cursor: cursor || undefined,
    limit,
  });
  for (const item of listed.objects || []) {
    const match = String(item.key || "").match(INDEX_RE);
    if (!match) continue;
    const record = await readMeta(bucket, match[2]);
    if (record) photos.push(record);
  }
  return {
    photos,
    nextCursor: listed.truncated ? listed.cursor || null : null,
  };
}

async function dailyUploadCount(bucket) {
  const data = await readJsonObject(bucket, dailyKey());
  const count = data && Number(data.count);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

async function bumpDailyUploadCount(bucket) {
  const key = dailyKey();
  const count = (await dailyUploadCount(bucket)) + 1;
  await bucket.put(key, JSON.stringify({ count, day: key.slice(12, 22) }), {
    httpMetadata: { contentType: "application/json" },
  });
}

async function deleteStoredPhoto(bucket, record) {
  if (!record || !record.id) return;
  if (record.ext) await bucket.delete(photoKey(record.id, record.ext));
  for (const extra of MEDIA_EXTS) {
    if (extra !== record.ext) await bucket.delete(photoKey(record.id, extra));
  }
  await bucket.delete(metaKey(record.id));
  if (record.indexKey) await bucket.delete(record.indexKey);
}

async function readStreamLimited(request, maxBytes) {
  if (!request.body || typeof request.body.getReader !== "function") {
    try {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > maxBytes) return { error: "That file is too large.", status: 413 };
      return { bytes };
    } catch {
      return { error: "Could not read that file.", status: 400 };
    }
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The client may already have closed the stream.
        }
        return { error: "That file is too large.", status: 413 };
      }
      chunks.push(chunk);
    }
  } catch {
    return { error: "Could not read that file.", status: 400 };
  }
  return { bytes: concatBytes(chunks) };
}

async function parseUpload(request) {
  const type = (request.headers.get("content-type") || "").toLowerCase();
  const lengthHeaderRaw = request.headers.get("content-length");
  const lengthHeader = Number(lengthHeaderRaw || 0);
  if (lengthHeaderRaw && lengthHeader > MAX_BODY) {
    return { error: "That file is too large.", status: 413 };
  }

  const limited = await readStreamLimited(request, MAX_BODY);
  if (limited.error) return limited;
  const source = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: limited.bytes,
  });

  if (type.includes("multipart/form-data")) {
    let form;
    try {
      form = await source.formData();
    } catch {
      return { error: "Could not read that file.", status: 400 };
    }
    const honeypot = singleLine(form.get("company") || form.get("hp_field") || form.get("website"));
    const file = form.get("photo") || form.get("image") || form.get("file") || form.get("video");
    if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
      return { error: "Please choose a photo or video to upload.", status: 400, honeypot };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      honeypot,
      guestName: singleLine(form.get("guestName") || form.get("name")),
      caption: singleLine(form.get("caption")),
      source: singleLine(form.get("source")),
      declaredType: singleLine(file.type || "").toLowerCase(),
      filename: singleLine(file.name || ""),
      bytes,
    };
  }

  if (type.includes("application/json")) {
    let raw = "";
    try {
      raw = await source.text();
    } catch {
      return { error: "Could not read that file.", status: 400 };
    }
    if (raw.length > MAX_BODY) return { error: "That file is too large.", status: 413 };
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { error: "Could not read that file.", status: 400 };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "Could not read that file.", status: 400 };
    }
    let content = String(data.content || data.data || data.photo || data.video || "");
    let declaredType = singleLine(data.type || data.mime || data.contentType || "").toLowerCase();
    const dataUrl = content.match(/^data:((?:image|video)\/[a-zA-Z0-9.+-]+);base64,(.+)$/i);
    if (dataUrl) {
      if (!declaredType) declaredType = dataUrl[1].toLowerCase();
      content = dataUrl[2];
    }
    const bytes = decodeBase64(content);
    if (!bytes) return { error: "That file could not be read. Please try again.", status: 400 };
    return {
      honeypot: singleLine(data.company || data.hp_field || data.website),
      guestName: singleLine(data.guestName || data.name),
      caption: singleLine(data.caption),
      source: singleLine(data.source),
      declaredType,
      filename: singleLine(data.filename || data.name || ""),
      bytes,
    };
  }

  return { error: "Could not read that file.", status: 415 };
}

function photoEmailText(fields) {
  const noun = fields.kind === "video" ? "video" : "photo";
  const heading = fields.kind === "video" ? "Guest Video Upload" : "Guest Photo Upload";
  const lines = [
    "SeaClusion Beach Home",
    heading,
    "",
    `Type: ${fields.kind === "video" ? "Video" : "Photo"}`,
    `Guest Name: ${fields.guestName || "Not provided"}`,
    `Caption: ${fields.caption || "None"}`,
    `Submitted: ${fields.submitted}`,
    `View the gallery: ${fields.galleryUrl}`,
    `View this ${noun}: ${fields.imageUrl}`,
    `Remove this ${noun}: ${fields.removeUrl}`,
  ];
  return lines.join("\n");
}

function photoEmailHtml(fields) {
  const noun = fields.kind === "video" ? "video" : "photo";
  const heading = fields.kind === "video" ? "Guest Video Upload" : "Guest Photo Upload";
  const rows = [
    ["Type", fields.kind === "video" ? "Video" : "Photo"],
    ["Guest Name", fields.guestName || "Not provided"],
    ["Caption", fields.caption || "None"],
    ["Submitted", fields.submitted],
  ]
    .map(
      ([label, value]) => `<tr>
        <td style="padding:10px 12px;border-bottom:1px solid #e4d9c9;width:38%;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.4;color:#4d6166;vertical-align:top;">${escapeHtml(label)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e4d9c9;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.4;color:#17262a;vertical-align:top;">${escapeHtml(value)}</td>
      </tr>`,
    )
    .join("");
  const preview = fields.kind === "video"
    ? `<p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#17262a;">A guest uploaded a short video. Open the link below to watch it.</p>`
    : `<img src="${escapeHtml(fields.imageUrl)}" alt="Guest photo" width="560" style="display:block;width:100%;max-width:560px;height:auto;border:1px solid #e4d9c9;">`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Guest ${noun} upload</title>
</head>
<body style="margin:0;padding:0;background:#f3eee6;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3eee6;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;background:#fffcf8;border:1px solid #e4d9c9;">
          <tr>
            <td style="padding:28px 28px 20px;background:#0e4c56;">
              <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:#f7f3ec;">SeaClusion Beach Home</p>
              <p style="margin:8px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;letter-spacing:0.08em;text-transform:uppercase;color:#f3eee6;">${heading}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 28px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e4d9c9;background:#fbf8f3;">
                ${rows}
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 8px;">
              ${preview}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 28px;">
              <p style="margin:0 0 12px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;"><a href="${escapeHtml(fields.galleryUrl)}" style="color:#0e4c56;">View the guest photo gallery</a></p>
              <p style="margin:0 0 12px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;"><a href="${escapeHtml(fields.imageUrl)}" style="color:#0e4c56;">Open this ${noun}</a></p>
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;"><a href="${escapeHtml(fields.removeUrl)}" style="color:#8d3b32;">Remove this ${noun}</a></p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

async function sendPhotoEmail(env, record, bytes) {
  const to = typeof env.CONTACT_EMAIL === "string" ? env.CONTACT_EMAIL.trim() : "";
  const apiKey = resendApiKey(env);
  if (!to || !EMAIL_RE.test(to) || !apiKey) {
    return { ok: false, status: 503, error: "Photo uploads are not available right now." };
  }
  const exp = photoDeleteExpiry();
  const sig = await signPhotoDelete(env, record.id, exp);
  if (!sig) {
    return { ok: false, status: 503, error: "Photo uploads are not available right now." };
  }
  const kind = mediaKind(record);
  const noun = kind === "video" ? "Video" : "Photo";
  const fields = {
    kind,
    guestName: record.guestName,
    caption: record.caption,
    submitted: formatCentralTime(new Date(record.uploadedAt)),
    galleryUrl: `${CANONICAL_ORIGIN}/photos`,
    imageUrl: `${CANONICAL_ORIGIN}/api/photos/image/${record.id}`,
    removeUrl: `${CANONICAL_ORIGIN}/api/photos/remove?id=${encodeURIComponent(record.id)}&exp=${exp}&sig=${sig}`,
  };
  const payload = {
    from: fromAddress(env),
    to: [to],
    subject: record.guestName
      ? `SeaClusion Guest ${noun} from ${record.guestName}`
      : `SeaClusion Guest ${noun}`,
    text: photoEmailText(fields),
    html: photoEmailHtml(fields),
  };
  if (kind !== "video") {
    payload.attachments = [{
      filename: `guest-photo-${record.id}.${record.ext}`,
      content: bytesToBase64(bytes),
    }];
  }

  let upstream;
  try {
    upstream = await fetch(RESEND_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, status: 502, error: "Could not send the review email. Please try again." };
  }

  let result = null;
  try {
    result = await upstream.json();
  } catch {
    result = null;
  }
  const delivered =
    upstream.ok && result && typeof result.id === "string" && result.id.trim().length > 0;
  if (!delivered) {
    return { ok: false, status: 502, error: "Could not send the review email. Please try again." };
  }
  return { ok: true };
}

async function sendPhotoEmailWithRetry(env, record, bytes) {
  const first = await sendPhotoEmail(env, record, bytes);
  if (first.ok || first.status === 503) return first;
  await new Promise((resolve) => setTimeout(resolve, 200));
  return sendPhotoEmail(env, record, bytes);
}

function parseListParams(url) {
  const rawLimit = Number(url.searchParams.get("limit") || LIST_DEFAULT);
  const limit = Number.isFinite(rawLimit) ? Math.min(LIST_MAX, Math.max(1, Math.floor(rawLimit))) : LIST_DEFAULT;
  const cursor = singleLine(url.searchParams.get("cursor") || "");
  const fresh = url.searchParams.get("fresh") === "1";
  return { limit, cursor, fresh };
}

async function handleList(request, env) {
  const bucket = photosBucket(env);
  if (!bucket) return json({ ok: false, error: "The photo gallery is not available right now.", photos: [] }, 503);
  const params = parseListParams(new URL(request.url));
  const listed = await listStoredPhotos(bucket, params);
  const cache = params.fresh ? "no-store" : "public, max-age=30, must-revalidate";
  return json({
    ok: true,
    photos: listed.photos.map(publicPhoto),
    nextCursor: listed.nextCursor,
  }, 200, cache);
}

function parseByteRange(header, size) {
  const raw = String(header || "").trim();
  if (!raw) return { type: "full" };
  if (!/^bytes=/i.test(raw)) return { type: "full" };
  const spec = raw.slice(raw.indexOf("=") + 1).trim();
  if (!spec || spec.includes(",")) return { type: "invalid" };
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match) return { type: "invalid" };
  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return { type: "invalid" };
  if (!Number.isFinite(size) || size < 0) return { type: "invalid" };
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isInteger(suffix) || suffix <= 0 || size === 0) return { type: "invalid" };
    const length = Math.min(suffix, size);
    return { type: "partial", offset: size - length, length };
  }
  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0 || start >= size) return { type: "invalid" };
  let end = endRaw === "" ? size - 1 : Number(endRaw);
  if (!Number.isInteger(end) || end < start) return { type: "invalid" };
  if (end >= size) end = size - 1;
  return { type: "partial", offset: start, length: end - start + 1 };
}

function mediaHeaders(contentType, extra = {}) {
  return {
    "content-type": contentType,
    "content-disposition": "inline",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "cache-control": "public, max-age=300, must-revalidate",
    ...extra,
  };
}

async function handleImage(request, env, id) {
  if (!validPhotoId(id)) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const bucket = photosBucket(env);
  if (!bucket) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const found = await findPhotoObject(bucket, id);
  if (!found) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const contentType = found.meta.contentType ||
    (found.object.httpMetadata && found.object.httpMetadata.contentType) ||
    "application/octet-stream";
  const size = Number(found.object.size || found.meta.size || 0);
  const range = parseByteRange(request.headers.get("range"), size);
  const headOnly = request.method === "HEAD";

  if (range.type === "invalid") {
    return new Response(headOnly ? null : "Range not satisfiable", {
      status: 416,
      headers: mediaHeaders(contentType, {
        "content-range": `bytes */${size}`,
        "content-length": "0",
        "cache-control": "no-store",
      }),
    });
  }

  if (range.type === "partial") {
    const ranged = await findPhotoObject(bucket, id, { offset: range.offset, length: range.length });
    if (!ranged) {
      return new Response("Not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const end = range.offset + range.length - 1;
    return new Response(headOnly ? null : ranged.object.body, {
      status: 206,
      headers: mediaHeaders(contentType, {
        "content-range": `bytes ${range.offset}-${end}/${size}`,
        "content-length": String(range.length),
      }),
    });
  }

  return new Response(headOnly ? null : found.object.body, {
    status: 200,
    headers: mediaHeaders(contentType, {
      "content-length": String(size),
    }),
  });
}

async function handleUpload(request, env) {
  if (!allowedUploadOrigin(request)) {
    return json({ ok: false, error: "Could not upload that photo." }, 403);
  }
  if (rateLimited(clientIp(request))) {
    return json({ ok: false, error: "Please wait a few minutes and try again." }, 429);
  }
  const bucket = photosBucket(env);
  if (!bucket) return json({ ok: false, error: "Photo uploads are not available right now." }, 503);

  if ((await dailyUploadCount(bucket)) >= DAILY_UPLOAD_CAP) {
    return json({ ok: false, error: "The guest gallery cannot take more photos today. Please try again tomorrow." }, 429);
  }

  const parsed = await parseUpload(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, parsed.status || 400);
  if (parsed.honeypot) return json({ ok: false, error: "Could not upload that photo." }, 400);

  if (parsed.guestName.length > MAX_NAME) {
    return json({ ok: false, error: "That name is too long." }, 400);
  }
  if (parsed.caption.length > MAX_CAPTION) {
    return json({ ok: false, error: "That caption is too long." }, 400);
  }
  if (!parsed.bytes || !parsed.bytes.length) {
    return json({ ok: false, error: "Please choose a photo or video to upload." }, 400);
  }

  const declared = declaredMediaType(parsed.declaredType);
  const sniffedImage = sniffImage(parsed.bytes);
  const sniffedVideo = sniffVideo(parsed.bytes, parsed.declaredType, parsed.filename);
  let kind = "";
  let storedBytes = parsed.bytes;
  let storedType = null;

  if (sniffedImage) {
    if (declared && declared !== sniffedImage.mime) {
      return json({ ok: false, error: "That file type does not match the photo or video contents." }, 400);
    }
    if (parsed.bytes.length > MAX_PHOTO_BYTES) {
      return json({ ok: false, error: "That photo is too large. Please try a smaller photo." }, 413);
    }
    const cleaned = stripImageMetadata(parsed.bytes, sniffedImage);
    if (!cleaned || !sniffImage(cleaned)) {
      return json({ ok: false, error: "Please upload a JPEG, PNG, or WebP photo." }, 400);
    }
    kind = "photo";
    storedBytes = cleaned;
    storedType = sniffedImage;
  } else if (sniffedVideo) {
    const declaredVideo = VIDEO_TYPES[declared] || null;
    if (declared && (!declaredVideo || declaredVideo.mime !== sniffedVideo.mime)) {
      return json({ ok: false, error: "That file type does not match the photo or video contents." }, 400);
    }
    if (parsed.bytes.length > MAX_VIDEO_BYTES) {
      return json({ ok: false, error: "That video is too large. Please try a shorter video up to 50 MB." }, 413);
    }
    kind = "video";
    storedType = sniffedVideo;
  } else {
    return json({ ok: false, error: "Please upload a JPEG, PNG, or WebP photo, or an MP4, MOV, or WebM video." }, 400);
  }

  const source = parsed.source === "camera" || parsed.source === "library" ? parsed.source : "";
  const id = crypto.randomUUID();
  const uploadedAt = new Date().toISOString();
  const record = {
    id,
    ext: storedType.ext,
    kind,
    contentType: storedType.mime,
    guestName: parsed.guestName,
    caption: parsed.caption,
    uploadedAt,
    size: storedBytes.length,
    source,
    indexKey: indexKey(uploadedAt, id),
  };
  const customMetadata = {
    id,
    kind,
    guestName: record.guestName,
    caption: record.caption,
    uploadedAt,
    contentType: record.contentType,
    size: String(record.size),
  };
  if (source) customMetadata.source = source;

  await bucket.put(photoKey(id, storedType.ext), storedBytes, {
    httpMetadata: { contentType: storedType.mime },
    customMetadata,
  });
  await bucket.put(metaKey(id), JSON.stringify(record), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { id, uploadedAt },
  });
  await bucket.put(record.indexKey, id, {
    customMetadata: { id, uploadedAt },
  });

  const mailed = await sendPhotoEmailWithRetry(env, record, storedBytes);
  if (!mailed.ok) {
    await deleteStoredPhoto(bucket, record);
    return json({ ok: false, error: mailed.error }, mailed.status === 503 ? 503 : 502);
  }

  await bumpDailyUploadCount(bucket);
  return json({ ok: true, photo: publicPhoto(record) }, 200);
}

function confirmRemovePage(record, id, exp, sig) {
  const video = mediaKind(record) === "video";
  const noun = video ? "video" : "photo";
  const name = record.guestName ? `<p>Guest: ${escapeHtml(record.guestName)}</p>` : "";
  const caption = record.caption ? `<p>${escapeHtml(record.caption)}</p>` : "";
  const preview = video
    ? `<p><video src="/api/photos/image/${escapeHtml(id)}" controls playsinline preload="metadata" width="640"></video></p>`
    : `<p><img src="/api/photos/image/${escapeHtml(id)}" alt="Guest photo to remove" width="640"></p>`;
  return htmlPage(
    `Remove this ${noun}`,
    `<h1>Remove this ${noun}?</h1>
    <p>This ${noun} will be deleted from the guest gallery. Email scanners cannot remove it from this page.</p>
    ${preview}
    ${name}
    ${caption}
    <form method="post" action="/api/photos/remove">
      <input type="hidden" name="id" value="${escapeHtml(id)}">
      <input type="hidden" name="exp" value="${escapeHtml(String(exp))}">
      <input type="hidden" name="sig" value="${escapeHtml(sig)}">
      <p><button class="btn btn-solid" type="submit">Delete ${video ? "Video" : "Photo"}</button></p>
    </form>
    <p><a href="/photos/">Back to the guest gallery</a></p>`,
    200,
  );
}

async function readRemoveFields(request) {
  const url = new URL(request.url);
  if (request.method === "GET") {
    return {
      id: singleLine(url.searchParams.get("id")),
      exp: singleLine(url.searchParams.get("exp")),
      sig: singleLine(url.searchParams.get("sig")).toLowerCase(),
    };
  }
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/json")) {
    try {
      const data = await request.json();
      return {
        id: singleLine(data && data.id),
        exp: singleLine(data && data.exp),
        sig: singleLine(data && data.sig).toLowerCase(),
      };
    } catch {
      return { id: "", exp: "", sig: "" };
    }
  }
  try {
    const raw = await request.text();
    const params = new URLSearchParams(raw);
    return {
      id: singleLine(params.get("id") || url.searchParams.get("id")),
      exp: singleLine(params.get("exp") || url.searchParams.get("exp")),
      sig: singleLine(params.get("sig") || url.searchParams.get("sig")).toLowerCase(),
    };
  } catch {
    return { id: "", exp: "", sig: "" };
  }
}

async function handleRemove(request, env) {
  const fields = await readRemoveFields(request);
  const accept = (request.headers.get("accept") || "").toLowerCase();
  const asJson = accept.includes("application/json");
  const fail = (message, status) => (
    asJson
      ? json({ ok: false, error: message }, status)
      : htmlPage("Photo not removed", `<h1>Photo not removed</h1><p>${escapeHtml(message)}</p><p><a href="/photos/">Back to the guest gallery</a></p>`, status)
  );

  const expiry = parseExpiry(fields.exp);
  if (expiry && expiry < Math.floor(Date.now() / 1000)) {
    return fail("That removal link has expired.", 403);
  }
  if (!validPhotoId(fields.id) || !(await verifyPhotoDelete(env, fields.id, fields.sig, fields.exp))) {
    return fail("That removal link is not valid.", 403);
  }

  const bucket = photosBucket(env);
  if (!bucket) return fail("The photo gallery is not available right now.", 503);

  const found = await findPhotoObject(bucket, fields.id);
  if (!found) return fail("That photo is already gone.", 404);

  if (request.method === "GET") {
    return confirmRemovePage(found.meta, fields.id, fields.exp, fields.sig);
  }
  if (request.method !== "POST") {
    return fail("Use the delete button to remove this photo.", 405);
  }

  await deleteStoredPhoto(bucket, found.meta);
  if (asJson) return json({ ok: true }, 200);
  return htmlPage(
    "Photo removed",
    `<h1>${mediaKind(found.meta) === "video" ? "Video" : "Photo"} removed</h1>
    <p>That guest ${mediaKind(found.meta) === "video" ? "video" : "photo"} is no longer in the gallery.</p>
    <p><a href="/photos/">Back to the guest gallery</a></p>`,
    200,
  );
}

export async function handlePhotos(request, env = {}) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (pathname === "/api/photos") {
    if (request.method === "GET") return handleList(request, env);
    if (request.method === "POST") return handleUpload(request, env);
    return json({ ok: false, error: "Use the photo gallery to upload a photo." }, 405);
  }

  const imageMatch = pathname.match(/^\/api\/photos\/image\/([^/]+)$/);
  if (imageMatch) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ ok: false, error: "Use GET to load a photo." }, 405);
    }
    return handleImage(request, env, imageMatch[1]);
  }

  if (pathname === "/api/photos/remove") {
    if (request.method !== "GET" && request.method !== "POST") {
      return htmlPage("Photo not removed", "<h1>Photo not removed</h1><p>Use the delete button to remove this photo.</p>", 405);
    }
    return handleRemove(request, env);
  }

  return json({ ok: false, error: "Not found" }, 404);
}

export { monthYear };
