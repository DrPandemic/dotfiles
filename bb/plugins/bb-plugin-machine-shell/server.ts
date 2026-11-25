// bb-plugin-machine-shell — backend entry.
//
// The Machines page (app.tsx) talks to bb's SDK directly from the browser, so
// the backend only provides the `bb machine-shell` CLI for agents and scripts.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Host = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;
const MAX_LISTED = 200;

const usage = [
  "Usage:",
  "  bb machine-shell list [--json]",
  "  bb machine-shell open <machine> [--cwd <path>] [--title <title>] [--json]",
  "  bb machine-shell shells <machine> [--all] [--json]",
  "  bb machine-shell close <terminal-id> [--json]",
  "",
  "<machine> is a machine name or host id (see `bb machine-shell list`).",
].join("\n");

interface ParsedArgs {
  json: boolean;
  all: boolean;
  cwd: string | null;
  title: string | null;
  positional: string[];
  error: string | null;
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    json: false,
    all: false,
    cwd: null,
    title: null,
    positional: [],
    error: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") parsed.json = true;
    else if (arg === "--all") parsed.all = true;
    else if (arg === "--cwd" || arg === "--title") {
      const value = argv[++i];
      if (value === undefined || value.trim() === "") {
        parsed.error = `${arg} needs a value`;
        break;
      }
      if (arg === "--cwd") parsed.cwd = value;
      else parsed.title = value.slice(0, 120);
    } else if (arg.startsWith("--")) {
      parsed.error = `Unknown option ${arg}`;
      break;
    } else parsed.positional.push(arg);
  }
  return parsed;
}

function hostLine(host: Host): string {
  const state =
    host.lifecycle.phase === "active" ? host.status : host.lifecycle.phase;
  return `${host.id}  ${host.name}  (${state}, ${host.type})`;
}

export default async function plugin(bb: BbPluginApi) {
  async function listHosts(): Promise<Host[]> {
    const hosts = await bb.sdk.hosts.list();
    return hosts.filter((host) => host.lifecycle.phase !== "destroyed");
  }

  /** Resolve a machine by exact id, then exact name, then case-insensitive name. */
  async function resolveHost(
    query: string,
  ): Promise<{ host: Host } | { error: string }> {
    const hosts = await listHosts();
    const byId = hosts.find((host) => host.id === query);
    if (byId) return { host: byId };
    const exact = hosts.filter((host) => host.name === query);
    const matches =
      exact.length > 0
        ? exact
        : hosts.filter(
            (host) => host.name.toLowerCase() === query.toLowerCase(),
          );
    if (matches.length === 1) return { host: matches[0]! };
    if (matches.length > 1) {
      return {
        error: `"${query}" matches several machines; use a host id:\n${matches.map(hostLine).join("\n")}`,
      };
    }
    return {
      error: `No machine named "${query}". Run "bb machine-shell list" to see machines.`,
    };
  }

  bb.cli.register({
    name: "machine-shell",
    summary: "Open and manage shells on bb machines",
    commands: [
      {
        name: "list",
        summary: "List machines",
        usage: "bb machine-shell list [--json]",
      },
      {
        name: "open",
        summary: "Start a shell on a machine and print its terminal id",
        usage:
          "bb machine-shell open <machine> [--cwd <path>] [--title <title>] [--json]",
      },
      {
        name: "shells",
        summary: "List shells opened on a machine",
        usage: "bb machine-shell shells <machine> [--all] [--json]",
      },
      {
        name: "close",
        summary: "Close a shell",
        usage: "bb machine-shell close <terminal-id> [--json]",
      },
    ],
    async run(argv) {
      const args = parseArgs(argv);
      if (args.error !== null) {
        return { exitCode: 1, stderr: `${args.error}\n\n${usage}` };
      }
      const [command, target, ...extra] = args.positional;
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: args.json ? JSON.stringify(value) : text,
      });
      const fail = (message: string) => ({ exitCode: 1, stderr: message });

      switch (command) {
        case undefined:
        case "help":
          return { exitCode: 0, stdout: usage };

        case "list": {
          if (target !== undefined) break;
          const hosts = (await listHosts()).slice(0, MAX_LISTED);
          return reply(
            hosts.map(({ id, name, status, type, lifecycle }) => ({
              id,
              name,
              status,
              type,
              phase: lifecycle.phase,
            })),
            hosts.length === 0 ? "No machines." : hosts.map(hostLine).join("\n"),
          );
        }

        case "open": {
          if (target === undefined || extra.length > 0) break;
          const resolved = await resolveHost(target);
          if ("error" in resolved) return fail(resolved.error);
          const { host } = resolved;
          if (host.status !== "connected") {
            return fail(`${host.name} is ${host.status}; it must be connected to open a shell.`);
          }
          const terminal = await bb.sdk.terminals.create({
            cols: DEFAULT_COLS,
            rows: DEFAULT_ROWS,
            scope: { kind: "host_path", hostId: host.id, cwd: args.cwd },
            start: { mode: "shell" },
            title: args.title ?? `${host.name} shell`,
          });
          return reply(
            terminal,
            `Opened ${terminal.id} on ${host.name} in ${terminal.initialCwd}.\nShow it from the Machines page in the bb sidebar.`,
          );
        }

        case "shells": {
          if (target === undefined || extra.length > 0) break;
          const resolved = await resolveHost(target);
          if ("error" in resolved) return fail(resolved.error);
          const { sessions: terminals } = await bb.sdk.terminals.list({
            scope: { kind: "host_path", hostId: resolved.host.id },
          });
          const shown = terminals
            .filter((t) => args.all || t.status !== "exited")
            .slice(0, MAX_LISTED);
          return reply(
            shown,
            shown.length === 0
              ? `No shells on ${resolved.host.name}.`
              : shown
                  .map((t) => `${t.id}  ${t.status}  ${t.title}  ${t.initialCwd}`)
                  .join("\n"),
          );
        }

        case "close": {
          if (target === undefined || extra.length > 0) break;
          const terminal = await bb.sdk.terminals.close({
            terminalId: target,
            mode: "force",
          });
          return reply(terminal, `Closed ${terminal.id}.`);
        }
      }
      return { exitCode: 1, stderr: usage };
    },
  });
}
