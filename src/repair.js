// POST /api/repair
//
// Guest repair reports from /repair. Uses the same Resend secrets and sender
// fallback as POST /api/contact:
//   RESEND_API_KEY, CONTACT_EMAIL, SUBSCRIBE_FROM, FROM

import { fromAddress } from "./contact.js";

const MAX_BODY = 12_000_000;
const MAX_ISSUES = 10;
const MAX_PHOTOS_PER_ISSUE = 4;
const MAX_PHOTOS_TOTAL = 10;
const MAX_PHOTO_BYTES = 1_500_000;
const MAX_TOTAL_PHOTO_BYTES = 8_000_000;
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 5;
const RESEND_URL = "https://api.resend.com/emails";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const recentHits = new Map();

const ALLOWED_TYPES = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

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

function html(body, status) {
  const heading = body.ok ? "Repair request sent" : "Repair request not sent";
  const text = body.ok
    ? "Thank you. Management has your note."
    : body.error || "Could not send that repair request. Please try again.";
  const page = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(heading)} | Seaclusion</title>
  <meta name="robots" content="noindex, nofollow">
  <link rel="icon" href="/favicon.ico" sizes="any">
</head>
<body>
  <main>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(text)}</p>
    <p><a href="/repair/">Back to the repair form</a></p>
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

function resendFailure(status, result) {
  const name = result && typeof result.name === "string" ? result.name : "";
  const quota = name === "daily_quota_exceeded" || name === "monthly_quota_exceeded";
  const rateLimitedByResend = status === 429 || name === "rate_limit_exceeded" || quota;

  if (rateLimitedByResend) {
    return {
      status: 429,
      error: quota ? "Please try again later." : "Please wait a minute and try again.",
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    name === "missing_api_key" ||
    name === "restricted_api_key" ||
    name === "suspended_api_key"
  ) {
    return { status: 503, error: "The form is not available right now." };
  }

  if (
    status === 400 ||
    status === 422 ||
    name === "validation_error" ||
    name === "invalid_parameter" ||
    name === "missing_required_field"
  ) {
    return {
      status: 400,
      error: "Could not send that repair request. Please check the form and try again.",
    };
  }

  return { status: 502, error: "Could not send that repair request. Please try again." };
}

export function formatCentralTime(date = new Date()) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function photoSummary(count) {
  if (!count) return "None";
  if (count === 1) return "1 photo attached";
  return `${count} photos attached`;
}

function contactLabel(contact) {
  return contact || "Not provided";
}

function issueHtml(issue) {
  return escapeHtml(issue).replace(/\n/g, "<br>");
}

function issueList(fields) {
  if (Array.isArray(fields.issues) && fields.issues.length) return fields.issues;
  return [{
    room: fields.room || "",
    issue: fields.issue || "",
    photos: fields.photos || [],
  }];
}

function allPhotos(fields) {
  return issueList(fields).flatMap((item) => item.photos || []);
}

function roomsSummary(issues) {
  const rooms = issues.map((item) => item.room).filter(Boolean);
  const countLabel = issues.length === 1 ? "1 issue" : `${issues.length} issues`;
  return rooms.length ? `${countLabel}: ${rooms.join(", ")}` : countLabel;
}

function roomsForSubject(rooms) {
  if (rooms.length <= 2) return rooms.join(", ");
  return `${rooms.slice(0, 2).join(", ")}, and ${rooms.length - 2} more`;
}

function photoFilenames(photos) {
  if (!photos || !photos.length) return "None";
  return photos.map((photo) => photo.filename).join(", ");
}

export function repairSubject(fields) {
  const issues = issueList(fields);
  if (issues.length === 1) {
    return `SeaClusion Repair Request: ${issues[0].room} (Reported by ${fields.name})`;
  }
  const rooms = issues.map((item) => item.room);
  return `SeaClusion Repair Request: ${issues.length} Rooms (${roomsForSubject(rooms)}) (Reported by ${fields.name})`;
}

export function repairEmailText(fields) {
  const issues = issueList(fields);
  const lines = [
    "SeaClusion Beach Home",
    "Guest Repair Request",
    "",
    `Guest Name: ${fields.name}`,
    `Guest Contact: ${contactLabel(fields.contact)}`,
    `Submitted: ${fields.submitted}`,
    `Rooms / Issues: ${roomsSummary(issues)}`,
    `Photos Attached: ${photoSummary(allPhotos(fields).length)}`,
  ];
  issues.forEach((item, index) => {
    lines.push(
      "",
      `Issue ${index + 1}: ${item.room}`,
      item.issue,
      `Photos: ${photoFilenames(item.photos)}`,
    );
  });
  return lines.join("\n");
}

export function repairEmailHtml(fields) {
  const issues = issueList(fields);
  const rows = [
    ["Guest Name", fields.name],
    ["Guest Contact", contactLabel(fields.contact)],
    ["Submitted", fields.submitted],
    ["Rooms / Issues", roomsSummary(issues)],
    ["Photos Attached", photoSummary(allPhotos(fields).length)],
  ]
    .map(
      ([label, value]) => `<tr>
        <td style="padding:10px 12px;border-bottom:1px solid #e4d9c9;width:38%;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.4;color:#4d6166;vertical-align:top;">${escapeHtml(label)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e4d9c9;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.4;color:#17262a;vertical-align:top;">${escapeHtml(value)}</td>
      </tr>`,
    )
    .join("");

  const sections = issues
    .map((item, index) => {
      const photos = photoFilenames(item.photos);
      return `<tr>
            <td style="padding:20px 28px 8px;">
              <p style="margin:0 0 10px;font-family:Arial,Helvetica,sans-serif;font-size:13px;letter-spacing:0.08em;text-transform:uppercase;color:#1c6d76;">Issue ${index + 1}: ${escapeHtml(item.room)}</p>
              <p style="margin:0 0 10px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.55;color:#17262a;">${issueHtml(item.issue)}</p>
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:#4d6166;">Photos: ${escapeHtml(photos)}</p>
            </td>
          </tr>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(repairSubject(fields))}</title>
</head>
<body style="margin:0;padding:0;background:#f3eee6;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3eee6;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;background:#fffcf8;border:1px solid #e4d9c9;">
          <tr>
            <td style="padding:28px 28px 20px;background:#0e4c56;">
              <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:#f7f3ec;">SeaClusion Beach Home</p>
              <p style="margin:8px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;letter-spacing:0.08em;text-transform:uppercase;color:#f3eee6;">Guest Repair Request</p>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 28px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e4d9c9;background:#fbf8f3;">
                ${rows}
              </table>
            </td>
          </tr>
          ${sections}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function roomSlug(room) {
  const slug = String(room || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "area";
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
    return { content: cleaned, bytes };
  } catch {
    return null;
  }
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

function normalizePhotoInput(photo) {
  if (typeof photo === "string") return { type: "", content: photo };
  if (!photo || typeof photo !== "object" || Array.isArray(photo)) return null;
  return {
    type: singleLine(photo.type || photo.mime || photo.contentType || "").toLowerCase(),
    content: photo.content || photo.data || "",
  };
}

function parsePhotos(rawPhotos, { issueNumber, room, totals }) {
  if (rawPhotos == null || rawPhotos === "") return { photos: [] };
  if (!Array.isArray(rawPhotos)) {
    return { error: "Please attach photos as image files." };
  }
  if (rawPhotos.length > MAX_PHOTOS_PER_ISSUE) {
    return { error: "Please attach up to 4 photos for each issue." };
  }
  if (totals.count + rawPhotos.length > MAX_PHOTOS_TOTAL) {
    return { error: "Please attach up to 10 photos in one request." };
  }

  const photos = [];
  const slug = roomSlug(room);
  for (let index = 0; index < rawPhotos.length; index += 1) {
    const input = normalizePhotoInput(rawPhotos[index]);
    if (!input) return { error: "Please attach photos as image files." };

    let content = String(input.content || "");
    const dataUrl = content.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i);
    if (dataUrl) {
      if (!input.type) input.type = dataUrl[1].toLowerCase();
      content = dataUrl[2];
    }

    if (input.type && !ALLOWED_TYPES[input.type]) {
      return { error: "Please attach JPEG, PNG, or WebP photos." };
    }

    const decoded = decodeBase64(content);
    if (!decoded) return { error: "One of the photos could not be read. Please try again." };
    if (decoded.bytes.length > MAX_PHOTO_BYTES) {
      return { error: "One of the photos is too large. Please try a smaller photo." };
    }

    const sniffed = sniffImage(decoded.bytes);
    if (!sniffed) return { error: "Please attach JPEG, PNG, or WebP photos." };
    if (input.type && ALLOWED_TYPES[input.type] !== sniffed.ext) {
      return { error: "Please attach JPEG, PNG, or WebP photos." };
    }

    totals.bytes += decoded.bytes.length;
    if (totals.bytes > MAX_TOTAL_PHOTO_BYTES) {
      return { error: "Those photos are too large together. Please send fewer or smaller photos." };
    }

    totals.count += 1;
    photos.push({
      filename: `issue-${issueNumber}-${slug}-photo-${index + 1}.${sniffed.ext}`,
      content: decoded.content,
      contentType: sniffed.mime,
    });
  }
  return { photos };
}

function readIssues(data, isJson) {
  if (Array.isArray(data.issues)) return data.issues;
  return [{
    room: data.room || data.area,
    issue: data.issue ?? data.message,
    photos: isJson ? data.photos : [],
  }];
}

function parseIssues(rawIssues, isJson) {
  if (!Array.isArray(rawIssues) || !rawIssues.length) {
    return { error: "Please add your name, the room or area, and the issue." };
  }
  if (rawIssues.length > MAX_ISSUES) {
    return { error: "Please send up to 10 rooms or issues in one request." };
  }

  const totals = { count: 0, bytes: 0 };
  const issues = [];
  for (let index = 0; index < rawIssues.length; index += 1) {
    const raw = rawIssues[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { error: "Please add a room or area and a description for each issue." };
    }
    const room = singleLine(raw.room || raw.area);
    const issue = String(raw.issue ?? raw.description ?? raw.message ?? "").replace(/\u0000/g, "").trim();
    if (!room || !issue) {
      return { error: "Please add a room or area and a description for each issue." };
    }
    if (room.length > 80) return { error: "That room or area is too long." };
    if (issue.length > 4000) return { error: "That description is too long." };
    const parsed = parsePhotos(isJson ? raw.photos : [], {
      issueNumber: index + 1,
      room,
      totals,
    });
    if (parsed.error) return parsed;
    issues.push({ room, issue, photos: parsed.photos });
  }
  return { issues };
}

export async function handleRepair(request, env = {}) {
  const accept = (request.headers.get("accept") || "").toLowerCase();
  const type = (request.headers.get("content-type") || "").toLowerCase();
  const asJson = type.includes("application/json") || accept.includes("application/json");
  const reply = (body, status) => (asJson ? json(body, status) : html(body, status));

  if (request.method !== "POST") {
    return reply({ ok: false, error: "Use the form to send a repair request." }, 405);
  }

  const lengthHeader = Number(request.headers.get("content-length") || 0);
  if (lengthHeader > MAX_BODY) {
    return reply({ ok: false, error: "That repair request is too large." }, 413);
  }

  const isJson = type.includes("application/json");
  const isForm = type.includes("application/x-www-form-urlencoded");
  if (!isJson && !isForm) {
    return reply({ ok: false, error: "Could not read that repair request." }, 415);
  }

  if (rateLimited(clientIp(request))) {
    return reply({ ok: false, error: "Please wait a minute and try again." }, 429);
  }

  let raw = "";
  try {
    raw = await request.text();
  } catch {
    return reply({ ok: false, error: "Could not read that repair request." }, 400);
  }
  if (!raw.trim()) {
    return reply({ ok: false, error: "Please add your name, the room or area, and the issue." }, 400);
  }
  if (raw.length > MAX_BODY) {
    return reply({ ok: false, error: "That repair request is too large." }, 413);
  }

  let data;
  try {
    if (isJson) {
      data = JSON.parse(raw);
    } else {
      const params = new URLSearchParams(raw);
      data = {};
      for (const key of params.keys()) data[key] = params.get(key);
    }
  } catch {
    return reply({ ok: false, error: "Could not read that repair request." }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return reply({ ok: false, error: "Could not read that repair request." }, 400);
  }

  const honeypot = singleLine(data.company || data.hp_field || data.website);
  if (honeypot) {
    return reply({ ok: false, error: "Could not send that repair request." }, 400);
  }

  const name = singleLine(data.name);
  const contact = singleLine(data.contact || data.followup);

  if (!name) {
    return reply({ ok: false, error: "Please add your name, the room or area, and the issue." }, 400);
  }
  if (name.length > 80) return reply({ ok: false, error: "That name is too long." }, 400);
  if (contact.length > 254) {
    return reply({ ok: false, error: "That phone or email is too long." }, 400);
  }

  const parsed = parseIssues(readIssues(data, isJson), isJson);
  if (parsed.error) return reply({ ok: false, error: parsed.error }, 400);

  const to = typeof env.CONTACT_EMAIL === "string" ? env.CONTACT_EMAIL.trim() : "";
  if (!to || !EMAIL_RE.test(to)) {
    return reply({ ok: false, error: "The form is not available right now." }, 503);
  }

  const apiKey = resendApiKey(env);
  if (!apiKey) {
    return reply({ ok: false, error: "The form is not available right now." }, 503);
  }

  const photos = parsed.issues.flatMap((item) => item.photos);
  const fields = {
    name,
    contact,
    submitted: formatCentralTime(new Date()),
    issues: parsed.issues,
  };

  const payload = {
    from: fromAddress(env),
    to: [to],
    subject: repairSubject(fields),
    text: repairEmailText(fields),
    html: repairEmailHtml(fields),
  };
  if (EMAIL_RE.test(contact)) payload.reply_to = contact;
  if (photos.length) {
    payload.attachments = photos.map((photo) => ({
      filename: photo.filename,
      content: photo.content,
    }));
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
    return reply({ ok: false, error: "Could not send that repair request. Please try again." }, 502);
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
    const failure = resendFailure(upstream.status, result);
    return reply({ ok: false, error: failure.error }, failure.status);
  }

  return reply({ ok: true }, 200);
}
