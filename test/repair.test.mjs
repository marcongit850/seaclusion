import assert from "node:assert/strict";
import {
  formatCentralTime,
  handleRepair,
  repairEmailHtml,
  repairEmailText,
  repairSubject,
} from "../src/repair.js";
import worker from "../src/worker.js";
import { CONTENT_SECURITY_POLICY } from "../src/security.js";

const INBOX = "inbox@example.com";
const API_KEY = "re_test_secret";
const RESEND_URL = "https://api.resend.com/emails";
const JPEG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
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

async function post(body, {
  ip = "203.0.113.110",
  env = { CONTACT_EMAIL: INBOX, RESEND_API_KEY: API_KEY },
  headers,
  raw,
  method = "POST",
} = {}) {
  const request = new Request("https://seaclusion.example/api/repair", {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "cf-connecting-ip": ip,
      ...(headers || {}),
    },
    body: method === "GET" ? undefined : (raw ?? JSON.stringify(body)),
  });
  const response = await handleRepair(request, env);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { response, text, json };
}

function okResend() {
  return new Response(JSON.stringify({ id: "email_repair_1" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const valid = {
  name: "Ada Guest",
  room: "Bedroom 4",
  issue: "The balcony door will not latch.\nThe handle feels loose.",
  contact: "ada@example.com",
  company: "",
  photos: [{ type: "image/jpeg", content: JPEG }],
};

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

await check("sends a polished repair email with a photo attached", async () => {
  installFetch(async () => okResend());
  const { response, json, text } = await post(valid, { ip: "203.0.113.111" });
  assert.equal(response.status, 200);
  assert.equal(json.ok, true);
  assert.equal(text.includes(INBOX), false);
  assert.equal(text.includes(API_KEY), false);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, RESEND_URL);
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.deepEqual(payload.to, [INBOX]);
  assert.equal(payload.reply_to, "ada@example.com");
  assert.equal(payload.subject, "SeaClusion Repair Request: Bedroom 4 (Reported by Ada Guest)");
  assert.match(payload.text, /SeaClusion Beach Home/);
  assert.match(payload.text, /Guest Repair Request/);
  assert.match(payload.text, /Room \/ Area: Bedroom 4/);
  assert.match(payload.text, /Guest Name: Ada Guest/);
  assert.match(payload.text, /Guest Contact: ada@example.com/);
  assert.match(payload.text, /Submitted: /);
  assert.match(payload.text, /Photos: 1 photo attached/);
  assert.match(payload.text, /Issue Details/);
  assert.match(payload.text, /The balcony door will not latch\.\nThe handle feels loose\./);
  assert.match(payload.html, /SeaClusion Beach Home/);
  assert.match(payload.html, /Guest Repair Request/);
  assert.match(payload.html, /Room \/ Area/);
  assert.match(payload.html, /Issue Details/);
  assert.match(payload.html, /The balcony door will not latch\.<br>The handle feels loose\./);
  assert.equal(payload.html.includes("—"), false);
  assert.equal(payload.html.includes("–"), false);
  assert.equal(payload.text.includes("—"), false);
  assert.equal(payload.text.includes("–"), false);
  assert.equal(payload.subject.includes("—"), false);
  assert.equal(payload.attachments.length, 1);
  assert.equal(payload.attachments[0].filename, "repair-photo-1.jpg");
  assert.equal(payload.attachments[0].content, JPEG);
  assert.equal(payload.text.includes(API_KEY), false);
  assert.equal(fetchCalls[0].init.headers.authorization, `Bearer ${API_KEY}`);
});

await check("omits reply_to when follow-up is a phone number and labels missing contact", async () => {
  installFetch(async () => okResend());
  await post({ ...valid, contact: "(850) 555-0100", photos: [] }, { ip: "203.0.113.112" });
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.equal(payload.reply_to, undefined);
  assert.match(payload.text, /Guest Contact: \(850\) 555-0100/);
  assert.match(payload.text, /Photos: None/);
  assert.equal(payload.attachments, undefined);

  await post({ ...valid, contact: "", photos: [] }, { ip: "203.0.113.113" });
  const second = JSON.parse(fetchCalls[1].init.body);
  assert.match(second.text, /Guest Contact: Not provided/);
});

await check("escapes HTML in the repair email", async () => {
  installFetch(async () => okResend());
  await post({
    ...valid,
    name: "Ada <script>",
    room: "Kitchen & deck",
    issue: "Leak <b>now</b>",
    photos: [],
  }, { ip: "203.0.113.114" });
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.equal(payload.html.includes("<script>"), false);
  assert.match(payload.html, /Ada &lt;script&gt;/);
  assert.match(payload.html, /Kitchen &amp; deck/);
  assert.match(payload.html, /Leak &lt;b&gt;now&lt;\/b&gt;/);
});

await check("accepts a PNG photo and names attachments in order", async () => {
  installFetch(async () => okResend());
  await post({
    ...valid,
    photos: [
      { type: "image/jpeg", content: JPEG },
      { type: "image/png", content: PNG },
    ],
  }, { ip: "203.0.113.115" });
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.deepEqual(payload.attachments.map((item) => item.filename), [
    "repair-photo-1.jpg",
    "repair-photo-2.png",
  ]);
  assert.match(payload.text, /Photos: 2 photos attached/);
});

await check("rejects a repair request with no issue", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const { response, json } = await post({ ...valid, issue: "  " }, { ip: "203.0.113.116" });
  assert.equal(response.status, 400);
  assert.match(json.error, /issue/i);
  assert.equal(fetchCalls.length, 0);
});

await check("rejects more than 4 photos", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const photos = Array.from({ length: 5 }, () => ({ type: "image/jpeg", content: JPEG }));
  const { response, json } = await post({ ...valid, photos }, { ip: "203.0.113.117" });
  assert.equal(response.status, 400);
  assert.match(json.error, /4 photos/i);
  assert.equal(fetchCalls.length, 0);
});

await check("rejects a non-image attachment", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const { response, json } = await post({
    ...valid,
    photos: [{ type: "application/pdf", content: JPEG }],
  }, { ip: "203.0.113.118" });
  assert.equal(response.status, 400);
  assert.match(json.error, /JPEG, PNG, or WebP/i);
  assert.equal(fetchCalls.length, 0);
});

await check("rejects bytes that are not a real image", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const { response, json } = await post({
    ...valid,
    photos: [{ type: "image/jpeg", content: Buffer.from("not-an-image").toString("base64") }],
  }, { ip: "203.0.113.119" });
  assert.equal(response.status, 400);
  assert.equal(fetchCalls.length, 0);
  assert.equal(Boolean(json.error), true);
});

await check("rejects a filled honeypot", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const { response } = await post({ ...valid, company: "not-a-person" }, { ip: "203.0.113.120" });
  assert.equal(response.status, 400);
  assert.equal(fetchCalls.length, 0);
});

await check("returns 503 when secrets are missing", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const { response, json, text } = await post(valid, { ip: "203.0.113.121", env: {} });
  assert.equal(response.status, 503);
  assert.match(json.error, /not available/i);
  assert.equal(text.includes("@"), false);
  assert.equal(fetchCalls.length, 0);
});

await check("rejects GET and oversized bodies", async () => {
  installFetch(async () => { throw new Error("should not send"); });
  const get = await post(valid, { ip: "203.0.113.122", method: "GET" });
  assert.equal(get.response.status, 405);
  const huge = await post(valid, {
    ip: "203.0.113.123",
    headers: { "content-length": "9000000" },
  });
  assert.equal(huge.response.status, 413);
  assert.equal(fetchCalls.length, 0);
});

await check("rate limits repeated repair posts from one address", async () => {
  installFetch(async () => okResend());
  const ip = "203.0.113.124";
  for (let i = 0; i < 5; i += 1) {
    const { response } = await post({ ...valid, photos: [] }, { ip });
    assert.equal(response.status, 200);
  }
  const blocked = await post({ ...valid, photos: [] }, { ip });
  assert.equal(blocked.response.status, 429);
});

await check("formats the submitted time in Central Time", () => {
  const stamp = formatCentralTime(new Date("2026-12-21T23:22:00Z"));
  assert.match(stamp, /December 21, 2026/);
  assert.match(stamp, /5:22/);
  assert.match(stamp, /C[SD]T/);
  const fields = {
    name: "Ada Guest",
    room: "Bedroom 4",
    contact: "",
    issue: "Loose handle",
    submitted: stamp,
    photos: [],
  };
  assert.equal(repairSubject(fields), "SeaClusion Repair Request: Bedroom 4 (Reported by Ada Guest)");
  assert.equal(repairEmailText(fields).includes("—"), false);
  assert.equal(repairEmailHtml(fields).includes("–"), false);
});

await check("html fallback confirmation mentions management", async () => {
  installFetch(async () => okResend());
  const request = new Request("https://seaclusion.example/api/repair", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/html",
      "cf-connecting-ip": "203.0.113.126",
    },
    body: new URLSearchParams({
      name: valid.name,
      room: valid.room,
      issue: valid.issue,
      contact: valid.contact,
      company: "",
    }).toString(),
  });
  const response = await handleRepair(request, { CONTACT_EMAIL: INBOX, RESEND_API_KEY: API_KEY });
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.match(text, /Thank you\. Management has your note\./);
  assert.equal(/\bowner\b/i.test(text), false);
  assert.equal(text.includes("—"), false);
  assert.equal(text.includes("–"), false);
});

await check("worker handles /api/repair and keeps security headers", async () => {
  installFetch(async () => okResend());
  const sent = await worker.fetch(new Request("https://seaclusion.house/api/repair/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "cf-connecting-ip": "203.0.113.125",
    },
    body: JSON.stringify({ ...valid, photos: [] }),
  }), { CONTACT_EMAIL: INBOX, RESEND_API_KEY: API_KEY });
  assert.equal(sent.status, 200);
  assert.equal(sent.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
  assert.match(CONTENT_SECURITY_POLICY, /img-src 'self' blob:/);
  assert.equal(sent.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
});

if (process.exitCode) {
  console.error("repair tests failed");
} else {
  console.log(`passed ${passed}`);
}
