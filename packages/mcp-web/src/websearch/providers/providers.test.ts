import { describe, expect, test, vi } from "vitest";
import { createHttp } from "../http.ts";
import { createSearch } from "../search.ts";
import { PROVIDER_IDS, type ProviderId } from "../types.ts";
import { createProviders } from "./index.ts";

const url = "https://example.com/docs";
const item = { url, title: "Documentation", content: "Useful documentation" };
const text = (value: string) => ({ content: [{ type: "text", text: value }] });
// Shapes verified against the keyless endpoints, including Exa's textual format.
const responses: Record<ProviderId, unknown> = {
  exa: text(
    `Title: ${item.title}\nURL: ${url}\nPublished: N/A\nAuthor: N/A\nHighlights:\n${item.content}`,
  ),
  parallel: {
    structuredContent: {
      results: [
        {
          url,
          title: item.title,
          publish_date: null,
          excerpts: [item.content],
        },
      ],
    },
  },
  firecrawl: text(
    JSON.stringify({
      success: true,
      data: { web: [{ url, title: item.title, description: item.content }] },
    }),
  ),
  tavily: { results: [item] },
  tinyfish: text(
    JSON.stringify({
      results: [{ url, title: item.title, snippet: item.content }],
    }),
  ),
};
const empty: Record<ProviderId, unknown> = {
  exa: text("No search results found. Please try a different query."),
  parallel: { structuredContent: { results: [] } },
  firecrawl: text('{"success":true,"data":{"web":[]}}'),
  tavily: { results: [] },
  tinyfish: text('{"results":[]}'),
};
const contracts = {
  exa: {
    endpoint: "https://mcp.exa.ai/mcp",
    tool: "web_search_exa",
    args: { query: "Pi", numResults: 8 },
    header: "x-api-key",
  },
  parallel: {
    endpoint: "https://search.parallel.ai/mcp",
    tool: "web_search",
    args: { objective: "Pi", search_queries: ["Pi"] },
    header: "Authorization",
  },
  firecrawl: {
    endpoint: "https://mcp.firecrawl.dev/v2/mcp",
    tool: "firecrawl_search",
    args: { query: "Pi", limit: 8 },
    header: "Authorization",
  },
  tavily: {
    endpoint: "https://api.tavily.com/search",
    tool: undefined,
    args: {
      query: "Pi",
      search_depth: "basic",
      chunks_per_source: 3,
      max_results: 8,
    },
    header: "Authorization",
  },
  tinyfish: {
    endpoint: "https://agent.tinyfish.ai/mcp",
    tool: "search",
    args: { query: "Pi" },
    header: "X-API-Key",
  },
};

function fixture(
  id: ProviderId,
  response = responses[id],
  env: NodeJS.ProcessEnv = {},
) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (id === "tinyfish" && body.method === "initialize") {
      return tinyfishSession(body.id);
    }
    if (id === "tinyfish" && body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    return Response.json(
      id === "tavily"
        ? response
        : { jsonrpc: "2.0", id: body.id, result: response },
    );
  });
  const provider = createProviders(env, createHttp({ fetch })).find(
    (item) => item.id === id,
  );
  if (!provider) throw new Error("Missing test provider");
  return { provider, fetch };
}

describe.each(PROVIDER_IDS)("%s adapter", (id) => {
  test("sends the keyless request and normalizes results", async () => {
    const { provider, fetch } = fixture(id);
    expect(await provider.search("Pi")).toEqual([item]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetch.mock.calls[0] ?? [];
    const contract = contracts[id];
    expect(endpoint).toBe(contract.endpoint);
    const body = JSON.parse(String(init?.body));
    expect(contract.tool ? body.params : body).toEqual(
      contract.tool
        ? { name: contract.tool, arguments: contract.args }
        : contract.args,
    );
    const headers = new Headers(init?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("X-API-Key")).toBe(false);
    if (id === "tavily") {
      expect(headers.get("X-Tavily-Access-Mode")).toBe("keyless");
      expect(headers.get("X-Client-Name")).toBe("pix-websearch");
    }
    if (id === "tinyfish")
      expect(headers.get("X-TinyFish-Access-Mode")).toBe("keyless");
  });

  test("uses an optional key without exposing it in the URL or results", async () => {
    const { provider, fetch } = fixture(id, responses[id], {
      [`${id.toUpperCase()}_API_KEY`]: " secret-key ",
    });
    const results = await provider.search("Pi");
    const [endpoint, init] = fetch.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get(contracts[id].header)).toBe(
      contracts[id].header === "Authorization"
        ? "Bearer secret-key"
        : "secret-key",
    );
    expect(headers.has("X-Tavily-Access-Mode")).toBe(false);
    expect(headers.has("X-TinyFish-Access-Mode")).toBe(false);
    expect(JSON.stringify({ endpoint, results })).not.toContain("secret-key");
  });

  test("accepts a valid empty result set", async () => {
    expect(await fixture(id, empty[id]).provider.search("Pi")).toEqual([]);
  });

  test("rejects malformed results rather than reporting no matches", async () => {
    await expect(
      fixture(id, text("broken upstream response")).provider.search("Pi"),
    ).rejects.toThrow();
  });
});

test("Exa parses multiple results, dates, and Text blocks", async () => {
  const first = `Title: Documentation\nURL: ${url}\nPublished: 2026-09-01\nText:\nFirst`;
  const second = `Title: N/A\nURL: https://example.com/other\nPublished: invalid\nHighlights:\nSecond`;
  const results = await fixture(
    "exa",
    text(`${first}\n\n---\n\n${second}`),
  ).provider.search("Pi");
  expect(results).toEqual([
    {
      url,
      title: "Documentation",
      content: "First",
      published: Date.parse("2026-09-01"),
    },
    { url: "https://example.com/other", content: "Second" },
  ]);
});

test("Parallel can decode JSON text when structuredContent is absent", async () => {
  const results = await fixture(
    "parallel",
    text(
      JSON.stringify({
        results: [
          {
            url,
            title: null,
            excerpts: ["First", "Second"],
            publish_date: "2026-09-01",
          },
        ],
      }),
    ),
  ).provider.search("Pi");
  expect(results).toEqual([
    { url, content: "First\n\nSecond", published: Date.parse("2026-09-01") },
  ]);
});

const firecrawlQuota = {
  isError: true,
  ...text(
    "Firecrawl's daily limit without an account was reached.\n\nFix: secret-value",
  ),
};

test("Firecrawl's keyless quota error triggers 15 minutes of cooldown over SSE", async () => {
  let now = 0;
  const event = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: firecrawlQuota,
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>(async (url, init) => {
      if (url === contracts.tavily.endpoint)
        return Response.json(responses.tavily);
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id, result: responses.firecrawl });
    })
    .mockResolvedValueOnce(
      new Response(`event: message\ndata: ${event}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
  const search = createSearch(createProviders({}, createHttp({ fetch })), {
    random: () => 0,
    now: () => now,
  });
  const selection = ["firecrawl", "tavily"] as const;
  await expect(
    search.search("Pi", { selection, sessionId: "first" }),
  ).resolves.toMatchObject({ provider: "tavily", results: [item] });
  now = 899_999;
  await expect(
    search.search("Pi", { selection, sessionId: "other" }),
  ).resolves.toMatchObject({ provider: "tavily" });
  now = 900_000;
  await expect(
    search.search("Pi", { selection, sessionId: "after" }),
  ).resolves.toMatchObject({ provider: "firecrawl" });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    contracts.firecrawl.endpoint,
    contracts.tavily.endpoint,
    contracts.tavily.endpoint,
    contracts.firecrawl.endpoint,
  ]);
});

test.each(["exa", "parallel", "firecrawl", "tinyfish"] as const)(
  "%s MCP tool errors rotate in auto mode but stay redacted and pinned in fixed mode",
  async (id) => {
    const { provider, fetch } = fixture(
      id,
      { isError: true, ...text("arbitrary failure: secret-value") },
      id === "firecrawl" ? { FIRECRAWL_API_KEY: "test-key" } : {},
    );
    const fallback = fixture("tavily");
    const search = createSearch([provider, fallback.provider], {
      random: () => 0,
    });
    await expect(
      search.search("Pi", { selection: "auto", sessionId: "a" }),
    ).resolves.toMatchObject({ provider: "tavily" });
    await expect(
      search.search("Pi", { selection: id, sessionId: "a" }),
    ).rejects.toMatchObject({
      message: `Web search via ${id}: Search provider reported a tool error.`,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fallback.fetch).toHaveBeenCalledTimes(1);
  },
);

test("JSON-RPC errors are not tool errors and do not trigger fallback", async () => {
  const exa = fixture("exa");
  exa.fetch.mockResolvedValueOnce(
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32603, message: "secret-value" },
    }),
  );
  const fallback = fixture("tavily");
  const search = createSearch([exa.provider, fallback.provider], {
    random: () => 0,
  });
  await expect(
    search.search("Pi", { selection: "auto", sessionId: "a" }),
  ).rejects.toThrow("Search provider returned an MCP error.");
  expect(fallback.fetch).not.toHaveBeenCalled();
});

function tinyfishSession(id: number, protocolVersion = "2025-11-25") {
  return Response.json(
    { jsonrpc: "2.0", id, result: { protocolVersion } },
    { headers: { "Mcp-Session-Id": `session-${id}` } },
  );
}

function keyedTinyfish() {
  return fixture("tinyfish", responses.tinyfish, {
    TINYFISH_API_KEY: "test-key",
  });
}

test("authenticated TinyFish initializes a separate session for each search", async () => {
  const { provider, fetch } = keyedTinyfish();
  for (const id of [1, 3]) {
    expect(await provider.search("Pi")).toEqual([item]);
    const batch = fetch.mock.calls.slice(-3);
    expect(batch.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: expect.any(String), version: expect.any(String) },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: id + 1,
        method: "tools/call",
        params: { name: "search", arguments: { query: "Pi" } },
      },
    ]);
    for (const [index, [endpoint, init]] of batch.entries()) {
      expect(endpoint).toBe(contracts.tinyfish.endpoint);
      const headers = new Headers(init?.headers);
      expect(headers.get("X-API-Key")).toBe("test-key");
      expect(headers.has("X-TinyFish-Access-Mode")).toBe(false);
      expect(headers.get("Mcp-Session-Id")).toBe(
        index ? `session-${id}` : null,
      );
      expect(headers.get("MCP-Protocol-Version")).toBe(
        index ? "2025-11-25" : null,
      );
      expect(init?.signal).toBe(batch[0]?.[1]?.signal);
    }
  }
  expect(fetch).toHaveBeenCalledTimes(6);
});

test("TinyFish stops before sending the query if initialization omits the session ID", async () => {
  const { provider, fetch } = keyedTinyfish();
  fetch.mockResolvedValueOnce(
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-06-18" },
    }),
  );
  await expect(provider.search("Pi")).rejects.toThrow(/session ID/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("TinyFish rejects unsupported versions before sending the query", async () => {
  const { provider, fetch } = keyedTinyfish();
  fetch.mockResolvedValueOnce(tinyfishSession(1, "unknown"));
  await expect(provider.search("Pi")).rejects.toThrow(
    "Unsupported MCP search protocol version.",
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("TinyFish stops if canceled between initialization and the tool call", async () => {
  const { provider, fetch } = keyedTinyfish();
  const controller = new AbortController();
  const reason = new Error("Canceled during initialization");
  fetch
    .mockResolvedValueOnce(tinyfishSession(1))
    .mockImplementationOnce(async () => {
      controller.abort(reason);
      return new Response(null, { status: 202 });
    });
  await expect(provider.search("Pi", controller.signal)).rejects.toBe(reason);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("TinyFish preserves HTTP failures during the initialized notification", async () => {
  const { provider, fetch } = keyedTinyfish();
  fetch
    .mockResolvedValueOnce(tinyfishSession(1, "2025-06-18"))
    .mockResolvedValueOnce(
      new Response("secret-value", {
        status: 429,
        headers: { "Retry-After": "30" },
      }),
    );
  await expect(provider.search("Pi")).rejects.toMatchObject({
    status: 429,
    retryAfter: "30",
    message: "Search rate limited (HTTP 429).",
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("Firecrawl success:false is an error even with an empty result list", async () => {
  await expect(
    fixture(
      "firecrawl",
      text('{"success":false,"data":{"web":[]}}'),
    ).provider.search("Pi"),
  ).rejects.toThrow("Firecrawl search failed");
});

test("invalid result URLs fail validation", async () => {
  await expect(
    fixture("tavily", {
      results: [{ ...item, url: "not-a-url" }],
    }).provider.search("Pi"),
  ).rejects.toThrow("Invalid search result URL");
});
