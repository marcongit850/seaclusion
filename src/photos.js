// Guest photo and short-video gallery: GET/POST /api/photos, streamed
// POST /api/photos/video, media streaming, and signed removal.
//
// Storage: R2 binding GUEST_PHOTOS, bucket seaclusion-guest-photos.
// Photos and videos live at photos/<id>.<ext> with custom metadata. A JSON copy
// is also stored at meta/<id>.json. Newest-first listing uses _index/<invTs>-<id>
// so pagination can use R2 list() without scanning the whole bucket.
// Daily upload counts live at _meta/daily-YYYY-MM-DD.json.
// Video bytes are staged at _staging/<id> and deleted after scrubbing or on error.
// Existing records without kind default to "photo".
//
// Mail uses the same Resend secrets as /api/contact and /api/repair.
// Delete links are HMAC-SHA256 signed with PHOTOS_ADMIN_SECRET when set,
// otherwise with a key derived from RESEND_API_KEY.

import { fromAddress } from "./contact.js";
import { formatCentralTime } from "./repair.js";

const MAX_BODY = 11_000_000;
const MAX_PHOTO_BYTES = 5_000_000;
const MAX_VIDEO_BYTES = 52_428_800;
const MAX_NAME = 80;
const MAX_CAPTION = 140;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const DAILY_UPLOAD_CAP = 50;
const DAILY_VIDEO_CAP = 15;
const DAILY_VIDEO_BYTES = 300 * 1024 * 1024;
const VIDEO_PART_SIZE = 5 * 1024 * 1024;
const VIDEO_SNIFF_BYTES = 64 * 1024;
const MAX_MOOV_BYTES = 10 * 1024 * 1024;
const MAX_WEB_META_BYTES = 10 * 1024 * 1024;
const MAX_ISO_TOP_LEVEL_BOXES = 1000;
const MAX_WEBM_ELEMENTS = 1000;
const MAX_WALK_READS = 1000;
const WALK_WINDOW_BYTES = 64 * 1024;
const WEBM_SEGMENT_ID = 0x18538067;
const WEBM_CLUSTER_ID = 0x1f43b675;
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
const MP4_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9",
  "mp41", "mp42", "mp71", "avc1", "M4V ", "M4A ", "M4P ", "M4B ",
  "dash", "msdh", "msix", "cmfc", "iso5",
]);
const ISO_CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex", "moof", "traf", "mfra", "udta", "meta",
]);
const ISO_SCRUB_BOXES = new Set(["udta", "meta", "loci", "\u00a9xyz", "xyz ", "gps "]);
const XMP_UUID = "BE7ACFCB97A942E89C71999491E3AFAC";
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

function decodeHeaderValue(value) {
  const raw = String(value || "");
  if (!raw) return "";
  try {
    return singleLine(decodeURIComponent(raw));
  } catch {
    return singleLine(raw);
  }
}

function stagingKey(id) {
  return `_staging/${id}`;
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

function readUint32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function fourCCAt(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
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

function parseFtyp(bytes) {
  if (bytes.length < 16) return null;
  if (fourCCAt(bytes, 4) !== "ftyp") return null;
  const size = readUint32BE(bytes, 0);
  if (size < 16 || size > bytes.length || (size - 16) % 4 !== 0) return null;
  const major = fourCCAt(bytes, 8);
  const compatible = [];
  for (let offset = 16; offset + 4 <= size; offset += 4) compatible.push(fourCCAt(bytes, offset));
  return { size, major, compatible };
}

function classifyIsoBrands(ftyp) {
  const brands = [ftyp.major, ...ftyp.compatible];
  if (ftyp.major === "qt  ") return { mime: "video/quicktime", ext: "mov", kind: "video" };
  if (MP4_BRANDS.has(ftyp.major) || brands.some((brand) => MP4_BRANDS.has(brand))) {
    return { mime: "video/mp4", ext: "mp4", kind: "video" };
  }
  return null;
}

function readEbmlVint(bytes, offset, keepMarker) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i += 1) value = value * 256 + bytes[offset + i];
  return { length, value };
}

function webmDocType(bytes) {
  if (!hasWebmHeader(bytes)) return "";
  const headerSize = readEbmlVint(bytes, 4, false);
  if (!headerSize) return "";
  let offset = 4 + headerSize.length;
  const end = Math.min(bytes.length, offset + headerSize.value);
  while (offset < end) {
    const id = readEbmlVint(bytes, offset, true);
    if (!id) return "";
    const size = readEbmlVint(bytes, offset + id.length, false);
    if (!size) return "";
    const dataStart = offset + id.length + size.length;
    const dataEnd = dataStart + size.value;
    if (dataEnd > end) return "";
    if (id.value === 0x4282) {
      return String.fromCharCode(...bytes.subarray(dataStart, dataEnd));
    }
    offset = dataEnd;
  }
  return "";
}

export function sniffVideo(bytes) {
  const ftyp = parseFtyp(bytes);
  if (ftyp) return classifyIsoBrands(ftyp);
  if (webmDocType(bytes) === "webm") {
    return { mime: "video/webm", ext: "webm", kind: "video" };
  }
  return null;
}

function readIsoBox(bytes, offset, end) {
  if (offset + 8 > end) return null;
  let size = readUint32BE(bytes, offset);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    const high = readUint32BE(bytes, offset + 8);
    const low = readUint32BE(bytes, offset + 12);
    if (high > 0x1fffff) return null;
    size = high * 2 ** 32 + low;
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < header || offset + size > end) return null;
  return { offset, size, header, type: fourCCAt(bytes, offset + 4) };
}

function uuidHex(bytes, offset) {
  return [...bytes.subarray(offset, offset + 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function boxContainsMetadata(bytes, box) {
  const start = box.offset + box.header;
  const end = box.offset + box.size;
  if (box.type === "uuid") {
    if (box.size < box.header + 16) return true;
    if (uuidHex(bytes, start) === XMP_UUID) return true;
  }
  const sample = bytes.subarray(start, Math.min(end, start + 4096));
  const text = String.fromCharCode(...sample);
  return /©xyz|loci|GPS|location|com\.apple\.quicktime\.location|xyz/i.test(text);
}

function freeIsoBox(bytes, box) {
  bytes[box.offset + 4] = 0x66;
  bytes[box.offset + 5] = 0x72;
  bytes[box.offset + 6] = 0x65;
  bytes[box.offset + 7] = 0x65;
  bytes.fill(0, box.offset + box.header, box.offset + box.size);
}

function walkIsoBoxes(bytes, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    const box = readIsoBox(bytes, offset, end);
    if (!box) return false;
    const scrub = ISO_SCRUB_BOXES.has(box.type) || (box.type === "uuid" && boxContainsMetadata(bytes, box));
    if (scrub) {
      freeIsoBox(bytes, box);
    } else if (ISO_CONTAINERS.has(box.type)) {
      let childStart = box.offset + box.header;
      if (box.type === "meta") childStart += 4;
      if (!walkIsoBoxes(bytes, childStart, box.offset + box.size)) return false;
    }
    offset += box.size;
  }
  return offset === end;
}

export function stripIsoBmffMetadata(bytes) {
  if (!parseFtyp(bytes)) return null;
  const copy = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!walkIsoBoxes(copy, 0, copy.length)) return null;
  return copy;
}

function vintLengthFor(value) {
  for (let length = 1; length <= 8; length += 1) {
    const max = 2 ** (7 * length) - 1;
    if (value <= max) return length;
  }
  return 0;
}

function writeEbmlVint(bytes, offset, value, length) {
  const marker = 1 << (8 - length);
  let remaining = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    bytes[offset + i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  bytes[offset] |= marker;
}

function voidEbmlElement(bytes, offset, totalLen) {
  if (totalLen < 2) return false;
  for (let sizeLen = 1; sizeLen <= 8; sizeLen += 1) {
    const payload = totalLen - 1 - sizeLen;
    if (payload < 0) continue;
    if (vintLengthFor(payload) !== sizeLen) continue;
    bytes[offset] = 0xec;
    writeEbmlVint(bytes, offset + 1, payload, sizeLen);
    bytes.fill(0, offset + 1 + sizeLen, offset + totalLen);
    return true;
  }
  return false;
}

function walkWebmElements(bytes, start, end, inInfo) {
  let offset = start;
  while (offset < end) {
    const id = readEbmlVint(bytes, offset, true);
    if (!id) return false;
    const size = readEbmlVint(bytes, offset + id.length, false);
    if (!size) return false;
    const dataStart = offset + id.length + size.length;
    const dataEnd = dataStart + size.value;
    if (dataEnd > end) return false;
    const totalLen = dataEnd - offset;
    if (id.value === 0x1254c367) {
      if (!voidEbmlElement(bytes, offset, totalLen)) return false;
    } else if (id.value === 0x1549a966) {
      if (!walkWebmElements(bytes, dataStart, dataEnd, true)) return false;
    } else if (inInfo && (id.value === 0x7ba9 || id.value === 0x4d80 || id.value === 0x5741)) {
      if (!voidEbmlElement(bytes, offset, totalLen)) return false;
    } else if (id.value === 0x18538067) {
      if (!walkWebmElements(bytes, dataStart, dataEnd, false)) return false;
    }
    offset = dataEnd;
  }
  return offset === end;
}

export function stripWebmMetadata(bytes) {
  if (webmDocType(bytes) !== "webm") return null;
  const headerSize = readEbmlVint(bytes, 4, false);
  if (!headerSize) return null;
  const start = 4 + headerSize.length + headerSize.value;
  if (!walkWebmElements(bytes, start, bytes.length, false)) return null;
  return bytes;
}

export function stripVideoMetadata(bytes, sniffed = sniffVideo(bytes)) {
  if (!sniffed) return null;
  if (sniffed.ext === "webm") return stripWebmMetadata(bytes);
  return stripIsoBmffMetadata(bytes);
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
  if (parts.length === 1) {
    return parts[0] instanceof Uint8Array ? parts[0] : new Uint8Array(parts[0]);
  }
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

async function dailyUploadStats(bucket) {
  const data = await readJsonObject(bucket, dailyKey());
  const count = data && Number(data.count);
  const videoCount = data && Number(data.videoCount);
  const videoBytes = data && Number(data.videoBytes);
  return {
    count: Number.isFinite(count) && count > 0 ? count : 0,
    videoCount: Number.isFinite(videoCount) && videoCount > 0 ? videoCount : 0,
    videoBytes: Number.isFinite(videoBytes) && videoBytes > 0 ? videoBytes : 0,
  };
}

async function dailyUploadCount(bucket) {
  return (await dailyUploadStats(bucket)).count;
}

async function dailyVideoCount(bucket) {
  return (await dailyUploadStats(bucket)).videoCount;
}

async function bumpDailyUploadCount(bucket, kind, bytes = 0) {
  const key = dailyKey();
  const stats = await dailyUploadStats(bucket);
  const next = {
    count: stats.count + 1,
    videoCount: stats.videoCount + (kind === "video" ? 1 : 0),
    videoBytes: stats.videoBytes + (kind === "video" ? Math.max(0, Number(bytes) || 0) : 0),
    day: key.slice(12, 22),
  };
  await bucket.put(key, JSON.stringify(next), {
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

function indexOfBytes(haystack, needle, from = 0) {
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function parseMultipart(bytes, contentType) {
  const match = String(contentType || "").match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = match ? (match[1] || match[2] || "").trim() : "";
  if (!boundary) return { error: "Could not read that file.", status: 400 };
  const encoder = new TextEncoder();
  const delim = encoder.encode(`--${boundary}`);
  const fields = {};
  let file = null;
  let offset = indexOfBytes(bytes, delim, 0);
  if (offset < 0) return { error: "Could not read that file.", status: 400 };
  offset += delim.length;
  while (offset < bytes.length) {
    if (bytes[offset] === 0x2d && bytes[offset + 1] === 0x2d) break;
    if (bytes[offset] === 0x0d && bytes[offset + 1] === 0x0a) offset += 2;
    const headerEnd = indexOfBytes(bytes, encoder.encode("\r\n\r\n"), offset);
    if (headerEnd < 0) return { error: "Could not read that file.", status: 400 };
    const headerText = new TextDecoder().decode(bytes.subarray(offset, headerEnd));
    const next = indexOfBytes(bytes, delim, headerEnd + 4);
    if (next < 0) return { error: "Could not read that file.", status: 400 };
    let bodyEnd = next;
    if (bodyEnd >= 2 && bytes[bodyEnd - 2] === 0x0d && bytes[bodyEnd - 1] === 0x0a) bodyEnd -= 2;
    const body = bytes.subarray(headerEnd + 4, bodyEnd);
    const disposition = headerText.match(/content-disposition:[^\n]*name="([^"]+)"/i);
    const filenameMatch = headerText.match(/filename="([^"]*)"/i);
    const typeMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);
    const name = disposition ? disposition[1] : "";
    if (filenameMatch || name === "photo" || name === "image" || name === "file" || name === "video") {
      file = {
        bytes: body,
        filename: filenameMatch ? filenameMatch[1] : "",
        type: typeMatch ? typeMatch[1].trim().toLowerCase() : "",
      };
    } else if (name) {
      fields[name] = new TextDecoder().decode(body);
    }
    offset = next + delim.length;
  }
  return { fields, file };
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

  if (type.includes("multipart/form-data")) {
    const parsed = parseMultipart(limited.bytes, request.headers.get("content-type") || "");
    if (parsed.error) return parsed;
    const file = parsed.file;
    if (!file || !file.bytes || !file.bytes.length) {
      return {
        error: "Please choose a photo or video to upload.",
        status: 400,
        honeypot: singleLine(parsed.fields.company || parsed.fields.hp_field || parsed.fields.website),
      };
    }
    return {
      honeypot: singleLine(parsed.fields.company || parsed.fields.hp_field || parsed.fields.website),
      guestName: singleLine(parsed.fields.guestName || parsed.fields.name),
      caption: singleLine(parsed.fields.caption),
      source: singleLine(parsed.fields.source),
      declaredType: singleLine(file.type || "").toLowerCase(),
      filename: singleLine(file.filename || ""),
      bytes: file.bytes,
      multipart: true,
    };
  }

  if (type.includes("application/json")) {
    let raw = "";
    try {
      raw = new TextDecoder().decode(limited.bytes);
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
    let content = String(data.content || data.data || data.photo || "");
    let declaredType = singleLine(data.type || data.mime || data.contentType || "").toLowerCase();
    const dataUrl = content.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i);
    if (dataUrl) {
      if (!declaredType) declaredType = dataUrl[1].toLowerCase();
      content = dataUrl[2];
    } else if (/^data:video\//i.test(content) || String(data.video || "") || declaredType.startsWith("video/")) {
      return { error: "Please upload videos as a file, not JSON.", status: 415 };
    }
    const bytes = decodeBase64(content);
    if (!bytes) return { error: "That file could not be read. Please try again.", status: 400 };
    if (sniffVideo(bytes)) {
      return { error: "Please upload videos as a file, not JSON.", status: 415 };
    }
    return {
      honeypot: singleLine(data.company || data.hp_field || data.website),
      guestName: singleLine(data.guestName || data.name),
      caption: singleLine(data.caption),
      source: singleLine(data.source),
      declaredType,
      filename: singleLine(data.filename || data.name || ""),
      bytes,
      multipart: false,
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
    return { ok: false, status: 503, error: "Uploads are not available right now." };
  }
  const exp = photoDeleteExpiry();
  const sig = await signPhotoDelete(env, record.id, exp);
  if (!sig) {
    return { ok: false, status: 503, error: "Uploads are not available right now." };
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

async function locatePhotoHead(bucket, id) {
  const meta = await readMeta(bucket, id);
  const headObject = async (ext) => {
    const key = photoKey(id, ext);
    const headed = typeof bucket.head === "function" ? await bucket.head(key) : await bucket.get(key);
    return headed ? { key, headed, meta } : null;
  };
  if (meta && meta.ext && MEDIA_EXTS.includes(meta.ext)) {
    const found = await headObject(meta.ext);
    if (found) return found;
  }
  for (const ext of MEDIA_EXTS) {
    const found = await headObject(ext);
    if (found) {
      return {
        key: found.key,
        headed: found.headed,
        meta: meta || {
          id,
          ext,
          kind: VIDEO_EXTS.includes(ext) ? "video" : "photo",
          contentType: (found.headed.httpMetadata && found.headed.httpMetadata.contentType) || "",
        },
      };
    }
  }
  return null;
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
  const found = await locatePhotoHead(bucket, id);
  if (!found) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const contentType = found.meta.contentType ||
    (found.headed.httpMetadata && found.headed.httpMetadata.contentType) ||
    "application/octet-stream";
  const size = Number(found.headed.size || found.meta.size || 0);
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
    if (headOnly) {
      return new Response(null, {
        status: 206,
        headers: mediaHeaders(contentType, {
          "content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`,
          "content-length": String(range.length),
        }),
      });
    }
    const object = await bucket.get(found.key, { range: { offset: range.offset, length: range.length } });
    if (!object) {
      return new Response("Not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const end = range.offset + range.length - 1;
    return new Response(object.body, {
      status: 206,
      headers: mediaHeaders(contentType, {
        "content-range": `bytes ${range.offset}-${end}/${size}`,
        "content-length": String(range.length),
      }),
    });
  }

  if (headOnly) {
    return new Response(null, {
      status: 200,
      headers: mediaHeaders(contentType, {
        "content-length": String(size),
      }),
    });
  }

  const object = await bucket.get(found.key);
  if (!object) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return new Response(object.body, {
    status: 200,
    headers: mediaHeaders(contentType, {
      "content-length": String(size),
    }),
  });
}

async function objectBytes(object) {
  if (!object) return null;
  if (typeof object.arrayBuffer === "function") {
    return new Uint8Array(await object.arrayBuffer());
  }
  if (object.body instanceof Uint8Array) return object.body;
  if (object.body && typeof object.body.getReader === "function") {
    const reader = object.body.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
    }
    return concatBytes(chunks);
  }
  return null;
}

async function readObjectRange(bucket, key, offset, length) {
  if (length <= 0) return new Uint8Array();
  const object = await bucket.get(key, { range: { offset, length } });
  const bytes = await objectBytes(object);
  if (!bytes || bytes.byteLength < length) return null;
  return bytes.byteLength === length ? bytes : bytes.subarray(0, length);
}

async function objectSize(bucket, key) {
  if (typeof bucket.head === "function") {
    const headed = await bucket.head(key);
    return headed ? Number(headed.size || 0) : 0;
  }
  const stored = await bucket.get(key);
  return stored ? Number(stored.size || 0) : 0;
}

function parseIsoBoxAt(header, fileOffset, fileSize) {
  if (!header || header.length < 8 || fileOffset + 8 > fileSize) return null;
  let size = readUint32BE(header, 0);
  let headerLen = 8;
  if (size === 1) {
    if (header.length < 16 || fileOffset + 16 > fileSize) return null;
    const high = readUint32BE(header, 8);
    const low = readUint32BE(header, 12);
    if (high > 0x1fffff) return null;
    size = high * 2 ** 32 + low;
    headerLen = 16;
  } else if (size === 0) {
    size = fileSize - fileOffset;
  }
  if (size < headerLen || fileOffset + size > fileSize) return null;
  return { offset: fileOffset, size, header: headerLen, type: fourCCAt(header, 4) };
}

function freeIsoHeader(header, box) {
  const copy = header.subarray(0, box.header);
  const out = new Uint8Array(copy);
  out[4] = 0x66;
  out[5] = 0x72;
  out[6] = 0x65;
  out[7] = 0x65;
  return out;
}

function patchByte(patch, fileOffset) {
  const rel = fileOffset - patch.offset;
  if (patch.kind === "bytes") return patch.bytes[rel];
  if (patch.kind === "free") return rel < patch.headerBytes.length ? patch.headerBytes[rel] : 0;
  if (patch.kind === "void") return rel < patch.headerBytes.length ? patch.headerBytes[rel] : 0;
  return 0;
}

function applyPatchesToChunk(chunk, chunkOffset, patches) {
  if (!patches.length) return chunk;
  const out = chunk instanceof Uint8Array ? new Uint8Array(chunk) : new Uint8Array(chunk);
  const chunkEnd = chunkOffset + out.length;
  for (const patch of patches) {
    const start = Math.max(chunkOffset, patch.offset);
    const end = Math.min(chunkEnd, patch.offset + patch.size);
    if (start >= end) continue;
    if (patch.kind === "bytes") {
      out.set(patch.bytes.subarray(start - patch.offset, end - patch.offset), start - chunkOffset);
      continue;
    }
    for (let offset = start; offset < end; offset += 1) {
      out[offset - chunkOffset] = patchByte(patch, offset);
    }
  }
  return out;
}

function makeVoidPatch(offset, totalLen) {
  if (totalLen < 2 || totalLen > MAX_WEB_META_BYTES) return null;
  const bytes = new Uint8Array(totalLen);
  if (!voidEbmlElement(bytes, 0, totalLen)) return null;
  let headerLen = 2;
  for (let sizeLen = 1; sizeLen <= 8; sizeLen += 1) {
    if (1 + sizeLen + (totalLen - 1 - sizeLen) === totalLen && vintLengthFor(totalLen - 1 - sizeLen) === sizeLen) {
      headerLen = 1 + sizeLen;
      break;
    }
  }
  return { offset, size: totalLen, kind: "void", headerBytes: bytes.subarray(0, headerLen) };
}

function sniffVideoPrefix(bytes, complete) {
  if (!bytes || bytes.length < 4) return complete ? null : { needMore: true };
  if (hasWebmHeader(bytes)) {
    const doc = webmDocType(bytes);
    if (doc === "webm") return { mime: "video/webm", ext: "webm", kind: "video" };
    if (!complete && bytes.length < VIDEO_SNIFF_BYTES && !doc) return { needMore: true };
    return null;
  }
  if (bytes.length >= 8 && fourCCAt(bytes, 4) === "ftyp") {
    const size = bytes.length >= 4 ? readUint32BE(bytes, 0) : 0;
    if (size > bytes.length && !complete && bytes.length < VIDEO_SNIFF_BYTES) return { needMore: true };
    const sniffed = sniffVideo(bytes);
    return sniffed || (complete || bytes.length >= VIDEO_SNIFF_BYTES ? null : { needMore: true });
  }
  if (!complete && bytes.length < 16) return { needMore: true };
  return sniffVideo(bytes);
}

function createWalkBudget() {
  return { reads: 0, items: 0 };
}

function createRangeWindow(bucket, key, fileSize, budget) {
  let cacheStart = 0;
  let cache = null;
  return {
    async read(offset, length) {
      if (length <= 0) return new Uint8Array();
      if (offset < 0 || offset + length > fileSize) return null;
      if (cache && offset >= cacheStart && offset + length <= cacheStart + cache.length) {
        return cache.subarray(offset - cacheStart, offset - cacheStart + length);
      }
      budget.reads += 1;
      if (budget.reads > MAX_WALK_READS) return null;
      const fetchLen = length > WALK_WINDOW_BYTES
        ? length
        : Math.min(fileSize - offset, Math.max(length, WALK_WINDOW_BYTES));
      const got = await readObjectRange(bucket, key, offset, fetchLen);
      if (!got || got.byteLength < length) return null;
      cacheStart = offset;
      cache = got;
      return got.subarray(0, length);
    },
  };
}

async function collectIsoPatches(bucket, key, fileSize) {
  const patches = [];
  const budget = createWalkBudget();
  const window = createRangeWindow(bucket, key, fileSize, budget);
  let offset = 0;
  let sawFtyp = false;
  while (offset + 8 <= fileSize) {
    budget.items += 1;
    if (budget.items > MAX_ISO_TOP_LEVEL_BOXES) return null;
    const header = await window.read(offset, Math.min(16, fileSize - offset));
    const box = parseIsoBoxAt(header, offset, fileSize);
    if (!box) return null;
    if (offset === 0 && box.type !== "ftyp") return null;
    if (box.type === "ftyp") sawFtyp = true;
    if (ISO_SCRUB_BOXES.has(box.type)) {
      patches.push({
        offset: box.offset,
        size: box.size,
        kind: "free",
        headerBytes: freeIsoHeader(header, box),
      });
    } else if (box.type === "uuid") {
      const sampleLen = Math.min(box.size, box.header + 16 + 4096);
      const sample = await window.read(box.offset, sampleLen);
      if (!sample) return null;
      if (boxContainsMetadata(sample, { ...box, offset: 0 })) {
        patches.push({
          offset: box.offset,
          size: box.size,
          kind: "free",
          headerBytes: freeIsoHeader(header, box),
        });
      }
    } else if (box.type === "moov" || ISO_CONTAINERS.has(box.type)) {
      if (box.size > MAX_MOOV_BYTES) return null;
      const raw = await window.read(box.offset, box.size);
      if (!raw) return null;
      const copy = new Uint8Array(raw);
      let childStart = box.header;
      if (box.type === "meta") childStart += 4;
      if (!walkIsoBoxes(copy, childStart, copy.length)) return null;
      patches.push({ offset: box.offset, size: box.size, kind: "bytes", bytes: copy });
    }
    offset += box.size;
  }
  if (!sawFtyp || offset !== fileSize) return null;
  return patches;
}

async function walkWebmRanged(window, start, end, inInfo, patches, budget) {
  let offset = start;
  while (offset < end) {
    budget.items += 1;
    if (budget.items > MAX_WEBM_ELEMENTS) return false;
    const probeLen = Math.min(16, end - offset);
    const probe = await window.read(offset, probeLen);
    if (!probe) return false;
    const id = readEbmlVint(probe, 0, true);
    if (!id) return false;
    const size = readEbmlVint(probe, id.length, false);
    if (!size) return false;
    const unknown = size.value === (2 ** (7 * size.length) - 1);
    const dataStart = offset + id.length + size.length;
    let dataEnd;
    if (unknown) {
      if (id.value !== WEBM_SEGMENT_ID && id.value !== WEBM_CLUSTER_ID) return false;
      dataEnd = end;
    } else {
      dataEnd = dataStart + size.value;
    }
    if (dataStart > end || dataEnd > end || dataEnd < dataStart) return false;
    const totalLen = dataEnd - offset;
    if (id.value === 0x1254c367) {
      if (unknown) return false;
      const patch = makeVoidPatch(offset, totalLen);
      if (!patch) return false;
      patches.push(patch);
    } else if (id.value === 0x1549a966) {
      if (unknown || size.value > MAX_WEB_META_BYTES) return false;
      if (!(await walkWebmRanged(window, dataStart, dataEnd, true, patches, budget))) return false;
    } else if (inInfo && (id.value === 0x7ba9 || id.value === 0x4d80 || id.value === 0x5741)) {
      if (unknown) return false;
      const patch = makeVoidPatch(offset, totalLen);
      if (!patch) return false;
      patches.push(patch);
    } else if (id.value === WEBM_SEGMENT_ID) {
      if (!(await walkWebmRanged(window, dataStart, dataEnd, false, patches, budget))) return false;
    }
    offset = dataEnd;
  }
  return offset === end;
}

async function collectWebmPatches(bucket, key, fileSize) {
  const budget = createWalkBudget();
  const window = createRangeWindow(bucket, key, fileSize, budget);
  const prefix = await window.read(0, Math.min(VIDEO_SNIFF_BYTES, fileSize));
  if (!prefix || webmDocType(prefix) !== "webm") return null;
  const headerSize = readEbmlVint(prefix, 4, false);
  if (!headerSize) return null;
  const start = 4 + headerSize.length + headerSize.value;
  if (start > fileSize) return null;
  const patches = [];
  if (!(await walkWebmRanged(window, start, fileSize, false, patches, budget))) return null;
  return patches;
}

async function collectVideoPatches(bucket, key, fileSize, sniffed) {
  if (sniffed.ext === "webm") return collectWebmPatches(bucket, key, fileSize);
  return collectIsoPatches(bucket, key, fileSize);
}

function takePending(pending, count) {
  const out = new Uint8Array(count);
  let written = 0;
  while (written < count && pending.chunks.length) {
    const chunk = pending.chunks[0];
    const need = count - written;
    if (chunk.byteLength <= need) {
      out.set(chunk, written);
      written += chunk.byteLength;
      pending.chunks.shift();
    } else {
      out.set(chunk.subarray(0, need), written);
      pending.chunks[0] = chunk.subarray(need);
      written += need;
    }
  }
  pending.length -= count;
  return out;
}

async function abortMultipart(upload) {
  if (!upload || typeof upload.abort !== "function") return;
  try {
    await upload.abort();
  } catch {
    // The incomplete multipart upload may already be gone.
  }
}

async function deleteStaging(bucket, key) {
  if (!bucket || !key) return;
  try {
    await bucket.delete(key);
  } catch {
    // Staging cleanup is best-effort after the original error.
  }
}

function enqueueChunk(pending, chunk) {
  if (!chunk || !chunk.byteLength) return;
  for (let offset = 0; offset < chunk.byteLength; offset += VIDEO_PART_SIZE) {
    pending.chunks.push(chunk.subarray(offset, Math.min(chunk.byteLength, offset + VIDEO_PART_SIZE)));
    pending.length += Math.min(VIDEO_PART_SIZE, chunk.byteLength - offset);
  }
}

function appendSniffBytes(sniff, chunk) {
  if (sniff.length >= VIDEO_SNIFF_BYTES) return sniff;
  const need = VIDEO_SNIFF_BYTES - sniff.length;
  const take = chunk.subarray(0, Math.min(need, chunk.byteLength));
  const next = new Uint8Array(sniff.length + take.length);
  next.set(sniff, 0);
  next.set(take, sniff.length);
  return next;
}

async function streamVideoToStaging(request, bucket, key, byteBudgetRemaining) {
  if (!request.body || typeof request.body.getReader !== "function") {
    return { error: "Could not read that file.", status: 400 };
  }
  const reader = request.body.getReader();
  const pending = { chunks: [], length: 0 };
  let sniff = new Uint8Array();
  let sniffed = null;
  let total = 0;
  let multipart = null;
  const uploadedParts = [];
  let partNumber = 1;

  const fail = async (error, status) => {
    try { await reader.cancel(); } catch { /* client closed */ }
    await abortMultipart(multipart);
    return { error, status };
  };

  const ensureMultipart = async () => {
    if (multipart) return;
    if (typeof bucket.createMultipartUpload !== "function") {
      throw new Error("multipart");
    }
    multipart = await bucket.createMultipartUpload(key);
  };

  const flushFullParts = async () => {
    while (pending.length >= VIDEO_PART_SIZE && total > VIDEO_PART_SIZE) {
      await ensureMultipart();
      const part = takePending(pending, VIDEO_PART_SIZE);
      uploadedParts.push(await multipart.uploadPart(partNumber, part));
      partNumber += 1;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > MAX_VIDEO_BYTES) {
        return fail("That video is too large. Please try a shorter video up to 50 MB.", 413);
      }
      if (total > byteBudgetRemaining) {
        return fail("The guest gallery cannot take more videos today. Please try again tomorrow.", 429);
      }
      sniff = appendSniffBytes(sniff, chunk);
      enqueueChunk(pending, chunk);
      if (!sniffed) {
        const probe = sniffVideoPrefix(sniff, false);
        if (probe && !probe.needMore) sniffed = probe;
        else if (probe === null && sniff.length >= 16) {
          return fail("Please upload an MP4, MOV, or WebM video.", 415);
        } else if (sniff.length >= VIDEO_SNIFF_BYTES) {
          const finalProbe = sniffVideoPrefix(sniff, true);
          if (!finalProbe || finalProbe.needMore) {
            return fail("Please upload an MP4, MOV, or WebM video.", 415);
          }
          sniffed = finalProbe;
        }
      }
      if (sniffed && total > VIDEO_PART_SIZE) await flushFullParts();
    }

    if (!total) return { error: "Please choose a photo or video to upload.", status: 400 };
    if (!sniffed) {
      sniffed = sniffVideoPrefix(sniff, true);
      if (!sniffed || sniffed.needMore) {
        return { error: "Please upload an MP4, MOV, or WebM video.", status: 415 };
      }
    }

    if (total <= VIDEO_PART_SIZE) {
      const bytes = takePending(pending, pending.length);
      await bucket.put(key, bytes);
      return { size: total, sniffed };
    }

    await flushFullParts();
    await ensureMultipart();
    if (pending.length) {
      const last = takePending(pending, pending.length);
      uploadedParts.push(await multipart.uploadPart(partNumber, last));
    }
    await multipart.complete(uploadedParts);
    multipart = null;
    return { size: total, sniffed };
  } catch (error) {
    await abortMultipart(multipart);
    if (error && error.message === "multipart") {
      return { error: "Uploads are not available right now.", status: 503 };
    }
    return { error: "Could not read that file.", status: 400 };
  }
}

async function copyScrubbedVideo(bucket, sourceKey, destKey, fileSize, patches, storedType, customMetadata) {
  let multipart = null;
  const uploadedParts = [];
  let partNumber = 1;
  const small = fileSize <= VIDEO_PART_SIZE;
  const assembled = small ? [] : null;

  try {
    for (let offset = 0; offset < fileSize; offset += VIDEO_PART_SIZE) {
      const length = Math.min(VIDEO_PART_SIZE, fileSize - offset);
      const raw = await readObjectRange(bucket, sourceKey, offset, length);
      if (!raw) throw new Error("read");
      const chunk = applyPatchesToChunk(raw, offset, patches);
      if (small) {
        assembled.push(chunk);
        continue;
      }
      if (!multipart) {
        if (typeof bucket.createMultipartUpload !== "function") throw new Error("multipart");
        multipart = await bucket.createMultipartUpload(destKey, {
          httpMetadata: { contentType: storedType.mime },
          customMetadata,
        });
      }
      uploadedParts.push(await multipart.uploadPart(partNumber, chunk));
      partNumber += 1;
    }
    if (small) {
      await bucket.put(destKey, concatBytes(assembled), {
        httpMetadata: { contentType: storedType.mime },
        customMetadata,
      });
      return true;
    }
    await multipart.complete(uploadedParts);
    return true;
  } catch {
    await abortMultipart(multipart);
    try { await bucket.delete(destKey); } catch { /* dest may not exist */ }
    return false;
  }
}

async function handleVideoUpload(request, env) {
  if (!allowedUploadOrigin(request)) {
    return json({ ok: false, error: "Could not upload that photo." }, 403);
  }
  if (rateLimited(clientIp(request))) {
    return json({ ok: false, error: "Please wait a few minutes and try again." }, 429);
  }
  const bucket = photosBucket(env);
  if (!bucket) return json({ ok: false, error: "Uploads are not available right now." }, 503);

  const stats = await dailyUploadStats(bucket);
  if (stats.count >= DAILY_UPLOAD_CAP) {
    return json({ ok: false, error: "The guest gallery cannot take more photos today. Please try again tomorrow." }, 429);
  }
  if (stats.videoCount >= DAILY_VIDEO_CAP) {
    return json({ ok: false, error: "The guest gallery cannot take more videos today. Please try again tomorrow." }, 429);
  }
  if (stats.videoBytes >= DAILY_VIDEO_BYTES) {
    return json({ ok: false, error: "The guest gallery cannot take more videos today. Please try again tomorrow." }, 429);
  }

  const lengthHeaderRaw = request.headers.get("content-length");
  const lengthHeader = Number(lengthHeaderRaw || 0);
  if (lengthHeaderRaw && Number.isFinite(lengthHeader) && lengthHeader > MAX_VIDEO_BYTES) {
    return json({ ok: false, error: "That video is too large. Please try a shorter video up to 50 MB." }, 413);
  }
  if (lengthHeaderRaw && Number.isFinite(lengthHeader) && stats.videoBytes + lengthHeader > DAILY_VIDEO_BYTES) {
    return json({ ok: false, error: "The guest gallery cannot take more videos today. Please try again tomorrow." }, 429);
  }

  const honeypot = decodeHeaderValue(request.headers.get("x-company") || request.headers.get("x-honeypot"));
  if (honeypot) return json({ ok: false, error: "Could not upload that photo." }, 400);

  const guestName = decodeHeaderValue(request.headers.get("x-guest-name"));
  const caption = decodeHeaderValue(request.headers.get("x-caption"));
  if (guestName.length > MAX_NAME) {
    return json({ ok: false, error: "That name is too long." }, 400);
  }
  if (caption.length > MAX_CAPTION) {
    return json({ ok: false, error: "That caption is too long." }, 400);
  }

  const sourceHeader = decodeHeaderValue(request.headers.get("x-source"));
  const source = sourceHeader === "camera" || sourceHeader === "library" ? sourceHeader : "";
  const id = crypto.randomUUID();
  const stageKey = stagingKey(id);
  let staged = false;

  try {
    const streamed = await streamVideoToStaging(
      request,
      bucket,
      stageKey,
      DAILY_VIDEO_BYTES - stats.videoBytes,
    );
    if (streamed.error) return json({ ok: false, error: streamed.error }, streamed.status || 400);
    staged = true;

    const fileSize = streamed.size || await objectSize(bucket, stageKey);
    if (!fileSize || fileSize > MAX_VIDEO_BYTES) {
      return json({ ok: false, error: "That video is too large. Please try a shorter video up to 50 MB." }, 413);
    }
    if (stats.videoBytes + fileSize > DAILY_VIDEO_BYTES) {
      return json({ ok: false, error: "The guest gallery cannot take more videos today. Please try again tomorrow." }, 429);
    }

    const prefix = await readObjectRange(bucket, stageKey, 0, Math.min(VIDEO_SNIFF_BYTES, fileSize));
    const sniffed = prefix ? sniffVideo(prefix) : null;
    if (!sniffed || sniffed.mime !== streamed.sniffed.mime) {
      return json({ ok: false, error: "Please upload an MP4, MOV, or WebM video." }, 415);
    }

    const patches = await collectVideoPatches(bucket, stageKey, fileSize, sniffed);
    if (!patches) {
      return json({ ok: false, error: "Please upload an MP4, MOV, or WebM video." }, 400);
    }

    const uploadedAt = new Date().toISOString();
    const record = {
      id,
      ext: sniffed.ext,
      kind: "video",
      contentType: sniffed.mime,
      guestName,
      caption,
      uploadedAt,
      size: fileSize,
      source,
      indexKey: indexKey(uploadedAt, id),
    };
    const customMetadata = {
      id,
      kind: "video",
      guestName: record.guestName,
      caption: record.caption,
      uploadedAt,
      contentType: record.contentType,
      size: String(record.size),
    };
    if (source) customMetadata.source = source;

    const copied = await copyScrubbedVideo(
      bucket,
      stageKey,
      photoKey(id, sniffed.ext),
      fileSize,
      patches,
      sniffed,
      customMetadata,
    );
    if (!copied) {
      return json({ ok: false, error: "Could not upload that photo." }, 500);
    }

    const storedPrefix = await readObjectRange(
      bucket,
      photoKey(id, sniffed.ext),
      0,
      Math.min(VIDEO_SNIFF_BYTES, fileSize),
    );
    if (!storedPrefix || !sniffVideo(storedPrefix)) {
      await deleteStoredPhoto(bucket, record);
      return json({ ok: false, error: "Please upload an MP4, MOV, or WebM video." }, 400);
    }

    await bucket.put(metaKey(id), JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { id, uploadedAt },
    });
    await bucket.put(record.indexKey, id, {
      customMetadata: { id, uploadedAt },
    });

    const mailed = await sendPhotoEmailWithRetry(env, record, null);
    if (!mailed.ok) {
      await deleteStoredPhoto(bucket, record);
      return json({ ok: false, error: mailed.error }, mailed.status === 503 ? 503 : 502);
    }

    await bumpDailyUploadCount(bucket, "video", fileSize);
    return json({ ok: true, photo: publicPhoto(record) }, 200);
  } finally {
    if (staged || stageKey) await deleteStaging(bucket, stageKey);
  }
}

async function handleUpload(request, env) {
  if (!allowedUploadOrigin(request)) {
    return json({ ok: false, error: "Could not upload that photo." }, 403);
  }
  if (rateLimited(clientIp(request))) {
    return json({ ok: false, error: "Please wait a few minutes and try again." }, 429);
  }
  const bucket = photosBucket(env);
  if (!bucket) return json({ ok: false, error: "Uploads are not available right now." }, 503);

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
  const sniffedVideo = sniffVideo(parsed.bytes);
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
    return json({ ok: false, error: "Please upload videos as a file." }, 415);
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

  await bumpDailyUploadCount(bucket, kind);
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

  if (pathname === "/api/photos/video") {
    if (request.method === "POST") return handleVideoUpload(request, env);
    return json({ ok: false, error: "Use the photo gallery to upload a video." }, 405);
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
