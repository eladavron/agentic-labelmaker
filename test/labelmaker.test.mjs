import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rasterize, feed } from "../src/l11.mjs";
import { loadCatalog, geometry, expandSegments } from "../src/config.mjs";
import { composeStrip, applyOffsets, checkInk, renderFaces, rotateDesignToStrip, cropToArea, deadZones } from "../src/render.mjs";
import { create as nativeDriver } from "../src/drivers/marklife-l11-ble.mjs";
import { create as thermalLabelDriver, resolveMedia } from "../src/drivers/thermal-label.mjs";

const blank = (width, height) => ({ width, height, bits: new Uint8Array(width * height) });
const count = (img) => img.bits.reduce((a, b) => a + b, 0);
const tpl = (o) => ({ cornerRadiusMm: 1.5, safeMarginMm: 1, orientation: "along", stock: "die-cut", advance: "gap", gapMm: 0, ...o });
const cable = tpl({ id: "cable", heightMm: 12.5, safeMarginMm: 1.5, segments: [{ role: "face", lengthMm: 37, repeat: 2 }, { role: "tail", lengthMm: 35, heightMm: 7 }] });
const p15 = { dotsPerMm: 8, headDots: 96, density: 2, densityRange: { command: "thickness" } };

test("every shipped template and printer profile is valid", () => {
  const { templates, printers } = loadCatalog();
  assert.ok(templates.size > 0 && printers.size > 0);
  for (const t of templates.values()) assert.ok(geometry(tpl(t)).faces.length > 0, t.id);
});

test("repeat expands segments and faces are laid out in feed order", () => {
  assert.equal(expandSegments(cable.segments).length, 3);
  const g = geometry(cable);
  assert.deepEqual(g.faces.map((f) => f.x), [0, 37]);
  assert.equal(g.printLengthMm, 74);
  assert.equal(g.totalMm, 109);
});

test("rasterize rotates 90° CW: design column -> printer row, design bottom -> first bit", () => {
  const strip = blank(3, 10);
  strip.bits[0] = 1; // top-left
  strip.bits[9 * 3 + 2] = 1; // bottom-right
  const r = rasterize(strip);
  assert.equal(r.bytesPerRow, 2);
  assert.deepEqual([...r.data.subarray(0, 2)], [0x00, 0x40]);
  assert.deepEqual([...r.data.subarray(4, 6)], [0x80, 0x00]);
});

test("composeStrip places one face per face segment and stops before the tail", () => {
  const face = blank(296, 100);
  face.bits[0] = 1;
  const strip = composeStrip([face, face], cable, 8);
  assert.equal(strip.width, 592);
  assert.equal(strip.bits[296], 1);
  assert.equal(count(strip), 2);
});

test("data-faces gives faces their own content; untagged content prints everywhere", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 37 12.5" data-faces="front,back">
    <rect x="2" y="2" width="2" height="2"/>
    <g data-face="front"><rect x="10" y="2" width="2" height="2"/></g>
    <g data-face="back"><rect x="20" y="2" width="2" height="2"/><rect x="25" y="2" width="2" height="2"/></g>
  </svg>`;
  const { faces, warnings } = renderFaces(svg, cable, p15);
  assert.deepEqual(warnings, []);
  assert.equal(count(faces[0]), 2 * 16 * 16);
  assert.equal(count(faces[1]), 3 * 16 * 16);
});

test("a face with rotate: 180 is printed upside down", () => {
  const t = tpl({ id: "flip", heightMm: 10, segments: [{ role: "face", lengthMm: 10 }, { role: "face", lengthMm: 10, rotate: 180 }] });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="1" y="1" width="1" height="1"/></svg>`;
  const { faces } = renderFaces(svg, t, p15);
  const at = (f, x, y) => f.bits[y * f.width + x];
  assert.equal(at(faces[0], 8, 8), 1);
  assert.equal(at(faces[1], 79 - 8, 79 - 8), 1);
});

test("leadingEdge: right turns each face 180° but keeps faces where they physically are", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 37 12.5"><rect x="1" y="1" width="1" height="1"/></svg>`;
  const normal = renderFaces(svg, cable, p15).faces;
  const flipped = renderFaces(svg, cable, { ...p15, leadingEdge: "right" }).faces;
  assert.equal(flipped.length, 2);
  assert.deepEqual([...flipped[0].bits], [...normal[0].bits].reverse());
  assert.equal(composeStrip(flipped, cable, 8).width, 592);
});

test("designs that read across the tape are rotated (never mirrored) into the strip", () => {
  const d = blank(4, 3); // 4 dots across, 3 along
  d.bits[0] = 1; // design top-left
  d.bits[1] = 1; // one to the right
  const s = rotateDesignToStrip(d);
  assert.deepEqual([s.width, s.height], [3, 4]);
  assert.equal(s.bits[3 * 3 + 0], 1); // top-left -> leading edge, last row
  assert.equal(s.bits[2 * 3 + 0], 1); // its right neighbour -> the row above (rotation, not reflection)
});

test("applyOffsets shifts along and across the tape, dropping overflow", () => {
  const strip = blank(10, 4);
  strip.bits[1 * 10 + 5] = 1;
  const moved = applyOffsets(strip, -0.25, 0.25, 8);
  assert.equal(moved.bits[3 * 10 + 3], 1);
  assert.equal(count(applyOffsets(strip, -1, 0, 8)), 0);
});

test("checkInk reports ink inside the margins", () => {
  const face = blank(296, 100);
  face.bits[50 * 296 + 4] = 1;
  assert.deepEqual(checkInk(face, { left: 12, right: 12, top: 12, bottom: 12 }, 8).overflow, ["left by 1 mm"]);
});

test("cropToArea centers the strip on the printer's exact printable area", () => {
  const t = tpl({ id: "dk", heightMm: 62, segments: [{ role: "face", lengthMm: 29 }] });
  const dpmm = 300 / 25.4;
  const strip = blank(343, 732);
  const area = { acrossDots: 696, alongDots: 271 };
  const c = cropToArea(strip, t, area, dpmm);
  assert.deepEqual([c.width, c.height], [271, 696]);
  assert.deepEqual(deadZones(t, { acrossDots: 732 }, dpmm), { across: 0, lead: 0, trail: 0, totalDots: 343 });
});

test("feed splits long feeds into ESC J commands of at most 255 dots", () => {
  assert.deepEqual([...feed(600)], [0x1b, 0x4a, 255, 0x1b, 0x4a, 255, 0x1b, 0x4a, 90]);
});

test("native P15 byte stream is unchanged (golden snapshot)", async () => {
  const strip = blank(40, 96);
  for (let i = 0; i < strip.bits.length; i += 7) strip.bits[i] = 1;
  const bytes = await nativeDriver(p15).dryRun(strip, { t: { advance: "gap" }, g: {}, density: 2 });
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "fcd4cb0eb819637654a0ffbb1615ad486d21e31da8e990305e6bf9745469b529");
});

test("@thermal-label Marklife driver sends the same raster as the native P15 driver", async () => {
  const strip = blank(296, 100);
  for (let i = 0; i < strip.bits.length; i += 5) strip.bits[i] = 1;
  const job = { t: cable, g: geometry(cable), density: 2 };
  const raster = (b) => Buffer.from(b).subarray(Buffer.from(b).indexOf(Buffer.from([0x1d, 0x76, 0x30])));
  const native = await nativeDriver(p15).dryRun(strip, job);
  const tl = await (await thermalLabelDriver({ ...p15, family: "marklife", deviceKey: "P15", connection: { type: "ble" } })).dryRun(strip, job);
  assert.ok(raster(native).equals(raster(tl)));
});

test("media matching respects device compatibility, explicit ids and stock color", async () => {
  const brother = await import("@thermal-label/brother-ql-core");
  const dymo = await import("@thermal-label/labelmanager-core");
  const tape12 = tpl({ id: "t12", heightMm: 12, stock: "continuous", segments: [{ role: "face", lengthMm: 30 }] });
  const g = geometry(tape12);
  assert.equal(resolveMedia(brother, "brother-ql", tape12, g, { device: brother.DEVICES.PT_P750W }).media.tapeSystem, "tze");
  assert.equal(resolveMedia(brother, "brother-ql", tape12, g, { device: brother.DEVICES.QL_800 }).media.tapeSystem, "dk");
  assert.equal(resolveMedia(brother, "brother-ql", { ...tape12, driverMedia: { "brother-ql": 404 } }, g).media.id, 404);
  assert.match(resolveMedia(dymo, "labelmanager", tape12, g, { device: dymo.DEVICES.LM_280, color: "yellow" }).media.name, /on Yellow/);
});

test("detects the editor the CLI runs in, from terminal variables or injected install paths", async () => {
  const { detectEditor } = await import("../src/open.mjs");
  const id = (env) => detectEditor(env)?.id ?? null;
  assert.equal(id({ TERM_PROGRAM: "vscode" }), "vscode");
  assert.equal(id({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.99.0-insider" }), "vscode-insiders");
  assert.equal(id({ TERM_PROGRAM: "vscode", CURSOR_TRACE_ID: "x" }), "cursor");
  assert.equal(id({ TERM_PROGRAM: "vscode", GIT_ASKPASS: "/Applications/Windsurf.app/Contents/Resources/app/askpass.sh" }), "windsurf");
  assert.equal(id({ TERM_PROGRAM: "zed" }), "zed");
  assert.equal(id({ TERMINAL_EMULATOR: "JetBrains-JediTerm" }), "jetbrains");
  // Agent runtimes hosted by VS Code may only inherit the git askpass helper.
  assert.equal(id({ COPILOT_CLI: "1", GIT_ASKPASS: "C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\5333c1\\resources\\app\\extensions\\git\\dist\\askpass.sh" }), "vscode");
  assert.equal(id({ CLAUDECODE: "1", TERM_PROGRAM: "iTerm.app" }), null);
  assert.equal(id({}), null);
});

test("finds the editor's launcher next to its install before looking on PATH", async () => {
  const { detectEditor, findLauncher } = await import("../src/open.mjs");
  const path = await import("node:path");
  const root = path.join(path.sep, "opt", "Microsoft VS Code");
  const editor = detectEditor({ GIT_ASKPASS: path.join(root, "abc123", "resources", "app", "askpass.sh") });
  const launcher = path.join(root, "bin", "code");
  assert.equal(findLauncher(editor, { platform: "linux", env: {}, exists: (p) => p === launcher }), launcher);
  const onPath = path.join(path.sep, "usr", "local", "bin", "code");
  assert.equal(findLauncher({ ...editor, installHint: undefined }, { platform: "linux", env: { PATH: path.dirname(onPath) }, exists: (p) => p === onPath }), onPath);
  assert.equal(findLauncher(editor, { platform: "linux", env: {}, exists: () => false }), null);
});

test("local <image> files are inlined (and rendered); missing or remote images are reported", async () => {
  const { inlineImages } = await import("../src/render.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "lm-"));
  writeFileSync(path.join(dir, "box.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 37 12.5">
    <image href="box.svg" x="2" y="2" width="4" height="4"/>
    <image href="nope.png" x="10" y="2" width="4" height="4"/>
    <image href="https://example.com/x.svg" x="20" y="2" width="4" height="4"/>
  </svg>`;
  const { svg: out, missing } = inlineImages(svg, dir);
  assert.match(out, /href="data:image\/svg\+xml;base64,/);
  assert.deepEqual(missing, ["nope.png", "https://example.com/x.svg"]);
  const { faces, warnings } = renderFaces(svg, cable, p15, { baseDir: dir });
  assert.equal(count(faces[0]), 32 * 32);
  assert.equal(warnings.filter((w) => w.includes("can't be loaded")).length, 2);
});
