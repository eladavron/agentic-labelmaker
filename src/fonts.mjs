import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const pkgDir = (name) => path.dirname(require.resolve(`${name}/package.json`));

/** Fonts bundled via npm so designs render identically on Windows, macOS and Linux. */
export const BUNDLED_FONTS = [
  { family: "Inter", use: "clean sans-serif (default)", pkg: "@expo-google-fonts/inter", files: ["400Regular/Inter_400Regular.ttf", "700Bold/Inter_700Bold.ttf", "900Black/Inter_900Black.ttf"] },
  { family: "Roboto Condensed", use: "narrow sans-serif for long text", pkg: "@expo-google-fonts/roboto-condensed", files: ["400Regular/RobotoCondensed_400Regular.ttf", "700Bold/RobotoCondensed_700Bold.ttf"] },
  { family: "JetBrains Mono", use: "monospace for IDs, codes, ports", pkg: "@expo-google-fonts/jetbrains-mono", files: ["400Regular/JetBrainsMono_400Regular.ttf", "700Bold/JetBrainsMono_700Bold.ttf"] },
  { family: "DejaVu Sans", use: "wide symbol coverage (arrows, ⚡ ✓ ⚠ ★ ⌀ …), also DejaVu Sans Condensed / Mono", pkg: "dejavu-fonts-ttf", files: ["ttf/DejaVuSans.ttf", "ttf/DejaVuSans-Bold.ttf", "ttf/DejaVuSansCondensed.ttf", "ttf/DejaVuSansCondensed-Bold.ttf", "ttf/DejaVuSansMono.ttf", "ttf/DejaVuSansMono-Bold.ttf"] },
];

export const DEFAULT_FONT_FAMILY = "Inter";

let cached;
export function fontFiles() {
  if (cached) return cached;
  cached = [];
  for (const f of BUNDLED_FONTS) {
    try {
      const dir = pkgDir(f.pkg);
      for (const file of f.files) {
        const p = path.join(dir, file);
        if (existsSync(p)) cached.push(p);
      }
    } catch {
      // package not installed; system fonts still work
    }
  }
  return cached;
}

export const resvgFontOptions = () => ({ fontFiles: fontFiles(), loadSystemFonts: true, defaultFontFamily: DEFAULT_FONT_FAMILY });
