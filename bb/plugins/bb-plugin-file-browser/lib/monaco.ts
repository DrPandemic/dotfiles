// Loads the Monaco build that ships with bb's built-in File Editor (served by
// server.ts through a temporary preview URL) and turns bb's active code theme
// into a Monaco theme, so the editor matches the rest of the app.
import type { PluginCodeThemeData, PluginCodeThemeState } from "@get-bb/plugin-sdk/app";

// Only the parts of the Monaco API this plugin touches.
export interface MonacoDisposable {
  dispose(): void;
}
export interface MonacoModel {
  getValue(): string;
  setValue(value: string): void;
  dispose(): void;
}
export interface MonacoEditor {
  getValue(): string;
  setValue(value: string): void;
  getModel(): MonacoModel | null;
  updateOptions(options: Record<string, unknown>): void;
  onDidChangeModelContent(listener: () => void): MonacoDisposable;
  addCommand(keybinding: number, handler: () => void): unknown;
  focus(): void;
  dispose(): void;
}
export interface Monaco {
  editor: {
    create(element: HTMLElement, options: Record<string, unknown>): MonacoEditor;
    defineTheme(name: string, theme: Record<string, unknown>): void;
    setTheme(name: string): void;
  };
  KeyMod: { CtrlCmd: number };
  KeyCode: { KeyS: number };
}

let loading: Promise<Monaco> | null = null;

/** Loads Monaco once per window; later calls reuse it (even if the URL was renewed). */
export function loadMonaco(baseUrl: string): Promise<Monaco> {
  if (loading !== null) return loading;
  loading = (async () => {
    await loadStylesheet(`${baseUrl}/editor.css`);
    (globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
      getWorker: () =>
        new Worker(new URL(`${baseUrl}/editor.worker.js`, window.location.origin), {
          type: "module",
        }),
    };
    const module = (await import(/* @vite-ignore */ `${baseUrl}/editor.js`)) as {
      monaco?: Monaco;
    };
    if (module.monaco === undefined) throw new Error("The Monaco bundle did not load");
    return module.monaco;
  })();
  loading.catch(() => {
    loading = null; // allow a retry
  });
  return loading;
}

function loadStylesheet(href: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.bbPlugin = "file-browser";
    link.onload = () => resolve();
    link.onerror = () => reject(new Error(`Could not load ${href}`));
    document.head.appendChild(link);
  });
}

/** Monaco renders hovers/suggestions here so panel overflow can't clip them. */
export function overflowWidgetsNode(base: string): HTMLElement {
  const id = "bb-plugin-file-browser-monaco-overflow";
  let node = document.getElementById(id);
  if (node === null) {
    node = document.createElement("div");
    node.id = id;
    node.style.position = "absolute";
    node.style.top = "0";
    node.style.left = "0";
    node.style.zIndex = "40";
    document.body.appendChild(node);
  }
  node.className = `monaco-editor ${base}`;
  return node;
}

// ---- Theme ----------------------------------------------------------------

const HEX = /^#([0-9A-Fa-f]{3,4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;

/** `#rgb[a]` / `#rrggbb[aa]` → opaque `rrggbb`, blending alpha over `under`. */
function opaque(color: string | undefined, under: string): string | undefined {
  if (color === undefined || !HEX.test(color)) return undefined;
  let hex = color.slice(1);
  if (hex.length <= 4) hex = [...hex].map((c) => c + c).join("");
  if (hex.length === 6) return hex.toLowerCase();
  const alpha = Number.parseInt(hex.slice(6), 16) / 255;
  return [0, 2, 4]
    .map((i) => {
      const top = Number.parseInt(hex.slice(i, i + 2), 16);
      const bottom = Number.parseInt(under.slice(i, i + 2), 16);
      return Math.round(top * alpha + bottom * (1 - alpha))
        .toString(16)
        .padStart(2, "0");
    })
    .join("");
}

function workbenchColors(theme: PluginCodeThemeData): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(theme.colors)) {
    if (typeof value === "string" && HEX.test(value)) colors[key] = value;
  }
  if (colors["editor.background"] === undefined && HEX.test(theme.bg)) {
    colors["editor.background"] = theme.bg;
  }
  if (colors["editor.foreground"] === undefined && HEX.test(theme.fg)) {
    colors["editor.foreground"] = theme.fg;
  }
  return colors;
}

type Rule = { token: string; foreground?: string; background?: string; fontStyle?: string };

function tokenRules(theme: PluginCodeThemeData): Rule[] {
  const fallback = theme.type === "light" ? "ffffff" : "1e1e1e";
  const page = opaque(theme.bg, fallback) ?? fallback;
  const background = opaque(workbenchColors(theme)["editor.background"], page) ?? page;
  const rules: Rule[] = [];
  const foreground = opaque(theme.fg, background);
  if (foreground !== undefined) rules.push({ token: "", foreground });
  for (const rule of theme.tokenColors) {
    const fg = opaque(rule.settings.foreground, background);
    const bg = opaque(rule.settings.background, background);
    const fontStyle = rule.settings.fontStyle
      ?.split(/\s+/)
      .filter((style) => style === "italic" || style === "bold" || style === "underline")
      .join(" ");
    if (fg === undefined && bg === undefined && fontStyle === undefined) continue;
    const scopes =
      rule.scope === undefined ? [""] : typeof rule.scope === "string" ? rule.scope.split(",") : rule.scope;
    for (const raw of scopes) {
      const token = raw.trim();
      if (rule.scope !== undefined && token === "") continue;
      rules.push({
        token,
        ...(fg === undefined ? {} : { foreground: fg }),
        ...(bg === undefined ? {} : { background: bg }),
        ...(fontStyle === undefined ? {} : { fontStyle }),
      });
    }
  }
  return rules;
}

/** Defines (or redefines) a Monaco theme for bb's code theme; returns its name and base. */
export function applyCodeTheme(
  monaco: Monaco,
  state: PluginCodeThemeState,
): { name: string; base: "vs" | "vs-dark" } {
  if (state.theme === null) {
    const base = state.mode === "dark" ? "vs-dark" : "vs";
    return { name: base, base };
  }
  const base = state.theme.type === "light" ? "vs" : "vs-dark";
  const name = `bb-file-browser-${state.theme.name.replace(/[^a-zA-Z0-9-]/g, "-")}`;
  monaco.editor.defineTheme(name, {
    base,
    inherit: true,
    rules: tokenRules(state.theme),
    colors: workbenchColors(state.theme),
  });
  return { name, base };
}

// ---- Languages --------------------------------------------------------------

const BY_EXTENSION: Record<string, string> = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  html: "html", htm: "html", vue: "html", svelte: "html",
  css: "css", scss: "scss", less: "less",
  json: "json", jsonc: "json", json5: "json",
  yaml: "yaml", yml: "yaml",
  toml: "ini", ini: "ini", properties: "ini", cfg: "ini", conf: "ini",
  env: "shell", sh: "shell", bash: "shell", zsh: "shell", fish: "shell",
  ps1: "powershell", bat: "bat", cmd: "bat",
  xml: "xml", svg: "xml", plist: "xml",
  md: "markdown", mdx: "markdown", markdown: "markdown",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  rs: "rust", go: "go", swift: "swift", m: "objective-c", mm: "objective-c",
  java: "java", kt: "kotlin", kts: "kotlin", scala: "scala",
  cs: "csharp", fs: "fsharp", py: "python", pyi: "python", rb: "ruby",
  php: "php", pl: "perl", lua: "lua", r: "r", sql: "sql",
  graphql: "graphql", gql: "graphql", tf: "hcl", tfvars: "hcl", hcl: "hcl",
  dockerfile: "dockerfile", dart: "dart", clj: "clojure", jl: "julia",
};

const BY_NAME: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  ".zshrc": "shell",
  ".bashrc": "shell",
  ".profile": "shell",
  ".zprofile": "shell",
  ".env": "shell",
};

export function languageFor(path: string): string {
  const name = (path.split("/").at(-1) ?? path).toLowerCase();
  const byName = BY_NAME[name];
  if (byName !== undefined) return byName;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "plaintext";
  return BY_EXTENSION[name.slice(dot + 1)] ?? "plaintext";
}
