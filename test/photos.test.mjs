import assert from "node:assert/strict";
import {
  handlePhotos,
  photoDeleteExpiry,
  signPhotoDelete,
  stripImageMetadata,
  stripVideoMetadata,
  validPhotoId,
  verifyPhotoDelete,
} from "../src/photos.js";
import worker from "../src/worker.js";
import { CONTENT_SECURITY_POLICY } from "../src/security.js";

const INBOX = "inbox@example.com";
const API_KEY = "re_test_secret";
const ADMIN_SECRET = "photos-admin-test-secret-32bytes";
const ORIGIN = "https://seaclusion.house";
const JPEG_B64 = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const WEBP_B64 = "UklGRhYAAABXRUJQVlA4TAoAAAAvAAAAAAfQ//73v/+BiAA=";
const JPEG = Buffer.from(JPEG_B64, "base64");
const PNG = Buffer.from(PNG_B64, "base64");
const MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);
const MOV = Buffer.from([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
  0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00,
  0x71, 0x74, 0x20, 0x20,
]);
const WEBM = Buffer.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x8b,
  0x42, 0x86, 0x81, 0x01,
  0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
]);
let fetchCalls = [];
const realFetch = globalThis.fetch;

function installFetch(handler) {
  fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return handler(url, init);
  };
}

function restoreFetch() {
  globalThis.fetch = realFetch;
}

function okResend() {
  return new Response(JSON.stringify({ id: "email_photo_1" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([length, typeBuf, data, crc]);
}

function jpegWithExif() {
  const payload = Buffer.from("Exif\0\0GPSLatitude-fake-gps-bytes");
  const length = payload.length + 2;
  const app1 = Buffer.from([0xff, 0xe1, (length >> 8) & 0xff, length & 0xff]);
  return Buffer.concat([JPEG.subarray(0, 2), app1, payload, JPEG.subarray(2)]);
}

function pngWithExif() {
  const iend = PNG.lastIndexOf(Buffer.from("IEND")) - 4;
  return Buffer.concat([
    PNG.subarray(0, iend),
    pngChunk("eXIf", Buffer.from("GPSLatitude-fake-gps-bytes")),
    pngChunk("tEXt", Buffer.from("Comment\0hidden")),
    PNG.subarray(iend),
  ]);
}

function webpWithExif() {
  const raw = Buffer.from(WEBP_B64, "base64");
  const base = raw.subarray(0, 8 + raw.readUInt32LE(4));
  const payload = Buffer.from("GPSLatitude-fake-gps-bytes");
  const chunk = Buffer.alloc(8 + payload.length + (payload.length % 2));
  chunk.write("EXIF", 0);
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  const out = Buffer.concat([base, chunk]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

function createBucket() {
  const store = new Map();

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (Buffer.isBuffer(value)) return new Uint8Array(value);
    return new Uint8Array();
  }

  function wrap(key, item) {
    return {
      key,
      size: item.bytes.length,
      body: item.bytes,
      customMetadata: item.customMetadata,
      httpMetadata: item.httpMetadata,
      uploaded: item.uploaded,
      async text() {
        return new TextDecoder().decode(item.bytes);
      },
      async arrayBuffer() {
        return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength);
      },
    };
  }

  const calls = { get: 0, head: 0, rangeMax: 0, partMax: 0, fullMediaGets: 0 };
  return {
    store,
    calls,
    async put(key, value, options = {}) {
      const bytes = toBytes(value);
      calls.partMax = Math.max(calls.partMax, bytes.length);
      store.set(key, {
        bytes,
        customMetadata: { ...(options.customMetadata || {}) },
        httpMetadata: { ...(options.httpMetadata || {}) },
        uploaded: new Date(),
      });
    },
    async createMultipartUpload(key, options = {}) {
      const parts = new Map();
      const upload = {
        key,
        uploadId: `mpu-${key}-${parts.size}`,
        async uploadPart(partNumber, value) {
          const bytes = toBytes(value);
          calls.partMax = Math.max(calls.partMax, bytes.length);
          parts.set(partNumber, bytes);
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete(uploadedParts) {
          const ordered = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
          const chunks = ordered.map((part) => parts.get(part.partNumber) || new Uint8Array());
          const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
          const bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
          store.set(key, {
            bytes,
            customMetadata: { ...(options.customMetadata || {}) },
            httpMetadata: { ...(options.httpMetadata || {}) },
            uploaded: new Date(),
          });
          parts.clear();
          return wrap(key, store.get(key));
        },
        async abort() {
          parts.clear();
        },
      };
      return upload;
    },
    async get(key, options = {}) {
      calls.get += 1;
      const item = store.get(key);
      if (!item) return null;
      if (!options.range) {
        if (String(key).startsWith("photos/") || String(key).startsWith("_staging/")) {
          calls.fullMediaGets += 1;
        }
        return wrap(key, item);
      }
      calls.rangeMax = Math.max(calls.rangeMax, Number(options.range.length) || 0);
      let offset = 0;
      let length = item.bytes.length;
      if (options.range.suffix != null) {
        length = Math.min(Number(options.range.suffix) || 0, item.bytes.length);
        offset = item.bytes.length - length;
      } else {
        offset = Number(options.range.offset) || 0;
        length = options.range.length != null
          ? Number(options.range.length)
          : item.bytes.length - offset;
      }
      const sliced = {
        ...item,
        bytes: item.bytes.subarray(offset, offset + length),
      };
      const object = wrap(key, sliced);
      object.size = item.bytes.length;
      return object;
    },
    async head(key) {
      calls.head += 1;
      const item = store.get(key);
      return item ? wrap(key, item) : null;
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "", cursor, include, limit } = {}) {
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const size = Number.isFinite(limit) ? limit : keys.length;
      const slice = keys.slice(start, start + size);
      const next = start + slice.length;
      const objects = slice.map((key) => {
        const item = store.get(key);
        const object = {
          key,
          size: item.bytes.length,
          uploaded: item.uploaded,
        };
        if (!include || include.includes("customMetadata")) object.customMetadata = item.customMetadata;
        if (!include || include.includes("httpMetadata")) object.httpMetadata = item.httpMetadata;
        return object;
      });
      return {
        objects,
        truncated: next < keys.length,
        cursor: next < keys.length ? String(next) : undefined,
      };
    },
  };
}

function envWith(bucket, extra = {}) {
  return {
    CONTACT_EMAIL: INBOX,
    RESEND_API_KEY: API_KEY,
    GUEST_PHOTOS: bucket,
    ...extra,
  };
}

async function parseJson(response) {
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { text, json };
}

async function uploadJson(body, {
  ip = "203.0.113.140",
  env,
  method = "POST",
  origin = ORIGIN,
} = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "cf-connecting-ip": ip,
  };
  if (origin) headers.origin = origin;
  const request = new Request("https://seaclusion.house/api/photos", {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  const response = await handlePhotos(request, env);
  const parsed = await parseJson(response);
  return { response, ...parsed };
}

async function uploadForm(fields, {
  ip = "203.0.113.141",
  env,
  origin = ORIGIN,
} = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const headers = {
    accept: "application/json",
    "cf-connecting-ip": ip,
  };
  if (origin) headers.origin = origin;
  const request = new Request("https://seaclusion.house/api/photos", {
    method: "POST",
    headers,
    body: form,
  });
  const response = await handlePhotos(request, env);
  const parsed = await parseJson(response);
  return { response, ...parsed };
}

function chunkStream(bytes, chunkSize = 1024 * 1024) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= source.length) {
        controller.close();
        return;
      }
      const next = source.subarray(offset, Math.min(source.length, offset + chunkSize));
      offset += next.length;
      controller.enqueue(next);
    },
  });
}

async function uploadVideo(bytes, {
  ip = "203.0.113.141",
  env,
  origin = ORIGIN,
  guestName = "",
  caption = "",
  company = "",
  source = "",
  contentType = "application/octet-stream",
  contentLength,
  omitLength = false,
  chunkSize = 1024 * 1024,
} = {}) {
  const headers = {
    accept: "application/json",
    "content-type": contentType,
    "cf-connecting-ip": ip,
    "x-guest-name": encodeURIComponent(guestName),
    "x-caption": encodeURIComponent(caption),
    "x-company": encodeURIComponent(company),
    "x-source": encodeURIComponent(source),
  };
  if (origin) headers.origin = origin;
  if (!omitLength) {
    headers["content-length"] = String(contentLength != null ? contentLength : bytes.length);
  }
  const init = {
    method: "POST",
    headers,
    body: omitLength ? chunkStream(bytes, chunkSize) : bytes,
  };
  if (omitLength) init.duplex = "half";
  const request = new Request("https://seaclusion.house/api/photos/video", init);
  const response = await handlePhotos(request, env);
  const parsed = await parseJson(response);
  return { response, ...parsed };
}

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("ok", name);
  } catch (error) {
    console.error("FAIL", name);
    console.error(error);
    process.exitCode = 1;
  } finally {
    restoreFetch();
  }
}

await check("uploads a JPEG, lists it newest-first, and serves the image", async () => {
  installFetch(async () => okResend());
  const bucket = createBucket();
  const env = envWith(bucket);
  const first = await uploadJson({
    guestName: "The Smith Family",
    caption: "Sunset from the deck",
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
    source: "camera",
  }, { ip: "203.0.113.142", env });
  assert.equal(first.response.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(validPhotoId(first.json.photo.id), true);
  assert.equal(first.json.photo.guestName, "The Smith Family");
  assert.equal(first.json.photo.caption, "Sunset from the deck");
  assert.equal(first.json.photo.imageUrl, `/api/photos/image/${first.json.photo.id}`);
  assert.equal(first.json.photo.kind, "photo");
  assert.equal(first.json.photo.contentType, "image/jpeg");
  assert.equal(first.text.includes(INBOX), false);
  assert.equal(first.text.includes(API_KEY), false);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await uploadForm({
    photo: new File([PNG], "library.png", { type: "image/png" }),
    guestName: "Ada Guest",
    caption: "Pool afternoon",
    company: "",
    source: "library",
  }, { ip: "203.0.113.143", env });
  assert.equal(second.response.status, 200);

  const listed = await handlePhotos(new Request("https://seaclusion.house/api/photos"), env);
  const listBody = await listed.json();
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("cache-control"), "public, max-age=30, must-revalidate");
  assert.equal(listBody.photos.length, 2);
  assert.equal(listBody.photos[0].id, second.json.photo.id);
  assert.equal(listBody.photos[1].id, first.json.photo.id);
  assert.equal(listBody.nextCursor, null);

  const fresh = await handlePhotos(new Request("https://seaclusion.house/api/photos?fresh=1"), env);
  assert.equal(fresh.headers.get("cache-control"), "no-store");

  const image = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/image/${first.json.photo.id}`),
    env,
  );
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  assert.equal(image.headers.get("content-disposition"), "inline");
  assert.equal(image.headers.get("accept-ranges"), "bytes");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(image.headers.get("cache-control"), "public, max-age=300, must-revalidate");
  const bytes = new Uint8Array(await image.arrayBuffer());
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xd8);

  assert.equal(fetchCalls.length, 2);
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.deepEqual(payload.to, [INBOX]);
  assert.match(payload.subject, /Smith Family/);
  assert.match(payload.text, /Guest Name: The Smith Family/);
  assert.match(payload.text, /Caption: Sunset from the deck/);
  assert.match(payload.text, /https:\/\/seaclusion\.house\/photos/);
  assert.match(payload.text, /https:\/\/seaclusion\.house\/api\/photos\/remove\?id=/);
  assert.match(payload.text, /exp=/);
  assert.match(payload.html, /Remove this photo/);
  assert.match(payload.html, /The Smith Family/);
  assert.equal(payload.attachments.length, 1);
  assert.equal(payload.html.includes(INBOX), false);
  assert.equal(payload.html.includes("—"), false);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("_meta/daily-")), true);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("_index/")), true);
});

await check("escapes guest names and captions in the notice email", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  await uploadJson({
    guestName: "Ada <script>",
    caption: "Pool & deck",
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.144", env });
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.equal(payload.html.includes("<script>"), false);
  assert.match(payload.html, /Ada &lt;script&gt;/);
  assert.match(payload.html, /Pool &amp; deck/);
});

await check("rejects non-image bytes, oversized photos, a filled honeypot, and cross-origin posts", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const fake = await uploadJson({
    type: "image/jpeg",
    content: Buffer.from("not-an-image").toString("base64"),
    company: "",
  }, { ip: "203.0.113.145", env });
  assert.equal(fake.response.status, 400);
  assert.match(fake.json.error, /JPEG, PNG, or WebP/i);

  const huge = Buffer.alloc(5_000_001, 0xff);
  huge[0] = 0xff;
  huge[1] = 0xd8;
  huge[2] = 0xff;
  const oversized = await uploadJson({
    type: "image/jpeg",
    content: huge.toString("base64"),
    company: "",
  }, { ip: "203.0.113.146", env });
  assert.equal(oversized.response.status, 413);

  const honey = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "not-a-person",
  }, { ip: "203.0.113.147", env });
  assert.equal(honey.response.status, 400);

  const cross = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.170", env, origin: "https://evil.example" });
  assert.equal(cross.response.status, 403);

  const missing = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.171", env, origin: "" });
  assert.equal(missing.response.status, 403);

  assert.equal(fetchCalls.length, 0);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);
});

await check("rejects path traversal ids when serving images", async () => {
  const env = envWith(createBucket());
  for (const id of ["../secret", "abc", "photos/foo", "id.with.dot", "id/slash"]) {
    const response = await handlePhotos(
      new Request(`https://seaclusion.house/api/photos/image/${encodeURIComponent(id)}`),
      env,
    );
    assert.equal(response.status, 404, id);
  }
});

await check("GET remove confirms and does not delete; POST deletes", async () => {
  installFetch(async () => okResend());
  const bucket = createBucket();
  const env = envWith(bucket, { PHOTOS_ADMIN_SECRET: ADMIN_SECRET });
  const uploaded = await uploadJson({
    guestName: "The Smith Family",
    caption: "Sunset from the deck",
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.148", env });
  const id = uploaded.json.photo.id;
  const exp = photoDeleteExpiry();
  const sig = await signPhotoDelete(env, id, exp);
  assert.equal(await verifyPhotoDelete(env, id, sig, exp), true);
  assert.equal(await verifyPhotoDelete(env, id, "0".repeat(64), exp), false);

  const confirm = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/remove?id=${id}&exp=${exp}&sig=${sig}`),
    env,
  );
  const confirmHtml = await confirm.text();
  assert.equal(confirm.status, 200);
  assert.match(confirmHtml, /Delete Photo/);
  assert.match(confirmHtml, /method="post"/);
  assert.match(confirmHtml, /The Smith Family/);
  assert.equal(confirmHtml.includes("<script"), false);
  assert.equal(bucket.store.has(`photos/${id}.jpg`), true);

  const bad = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/remove?id=${id}&exp=${exp}&sig=${"a".repeat(64)}`),
    env,
  );
  assert.equal(bad.status, 403);
  assert.equal(bucket.store.has(`photos/${id}.jpg`), true);

  const expiredExp = Math.floor(Date.now() / 1000) - 10;
  const expiredSig = await signPhotoDelete(env, id, expiredExp);
  const expired = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/remove?id=${id}&exp=${expiredExp}&sig=${expiredSig}`),
    env,
  );
  assert.equal(expired.status, 403);
  assert.match(await expired.text(), /expired/i);
  assert.equal(bucket.store.has(`photos/${id}.jpg`), true);

  const removed = await handlePhotos(new Request("https://seaclusion.house/api/photos/remove", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id, exp: String(exp), sig }).toString(),
  }), env);
  const removedHtml = await removed.text();
  assert.equal(removed.status, 200);
  assert.match(removedHtml, /Photo removed/);
  assert.equal(bucket.store.has(`photos/${id}.jpg`), false);
  assert.equal(bucket.store.has(`meta/${id}.json`), false);

  const missing = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/image/${id}`),
    env,
  );
  assert.equal(missing.status, 404);
});

await check("derives a delete key from RESEND_API_KEY when PHOTOS_ADMIN_SECRET is unset", async () => {
  const env = { RESEND_API_KEY: API_KEY };
  const id = "abcd1234-photo";
  const exp = photoDeleteExpiry();
  const derived = await signPhotoDelete(env, id, exp);
  const dedicated = await signPhotoDelete({ ...env, PHOTOS_ADMIN_SECRET: ADMIN_SECRET }, id, exp);
  assert.equal(derived.length, 64);
  assert.notEqual(derived, dedicated);
  assert.equal(await verifyPhotoDelete(env, id, derived, exp), true);
});

await check("rejects a short PHOTOS_ADMIN_SECRET", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket(), { PHOTOS_ADMIN_SECRET: "too-short-secret" });
  const uploaded = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.172", env });
  assert.equal(uploaded.response.status, 503);
  assert.equal(await signPhotoDelete(env, "abcd1234-photo"), "");
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);
});

await check("rate limits repeated photo uploads from one address", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const ip = "203.0.113.149";
  for (let i = 0; i < 5; i += 1) {
    const { response } = await uploadJson({
      type: "image/jpeg",
      content: JPEG_B64,
      company: "",
    }, { ip, env });
    assert.equal(response.status, 200);
  }
  const blocked = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip, env });
  assert.equal(blocked.response.status, 429);
});

await check("enforces the daily global upload cap", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const bucket = createBucket();
  const day = new Date().toISOString().slice(0, 10);
  await bucket.put(`_meta/daily-${day}.json`, JSON.stringify({ count: 50, day }));
  const env = envWith(bucket);
  const blocked = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.173", env });
  assert.equal(blocked.response.status, 429);
  assert.match(blocked.json.error, /today/i);
  assert.equal(fetchCalls.length, 0);
});

await check("paginates gallery listing with limit and cursor", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const uploaded = await uploadJson({
      type: "image/jpeg",
      content: JPEG_B64,
      company: "",
    }, { ip: `203.0.113.${180 + i}`, env });
    ids.push(uploaded.json.photo.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const first = await handlePhotos(new Request("https://seaclusion.house/api/photos?limit=2"), env);
  const firstBody = await first.json();
  assert.equal(firstBody.photos.length, 2);
  assert.equal(firstBody.photos[0].id, ids[2]);
  assert.equal(Boolean(firstBody.nextCursor), true);
  const second = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor)}`),
    env,
  );
  const secondBody = await second.json();
  assert.equal(secondBody.photos.length, 1);
  assert.equal(secondBody.photos[0].id, ids[0]);
  assert.equal(secondBody.nextCursor, null);
});

await check("retries Resend once and rolls back the photo if email still fails", async () => {
  let attempts = 0;
  installFetch(async () => {
    attempts += 1;
    return new Response(JSON.stringify({ name: "application_error" }), { status: 502 });
  });
  const bucket = createBucket();
  const env = envWith(bucket);
  const failed = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.184", env });
  assert.equal(failed.response.status, 502);
  assert.equal(attempts, 2);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("photos/")), false);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("meta/")), false);

  attempts = 0;
  installFetch(async () => {
    attempts += 1;
    if (attempts === 1) return new Response("nope", { status: 500 });
    return okResend();
  });
  const recovered = await uploadJson({
    type: "image/jpeg",
    content: JPEG_B64,
    company: "",
  }, { ip: "203.0.113.185", env });
  assert.equal(recovered.response.status, 200);
  assert.equal(attempts, 2);
});

await check("strips EXIF and text metadata from JPEG, PNG, and WebP", async () => {
  const jpeg = jpegWithExif();
  const png = pngWithExif();
  const webp = webpWithExif();
  assert.equal(jpeg.includes(Buffer.from("GPSLatitude-fake-gps-bytes")), true);
  assert.equal(png.includes(Buffer.from("GPSLatitude-fake-gps-bytes")), true);
  assert.equal(webp.includes(Buffer.from("GPSLatitude-fake-gps-bytes")), true);

  const cleanJpeg = Buffer.from(stripImageMetadata(jpeg));
  const cleanPng = Buffer.from(stripImageMetadata(png));
  const cleanWebp = Buffer.from(stripImageMetadata(webp));
  assert.equal(cleanJpeg.includes(Buffer.from("GPSLatitude-fake-gps-bytes")), false);
  assert.equal(cleanPng.includes(Buffer.from("GPSLatitude-fake-gps-bytes")), false);
  assert.equal(cleanPng.includes(Buffer.from("hidden")), false);
  assert.equal(cleanWebp.includes(Buffer.from("GPSLatitude-fake-gps-bytes")), false);
  assert.equal(cleanJpeg[0], 0xff);
  assert.equal(cleanJpeg[1], 0xd8);
  assert.equal(cleanPng.subarray(0, 8).equals(PNG.subarray(0, 8)), true);
  assert.equal(cleanWebp.subarray(0, 4).toString(), "RIFF");
  assert.equal(cleanWebp.subarray(8, 12).toString(), "WEBP");

  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const uploaded = await uploadJson({
    type: "image/jpeg",
    content: jpeg.toString("base64"),
    company: "",
  }, { ip: "203.0.113.186", env });
  assert.equal(uploaded.response.status, 200);
  const stored = env.GUEST_PHOTOS.store.get(`photos/${uploaded.json.photo.id}.jpg`);
  assert.equal(Buffer.from(stored.bytes).includes(Buffer.from("GPSLatitude-fake-gps-bytes")), false);
});

await check("drops trailing bytes after the JPEG EOI marker", async () => {
  const trailer = Buffer.from("TRAILING-BYTES-AFTER-EOI");
  const jpeg = Buffer.concat([JPEG, Buffer.from([0xff, 0xd9]), trailer]);
  const clean = Buffer.from(stripImageMetadata(jpeg));
  assert.equal(clean.includes(trailer), false);
  assert.equal(clean[clean.length - 2], 0xff);
  assert.equal(clean[clean.length - 1], 0xd9);
  assert.equal(clean.length, JPEG.length + 2);
});

await check("aborts an oversized upload stream when Content-Length is missing", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent > 11) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const request = new Request("https://seaclusion.house/api/photos", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: ORIGIN,
      "cf-connecting-ip": "203.0.113.190",
    },
    body: stream,
    duplex: "half",
  });
  assert.equal(request.headers.get("content-length"), null);
  const response = await handlePhotos(request, env);
  const body = await response.json();
  assert.equal(response.status, 413);
  assert.match(body.error, /too large/i);
  assert.equal(fetchCalls.length, 0);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);
});

await check("worker handles /api/photos and keeps security headers", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const listed = await worker.fetch(new Request("https://seaclusion.house/api/photos/"), env);
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
  assert.match(CONTENT_SECURITY_POLICY, /img-src 'self' blob: data:/);
  assert.match(CONTENT_SECURITY_POLICY, /media-src 'self' blob:/);
  assert.equal(listed.headers.get("permissions-policy"), "camera=(self), microphone=(), geolocation=()");
  const body = await listed.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.photos, []);
});

await check("uploads MP4, MOV, and WebM videos and lists kind plus contentType", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const mp4 = await uploadVideo(MP4, {
    guestName: "The Smith Family",
    caption: "Sunset from the deck",
    company: "",
    source: "library",
    contentType: "video/mp4",
    ip: "203.0.113.191",
    env,
  });
  assert.equal(mp4.response.status, 200);
  assert.equal(mp4.json.photo.kind, "video");
  assert.equal(mp4.json.photo.contentType, "video/mp4");
  assert.equal(env.GUEST_PHOTOS.store.has(`photos/${mp4.json.photo.id}.mp4`), true);
  const meta = JSON.parse(new TextDecoder().decode(env.GUEST_PHOTOS.store.get(`meta/${mp4.json.photo.id}.json`).bytes));
  assert.equal(meta.kind, "video");

  const mov = await uploadVideo(MOV, {
    company: "",
    contentType: "video/quicktime",
    ip: "203.0.113.192",
    env,
  });
  assert.equal(mov.response.status, 200);
  assert.equal(mov.json.photo.contentType, "video/quicktime");
  assert.equal(env.GUEST_PHOTOS.store.has(`photos/${mov.json.photo.id}.mov`), true);

  const webm = await uploadVideo(WEBM, {
    company: "",
    contentType: "video/webm",
    ip: "203.0.113.193",
    env,
  });
  assert.equal(webm.response.status, 200);
  assert.equal(webm.json.photo.kind, "video");
  assert.equal(webm.json.photo.contentType, "video/webm");

  const listed = await handlePhotos(new Request("https://seaclusion.house/api/photos"), env);
  const listBody = await listed.json();
  assert.equal(listBody.photos.length, 3);
  assert.equal(listBody.photos.every((item) => item.kind === "video"), true);

  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.match(payload.subject, /Guest Video/);
  assert.match(payload.text, /Type: Video/);
  assert.match(payload.html, /Remove this video/);
  assert.equal(payload.attachments, undefined);
});

await check("defaults missing kind to photo for older gallery records", async () => {
  const bucket = createBucket();
  const id = "legacyphoto1";
  await bucket.put(`photos/${id}.jpg`, JPEG, {
    httpMetadata: { contentType: "image/jpeg" },
    customMetadata: { id, contentType: "image/jpeg" },
  });
  await bucket.put(`meta/${id}.json`, JSON.stringify({
    id,
    ext: "jpg",
    contentType: "image/jpeg",
    guestName: "Ada Guest",
    caption: "",
    uploadedAt: "2026-12-01T12:00:00.000Z",
  }));
  await bucket.put("_index/0000000000000001-" + id, id);
  const env = envWith(bucket);
  const listed = await handlePhotos(new Request("https://seaclusion.house/api/photos"), env);
  const body = await listed.json();
  assert.equal(body.photos.length, 1);
  assert.equal(body.photos[0].kind, "photo");
  assert.equal(body.photos[0].contentType, "image/jpeg");
});

await check("rejects videos posted to the photo endpoint and unknown video bytes", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const photoEndpoint = await uploadForm({
    photo: new File([MP4], "clip.mp4", { type: "video/mp4" }),
    company: "",
  }, { ip: "203.0.113.194", env });
  assert.equal(photoEndpoint.response.status, 415);

  const unknown = await uploadVideo(Buffer.from("not-a-video-file"), {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.195",
    env,
  });
  assert.equal(unknown.response.status, 415);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal(fetchCalls.length, 0);
});

await check("serves video bytes with HTTP Range support for Safari playback", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const uploaded = await uploadVideo(MP4, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.197",
    env,
  });
  const id = uploaded.json.photo.id;

  const partial = await handlePhotos(new Request(`https://seaclusion.house/api/photos/image/${id}`, {
    headers: { range: "bytes=4-7" },
  }), env);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-type"), "video/mp4");
  assert.equal(partial.headers.get("content-range"), `bytes 4-7/${MP4.length}`);
  assert.equal(partial.headers.get("accept-ranges"), "bytes");
  assert.equal(partial.headers.get("content-length"), "4");
  assert.equal(partial.headers.get("content-disposition"), "inline");
  const slice = Buffer.from(await partial.arrayBuffer());
  assert.equal(slice.toString(), "ftyp");

  const suffix = await handlePhotos(new Request(`https://seaclusion.house/api/photos/image/${id}`, {
    headers: { range: "bytes=-4" },
  }), env);
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-length"), "4");

  const invalid = await handlePhotos(new Request(`https://seaclusion.house/api/photos/image/${id}`, {
    headers: { range: "bytes=400-500" },
  }), env);
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), `bytes */${MP4.length}`);

  const multi = await handlePhotos(new Request(`https://seaclusion.house/api/photos/image/${id}`, {
    headers: { range: "bytes=0-1,2-3" },
  }), env);
  assert.equal(multi.status, 416);
  assert.equal(multi.headers.get("content-range"), `bytes */${MP4.length}`);
});

function isoBox(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "latin1");
  body.copy(out, 8);
  return out;
}

function mp4WithGps() {
  const ftyp = Buffer.from(MP4);
  const xyz = isoBox("\u00a9xyz", Buffer.from("+30.3719-086.3436/"));
  const loci = isoBox("loci", Buffer.from("GPS-loci-bytes"));
  const udta = isoBox("udta", Buffer.concat([xyz, loci]));
  const meta = isoBox("meta", Buffer.concat([Buffer.alloc(4), isoBox("\u00a9xyz", Buffer.from("GPSLatitude-fake"))]));
  const moov = isoBox("moov", Buffer.concat([udta, meta]));
  const mdat = isoBox("mdat", Buffer.from("fake-media"));
  return Buffer.concat([ftyp, moov, mdat]);
}

await check("scrubs MP4 and MOV GPS boxes in place without changing file length", async () => {
  const raw = mp4WithGps();
  assert.equal(raw.includes(Buffer.from("+30.3719-086.3436/")), true);
  assert.equal(raw.includes(Buffer.from("GPS-loci-bytes")), true);
  const clean = Buffer.from(stripVideoMetadata(raw));
  assert.equal(clean.length, raw.length);
  assert.equal(clean.includes(Buffer.from("+30.3719-086.3436/")), false);
  assert.equal(clean.includes(Buffer.from("GPS-loci-bytes")), false);
  assert.equal(clean.includes(Buffer.from("GPSLatitude-fake")), false);
  assert.equal(clean.subarray(4, 8).toString(), "ftyp");
  assert.equal(clean.includes(Buffer.from("free")), true);

  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const uploaded = await uploadVideo(raw, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.198",
    env,
  });
  assert.equal(uploaded.response.status, 200);
  const stored = Buffer.from(env.GUEST_PHOTOS.store.get(`photos/${uploaded.json.photo.id}.mp4`).bytes);
  assert.equal(stored.length, raw.length);
  assert.equal(stored.includes(Buffer.from("+30.3719-086.3436/")), false);
  assert.equal(stored.includes(Buffer.from("GPSLatitude-fake")), false);
});

await check("rejects JSON video uploads and unknown ftyp brands", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const jsonVideo = await uploadJson({
    type: "video/webm",
    content: WEBM.toString("base64"),
    company: "",
  }, { ip: "203.0.113.199", env });
  assert.equal(jsonVideo.response.status, 415);

  const badBrand = Buffer.from(MP4);
  badBrand.write("xxxx", 8, 4, "ascii");
  badBrand.write("yyyy", 16, 4, "ascii");
  badBrand.write("zzzz", 20, 4, "ascii");
  const rejected = await uploadVideo(badBrand, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.200",
    env,
  });
  assert.equal(rejected.response.status, 415);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal(fetchCalls.length, 0);
});

await check("enforces the daily video upload cap", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const bucket = createBucket();
  const day = new Date().toISOString().slice(0, 10);
  await bucket.put(`_meta/daily-${day}.json`, JSON.stringify({ count: 15, videoCount: 15, day }));
  const env = envWith(bucket);
  const blocked = await uploadVideo(MP4, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.201",
    env,
  });
  assert.equal(blocked.response.status, 429);
  assert.match(blocked.json.error, /videos today/i);
  assert.equal(fetchCalls.length, 0);
});

await check("serves Range requests with head plus a single ranged get", async () => {
  installFetch(async () => okResend());
  const bucket = createBucket();
  const env = envWith(bucket);
  const uploaded = await uploadVideo(MP4, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.202",
    env,
  });
  const id = uploaded.json.photo.id;
  bucket.calls.get = 0;
  bucket.calls.head = 0;
  const partial = await handlePhotos(new Request(`https://seaclusion.house/api/photos/image/${id}`, {
    headers: { range: "bytes=4-7" },
  }), env);
  assert.equal(partial.status, 206);
  assert.equal(bucket.calls.head >= 1, true);
  assert.equal(bucket.calls.get, 2);
});

function mp4OfSize(total) {
  const ftyp = Buffer.from(MP4);
  const xyz = isoBox("\u00a9xyz", Buffer.from("+30.3719-086.3436/"));
  const loci = isoBox("loci", Buffer.from("GPS-loci-bytes"));
  const udta = isoBox("udta", Buffer.concat([xyz, loci]));
  const moov = isoBox("moov", udta);
  const payloadLen = total - ftyp.length - moov.length - 8;
  const mdat = Buffer.alloc(8 + payloadLen, 0x11);
  mdat.writeUInt32BE(mdat.length, 0);
  mdat.write("mdat", 4, 4, "ascii");
  return Buffer.concat([ftyp, moov, mdat]);
}

await check("streams a 50 MB MP4, scrubs GPS, deletes staging, and keeps ranged IO small", async () => {
  installFetch(async () => okResend());
  const bucket = createBucket();
  const env = envWith(bucket);
  const raw = mp4OfSize(52_428_800);
  assert.equal(raw.length, 52_428_800);
  assert.equal(raw.includes(Buffer.from("+30.3719-086.3436/")), true);
  bucket.calls.rangeMax = 0;
  bucket.calls.partMax = 0;
  bucket.calls.fullMediaGets = 0;
  const uploaded = await uploadVideo(raw, {
    guestName: "The Smith Family",
    caption: "Gulf sunset",
    company: "",
    contentType: "video/mp4",
    omitLength: true,
    ip: "203.0.113.210",
    env,
  });
  assert.equal(uploaded.response.status, 200);
  assert.equal(uploaded.json.photo.kind, "video");
  const stored = Buffer.from(bucket.store.get(`photos/${uploaded.json.photo.id}.mp4`).bytes);
  assert.equal(stored.length, raw.length);
  assert.equal(stored.includes(Buffer.from("+30.3719-086.3436/")), false);
  assert.equal(stored.includes(Buffer.from("GPS-loci-bytes")), false);
  assert.equal(stored.includes(Buffer.from("free")), true);
  assert.equal(stored.subarray(stored.length - 4).equals(Buffer.from([0x11, 0x11, 0x11, 0x11])), true);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal(bucket.calls.fullMediaGets, 0);
  assert.equal(bucket.calls.rangeMax <= 10 * 1024 * 1024, true);
  assert.equal(bucket.calls.partMax <= 5 * 1024 * 1024, true);
  const daily = JSON.parse(new TextDecoder().decode(
    bucket.store.get(`_meta/daily-${new Date().toISOString().slice(0, 10)}.json`).bytes,
  ));
  assert.equal(daily.videoBytes, 52_428_800);
});

await check("rejects videos over 50 MB with and without Content-Length and cleans staging", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const labeled = await uploadVideo(MP4, {
    company: "",
    contentType: "video/mp4",
    contentLength: 52_428_801,
    ip: "203.0.113.211",
    env,
  });
  assert.equal(labeled.response.status, 413);
  assert.match(labeled.json.error, /too large/i);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);

  const huge = mp4OfSize(52_428_801);
  const streamed = await uploadVideo(huge, {
    company: "",
    contentType: "video/mp4",
    omitLength: true,
    ip: "203.0.113.212",
    env,
  });
  assert.equal(streamed.response.status, 413);
  assert.match(streamed.json.error, /too large/i);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);
  assert.equal(fetchCalls.length, 0);
});

await check("rejects invalid video magic bytes and deletes staging", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const rejected = await uploadVideo(Buffer.alloc(80_000, 0x22), {
    company: "",
    contentType: "video/mp4",
    omitLength: true,
    ip: "203.0.113.213",
    env,
  });
  assert.equal(rejected.response.status, 415);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal(fetchCalls.length, 0);
});

await check("enforces the daily video byte budget", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const bucket = createBucket();
  const day = new Date().toISOString().slice(0, 10);
  await bucket.put(`_meta/daily-${day}.json`, JSON.stringify({
    count: 1,
    videoCount: 1,
    videoBytes: 300 * 1024 * 1024 - 10,
    day,
  }));
  const env = envWith(bucket);
  const blocked = await uploadVideo(MP4, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.214",
    env,
  });
  assert.equal(blocked.response.status, 429);
  assert.match(blocked.json.error, /videos today/i);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal(fetchCalls.length, 0);
});

function isoFreeBox() {
  const box = Buffer.alloc(8);
  box.writeUInt32BE(8, 0);
  box.write("free", 4, 4, "ascii");
  return box;
}

function mp4WithTinyBoxes(count) {
  return Buffer.concat([Buffer.from(MP4), ...Array.from({ length: count }, () => isoFreeBox())]);
}

function encodeEbmlSize(value, length = 0) {
  if (!length) {
    for (let sizeLen = 1; sizeLen <= 8; sizeLen += 1) {
      if (value <= 2 ** (7 * sizeLen) - 2) {
        length = sizeLen;
        break;
      }
    }
  }
  const out = Buffer.alloc(length);
  let remaining = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  out[0] |= 1 << (8 - length);
  return out;
}

function webmElement(idBytes, payload, unknown = false) {
  const id = Buffer.from(idBytes);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const size = unknown ? Buffer.from([0xff]) : encodeEbmlSize(body.length);
  return Buffer.concat([id, size, body]);
}

function webmWithElements(count) {
  const voids = Buffer.concat(Array.from({ length: count }, () => Buffer.from([0xec, 0x80])));
  return Buffer.concat([Buffer.from(WEBM), webmElement([0x18, 0x53, 0x80, 0x67], voids)]);
}

function webmUnknownSegmentWithGps() {
  const title = webmElement([0x7b, 0xa9], Buffer.from("GPSLatitude-fake"));
  const mux = webmElement([0x4d, 0x80], Buffer.from("Lavf-gps-mux"));
  const info = webmElement([0x15, 0x49, 0xa9, 0x66], Buffer.concat([title, mux]));
  const tags = webmElement([0x12, 0x54, 0xc3, 0x67], Buffer.from("GPS-tags-bytes"));
  const cluster = webmElement([0x1f, 0x43, 0xb6, 0x75], Buffer.from("cluster-media-bytes"));
  const segment = webmElement([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, tags, cluster]), true);
  return Buffer.concat([Buffer.from(WEBM), segment]);
}

function webmUnknownClusterThenTags() {
  const cluster = webmElement([0x1f, 0x43, 0xb6, 0x75], Buffer.from("cluster-media-bytes"), true);
  const tags = webmElement([0x12, 0x54, 0xc3, 0x67], Buffer.from("GPS-tags-bytes"));
  const segment = webmElement([0x18, 0x53, 0x80, 0x67], Buffer.concat([cluster, tags]), true);
  return Buffer.concat([Buffer.from(WEBM), segment]);
}

await check("rejects MP4 and WebM files that exceed the metadata walk cap", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const manyBoxes = await uploadVideo(mp4WithTinyBoxes(1001), {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.216",
    env,
  });
  assert.equal(manyBoxes.response.status, 400);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);

  const manyElements = await uploadVideo(webmWithElements(1001), {
    company: "",
    contentType: "video/webm",
    ip: "203.0.113.217",
    env,
  });
  assert.equal(manyElements.response.status, 400);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);
  assert.equal(fetchCalls.length, 0);
});

await check("uploads WebM with unknown Segment size and scrubs metadata", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const raw = webmUnknownSegmentWithGps();
  assert.equal(raw.includes(Buffer.from("GPSLatitude-fake")), true);
  assert.equal(raw.includes(Buffer.from("GPS-tags-bytes")), true);
  const uploaded = await uploadVideo(raw, {
    company: "",
    contentType: "video/webm",
    ip: "203.0.113.218",
    env,
  });
  assert.equal(uploaded.response.status, 200);
  assert.equal(uploaded.json.photo.contentType, "video/webm");
  const stored = Buffer.from(env.GUEST_PHOTOS.store.get(`photos/${uploaded.json.photo.id}.webm`).bytes);
  assert.equal(stored.length, raw.length);
  assert.equal(stored.includes(Buffer.from("GPSLatitude-fake")), false);
  assert.equal(stored.includes(Buffer.from("Lavf-gps-mux")), false);
  assert.equal(stored.includes(Buffer.from("GPS-tags-bytes")), false);
  assert.equal(stored.includes(Buffer.from("cluster-media-bytes")), true);
  assert.equal(stored[0], 0x1a);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
});

await check("rejects WebM with an unknown-size Cluster followed by Tags", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const rejected = await uploadVideo(webmUnknownClusterThenTags(), {
    company: "",
    contentType: "video/webm",
    ip: "203.0.113.219",
    env,
  });
  assert.equal(rejected.response.status, 400);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("_staging/")), false);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("photos/")), false);
  assert.equal([...env.GUEST_PHOTOS.store.keys()].some((key) => key.startsWith("meta/")), false);
  assert.equal(fetchCalls.length, 0);
});

await check("rolls back a streamed video if the notice email fails", async () => {
  installFetch(async () => new Response(JSON.stringify({ name: "application_error" }), { status: 502 }));
  const bucket = createBucket();
  const env = envWith(bucket);
  const failed = await uploadVideo(MP4, {
    company: "",
    contentType: "video/mp4",
    ip: "203.0.113.215",
    env,
  });
  assert.equal(failed.response.status, 502);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("photos/")), false);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("meta/")), false);
  assert.equal([...bucket.store.keys()].some((key) => key.startsWith("_staging/")), false);
});

if (process.exitCode) {
  console.error("photos tests failed");
} else {
  console.log(`passed ${passed}`);
}
