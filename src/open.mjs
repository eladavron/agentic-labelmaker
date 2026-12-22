// Open a file (the label preview) where the user will see it: inside the editor the agent is running in,
// otherwise with the OS image viewer, otherwise just report the path (SSH / headless sessions).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** Editors and their command-line launchers (first one found wins). */
const EDITORS = {
  vscode: { name: "VS Code", clis: ["code"] },
  "vscode-insiders": { name: "VS Code Insiders", clis: ["code-insiders"] },
  cursor: { name: "Cursor", clis: ["cursor"] },
  windsurf: { name: "Windsurf", clis: ["windsurf"] },
  vscodium: { name: "VSCodium", clis: ["codium"] },
  zed: { name: "Zed", clis: ["zed", "zeditor"] },
  jetbrains: { name: "JetBrains IDE", clis: ["idea", "webstorm", "pycharm", "phpstorm", "goland", "rider", "clion", "rubymine", "rustrover"] },
};

// Install-folder fingerprints found in paths the editor injects (GIT_ASKPASS etc.). Order matters: most specific first.
const INSTALL_HINTS = [
  [/code - insiders|vs code insiders|code-insiders/i, "vscode-insiders"],
  [/cursor/i, "cursor"],
  [/windsurf/i, "windsurf"],
  [/vscodium/i, "vscodium"],
  [/microsoft vs code|visual studio code|[\\/]\.vscode-server[\\/]|[\\/]vscode[\\/]/i, "vscode"],
];

/**
 * Figure out which editor (if any) this process runs inside, from environment variables.
 * Returns { id, name, clis, via, installHint } or null.
 */
export function detectEditor(env = process.env) {
  const hit = (id, via, installHint) => ({ id, ...EDITORS[id], via, installHint });
  const injectedPaths = [env.VSCODE_GIT_ASKPASS_NODE, env.GIT_ASKPASS, env.VSCODE_GIT_ASKPASS_MAIN].filter(Boolean);
  const fromPaths = () => {
    for (const p of injectedPaths) for (const [re, id] of INSTALL_HINTS) if (re.test(p)) return { id, p };
    return null;
  };

  if (env.CURSOR_TRACE_ID) return hit("cursor", "CURSOR_TRACE_ID", fromPaths()?.p);
  if (env.TERM_PROGRAM === "zed" || env.ZED_TERM) return hit("zed", "TERM_PROGRAM");
  if (/jetbrains/i.test(env.TERMINAL_EMULATOR ?? "")) return hit("jetbrains", "TERMINAL_EMULATOR");
  const p = fromPaths();
  if (env.TERM_PROGRAM === "vscode" || env.VSCODE_IPC_HOOK_CLI || env.VSCODE_PID || env.VSCODE_CWD) {
    // VS Code forks (Cursor, Windsurf, Insiders) also set these; the install path tells them apart.
    const insiders = /insider/i.test(env.TERM_PROGRAM_VERSION ?? "");
    return hit(p?.id ?? (insiders ? "vscode-insiders" : "vscode"), env.TERM_PROGRAM === "vscode" ? "TERM_PROGRAM" : "VSCODE_* variables", p?.p);
  }
  // Agents hosted by an editor (e.g. Copilot's agent runtime) often only inherit the editor's git askpass helper.
  if (p) return hit(p.id, "GIT_ASKPASS path", p.p);
  return null;
}

/** Find a launcher: next to the editor install (from an injected path), then on PATH. */
export function findLauncher(editor, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const exts = platform === "win32" ? [".cmd", ".exe", ""] : [""];
  if (editor.installHint) {
    let dir = path.dirname(editor.installHint);
    for (let i = 0; i < 8 && dir !== path.dirname(dir); i++, dir = path.dirname(dir)) {
      for (const cli of editor.clis) {
        for (const sub of ["bin", path.join("bin", "remote-cli"), path.join("Resources", "app", "bin")]) {
          for (const ext of exts) {
            const candidate = path.join(dir, sub, cli + ext);
            if (exists(candidate)) return candidate;
          }
        }
      }
    }
  }
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const cli of editor.clis) for (const d of dirs) for (const ext of exts) {
    const candidate = path.join(d, cli + ext);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function run(cmd, args) {
  // .cmd launchers need a shell on Windows; Windows paths can't contain quotes, so quoting each part is safe.
  const r =
    process.platform === "win32"
      ? spawnSync([cmd, ...args].map((a) => `"${a}"`).join(" "), { shell: true, stdio: "ignore", timeout: 15000, windowsHide: true })
      : spawnSync(cmd, args, { stdio: "ignore", timeout: 15000 });
  return !r.error && r.status === 0;
}

function canOpenWithOs(env = process.env) {
  if (process.platform === "win32" || process.platform === "darwin") return !env.SSH_CONNECTION || process.platform === "win32";
  return !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

function openWithOs(file) {
  if (process.platform === "win32") {
    // `start` is a cmd built-in; the empty "" is the window title.
    const r = spawnSync(`start "" "${file}"`, { shell: true, stdio: "ignore", timeout: 15000, windowsHide: true });
    return !r.error && r.status === 0;
  }
  return run(process.platform === "darwin" ? "open" : "xdg-open", [file]);
}

/**
 * Open `file` for the user. `how`: auto (editor if detected, else OS viewer), editor, system.
 * Returns a human-readable description of what happened.
 */
export function openForUser(file, how = "auto", env = process.env) {
  const tried = [];
  if (how === "auto" || how === "editor") {
    const editor = detectEditor(env);
    if (editor) {
      const launcher = findLauncher(editor, { env });
      if (launcher && run(launcher, [file])) return `opened in ${editor.name} (detected via ${editor.via})`;
      tried.push(launcher ? `${editor.name} launcher failed` : `${editor.name} detected but its launcher wasn't found`);
    } else {
      tried.push("no editor detected");
    }
    if (how === "editor") return `could not open in an editor (${tried.join("; ")}) — open ${file} manually`;
  }
  if (canOpenWithOs(env) && openWithOs(file)) return `opened with the system image viewer${tried.length ? ` (${tried.join("; ")})` : ""}`;
  tried.push("no system viewer available (remote/headless session?)");
  return `not opened (${tried.join("; ")}) — show the user ${file}`;
}
