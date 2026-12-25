import assert from "node:assert/strict";
import {
  handlePhotos,
  signPhotoDelete,
  validPhotoId,
  verifyPhotoDelete,
} from "../src/photos.js";
import worker from "../src/worker.js";
import { CONTENT_SECURITY_POLICY } from "../src/security.js";

const INBOX = "inbox@example.com";
const API_KEY = "re_test_secret";
const ADMIN_SECRET = "photos-admin-test-secret";
const RESEND_URL = "https://api.resend.com/emails";
const JPEG_B64 = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const JPEG = Buffer.from(JPEG_B64, "base64");
const PNG = Buffer.from(PNG_B64, "base64");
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

  return {
    store,
    async put(key, value, options = {}) {
      store.set(key, {
        bytes: toBytes(value),
        customMetadata: { ...(options.customMetadata || {}) },
        httpMetadata: { ...(options.httpMetadata || {}) },
        uploaded: new Date(),
      });
    },
    async get(key) {
      const item = store.get(key);
      return item ? wrap(key, item) : null;
    },
    async head(key) {
      const item = store.get(key);
      return item ? wrap(key, item) : null;
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "", cursor, include } = {}) {
      const objects = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, item]) => {
          const object = {
            key,
            size: item.bytes.length,
            uploaded: item.uploaded,
          };
          if (!include || include.includes("customMetadata")) object.customMetadata = item.customMetadata;
          if (!include || include.includes("httpMetadata")) object.httpMetadata = item.httpMetadata;
          return object;
        });
      return { objects, truncated: false, cursor };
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
} = {}) {
  const request = new Request("https://seaclusion.house/api/photos", {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "cf-connecting-ip": ip,
    },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  const response = await handlePhotos(request, env);
  const parsed = await parseJson(response);
  return { response, ...parsed };
}

async function uploadForm(fields, {
  ip = "203.0.113.141",
  env,
} = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const request = new Request("https://seaclusion.house/api/photos", {
    method: "POST",
    headers: {
      accept: "application/json",
      "cf-connecting-ip": ip,
    },
    body: form,
  });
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
  assert.equal(listBody.photos.length, 2);
  assert.equal(listBody.photos[0].id, second.json.photo.id);
  assert.equal(listBody.photos[1].id, first.json.photo.id);

  const image = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/image/${first.json.photo.id}`),
    env,
  );
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.match(image.headers.get("cache-control"), /max-age=31536000/);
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
  assert.match(payload.html, /Remove this photo/);
  assert.match(payload.html, /The Smith Family/);
  assert.equal(payload.attachments.length, 1);
  assert.equal(payload.html.includes(INBOX), false);
  assert.equal(payload.html.includes("—"), false);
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

await check("rejects non-image bytes, oversized photos, and a filled honeypot", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const env = envWith(createBucket());
  const fake = await uploadJson({
    type: "image/jpeg",
    content: Buffer.from("not-an-image").toString("base64"),
    company: "",
  }, { ip: "203.0.113.145", env });
  assert.equal(fake.response.status, 400);
  assert.match(fake.json.error, /JPEG, PNG, or WebP/i);

  const huge = Buffer.alloc(10_000_001, 0xff);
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
  assert.equal(fetchCalls.length, 0);
  assert.equal(env.GUEST_PHOTOS.store.size, 0);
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
  const sig = await signPhotoDelete(env, id);
  assert.equal(await verifyPhotoDelete(env, id, sig), true);
  assert.equal(await verifyPhotoDelete(env, id, "0".repeat(64)), false);

  const confirm = await handlePhotos(
    new Request(`https://seaclusion.house/api/photos/remove?id=${id}&sig=${sig}`),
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
    new Request(`https://seaclusion.house/api/photos/remove?id=${id}&sig=${"a".repeat(64)}`),
    env,
  );
  assert.equal(bad.status, 403);
  assert.equal(bucket.store.has(`photos/${id}.jpg`), true);

  const removed = await handlePhotos(new Request("https://seaclusion.house/api/photos/remove", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id, sig }).toString(),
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
  const derived = await signPhotoDelete(env, id);
  const dedicated = await signPhotoDelete({ ...env, PHOTOS_ADMIN_SECRET: ADMIN_SECRET }, id);
  assert.equal(derived.length, 64);
  assert.notEqual(derived, dedicated);
  assert.equal(await verifyPhotoDelete(env, id, derived), true);
});

await check("rate limits repeated photo uploads from one address", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const ip = "203.0.113.149";
  for (let i = 0; i < 20; i += 1) {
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

await check("worker handles /api/photos and keeps security headers", async () => {
  installFetch(async () => okResend());
  const env = envWith(createBucket());
  const listed = await worker.fetch(new Request("https://seaclusion.house/api/photos/"), env);
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
  assert.match(CONTENT_SECURITY_POLICY, /img-src 'self' blob: data:/);
  assert.equal(listed.headers.get("permissions-policy"), "camera=(self), microphone=(), geolocation=()");
  const body = await listed.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.photos, []);
});

if (process.exitCode) {
  console.error("photos tests failed");
} else {
  console.log(`passed ${passed}`);
}
