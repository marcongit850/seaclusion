import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from "../src/security.js";

const ROOT = new URL("..", import.meta.url).pathname;
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function startServer() {
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/repair" || url.pathname === "/api/repair/") {
      response.writeHead(405, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "Use the test interceptor." }));
      return;
    }
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith("/")) pathname += "index.html";
    const file = join(ROOT, pathname.replace(/^\//, ""));
    if (!file.startsWith(ROOT) || !existsSync(file)) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    const headers = {
      "content-type": TYPES[extname(file)] || "application/octet-stream",
      ...SECURITY_HEADERS,
    };
    response.writeHead(200, headers);
    response.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function thumbnailReady(page) {
  const thumb = page.locator("[data-photo-thumb] img").first();
  await thumb.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const image = document.querySelector("[data-photo-thumb] img");
    return Boolean(image && image.complete && image.naturalWidth > 0);
  });
  return thumb.evaluate((image) => ({
    complete: image.complete,
    naturalWidth: image.naturalWidth,
    src: image.currentSrc || image.src,
  }));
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
  }
}

const { server, origin } = await startServer();
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-gpu"],
});

try {
  await check("CSP allows blob and data repair photo previews", () => {
    assert.match(CONTENT_SECURITY_POLICY, /img-src 'self' blob: data:/);
    assert.equal(SECURITY_HEADERS["content-security-policy"], CONTENT_SECURITY_POLICY);
  });

  await check("mobile camera and gallery photos attach, keep typed fields, and post with the photo", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    const posted = [];
    await page.route("**/api/repair", async (route) => {
      posted.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto(`${origin}/repair/`, { waitUntil: "domcontentloaded" });
    await page.fill("#repair-name", "Ada Guest");
    await page.fill("#repair-contact", "ada@example.com");
    await page.fill("[data-issue-room]", "Bedroom 4");
    await page.fill("[data-issue-text]", "The balcony door will not latch.");

    await page.locator("[data-photo-camera-input]").setInputFiles({
      name: "camera.jpg",
      mimeType: "image/jpeg",
      buffer: JPEG,
    });
    const cameraThumb = await thumbnailReady(page);
    assert.equal(cameraThumb.complete, true);
    assert.ok(cameraThumb.naturalWidth > 0);
    assert.match(cameraThumb.src, /^(blob:|data:)/);
    assert.equal(await page.locator(".photo-attached").first().textContent(), "Attached");
    assert.equal(await page.inputValue("#repair-name"), "Ada Guest");
    assert.equal(await page.inputValue("#repair-contact"), "ada@example.com");
    assert.equal(await page.inputValue("[data-issue-room]"), "Bedroom 4");
    assert.equal(await page.inputValue("[data-issue-text]"), "The balcony door will not latch.");

    await page.locator("[data-photo-gallery-input]").setInputFiles({
      name: "gallery.jpg",
      mimeType: "image/jpeg",
      buffer: JPEG,
    });
    await page.waitForFunction(() => document.querySelectorAll("[data-photo-thumb] img").length === 2);
    const galleryReady = await page.evaluate(() =>
      Array.prototype.every.call(document.querySelectorAll("[data-photo-thumb] img"), (image) => image.complete && image.naturalWidth > 0),
    );
    assert.equal(galleryReady, true);
    assert.equal(await page.inputValue("[data-issue-room]"), "Bedroom 4");

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const room = document.querySelector("[data-issue-room]");
      return room && room.value === "Bedroom 4";
    });
    assert.equal(await page.inputValue("#repair-name"), "Ada Guest");
    assert.equal(await page.inputValue("#repair-contact"), "ada@example.com");
    assert.equal(await page.inputValue("[data-issue-text]"), "The balcony door will not latch.");
    await page.waitForFunction(() => document.querySelectorAll("[data-photo-thumb] img").length === 2);
    const restored = await thumbnailReady(page);
    assert.equal(restored.complete, true);
    assert.ok(restored.naturalWidth > 0);

    await page.click("button[type=submit]");
    await page.waitForSelector("[data-repair-success]:not([hidden])");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].name, "Ada Guest");
    assert.equal(posted[0].contact, "ada@example.com");
    assert.equal(posted[0].issues[0].room, "Bedroom 4");
    assert.equal(posted[0].issues[0].issue, "The balcony door will not latch.");
    assert.equal(posted[0].issues[0].photos.length, 2);
    assert.equal(posted[0].issues[0].photos[0].type, "image/jpeg");
    assert.ok(posted[0].issues[0].photos[0].content.length > 20);
    const stored = await page.evaluate(() => sessionStorage.getItem("seaclusion-repair-draft"));
    assert.equal(stored, null);

    await context.close();
  });

  await check("a failed submit keeps typed fields and the attached thumbnail", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.route("**/api/repair", async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: "The form is not available right now." }),
      });
    });
    await page.goto(`${origin}/repair/`, { waitUntil: "domcontentloaded" });
    await page.fill("#repair-name", "Ada Guest");
    await page.fill("[data-issue-room]", "Kitchen");
    await page.fill("[data-issue-text]", "The ice maker is quiet.");
    await page.locator("[data-photo-gallery-input]").setInputFiles({
      name: "gallery.jpg",
      mimeType: "image/jpeg",
      buffer: JPEG,
    });
    await thumbnailReady(page);
    await page.click("button[type=submit]");
    await page.waitForFunction(() => {
      const status = document.querySelector("[data-form-status]");
      return status && /not available/i.test(status.textContent || "");
    });
    assert.equal(await page.inputValue("#repair-name"), "Ada Guest");
    assert.equal(await page.inputValue("[data-issue-room]"), "Kitchen");
    assert.equal(await page.inputValue("[data-issue-text]"), "The ice maker is quiet.");
    const thumb = await thumbnailReady(page);
    assert.ok(thumb.naturalWidth > 0);
    await context.close();
  });
} finally {
  await browser.close();
  server.close();
}

if (process.exitCode) {
  console.error("repair form tests failed");
} else {
  console.log(`passed ${passed}`);
}
