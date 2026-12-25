import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const pages = [
  {
    file: "index.html",
    path: "/",
    h1: "Luxury Beachfront Home in Destin",
    title: "Gulf-Front 9-Bedroom Vacation Rental in Miramar Beach",
  },
  {
    file: "amenities/index.html",
    path: "/amenities/",
    h1: "Amenities at this Miramar Beach gulf-front home",
    title: "9-Bedroom Gulf-Front Rental in Miramar Beach",
  },
  {
    file: "floorplans/index.html",
    path: "/floorplans/",
    h1: "Floor plans for this 9-bedroom Destin beach house",
    title: "9-Bedroom Destin Beach House",
  },
  {
    file: "gallery/index.html",
    path: "/gallery/",
    h1: "Photos of the gulf-front home in Miramar Beach",
    title: "Gulf-Front Seaclusion in Miramar Beach",
  },
  {
    file: "location/index.html",
    path: "/location/",
    h1: "A gulf-front address in Miramar Beach",
    title: "330 Tango Mar Drive, Miramar Beach",
  },
  {
    file: "tips/index.html",
    path: "/tips/",
    h1: "House tips for your stay at Seaclusion",
    title: "Seaclusion Vacation Rental in Miramar Beach",
  },
  {
    file: "contact/index.html",
    path: "/contact/",
    h1: "Request to book this Miramar Beach home",
    title: "Seaclusion Gulf-Front Rental, Miramar Beach",
  },
  {
    file: "guides/index.html",
    path: "/guides/",
    h1: "What to sort out before you book a house that has to hold a real group on this stretch of the gulf.",
    title: "Large Gulf-Front Rentals near Destin",
    image: "/images/gallery/32.jpg",
  },
  {
    file: "guides/large-beach-house/index.html",
    path: "/guides/large-beach-house/",
    h1: "What to check before you book a large Destin-area beach house",
    title: "Choosing a Large Miramar Beach House",
    image: "/images/gallery/43.jpg",
  },
  {
    file: "guides/private-beach-access/index.html",
    path: "/guides/private-beach-access/",
    h1: "Why a private beach changes a gulf-front week",
    title: "Why Private Beach Access Matters",
    image: "/images/gallery/47.jpg",
  },
  {
    file: "guides/miramar-beach-vs-destin/index.html",
    path: "/guides/miramar-beach-vs-destin/",
    h1: "Miramar Beach or the busier beaches of Destin",
    title: "Miramar Beach vs Destin",
    image: "/images/gallery/26.jpg",
  },
  {
    file: "guides/things-to-do-nearby/index.html",
    path: "/guides/things-to-do-nearby/",
    h1: "What a group actually does around this house",
    title: "Things to Do Near a Miramar Beach",
    image: "/images/gallery/02.jpg",
  },
  {
    file: "accessibility/index.html",
    path: "/accessibility/",
    h1: "Accessibility at Seaclusion",
    title: "Accessibility | Seaclusion",
  },
];

function read(file) {
  return readFileSync(file, "utf8");
}

function assertGoogleTag(html, file) {
  const head = html.slice(0, html.indexOf("</head>"));
  assert.equal((html.match(/G-HC0CM00BN2/g) || []).length, 2, file);
  assert.equal((head.match(/G-HC0CM00BN2/g) || []).length, 2, file);
  assert.equal((head.match(/googletagmanager\.com\/gtag\/js/g) || []).length, 1, file);
  assert.match(
    head,
    /<script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-HC0CM00BN2"><\/script>/,
  );
  assert.match(head, /window\.dataLayer = window\.dataLayer \|\| \[\];/);
  assert.match(head, /function gtag\(\)\{dataLayer\.push\(arguments\);\}/);
  assert.match(head, /gtag\('js', new Date\(\)\);/);
  assert.match(head, /gtag\('config', 'G-HC0CM00BN2'\);/);
  assert.equal(html.includes("googletagmanager.com/gtm.js"), false, file);
}

const titles = new Set();
const h1s = new Set();

for (const page of pages) {
  const html = read(page.file);
  assert.match(html, new RegExp(`<title>[^<]*${page.title}[^<]*</title>`));
  assert.match(html, new RegExp(`<h1>${page.h1}</h1>`));
  assert.equal((html.match(/<h1>/g) || []).length, 1, page.file);
  assert.match(html, /<meta name="description" content="[^"]{40,}">/);
  const canonical = `https://seaclusion.house${page.path}`;
  assert.match(html, new RegExp(`rel="canonical" href="${canonical.replaceAll("/", "\\/")}"`));
  assert.match(html, new RegExp(`property="og:url" content="${canonical.replaceAll("/", "\\/")}"`));
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:description"/);
  const imagePath = page.image || "/images/og.jpg";
  const imageUrl = `https://seaclusion.house${imagePath}`.replaceAll("/", "\\/");
  assert.match(html, new RegExp(`property="og:image" content="${imageUrl}"`));
  if (page.image) {
    assert.equal(existsSync(page.image.slice(1)), true, page.image);
  }
  assert.match(html, /330 Tango Mar Drive/);
  const footerStart = html.indexOf("<footer");
  assert.ok(footerStart >= 0, page.file);
  const footer = html.slice(footerStart);
  assert.equal(footer.includes("330 Tango Mar Drive"), false, page.file);
  assert.equal(footer.includes(">Seaclusion Beach Home<"), false, page.file);
  assert.match(footer, /facebook\.com\/SeaclusionHome/);
  assert.match(footer, /aria-label="Facebook"/);
  assert.match(footer, /aria-label="Instagram"/);
  assert.match(footer, /aria-label="TikTok"/);
  assert.match(footer, /href="\/guides\/"/);
  const headerEnd = html.indexOf("</header>");
  const header = html.slice(html.indexOf("<header"), headerEnd);
  assert.match(header, /href="\/guides\/"/);
  assert.equal((header.match(/Request to Book/g) || []).length, 1, page.file);
  assert.match(header, /header-cta/);
  assert.equal(header.includes("nav-book"), false, page.file);
  assert.equal(/Hulu/i.test(html), false, page.file);
  assert.equal(html.includes("Listed items are the amenities"), false, page.file);
  assert.equal(html.includes("fonts.googleapis.com"), false, page.file);
  assert.match(html, /Miramar Beach/);
  assert.match(html, /Sleeps 24|sleeps 24/);
  assert.match(html, /9 bedroom/i);
  assert.match(html, /pool/i);
  assert.match(html, /hot tub/i);
  assert.match(html, /private beach/i);
  assert.match(html, /gulf/i);
  assert.match(html, /href="\/contact\/"/);
  assertGoogleTag(html, page.file);
  assert.match(html, /reservations@fivestargulfrentals\.com/);
  assert.match(html, /\(800\) 208-2324/);
  assert.equal(html.includes("per night"), false, page.file);
  assert.equal(html.includes("Notes from the house"), false, page.file);
  assert.equal(html.includes("Guides for a large gulf-front rental near Destin"), false, page.file);
  assert.equal(html.includes("Why the private beach is the week"), false, page.file);
  assert.equal(html.includes("nightly"), false, page.file);
  assert.equal(/\$\s?\d/.test(html), false, page.file);
  const title = html.match(/<title>([^<]*)<\/title>/)[1];
  const h1 = html.match(/<h1>([^<]*)<\/h1>/)[1];
  assert.equal(titles.has(title), false, title);
  assert.equal(h1s.has(h1), false, h1);
  titles.add(title);
  h1s.add(h1);
}

assertGoogleTag(read("404.html"), "404.html");

const home = read("index.html");
assert.match(home, /src="\/images\/hero-collage\.jpg"/);
assert.match(home, /width="1916" height="821"/);
assert.equal(home.includes('src="/images/hero.jpg"'), false);
assert.match(home, /VacationRental/);
assert.match(home, /LodgingBusiness/);
assert.match(home, /"numberOfBedrooms":9/);
assert.match(home, /"maxValue":24/);
assert.match(home, /"petsAllowed":true/);

const contact = read("contact/index.html");
assert.match(contact, /action="\/api\/contact"/);
assert.match(contact, /name="name"/);
assert.match(contact, /name="email"/);
assert.match(contact, /name="phone"/);
assert.match(contact, /name="dates"/);
assert.match(contact, /name="message"/);
assert.match(contact, /data-contact-form/);
assert.match(contact, /We will get back to you ASAP/);

const gallery = read("gallery/index.html");
assert.equal((gallery.match(/data-shot/g) || []).length, 51);
assert.match(gallery, /images\/gallery\/26\.jpg/);
assert.match(gallery, /images\/gallery\/27\.jpg/);
assert.match(gallery, /images\/gallery\/51\.jpg/);
assert.match(home, /data-filmstrip/);
assert.match(home, /data-film-next/);
assert.equal((home.match(/data-shot/g) || []).length, 51);
assert.match(home, /images\/gallery\/51\.jpg/);
assert.equal(home.includes("/images/gallery/52.jpg"), false);
assert.equal(home.includes("/images/gallery/53.jpg"), false);
assert.equal(home.includes("/images/gallery/54.jpg"), false);
assert.equal(home.includes("/images/gallery/55.jpg"), false);
assert.equal(gallery.includes("/images/gallery/52.jpg"), false);
assert.equal(gallery.includes("/images/gallery/53.jpg"), false);
assert.equal(gallery.includes("/images/gallery/54.jpg"), false);
assert.equal(gallery.includes("/images/gallery/55.jpg"), false);
assert.match(home, /images\/gallery\/26\.jpg/);
const location = read("location/index.html");
const locationMain = location.slice(location.indexOf("<main"), location.indexOf("</main>"));
assert.equal((locationMain.match(/<img\b/g) || []).length, 0);
assert.match(locationMain, /330 Tango Mar Drive/);
assert.match(gallery, /src="\/images\/tour\.mp4"/);
assert.match(gallery, /href="\/photos\/"/);
assert.match(gallery, /View &amp; Share Guest Photos/);
const galleryHeader = gallery.slice(gallery.indexOf("<header"), gallery.indexOf("</header>"));
assert.equal(galleryHeader.includes('href="/photos'), false);
assert.match(home, /src="\/images\/tour\.mp4"/);
assert.match(home, /class="video-tour" aria-label="Video tour"/);
assert.match(home, /poster="\/images\/seaclusion-home-tour-poster\.jpg"/);
assert.match(home, /src="\/videos\/seaclusion-home-tour\.mp4"/);
assert.match(home, /class="wrap intro-band"/);
assert.equal(home.includes("autoplay"), false);
assert.equal(/<video[^>]*\bloop\b/.test(home), false);
const homeTourStart = home.indexOf('<figure class="video-tour"');
const homeTour = home.slice(homeTourStart, home.indexOf("</figure>", homeTourStart) + "</figure>".length);
assert.equal(homeTour.includes("—"), false);
assert.equal(homeTour.includes("–"), false);
assert.equal(homeTour.includes("<figcaption"), false);
for (const file of [
  "amenities/index.html",
  "floorplans/index.html",
  "gallery/index.html",
  "location/index.html",
  "guides/index.html",
  "guides/large-beach-house/index.html",
  "guides/private-beach-access/index.html",
  "guides/miramar-beach-vs-destin/index.html",
  "guides/things-to-do-nearby/index.html",
  "tips/index.html",
  "contact/index.html",
  "404.html",
]) {
  const pageHtml = read(file);
  assert.equal(pageHtml.includes("seaclusion-home-tour"), false, file);
  assert.equal(pageHtml.includes('class="video-tour"'), false, file);
}
assert.equal(gallery.includes("could not be saved"), false);
assert.equal(home.includes("could not be saved"), false);
assert.equal(read("README.md").includes("could not be saved"), false);

const guidesHub = read("guides/index.html");
const guidesHeader = guidesHub.slice(guidesHub.indexOf("<header"), guidesHub.indexOf("</header>"));
assert.match(guidesHeader, /href="\/guides\/" aria-current="page"/);
assert.match(guidesHub, /Why private beach access matters/);
assert.match(guidesHub, /private beach and boardwalk/);
const bunkRoomPhotos = [
  "/images/gallery/07.jpg",
  "/images/gallery/12.jpg",
  "/images/gallery/29.jpg",
  "/images/gallery/34.jpg",
];
for (const file of [
  "guides/index.html",
  "guides/large-beach-house/index.html",
  "guides/private-beach-access/index.html",
  "guides/miramar-beach-vs-destin/index.html",
  "guides/things-to-do-nearby/index.html",
]) {
  const html = read(file);
  for (const photo of bunkRoomPhotos) {
    assert.equal(html.includes(photo), false, `${file} still uses bunk-room photo ${photo}`);
  }
}
assert.match(guidesHub, /Aerial view of the gulf-front Seaclusion house, private pool, and gulf/);
const beachAlt = "Aerial view of Seaclusion from the beach side, with the gulf in front of the house";
const beachCard = guidesHub.slice(
  guidesHub.indexOf('href="/guides/private-beach-access/"'),
  guidesHub.indexOf('href="/guides/miramar-beach-vs-destin/"'),
);
assert.match(beachCard, /src="\/images\/gallery\/47\.jpg"/);
assert.match(beachCard, new RegExp(beachAlt));
assert.equal(beachCard.includes("/images/gallery/12.jpg"), false);
const beachGuide = read("guides/private-beach-access/index.html");
assert.match(beachGuide, /src="\/images\/gallery\/47\.jpg"/);
assert.match(beachGuide, new RegExp(beachAlt));
assert.match(beachGuide, /Seaclusion from the beach side, with the gulf in front of the house\./);
const beachHeader = beachGuide.slice(beachGuide.indexOf("<header"), beachGuide.indexOf("</header>"));
assert.match(beachHeader, /href="\/guides\/" aria-current="page"/);
assert.match(beachGuide, /Sleeps 24/);
assert.match(beachGuide, /private pool and hot tub/i);
assert.match(beachGuide, /elevator/i);
assert.match(beachGuide, /Request to Book/);
assert.equal(beachGuide.includes("eatingindestin"), false);

const things = read("guides/things-to-do-nearby/index.html");
assert.match(things, /https:\/\/www\.eatingindestin\.com/);
assert.equal((things.match(/eatingindestin\.com/g) || []).length, 1);
const miramar = read("guides/miramar-beach-vs-destin/index.html");
assert.equal((miramar.match(/eatingindestin\.com/g) || []).length, 1);
const choosing = read("guides/large-beach-house/index.html");
assert.equal(choosing.includes("eatingindestin"), false);
assert.match(choosing, /floors 1/);
assert.match(choosing, /does not go to the parking level/);

const repair = read("repair/index.html");
assert.match(repair, /<meta name="robots" content="noindex, nofollow">/);
assert.match(repair, /<h1>Report a repair<\/h1>/);
assert.match(repair, /action="\/api\/repair"/);
assert.match(repair, /name="name"/);
assert.match(repair, /name="room"/);
assert.match(repair, /name="issue"/);
assert.match(repair, /name="contact"/);
assert.match(repair, /Issue 1/);
assert.match(repair, /Add another room or issue/);
assert.match(repair, /data-issue-card/);
assert.match(repair, /data-add-issue/);
assert.match(repair, /data-issue-remove/);
assert.ok(repair.indexOf('name="contact"') < repair.indexOf("data-issue-card"));
assert.match(repair, /up to 10 rooms or issues/);
assert.match(repair, /10 photos total/);
assert.match(repair, /e\.g\., Bedroom 4, Kitchen, Elevator, Pool Area/);
assert.match(repair, /Each bedroom has a number outside the door/);
assert.match(repair, /data-photo-camera/);
assert.match(repair, /data-photo-gallery/);
assert.match(repair, /Take photo/);
assert.match(repair, /Choose from gallery/);
assert.match(repair, /accept="image\/\*"/);
assert.match(repair, /src="\/repair\.js"/);
assert.match(repair, /<label class="photo-add" data-photo-camera>/);
assert.match(repair, /<label class="photo-add photo-add-secondary" data-photo-gallery>/);
assert.match(repair, /data-photo-status/);
assert.match(repair, /data-photo-error/);
assert.match(read("styles.css"), /\.photo-add\[hidden\]/);
assert.match(read("styles.css"), /\.photo-actions\[hidden\]/);
assert.match(read("styles.css"), /\.photo-attached/);
assert.match(repair, /optional, up to 4/);
assert.match(repair, /follow-up \(optional\)/);
const cameraInput = (repair.match(/<input[^>]*data-photo-camera-input[^>]*>/) || [])[0] || "";
const galleryInput = (repair.match(/<input[^>]*data-photo-gallery-input[^>]*>/) || [])[0] || "";
assert.match(cameraInput, /type="file"/);
assert.match(cameraInput, /accept="image\/\*"/);
assert.match(cameraInput, /capture="environment"/);
assert.equal(/\bmultiple\b/.test(cameraInput), false);
assert.match(galleryInput, /type="file"/);
assert.match(galleryInput, /accept="image\/\*"/);
assert.match(galleryInput, /\bmultiple\b/);
assert.equal(galleryInput.includes("capture="), false);
assert.equal(repair.includes("data-photo-input"), false);
assert.equal(repair.includes(">Add photo<"), false);
assert.equal(repair.includes('type="button" data-photo-camera'), false);
const repairJs = read("repair.js");
assert.match(repairJs, /data-photo-camera-input/);
assert.match(repairJs, /data-photo-gallery-input/);
assert.match(repairJs, /MAX_PHOTOS/);
assert.match(repairJs, /MAX_ISSUES/);
assert.match(repairJs, /MAX_PHOTOS_TOTAL/);
assert.match(repairJs, /setPhotoActionsEnabled/);
assert.match(repairJs, /issues:/);
assert.match(repairJs, /sessionStorage/);
assert.match(repairJs, /localStorage/);
assert.match(repairJs, /seaclusion-repair-draft/);
assert.match(repairJs, /restoreDraft/);
assert.match(repairJs, /saveDraft/);
assert.match(repairJs, /Attached/);
assert.match(repairJs, /createObjectURL/);
assert.match(repairJs, /dataUrl/);
assert.equal(repairJs.includes("input.click()"), false);
assert.match(repair, /Tell management what needs attention/);
assert.match(repair, /So management can reach you/);
assert.match(repair, /Management will follow up if needed/);
assert.match(repair, /send photos to management/);
assert.equal(/\bowner\b/i.test(repair), false);
assert.equal(repair.includes("—"), false);
assert.equal(repair.includes("–"), false);
assert.equal(/\bowner\b/i.test(repairJs), false);
assert.equal(repair.includes("330 Tango Mar Drive"), false);
const repairFooterStart = repair.indexOf("<footer");
const repairFooter = repair.slice(repairFooterStart, repair.indexOf("</footer>", repairFooterStart));
assert.equal(repairFooter.includes("330 Tango Mar Drive"), false);
assert.equal(repairFooter.includes('href="/repair'), false);
const repairHeader = repair.slice(repair.indexOf("<header"), repair.indexOf("</header>"));
assert.equal(repairHeader.includes('href="/repair'), false);
assertGoogleTag(repair, "repair/index.html");
assert.equal(home.includes('href="/repair'), false);
assert.equal(home.includes('href="/repair/"'), false);
for (const page of pages) {
  const html = read(page.file);
  const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
  const footer = html.slice(html.indexOf("<footer"));
  assert.equal(header.includes('href="/repair'), false, page.file);
  assert.equal(footer.includes('href="/repair'), false, page.file);
  assert.equal(header.includes('href="/photos'), false, page.file);
}

const photos = read("photos/index.html");
assert.match(photos, /<meta name="robots" content="index,follow">/);
assert.match(photos, /<h1>Guest photos from Seaclusion<\/h1>/);
assert.match(photos, /action="\/api\/photos"/);
assert.match(photos, /Take Photo or Video/);
assert.match(photos, /Add a photo or video/);
assert.match(photos, /src="\/photos\.js"/);
assert.match(photos, /data-guest-lightbox/);
assert.match(photos, /No guest photos or videos yet/);
assert.match(photos, /name="guestName"/);
assert.match(photos, /name="caption"/);
assert.match(photos, /maxlength="140"/);
const photosCamera = (photos.match(/<input[^>]*data-photo-camera-input[^>]*>/) || [])[0] || "";
const photosLibrary = (photos.match(/<input[^>]*data-photo-library-input[^>]*>/) || [])[0] || "";
assert.match(photosCamera, /accept="image\/jpeg,image\/png,image\/webp,video\/mp4,video\/quicktime,video\/webm"/);
assert.match(photosCamera, /capture="environment"/);
assert.equal(/\bmultiple\b/.test(photosCamera), false);
assert.match(photosLibrary, /accept="image\/jpeg,image\/png,image\/webp,video\/mp4,video\/quicktime,video\/webm"/);
assert.match(photosLibrary, /\bmultiple\b/);
assert.equal(photosLibrary.includes("capture="), false);
assertGoogleTag(photos, "photos/index.html");
assert.equal(photos.includes("noindex"), false);
const photosHeader = photos.slice(photos.indexOf("<header"), photos.indexOf("</header>"));
assert.equal(photosHeader.includes('href="/photos'), false);
assert.equal(photosHeader.includes('href="/repair'), false);
const photosJs = read("photos.js");
assert.match(photosJs, /MAX_EDGE = 2000/);
assert.match(photosJs, /JPEG_QUALITY = 0.85/);
assert.match(photosJs, /MAX_PHOTO_BYTES = 5000000/);
assert.match(photosJs, /MAX_VIDEO_BYTES = 52428800/);
assert.match(photosJs, /\/api\/photos/);
assert.match(photosJs, /\/api\/photos\/video/);
assert.match(photosJs, /fresh=1/);
assert.match(photosJs, /Load more|data-photos-more/);
assert.match(photos, /Load more/);
assert.match(photosJs, /playsinline/);
assert.match(photosJs, /#t=0.1/);
assert.match(photos, /50 MB/);
assert.match(photos, /Metadata is stripped automatically before posting/);
assert.equal(photos.includes("Videos upload as you chose them"), false);
assert.match(photosJs, /createObjectURL/);
assert.equal(photos.includes("—"), false);
assert.equal(photos.includes("–"), false);

const sitemap = read("sitemap.xml");
assert.equal((sitemap.match(/<loc>/g) || []).length, pages.length + 1);
assert.equal(sitemap.includes("404"), false);
assert.equal(sitemap.includes("/repair"), false);
assert.match(sitemap, /<loc>https:\/\/seaclusion\.house\/photos\/<\/loc>/);
for (const page of pages) {
  assert.match(sitemap, new RegExp(`<loc>https://seaclusion\\.house${page.path.replaceAll("/", "\\/")}</loc>`));
}
const robots = read("robots.txt");
assert.match(robots, /User-agent: \*/);
assert.match(robots, /Allow: \//);
assert.match(robots, /Sitemap: https:\/\/seaclusion\.house\/sitemap\.xml/);
assert.match(home, /"url":"https:\/\/seaclusion\.house\/"/);

console.log(`passed ${pages.length} pages`);
