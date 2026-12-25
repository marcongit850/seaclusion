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
    assert.match(CONTENT_SECURITY_POLICY, /media-src 'self' blob:/);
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
    assert.match(await page.locator("[data-photos-empty]").textContent(), /No guest photos or videos yet/);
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

  await check("library picker accepts a short video, previews it, and plays it in the lightbox", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const uploaded = [];
    const mp4 = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
      0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    let videoUploadUrl = "";
    await page.route("**/api/photos**", async (route) => {
      const url = route.request().url();
      if (route.request().method() === "GET" && url.includes("/api/photos/image/")) {
        await route.fulfill({
          status: 200,
          contentType: "video/mp4",
          body: mp4,
        });
        return;
      }
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, photos: uploaded, nextCursor: null }),
        });
        return;
      }
      videoUploadUrl = url;
      const photo = {
        id: "guestvideo1",
        imageUrl: "/api/photos/image/guestvideo1",
        guestName: "The Smith Family",
        caption: "Pool splash",
        uploadedAt: "",
        kind: "video",
        contentType: "video/mp4",
      };
      uploaded.unshift(photo);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, photo }),
      });
    });

    await page.goto(`${origin}/photos/`, { waitUntil: "domcontentloaded" });
    assert.match(await page.locator(".field-help").textContent(), /Videos up to 50 MB/);
    assert.match(await page.locator(".field-help").textContent(), /Metadata is stripped automatically before posting/);
    assert.equal((await page.locator(".field-help").textContent()).includes("Videos upload as you chose them"), false);
    assert.equal(await page.locator("button[type=submit]").count(), 1);
    assert.equal(
      await page.locator("[data-photo-library-input]").getAttribute("accept"),
      "image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm",
    );
    await page.locator("[data-photo-library-input]").setInputFiles({
      name: "clip.mp4",
      mimeType: "video/mp4",
      buffer: mp4,
    });
    await page.waitForSelector("[data-photo-thumb] video");
    const preview = await page.locator("[data-photo-thumb] video").first().evaluate((video) => ({
      src: video.currentSrc || video.src,
      muted: video.muted,
      playsInline: video.playsInline,
    }));
    assert.match(preview.src, /^(blob:|data:)/);
    assert.equal(preview.muted, true);
    assert.equal(await page.locator(".photo-video-badge").textContent(), "Video");

    await page.click("button[type=submit]");
    await page.waitForSelector("[data-guest-shot].is-video video");
    assert.match(videoUploadUrl, /\/api\/photos\/video$/);
    assert.equal(await page.locator(".guest-video-play").count(), 1);
    assert.equal(await page.locator(".guest-photo-when").count(), 0);
    const gridVideo = await page.locator("[data-guest-shot] video").evaluate((video) => ({
      preload: video.preload,
      muted: video.muted,
      playsInline: video.playsInline,
      src: video.getAttribute("src"),
    }));
    assert.equal(gridVideo.preload, "metadata");
    assert.equal(gridVideo.muted, true);
    assert.equal(gridVideo.playsInline, true);
    assert.match(gridVideo.src, /#t=0\.1$/);

    await page.click("[data-guest-shot]");
    await page.waitForSelector("[data-guest-lightbox][open] [data-guest-lightbox-video]:not([hidden])");
    const lightboxVideo = page.locator("[data-guest-lightbox-video]");
    assert.equal(await lightboxVideo.getAttribute("controls"), "");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => {
      const dialog = document.querySelector("[data-guest-lightbox]");
      const video = document.querySelector("[data-guest-lightbox-video]");
      return dialog && !dialog.open && video && video.paused && !video.getAttribute("src");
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
