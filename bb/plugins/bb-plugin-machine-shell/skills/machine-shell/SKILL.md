---
name: machine-shell
description: List bb machines and open, list, or close shells on them with the `bb machine-shell` CLI. Use when the user asks to open a shell or terminal on a machine (host), see which machines exist, or clean up shells opened on a machine.
---

# Machine Shell

The Machine Shell plugin opens interactive shells on any machine enrolled in
bb. People use the **Machines** page in the bb sidebar: each connected
machine has an **Open shell** button, which opens the shell in the page's
side panel, and a **Show** button for each shell that is still running.

## Commands

| Command | Effect |
| --- | --- |
| `bb machine-shell list` | List machines with their host id, status, and type. |
| `bb machine-shell open <machine> [--cwd <path>] [--title <title>]` | Start a login shell on a connected machine and print its terminal id. Without `--cwd`, it starts in the machine's home directory. |
| `bb machine-shell shells <machine> [--all]` | List shells opened on that machine; `--all` includes exited ones. |
| `bb machine-shell close <terminal-id>` | Close a shell. |

`<machine>` is a machine name (case-insensitive) or a host id. Add `--json`
to any command when the output drives code.

## Rules

- A shell opened from the CLI runs on the machine but is not on anyone's
  screen. Tell the user to open the **Machines** page and press **Show** on
  it. Prefer that page when the user wants to type in the shell themselves.
- To run a command on a machine, use your normal tools on that machine when
  you can. Do not open a shell just to run one command.
- Close only the shells you opened, unless the user asks you to close others.
- If a name matches several machines, run the command again with the host id
  that the error lists.
