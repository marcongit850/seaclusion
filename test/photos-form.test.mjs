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
    if (url.pathname === "/api/photos" || url.pathname === "/api/photos/") {
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json", ...SECURITY_HEADERS });
        response.end(JSON.stringify({ ok: true, photos: [] }));
        return;
      }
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
  await check("CSP allows blob and data guest photo previews", () => {
    assert.match(CONTENT_SECURITY_POLICY, /img-src 'self' blob: data:/);
    assert.equal(SECURITY_HEADERS["permissions-policy"], "camera=(self), microphone=(), geolocation=()");
  });

  await check("camera and library photos preview, upload, and appear in the gallery", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const uploaded = [];
    await page.route("**/api/photos**", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, photos: uploaded, nextCursor: null }),
        });
        return;
      }
      const photo = {
        id: `guestphoto${uploaded.length + 1}`,
        imageUrl: "/images/gallery/01.jpg",
        guestName: "The Smith Family",
        caption: "Sunset from the deck",
        uploadedAt: "2026-12-25T18:00:00.000Z",
      };
      uploaded.unshift(photo);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, photo }),
      });
    });

    await page.goto(`${origin}/photos/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-photos-empty]:not([hidden])");
    assert.match(await page.locator("[data-photos-empty]").textContent(), /No guest photos yet/);
    assert.equal(await page.locator("header .site-nav a[href='/photos/']").count(), 0);

    await page.fill("#photos-guest-name", "The Smith Family");
    await page.fill("#photos-caption", "Sunset from the deck");
    await page.locator("[data-photo-camera-input]").setInputFiles({
      name: "camera.jpg",
      mimeType: "image/jpeg",
      buffer: JPEG,
    });
    await page.waitForSelector("[data-photo-thumb] img");
    const preview = await page.locator("[data-photo-thumb] img").first().evaluate((image) => ({
      complete: image.complete,
      naturalWidth: image.naturalWidth,
      src: image.currentSrc || image.src,
    }));
    assert.equal(preview.complete, true);
    assert.ok(preview.naturalWidth > 0);
    assert.match(preview.src, /^(blob:|data:)/);

    await page.click("button[type=submit]");
    await page.waitForSelector("[data-guest-shot]");
    assert.equal(await page.locator("[data-guest-shot]").count(), 1);
    assert.match(await page.locator(".guest-photo-meta").textContent(), /The Smith Family/);
    assert.match(await page.locator(".guest-photo-meta").textContent(), /Sunset from the deck/);
    assert.equal(await page.locator("[data-photos-empty]").isHidden(), true);

    await page.click("[data-guest-shot]");
    await page.waitForSelector("[data-guest-lightbox][open]");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => {
      const dialog = document.querySelector("[data-guest-lightbox]");
      return dialog && !dialog.open;
    });
    await context.close();
  });
} finally {
  await browser.close();
  server.close();
}

if (process.exitCode) {
  console.error("photos form tests failed");
} else {
  console.log(`passed ${passed}`);
}
