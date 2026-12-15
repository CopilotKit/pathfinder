/**
 * The Cloudflare origin lock on the real app (PATHFINDER_CLOUDFLARE).
 *
 * Each test boots the module-level app in-process with one setting of the
 * flag, then stops it before the next boots: startServer() resolves the lock
 * from process.env on every boot.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getConfig: vi.fn().mockReturnValue({
    port: 0,
    databaseUrl: "pglite:///tmp/test-cloudflare-origin",
    openaiApiKey: "",
    githubToken: "",
    githubWebhookSecret: "",
    nodeEnv: "test",
    logLevel: "info",
    cloneDir: "/tmp/test-cloudflare-origin",
    slackBotToken: "",
    slackSigningSecret: "",
    discordBotToken: "",
    discordPublicKey: "",
    notionToken: "",
    mcpJwtSecret: "f".repeat(64),
    p2pTelemetryUrl: undefined,
    p2pTelemetryDisabled: true,
    packageVersion: "test",
  }),
  getServerConfig: vi.fn().mockReturnValue({
    server: {
      name: "pathfinder-cloudflare-origin",
      version: "0.0.0",
      max_sessions_per_ip: 50,
      session_ttl_minutes: 30,
      allowlist: [],
      trust_proxy: false,
    },
    sources: [],
    tools: [],
  }),
  getAnalyticsConfig: vi.fn().mockReturnValue(undefined),
  hasSearchTools: vi.fn().mockReturnValue(false),
  hasKnowledgeTools: vi.fn().mockReturnValue(false),
  hasCollectTools: vi.fn().mockReturnValue(false),
  hasBashSemanticSearch: vi.fn().mockReturnValue(false),
}));

import { startServer } from "../server.js";
import {
  startInProcessServer,
  type InProcessServer,
} from "./helpers/inProcessServer.js";

const SECRET = "test-origin-secret-0123456789abcdef";
const ROUTE = "/.well-known/oauth-protected-resource";

let running: InProcessServer | null = null;
let logged: string[] = [];

async function boot(env: Record<string, string | undefined>): Promise<string> {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  running = await startInProcessServer();
  return running.baseUrl;
}

/** Open GET /sse, read until the endpoint event, then hold the stream briefly. */
async function openSse(
  baseUrl: string,
  headers: Record<string, string>,
): Promise<{ status: number; firstEvent: string; stillOpen: boolean }> {
  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/sse`, { headers, signal: ac.signal });
  if (res.status !== 200 || !res.body) {
    return {
      status: res.status,
      firstEvent: await res.text(),
      stillOpen: false,
    };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  // The stream must stay open past the connect-time check.
  const next = await Promise.race([
    reader.read().then(() => "data-or-end"),
    new Promise((r) => setTimeout(() => r("still-open"), 300)),
  ]);
  ac.abort();
  return {
    status: res.status,
    firstEvent: text.split("\n")[0] ?? "",
    stillOpen: next === "still-open",
  };
}

describe("Cloudflare origin lock (PATHFINDER_CLOUDFLARE)", () => {
  beforeEach(() => {
    logged = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
  });

  afterEach(async () => {
    await running?.stop();
    running = null;
    delete process.env.PATHFINDER_CLOUDFLARE;
    delete process.env.PATHFINDER_CLOUDFLARE_SECRET;
    vi.restoreAllMocks();
  });

  it("enforce (1): 403 without the right X-Origin-Auth, served with it; GET /health exempt", async () => {
    const url = await boot({
      PATHFINDER_CLOUDFLARE: "1",
      PATHFINDER_CLOUDFLARE_SECRET: SECRET,
    });
    const none = await fetch(`${url}${ROUTE}`);
    expect(none.status).toBe(403);
    expect(await none.text()).toBe("forbidden\n");
    const wrong = await fetch(`${url}${ROUTE}`, {
      headers: { "X-Origin-Auth": "nope" },
    });
    expect(wrong.status).toBe(403);
    const post = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(post.status).toBe(403);
    const ok = await fetch(`${url}${ROUTE}`, {
      headers: { "X-Origin-Auth": SECRET },
    });
    expect(ok.status).toBe(200);
    const health = await fetch(`${url}/health`);
    expect(health.status).not.toBe(403);
    expect(
      logged.some((l) =>
        l.includes(
          "[cloudflare] origin refused mode=enforce would_block=true reason=no_header",
        ),
      ),
    ).toBe(true);
    expect(logged.some((l) => l.includes("reason=wrong_header"))).toBe(true);
  });

  it("enforce (1): a spoofed CF-Connecting-IP without the right X-Origin-Auth is refused and not logged as the client", async () => {
    const url = await boot({
      PATHFINDER_CLOUDFLARE: "1",
      PATHFINDER_CLOUDFLARE_SECRET: SECRET,
    });
    const res = await fetch(`${url}${ROUTE}`, {
      headers: { "CF-Connecting-IP": "160.79.106.35" },
    });
    expect(res.status).toBe(403);
    const refusal = logged.find((l) =>
      l.includes("[cloudflare] origin refused"),
    );
    expect(refusal).toBeDefined();
    expect(refusal).not.toContain("160.79.106.35");
  });

  it("enforce (1): an SSE stream opens and keeps streaming with a valid header, and uses CF-Connecting-IP", async () => {
    const url = await boot({
      PATHFINDER_CLOUDFLARE: "1",
      PATHFINDER_CLOUDFLARE_SECRET: SECRET,
    });
    const refused = await openSse(url, {});
    expect(refused.status).toBe(403);
    const sse = await openSse(url, {
      "X-Origin-Auth": SECRET,
      "CF-Connecting-IP": "198.51.100.77",
    });
    expect(sse.status).toBe(200);
    expect(sse.firstEvent).toBe("event: endpoint");
    expect(sse.stillOpen).toBe(true);
    expect(
      logged.some(
        (l) => l.includes("New SSE session") && l.includes("[198.51.100.77]"),
      ),
    ).toBe(true);
  });

  it("log: serves the request and logs would_block", async () => {
    const url = await boot({
      PATHFINDER_CLOUDFLARE: "log",
      PATHFINDER_CLOUDFLARE_SECRET: SECRET,
    });
    const res = await fetch(`${url}${ROUTE}`);
    expect(res.status).toBe(200);
    expect(
      logged.some((l) =>
        l.includes(
          "[cloudflare] origin refused mode=log would_block=true reason=no_header",
        ),
      ),
    ).toBe(true);
  });

  it("off (unset or 0): no check, and CF-Connecting-IP is never read", async () => {
    for (const flag of [undefined, "0"]) {
      const url = await boot({
        PATHFINDER_CLOUDFLARE: flag,
        PATHFINDER_CLOUDFLARE_SECRET: undefined,
      });
      const res = await fetch(`${url}${ROUTE}`);
      expect(res.status).toBe(200);
      const sse = await openSse(url, {
        "X-Origin-Auth": SECRET,
        "CF-Connecting-IP": "198.51.100.77",
      });
      expect(sse.status).toBe(200);
      expect(
        logged.some((l) => l.includes("[cloudflare] origin refused")),
      ).toBe(false);
      expect(logged.some((l) => l.includes("198.51.100.77"))).toBe(false);
      await running?.stop();
      running = null;
    }
  });

  it("refuses to start with the flag on and no secret, or an unknown value", async () => {
    process.env.PATHFINDER_CLOUDFLARE = "1";
    delete process.env.PATHFINDER_CLOUDFLARE_SECRET;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(startServer({ port: 0 })).rejects.toThrow(
      /PATHFINDER_CLOUDFLARE_SECRET is not set/,
    );
    process.env.PATHFINDER_CLOUDFLARE = "true";
    process.env.PATHFINDER_CLOUDFLARE_SECRET = SECRET;
    await expect(startServer({ port: 0 })).rejects.toThrow(
      /must be 0, 1 or log/,
    );
  });
});
