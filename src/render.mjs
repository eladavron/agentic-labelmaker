import { Resvg } from "@resvg/resvg-js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { geometry } from "./config.mjs";
import { resvgFontOptions } from "./fonts.mjs";

const PREVIEW_DOT_PX = 3; // preview pixels per printer dot

/** Read hints from the root <svg>: data-template, data-color, data-faces, data-calibration, viewBox. */
export function svgHints(svg) {
  const root = svg.match(/<svg\b[^>]*>/i)?.[0] ?? "";
  const attr = (n) => root.match(new RegExp(`\\b${n}\\s*=\\s*"([^"]*)"`, "i"))?.[1];
  const vb = attr("viewBox")?.trim().split(/[\s,]+/).map(Number);
  const faces = attr("data-faces")?.split(/[\s,]+/).filter(Boolean);
  return {
    template: attr("data-template"),
    color: attr("data-color"),
    calibration: attr("data-calibration") === "true",
    viewBox: vb?.length === 4 ? vb : null,
    faces: faces?.length ? faces : null,
    usesFaceGroups: /\bdata-face\s*=/.test(svg.replace(/<!--[\s\S]*?-->/g, "")),
  };
}

/** Keep only content for one named face: drops elements whose data-face doesn't include `name`. */
export function selectFace(svg, name) {
  const doc = new DOMParser({ onError: () => {} }).parseFromString(svg, "image/svg+xml");
  const drop = [];
  const walk = (node) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const v = c.getAttribute("data-face");
      if (v && !v.split(/[\s,]+/).includes(name)) drop.push(c);
      else walk(c);
    }
  };
  walk(doc.documentElement);
  for (const n of drop) n.parentNode.removeChild(n);
  return new XMLSerializer().serializeToString(doc);
}

const MIME = { ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

/**
 * Inline local `<image href="...">` files (relative to `baseDir`) as data: URIs so they render.
 * Remote URLs are never fetched. Returns { svg, missing }.
 */
export function inlineImages(svg, baseDir) {
  if (!/<image\b/i.test(svg)) return { svg, missing: [] };
  const doc = new DOMParser({ onError: () => {} }).parseFromString(svg, "image/svg+xml");
  const missing = [];
  const images = doc.getElementsByTagName("image");
  for (let i = 0; i < images.length; i++) {
    const el = images[i];
    const attr = el.hasAttribute("href") ? "href" : "xlink:href";
    const href = el.getAttribute(attr);
    if (!href || href.startsWith("data:")) continue;
    const local = !/^[a-z][a-z0-9+.-]*:/i.test(href) || /^file:/i.test(href);
    const file = local ? path.resolve(baseDir ?? process.cwd(), decodeURI(href.replace(/^file:\/\/\/?/i, ""))) : null;
    const mime = file && MIME[path.extname(file).toLowerCase()];
    if (!file || !mime || !existsSync(file)) {
      missing.push(href);
      continue;
    }
    el.setAttribute(attr, `data:${mime};base64,${readFileSync(file).toString("base64")}`);
  }
  return { svg: new XMLSerializer().serializeToString(doc), missing };
}

/** Rasterize an SVG to exactly w×h dots. Returns { width, height, bits } with 1 = ink. */
export function rasterizeSvg(svg, w, h, { dither = false, threshold = 128 } = {}) {
  const img = new Resvg(svg, {
    fitTo: { mode: "width", value: w },
    background: "#ffffff",
    font: resvgFontOptions(),
    shapeRendering: 2,
    textRendering: 1,
  }).render();
  const px = img.pixels; // getter copies the buffer on every access — read it once
  const gray = new Float32Array(w * h).fill(255);
  for (let y = 0; y < Math.min(h, img.height); y++) {
    for (let x = 0; x < Math.min(w, img.width); x++) {
      const i = (y * img.width + x) * 4;
      gray[y * w + x] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    }
  }
  return { width: w, height: h, bits: dither ? floydSteinberg(gray, w, h) : thresholdBits(gray, threshold) };
}

function thresholdBits(gray, cutoff) {
  const bits = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) bits[i] = gray[i] < cutoff ? 1 : 0;
  return bits;
}

function floydSteinberg(gray, w, h) {
  const g = Float32Array.from(gray);
  const bits = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const ltr = y % 2 === 0;
    for (let k = 0; k < w; k++) {
      const x = ltr ? k : w - 1 - k;
      const dir = ltr ? 1 : -1;
      const i = y * w + x;
      const ink = g[i] < 128;
      bits[i] = ink ? 1 : 0;
      const err = g[i] - (ink ? 0 : 255);
      const add = (dx, dy, f) => {
        const nx = x + dx * dir;
        const ny = y + dy;
        if (nx >= 0 && nx < w && ny < h) g[ny * w + nx] += err * f;
      };
      add(1, 0, 7 / 16);
      add(-1, 1, 3 / 16);
      add(0, 1, 5 / 16);
      add(1, 1, 1 / 16);
    }
  }
  return bits;
}

/** Ink bounding box and how far it crosses the given per-side margins (in dots). */
export function checkInk(img, margins, dpmm) {
  const { width: w, height: h, bits } = img;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (bits[y * w + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  if (x1 < 0) return { empty: true, overflow: [], inkBoxMm: null };
  const mm = (px) => +(px / dpmm).toFixed(2);
  const overflow = [];
  if (x0 < margins.left) overflow.push(`left by ${mm(margins.left - x0)} mm`);
  if (y0 < margins.top) overflow.push(`top by ${mm(margins.top - y0)} mm`);
  if (x1 + 1 > w - margins.right) overflow.push(`right by ${mm(x1 + 1 - (w - margins.right))} mm`);
  if (y1 + 1 > h - margins.bottom) overflow.push(`bottom by ${mm(y1 + 1 - (h - margins.bottom))} mm`);
  return { empty: false, overflow, inkBoxMm: { x: mm(x0), y: mm(y0), w: mm(x1 - x0 + 1), h: mm(y1 - y0 + 1) } };
}

/** Design orientation "across" -> strip orientation (x along the tape, y across). A rotation, never a mirror. */
export function rotateDesignToStrip(d) {
  const L = d.height;
  const H = d.width;
  const bits = new Uint8Array(L * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < L; x++) bits[y * L + x] = d.bits[x * d.width + (H - 1 - y)];
  return { width: L, height: H, bits };
}

export function rotate180(img) {
  return { width: img.width, height: img.height, bits: Uint8Array.from(img.bits).reverse() };
}

/**
 * Render every face of a template from one design SVG.
 * Returns faces in strip orientation (one per face segment) plus warnings about the safe area and print head.
 */
export function renderFaces(svg, t, printer, opts = {}) {
  const g = geometry(t);
  const dpmm = printer.dotsPerMm;
  const dw = Math.round(g.face.w * dpmm);
  const dh = Math.round(g.face.h * dpmm);
  const hints = svgHints(svg);
  const warnings = [];
  const inlined = inlineImages(svg, opts.baseDir);
  svg = inlined.svg;
  for (const href of inlined.missing) {
    warnings.push(`Image "${href}" can't be loaded (only local SVG/PNG/JPEG/WebP/GIF files, relative to the design's folder) — it won't print.`);
  }

  if (hints.viewBox) {
    const want = g.face.w / g.face.h;
    const got = hints.viewBox[2] / hints.viewBox[3];
    if (Math.abs(got / want - 1) > 0.01) {
      warnings.push(`viewBox ${hints.viewBox[2]}x${hints.viewBox[3]} doesn't match the ${g.face.w}x${g.face.h} mm design area; it will be stretched/cropped.`);
    }
  }
  if (hints.faces && hints.faces.length !== g.faces.length) {
    warnings.push(`data-faces names ${hints.faces.length} face(s) but ${t.id} has ${g.faces.length}; names are reused in order.`);
  }
  if (!hints.faces && hints.usesFaceGroups) {
    warnings.push(`data-face groups found but the <svg> has no data-faces="..." list, so every group prints on every face.`);
  }

  const across = t.orientation === "across";
  const m = Math.round(t.safeMarginMm * dpmm);
  const names = g.faces.map((_, i) => (hints.faces ? hints.faces[i % hints.faces.length] : null));
  const designs = new Map();
  const checks = [];
  for (const name of new Set(names)) {
    const img = rasterizeSvg(name ? selectFace(svg, name) : svg, dw, dh, opts);
    designs.set(name, img);
    const label = name ? `Face "${name}"` : "Design";
    const safe = checkInk(img, { left: m, right: m, top: m, bottom: m }, dpmm);
    if (safe.empty) warnings.push(`${label} is empty — nothing would be printed.`);
    else if (safe.overflow.length && !hints.calibration) warnings.push(`${label}: ink outside the ${t.safeMarginMm} mm safe area: ${safe.overflow.join(", ")}.`);
    checks.push({ face: name, inkBoxMm: safe.inkBoxMm, overflow: safe.overflow });
  }

  const faces = g.faces.map((seg, i) => {
    let f = designs.get(names[i]);
    if (across) f = rotateDesignToStrip(f);
    // A printer whose labels read with the leading edge on the right needs every face upside down in feed order.
    const turns = ((seg.rotate ?? 0) + (printer.leadingEdge === "right" ? 180 : 0)) % 360;
    if (turns === 180) f = rotate180(f);
    return f;
  });
  return { faces, warnings, checks };
}

/**
 * Unprintable zones of a label for a printer/media, in dots, assuming the printable area is centered:
 * across = each side of the tape, lead/trail = leading/trailing edge of the label (die-cut media with a masked area).
 * `area` = { acrossDots, alongDots } from the driver (either may be null).
 */
export function deadZones(t, area, dpmm) {
  const g = geometry(t);
  const H = Math.round(g.heightMm * dpmm);
  const total = Math.round(g.totalMm * dpmm);
  const across = area?.acrossDots && H > area.acrossDots ? Math.ceil((H - area.acrossDots) / 2) : 0;
  const along = area?.alongDots && total > area.alongDots ? Math.ceil((total - area.alongDots) / 2) : 0;
  return { across, lead: along, trail: along, totalDots: total };
}

/** Warning text if ink falls where this printer/media can't print, else null. */
export function checkPrintableArea(strip, t, area, dpmm) {
  const z = deadZones(t, area, dpmm);
  if (!z.across && !z.lead) return null;
  const trailInStrip = Math.max(0, z.trail - (z.totalDots - strip.width));
  const r = checkInk(strip, { left: z.lead, right: trailInStrip, top: z.across, bottom: z.across }, dpmm);
  if (!r.overflow.length) return null;
  const names = { left: "leading edge", right: "trailing edge", top: "top", bottom: "bottom" };
  const parts = r.overflow.map((o) => o.replace(/^(\w+)/, (s) => names[s] ?? s));
  return `Ink outside the printer's printable area (will not print): ${parts.join(", ")}.`;
}

/** Crop a strip to the centered printable area (for drivers that require exact raster sizes). */
export function cropToArea(strip, t, area, dpmm) {
  const z = deadZones(t, area, dpmm);
  if (!z.across && !z.lead) return strip;
  const H = z.across ? Math.min(strip.height, area.acrossDots) : strip.height;
  const y0 = Math.floor((strip.height - H) / 2);
  const x0 = z.lead ? Math.min(strip.width, Math.floor((z.totalDots - area.alongDots) / 2)) : 0;
  const L = Math.max(0, Math.min(strip.width, z.lead ? x0 + area.alongDots : strip.width) - x0);
  const bits = new Uint8Array(L * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < L; x++) bits[y * L + x] = strip.bits[(y + y0) * strip.width + x + x0];
  return { width: L, height: H, bits };
}

/**
 * Lay faces onto the label strip (x = along the tape from the leading edge, y = across).
 * The strip ends with the last face; trailing unprinted segments (e.g. a cable tail) are skipped.
 */
export function composeStrip(faces, t, dpmm) {
  const g = geometry(t);
  const L = Math.round(g.printLengthMm * dpmm);
  const H = faces[0].height;
  const bits = new Uint8Array(L * H);
  g.faces.forEach((seg, i) => {
    const face = faces[i];
    const x0 = Math.round(seg.x * dpmm);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < face.width && x0 + x < L; x++) bits[y * L + x0 + x] = face.bits[y * face.width + x];
  });
  return { width: L, height: H, bits };
}

/** Apply calibration offsets (mm) by shifting the strip; content shifted off the edge is dropped. */
export function applyOffsets(strip, feedOffsetMm, crossOffsetMm, dpmm) {
  const dx = Math.round(feedOffsetMm * dpmm);
  const dy = Math.round(crossOffsetMm * dpmm);
  if (!dx && !dy) return strip;
  const { width: L, height: H } = strip;
  const bits = new Uint8Array(L * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < L; x++) {
      const sx = x - dx, sy = y - dy;
      if (sx >= 0 && sx < L && sy >= 0 && sy < H) bits[y * L + x] = strip.bits[sy * L + sx];
    }
  return { width: L, height: H, bits };
}

export async function stripToPng(strip) {
  const { width, height, bits } = strip;
  const px = Buffer.alloc(width * height);
  for (let i = 0; i < bits.length; i++) px[i] = bits[i] ? 0 : 255;
  return sharp(px, { raw: { width, height, channels: 1 } }).png({ palette: true, colours: 2 }).toBuffer();
}

export async function pngToStrip(buf) {
  const { data, info } = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  const bits = new Uint8Array(info.width * info.height);
  for (let i = 0; i < bits.length; i++) bits[i] = data[i * info.channels] < 128 ? 1 : 0;
  return { width: info.width, height: info.height, bits };
}

/** RGBA buffer (black ink on white) for drivers that take images. */
export function stripToRgba(strip) {
  const data = new Uint8Array(strip.width * strip.height * 4).fill(255);
  for (let i = 0; i < strip.bits.length; i++) if (strip.bits[i]) data.set([0, 0, 0, 255], i * 4);
  return { width: strip.width, height: strip.height, data };
}

/**
 * Realistic preview: label shape + stock color + exactly the dots that will print, with optional guides
 * (safe area, fold lines, unprintable bands outside the print head). Labels that read across the tape
 * are rotated so the design reads upright.
 */
export async function renderPreview(strip, t, color, printer, { guides = true, caption, area } = {}) {
  const g = geometry(t);
  const dpmm = printer.dotsPerMm;
  const s = dpmm * PREVIEW_DOT_PX; // px per mm
  const pad = 4;
  const LW = (g.totalMm + pad * 2) * s;
  const LH = (g.heightMm + pad * 2) * s;
  const X = (mm) => (pad + mm) * s;
  const Y = (mm) => (pad + mm) * s;
  const r = t.cornerRadiusMm * s;

  const ink = Buffer.alloc(strip.width * strip.height * 4);
  for (let i = 0; i < strip.bits.length; i++) if (strip.bits[i]) ink.writeUInt32BE(0x1a1a1aff, i * 4);
  const inkPng = await sharp(ink, { raw: { width: strip.width, height: strip.height, channels: 4 } })
    .resize(strip.width * PREVIEW_DOT_PX, strip.height * PREVIEW_DOT_PX, { kernel: "nearest" })
    .png()
    .toBuffer();

  let shape;
  if (t.outline) {
    shape = `<path d="${t.outline}" transform="translate(${X(0)} ${Y(0)}) scale(${s})"/>`;
  } else {
    const pieces = g.segments.map((seg) => `<rect x="${X(seg.x)}" y="${Y(seg.y)}" width="${seg.w * s}" height="${seg.h * s}" rx="${r}"/>`);
    // Square off the inner corners where adjacent segments join.
    const joins = g.segments.slice(1).map((seg, i) => {
      const h = Math.min(seg.h, g.segments[i].h);
      return `<rect x="${X(seg.x) - r}" y="${Y((g.heightMm - h) / 2)}" width="${2 * r}" height="${h * s}"/>`;
    });
    shape = [...pieces, ...joins].join("");
  }

  const fill = color.pattern === "checker" ? "url(#checker)" : color.pattern === "holo" ? "url(#holo)" : color.hex;
  const notch = 0.6 * s;
  const notches = t.outline || t.stock === "continuous"
    ? []
    : g.faces.slice(1).filter((f) => g.segments[f.index - 1]?.role === "face").map((seg) =>
        [Y(0), Y(g.heightMm)].map((y, k) => `<path d="M${X(seg.x) - notch} ${y} L${X(seg.x)} ${y + (k ? -notch : notch)} L${X(seg.x) + notch} ${y} Z" fill="#efefef"/>`).join(""),
      );

  const flip = printer.leadingEdge === "right";
  const upright = (x, y) => (flip ? ` transform="rotate(180 ${x} ${y})"` : "");
  const m = t.safeMarginMm;
  const z = deadZones(t, area ?? { acrossDots: printer.headDots }, dpmm);
  const hatch = (x, y, w, h) => `<rect x="${X(x)}" y="${Y(y)}" width="${w * s}" height="${h * s}" fill="url(#hatch)"/>`;
  const deadSvg = [
    ...(z.across ? [hatch(0, 0, g.printLengthMm, z.across / dpmm), hatch(0, g.heightMm - z.across / dpmm, g.printLengthMm, z.across / dpmm)] : []),
    ...(z.lead ? [hatch(0, 0, z.lead / dpmm, g.heightMm), hatch(g.totalMm - z.trail / dpmm, 0, z.trail / dpmm, g.heightMm)] : []),
  ].join("");
  const guideSvg = guides
    ? [
        ...g.segments.slice(1).map((seg) => `<line x1="${X(seg.x)}" y1="${Y(0) - 0.8 * s}" x2="${X(seg.x)}" y2="${Y(g.heightMm) + 0.8 * s}" stroke="#3b82f6" stroke-width="2" stroke-dasharray="8 6"/>`),
        ...g.faces.map((f) => `<rect x="${X(f.x + m)}" y="${Y(m)}" width="${(f.w - 2 * m) * s}" height="${(g.heightMm - 2 * m) * s}" fill="none" stroke="#ef4444" stroke-opacity="0.55" stroke-width="2" stroke-dasharray="5 5"/>`),
        deadSvg,
        ...g.segments
          .filter((seg) => seg.role !== "face")
          .map((seg) => {
            const text = `${seg.role} · not printed`;
            const fs = Math.min(2.4, seg.h * 0.35, (seg.w * 0.9) / (text.length * 0.55));
            return `<text x="${X(seg.x + seg.w / 2)}" y="${Y(g.heightMm / 2) + fs * 0.35 * s}"${upright(X(seg.x + seg.w / 2), Y(g.heightMm / 2))} font-family="Inter" font-size="${fs * s}" fill="#888" text-anchor="middle">${text}</text>`;
          }),
        ...g.faces.filter((f) => f.rotate === 180).map((f) => `<text x="${X(f.x + f.w / 2)}" y="${Y(g.heightMm) + 2.6 * s}"${upright(X(f.x + f.w / 2), Y(g.heightMm) + 2 * s)} font-family="Inter" font-size="${1.8 * s}" fill="#3b82f6" text-anchor="middle">printed 180°</text>`),
      ].join("")
    : "";

  const label = `
    <rect width="${LW}" height="${LH}" fill="#efefef"/>
    <g fill="#9a9a9a" stroke="#9a9a9a" stroke-width="3">${shape}</g>
    <g fill="${fill}">${shape}</g>
    ${notches.join("")}
    <image x="${X(0)}" y="${Y(0)}" width="${strip.width * PREVIEW_DOT_PX}" height="${strip.height * PREVIEW_DOT_PX}" clip-path="url(#label)" xlink:href="data:image/png;base64,${inkPng.toString("base64")}"/>
    ${guideSvg}`;

  const across = t.orientation === "across";
  const bodyW = across ? LH : LW;
  const bodyH = across ? LW : LH;
  const captionLines = caption ? caption.split("\n") : [];
  const captionFont = 1.8 * s;
  const W = Math.max(bodyW, ...captionLines.map((l) => l.length * captionFont * 0.55 + 2 * pad * s));
  const H = bodyH + captionLines.length * captionFont * 1.35 + (captionLines.length ? s : 0);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${Math.ceil(W)}" height="${Math.ceil(H)}" viewBox="0 0 ${W} ${H}">
  <defs>
    <pattern id="checker" width="${2 * s}" height="${2 * s}" patternUnits="userSpaceOnUse"><rect width="${2 * s}" height="${2 * s}" fill="#ffffff"/><rect width="${s}" height="${s}" fill="#e2e2e2"/><rect x="${s}" y="${s}" width="${s}" height="${s}" fill="#e2e2e2"/></pattern>
    <pattern id="hatch" width="${0.8 * s}" height="${0.8 * s}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="${0.8 * s}" height="${0.8 * s}" fill="#ef4444" fill-opacity="0.08"/><line x1="0" y1="0" x2="0" y2="${0.8 * s}" stroke="#ef4444" stroke-opacity="0.45" stroke-width="2"/></pattern>
    <linearGradient id="holo" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6c6ea"/><stop offset="0.25" stop-color="#c9d8ff"/><stop offset="0.5" stop-color="#c7f5e4"/><stop offset="0.75" stop-color="#fff2b8"/><stop offset="1" stop-color="#e3c9ff"/></linearGradient>
    <clipPath id="label">${shape}</clipPath>
  </defs>
  <rect width="${W}" height="${H}" fill="#efefef"/>
  <g transform="${across ? `matrix(0 1 -1 0 ${LH} 0)` : ""}"><g transform="${flip ? `rotate(180 ${LW / 2} ${LH / 2})` : ""}">${label}</g></g>
  ${captionLines.map((l, i) => `<text x="${pad * s}" y="${bodyH + (i + 0.6) * captionFont * 1.35}" font-family="Inter" font-size="${captionFont}" fill="#555">${escapeXml(l)}</text>`).join("")}
</svg>`;

  return new Resvg(svg, { font: resvgFontOptions() }).render().asPng();
}

const escapeXml = (t) => t.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
