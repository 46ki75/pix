import { record } from "../http.ts";
import { MAX_RESULTS, type Provider, SearchError } from "../types.ts";
import {
  array,
  bearer,
  mcpJson,
  optionalString,
  type ProviderOptions,
  result,
} from "./shared.ts";

// Keyless MCP sends HTTP 200 with a tool error and appends sign-up instructions.
function keylessToolError({ content }: Record<string, unknown>) {
  const first = Array.isArray(content) ? content[0] : undefined;
  if (
    first?.type === "text" &&
    typeof first.text === "string" &&
    first.text.startsWith(
      "Firecrawl's daily limit without an account was reached.",
    )
  ) {
    return new SearchError("Daily limit for keyless searches reached.", {
      status: 429,
    });
  }
}

export function firecrawl({ http, key }: ProviderOptions): Provider {
  return {
    id: "firecrawl",
    async search(query, signal) {
      const response = mcpJson(
        await http.callMcp(
          "https://mcp.firecrawl.dev/v2/mcp",
          "firecrawl_search",
          { query, limit: MAX_RESULTS },
          bearer(key),
          signal,
          key ? undefined : keylessToolError,
        ),
      );
      if (response.success !== true)
        throw new SearchError("Firecrawl search failed.");
      return array(record(response.data).web).map((value) => {
        const item = record(value);
        return result(
          item.url,
          optionalString(item.title),
          optionalString(item.description),
        );
      });
    },
  };
}
