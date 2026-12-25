// Guest photo gallery: GET/POST /api/photos, image streaming, and signed removal.
//
// Storage: R2 binding GUEST_PHOTOS, bucket seaclusion-guest-photos.
// Photos live at photos/<id>.<ext> with custom metadata. A JSON copy is also
// stored at meta/<id>.json so listing stays consistent without D1.
//
// Mail uses the same Resend secrets as /api/contact and /api/repair.
// Delete links are HMAC-SHA256 signed with PHOTOS_ADMIN_SECRET when set,
// otherwise with a key derived from RESEND_API_KEY.

import { fromAddress } from "./contact.js";
import { formatCentralTime } from "./repair.js";

const MAX_BODY = 15_000_000;
const MAX_PHOTO_BYTES = 10_000_000;
const MAX_NAME = 80;
const MAX_CAPTION = 140;
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 20;
const RESEND_URL = "https://api.resend.com/emails";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const SIG_RE = /^[a-f0-9]{64}$/;
const CANONICAL_ORIGIN = "https://seaclusion.house";
const DELETE_DOMAIN = "seaclusion-photos-delete-v1";
const IMAGE_EXTS = ["jpg", "png", "webp"];
const recentHits = new Map();

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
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

function sniffImage(bytes) {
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

export async function photosSigningKey(env = {}) {
  const dedicated = typeof env.PHOTOS_ADMIN_SECRET === "string" ? env.PHOTOS_ADMIN_SECRET.trim() : "";
  if (dedicated) return dedicated;
  const resend = resendApiKey(env);
  if (!resend) return "";
  return hmacSha256(resend, DELETE_DOMAIN);
}

export async function signPhotoDelete(env, id) {
  const key = await photosSigningKey(env);
  if (!key || !validPhotoId(id)) return "";
  return hmacSha256(key, `remove:${id}`);
}

export async function verifyPhotoDelete(env, id, sig) {
  if (!validPhotoId(id) || !SIG_RE.test(String(sig || ""))) return false;
  const expected = await signPhotoDelete(env, id);
  if (!expected) return false;
  return timingSafeEqual(expected, String(sig));
}

function photoKey(id, ext) {
  return `photos/${id}.${ext}`;
}

function metaKey(id) {
  return `meta/${id}.json`;
}

function publicPhoto(record) {
  return {
    id: record.id,
    imageUrl: `/api/photos/image/${record.id}`,
    guestName: record.guestName || "",
    caption: record.caption || "",
    uploadedAt: record.uploadedAt || "",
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

async function readMeta(bucket, id) {
  const stored = await bucket.get(metaKey(id));
  if (stored) {
    try {
      const text = typeof stored.text === "function" ? await stored.text() : "";
      const data = text ? JSON.parse(text) : null;
      if (data && data.id === id) return data;
    } catch {
      // Fall through to object metadata.
    }
  }
  for (const ext of IMAGE_EXTS) {
    const object = typeof bucket.head === "function"
      ? await bucket.head(photoKey(id, ext))
      : await bucket.get(photoKey(id, ext));
    if (!object) continue;
    const meta = object.customMetadata || {};
    return {
      id,
      ext,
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

async function findPhotoObject(bucket, id) {
  const meta = await readMeta(bucket, id);
  if (meta && meta.ext && IMAGE_EXTS.includes(meta.ext)) {
    const object = await bucket.get(photoKey(id, meta.ext));
    if (object) return { object, meta };
  }
  for (const ext of IMAGE_EXTS) {
    const object = await bucket.get(photoKey(id, ext));
    if (object) {
      return {
        object,
        meta: meta || {
          id,
          ext,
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

async function listStoredPhotos(bucket) {
  const photos = [];
  const seen = new Set();

  if (typeof bucket.list === "function") {
    let cursor;
    do {
      const listed = await bucket.list({
        prefix: "meta/",
        cursor,
      });
      for (const item of listed.objects || []) {
        const match = String(item.key || "").match(/^meta\/([A-Za-z0-9_-]{8,80})\.json$/);
        if (!match) continue;
        const record = await readMeta(bucket, match[1]);
        if (!record || seen.has(record.id)) continue;
        seen.add(record.id);
        photos.push(record);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);

    cursor = undefined;
    do {
      const listed = await bucket.list({
        prefix: "photos/",
        cursor,
        include: ["customMetadata", "httpMetadata"],
      });
      for (const item of listed.objects || []) {
        const match = String(item.key || "").match(/^photos\/([A-Za-z0-9_-]{8,80})\.(jpg|png|webp)$/);
        if (!match || seen.has(match[1])) continue;
        const meta = item.customMetadata || {};
        seen.add(match[1]);
        photos.push({
          id: match[1],
          ext: match[2],
          contentType: meta.contentType || (item.httpMetadata && item.httpMetadata.contentType) || "",
          guestName: meta.guestName || "",
          caption: meta.caption || "",
          uploadedAt: meta.uploadedAt || (item.uploaded ? new Date(item.uploaded).toISOString() : ""),
          size: Number(meta.size || item.size || 0),
          source: meta.source || "",
        });
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  photos.sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  return photos;
}

async function parseUpload(request) {
  const type = (request.headers.get("content-type") || "").toLowerCase();
  const lengthHeader = Number(request.headers.get("content-length") || 0);
  if (lengthHeader > MAX_BODY) {
    return { error: "That photo is too large.", status: 413 };
  }

  if (type.includes("multipart/form-data")) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return { error: "Could not read that photo.", status: 400 };
    }
    const honeypot = singleLine(form.get("company") || form.get("hp_field") || form.get("website"));
    const file = form.get("photo") || form.get("image") || form.get("file");
    if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
      return { error: "Please choose a photo to upload.", status: 400, honeypot };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      honeypot,
      guestName: singleLine(form.get("guestName") || form.get("name")),
      caption: singleLine(form.get("caption")),
      source: singleLine(form.get("source")),
      declaredType: singleLine(file.type || "").toLowerCase(),
      bytes,
    };
  }

  if (type.includes("application/json")) {
    let raw = "";
    try {
      raw = await request.text();
    } catch {
      return { error: "Could not read that photo.", status: 400 };
    }
    if (raw.length > MAX_BODY) return { error: "That photo is too large.", status: 413 };
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { error: "Could not read that photo.", status: 400 };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "Could not read that photo.", status: 400 };
    }
    let content = String(data.content || data.data || data.photo || "");
    let declaredType = singleLine(data.type || data.mime || data.contentType || "").toLowerCase();
    const dataUrl = content.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i);
    if (dataUrl) {
      if (!declaredType) declaredType = dataUrl[1].toLowerCase();
      content = dataUrl[2];
    }
    const bytes = decodeBase64(content);
    if (!bytes) return { error: "That photo could not be read. Please try again.", status: 400 };
    return {
      honeypot: singleLine(data.company || data.hp_field || data.website),
      guestName: singleLine(data.guestName || data.name),
      caption: singleLine(data.caption),
      source: singleLine(data.source),
      declaredType,
      bytes,
    };
  }

  return { error: "Could not read that photo.", status: 415 };
}

function photoEmailText(fields) {
  const lines = [
    "SeaClusion Beach Home",
    "Guest Photo Upload",
    "",
    `Guest Name: ${fields.guestName || "Not provided"}`,
    `Caption: ${fields.caption || "None"}`,
    `Submitted: ${fields.submitted}`,
    `View the gallery: ${fields.galleryUrl}`,
    `View this photo: ${fields.imageUrl}`,
    `Remove this photo: ${fields.removeUrl}`,
  ];
  return lines.join("\n");
}

function photoEmailHtml(fields) {
  const rows = [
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

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Guest photo upload</title>
</head>
<body style="margin:0;padding:0;background:#f3eee6;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3eee6;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;background:#fffcf8;border:1px solid #e4d9c9;">
          <tr>
            <td style="padding:28px 28px 20px;background:#0e4c56;">
              <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:#f7f3ec;">SeaClusion Beach Home</p>
              <p style="margin:8px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;letter-spacing:0.08em;text-transform:uppercase;color:#f3eee6;">Guest Photo Upload</p>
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
              <img src="${escapeHtml(fields.imageUrl)}" alt="Guest photo" width="560" style="display:block;width:100%;max-width:560px;height:auto;border:1px solid #e4d9c9;">
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 28px;">
              <p style="margin:0 0 12px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;"><a href="${escapeHtml(fields.galleryUrl)}" style="color:#0e4c56;">View the guest photo gallery</a></p>
              <p style="margin:0 0 12px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;"><a href="${escapeHtml(fields.imageUrl)}" style="color:#0e4c56;">Open this photo</a></p>
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;"><a href="${escapeHtml(fields.removeUrl)}" style="color:#8d3b32;">Remove this photo</a></p>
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
  const sig = await signPhotoDelete(env, record.id);
  if (!sig) {
    return { ok: false, status: 503, error: "Photo uploads are not available right now." };
  }
  const fields = {
    guestName: record.guestName,
    caption: record.caption,
    submitted: formatCentralTime(new Date(record.uploadedAt)),
    galleryUrl: `${CANONICAL_ORIGIN}/photos`,
    imageUrl: `${CANONICAL_ORIGIN}/api/photos/image/${record.id}`,
    removeUrl: `${CANONICAL_ORIGIN}/api/photos/remove?id=${encodeURIComponent(record.id)}&sig=${sig}`,
  };
  const payload = {
    from: fromAddress(env),
    to: [to],
    subject: record.guestName
      ? `SeaClusion Guest Photo from ${record.guestName}`
      : "SeaClusion Guest Photo",
    text: photoEmailText(fields),
    html: photoEmailHtml(fields),
    attachments: [{
      filename: `guest-photo-${record.id}.${record.ext}`,
      content: bytesToBase64(bytes),
    }],
  };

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
    return { ok: false, status: 502, error: "The photo was saved, but the notice email could not be sent." };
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
    return { ok: false, status: 502, error: "The photo was saved, but the notice email could not be sent." };
  }
  return { ok: true };
}

async function handleList(env) {
  const bucket = photosBucket(env);
  if (!bucket) return json({ ok: false, error: "The photo gallery is not available right now.", photos: [] }, 503);
  const photos = (await listStoredPhotos(bucket)).map(publicPhoto);
  return json({ ok: true, photos }, 200);
}

async function handleImage(env, id) {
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
  return new Response(found.object.body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "x-content-type-options": "nosniff",
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}

async function handleUpload(request, env) {
  if (rateLimited(clientIp(request))) {
    return json({ ok: false, error: "Please wait a minute and try again." }, 429);
  }
  const bucket = photosBucket(env);
  if (!bucket) return json({ ok: false, error: "Photo uploads are not available right now." }, 503);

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
    return json({ ok: false, error: "Please choose a photo to upload." }, 400);
  }
  if (parsed.bytes.length > MAX_PHOTO_BYTES) {
    return json({ ok: false, error: "That photo is too large. Please try a smaller photo." }, 413);
  }

  const sniffed = sniffImage(parsed.bytes);
  if (!sniffed) {
    return json({ ok: false, error: "Please upload a JPEG, PNG, or WebP photo." }, 400);
  }

  const source = parsed.source === "camera" || parsed.source === "library" ? parsed.source : "";
  const id = crypto.randomUUID();
  const uploadedAt = new Date().toISOString();
  const record = {
    id,
    ext: sniffed.ext,
    contentType: sniffed.mime,
    guestName: parsed.guestName,
    caption: parsed.caption,
    uploadedAt,
    size: parsed.bytes.length,
    source,
  };
  const customMetadata = {
    id,
    guestName: record.guestName,
    caption: record.caption,
    uploadedAt,
    contentType: record.contentType,
    size: String(record.size),
  };
  if (source) customMetadata.source = source;

  await bucket.put(photoKey(id, sniffed.ext), parsed.bytes, {
    httpMetadata: { contentType: sniffed.mime },
    customMetadata,
  });
  await bucket.put(metaKey(id), JSON.stringify(record), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { id, uploadedAt },
  });

  const mailed = await sendPhotoEmail(env, record, parsed.bytes);
  if (!mailed.ok && mailed.status === 503) {
    await bucket.delete(photoKey(id, sniffed.ext));
    await bucket.delete(metaKey(id));
    return json({ ok: false, error: mailed.error }, 503);
  }

  return json({ ok: true, photo: publicPhoto(record) }, 200);
}

function confirmRemovePage(record, id, sig) {
  const name = record.guestName ? `<p>Guest: ${escapeHtml(record.guestName)}</p>` : "";
  const caption = record.caption ? `<p>${escapeHtml(record.caption)}</p>` : "";
  return htmlPage(
    "Remove this photo",
    `<h1>Remove this photo?</h1>
    <p>This photo will be deleted from the guest gallery. Email scanners cannot remove it from this page.</p>
    <p><img src="/api/photos/image/${escapeHtml(id)}" alt="Guest photo to remove" width="640"></p>
    ${name}
    ${caption}
    <form method="post" action="/api/photos/remove">
      <input type="hidden" name="id" value="${escapeHtml(id)}">
      <input type="hidden" name="sig" value="${escapeHtml(sig)}">
      <p><button class="btn btn-solid" type="submit">Delete Photo</button></p>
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
      sig: singleLine(url.searchParams.get("sig")).toLowerCase(),
    };
  }
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/json")) {
    try {
      const data = await request.json();
      return {
        id: singleLine(data && data.id),
        sig: singleLine(data && data.sig).toLowerCase(),
      };
    } catch {
      return { id: "", sig: "" };
    }
  }
  try {
    const raw = await request.text();
    const params = new URLSearchParams(raw);
    return {
      id: singleLine(params.get("id") || url.searchParams.get("id")),
      sig: singleLine(params.get("sig") || url.searchParams.get("sig")).toLowerCase(),
    };
  } catch {
    return { id: "", sig: "" };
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

  if (!validPhotoId(fields.id) || !(await verifyPhotoDelete(env, fields.id, fields.sig))) {
    return fail("That removal link is not valid.", 403);
  }

  const bucket = photosBucket(env);
  if (!bucket) return fail("The photo gallery is not available right now.", 503);

  const found = await findPhotoObject(bucket, fields.id);
  if (!found) return fail("That photo is already gone.", 404);

  if (request.method === "GET") {
    return confirmRemovePage(found.meta, fields.id, fields.sig);
  }
  if (request.method !== "POST") {
    return fail("Use the delete button to remove this photo.", 405);
  }

  const ext = found.meta.ext;
  if (ext) await bucket.delete(photoKey(fields.id, ext));
  for (const extra of IMAGE_EXTS) {
    if (extra !== ext) await bucket.delete(photoKey(fields.id, extra));
  }
  await bucket.delete(metaKey(fields.id));

  if (asJson) return json({ ok: true }, 200);
  return htmlPage(
    "Photo removed",
    `<h1>Photo removed</h1>
    <p>That guest photo is no longer in the gallery.</p>
    <p><a href="/photos/">Back to the guest gallery</a></p>`,
    200,
  );
}

export async function handlePhotos(request, env = {}) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (pathname === "/api/photos") {
    if (request.method === "GET") return handleList(env);
    if (request.method === "POST") return handleUpload(request, env);
    return json({ ok: false, error: "Use the photo gallery to upload a photo." }, 405);
  }

  const imageMatch = pathname.match(/^\/api\/photos\/image\/([^/]+)$/);
  if (imageMatch) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ ok: false, error: "Use GET to load a photo." }, 405);
    }
    return handleImage(env, imageMatch[1]);
  }

  if (pathname === "/api/photos/remove") {
    if (request.method !== "GET" && request.method !== "POST") {
      return htmlPage("Photo not removed", "<h1>Photo not removed</h1><p>Use the delete button to remove this photo.</p>", 405);
    }
    return handleRemove(request, env);
  }

  return json({ ok: false, error: "Not found" }, 404);
}

export { monthYear, sniffImage };
