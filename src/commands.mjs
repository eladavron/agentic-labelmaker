import { Command } from "commander";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { openForUser } from "./open.mjs";
import path from "node:path";
import {
  ROOT, USER_CONFIG_PATH, FAMILIES, loadConfig, loadCatalog, readUserConfig, resolvePrinter, loadFamily, getTemplate, geometry, describeTemplate,
} from "./config.mjs";
import { svgHints, renderFaces, composeStrip, applyOffsets, stripToPng, pngToStrip, renderPreview, checkPrintableArea, cropToArea } from "./render.mjs";
import { getDriver } from "./drivers/index.mjs";
import { BUNDLED_FONTS, fontFiles } from "./fonts.mjs";

const program = new Command("labelmaker").description("Design, preview and print labels on thermal label printers");
const rel = (p) => path.relative(process.cwd(), p) || ".";
const fail = (msg) => {
  console.error(`✖ ${msg}`);
  process.exit(1);
};
const writeUserConfig = (cfg) => writeFileSync(USER_CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");

// ---------------------------------------------------------------- setup

program
  .command("init")
  .description("Create labelmaker.config.json: choose a printer (profile or any @thermal-label device)")
  .option("-p, --printer <id>", 'printer profile id (see "printers") or <family>:<deviceKey> (see "printers --all")')
  .option("--scan", "scan Bluetooth LE and suggest matching printers")
  .option("--name <ble-name>", "exact Bluetooth LE name of your printer")
  .option("--connection <type>", "ble | usb | tcp | serial (default: the printer's default)")
  .option("--host <host>", "tcp: printer IP / hostname")
  .option("--port <port>", "tcp: port")
  .option("--path <path>", "serial: COM3, /dev/rfcomm0, ...")
  .option("-f, --force", "overwrite an existing config (rolls and calibration are kept)")
  .action(async (o) => {
    const catalog = loadCatalog();
    const existing = readUserConfig();
    if (existing && !o.force && !o.scan) fail(`${rel(USER_CONFIG_PATH)} already exists (use --force to change the printer; rolls are kept).`);

    let suggestion;
    if (o.scan) {
      const { scan } = await import("./transports/ble.mjs");
      const { findDeviceByName } = await import("@thermal-label/marklife-core");
      console.log("Scanning Bluetooth LE for 6 s...");
      const found = await scan({ timeoutMs: 6000 });
      const rows = found
        .map((d) => {
          const profile = [...catalog.printers.values()].find((p) => p.ble?.namePrefixes?.some((x) => d.name.startsWith(x)));
          const reg = profile ? null : findDeviceByName(d.name);
          return { ...d, match: profile ? profile.id : reg ? `marklife:${reg.key}` : null };
        })
        .filter((d) => d.match);
      if (!rows.length) console.log("No known printers found. Is it on and disconnected from its phone app? (USB/network printers: use --printer family:deviceKey)");
      for (const d of rows) console.log(`  ${d.name.padEnd(24)} rssi ${String(d.rssi).padStart(4)}  ->  --printer ${d.match} --name ${d.name}`);
      if (rows.length === 1 && !o.printer) suggestion = rows[0];
      if (!suggestion && !o.printer) process.exit(0); // the BLE stack keeps Node alive otherwise
    }

    const printerArg = o.printer ?? suggestion?.match;
    if (!printerArg) fail('Specify --printer <profile> or <family>:<deviceKey>, or use --scan. Run "printers" to list options.');
    const printer = {};
    if (printerArg.includes(":")) {
      const [family, deviceKey] = printerArg.split(":");
      Object.assign(printer, { family, deviceKey });
    } else {
      printer.profile = printerArg;
    }
    const name = o.name ?? suggestion?.name;
    if (o.connection || o.host || o.path) {
      printer.connection = { type: o.connection ?? (o.host ? "tcp" : o.path ? "serial" : "ble") };
      if (name) printer.connection.name = name;
      if (o.host) printer.connection.host = o.host;
      if (o.port) printer.connection.port = Number(o.port);
      if (o.path) printer.connection.path = o.path;
    } else if (name) {
      printer.name = name;
    }
    const samePrinter = existing?.printer && existing.printer.profile === printer.profile && existing.printer.deviceKey === printer.deviceKey;
    if (samePrinter) {
      printer.feedOffsetMm = existing.printer.feedOffsetMm ?? 0;
      printer.crossOffsetMm = existing.printer.crossOffsetMm ?? 0;
    } else {
      Object.assign(printer, { feedOffsetMm: 0, crossOffsetMm: 0 });
      const stale = (existing?.rolls ?? []).filter((r) => r.calibrated || r.feedOffsetMm || r.crossOffsetMm);
      for (const r of stale) {
        delete r.calibrated;
        delete r.feedOffsetMm;
        delete r.crossOffsetMm;
      }
      if (stale.length) console.log(`  Different printer: cleared calibration for ${stale.length} roll(s) — calibrate them again on this printer.`);
    }
    const resolved = await resolvePrinter(printer, catalog);
    writeUserConfig({ $schema: "./schemas/config.schema.json", ...existing, printer, rolls: existing?.rolls ?? [] });
    console.log(`✔ Wrote ${rel(USER_CONFIG_PATH)}: ${resolved.model} (${resolved.id}, ${resolved.status}) via ${resolved.connection.type}, ${resolved.dotsPerMm.toFixed(2)} dots/mm, head ${resolved.headDots ?? "?"} dots`);
    if (!existing?.rolls?.length) console.log('  Next: add the label rolls you own, e.g.  node src/cli.mjs roll add gap-40x12 -c white,yellow');
    console.log('  Check everything with: node src/cli.mjs doctor');
    process.exit(0);
  });

program
  .command("printers")
  .description("List printer profiles, or every device supported by the installed @thermal-label drivers")
  .option("--all", "list every @thermal-label registry device")
  .option("--family <family>", `limit --all/--media to one family (${Object.keys(FAMILIES).join(", ")})`)
  .option("--media", "list the driver media registry (use with --family)")
  .action(async (o) => {
    const catalog = loadCatalog();
    if (!o.all && !o.media) {
      for (const p of catalog.printers.values()) {
        console.log(`${p.id.padEnd(16)} ${p.name}\n${"".padEnd(17)}${p.status ?? "untested"} · driver ${p.driver}${p.verifiedFirmware ? ` · fw ${p.verifiedFirmware}` : ""}`);
      }
      console.log(`\nAny @thermal-label device works too: "printers --all", then "init --printer <family>:<deviceKey>".`);
      return;
    }
    const families = o.family ? [o.family] : Object.keys(FAMILIES);
    for (const f of families) {
      const { core } = await loadFamily(f);
      if (o.media) {
        const { listMedia } = await import("./drivers/thermal-label.mjs");
        console.log(`\n${f} media:`);
        for (const m of listMedia(core)) console.log(`  ${String(m.id).padEnd(12)} ${m.name}  (${m.widthMm}${m.heightMm ? ` x ${m.heightMm}` : ""} mm, ${m.type})`);
        continue;
      }
      console.log(`\n${f}:`);
      for (const d of Object.values(core.DEVICES)) {
        const e = d.engines?.[0] ?? {};
        console.log(`  ${`${f}:${d.key}`.padEnd(34)} ${d.name.padEnd(22)} ${String(e.dpi ?? "?").padStart(3)} dpi, ${String(e.headDots ?? "?").padStart(4)} dots · ${Object.keys(d.transports ?? {}).join("/")} · ${d.support?.status ?? d.supportStatus ?? "?"}`);
      }
    }
  });

program
  .command("templates")
  .description("List your label rolls (or the whole template catalog with --all)")
  .option("--all", "show every template in templates/, not just your rolls")
  .option("--json", "machine-readable output")
  .action(async (o) => {
    const cfg = await loadConfig({ requireUser: false });
    const all = o.all || !cfg.rolls.length;
    const list = all ? [...cfg.templates.values()] : cfg.rolls.map((r) => cfg.templates.get(r.template));
    if (o.json) {
      return console.log(JSON.stringify(list.map((t) => ({ ...t, yourColors: cfg.rolls.find((r) => r.template === t.id)?.colors ?? null })), null, 2));
    }
    if (!cfg.rolls.length) console.log('(No rolls in your config yet — showing the catalog. Add one with "roll add <template> -c <colors>".)\n');
    for (const t of list) console.log(describeTemplate(t, cfg.rolls.find((r) => r.template === t.id)));
  });

const roll = program.command("roll").description("Manage the label rolls you own (in labelmaker.config.json)");
roll
  .command("add <template>")
  .description("Add or update a roll")
  .requiredOption("-c, --colors <list>", "comma-separated stock colors, e.g. white,yellow")
  .option("-d, --density <n>", "default darkness for this roll")
  .action(async (id, o) => {
    const cfg = await loadConfig();
    getTemplate(cfg, id);
    const colors = o.colors.split(",").map((c) => c.trim()).filter(Boolean);
    for (const c of colors) if (!cfg.colors[c]) fail(`Unknown color "${c}". Known: ${Object.keys(cfg.colors).join(", ")} (add new ones under "colors" in ${path.basename(USER_CONFIG_PATH)})`);
    const user = readUserConfig();
    user.rolls ??= [];
    const existing = user.rolls.find((r) => r.template === id);
    if (existing) existing.colors = colors;
    else user.rolls.push({ template: id, colors });
    if (o.density) (existing ?? user.rolls.at(-1)).density = Number(o.density);
    writeUserConfig(user);
    console.log(`✔ ${existing ? "Updated" : "Added"} roll ${id} (${colors.join(", ")}). Calibrate it: node src/cli.mjs calibrate -t ${id}`);
  });
roll
  .command("remove <template>")
  .description("Remove a roll")
  .action((id) => {
    const user = readUserConfig();
    if (!user) fail("No config yet");
    const before = user.rolls?.length ?? 0;
    user.rolls = (user.rolls ?? []).filter((r) => r.template !== id);
    writeUserConfig(user);
    console.log(before === user.rolls.length ? `No roll ${id}` : `✔ Removed roll ${id}`);
  });

program
  .command("fonts")
  .description("List bundled fonts (identical on every OS)")
  .action(() => {
    const loaded = fontFiles();
    for (const f of BUNDLED_FONTS) console.log(`${f.family.padEnd(18)} ${f.use}`);
    console.log(`\n${loaded.length} font files loaded. System fonts also work but may differ between machines.`);
  });

program
  .command("doctor")
  .description("Check the environment and your setup, and print the next steps (exit code 1 if something is missing)")
  .option("--no-bluetooth", "skip the Bluetooth adapter check")
  .action(async (o) => {
    const rows = [];
    const next = [];
    let failed = false;
    const add = (mark, label, detail, fix) => {
      rows.push(`${mark} ${label.padEnd(14)} ${detail}`);
      if (fix) next.push(fix);
      if (mark === "✖") failed = true;
    };

    const major = Number(process.versions.node.split(".")[0]);
    if (major >= 20) add("✔", "Node.js", process.versions.node);
    else add("✖", "Node.js", `${process.versions.node} (need 20+)`, "Install Node.js 20 or newer (https://nodejs.org), then npm install");
    const fonts = fontFiles().length;
    if (fonts) add("✔", "Fonts", `${fonts} bundled font files`);
    else add("⚠", "Fonts", "bundled fonts missing (system fonts will be used)", "npm install");

    let cfg;
    try {
      cfg = await loadConfig({ requireUser: false });
      add("✔", "Catalog", `${cfg.printers.size} printer profiles, ${cfg.templates.size} templates`);
    } catch (e) {
      add("✖", "Catalog/config", e.message, `Fix ${rel(USER_CONFIG_PATH)} or the file named above`);
    }

    if (cfg && !cfg.user) {
      add("✖", "Your config", `${rel(USER_CONFIG_PATH)} not found`, "Set up the printer: node src/cli.mjs init --scan (Bluetooth) or init --printer <profile | family:deviceKey>");
    } else if (cfg) {
      const p = cfg.printer;
      const conn = p.connection ?? {};
      add("✔", "Printer", `${p.model} (${p.id}, ${p.status}) via ${conn.type}${conn.name ? ` "${conn.name}"` : ""}${conn.host ? ` ${conn.host}` : ""}${conn.path ? ` ${conn.path}` : ""}`);
      try {
        add("✔", "Driver", (await getDriver(p)).describe);
      } catch (e) {
        add("✖", "Driver", e.message, "npm install");
      }
      if (conn.type === "ble" && o.bluetooth) {
        try {
          const noble = (await import("@stoprocent/noble")).default;
          const state =
            noble.state === "poweredOn"
              ? noble.state
              : await new Promise((res) => {
                  const t = setTimeout(() => res(noble.state), 4000);
                  noble.on("stateChange", (s) => s === "poweredOn" && (clearTimeout(t), res(s)));
                });
          if (state === "poweredOn") add("✔", "Bluetooth", "adapter ready");
          else add("✖", "Bluetooth", `adapter state: ${state}`, "Turn Bluetooth on (Linux: BlueZ plus cap_net_raw for node; macOS: allow Bluetooth for your terminal)");
        } catch (e) {
          add("✖", "Bluetooth", e.message, "npm install");
        }
      }
      for (const [type, pkg] of [["usb", "usb"], ["serial", "serialport"]]) {
        if (conn.type !== type) continue;
        try {
          await import(pkg);
          add("✔", type.toUpperCase(), `${pkg} package available`);
        } catch {
          add("✖", type.toUpperCase(), `${pkg} package not installed`, `npm install (${pkg} is an optional dependency — check npm's output for build errors)`);
        }
      }
      if (conn.type === "tcp" && !conn.host) add("✖", "Network", "no host set", "node src/cli.mjs init --printer ... --connection tcp --host <ip> --force");
      if (conn.type === "serial" && !conn.path) add("✖", "Serial", "no port set", "node src/cli.mjs init --printer ... --connection serial --path <COMx|/dev/...> --force");

      if (!cfg.rolls.length) {
        add("✖", "Rolls", "none yet", "Add the label rolls you own: node src/cli.mjs roll add <template> -c <colors>  (node src/cli.mjs templates --all)");
      } else {
        add("✔", "Rolls", cfg.rolls.map((r) => `${r.template} (${r.colors.join("/")})`).join(", "));
        const todo = cfg.rolls.filter((r) => !r.calibrated).map((r) => r.template);
        if (todo.length) add("⚠", "Calibration", `not confirmed for: ${todo.join(", ")}`, `Calibrate: node src/cli.mjs calibrate -t ${todo[0]}, print out/calibrate-${todo[0]}, then calibrate -t ${todo[0]} --ok`);
        else add("✔", "Calibration", "all rolls confirmed");
      }
    }

    console.log(rows.join("\n"));
    if (next.length) console.log(`\nNext steps:\n${next.map((n, i) => `  ${i + 1}. ${n}`).join("\n")}`);
    else console.log(`\nAll set. Try: node src/cli.mjs new my-label -t ${cfg.rolls[0].template}`);
    process.exit(failed ? 1 : 0);
  });

// ---------------------------------------------------------------- design

program
  .command("new <name>")
  .description("Scaffold a design SVG for a template in designs/<name>.svg")
  .requiredOption("-t, --template <id>", "template id")
  .option("-c, --color <color>", "stock color (defaults to your roll's first color)")
  .option("--text <text>", "starter text", "LABEL")
  .option("--faces <names>", "comma-separated names for the template's faces, to give them different designs (e.g. front,back)")
  .option("-f, --force", "overwrite an existing design")
  .action(async (name, o) => {
    const cfg = await loadConfig();
    const t = getTemplate(cfg, o.template);
    const color = o.color ?? t.colors[0];
    if (!t.colors.includes(color)) fail(`Color "${color}" isn't one of your ${t.id} rolls (${t.colors.join(", ")})`);
    const file = path.join(ROOT, "designs", `${name}.svg`);
    if (existsSync(file) && !o.force) fail(`${rel(file)} already exists (use --force to overwrite)`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, scaffoldSvg(t, color, o.text, o.faces?.split(",").map((s) => s.trim())));
    console.log(`✔ Created ${rel(file)}`);
  });

program
  .command("preview <design>")
  .description("Render a design SVG onto its template -> out/<name>/preview.png + print.png + job.json")
  .option("-t, --template <id>", "template id (overrides data-template in the SVG)")
  .option("-c, --color <color>", "stock color (overrides data-color in the SVG)")
  .option("-o, --out <dir>", "output directory (default: out/<design name>)")
  .option("--dither", "Floyd–Steinberg dithering (for photos/gradients; default is a hard threshold)")
  .option("--threshold <0-255>", "ink threshold for non-dithered rendering", "128")
  .option("--no-guides", "hide fold lines / safe-area / print-head guides in the preview")
  .option("--open [how]", "show preview.png to the user: auto (the editor you're running in, else the system viewer) | editor | system")
  .action((design, o) => preview(design, o));

async function preview(design, o) {
  const cfg = await loadConfig();
  const file = path.resolve(design);
  if (!existsSync(file)) fail(`Design not found: ${design}`);
  const svg = readFileSync(file, "utf8");
  const hints = svgHints(svg);
  const templateId = o.template ?? hints.template;
  if (!templateId) fail(`No template given. Use -t <id> or add data-template="..." to the <svg>. Run "templates" to list them.`);
  const t = getTemplate(cfg, templateId);
  const colorName = o.color ?? hints.color ?? t.colors[0];
  const color = cfg.colors[colorName];
  if (!color) fail(`Unknown color "${colorName}"`);
  const warnings = [];
  if (!t.owned) warnings.push(`${t.id} isn't one of your rolls (add it with "roll add ${t.id} -c <colors>").`);
  else if (!t.colors.includes(colorName)) warnings.push(`You don't have ${t.id} in "${colorName}" (your colors: ${t.colors.join(", ")}).`);

  const printer = cfg.printer;
  const dpmm = printer.dotsPerMm;
  const rendered = renderFaces(svg, t, printer, { dither: !!o.dither, threshold: Number(o.threshold), baseDir: path.dirname(file) });
  warnings.push(...rendered.warnings);
  const strip = composeStrip(rendered.faces, t, dpmm);
  const g = geometry(t);
  const driver = await getDriver(printer);
  const area = driver.printArea?.({ t, g, color: colorName }) ?? { acrossDots: printer.headDots };
  const areaWarning = checkPrintableArea(strip, t, area, dpmm);
  if (areaWarning) warnings.push(areaWarning);

  const outDir = path.resolve(o.out ?? path.join(ROOT, "out", path.basename(file, path.extname(file))));
  mkdirSync(outDir, { recursive: true });
  const caption = `${t.name}\n${colorName} stock · design ${g.face.w}×${g.face.h} mm · prints ${g.printLengthMm} of ${g.totalMm} mm · ${printer.model}`;
  writeFileSync(path.join(outDir, "preview.png"), await renderPreview(strip, t, color, printer, { guides: o.guides !== false, caption, area }));
  writeFileSync(path.join(outDir, "print.png"), await stripToPng(strip));
  const job = {
    design: path.relative(ROOT, file).replaceAll("\\", "/"),
    template: t.id,
    color: colorName,
    printer: printer.id,
    dotsPerMm: dpmm,
    createdAt: new Date().toISOString(),
    designMm: g.face,
    printLengthMm: g.printLengthMm,
    labelLengthMm: g.totalMm,
    printDots: { along: strip.width, across: strip.height },
    faces: rendered.checks,
    warnings,
  };
  writeFileSync(path.join(outDir, "job.json"), JSON.stringify(job, null, 2));

  console.log(`✔ Preview: ${rel(path.join(outDir, "preview.png"))}`);
  console.log(`  Print raster: ${rel(path.join(outDir, "print.png"))} (${strip.width}×${strip.height} dots, ${g.faces.length} face(s))`);
  for (const w of warnings) console.log(`⚠ ${w}`);
  if (o.open) {
    const how = o.open === true ? "auto" : String(o.open);
    if (!["auto", "editor", "system"].includes(how)) fail(`--open must be auto, editor or system (got "${how}")`);
    console.log(`  Preview ${openForUser(path.join(outDir, "preview.png"), how)}`);
  }
}

program
  .command("calibrate")
  .description("Calibration: generate + preview a calibration label, record offsets, or confirm a roll is calibrated")
  .option("-t, --template <id>", "template / roll to calibrate")
  .option("-c, --color <color>", "stock color for the calibration preview")
  .option("--feed <mm>", "set feedOffsetMm (along the tape, - = print earlier) for the roll, or the printer with --printer")
  .option("--cross <mm>", "set crossOffsetMm (across the tape, + = toward the bottom of the design)")
  .option("--printer", "apply --feed/--cross to the printer (every roll) instead of one roll")
  .option("--ok", "mark the roll as calibrated (the printed calibration label looked right)")
  .action(async (o) => {
    const cfg = await loadConfig();
    const setting = o.feed !== undefined || o.cross !== undefined || o.ok;
    if (!setting) {
      if (!o.template) fail("Specify -t <template> (see templates)");
      const t = getTemplate(cfg, o.template);
      const file = path.join(ROOT, "designs", `calibrate-${t.id}.svg`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, calibrationSvg(t, o.color ?? t.colors[0]));
      console.log(`✔ Created ${rel(file)}`);
      await preview(file, { threshold: 128, guides: true });
      console.log(`  Next: load the roll and run "print out/calibrate-${t.id}" (add --sync right after loading a roll).`);
      return;
    }
    const user = readUserConfig();
    const num = (v, name) => {
      const n = Number(v);
      if (!Number.isFinite(n)) fail(`${name} must be a number of mm`);
      return n;
    };
    let target;
    if (o.printer) {
      target = user.printer;
    } else {
      if (!o.template) fail("Specify -t <template> (or --printer for printer-wide offsets)");
      getTemplate(cfg, o.template);
      target = user.rolls?.find((r) => r.template === o.template);
      if (!target) fail(`${o.template} isn't one of your rolls; add it first with "roll add ${o.template} -c <colors>"`);
    }
    if (o.feed !== undefined) target.feedOffsetMm = num(o.feed, "--feed");
    if (o.cross !== undefined) target.crossOffsetMm = num(o.cross, "--cross");
    if (o.ok) {
      if (o.printer) fail("--ok applies to a roll: use -t <template>");
      target.calibrated = true;
    }
    writeUserConfig(user);
    const what = o.printer ? "printer (all rolls)" : `roll ${o.template}`;
    console.log(`✔ Updated ${what}: feedOffsetMm ${target.feedOffsetMm ?? 0}, crossOffsetMm ${target.crossOffsetMm ?? 0}${target.calibrated ? ", calibrated" : ""}`);
    if (!o.ok) console.log(`  Offsets apply at print time — re-run "print out/calibrate-${o.template ?? "<template>"}" to check.`);
  });

// ---------------------------------------------------------------- printer

async function loadJobs(cfg, driver, jobDirs, density) {
  const jobs = [];
  for (const dir of jobDirs) {
    const jobFile = path.resolve(dir, "job.json");
    if (!existsSync(jobFile)) fail(`${dir} is not a job folder (no job.json). Run "preview" first.`);
    const job = JSON.parse(readFileSync(jobFile, "utf8"));
    if (Math.abs((job.dotsPerMm ?? 8) - cfg.printer.dotsPerMm) > 0.01) {
      fail(`${dir} was previewed for ${job.printer ?? "another printer"} (${job.dotsPerMm} dots/mm); re-run preview for ${cfg.printer.id}.`);
    }
    const t = getTemplate(cfg, job.template);
    const g = geometry(t);
    const feedOffsetMm = cfg.printer.feedOffsetMm + t.calibration.feedOffsetMm;
    const crossOffsetMm = cfg.printer.crossOffsetMm + t.calibration.crossOffsetMm;
    const strip = applyOffsets(await pngToStrip(readFileSync(path.resolve(dir, "print.png"))), feedOffsetMm, crossOffsetMm, cfg.printer.dotsPerMm);
    const ctx = { t, g, color: job.color, density: Number(density ?? t.density ?? cfg.printer.density) };
    const area = driver.printArea?.(ctx);
    jobs.push({ dir, job, ctx, strip: area?.crop ? cropToArea(strip, t, area, cfg.printer.dotsPerMm) : strip });
  }
  return jobs;
}

async function connect(cfg, verbose, onProgress) {
  const driver = await getDriver(cfg.printer);
  console.log(`Connecting to ${cfg.printer.connection?.name ?? cfg.printer.model} (${driver.describe})...`);
  return driver.connect({ log: verbose ? (m) => console.log(`  · ${m}`) : undefined, onProgress });
}

program
  .command("print <jobDirs...>")
  .description("Send previewed job(s) (out/<name>) to the printer")
  .option("-n, --copies <n>", "copies of each job", "1")
  .option("-d, --density <n>", "override print darkness")
  .option("--sync", "feed to the next label edge before printing (use after loading a new roll; skips one label)")
  .option("--dry-run", "write the exact byte stream to out/<name>/print.bin without connecting")
  .option("-v, --verbose", "log printer traffic")
  .action(async (jobDirs, o) => {
    const cfg = await loadConfig();
    const driver = await getDriver(cfg.printer);
    const jobs = await loadJobs(cfg, driver, jobDirs, o.density);
    if (o.dryRun) {
      for (const j of jobs) {
        const bytes = await driver.dryRun(j.strip, j.ctx);
        writeFileSync(path.resolve(j.dir, "print.bin"), bytes);
        console.log(`✔ ${rel(path.resolve(j.dir, "print.bin"))}: ${bytes.length} bytes via ${driver.describe} (${j.strip.width}×${j.strip.height} dots, density ${j.ctx.density}, advance=${j.ctx.t.advance})`);
      }
      return;
    }

    const stateFile = path.join(ROOT, "out", ".last-print.json");
    const last = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
    if (!o.sync && last?.template && jobs[0].ctx.t.id !== last.template) {
      console.warn(`⚠ Last print used ${last.template}; this job uses ${jobs[0].ctx.t.id}. If you just loaded this roll, the first label may be misaligned — re-run with --sync.`);
    }
    let progressLabel = "";
    let lastPct = -1;
    const onProgress = (sent, total) => {
      const pct = Math.floor((sent / total) * 10) * 10;
      if (pct !== lastPct) process.stdout.write(`\r  ${progressLabel} ${(lastPct = pct)}%`);
    };
    const session = await connect(cfg, o.verbose, onProgress);
    try {
      if (o.sync) {
        await session.sync();
        console.log("✔ Synced to the next label edge");
      }
      const copies = Math.max(1, parseInt(o.copies, 10) || 1);
      for (const j of jobs) {
        for (let c = 1; c <= copies; c++) {
          progressLabel = `${j.job.design} [${c}/${copies}]`;
          lastPct = -1;
          await session.print(j.strip, j.ctx);
          process.stdout.write(`\r✔ Printed ${j.job.design} on ${j.ctx.t.id}/${j.job.color} [${c}/${copies}]      \n`);
          mkdirSync(path.dirname(stateFile), { recursive: true });
          writeFileSync(stateFile, JSON.stringify({ template: j.ctx.t.id, color: j.job.color, at: new Date().toISOString() }));
        }
      }
    } finally {
      await session.close();
    }
    process.exit(0);
  });

program
  .command("sync")
  .description("Feed one blank label so the next print starts at a label edge. Run once after loading a roll.")
  .option("-v, --verbose", "log printer traffic")
  .action(async (o) => {
    const cfg = await loadConfig();
    const session = await connect(cfg, o.verbose);
    try {
      await session.sync();
      console.log("✔ Synced to the next label edge");
    } finally {
      await session.close();
    }
    process.exit(0);
  });

program
  .command("status")
  .description("Connect and show printer info (model, firmware, battery, media...)")
  .option("-v, --verbose", "log printer traffic")
  .action(async (o) => {
    const cfg = await loadConfig();
    const session = await connect(cfg, o.verbose);
    try {
      for (const [k, v] of await session.info()) console.log(`${k.padEnd(15)} ${v}`);
    } finally {
      await session.close();
    }
    process.exit(0);
  });

program
  .command("scan")
  .description("List nearby Bluetooth LE printers")
  .option("--all", "show every BLE device")
  .action(async (o) => {
    const catalog = loadCatalog();
    const { scan } = await import("./transports/ble.mjs");
    const { findDeviceByName } = await import("@thermal-label/marklife-core");
    const prefixes = [...catalog.printers.values()].flatMap((p) => p.ble?.namePrefixes ?? []);
    const known = (n) => prefixes.some((p) => n.startsWith(p)) || !!findDeviceByName(n);
    const found = await scan({ match: o.all ? () => true : known, timeoutMs: 6000 });
    if (!found.length) console.log("No printers found. Is it on and disconnected from its phone app?");
    for (const d of found) console.log(`${d.name.padEnd(24)} rssi ${d.rssi}  id ${d.id}`);
    process.exit(0);
  });

// ---------------------------------------------------------------- SVG scaffolds

function scaffoldSvg(t, color, text, faceNames) {
  const g = geometry(t);
  const { w, h } = g.face;
  const m = t.safeMarginMm;
  const n = g.faces.length;
  const fontSize = +(Math.min(h * 0.5, w * 0.18)).toFixed(1);
  const textEl = (extra = "") =>
    `<text${extra} x="${w / 2}" y="${h / 2}" font-family="Inter" font-weight="bold" font-size="${fontSize}"\n        text-anchor="middle" dominant-baseline="central">${text}</text>`;
  const body = faceNames?.length
    ? faceNames.map((f) => `  <g data-face="${f}">\n    ${textEl().replace(`>${text}<`, `>${f.toUpperCase()}<`)}\n  </g>`).join("\n")
    : `  ${textEl()}`;
  const faceNote =
    n > 1
      ? faceNames?.length
        ? `Faces in feed order: ${faceNames.join(", ")} (data-faces). Content inside <g data-face="name"> prints only on that face; everything else prints on all faces.`
        : `This design prints on all ${n} faces. For different faces add data-faces="front,back" to <svg> and wrap content in <g data-face="front">.`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}"
     data-template="${t.id}" data-color="${color}"${faceNames?.length ? ` data-faces="${faceNames.join(",")}"` : ""}>
  <!--
    ${t.name}
    Design area: ${w} x ${h} mm (1 user unit = 1 mm)${t.orientation === "across" ? ", text runs across the tape" : ""}.
    Safe area: x ${m}..${+(w - m).toFixed(2)}, y ${m}..${+(h - m).toFixed(2)}. Black = ink; anything lighter than 50% grey is blank.
    ${faceNote}
  -->
${body}
</svg>
`;
}

function calibrationSvg(t, color) {
  const g = geometry(t);
  const { w, h } = g.face;
  const ticks = [];
  for (let x = 5; x < w; x += 5) {
    const len = x % 10 === 0 ? 2 : 1.2;
    ticks.push(`<line x1="${x}" y1="0.5" x2="${x}" y2="${0.5 + len}"/><line x1="${x}" y1="${h - 0.5}" x2="${x}" y2="${h - 0.5 - len}"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}"
     data-template="${t.id}" data-color="${color}" data-calibration="true">
  <!-- Calibration: the border is inset exactly 0.5 mm from the die-cut edge, ticks every 5 mm (long = 10 mm).
       Uneven white margins => adjust feedOffsetMm / crossOffsetMm (see README "Calibration"). -->
  <g stroke="#000" stroke-width="0.25" fill="none">
    <rect x="0.625" y="0.625" width="${w - 1.25}" height="${h - 1.25}" rx="${Math.max(0, t.cornerRadiusMm - 0.625)}"/>
    ${ticks.join("\n    ")}
    <line x1="${w / 2 - 1}" y1="${h / 2}" x2="${w / 2 + 1}" y2="${h / 2}"/><line x1="${w / 2}" y1="${h / 2 - 1}" x2="${w / 2}" y2="${h / 2 + 1}"/>
  </g>
  <path d="M2.4 ${h / 2 - 0.2} l1 -1.6 l1 1.6 z"/>
  <text x="2" y="${h / 2 + 1.9}" font-family="Roboto Condensed" font-size="2">TOP</text>
  <text x="${w / 2 + 1.8}" y="${h / 2}" font-family="Roboto Condensed" font-size="2.2" dominant-baseline="central">${t.id}</text>
</svg>
`;
}

program.parseAsync().catch((e) => fail(e.message));
