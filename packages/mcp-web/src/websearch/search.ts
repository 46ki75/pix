import {
  MAX_QUERY_LENGTH,
  MAX_RESULTS,
  McpToolError,
  type Provider,
  type ProviderId,
  SearchError,
  type SearchResponse,
  type Selection,
} from "./types.ts";

const QUOTA_COOLDOWN_MS = 15 * 60_000;

export function createSearch(
  providers: Provider[],
  options: { now?: () => number; random?: () => number } = {},
) {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const cooldowns = new Map<ProviderId, number>();
  const preferences = new Map<string, { provider?: ProviderId }>();

  return {
    clearSessions() {
      preferences.clear();
    },
    async search(
      query: string,
      options: {
        selection: Selection;
        sessionId: string;
        signal?: AbortSignal;
      },
    ): Promise<SearchResponse> {
      const text = query.trim();
      if (!text || text.length > MAX_QUERY_LENGTH) {
        throw new SearchError(
          `Search query must contain 1–${MAX_QUERY_LENGTH} characters.`,
        );
      }
      const { signal, selection, sessionId } = options;
      signal?.throwIfAborted();
      if (selection === "none") {
        throw new SearchError(
          "Web search is disabled (PIX_WEBSEARCH_PROVIDER=none).",
        );
      }
      const auto = selection === "auto" || typeof selection !== "string";
      const enabled =
        typeof selection === "string"
          ? providers.filter(
              (provider) => selection === "auto" || provider.id === selection,
            )
          : providers.filter((provider) => selection.includes(provider.id));
      if (!enabled.length) {
        throw new SearchError(
          auto
            ? "No enabled web search providers are available."
            : "Selected web search provider is unavailable.",
        );
      }
      const preference = preferences.get(sessionId) ?? {};
      if (auto) preferences.set(sessionId, preference);
      const attempted = new Set<ProviderId>();

      while (true) {
        signal?.throwIfAborted();
        const available = auto
          ? enabled.filter(
              (provider) =>
                !attempted.has(provider.id) &&
                (cooldowns.get(provider.id) ?? 0) <= now(),
            )
          : enabled;
        const provider =
          available.find((item) => item.id === preference.provider) ??
          available[Math.floor(random() * available.length)];
        if (!provider) {
          const until = Math.min(
            ...enabled.map((provider) => cooldowns.get(provider.id) ?? 0),
          );
          const wait = Number.isFinite(until)
            ? Math.max(0, Math.ceil((until - now()) / 1000))
            : 0;
          throw new SearchError(
            auto
              ? `All enabled web search providers are rate limited or temporarily unavailable. ${wait ? `Try again in ${wait} seconds.` : "Try again shortly."}`
              : "Selected web search provider is unavailable.",
          );
        }
        attempted.add(provider.id);
        // Assign before awaiting. A late result must not overwrite another call's
        // replacement provider or restore a session cleared during this request.
        if (auto) preference.provider = provider.id;
        try {
          const results = await provider.search(text, signal);
          signal?.throwIfAborted();
          return {
            provider: provider.id,
            results: results.slice(0, MAX_RESULTS),
          };
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (auto && error instanceof SearchError) {
            const time = now();
            const delay = cooldownMillis(error, time);
            if (delay !== undefined) {
              cooldowns.set(
                provider.id,
                Math.max(time + delay, cooldowns.get(provider.id) ?? 0),
              );
              continue;
            }
          }
          const message =
            error instanceof SearchError ? error.message : "Search failed.";
          throw new SearchError(`Web search via ${provider.id}: ${message}`);
        }
      }
    },
  };
}

function cooldownMillis(error: SearchError, now: number): number | undefined {
  if (
    error instanceof McpToolError ||
    error.status === 402 ||
    error.status === 432
  ) {
    return QUOTA_COOLDOWN_MS;
  }
  if (error.status !== 429) return undefined;
  const header = error.retryAfter;
  if (!header?.trim()) return 60_000;
  const value = header.trim();
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : 60_000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 60_000;
}
