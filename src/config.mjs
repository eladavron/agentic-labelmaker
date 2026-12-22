import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PRINTERS_DIR = path.join(ROOT, "printers");
export const TEMPLATES_DIR = path.join(ROOT, "templates");
export const COLORS_PATH = path.join(ROOT, "colors.json");
export const USER_CONFIG_PATH = process.env.LABELMAKER_CONFIG
  ? path.resolve(process.env.LABELMAKER_CONFIG)
  : path.join(ROOT, "labelmaker.config.json");

export const FAMILIES = {
  marklife: { node: "@thermal-label/marklife-node", core: "@thermal-label/marklife-core", printerClass: "MarklifePrinter" },
  "brother-ql": { node: "@thermal-label/brother-ql-node", core: "@thermal-label/brother-ql-core", printerClass: "BrotherQLPrinter" },
  labelwriter: { node: "@thermal-label/labelwriter-node", core: "@thermal-label/labelwriter-core", printerClass: "LabelWriterPrinter" },
  labelmanager: { node: "@thermal-label/labelmanager-node", core: "@thermal-label/labelmanager-core", printerClass: "DymoPrinter" },
};

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));

function readDir(dir) {
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const o = readJson(path.join(dir, f));
    if (o.id !== path.basename(f, ".json")) throw new Error(`${path.relative(ROOT, path.join(dir, f))}: id "${o.id}" must match the file name`);
    out.set(o.id, o);
  }
  return out;
}

/** Shared catalog: printer profiles, label templates and the stock color palette. */
export function loadCatalog() {
  const templates = readDir(TEMPLATES_DIR);
  for (const t of templates.values()) validateTemplate(t);
  return { printers: readDir(PRINTERS_DIR), templates, colors: readJson(COLORS_PATH) };
}

function validateTemplate(t) {
  const faces = expandSegments(t.segments).filter((s) => s.role === "face");
  if (!faces.length) throw new Error(`template ${t.id}: needs at least one "face" segment`);
  if (new Set(faces.map((s) => s.lengthMm)).size > 1) throw new Error(`template ${t.id}: all face segments must have the same lengthMm`);
}

export function expandSegments(segments) {
  return segments.flatMap(({ repeat = 1, ...s }) => Array.from({ length: repeat }, () => ({ ...s })));
}

export function readUserConfig() {
  return existsSync(USER_CONFIG_PATH) ? readJson(USER_CONFIG_PATH) : null;
}

/**
 * Full runtime config = catalog + personal config, with the printer resolved to one flat object.
 * `requireUser: false` lets catalog-only commands (templates --all, printers) run before `init`.
 */
export async function loadConfig({ requireUser = true } = {}) {
  const catalog = loadCatalog();
  const user = readUserConfig();
  if (!user && requireUser) {
    throw new Error(`No ${path.basename(USER_CONFIG_PATH)} found. Run "node src/cli.mjs init" (or copy labelmaker.config.example.json).`);
  }
  const colors = { ...catalog.colors, ...(user?.colors ?? {}) };
  const rolls = user?.rolls ?? [];
  for (const r of rolls) {
    if (!catalog.templates.has(r.template)) throw new Error(`${path.basename(USER_CONFIG_PATH)}: roll references unknown template "${r.template}"`);
    for (const c of r.colors) if (!colors[c]) throw new Error(`${path.basename(USER_CONFIG_PATH)}: unknown color "${c}" (add it to "colors")`);
  }
  const printer = user ? await resolvePrinter(user.printer ?? {}, catalog) : null;
  return { ...catalog, colors, rolls, printer, user };
}

export async function resolvePrinter(p, catalog) {
  let profile = {};
  if (p.profile) {
    profile = catalog.printers.get(p.profile);
    if (!profile) throw new Error(`Unknown printer profile "${p.profile}". Available: ${[...catalog.printers.keys()].join(", ")}`);
  } else if (!p.family) {
    throw new Error(`printer needs "profile" (one of: ${[...catalog.printers.keys()].join(", ")}) or "family" + "deviceKey"`);
  }
  const merged = { driver: "thermal-label", status: "untested", sync: "none", ...profile, ...p };
  merged.id = profile.id ?? `${merged.family}/${merged.deviceKey}`;
  merged.model = profile.name ?? merged.deviceKey;
  if (p.name && !p.connection) merged.connection = { type: "ble", name: p.name };
  merged.connection ??= profile.connection ?? (merged.driver === "marklife-l11-ble" ? { type: "ble" } : { type: "usb" });

  if (merged.family && merged.deviceKey && (merged.dotsPerMm === undefined || merged.headDots === undefined)) {
    const dev = await registryDevice(merged.family, merged.deviceKey);
    const engine = dev.engines?.[0] ?? {};
    merged.dotsPerMm ??= engine.dpi ? engine.dpi / 25.4 : undefined;
    merged.headDots ??= engine.headDots;
    merged.model = profile.name ?? dev.name;
    if (!profile.status) merged.status = dev.support?.status === "verified" ? "expected" : "untested";
  }
  if (!merged.dotsPerMm) throw new Error(`printer ${merged.id}: dotsPerMm is unknown`);
  merged.feedOffsetMm ??= 0;
  merged.crossOffsetMm ??= 0;
  merged.densityRange = profile.density ?? { min: 1, max: 3 };
  merged.density = typeof p.density === "number" ? p.density : (profile.density?.default ?? 2);
  return merged;
}

export async function loadFamily(family) {
  const f = FAMILIES[family];
  if (!f) throw new Error(`Unknown thermal-label family "${family}". Known: ${Object.keys(FAMILIES).join(", ")}`);
  try {
    return { ...f, core: await import(f.core), node: () => import(f.node) };
  } catch (e) {
    throw new Error(`Driver package ${f.core} is not installed (npm install ${f.node}): ${e.message}`);
  }
}

export async function registryDevice(family, key) {
  const { core } = await loadFamily(family);
  const dev = core.DEVICES?.[key] ?? core.findDevice?.(key);
  if (!dev) throw new Error(`No ${family} device "${key}". Run "node src/cli.mjs printers --all --family ${family}".`);
  return dev;
}

/** Template + roll settings (colors, calibration, density) from the personal config. */
export function getTemplate(cfg, id) {
  const t = cfg.templates.get(id);
  if (!t) {
    const owned = cfg.rolls.map((r) => r.template);
    throw new Error(`Unknown template "${id}". ${owned.length ? `Your rolls: ${owned.join(", ")}. ` : ""}Catalog: ${[...cfg.templates.keys()].join(", ")}`);
  }
  const roll = cfg.rolls.find((r) => r.template === id);
  const stock = t.stock ?? "die-cut";
  return {
    cornerRadiusMm: 1.5,
    safeMarginMm: 1,
    gapMm: 0,
    orientation: "along",
    advance: stock === "continuous" ? "feed" : "gap",
    ...t,
    stock,
    segments: expandSegments(t.segments),
    owned: !!roll,
    colors: roll?.colors ?? Object.keys(cfg.colors),
    calibration: { feedOffsetMm: roll?.feedOffsetMm ?? 0, crossOffsetMm: roll?.crossOffsetMm ?? 0 },
    density: roll?.density,
  };
}

/** Geometry in mm, segments laid out in feed order. `face` is the design size (orientation-aware). */
export function geometry(t) {
  let x = 0;
  const segments = expandSegments(t.segments).map((s, i) => {
    const h = s.heightMm ?? t.heightMm;
    const seg = { ...s, index: i, x, y: (t.heightMm - h) / 2, w: s.lengthMm, h };
    x += s.lengthMm;
    return seg;
  });
  const faces = segments.filter((s) => s.role === "face");
  const lastFace = faces[faces.length - 1];
  const faceLength = faces[0].w;
  const across = t.orientation === "across";
  return {
    totalMm: x,
    heightMm: t.heightMm,
    segments,
    faces,
    faceLength,
    face: across ? { w: t.heightMm, h: faceLength } : { w: faceLength, h: t.heightMm },
    printLengthMm: lastFace.x + lastFace.w,
  };
}

export function describeTemplate(t, roll) {
  const g = geometry(t);
  const segs = expandSegments(t.segments)
    .map((s) => `${s.role} ${s.lengthMm}${s.heightMm ? `x${s.heightMm}` : ""}${s.rotate ? " (180°)" : ""}`)
    .join(" | ");
  const flags = [t.stock === "continuous" ? "continuous" : null, t.orientation === "across" ? "reads across" : null, t.status === "verified" ? "verified" : null]
    .filter(Boolean)
    .join(", ");
  const colors = roll ? ` · your colors: ${roll.colors.join(", ")}` : "";
  return `${t.id.padEnd(24)} ${t.name}\n${"".padEnd(25)}design ${g.face.w} x ${g.face.h} mm · ${segs}${flags ? ` · ${flags}` : ""}${colors}`;
}
