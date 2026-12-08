import { useEffect, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { Credits, Estimate, Estimates, Quota, QuotaWindow, Quotas, rpcContract, ThreadCost } from "./rpc";

const HOVER_DELAY_MS = 350;
const THREAD_COST_TTL_MS = 60_000;
const ROW_SELECTOR = "a[data-sidebar-thread-id]";

/**
 * Hovering a sidebar thread row shows a small card beside it with the
 * thread's API-price equivalent. Rows are bb's own links, so this attaches
 * one delegated listener instead of decorating each row.
 */
function mountThreadCostHover({ pluginId, signal }: { pluginId: string; signal: AbortSignal }): () => void {
  const cache = new Map<string, { at: number; cost: Promise<ThreadCost | null> }>();
  const card = document.createElement("div");
  card.setAttribute("role", "tooltip");
  card.style.cssText = [
    "position:fixed",
    "z-index:60",
    "display:none",
    "pointer-events:none",
    "padding:6px 8px",
    "border-radius:6px",
    "font-size:12px",
    "line-height:1.35",
    "white-space:nowrap",
    "font-variant-numeric:tabular-nums",
    "background:var(--popover, #fff)",
    "color:var(--popover-foreground, #111)",
    "border:1px solid var(--border, rgba(0,0,0,.12))",
    "box-shadow:0 4px 12px rgba(0,0,0,.12)",
  ].join(";");
  document.body.append(card);

  let row: HTMLElement | null = null;
  let timer: number | null = null;

  const costOf = (threadId: string): Promise<ThreadCost | null> => {
    const hit = cache.get(threadId);
    if (hit && Date.now() - hit.at < THREAD_COST_TTL_MS) return hit.cost;
    const cost = fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/threadCosts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keys: [threadId] }),
      signal,
    })
      .then((response) => response.json() as Promise<{ ok?: boolean; result?: Record<string, ThreadCost | null> }>)
      .then((body) => (body.ok === true ? (body.result?.[threadId] ?? null) : null))
      .catch(() => {
        cache.delete(threadId);
        return null;
      });
    cache.set(threadId, { at: Date.now(), cost });
    return cost;
  };

  const hide = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    row = null;
    card.style.display = "none";
  };

  const show = (target: HTMLElement, cost: ThreadCost) => {
    const rect = target.getBoundingClientRect();
    const price = document.createElement("div");
    price.style.fontWeight = "600";
    price.textContent = `≈ ${formatUsd(cost.costUsd)}${cost.unpricedModels.length > 0 ? "+" : ""} at API prices`;
    const tokens = document.createElement("div");
    tokens.style.opacity = "0.7";
    tokens.textContent = `${formatTokens(cost.inputTokens)} in · ${formatTokens(cost.outputTokens)} out`;
    card.replaceChildren(price, tokens);
    card.style.left = `${Math.round(rect.right + 8)}px`;
    card.style.top = `${Math.round(rect.top + rect.height / 2)}px`;
    card.style.transform = "translateY(-50%)";
    card.style.display = "block";
  };

  const onOver = (event: MouseEvent) => {
    const target = (event.target as Element | null)?.closest<HTMLElement>(ROW_SELECTOR) ?? null;
    if (target === row) return;
    hide();
    if (target === null) return;
    row = target;
    const threadId = target.dataset.sidebarThreadId ?? "";
    timer = window.setTimeout(() => {
      void costOf(threadId).then((cost) => {
        // Only if the pointer is still on the same row.
        if (row !== target || cost === null || (cost.costUsd === 0 && cost.unpricedModels.length === 0)) return;
        show(target, cost);
      });
    }, HOVER_DELAY_MS);
  };

  document.addEventListener("mouseover", onOver, { signal });
  document.addEventListener("scroll", hide, { capture: true, signal });
  document.addEventListener("mousedown", hide, { signal });
  window.addEventListener("blur", hide, { signal });
  return () => {
    hide();
    card.remove();
  };
}

type ProviderKey = "anthropic" | "openai";

const PROVIDERS: Record<ProviderKey, { id: string; name: string; icon: string; color: string }> = {
  anthropic: { id: "anthropic", name: "Claude", icon: "Asterisk", color: "#D97757" },
  openai: { id: "openai", name: "Codex", icon: "Aperture", color: "#10A37F" },
};

const POLL_MS = 60_000;
const DANGER_PERCENT = 80;
const DANGER_COLOR = "#EF4444";
const LOW_BALANCE_USD = 5;
const OPENROUTER_COLOR = "#8B5CF6";
const BADGE_ATTR = "data-quota-bar-badge";

function formatReset(resetsAt: string | null): string {
  if (resetsAt === null) return "";
  const minutes = Math.max(0, Math.round((Date.parse(resetsAt) - Date.now()) / 60_000));
  const span = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
  return `resets in ${span}`;
}

function shortWindow(quota: Quota): QuotaWindow | null {
  if (quota === null) return null;
  return quota.windows.find((w) => /five-hour|5-hour|5h/i.test(w.label)) ?? quota.windows[0];
}

function formatTokens(count: number): string {
  if (count >= 1e9) return `${(count / 1e9).toFixed(1)}B`;
  if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`;
  if (count >= 1e3) return `${(count / 1e3).toFixed(count >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(count));
}

function formatUsd(amount: number): string {
  return amount >= 100 ? `$${Math.round(amount).toLocaleString()}` : `$${amount.toFixed(2)}`;
}

function estimateTitle(estimate: Estimate): string {
  const cachedPercent =
    estimate.inputTokens > 0 ? Math.round((estimate.cacheReadTokens / estimate.inputTokens) * 100) : 0;
  return [
    `Input ${estimate.inputTokens.toLocaleString()} tokens`,
    `  cache reads ${estimate.cacheReadTokens.toLocaleString()} (${cachedPercent}%)`,
    `  cache writes ${estimate.cacheWriteTokens.toLocaleString()}`,
    `Output ${estimate.outputTokens.toLocaleString()} tokens`,
    "",
    ...estimate.models.map(
      (m) =>
        `${m.model}: ${formatTokens(m.inputTokens)} in · ${formatTokens(m.outputTokens)} out · ${
          m.costUsd === null ? "no price" : formatUsd(m.costUsd)
        }`,
    ),
    "",
    "From the Claude Code / Codex session logs on every machine, priced at API list rates.",
  ].join("\n");
}

function EstimateLine({ estimate }: { estimate: Estimate | null | undefined }) {
  if (estimate === undefined) return <span className="text-muted-foreground/70">Estimating API cost…</span>;
  if (estimate === null) return null;
  if (estimate.inputTokens === 0 && estimate.outputTokens === 0) {
    return <span className="text-muted-foreground/70">No logged requests in this window</span>;
  }
  return (
    <span
      className="flex items-baseline justify-between gap-2 whitespace-nowrap text-muted-foreground/80"
      title={estimateTitle(estimate)}
    >
      <span className="truncate tabular-nums">
        {formatTokens(estimate.inputTokens)} in · {formatTokens(estimate.outputTokens)} out
      </span>
      <span className="tabular-nums text-foreground">
        ≈ {formatUsd(estimate.costUsd)}
        {estimate.unpricedModels.length > 0 ? "+" : ""}
      </span>
    </span>
  );
}

function WindowRow({
  window,
  color,
  estimate,
}: {
  window: QuotaWindow;
  color: string;
  /** undefined while loading; null when there is no estimate for this window. */
  estimate: Estimate | null | undefined;
}) {
  const percent = Math.min(100, Math.max(0, window.usedPercent));
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-muted-foreground">
        <span>
          {window.label}
          {window.resetsAt ? ` · ${formatReset(window.resetsAt)}` : ""}
        </span>
        <span className="tabular-nums text-foreground">{Math.round(window.usedPercent)}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full"
          style={{ width: `${percent}%`, backgroundColor: percent >= DANGER_PERCENT ? DANGER_COLOR : color }}
        />
      </div>
      <EstimateLine estimate={estimate} />
    </div>
  );
}

function ProviderQuota({
  provider,
  quota,
  estimates,
}: {
  provider: ProviderKey;
  quota: Quota;
  estimates: Estimates | null | undefined;
}) {
  const { name, color } = PROVIDERS[provider];
  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium text-foreground">
        {name}
        {quota?.plan ? <span className="text-muted-foreground"> · {quota.plan}</span> : null}
      </span>
      {quota === null ? (
        <span className="text-muted-foreground">No usage reported. Is {name} signed in?</span>
      ) : (
        quota.windows.map((window) => (
          <WindowRow
            key={window.label}
            window={window}
            color={color}
            estimate={estimates === undefined ? undefined : (estimates?.windows[`${provider}:${window.label}`] ?? null)}
          />
        ))
      )}
      {estimates === null ? null : (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">
            This month
            {estimates === undefined
              ? ""
              : ` · since ${new Date(estimates.monthStartMs).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`}
          </span>
          {/* `month` is the server's MONTH_LABEL pseudo window. */}
          <EstimateLine estimate={estimates === undefined ? undefined : (estimates.windows[`${provider}:month`] ?? null)} />
        </div>
      )}
    </div>
  );
}

function OpenRouterCredits({ credits }: { credits: Credits }) {
  const low = credits !== null && credits.remaining <= LOW_BALANCE_USD;
  const usedPercent =
    credits !== null && credits.total !== null && credits.usage !== null && credits.total > 0
      ? Math.min(100, Math.max(0, (credits.usage / credits.total) * 100))
      : null;
  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium text-foreground">
        OpenRouter <span className="text-muted-foreground">· pi credits</span>
      </span>
      {credits === null ? (
        <span className="text-muted-foreground">No credits reported. Is OpenRouter signed in to pi?</span>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2 text-muted-foreground">
            <span>Credits left</span>
            <span className={`tabular-nums ${low ? "text-destructive" : "text-foreground"}`}>
              ${credits.remaining.toFixed(2)}
            </span>
          </div>
          {usedPercent !== null ? (
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full"
                style={{ width: `${usedPercent}%`, backgroundColor: low ? DANGER_COLOR : OPENROUTER_COLOR }}
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function QuotaDetails({ provider }: { provider: ProviderKey }) {
  const rpc = useRpc<typeof rpcContract>();
  const [quotas, setQuotas] = useState<Quotas | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Loaded separately so a slow log scan never holds up the quota bars.
  // undefined while loading, null when the estimate failed.
  const [estimates, setEstimates] = useState<Estimates | null | undefined>(undefined);
  useEffect(() => {
    rpc.call("quota", { force: true }).then(setQuotas, (cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
    rpc.call("estimates", {}).then(setEstimates, () => setEstimates(null));
  }, [rpc]);
  const order = [provider, ...(Object.keys(PROVIDERS) as ProviderKey[]).filter((key) => key !== provider)];
  return (
    <div className="flex flex-col gap-3 px-3 py-2 text-xs">
      {error !== null ? (
        <span className="text-destructive">{error}</span>
      ) : quotas === null ? (
        <span className="text-muted-foreground">Loading…</span>
      ) : (
        <>
          {order.map((key) => (
            <ProviderQuota key={key} provider={key} quota={quotas[key]} estimates={estimates} />
          ))}
          {estimates && estimates.unreachable.length > 0 ? (
            <span className="text-muted-foreground/70">
              API cost leaves out {estimates.unreachable.join(", ")} (machine unreachable).
            </span>
          ) : null}
          <div className="border-t border-border" />
          <OpenRouterCredits credits={quotas.openrouter} />
        </>
      )}
    </div>
  );
}

function ringSvg(percent: number, color: string): string {
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const filled = (Math.min(100, Math.max(0, percent)) / 100) * circumference;
  return `<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" style="position:absolute;inset:0;margin:auto;transform:rotate(-90deg)"><circle cx="11" cy="11" r="${radius}" fill="none" stroke="currentColor" stroke-opacity="0.2" stroke-width="2"/><circle cx="11" cy="11" r="${radius}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${filled} ${circumference}"/></svg>`;
}

function badgeHtml(provider: ProviderKey, quota: Quota): string {
  const window = shortWindow(quota);
  if (window === null) return "";
  const percent = Math.round(window.usedPercent);
  const color = percent >= DANGER_PERCENT ? DANGER_COLOR : PROVIDERS[provider].color;
  const fontSize = percent >= 100 ? 7 : 9;
  return `${ringSvg(percent, color)}<span style="position:relative;font-size:${fontSize}px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums">${percent}</span>`;
}

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "thread-cost-hover", mount: mountThreadCostHover });

  for (const provider of Object.keys(PROVIDERS) as ProviderKey[]) {
    const { id, name, icon } = PROVIDERS[provider];
    app.experimental_sidebarFooter.register({
      kind: "disclosure",
      id,
      label: `${name} usage`,
      icon,
      component: () => <QuotaDetails provider={provider} />,
    });
  }

  app.contentScripts.register({
    id: "footer-badges",
    mount({ pluginId, signal }) {
      let quotas: Quotas | null = null;
      let frame: number | null = null;

      const decorate = () => {
        frame = null;
        for (const provider of Object.keys(PROVIDERS) as ProviderKey[]) {
          const button = document.querySelector<HTMLElement>(
            `[data-testid="plugin-sidebar-footer-item-${pluginId}-${PROVIDERS[provider].id}"]`,
          );
          if (button === null) continue;
          const html = quotas === null ? "" : badgeHtml(provider, quotas[provider]);
          let badge = button.querySelector<HTMLElement>(`[${BADGE_ATTR}]`);
          const icon = button.querySelector<HTMLElement>(":scope > [data-icon-root]");
          if (html === "") {
            badge?.remove();
            if (icon) icon.style.display = "";
            continue;
          }
          if (badge === null) {
            badge = document.createElement("span");
            badge.setAttribute(BADGE_ATTR, "");
            badge.style.cssText =
              "position:relative;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;pointer-events:none";
            button.append(badge);
          }
          if (badge.dataset.html !== html) {
            badge.innerHTML = html;
            badge.dataset.html = html;
          }
          if (icon && icon.style.display !== "none") icon.style.display = "none";
        }
      };
      const schedule = () => {
        if (frame === null) frame = requestAnimationFrame(decorate);
      };

      const refresh = async () => {
        try {
          const response = await fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/quota`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ force: false }),
            signal,
          });
          const body = (await response.json()) as { ok?: boolean; result?: Quotas };
          quotas = response.ok && body.ok === true && body.result ? body.result : null;
        } catch {
          if (signal.aborted) return;
          quotas = null;
        }
        schedule();
      };

      const observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true });
      const timer = window.setInterval(() => {
        if (document.visibilityState === "visible") void refresh();
      }, POLL_MS);
      const onVisible = () => {
        if (document.visibilityState === "visible") void refresh();
      };
      document.addEventListener("visibilitychange", onVisible);
      const firstRefresh = requestIdleCallback(() => void refresh(), { timeout: 5_000 });

      return () => {
        cancelIdleCallback(firstRefresh);
        observer.disconnect();
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", onVisible);
        if (frame !== null) cancelAnimationFrame(frame);
        quotas = null;
        decorate();
      };
    },
  });
});
