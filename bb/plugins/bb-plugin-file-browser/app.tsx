// bb-plugin-file-browser — frontend.
//
// A "Files" destination in the left navigation: a lazily expanded folder
// tree rooted at any absolute path on the bb server machine. Tapping a file
// opens it in bb's file panel with this plugin's own editor (TextEditor
// below: Monaco themed like bb, or a plain textarea). bb's File Editor can't save these files: it resolves
// machine paths through a thread environment, and this page has none.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_useCodeTheme,
  experimental_usePluginId,
  type PluginFileOpenerProps,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { DirEntry, rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  applyCodeTheme,
  languageFor,
  loadMonaco,
  overflowWidgetsNode,
  type Monaco,
  type MonacoEditor,
} from "@/lib/monaco";
import { cn } from "@/lib/utils";

const EDITOR_ID = "text-editor";

type DirState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; entries: DirEntry[]; truncated: boolean };

type Info = { homeDir: string; hostId: string | null };

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function parentOf(path: string): string {
  if (path === "/") return "/";
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

/** A small JSON value persisted in localStorage, keyed by plugin id. */
function useStored<T>(key: string, initial: T) {
  const pluginId = experimental_usePluginId();
  const storageKey = `${pluginId}:${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(value));
    } catch {
      // Storage full or disabled: keep the in-memory value.
    }
  }, [storageKey, value]);
  return [value, setValue] as const;
}

function FilesPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [info, setInfo] = useState<Info | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [root, setRoot] = useStored<string | null>("root", null);
  const [expandedList, setExpandedList] = useStored<string[]>("expanded", []);
  const [showHidden, setShowHidden] = useStored<boolean>("showHidden", false);
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [draft, setDraft] = useState("");
  const [openError, setOpenError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const expanded = useMemo(() => new Set(expandedList), [expandedList]);

  useEffect(() => {
    rpc.call("info", null).then(setInfo, (cause) => setInfoError(messageOf(cause)));
  }, [rpc]);

  const effectiveRoot = root ?? info?.homeDir ?? null;
  useEffect(() => {
    if (effectiveRoot !== null) setDraft(effectiveRoot);
  }, [effectiveRoot]);

  const load = useCallback(
    (path: string) => {
      setDirs((prev) => ({ ...prev, [path]: { status: "loading" } }));
      rpc.call("list_dir", { path }).then(
        (result) =>
          setDirs((prev) => ({
            ...prev,
            [path]: { status: "ready", entries: result.entries, truncated: result.truncated },
          })),
        (cause) =>
          setDirs((prev) => ({ ...prev, [path]: { status: "error", message: messageOf(cause) } })),
      );
    },
    [rpc],
  );

  // Load the root and every remembered expanded folder that isn't loaded yet.
  useEffect(() => {
    if (effectiveRoot === null) return;
    for (const path of [effectiveRoot, ...expandedList]) {
      if (dirs[path] === undefined && (path === effectiveRoot || path.startsWith(effectiveRoot))) {
        load(path);
      }
    }
  }, [effectiveRoot, expandedList, dirs, load]);

  const toggle = (path: string) => {
    setExpandedList((prev) =>
      prev.includes(path)
        ? prev.filter((p) => p !== path && !p.startsWith(`${path}/`))
        : [...prev, path],
    );
  };

  const changeRoot = (path: string) => {
    setRoot(path);
    setSelected(null);
  };

  const refresh = () => {
    setDirs({});
  };

  const openFile = (entry: DirEntry) => {
    setSelected(entry.path);
    setOpenError(null);
    if (info?.hostId == null) {
      setOpenError("bb has no primary machine id, so it can't open files here.");
      return;
    }
    const accepted = navigate.experimental_openFilePreview({
      target: { kind: "host", hostId: info.hostId, path: entry.path },
      location: null,
      opener: EDITOR_ID,
    });
    if (!accepted) setOpenError(`bb couldn't open ${entry.name}.`);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = draft.trim().replace(/\/+$/, "") || "/";
    if (!next.startsWith("/")) {
      setOpenError("Enter an absolute path, like /home/dev/Projects.");
      return;
    }
    changeRoot(next);
  };

  const renderDir = (path: string, depth: number) => {
    const state = dirs[path];
    if (state === undefined || state.status === "loading") {
      return <Status depth={depth}>Loading…</Status>;
    }
    if (state.status === "error") {
      return (
        <Status depth={depth} tone="error">
          {state.message}
        </Status>
      );
    }
    const entries = showHidden
      ? state.entries
      : state.entries.filter((entry) => !entry.name.startsWith("."));
    if (entries.length === 0) return <Status depth={depth}>Empty folder</Status>;
    return (
      <>
        {entries.map((entry) => {
          const isOpen = entry.kind === "directory" && expanded.has(entry.path);
          return (
            <li key={entry.path}>
              <Row
                entry={entry}
                depth={depth}
                isOpen={isOpen}
                isSelected={selected === entry.path}
                onActivate={() => (entry.kind === "directory" ? toggle(entry.path) : openFile(entry))}
                onMakeRoot={entry.kind === "directory" ? () => changeRoot(entry.path) : undefined}
              />
              {isOpen ? <ul>{renderDir(entry.path, depth + 1)}</ul> : null}
            </li>
          );
        })}
        {state.truncated ? (
          <Status depth={depth}>Only the first 5000 entries are shown.</Status>
        ) : null}
      </>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="border-b border-border px-3 py-2 md:px-4">
        <form onSubmit={submit} className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Home folder"
            disabled={info === null}
            onClick={() => info && changeRoot(info.homeDir)}
          >
            <Icon name="Home" className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Parent folder"
            disabled={effectiveRoot === null || effectiveRoot === "/"}
            onClick={() => effectiveRoot && changeRoot(parentOf(effectiveRoot))}
          >
            <Icon name="ArrowUp" className="size-4" />
          </Button>
          <Input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label="Folder path"
            placeholder="/absolute/path"
            className="h-8 min-w-0 flex-1 font-mono text-xs"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label={showHidden ? "Hide hidden files" : "Show hidden files"}
            onClick={() => setShowHidden(!showHidden)}
          >
            <Icon name={showHidden ? "Eye" : "EyeOff"} className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Refresh"
            onClick={refresh}
          >
            <Icon name="RotateCcw" className="size-4" />
          </Button>
        </form>
        {openError !== null ? (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            {openError}
          </p>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {infoError !== null ? (
          <ul>
            <Status depth={0} tone="error">
              {infoError}
            </Status>
          </ul>
        ) : effectiveRoot === null ? (
          <ul>
            <Status depth={0}>Loading…</Status>
          </ul>
        ) : (
          <ul role="tree" aria-label={effectiveRoot}>
            {renderDir(effectiveRoot, 0)}
          </ul>
        )}
      </div>
    </div>
  );
}

function Row({
  entry,
  depth,
  isOpen,
  isSelected,
  onActivate,
  onMakeRoot,
}: {
  entry: DirEntry;
  depth: number;
  isOpen: boolean;
  isSelected: boolean;
  onActivate: () => void;
  onMakeRoot?: () => void;
}) {
  const isDir = entry.kind === "directory";
  return (
    <div
      className={cn(
        "group flex items-center pr-1 text-sm hover:bg-accent/60",
        isSelected && "bg-accent",
      )}
    >
      <button
        type="button"
        role="treeitem"
        aria-expanded={isDir ? isOpen : undefined}
        onClick={onActivate}
        className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:min-h-10"
        style={{ paddingLeft: 8 + depth * 14 }}
        title={entry.path}
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {isDir ? (
            <Icon name={isOpen ? "ChevronDown" : "ChevronRight"} className="size-3.5" />
          ) : null}
        </span>
        <Icon
          name={isDir ? (isOpen ? "FolderOpen" : "Folder") : "File"}
          className={cn("size-4 shrink-0", isDir ? "text-primary" : "text-muted-foreground")}
        />
        <span className={cn("truncate", entry.symlink && "italic")}>{entry.name}</span>
      </button>
      {onMakeRoot ? (
        <button
          type="button"
          onClick={onMakeRoot}
          aria-label={`Show only ${entry.name}`}
          title="Show only this folder"
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 max-md:opacity-60"
        >
          <Icon name="Search" className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function Status({
  depth,
  tone,
  children,
}: {
  depth: number;
  tone?: "error";
  children: ReactNode;
}) {
  return (
    <li
      role="status"
      className={cn("py-1 text-xs", tone === "error" ? "text-destructive" : "text-muted-foreground")}
      style={{ paddingLeft: 30 + depth * 14 }}
    >
      {children}
    </li>
  );
}

type EditorState =
  | { kind: "loading" }
  | { kind: "unsupported"; reason: string }
  | { kind: "error"; message: string }
  | { kind: "ready" };

type SaveState =
  | { kind: "clean" }
  | { kind: "dirty" }
  | { kind: "saving" }
  | { kind: "conflict"; currentSha256: string | null }
  | { kind: "error"; message: string };

type EditorMode = "code" | "plain";

/**
 * The editor for files opened from the Files page. "code" mode is Monaco with
 * bb's code theme; "plain" mode is a textarea, which is easier to type in
 * with a phone keyboard.
 */
function TextEditor({ path, source, Original }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<EditorState>({ kind: "loading" });
  const [plainValue, setPlainValue] = useState("");
  // Bumped on every load so the Monaco view replaces its text.
  const [loadVersion, setLoadVersion] = useState(0);
  const [save, setSave] = useState<SaveState>({ kind: "clean" });
  const [mode, setMode] = useStored<EditorMode>("editorMode", "code");
  const [wrap, setWrap] = useStored<boolean>("wrap", true);
  const [showPreview, setShowPreview] = useState(false);
  const [codeUnavailable, setCodeUnavailable] = useState<string | null>(null);
  const content = useRef("");
  const sha = useRef<string | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;

  const load = useCallback(() => {
    setState({ kind: "loading" });
    rpc.call("read_file", { path }).then(
      (file) => {
        if (file.kind === "unsupported") {
          setState({ kind: "unsupported", reason: file.reason });
          return;
        }
        sha.current = file.sha256;
        content.current = file.content;
        setPlainValue(file.content);
        setLoadVersion((version) => version + 1);
        setSave({ kind: "clean" });
        setState({ kind: "ready" });
      },
      (cause) => setState({ kind: "error", message: messageOf(cause) }),
    );
  }, [rpc, path]);

  useEffect(() => {
    if (source.kind === "host") load();
  }, [source.kind, load]);

  const edited = useCallback((value: string) => {
    content.current = value;
    if (saveRef.current.kind !== "conflict") setSave({ kind: "dirty" });
  }, []);

  const write = useCallback(
    async (force: boolean) => {
      if (saveRef.current.kind === "saving") return;
      setSave({ kind: "saving" });
      try {
        const result = await rpc.call("write_file", {
          path,
          content: content.current,
          expectedSha256: sha.current,
          force,
        });
        if (result.outcome === "conflict") {
          setSave({ kind: "conflict", currentSha256: result.currentSha256 });
          return;
        }
        sha.current = result.sha256;
        setSave({ kind: "clean" });
      } catch (cause) {
        setSave({ kind: "error", message: messageOf(cause) });
      }
    },
    [rpc, path],
  );
  const saveNow = useCallback(() => {
    if (saveRef.current.kind === "dirty" || saveRef.current.kind === "error") void write(false);
  }, [write]);

  const switchMode = (next: EditorMode) => {
    // Carry unsaved text across: each view starts from content.current.
    setPlainValue(content.current);
    setLoadVersion((version) => version + 1);
    setCodeUnavailable(null);
    setMode(next);
  };

  // Only host files come from the Files page; anything else gets bb's preview.
  if (source.kind !== "host") return <Original />;
  if (showPreview) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex items-center justify-end border-b border-border px-2 py-1">
          <Button variant="ghost" size="sm" onClick={() => setShowPreview(false)}>
            <Icon name="File" className="size-4" />
            Back to editor
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <Original />
        </div>
      </div>
    );
  }
  if (state.kind === "loading") return <Centered>Loading…</Centered>;
  if (state.kind === "error") {
    return (
      <Centered tone="error">
        {state.message}{" "}
        <button type="button" className="underline" onClick={load}>
          Retry
        </button>
      </Centered>
    );
  }
  if (state.kind === "unsupported") return <Original />;

  const useCode = mode === "code" && codeUnavailable === null;

  const onPlainKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveNow();
      return;
    }
    if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      const target = event.currentTarget;
      target.setRangeText("\t", target.selectionStart, target.selectionEnd, "end");
      setPlainValue(target.value);
      edited(target.value);
    }
  };

  const status =
    save.kind === "clean"
      ? "Saved"
      : save.kind === "dirty"
        ? "Unsaved changes"
        : save.kind === "saving"
          ? "Saving…"
          : save.kind === "conflict"
            ? "Changed on disk"
            : "Save failed";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1">
        <span
          className={cn(
            "min-w-0 flex-1 truncate px-1 text-xs",
            save.kind === "clean" ? "text-muted-foreground" : "text-foreground",
            (save.kind === "conflict" || save.kind === "error") && "text-destructive",
          )}
          title={path}
        >
          {status}
        </span>
        <div className="flex shrink-0 overflow-hidden rounded-md border border-border text-xs">
          {(["code", "plain"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={mode === option}
              onClick={() => mode !== option && switchMode(option)}
              className={cn(
                "cursor-pointer px-2 py-1 max-md:px-2.5 max-md:py-1.5",
                mode === option ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {option === "code" ? "Code" : "Plain"}
            </button>
          ))}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label={wrap ? "Turn off line wrap" : "Turn on line wrap"}
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          <Icon name={wrap ? "Eye" : "EyeOff"} className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label="Show bb's preview"
          onClick={() => setShowPreview(true)}
        >
          <Icon name="FileText" className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label="Reload from disk"
          disabled={save.kind === "saving"}
          onClick={() => {
            if (save.kind === "dirty" && !window.confirm("Discard your unsaved changes?")) return;
            load();
          }}
        >
          <Icon name="RotateCcw" className="size-4" />
        </Button>
        <Button
          size="sm"
          disabled={save.kind === "clean" || save.kind === "saving" || save.kind === "conflict"}
          onClick={saveNow}
        >
          Save
        </Button>
      </div>
      {save.kind === "conflict" ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-border bg-destructive/10 px-3 py-2 text-xs">
          <span className="min-w-0 flex-1">
            {save.currentSha256 === null
              ? "The file was deleted since you opened it."
              : "The file changed on disk since you opened it (maybe an agent edited it)."}
          </span>
          <Button size="sm" variant="outline" onClick={() => void write(true)}>
            Overwrite with mine
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (window.confirm("Discard your changes and load the file from disk?")) load();
            }}
          >
            Load theirs
          </Button>
        </div>
      ) : save.kind === "error" ? (
        <p role="alert" className="border-b border-border px-3 py-1.5 text-xs text-destructive">
          {save.message}
        </p>
      ) : null}
      {mode === "code" && codeUnavailable !== null ? (
        <p className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          Code mode isn't available ({codeUnavailable}), so this is the plain editor.
        </p>
      ) : null}
      {useCode ? (
        <CodeView
          key={loadVersion}
          path={path}
          initialValue={content.current}
          wrap={wrap}
          onEdit={edited}
          onSave={saveNow}
          onUnavailable={(reason) => {
            setPlainValue(content.current);
            setCodeUnavailable(reason);
          }}
        />
      ) : (
        <textarea
          value={plainValue}
          onChange={(event) => {
            setPlainValue(event.target.value);
            edited(event.target.value);
          }}
          onKeyDown={onPlainKeyDown}
          aria-label={`Contents of ${path}`}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          wrap={wrap ? "soft" : "off"}
          className={cn(
            "min-h-0 w-full flex-1 resize-none bg-background p-3 font-mono text-[13px] leading-5 text-foreground focus:outline-none max-md:text-base",
            wrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto whitespace-pre",
          )}
          style={{ tabSize: 4 }}
        />
      )}
    </div>
  );
}

/** Monaco, themed with bb's active code theme. Remount (via key) to reset its text. */
function CodeView({
  path,
  initialValue,
  wrap,
  onEdit,
  onSave,
  onUnavailable,
}: {
  path: string;
  initialValue: string;
  wrap: boolean;
  onEdit: (value: string) => void;
  onSave: () => void;
  onUnavailable: (reason: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const codeTheme = experimental_useCodeTheme();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<MonacoEditor | null>(null);
  const monaco = useRef<Monaco | null>(null);
  const [ready, setReady] = useState(false);
  // Latest callbacks/values without re-creating the editor.
  const latest = useRef({ onEdit, onSave, onUnavailable, codeTheme, wrap, initialValue });
  latest.current = { onEdit, onSave, onUnavailable, codeTheme, wrap, initialValue };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const assets = await rpc.call("monaco_assets", null);
        if (cancelled) return;
        if (assets === null) {
          latest.current.onUnavailable("bb's Monaco files weren't found");
          return;
        }
        const api = await loadMonaco(assets.baseUrl);
        if (cancelled || host.current === null) return;
        monaco.current = api;
        const theme = applyCodeTheme(api, latest.current.codeTheme);
        const compact = window.matchMedia("(max-width: 767px)").matches;
        const instance = api.editor.create(host.current, {
          value: latest.current.initialValue,
          language: languageFor(path),
          theme: theme.name,
          automaticLayout: true,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          wordWrap: latest.current.wrap ? "on" : "off",
          lineNumbers: compact ? "off" : "on",
          folding: !compact,
          glyphMargin: false,
          fontSize: compact ? 14 : 12,
          lineHeight: compact ? 22 : 20,
          fontFamily:
            getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || undefined,
          tabSize: 4,
          renderLineHighlight: "line",
          fixedOverflowWidgets: true,
          overflowWidgetsDomNode: overflowWidgetsNode(theme.base),
        });
        editor.current = instance;
        instance.onDidChangeModelContent(() => latest.current.onEdit(instance.getValue()));
        instance.addCommand(api.KeyMod.CtrlCmd | api.KeyCode.KeyS, () => latest.current.onSave());
        setReady(true);
      } catch (cause) {
        if (!cancelled) latest.current.onUnavailable(messageOf(cause));
      }
    })();
    return () => {
      cancelled = true;
      const instance = editor.current;
      editor.current = null;
      if (instance !== null) {
        instance.getModel()?.dispose();
        instance.dispose();
      }
    };
  }, [rpc, path]);

  // Follow bb's palette and light/dark switches live.
  useEffect(() => {
    const api = monaco.current;
    if (!ready || api === null) return;
    const theme = applyCodeTheme(api, codeTheme);
    api.editor.setTheme(theme.name);
    overflowWidgetsNode(theme.base);
  }, [ready, codeTheme]);

  useEffect(() => {
    editor.current?.updateOptions({ wordWrap: wrap ? "on" : "off" });
  }, [wrap]);

  return (
    <div className="relative min-h-0 w-full flex-1">
      <div ref={host} className="absolute inset-0" />
      {ready ? null : (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
          Loading editor…
        </div>
      )}
    </div>
  );
}

function Centered({ tone, children }: { tone?: "error"; children: ReactNode }) {
  return (
    <div
      role="status"
      className={cn(
        "flex h-full items-center justify-center p-6 text-center text-sm",
        tone === "error" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <span>{children}</span>
    </div>
  );
}

export default definePluginApp((app) => {
  // No extensions: bb never picks this for other files; the Files page
  // names it explicitly when it opens one.
  app.slots.fileOpener({
    id: EDITOR_ID,
    title: "Text editor",
    extensions: [],
    component: TextEditor,
  });
  app.slots.navPanel({
    id: "files",
    title: "Files",
    icon: "FolderOpen",
    path: "files",
    component: FilesPage,
  });
});
