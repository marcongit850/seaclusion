# Seaclusion: architecture

Last checked against the code and Cloudflare on Dec 25, 2026.

## What it does

Marketing site for Seaclusion Beach Home, a gulf front vacation rental in Miramar Beach, FL: house, amenities, floor plans, gallery, location, guides, an inquiry form, a public guest photo gallery at `/photos`, and an unlisted guest repair form at `/repair`.

## Domains and Worker

- Worker: `seaclusion`
- Custom domains (attached in the Cloudflare dashboard): `seaclusion.house`, `www.seaclusion.house`. Canonical is https://seaclusion.house; the Worker 301s www to the apex.
- workers.dev host is enabled (kept reachable for previews, marked noindex).

## Data and images

- Pages, photos, and the tour video are static files in this repo. `scripts/build_pages.py` (with `site.config.json`) generates the guide pages.
- Bindings: `ASSETS` (static assets, directory `.`), `GUEST_PHOTOS` (R2 bucket `seaclusion-guest-photos`). No D1 or KV.
- Guest photos: stored in R2 at `photos/<id>.<ext>` with custom metadata, plus a JSON record at `meta/<id>.json`. Newest-first listing uses `_index/<invTs>-<id>`. Daily upload counts, including a separate video count and a daily video byte total, live at `_meta/daily-YYYY-MM-DD.json`. Streamed video uploads write a temporary `_staging/<id>` object and delete it after the scrubbed copy is stored, or immediately if validation fails. Listing does not use D1. Preview deploys use `preview_bucket_name` `seaclusion-guest-photos-preview` so they never write to the live gallery bucket.
- External services: Resend (inquiry mail, guest repair mail, and guest photo notices), Google Analytics 4 tag on pages, an OpenStreetMap map embed.
- Public guest gallery: `/photos` (`/photos/`) is indexable and listed in `sitemap.xml`. It is not in the public header nav. The `/gallery/` page links to it with a Guest Photo Gallery callout. Guests can take a photo or short video, or choose from the photo library, then browse uploads newest-first. Photos are limited to 5 MB. Videos (MP4, MOV, or WebM) are limited to 50 MB. The same single Upload button posts photos to `POST /api/photos` and videos to `POST /api/photos/video`.
- Unlisted guest page: `/repair` (`/repair/`) is `noindex, nofollow`, left out of `sitemap.xml` and the public nav/footer. Guests reach it by link or QR code. `POST /api/repair` emails `CONTACT_EMAIL` with optional photo attachments.

## Photo gallery API

- `GET /api/photos`: lists guest photos and videos newest-first (`id`, `imageUrl`, `guestName`, `caption`, `uploadedAt`, `kind`, `contentType`) with `limit` (default 48, max 100) and `cursor`. Records without `kind` default to `"photo"`. Normal responses use `Cache-Control: public, max-age=30, must-revalidate`. `?fresh=1` uses `no-store`.
- `GET /api/photos/image/<id>`: streams the R2 object with the stored `Content-Type`, `Content-Disposition: inline`, `Accept-Ranges: bytes`, `X-Content-Type-Options: nosniff`, and `Cache-Control: public, max-age=300, must-revalidate`. The Worker uses `head()` for size and metadata, then a single `get()`. HTTP `Range` requests use one ranged `get()` and return `206 Partial Content` with `Content-Range` and `Content-Length` so iPhone Safari can play MP4/MOV. Invalid or multi-range headers return `416` with `Content-Range: bytes */<size>`. `<id>` must be alphanumeric, dash, or underscore.
- `POST /api/photos`: accepts same-origin multipart uploads, plus JSON for photos only. Photos must be JPEG/PNG/WebP by magic bytes and at most 5 MB. A multipart video fallback remains available at this endpoint and is still capped at 10 MB. The Worker reads the request body with an 11 MB hard cap even when `Content-Length` is missing or spoofed, parses multipart without extra full-buffer copies, rejects unknown or mismatched MIME/magic bytes, and still applies the honeypot, 5 uploads per 10 minutes per IP, 50-upload UTC daily cap, and 15-video UTC daily cap. Photos have EXIF/GPS/text metadata stripped. Videos posted here still use the in-memory MP4/MOV/WebM scrubber. The notice email to `CONTACT_EMAIL` says whether the upload is a photo or a video. If Resend fails after one retry, the new R2 objects are deleted and the client gets an error.
- `POST /api/photos/video`: streamed same-origin video upload. The body is raw MP4/MOV/WebM bytes, not multipart, JSON, or base64. Optional `guestName` and `caption` arrive in URL-encoded `X-Guest-Name` and `X-Caption` headers with the same length limits and sanitization as photo uploads. Same-origin, 5 uploads per 10 minutes per IP, 50 uploads per UTC day, 15 videos per UTC day, and a 300 MB UTC daily video byte budget are checked before the body is read. `Content-Length` over 50 MB (`52,428,800` bytes) is rejected with HTTP 413 immediately. The Worker streams `request.body` into `_staging/<id>` with R2 multipart upload in about 5 MB parts, or a single `put` when the finished file is at most 5 MB. Actual bytes are counted and the upload is aborted with 413 if the stream exceeds 50 MB even when `Content-Length` is missing or spoofed. Magic bytes from the first chunk (at most 64 KB) must be an MP4/MOV `ftyp` box with a known brand (`qt  ` is QuickTime/MOV; MP4 brands such as `isom`, `iso2`, `mp41`, `mp42`, `avc1`, and `M4V ` are MP4) or WebM EBML plus DocType `webm`; the stored `Content-Type` comes from that brand, not the client header. Invalid magic bytes return 415. `_staging/<id>` is always deleted in a `finally` block. After staging, the Worker walks the container with small ranged R2 reads and never loads `mdat` or WebM Cluster payloads into isolate memory. MP4/MOV `moov` reads are capped at 10 MB; oversized or malformed boxes fail closed. GPS and device boxes (`udta`, `meta`, `©xyz`, `loci`, metadata `uuid`, including inside `moov`/`trak`, largesize, and size 0) become equal-length zero-filled `free` boxes. WebM `Tags` and selected Info strings become equal-length `Void` elements. The scrubbed file is stream-copied to `photos/<id>.<ext>` in about 5 MB parts while those patches are applied, then staging is deleted. Peak Worker RAM stays well under the 128 MB isolate limit even for a 50 MB 4K iPhone clip. Videos are stored with `kind: "video"` in `meta/<id>.json`. The same Resend notice, 90-day signed GET-confirm then POST delete link, one retry, and full R2 rollback (`photos/<id>.<ext>`, `meta/<id>.json`, `_index/...`) still apply if email fails.
- `GET /api/photos/remove?id=<id>&exp=<unix>&sig=<hmac>`: validates the signed link and 90-day expiry, then shows a confirmation page. It does not delete.
- `POST /api/photos/remove`: deletes the R2 objects after the same HMAC and expiry check. Signatures use HMAC-SHA256 and constant-time comparison.

## Secrets and env vars (names only)

- Secrets set: `RESEND_API_KEY`, `CONTACT_EMAIL`
- Optional, read by the code but not set today: `SUBSCRIBE_FROM` (preferred verified From address), `FROM` (used only when `SUBSCRIBE_FROM` is unset), `PHOTOS_ADMIN_SECRET` (HMAC key for guest-photo delete links, at least 32 bytes when set). If `PHOTOS_ADMIN_SECRET` is unset, the Worker derives the HMAC key from `RESEND_API_KEY` with domain separation `seaclusion-photos-delete-v1`.

## Cron and scheduled jobs

None. The Worker has only a fetch handler and no cron trigger.

## How it deploys

- Cloudflare Workers Builds, auto deploy on merge to `main`. Repo `marcongit850/seaclusion`, trigger `902b6bc1-e1b8-4c65-b057-989f35ac05f3`, build command empty, deploy command `npx wrangler deploy`, root `/`.
- If a merge does not deploy: `POST /accounts/f1c59948520f1ec39473238b621c7e24/builds/triggers/902b6bc1-e1b8-4c65-b057-989f35ac05f3/builds` with body `{"branch": "main", "commit_hash": "<full 40 character sha>"}`. Check builds with `GET /accounts/f1c59948520f1ec39473238b621c7e24/builds/workers/e87b0397d7fb435783864716240b877c/builds?per_page=2` and match `commit_hash`.

## Known gotchas

- The build command is empty, so `scripts/build_pages.py` does NOT run on deploy. Run `npm run build` and commit the generated pages.
- `run_worker_first` is `true` so the www to apex redirect and the hardened security headers (CSP in `src/security.js`) apply to every page. Adding a new third party script or frame means updating that CSP. Local repair and guest-photo previews use `blob:` and `data:` image URLs, which `img-src` allows. Guest video previews use `blob:` URLs, which `media-src 'self' blob:` allows. `/photos` uses the camera on this origin (`camera=(self)`). The `/api/photos/remove` confirmation page is plain HTML with a POST form and no inline script.
- Neither `SUBSCRIBE_FROM` nor `FROM` is set, so inquiries go from Resend's onboarding sender (`Seaclusion <onboarding@resend.dev>`), which only delivers to the Resend account email.

TODO: decide on a verified Resend From address and set `SUBSCRIBE_FROM`.

## Standing rule

Any PR that changes architecture (new secret, cron, storage, binding, or deploy change) must update this file in the same PR.
