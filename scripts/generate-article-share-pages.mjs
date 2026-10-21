import { promises as fs } from "node:fs";
import path from "node:path";
import { readSupabaseConfig, resolveDomain } from "./lib/site-config.mjs";

const ROOT = process.cwd();
const ARTICLE_TEMPLATE_PATH = path.join(ROOT, "article.html");
const CANONICAL_OUTPUT_DIR = path.join(ROOT, "articoli");
const LEGACY_OUTPUT_DIR = path.join(ROOT, "article");
const OG_IMAGE_OUTPUT_DIR = path.join(ROOT, "assets", "social", "article-og");
const DEFAULT_IMAGE = "https://scola-mia.com/assets/social/og-home.png";
const DEFAULT_OG_IMAGE = { url: DEFAULT_IMAGE, width: 1200, height: 630, type: "image/png" };
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

// WhatsApp scarta in silenzio le anteprime la cui og:image supera i 600KB
// (limite documentato da Meta). Teniamo un margine e scaliamo qualità/larghezza
// finché non rientriamo nel budget: senza questo controllo un articolo con una
// foto pesante viene condiviso senza titolo né immagine.
const OG_MAX_BYTES = 500 * 1024;
const OG_RENDER_VARIANTS = [
  { width: 1200, quality: 80 },
  { width: 1200, quality: 70 },
  { width: 1000, quality: 65 },
  { width: 800, quality: 60 }
];
const SUPABASE_OBJECT_RE = /^(https?:\/\/[^/]+\/storage\/v1)\/object\/(public\/[^?]+)$/i;

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toAbsoluteUrl(value, domain) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("/")) return `https://${domain}${raw}`;
  return `https://${domain}/${raw.replace(/^\/+/, "")}`;
}

function getExtFromContentType(contentType) {
  const raw = String(contentType || "").toLowerCase();
  if (raw.includes("image/jpeg") || raw.includes("image/jpg")) return "jpg";
  if (raw.includes("image/png")) return "png";
  if (raw.includes("image/webp")) return "webp";
  if (raw.includes("image/gif")) return "gif";
  return "jpg";
}

function slugifyArticleTitle(title) {
  return String(title || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function buildUniqueArticleSlugs(articles) {
  const counts = new Map();
  const slugById = new Map();
  const sorted = [...articles].sort((a, b) => {
    const aTime = new Date(a.created_at || a.updated_at || 0).getTime() || 0;
    const bTime = new Date(b.created_at || b.updated_at || 0).getTime() || 0;
    if (aTime !== bTime) return aTime - bTime;
    return String(a.id).localeCompare(String(b.id));
  });

  for (const article of sorted) {
    const base = slugifyArticleTitle(article.title) || "articolo";
    const next = (counts.get(base) || 0) + 1;
    counts.set(base, next);
    slugById.set(article.id, next === 1 ? base : `${base}-${next}`);
  }
  return slugById;
}

function isNoindexSlug(slug) {
  return /\b(prova|test|preview)\b/i.test(String(slug || ""));
}

async function fetchPublishedArticles({ url, key }) {
  const endpoint = new URL(`${url}/rest/v1/articles`);
  endpoint.searchParams.set("select", "id,title,excerpt,image_url,published,created_at,updated_at");
  endpoint.searchParams.set("published", "eq.true");
  endpoint.searchParams.set("order", "updated_at.desc");

  const response = await fetch(endpoint, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`
    }
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Fetch articoli fallita (${response.status}): ${body}`);
  }

  return response.json();
}

async function prepareOgImageDirectory() {
  await fs.mkdir(OG_IMAGE_OUTPUT_DIR, { recursive: true });
  const current = await fs.readdir(OG_IMAGE_OUTPUT_DIR, { withFileTypes: true });
  for (const entry of current) {
    if (entry.isFile()) {
      await fs.rm(path.join(OG_IMAGE_OUTPUT_DIR, entry.name), { force: true });
    }
  }
}

async function prepareCanonicalOutputDirectory(validUuidDirs) {
  await fs.mkdir(CANONICAL_OUTPUT_DIR, { recursive: true });
  const current = await fs.readdir(CANONICAL_OUTPUT_DIR, { withFileTypes: true });
  for (const entry of current) {
    if (!entry.isDirectory()) continue;
    const isUuidDir = UUID_PREFIX_RE.test(entry.name);
    // Le cartelle non-UUID sono gli slug canonici: vengono rigenerate sotto.
    // Le cartelle UUID sono i redirect legacy: vanno eliminate solo se orfane
    // (articolo cancellato o slug cambiato), altrimenti il repo accumula residui.
    if (!isUuidDir || !validUuidDirs.has(entry.name)) {
      await fs.rm(path.join(CANONICAL_OUTPUT_DIR, entry.name), { recursive: true, force: true });
    }
  }
}

async function prepareLegacyOutputDirectory() {
  await fs.mkdir(LEGACY_OUTPUT_DIR, { recursive: true });
  const current = await fs.readdir(LEGACY_OUTPUT_DIR, { withFileTypes: true });
  for (const entry of current) {
    if (entry.isDirectory()) {
      await fs.rm(path.join(LEGACY_OUTPUT_DIR, entry.name), { recursive: true, force: true });
    }
  }
}

function toSupabaseRenderUrl(absoluteUrl, { width, quality }) {
  const match = SUPABASE_OBJECT_RE.exec(absoluteUrl);
  if (!match) return "";
  const [, base, objectPath] = match;
  // Niente param "format": l'endpoint di rendering lo rifiuta con HTTP 400.
  return `${base}/render/image/${objectPath}?width=${width}&quality=${quality}`;
}

async function fetchImageBuffer(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "scola-mia-share-generator/1.0"
    }
  });
  if (!response.ok) throw new Error(`status ${response.status}`);

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().startsWith("image/")) throw new Error("not an image content-type");

  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error("empty image");
  return { buffer, contentType };
}

function readJpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buffer.length) {
    if (buffer[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buffer[i + 1];
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = buffer.readUInt16BE(i + 5);
      const width = buffer.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    const hasNoPayload = marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7);
    if (hasNoPayload) {
      i += 2;
      continue;
    }
    const segmentLength = buffer.readUInt16BE(i + 2);
    if (segmentLength < 2) return null;
    i += 2 + segmentLength;
  }
  return null;
}

function readPngDimensions(buffer) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buffer.length < 24) return null;
  if (signature.some((byte, index) => buffer[index] !== byte)) return null;
  if (buffer.readUInt32BE(12) !== 0x49484452) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function readImageDimensions(buffer, contentType) {
  const type = String(contentType || "").toLowerCase();
  try {
    if (type.includes("image/png")) return readPngDimensions(buffer);
    return readJpegDimensions(buffer);
  } catch {
    return null;
  }
}

async function mirrorArticleImageForOg({ sourceUrl, slug, domain }) {
  const absoluteSource = toAbsoluteUrl(sourceUrl, domain);
  if (!absoluteSource) return DEFAULT_OG_IMAGE;

  // Prima le varianti ridimensionate (solo per immagini su Supabase Storage),
  // poi l'originale come rete di sicurezza per le fonti esterne.
  const candidates = OG_RENDER_VARIANTS.map((variant) => toSupabaseRenderUrl(absoluteSource, variant)).filter(Boolean);
  candidates.push(absoluteSource);

  let chosen = null;
  for (const url of candidates) {
    try {
      const fetched = await fetchImageBuffer(url);
      if (!chosen || fetched.buffer.length < chosen.buffer.length) chosen = { url, ...fetched };
      if (fetched.buffer.length <= OG_MAX_BYTES) {
        chosen = { url, ...fetched };
        break;
      }
    } catch {
      // variante non disponibile: proviamo la successiva
    }
  }

  if (!chosen) {
    console.warn(`OG image mirror failed for "${slug}", fallback to default`);
    return DEFAULT_OG_IMAGE;
  }

  if (chosen.buffer.length > OG_MAX_BYTES) {
    console.warn(
      `OG image for "${slug}" is ${chosen.buffer.length} bytes: oltre il budget di ${OG_MAX_BYTES}, ` +
        "l'anteprima WhatsApp potrebbe non comparire"
    );
  }

  try {
    const ext = getExtFromContentType(chosen.contentType);
    const filename = `${slug}.${ext}`;
    await fs.writeFile(path.join(OG_IMAGE_OUTPUT_DIR, filename), chosen.buffer);
    const dimensions = readImageDimensions(chosen.buffer, chosen.contentType) || { width: 0, height: 0 };
    return {
      url: `https://${domain}/assets/social/article-og/${filename}`,
      width: dimensions.width,
      height: dimensions.height,
      type: `image/${ext === "jpg" ? "jpeg" : ext}`
    };
  } catch (error) {
    console.warn(`OG image write failed for "${slug}", fallback to default:`, error.message || error);
    return DEFAULT_OG_IMAGE;
  }
}

function buildHeadMeta({ title, excerpt, image, canonicalUrl, shareUrl, robotsContent }) {
  const safeTitle = escapeHtml(title || "Articolo");
  const hasDescription = Boolean(String(excerpt || "").trim());
  const safeDescription = hasDescription ? escapeHtml(excerpt) : "";
  const ogImage = image?.url ? image : DEFAULT_OG_IMAGE;
  const safeImage = escapeHtml(ogImage.url);
  const safeImageType = escapeHtml(ogImage.type || "");
  const safeCanonical = escapeHtml(canonicalUrl);
  const safeShareUrl = escapeHtml(shareUrl);

  return [
    `${hasDescription ? `<meta name="description" content="${safeDescription}" />\n  ` : ""}<link rel="canonical" href="${safeCanonical}" />`,
    robotsContent ? `<meta name="robots" content="${escapeHtml(robotsContent)}" />` : "",
    `<meta property="og:type" content="article" />`,
    `<meta property="og:site_name" content="Scola-Mia.com" />`,
    `<meta property="og:locale" content="it_IT" />`,
    `<meta property="og:url" content="${safeShareUrl}" />`,
    `<meta property="og:title" content="${safeTitle}" />`,
    hasDescription ? `<meta property="og:description" content="${safeDescription}" />` : "",
    `<meta property="og:image" content="${safeImage}" />`,
    ogImage.width ? `<meta property="og:image:width" content="${ogImage.width}" />` : "",
    ogImage.height ? `<meta property="og:image:height" content="${ogImage.height}" />` : "",
    safeImageType ? `<meta property="og:image:type" content="${safeImageType}" />` : "",
    `<meta property="og:image:alt" content="${safeTitle}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${safeTitle}" />`,
    hasDescription ? `<meta name="twitter:description" content="${safeDescription}" />` : "",
    `<meta name="twitter:image" content="${safeImage}" />`,
    `<meta name="twitter:image:alt" content="${safeTitle}" />`
  ].filter(Boolean).join("\n  ");
}

function buildCanonicalArticleHtml(template, { title, excerpt, image, canonicalUrl, shareUrl, slug, robotsContent }) {
  const metaBlock = buildHeadMeta({ title, excerpt, image, canonicalUrl, shareUrl, robotsContent });
  let html = template;
  html = html.replace(/\s*<meta name="robots" content="noindex, follow" \/>\s*/i, "\n  ");
  html = html.replace(/\s*<link rel="canonical" href="[^"]+" \/>\s*/i, "\n  ");
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(title)} - scola-mia.com</title>`);
  html = html.replace(/(<link rel="apple-touch-icon-precomposed"[^>]*>\s*)/, `$1  ${metaBlock}\n  `);
  html = html.replace(/<body([^>]*)>/, `<body$1 data-article-slug="${escapeHtml(slug)}">`);
  return html;
}

function buildRedirectHtml({ title, excerpt, image, canonicalUrl, redirectUrl, robotsContent, domain }) {
  const safeTitle = escapeHtml(title || "Articolo");
  const safeRedirect = escapeHtml(redirectUrl);
  const metaBlock = buildHeadMeta({
    title,
    excerpt,
    image,
    canonicalUrl,
    shareUrl: canonicalUrl,
    robotsContent
  });

  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} - scola-mia.com</title>
  <link rel="icon" type="image/svg+xml" href="/assets/favicon-scola-mia.svg" />
  <link rel="apple-touch-icon" sizes="180x180" href="https://${domain}/apple-touch-icon-v2.png" />
  <link rel="apple-touch-icon-precomposed" href="https://${domain}/apple-touch-icon-precomposed-v2.png" />
  <script src="/assets/js/enforce-clean-url.js?v=20261006a"></script>
  <script>document.documentElement.dataset.maintenanceGuard = "pending";</script>
  <script type="module" src="/assets/js/maintenance-guard.js?v=20261006a"></script>
  <style>html[data-maintenance-guard="pending"] body { opacity: 0; }</style>
  <meta http-equiv="refresh" content="0; url=${safeRedirect}" />
  ${metaBlock}
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f3ee; color: #101010; font-family: "IBM Plex Sans", sans-serif; }
    .wrap { padding: 24px; text-align: center; }
    a { color: #0c7ff2; font-weight: 700; }
  </style>
</head>
<body>
  <script src="/assets/js/cookie-consent-bootstrap.js?v=20261006a"></script>
  <div class="wrap">
    <p>Sto aprendo l'articolo...</p>
    <p><a href="${safeRedirect}">Apri articolo</a></p>
  </div>
  <script>window.location.replace(${JSON.stringify(redirectUrl)});</script>
</body>
</html>
`;
}

async function writeLegacyUuidRedirect({ article, slug, canonicalUrl, image, domain }) {
  const legacyFolderName = `${article.id}-${slug}`;
  const folderPath = path.join(CANONICAL_OUTPUT_DIR, legacyFolderName);
  await fs.mkdir(folderPath, { recursive: true });
  await fs.writeFile(
    path.join(folderPath, "index.html"),
    buildRedirectHtml({
      title: article.title,
      excerpt: article.excerpt,
      image,
      canonicalUrl,
      redirectUrl: canonicalUrl.replace(`https://${domain}`, ""),
      robotsContent: "noindex, follow",
      domain
    }),
    "utf8"
  );
}

async function writeArticlesRootRedirect(domain) {
  await fs.mkdir(CANONICAL_OUTPUT_DIR, { recursive: true });
  await fs.writeFile(
    path.join(CANONICAL_OUTPUT_DIR, "index.html"),
    buildRedirectHtml({
      title: "Articoli",
      excerpt: "Archivio articoli di Scola-Mia.com.",
      image: DEFAULT_OG_IMAGE,
      canonicalUrl: `https://${domain}/archivio/`,
      redirectUrl: "/archivio/",
      robotsContent: "noindex, follow",
      domain
    }),
    "utf8"
  );
}

async function main() {
  const domain = await resolveDomain();
  const supabase = await readSupabaseConfig();
  const articles = await fetchPublishedArticles(supabase);
  const slugById = buildUniqueArticleSlugs(articles);
  const articleTemplate = await fs.readFile(ARTICLE_TEMPLATE_PATH, "utf8");

  const slugFor = (article) =>
    slugById.get(article.id) || slugifyArticleTitle(article.title) || "articolo";
  const validUuidDirs = new Set(articles.map((article) => `${article.id}-${slugFor(article)}`));

  await prepareOgImageDirectory();
  await prepareCanonicalOutputDirectory(validUuidDirs);
  await prepareLegacyOutputDirectory();
  await writeArticlesRootRedirect(domain);

  for (const article of articles) {
    const slug = slugFor(article);
    const canonicalUrl = `https://${domain}/articoli/${slug}/`;
    const image = await mirrorArticleImageForOg({ sourceUrl: article.image_url, slug, domain });
    const robotsContent = isNoindexSlug(slug) ? "noindex, follow" : "index, follow";

    const canonicalFolder = path.join(CANONICAL_OUTPUT_DIR, slug);
    await fs.mkdir(canonicalFolder, { recursive: true });
    await fs.writeFile(
      path.join(canonicalFolder, "index.html"),
      buildCanonicalArticleHtml(articleTemplate, {
        title: article.title,
        excerpt: article.excerpt,
        image,
        canonicalUrl,
        shareUrl: canonicalUrl,
        slug,
        robotsContent
      }),
      "utf8"
    );

    const legacyFolder = path.join(LEGACY_OUTPUT_DIR, slug);
    await fs.mkdir(legacyFolder, { recursive: true });
    await fs.writeFile(
      path.join(legacyFolder, "index.html"),
      buildRedirectHtml({
        title: article.title,
        excerpt: article.excerpt,
        image,
        canonicalUrl,
        redirectUrl: `/articoli/${encodeURIComponent(slug)}/`,
        robotsContent: "noindex, follow",
        domain
      }),
      "utf8"
    );

    await writeLegacyUuidRedirect({ article, slug, canonicalUrl, image, domain });
  }

  console.log(`Article pages generated: ${articles.length}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
