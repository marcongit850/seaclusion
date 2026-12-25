# Seaclusion

Marketing site for Seaclusion Beach Home, a gulf-front vacation rental at 330 Tango Mar Drive, Miramar Beach, Florida. The copy and photographs come from the [Seaclusion Wix site](https://marc12345678.wixsite.com/seaclusion). Rates are not listed. Amenities that were not on that site are not listed.

The pages are static HTML, CSS, and JavaScript. A Cloudflare Worker serves them and accepts inquiries at `POST /api/contact`, guest repair reports at `POST /api/repair`, and guest photo uploads at `/api/photos`, using the same Resend pattern as Walton Power Lines.

The Worker name is **`seaclusion`**. Leave that name in `wrangler.jsonc`.

## Preview

From the repository root:

```bash
python3 -m http.server 8080
```

Open `http://localhost:8080/`. That server shows the pages only. The inquiry form needs the Worker.

```bash
npm install
npm test
npm run dev
```

`npm run dev` starts Wrangler. The form returns HTTP 503 until the secrets below are present. The phone number and reservations email stay on the page either way.

To try a real send locally, create `.dev.vars` (it is gitignored):

```bash
RESEND_API_KEY=re_your_key
CONTACT_EMAIL=you@example.com
```

`onboarding@resend.dev` can deliver only to the address on the Resend account. Use that address as `CONTACT_EMAIL` until a domain is verified.

## Pages

- `/` — hero, highlights, the house, favorite features, floors, gallery, video tour, location, inquiry
- `/amenities/` — home information and the published amenity list
- `/floorplans/` — first, second, and third floors, with the Wix floor-plan drawings
- `/gallery/` — video tour and 51 photographs from the Wix gallery
- `/photos/` — public guest photo gallery with camera and library uploads
- `/location/` — address and map
- `/guides/` — notes on booking a large gulf-front house near Destin
- `/guides/large-beach-house/` — bedrooms, elevator, kitchens, parking, pool
- `/guides/private-beach-access/` — why gulf-front and a private beach matter
- `/guides/miramar-beach-vs-destin/` — Miramar Beach compared with busier Destin
- `/guides/things-to-do-nearby/` — the week at the house, plus a short note on leaving
- `/tips/` — elevator, televisions, balcony locks
- `/contact/` — inquiry form
- `/repair/` — unlisted guest repair form (not in the sitemap or site navigation)

Guides are generated from the `GUIDES` list in `scripts/build_pages.py`. House facts in those pages stay limited to what the rest of the site already says. Restaurant notes stay off this site; the nearby guide links to Eating in Destin.

The video tour plays from `images/tour.mp4` on the home page and the gallery.

## Inquiry form

`/contact/` posts to `/api/contact`. With JavaScript it sends JSON. Without JavaScript the browser posts the form and the Worker returns an HTML confirmation.

The page always shows the booking contacts from the Wix site:

- reservations@fivestargulfrentals.com
- (800) 208-2324

Those addresses are not Worker secrets. The form does not mail them unless `CONTACT_EMAIL` is set to that inbox and the From address is allowed to deliver there.

## Guest repair form

`/repair/` is an unlisted page for guests already in the house. It posts to `/api/repair`. Guests can report more than one room or issue in a single request. Photos are optional, resized in the browser, and attached to the management email. The page is marked `noindex, nofollow` and is not linked from the public navigation.

## Guest photo gallery

`/photos/` is a public page where guests can take a photo or short video, or choose from their library, using the same upload controls. The browser resizes each photo, then `POST /api/photos` stores it in the `GUEST_PHOTOS` R2 bucket (`seaclusion-guest-photos`) and emails `CONTACT_EMAIL`. Videos post as raw bytes to `POST /api/photos/video`, stream into R2, and have location metadata stripped without loading the media payload into Worker memory. Uploads post right away, and the notice email lets management review and delete if needed. The gallery lists uploads newest-first, including videos with HTTP Range playback. Each notice email includes a signed remove link that expires after 90 days. Opening that link shows a confirmation page; the item is deleted only after the delete button is submitted. Photos are limited to 5 MB. Videos in MP4, MOV, or WebM are limited to 50 MB. Uploads are also limited to 5 per 10 minutes per IP, 50 per UTC day, 15 videos per UTC day, and 300 MB of video per UTC day.

## Deploy

Cloudflare Workers Builds deploys this repository with `npx wrangler deploy`, using `wrangler.jsonc`.

- `"name"` must stay `seaclusion`.
- `assets.directory` is `.`, so `index.html` at the repository root is the home page.
- `main` is `src/worker.js`. `assets.run_worker_first` is true so the Worker can redirect `www` to the apex host. Pages are still static assets, served through the `ASSETS` binding. `/api/contact`, `/api/repair`, `/api/photos`, and `/api/photos/video` (with or without a trailing slash) run the Worker handlers. Guest photos use the `GUEST_PHOTOS` R2 binding.
- An assets-only Worker cannot hold variables. `"main"` is what makes the secrets possible. Do not put secret values in this repository.

After the Worker is deployed, add these in **Workers & Pages → seaclusion → Settings → Variables and Secrets**. Add them for Production, and for Preview if that environment is offered. Then redeploy so the Worker picks them up.

| Name | Required | What to set |
| --- | --- | --- |
| `RESEND_API_KEY` | Yes | Resend API key. Secret. No `Bearer ` prefix. |
| `CONTACT_EMAIL` | Yes | Inbox that receives inquiries. Secret or variable. |
| `SUBSCRIBE_FROM` | No | Verified Resend sender, for example `Seaclusion <reservations@yourdomain>`. Same secret name as Eating on 30A. |
| `FROM` | No | Used only when `SUBSCRIBE_FROM` is empty. |
| `PHOTOS_ADMIN_SECRET` | No | HMAC key for guest-photo delete links, at least 32 bytes when set. If unset, the Worker derives a key from `RESEND_API_KEY`. |

If `SUBSCRIBE_FROM` and `FROM` are both unset, the Worker sends from `Seaclusion <onboarding@resend.dev>`. That sender can deliver only to the Resend account’s own address. Keep `CONTACT_EMAIL` set to that same address until a domain is verified. After the domain is verified, set `SUBSCRIBE_FROM` to an address on it and point `CONTACT_EMAIL` at the real inbox (for example `reservations@fivestargulfrentals.com`).

Until `RESEND_API_KEY` and `CONTACT_EMAIL` are both set, `POST /api/contact`, `POST /api/repair`, and `POST /api/photos` return HTTP 503 and do not call Resend. The forms still display, and the contact page still shows the phone number and reservations email.

## Canonical URLs

`site.config.json` sets `"origin": "https://seaclusion.house"`. Canonical links, Open Graph URLs, JSON-LD, `sitemap.xml`, and the `Sitemap` line in `robots.txt` use that host. Submit `https://seaclusion.house/sitemap.xml` in Google Search Console. If the production host changes, update `origin` (no trailing slash), run `python3 scripts/build_pages.py`, and commit the regenerated pages, `sitemap.xml`, and `robots.txt`.

The Worker answers `www.seaclusion.house` with a 301 to `https://seaclusion.house`, keeping the path and query. Attach `www` to this same Worker (proxied DNS) for that redirect to run. `*.workers.dev` responses include `X-Robots-Tag: noindex`. Pages on `seaclusion.house` stay indexable.

## Security headers

`_headers` keeps `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, and `Permissions-Policy`, and adds `Strict-Transport-Security` plus a Content-Security-Policy. Scripts, images, and videos are same-origin, except Google Analytics 4. `scripts/build_pages.py` adds the gtag.js snippet to every page. The policy allows that inline bootstrap by hash, and allows script, image, and connect requests to `www.googletagmanager.com`, `*.google-analytics.com`, and `*.analytics.google.com`. Repair and guest-photo previews use `blob:` and `data:` image URLs. Guest video previews use `blob:` media URLs. The repair form and `/photos` may use the camera on this origin so guests can attach or share a photo or short video. It still allows the inline style attributes already in the HTML, and frames only this site and the OpenStreetMap embed. The Worker attaches the same headers to inquiry and repair responses, which `_headers` does not cover.

## Photos

Gallery images, the logo, and the floor-plan drawings were saved from the Wix site. They live in `images/`.
