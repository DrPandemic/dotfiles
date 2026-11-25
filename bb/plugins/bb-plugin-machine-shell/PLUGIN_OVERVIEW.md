Open a shell on any machine connected to bb, without leaving the app.

## What you get

- A **Machines** page in the left sidebar that lists every machine, shows
  whether it is connected, and opens a shell on it in the side panel. You
  can pick the start directory, and you can bring back shells that are still
  running.
- A `bb machine-shell` command that lists machines and opens, lists, and
  closes shells from a terminal.

## How it works

Shells run through bb's own terminals on the machine you pick, with your own
permissions. The plugin stores nothing and needs no account or API key.

## For agents

The bundled skill teaches agents to list machines with
`bb machine-shell list` and to manage shells with `bb machine-shell open`,
`shells`, and `close`.
