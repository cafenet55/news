// دریافت مطالب کانال تلگرام کافی‌نت طلوع و ذخیره در posts.json
// این اسکریپت روی سرورهای GitHub (خارج از ایران) اجرا می‌شود، پس فیلترینگ روی آن اثر ندارد.
// بدون هیچ وابستگی خارجی — فقط Node.js 18 به بالا.

import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHANNEL = "CafeNet55";
const FEED_URL = `https://t.me/s/${CHANNEL}`;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSTS_FILE = path.join(ROOT, "posts.json");
const IMG_DIR = path.join(ROOT, "images", "news");
const IMG_REL = "images/news";
const PAGES = 3;          // هر صفحه حدود ۲۰ پست — مجموع حدود ۶۰ پست آخر
const MAX_POSTS = 200;    // حداکثر پست نگهداری‌شده در posts.json
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/* ---------------- ابزارهای متن و HTML ---------------- */

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  laquo: "«", raquo: "»", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

function decodeEntities(s) {
  return String(s || "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X"
        ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

function stripTags(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]*>/g, "")
  ).replace(/[ \t]+/g, " ").trim();
}

// فقط تگ‌های بی‌خطر متن پست نگه داشته می‌شوند؛ بقیه حذف می‌شوند.
const ALLOWED = new Set([
  "b", "strong", "i", "em", "u", "s", "strike", "del",
  "a", "br", "code", "pre", "blockquote", "span", "sub", "sup",
]);

function safeHref(href) {
  let h = decodeEntities(href || "").trim();
  if (h.startsWith("//")) h = "https:" + h;
  else if (h.startsWith("/")) h = "https://t.me" + h;
  return /^https?:\/\//i.test(h) ? h : null;
}

function sanitizeHtml(html) {
  let out = "";
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[5] !== undefined) { out += m[5]; continue; } // متن (entityها سر جایشان می‌مانند)
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const attrs = m[3] || "";
    if (!ALLOWED.has(tag)) continue;
    if (tag === "br") { out += "<br>"; continue; }
    if (closing) { out += `</${tag}>`; continue; }
    if (tag === "a") {
      const hrefM = /href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'/.exec(attrs);
      const href = safeHref(hrefM ? (hrefM[1] ?? hrefM[2]) : "");
      if (!href) continue;
      out += `<a href="${href.replace(/"/g, "&quot;")}" target="_blank" rel="noopener">`;
      continue;
    }
    // ایموجی‌های تلگرام داخل <i class="emoji"><b>😀</b></i> هستند؛ متن‌شان می‌ماند.
    out += `<${tag}>`;
  }
  return out.trim();
}

function bgUrl(style) {
  const m = /url\(['"]?([^'")]+)['"]?\)/.exec(style || "");
  return m ? safeHref(m[1]) : null;
}

function attr(tagHtml, name) {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"|${name}\\s*=\\s*'([^']*)'`).exec(tagHtml || "");
  return m ? decodeEntities(m[1] ?? m[2]) : null;
}

// محتوای داخلی اولین عنصری که کلاس داده‌شده را دارد (با شمارش تگ‌های هم‌نوع تودرتو)
function innerByClass(html, className) {
  const openRe = new RegExp(
    `<([a-zA-Z][a-zA-Z0-9]*)\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, "i");
  const m = openRe.exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  const start = m.index + m[0].length;
  const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*?(/?)>`, "gi");
  tagRe.lastIndex = start;
  let depth = 1, t;
  while ((t = tagRe.exec(html)) !== null) {
    if (t[2] === "/") continue;
    depth += t[1] === "/" ? -1 : 1;
    if (depth === 0) return html.slice(start, t.index);
  }
  return html.slice(start);
}

function openingTagByClass(html, className) {
  const m = new RegExp(
    `<[a-zA-Z][a-zA-Z0-9]*\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, "i").exec(html);
  return m ? m[0] : null;
}

/* ---------------- تجزیه پست‌ها ---------------- */

function parsePosts(html) {
  const posts = [];
  // هر پست با data-post="CafeNet55/123" شروع می‌شود؛ صفحه را از همین‌جا تکه می‌کنیم.
  const marker = /data-post="([^"]+)"/g;
  const starts = [];
  let m;
  while ((m = marker.exec(html)) !== null) {
    starts.push({ index: m.index, post: m[1] });
  }
  for (let i = 0; i < starts.length; i++) {
    const block = html.slice(
      starts[i].index,
      i + 1 < starts.length ? starts[i + 1].index : html.length);
    const postPath = starts[i].post;
    const id = parseInt(postPath.split("/")[1] || "0", 10);
    if (!id) continue;

    const p = {
      id,
      link: `https://t.me/${postPath}`,
      forwarded: null,
      photos: [],
      video: null,
      audio: null,
      doc: null,
      preview: null,
      textHtml: "",
      textPlain: "",
      date: null,
      views: null,
    };

    const fwd = innerByClass(block, "tgme_widget_message_forwarded_from_name");
    if (fwd) p.forwarded = stripTags(fwd) || null;

    const photoRe = /<a\b[^>]*class="[^"]*\btgme_widget_message_photo_wrap\b[^"]*"[^>]*>/gi;
    let pm;
    while ((pm = photoRe.exec(block)) !== null) {
      const u = bgUrl(attr(pm[0], "style"));
      if (u && !p.photos.includes(u)) p.photos.push(u);
    }
    const stickerTag = openingTagByClass(block, "tgme_widget_message_sticker");
    const sticker = stickerTag && safeHref(attr(stickerTag, "src"));
    if (sticker && !p.photos.includes(sticker)) p.photos.push(sticker);

    const videoTag = /<video\b[^>]*>/i.exec(block);
    if (videoTag) {
      let src = attr(videoTag[0], "src");
      if (!src) {
        const sourceTag = /<source\b[^>]*>/i.exec(block);
        if (sourceTag) src = attr(sourceTag[0], "src");
      }
      const thumbTag = openingTagByClass(block, "tgme_widget_message_video_thumb");
      p.video = {
        src: safeHref(src),
        poster: thumbTag ? bgUrl(attr(thumbTag, "style")) : null,
      };
    }

    const audioTag = /<audio\b[^>]*>/i.exec(block);
    if (audioTag) p.audio = safeHref(attr(audioTag[0], "src"));

    const docTitle = innerByClass(block, "tgme_widget_message_document_title");
    if (docTitle) {
      const extra = innerByClass(block, "tgme_widget_message_document_extra");
      p.doc = {
        title: stripTags(docTitle),
        extra: extra ? stripTags(extra) : "",
      };
    }

    const pvTag = openingTagByClass(block, "tgme_widget_message_link_preview");
    if (pvTag) {
      const pvImgTag =
        openingTagByClass(block, "link_preview_image") ||
        openingTagByClass(block, "link_preview_right_image");
      const pvTitle = innerByClass(block, "link_preview_title");
      const pvDesc = innerByClass(block, "link_preview_description");
      p.preview = {
        href: safeHref(attr(pvTag, "href")) || p.link,
        img: pvImgTag ? bgUrl(attr(pvImgTag, "style")) : null,
        title: pvTitle ? stripTags(pvTitle) : "",
        desc: pvDesc ? stripTags(pvDesc) : "",
      };
    }

    const textHtmlRaw = innerByClass(block, "tgme_widget_message_text");
    if (textHtmlRaw) {
      p.textHtml = sanitizeHtml(textHtmlRaw);
      p.textPlain = stripTags(textHtmlRaw);
    }

    const timeM = /<time\b[^>]*datetime="([^"]+)"/i.exec(block);
    if (timeM) p.date = timeM[1];

    const views = innerByClass(block, "tgme_widget_message_views");
    if (views) p.views = stripTags(views) || null;

    if (p.textPlain || p.photos.length || p.video || p.doc || p.audio) {
      posts.push(p);
    }
  }
  return posts; // قدیمی به جدید، همان ترتیبی که تلگرام می‌دهد
}

/* ---------------- دانلود عکس‌ها روی خود سایت ---------------- */

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

function extOf(url, contentType) {
  const fromUrl = /\.([a-zA-Z0-9]{2,5})(?:\?|$)/.exec(url || "");
  if (fromUrl) return fromUrl[1].toLowerCase().replace("jpeg", "jpg");
  if (contentType && contentType.includes("png")) return "png";
  if (contentType && contentType.includes("webp")) return "webp";
  if (contentType && contentType.includes("gif")) return "gif";
  return "jpg";
}

// عکس را در images/news ذخیره می‌کند و مسیر نسبی‌اش را برمی‌گرداند تا از
// خود github.io لود شود و در ایران بدون فیلترشکن باز شود.
async function localizeImage(url, nameBase) {
  if (!url || !/^https:\/\//i.test(url)) return url;
  // اگر از قبل دانلود شده باشد، دوباره دانلود نمی‌کنیم.
  for (const ext of ["jpg", "png", "webp", "gif"]) {
    const rel = `${IMG_REL}/${nameBase}.${ext}`;
    if (await exists(path.join(ROOT, rel))) return rel;
  }
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) throw new Error("bad size");
    const rel = `${IMG_REL}/${nameBase}.${extOf(url, res.headers.get("content-type"))}`;
    await writeFile(path.join(ROOT, rel), buf);
    return rel;
  } catch (e) {
    console.warn(`عکس دانلود نشد (${nameBase}): ${e.message} — لینک اصلی می‌ماند`);
    return url;
  }
}

async function localizePostImages(p) {
  p.photos = await Promise.all(
    p.photos.map((u, i) => localizeImage(u, `${p.id}-${i + 1}`)));
  if (p.video && p.video.poster) {
    p.video.poster = await localizeImage(p.video.poster, `${p.id}-video`);
  }
  if (p.preview && p.preview.img) {
    p.preview.img = await localizeImage(p.preview.img, `${p.id}-preview`);
  }
}

/* ---------------- اجرا ---------------- */

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "fa,en;q=0.8" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} برای ${url}`);
  return res.text();
}

async function main() {
  await mkdir(IMG_DIR, { recursive: true });

  // پست‌های قبلی حفظ می‌شوند تا آرشیو روی سایت بماند.
  let previous = [];
  try {
    const old = JSON.parse(await readFile(POSTS_FILE, "utf8"));
    if (Array.isArray(old.posts)) previous = old.posts;
  } catch { /* اولین اجرا */ }

  const byId = new Map(previous.map((p) => [p.id, p]));

  let before = null;
  let fetched = 0;
  for (let page = 0; page < PAGES; page++) {
    const url = FEED_URL + (before ? `?before=${before}` : "");
    const html = await fetchPage(url);
    const posts = parsePosts(html);
    if (!posts.length) {
      if (page === 0) throw new Error("هیچ پستی از تلگرام خوانده نشد");
      break;
    }
    for (const p of posts) {
      await localizePostImages(p);
      byId.set(p.id, p);
      fetched++;
    }
    const oldest = Math.min(...posts.map((p) => p.id));
    if (before !== null && oldest >= before) break;
    before = oldest;
  }

  const posts = [...byId.values()]
    .sort((a, b) => b.id - a.id)          // جدیدترین اول
    .slice(0, MAX_POSTS);

  const data = {
    channel: CHANNEL,
    updatedAt: new Date().toISOString(),
    posts,
  };
  await writeFile(POSTS_FILE, JSON.stringify(data, null, 1) + "\n", "utf8");
  console.log(
    `تمام شد: ${fetched} پست خوانده شد، مجموع ${posts.length} پست در posts.json ذخیره شد.`);
}

main().catch((e) => {
  console.error("خطا:", e.message);
  process.exit(1);
});
