# bb-plugin-quota-bar

Two sidebar-footer icons showing the five-hour usage window for Claude Code and Codex as a ring with the used percentage. Clicking one opens its plan, window and reset time. The numbers come from the builtin `bb--provider-usage` plugin, which must stay enabled; the icons refresh every minute while the window is visible.

Under each window the panel shows the tokens used since the window started (all prompt tokens in, including cache reads and writes, and tokens out) and what they would have cost at API list prices. Hover the line for the cache split and a per-model breakdown. The counts come from the per-request usage Claude Code (`~/.claude/projects/**/*.jsonl`, subagents included) and Codex (`~/.codex/sessions/**/*.jsonl`) log on each machine. A host entry (`host.ts`) reads those logs on every connected machine, so the totals cover work done outside bb too. Each window's start is its reset time minus its length (five hours or seven days). A window scoped to a model, like `Weekly · Fable`, only counts that model. Each provider also gets a "This month" row: every model since the 1st of the month at midnight, in the server's local time. Prices live in `pricing.ts`. A model missing from that file is left out of the dollar figure, which then shows a trailing `+`.

Hovering a Claude Code or Codex thread in the sidebar shows a small card beside the row with the thread's all-time API-price equivalent and its tokens in and out. A content script adds the card to bb's own sidebar rows (`a[data-sidebar-thread-id]`). A thread's sessions come from its `thread/identity` events. Every logged request names the session that made it, so history copied into a forked session stays with the thread it came from. Child threads show their own cost. A thread's figure is cached in the page for a minute. Pi threads have no local usage logs, so they get no card.

Opening either panel also shows the OpenRouter dollar credits remaining, read from the same credential pi uses (the `openrouter` entry in `~/.pi/agent/auth.json`, or `OPENROUTER_API_KEY`). OpenRouter has no sidebar icon.

```
bb plugin install .
```
