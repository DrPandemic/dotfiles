// bb-plugin-machine-shell — frontend entry.
//
// A "Machines" sidebar page that lists every bb machine and opens a shell on
// one in the page's side panel. Everything goes through useSdk(), which runs
// with the signed-in user's own authority.
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Sdk = ReturnType<typeof useSdk>;
type Host = Awaited<ReturnType<Sdk["hosts"]["list"]>>[number];
type Terminal = Awaited<
  ReturnType<Sdk["terminals"]["list"]>
>["sessions"][number];

const REFRESH_MS = 10_000;

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Machines plus their live shells, refreshed on an interval and on demand. */
function useMachines() {
  const sdk = useSdk();
  const [hosts, setHosts] = useState<Host[] | null>(null);
  const [shells, setShells] = useState<Record<string, Terminal[]>>({});
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    try {
      const all = (await sdk.hosts.list()).filter(
        (host) => host.lifecycle.phase !== "destroyed",
      );
      all.sort(
        (a, b) =>
          Number(b.status === "connected") - Number(a.status === "connected") ||
          a.name.localeCompare(b.name),
      );
      const entries = await Promise.all(
        all
          .filter((host) => host.status === "connected")
          .map(async (host) => {
            try {
              const { sessions } = await sdk.terminals.list({
                scope: { kind: "host_path", hostId: host.id },
              });
              return [
                host.id,
                sessions.filter((s) => s.status === "running" || s.status === "starting"),
              ] as const;
            } catch {
              return [host.id, []] as const;
            }
          }),
      );
      setHosts(all);
      setShells(Object.fromEntries(entries));
      setError(null);
    } catch (cause) {
      setError(message(cause));
    }
  }, [sdk]);

  useEffect(() => {
    void refetch();
    const timer = setInterval(() => void refetch(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refetch]);

  return { sdk, hosts, shells, error, setError, refetch };
}

function StatusDot({ host }: { host: Host }) {
  const connected = host.status === "connected";
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        connected ? "bg-emerald-500" : "bg-muted-foreground/40",
      )}
    />
  );
}

function hostState(host: Host): string {
  if (host.lifecycle.phase !== "active") return host.lifecycle.phase;
  return host.status;
}

function MachineRow({
  host,
  shells,
  cwd,
  busy,
  onOpen,
  onShow,
}: {
  host: Host;
  shells: Terminal[];
  cwd: string;
  busy: boolean;
  onOpen: () => void;
  onShow: (terminal: Terminal) => void;
}) {
  const connected = host.status === "connected";
  return (
    <li className="py-3 text-sm">
      <div className="flex items-center gap-3">
        <StatusDot host={host} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{host.name}</div>
          <div className="truncate text-xs text-muted-foreground">
            {hostState(host)} · {host.type}
            <span className="hidden font-mono sm:inline"> · {host.id}</span>
          </div>
        </div>
        <Button
          size="sm"
          disabled={!connected || busy}
          onClick={onOpen}
          aria-label={
            connected
              ? `Open a shell on ${host.name}${cwd ? ` in ${cwd}` : ""}`
              : `${host.name} is not connected`
          }
        >
          <Icon name="Terminal" className="size-4" />
          {busy ? "Opening…" : "Open shell"}
        </Button>
      </div>
      {shells.length > 0 ? (
        <ul className="mt-2 space-y-1 pl-5">
          {shells.map((terminal) => (
            <li key={terminal.id} className="flex items-center gap-2">
              <Icon name="ComputerTerminal01" className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-xs">
                {terminal.title}
                <span className="font-mono text-muted-foreground">
                  {" "}
                  {terminal.initialCwd}
                </span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => onShow(terminal)}
              >
                Show
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function MachinesPage() {
  const { sdk, hosts, shells, error, setError, refetch } = useMachines();
  const navigate = useBbNavigate();
  const [cwd, setCwd] = useState("");
  const [opening, setOpening] = useState<string | null>(null);

  const show = useCallback(
    async (terminalId: string) => {
      const shown = await navigate.experimental_openTerminal({ terminalId });
      if (!shown) setError("bb could not show that shell; it may have exited.");
    },
    [navigate, setError],
  );

  const open = async (host: Host) => {
    if (opening !== null) return;
    setOpening(host.id);
    try {
      const terminal = await sdk.terminals.create({
        cols: 120,
        rows: 32,
        scope: {
          kind: "host_path",
          hostId: host.id,
          cwd: cwd.trim() === "" ? null : cwd.trim(),
        },
        start: { mode: "shell" },
        title: `${host.name} shell`,
      });
      await show(terminal.id);
      void refetch();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl space-y-4 p-4 md:p-5">
        <div className="flex items-center gap-2">
          <Input
            value={cwd}
            onChange={(event) => setCwd(event.target.value)}
            placeholder="Start directory (default: home)"
            aria-label="Start directory"
            className="font-mono"
          />
          <Button variant="ghost" onClick={() => void refetch()}>
            Refresh
          </Button>
        </div>
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {hosts === null ? (
          <EmptyState>Loading machines…</EmptyState>
        ) : hosts.length === 0 ? (
          <EmptyState>No machines are enrolled in bb yet.</EmptyState>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
            {hosts.map((host) => (
              <MachineRow
                key={host.id}
                host={host}
                shells={shells[host.id] ?? []}
                cwd={cwd.trim()}
                busy={opening === host.id}
                onOpen={() => void open(host)}
                onShow={(terminal) => void show(terminal.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// xterm.js turns off autocorrect, autocapitalize and spellcheck on its hidden
// input but leaves autocomplete on, so phone keyboards keep offering
// suggestions in the shell. autocomplete="off" makes Android's WebView send
// the keyboard NO_SUGGESTIONS, but only if the attribute is there when the
// input gains focus: the page re-sends a field's flags to the keyboard on a
// focus change, not on an attribute change. bb focuses the input in the same
// step that creates it, before a MutationObserver could run, so the attributes
// go on inside focus() itself. The observer covers inputs focused some other
// way. Both are undone when the plugin unloads.
const TERMINAL_INPUT = "textarea.xterm-helper-textarea";
const NO_SUGGESTIONS: Record<string, string> = {
  autocomplete: "off",
  autocorrect: "off",
  autocapitalize: "off",
  spellcheck: "false",
};

function disableTerminalSuggestions(): () => void {
  const touched = new Map<HTMLTextAreaElement, Record<string, string | null>>();
  const patch = (input: HTMLTextAreaElement) => {
    if (touched.has(input)) return;
    const previous: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(NO_SUGGESTIONS)) {
      previous[name] = input.getAttribute(name);
      input.setAttribute(name, value);
    }
    touched.set(input, previous);
  };

  const proto = HTMLTextAreaElement.prototype;
  const originalFocus = proto.focus;
  const patchedFocus = function (this: HTMLTextAreaElement, options?: FocusOptions) {
    if (this.matches(TERMINAL_INPUT)) patch(this);
    return originalFocus.call(this, options);
  };
  proto.focus = patchedFocus;

  const scan = (root: ParentNode) => {
    if (root instanceof HTMLTextAreaElement && root.matches(TERMINAL_INPUT)) {
      patch(root);
    }
    root.querySelectorAll<HTMLTextAreaElement>(TERMINAL_INPUT).forEach(patch);
  };
  scan(document);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach((node) => {
        if (node instanceof Element) scan(node);
      });
    }
    for (const input of touched.keys()) {
      if (!input.isConnected) touched.delete(input);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  return () => {
    observer.disconnect();
    // Leave a later wrapper from someone else in place rather than drop it.
    if (proto.focus === patchedFocus) proto.focus = originalFocus;
    for (const [input, previous] of touched) {
      for (const [name, value] of Object.entries(previous)) {
        if (value === null) input.removeAttribute(name);
        else input.setAttribute(name, value);
      }
    }
    touched.clear();
  };
}

// xterm.js swallows touches on a terminal: its gesture listener sits on
// document and calls preventDefault() and stopPropagation() on touchmove and
// touchend. bb's swipes (swipe right to close the side panel, then to open
// the sidebar) track touchmove and touchend on window, after document. They
// give up when a move arrives already cancelled, and when touchend never
// arrives they stay stuck mid-swipe, so later swipes anywhere do nothing.
// For a touch that starts on a terminal, turn those two calls into no-ops for
// xterm: on moves until the gesture turns out to be vertical (thresholds match
// bb's swipe), and stopPropagation on the final touchend/touchcancel. The real
// methods come back before the event reaches window, so bb can still claim it.
const TERMINAL_SCREEN = ".xterm-screen";
const SWIPE_SLOP = 12;

type Patchable = { preventDefault?: unknown; stopPropagation?: unknown };

function letSwipesThroughTerminals(): () => void {
  let gesture: { id: number; x: number; y: number; vertical: boolean } | null = null;
  const noop = () => undefined;
  const neutralize = (event: Event, names: (keyof Patchable)[]) => {
    for (const name of names) {
      Object.defineProperty(event, name, { value: noop, configurable: true });
    }
  };
  // Deleting the own properties exposes the real prototype methods again.
  const restore = (event: Event) => {
    delete (event as Patchable).preventDefault;
    delete (event as Patchable).stopPropagation;
  };
  const finish = (event: Event) => {
    restore(event);
    reset();
  };
  const reset = () => {
    gesture = null;
    document.removeEventListener("touchmove", restore);
    document.removeEventListener("touchend", finish);
    document.removeEventListener("touchcancel", finish);
  };

  const onStart = (event: TouchEvent) => {
    reset();
    const touch = event.touches.item(0);
    if (event.touches.length !== 1 || touch === null) return;
    if (!(event.target instanceof Element) || !event.target.closest(TERMINAL_SCREEN)) return;
    gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, vertical: false };
    // Added now, long after xterm's, so these run after its document listener.
    document.addEventListener("touchmove", restore);
    document.addEventListener("touchend", finish);
    document.addEventListener("touchcancel", finish);
  };
  const onMove = (event: TouchEvent) => {
    if (gesture === null || gesture.vertical) return;
    const touch = Array.from(event.touches).find((t) => t.identifier === gesture?.id);
    if (touch === undefined) return;
    const dx = Math.abs(touch.clientX - gesture.x);
    const dy = Math.abs(touch.clientY - gesture.y);
    if (dy > SWIPE_SLOP && dy > dx * 1.15) {
      gesture.vertical = true;
      return;
    }
    neutralize(event, ["preventDefault", "stopPropagation"]);
  };
  const onEnd = (event: TouchEvent) => {
    if (gesture !== null) neutralize(event, ["stopPropagation"]);
  };

  const capture = { capture: true, passive: true } as const;
  document.addEventListener("touchstart", onStart, capture);
  document.addEventListener("touchmove", onMove, capture);
  document.addEventListener("touchend", onEnd, capture);
  document.addEventListener("touchcancel", onEnd, capture);
  return () => {
    reset();
    document.removeEventListener("touchstart", onStart, capture);
    document.removeEventListener("touchmove", onMove, capture);
    document.removeEventListener("touchend", onEnd, capture);
    document.removeEventListener("touchcancel", onEnd, capture);
  };
}

// xterm.js only selects text with a mouse, and bb's terminal menu offers Copy
// only when there is a selection, so on a phone nothing can be copied. Turn a
// long press on a terminal into the mouse input xterm understands: a double
// click (selects the word under the finger), mouse moves while the finger
// drags (extends by words), and a mouse up on release. Then open bb's terminal
// menu, which now lists Copy. While selecting, the touch is kept from
// everything else: scrolling, bb's swipes, and the long-press menu that would
// otherwise open mid-drag.
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 10;

function selectTextByLongPress(): () => void {
  type Press = {
    id: number;
    target: Element;
    x: number;
    y: number;
    lastX: number;
    lastY: number;
    timer: number | null;
    selecting: boolean;
    forceSelection: boolean;
  };
  let press: Press | null = null;
  let syntheticMenu = false;

  const mouse = (type: string, target: EventTarget, p: Press, detail: number) => {
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: p.lastX,
        clientY: p.lastY,
        screenX: p.lastX,
        screenY: p.lastY,
        button: 0,
        buttons: type === "mouseup" ? 0 : 1,
        detail,
        // In mouse-reporting mode (vim, tmux) xterm sends mouse input to the
        // app; shift makes it select instead. Outside it, shift would mean
        // "extend the previous selection", so only set it when needed.
        shiftKey: p.forceSelection,
      }),
    );
  };
  const touchFor = (event: TouchEvent, id: number) =>
    Array.from(event.changedTouches).find((t) => t.identifier === id) ??
    Array.from(event.touches).find((t) => t.identifier === id);

  const clear = () => {
    if (press?.timer != null) window.clearTimeout(press.timer);
    press = null;
  };

  const beginSelecting = () => {
    const p = press;
    if (p === null) return;
    p.timer = null;
    p.selecting = true;
    // Reset what already started tracking this touch: bb's side-panel swipe
    // and its terminal tap handling (touchcancel), and the long-press menu
    // timer of bb's context menu (pointercancel).
    const touch = new Touch({ identifier: p.id, target: p.target, clientX: p.lastX, clientY: p.lastY });
    p.target.dispatchEvent(
      new TouchEvent("touchcancel", { bubbles: true, cancelable: false, changedTouches: [touch], touches: [] }),
    );
    p.target.dispatchEvent(
      new PointerEvent("pointercancel", { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
    mouse("mousedown", p.target, p, 2);
    navigator.vibrate?.(10);
  };

  // Our own synthetic events (untrusted) must not drive or end the gesture.
  const onStart = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    clear();
    const touch = event.touches.item(0);
    if (event.touches.length !== 1 || touch === null) return;
    if (!(event.target instanceof Element) || !event.target.closest(TERMINAL_SCREEN)) return;
    const xterm = event.target.closest(".xterm");
    press = {
      id: touch.identifier,
      target: event.target,
      x: touch.clientX,
      y: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      timer: window.setTimeout(beginSelecting, LONG_PRESS_MS),
      selecting: false,
      forceSelection: xterm?.classList.contains("enable-mouse-events") ?? false,
    };
  };
  const onMove = (event: TouchEvent) => {
    if (press === null || !event.isTrusted) return;
    const touch = touchFor(event, press.id);
    if (touch === undefined) return;
    press.lastX = touch.clientX;
    press.lastY = touch.clientY;
    if (!press.selecting) {
      const moved = Math.hypot(touch.clientX - press.x, touch.clientY - press.y);
      if (moved > LONG_PRESS_SLOP) clear();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    mouse("mousemove", document, press, 0);
  };
  const onEnd = (event: TouchEvent) => {
    const p = press;
    if (p === null || !event.isTrusted || touchFor(event, p.id) === undefined) return;
    clear();
    if (!p.selecting) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "touchcancel") {
      mouse("mouseup", document, p, 0);
      return;
    }
    mouse("mouseup", document, p, 0);
    syntheticMenu = true;
    try {
      p.target.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: p.lastX,
          clientY: p.lastY,
          button: 2,
        }),
      );
    } finally {
      syntheticMenu = false;
    }
  };
  const onContextMenu = (event: Event) => {
    // The phone's own long-press menu fires mid-gesture; only ours gets through.
    if (press !== null && !syntheticMenu) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  const passive = { capture: true, passive: true } as const;
  const active = { capture: true, passive: false } as const;
  window.addEventListener("touchstart", onStart, passive);
  window.addEventListener("touchmove", onMove, active);
  window.addEventListener("touchend", onEnd, active);
  window.addEventListener("touchcancel", onEnd, active);
  window.addEventListener("contextmenu", onContextMenu, active);
  return () => {
    clear();
    window.removeEventListener("touchstart", onStart, passive);
    window.removeEventListener("touchmove", onMove, active);
    window.removeEventListener("touchend", onEnd, active);
    window.removeEventListener("touchcancel", onEnd, active);
    window.removeEventListener("contextmenu", onContextMenu, active);
  };
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "terminal-no-suggestions",
    mount: () => disableTerminalSuggestions(),
  });
  app.contentScripts.register({
    id: "terminal-swipe-through",
    mount: () => letSwipesThroughTerminals(),
  });
  app.contentScripts.register({
    id: "terminal-touch-select",
    mount: () => selectTextByLongPress(),
  });
  app.slots.navPanel({
    id: "machines",
    title: "Machines",
    icon: "Terminal",
    path: "machines",
    component: MachinesPage,
  });
});
