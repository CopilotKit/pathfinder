import express, {
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from "express";
import compression from "compression";
import cors from "cors";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { Bash } from "just-bash";
import { isInitializeRequest } from "@modelcontextprotocol/server";
import type { SSEServerTransport } from "@modelcontextprotocol/server-legacy/sse";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createMcpServer } from "./mcp/server.js";
import {
  claimsModernProtocolByHeader,
  createModernMcpRoute,
  logModernMcpError,
  type ModernMcpRoute,
} from "./modern-mcp.js";
import {
  requestContext,
  handshakeOf,
  handshakeFor,
  safeLogToken,
} from "./request-context.js";
import type { SessionAnalyticsContext } from "./request-context.js";
import { createSseHandlers, reapIdleSseSessions } from "./sse-handlers.js";
import { buildBashFilesMap, rebuildBashInstance } from "./mcp/tools/bash-fs.js";
import { initializeSchema, closePool } from "./db/client.js";
import {
  getIndexStats,
  getAllChunksForLlms,
  getFaqChunks,
  getWebhookDeliveryStats,
  textSearchChunks,
} from "./db/queries.js";
import {
  getConfig,
  getServerConfig,
  getAnalyticsConfig,
  hasSearchTools,
  hasKnowledgeTools,
  hasCollectTools,
  hasBashSemanticSearch,
  assertDocumentPeerDepsForSources,
  assertLocalEmbeddingDepForProvider,
} from "./config.js";
import {
  isSlackSourceConfig,
  isDiscordSourceConfig,
  isFileSourceConfig,
  type FaqChunkResult,
  type IndexState,
  type IndexStatus,
  type ServerConfig,
} from "./types.js";
import { IndexingOrchestrator } from "./indexing/orchestrator.js";
import { runReindexAudit } from "./indexing/reindex-audit.js";
import {
  computeSourceConfigFingerprint,
  decideAcquisition,
} from "./indexing/source-fingerprint.js";

import {
  createWebhookHandler,
  type GitHubWebhookResult,
} from "./webhooks/github.js";
import { createSlackWebhookHandler } from "./webhooks/slack.js";
import { createDiscordWebhookHandler } from "./webhooks/discord.js";
import { SessionStateManager } from "./mcp/tools/bash-session.js";
import { BashTelemetry } from "./mcp/tools/bash-telemetry.js";
import {
  P2PTelemetry,
  ClientSeenDeduper,
  CLIENT_SEEN_EVENT,
} from "./p2p-telemetry.js";
import type { AuthContext } from "./oauth/handlers.js";
import { insertCollectedData } from "./db/queries.js";
import { IpSessionLimiter } from "./ip-limiter.js";
import {
  ConcurrentReadCap,
  MAX_CONCURRENT_BODY_READS_PER_IP,
  ModernRateLimiter,
} from "./modern-rate-limit.js";
import { InflightCeiling } from "./modern-inflight.js";
import {
  jsonRpcRateLimitError,
  clampRetryAfterSeconds,
  buildCapacityPayload,
  JSONRPC_RATE_LIMIT_CODE,
  JSONRPC_CAPACITY_CODE,
} from "./rate-limit-response.js";
import { clientIp } from "./ip-util.js";
import {
  checkOrigin,
  cloudflareLock,
  isOriginExempt,
  type CloudflareLock,
} from "./cloudflare.js";
import ipaddr from "ipaddr.js";
import {
  protectedResourceHandler,
  authorizationServerHandler,
  registerHandler,
  authorizeHandler,
  tokenHandler,
  revocationHandler,
  bearerMiddleware,
} from "./oauth/handlers.js";
import { consentHandler } from "./oauth/consent-handler.js";
import {
  setTrustingProxy,
  assertOauthIpResolverInjected,
} from "./oauth/trusted-client-ip.js";
import { WorkspaceManager } from "./workspace.js";
import { generateLlmsTxt, generateLlmsFullTxt } from "./llms-txt.js";
import { generateFaqTxt } from "./faq-txt.js";
import { generateSkillMd } from "./skill-md.js";
import {
  getAnalyticsSummary,
  getTopQueries,
  getEmptyQueries,
  getBlockedQueries,
  getRelayExclusions,
  getToolCounts,
  getToolBreakdown,
  normalizeRequestSource,
  REQUEST_SOURCE_VALUES,
  USER_AGENT_MAX_LEN,
  AUTH_CLIENT_ID_MAX_LEN,
  SHARED_CLIENT_IDS_MAX,
} from "./db/analytics.js";
import type { AnalyticsFilter, RequestSource } from "./db/analytics.js";
import {
  approveAtlasSeedEntry,
  listPendingAtlasSeedCandidates,
  rejectAtlasSeedEntry,
  AtlasSeedNotPendingError,
} from "./db/atlas.js";
import type { AtlasSeedEntry } from "./db/atlas.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface ServerOptions {
  port?: number;
  configPath?: string;
}

/**
 * What startServer() resolves to. Production callers ignore it. `stop` is a
 * test seam with a narrow scope. It closes this HTTP server and its
 * connections (also when the bind has not finished), writes out the pending
 * unknown-session 404 counts, clears the module's session reaper and
 * telemetry flush intervals, and removes the SIGINT/SIGTERM listeners that
 * this startServer() call added. It does not call process.exit.
 *
 * It does NOT undo the rest of startServer(): the routes mounted on the
 * module-level app, the nightly-reindex interval, the DB pool, live MCP
 * transports, workspace and telemetry state, and the server's "error"
 * listener (which calls shutdown() and process.exit) all remain.
 *
 * The intervals, the 404 counts and the other state above are shared by the
 * whole module instance, not owned by one server. Run one in-process server
 * at a time per test file, and stop it before the file boots another.
 */
export interface StartedServer {
  server: HttpServer;
  stop(): Promise<void>;
}

const app = express();

// The origin lock (PATHFINDER_CLOUDFLARE, src/cloudflare.ts). Resolved in
// startServer(); null (off) until then and whenever the flag is unset or 0.
let originLock: CloudflareLock | null = null;

// Registered first, before CORS, the parsers and every route: a request that
// did not come through Cloudflare is refused before anything reads it. It
// runs once per HTTP request, so a long-lived stream (GET /sse, GET /mcp) is
// checked once, at connect, and then streams untouched. GET /health is exempt:
// the host's health check reaches the server directly.
app.use((req, res, next) => {
  const lock = originLock;
  if (!lock || isOriginExempt(req.method, req.path)) return next();
  const origin = checkOrigin(req, lock);
  if (origin.ok) return next();
  const ua = req.headers["user-agent"];
  console.warn(
    `[cloudflare] origin refused mode=${lock.mode} would_block=true reason=${origin.reason} method=${safeLogToken(req.method)} path=${safeLogToken(req.path.slice(0, 200))} ip=${safeLogToken(clientIp(req, isTrustingProxy()))} ua=${safeLogToken(typeof ua === "string" ? ua.slice(0, 200) : "-")}`,
  );
  if (lock.mode === "log") return next();
  // Close the connection when the body was not read: it must not be taken
  // for the next request on a kept-alive socket.
  if (!req.complete) res.setHeader("Connection", "close");
  res.status(403).type("text/plain").send("forbidden\n");
});
app.use(
  cors({
    origin: "*",
    exposedHeaders: ["Mcp-Session-Id"],
  }),
);

app.use(compression());

// Advertise llms.txt via Link header on all responses
app.use((_req, res, next) => {
  res.setHeader("Link", '</llms.txt>; rel="llms-txt", </faq.txt>; rel="faq"');
  next();
});

// ---------------------------------------------------------------------------
// Webhook endpoint — registered BEFORE express.json() so the handler receives
// a raw Buffer for HMAC signature verification.
//
// The handler is wired to the real orchestrator during start().  Until then,
// requests receive 503 (server still initializing).
// ---------------------------------------------------------------------------

/**
 * Webhook middleware-ordering assertion (R4-7).
 *
 * Every `/webhooks/*` route below MUST receive a `Buffer` body (parsed by
 * express.raw) because HMAC signature verification runs against the exact
 * bytes on the wire — an already-JSON-parsed object cannot be
 * re-serialized byte-for-byte (key ordering, whitespace, numeric
 * representation all diverge). If a future refactor ever places
 * `app.use(express.json())` BEFORE these routes, the JSON parser would
 * win, req.body would arrive as an object, and every signature check
 * would fail closed with a silent 401 — or worse, a handler that doesn't
 * verify signatures would accept forged payloads.
 *
 * This factory produces a per-route guard that asserts Buffer-typed body
 * at REQUEST time. We don't rely on app-setup-time ordering alone because
 * Express doesn't expose a stable "middleware inserted before route"
 * predicate, and re-ordering at module scope is the exact class of
 * refactor most likely to silently undo the invariant.
 */
export function assertWebhookRawBodyOrder(routeName: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (Buffer.isBuffer(req.body)) {
      // Happy path: express.raw parsed the request into a Buffer. HMAC
      // verification downstream can proceed against the exact wire bytes.
      next();
      return;
    }

    // At this point req.body is NOT a Buffer. Two distinct causes need to be
    // distinguished, because only ONE of them is a server misconfiguration:
    //
    //   (a) express.raw was mounted with `type: "application/json"` but the
    //       client sent a different Content-Type (e.g. "text/plain"). In that
    //       case express.raw deliberately SKIPS parsing, and Express leaves
    //       req.body as the default `{}`. The middleware chain itself is
    //       wired correctly; the request is simply malformed from the client
    //       side. Reject with 415 and stay quiet in the log.
    //
    //   (b) An earlier body parser (express.json, urlencoded, text) already
    //       consumed the body, so req.body arrives as a parsed object /
    //       string BEFORE express.raw got a chance. This is the ordering-bug
    //       case the guard was built for — fire the loud 500 so the bug
    //       surfaces in logs and CI.
    //
    // Discriminant: when express.raw is configured with a specific type and
    // the incoming Content-Type doesn't match, express.raw deliberately
    // does NOT populate req.body at all — it remains `undefined`. A body
    // parser that DID run (correctly or incorrectly) leaves req.body as
    // a Buffer / object / string / array — anything but `undefined`.
    const body = req.body as unknown;
    const contentType = String(req.headers["content-type"] ?? "");
    const looksLikeJsonContentType = contentType
      .toLowerCase()
      .includes("application/json");

    if (body === undefined && !looksLikeJsonContentType) {
      // Case (a): client sent a non-JSON Content-Type. express.raw correctly
      // declined to parse, and no earlier parser intervened. The middleware
      // chain is healthy; the request is just wrong. Return 415 without
      // logging — a noisy log here would spam on every misconfigured client.
      res.status(415).json({
        error: "Unsupported Content-Type for webhook endpoint",
      });
      return;
    }

    // Case (b): req.body is a parsed object/string/array/etc. An earlier
    // body parser ran before express.raw — the exact ordering bug this
    // guard exists to catch. Log loudly and refuse.
    console.error(
      `[${routeName}] middleware ordering bug: express.json ran before express.raw (req.body is ${typeof req.body}); HMAC verification cannot proceed — refusing request`,
    );
    res.status(500).json({
      error: "Webhook middleware misconfigured",
    });
  };
}

let webhookHandler:
  ((req: Request, res: Response) => Promise<GitHubWebhookResult>) | null = null;
let slackWebhookHandler:
  ((req: Request, res: Response) => Promise<void>) | null = null;
let discordWebhookHandler:
  ((req: Request, res: Response) => Promise<void>) | null = null;
let orchestratorRef: IndexingOrchestrator | null = null;
const startedAt = new Date();
const bashInstances = new Map<string, Bash>();
const sessionStateManager = new SessionStateManager();
// The 2026-07-28 (stateless) route for POST /mcp. Built in startServer only
// when the PATHFINDER_MODERN_PROTOCOL kill switch is on; undefined otherwise,
// so every request takes the legacy path.
let modernRoute: ModernMcpRoute | undefined;
// Admission control and client.seen dedup for the modern route. Built in
// startServer next to modernRoute, and only when it is built. They run after
// era classification and only for a modern request, with one exception: the
// pre-read rate limit on POST /mcp spends a token before classification for
// a request whose MCP-Protocol-Version header claims the modern revision,
// even when its body then classifies it as legacy (see the route).
let modernLimiter: ModernRateLimiter | undefined;
let modernCeiling: InflightCeiling | undefined;
let clientSeenDeduper: ClientSeenDeduper | undefined;
let bashTelemetry: BashTelemetry | undefined;
let telemetryFlushInterval: ReturnType<typeof setInterval> | undefined;
// P2P telemetry client — constructed once in startServer() from config so
// the URL/disabled flag is read after dotenv has loaded. Late-bound into
// SSE handlers via getter; passed directly into handleSessionInitAccept.
let p2pTelemetry: P2PTelemetry | undefined;

/**
 * Rebuild bash instances for tools affected by the given sources.
 *
 * All-or-nothing semantics: every affected tool is rebuilt into a temporary
 * Map. Only after every rebuild succeeds does the temp map get merged into
 * the live `bashInstances` registry. If any single rebuild throws, the live
 * registry is left untouched (callers keep serving the previous, consistent
 * index for every tool) and the first error propagates to the caller.
 *
 * Rationale: the previous loop mutated `bashInstances` per-tool, so a mid-
 * iteration failure (network, git clone, ENOSPC, embedding error) left the
 * map in a mixed stale/fresh state — `bash_explore` / sibling tools would
 * return inconsistent file sets depending on which tool name was invoked.
 * Callers already `.catch(...)` and log; throwing the first error (rather
 * than returning a per-tool summary) keeps the API tiny while still letting
 * those callers surface failures in logs.
 */
export async function refreshBashInstances(
  sourceNames: string[],
  logPrefix = "webhook",
): Promise<void> {
  const serverCfg = getServerConfig();
  const bashTools = serverCfg.tools.filter((t) => t.type === "bash");
  const searchToolNames = serverCfg.tools
    .filter((t) => t.type === "search")
    .map((t) => t.name);

  const pending = new Map<string, { bash: Bash; fileCount: number }>();

  for (const tool of bashTools) {
    const affected = tool.sources.some((s) => sourceNames.includes(s));
    if (!affected) continue;

    const toolSources = serverCfg.sources.filter((s) =>
      tool.sources.includes(s.name),
    );
    const virtualFiles = tool.bash?.virtual_files === true;
    try {
      const { bash, fileCount } = await rebuildBashInstance(toolSources, {
        virtualFiles,
        searchToolNames: virtualFiles ? searchToolNames : undefined,
        cloneDir: getConfig().cloneDir,
      });
      pending.set(tool.name, { bash, fileCount });
    } catch (err) {
      // Leave `bashInstances` untouched so every tool keeps serving its
      // previous (consistent) filesystem. Log which tool + trigger failed
      // so the caller's `.catch(...)` / monitors can identify the source.
      console.error(
        `[${logPrefix}] Bash refresh failed for tool "${tool.name}" ` +
          `(triggered by sources: ${sourceNames.join(", ")}): `,
        err,
      );
      throw err;
    }
  }

  // Every rebuild succeeded — atomically publish the new instances.
  // Unaffected tools keep their existing entries in `bashInstances`.
  for (const [name, { bash, fileCount }] of pending) {
    bashInstances.set(name, bash);
    console.log(
      `[${logPrefix}] Refreshed bash tool "${name}": ${fileCount} files`,
    );
  }
}

/**
 * Render an unknown thrown value as a single log-friendly string.
 *
 * R3 #3 — multiple catch sites previously emitted only `err.message`. That
 * strips the stack, so during incident triage operators can't correlate the
 * failure to a code line without reproducing locally. This helper returns
 * `err.stack` when present (which always includes `err.message`) and falls
 * back to `String(err)` for non-Error throws. Centralized so every call site
 * speaks one format and future additions of redaction / correlation IDs
 * happen in one place.
 */
export function formatErrorForLog(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  // Error-like objects (thrown object literals, DOMExceptions, etc.) may
  // carry a `.stack` or `.message` without being Error instances.
  if (err && typeof err === "object") {
    const maybe = err as { stack?: unknown; message?: unknown };
    if (typeof maybe.stack === "string") return maybe.stack;
    if (typeof maybe.message === "string") return maybe.message;
  }
  return String(err);
}

/**
 * Test-only accessor to the live bash registry. Production code should
 * continue to use the module-local `bashInstances` closure reference.
 */
export function __getBashInstancesForTesting(): Map<string, Bash> {
  return bashInstances;
}

/**
 * Test-only reset of the bash registry. Lets tests preload known instances
 * and assert atomic swap / rollback semantics without spinning up a full
 * server.
 */
export function __setBashInstanceForTesting(name: string, bash: Bash): void {
  bashInstances.set(name, bash);
}

export function __clearBashInstancesForTesting(): void {
  bashInstances.clear();
}

export function __setAtlasOrchestratorForTesting(
  orchestrator: Pick<
    IndexingOrchestrator,
    "queueFullReindex" | "queueSourceReindex" | "queueIncrementalReindex"
  > | null,
): void {
  orchestratorRef = orchestrator as IndexingOrchestrator | null;
}

/**
 * Test-only accessor to the rejected-sid marker Set so
 * `rollbackSessionAfterConnectFailure` regression tests can assert the
 * prior onclose handler observes `rejectedSids.has(sid) === true` during
 * its invocation.
 */
export function __rejectedSidsForTesting(): Set<string> {
  return rejectedSids;
}

/**
 * Startup helper (R3 #5): drive `orchestrator.checkAndIndex()` and, on
 * success, refresh the bash instances against every configured source. Each
 * phase has its own `.catch(...)` so failures surface under distinguishable
 * log prefixes — before this helper existed, both phases logged under
 * `[startup] Initial index check failed:`, so a bash-refresh failure was
 * indistinguishable from an indexing failure in the logs.
 *
 * Contract:
 *   - checkAndIndex rejection → log "[startup] Initial index check failed:"
 *     and skip the refresh (we don't want to drive a refresh against a
 *     half-indexed DB).
 *   - checkAndIndex resolves but refreshBashInstances rejects → log
 *     "[startup] Bash refresh after index check failed:" and keep running.
 *   - Returns a Promise so tests can await the chain; production callers
 *     use it fire-and-forget.
 *
 * Exported for tests.
 */
export function runStartupIndexAndBashRefresh(
  orchestrator: { checkAndIndex: () => Promise<unknown> },
  sources: Array<{ name: string }>,
): Promise<void> {
  return orchestrator
    .checkAndIndex()
    .then(() => {
      // Always refresh bash instances after startup index check.
      // The initial bash build runs before repos are cloned, so the
      // filesystem may be empty. If checkAndIndex skipped reindexing (DB
      // already current), onReindexComplete won't fire and the bash
      // filesystem would stay empty without this.
      const allSourceNames = sources.map((s) => s.name);
      return refreshBashInstances(allSourceNames, "startup-refresh").catch(
        (err) => {
          // Swallow the refresh error so it does NOT propagate to the outer
          // `.catch` (which would mis-label it as an index-check failure).
          console.error(
            "[startup] Bash refresh after index check failed:",
            err,
          );
        },
      );
    })
    .catch((err) => {
      console.error("[startup] Initial index check failed:", err);
    });
}

/**
 * R3 #2 — classify why a webhook endpoint has no handler attached.
 *
 * Before this helper, all three webhook endpoints returned 503 "Server still
 * initializing" regardless of whether (a) no sources of that type were
 * configured (operator error / wrong endpoint) or (b) startup was still
 * running and the handler hadn't been wired yet. 503 "not configured" is
 * misleading — the operator would keep retrying against an endpoint that
 * cannot ever come up. Route the two cases to 404 vs 503 so monitoring /
 * smoke tests can distinguish them.
 *
 * Exported for tests.
 */
export function classifyWebhookUnavailable(opts: {
  sourceType: "github" | "slack" | "discord";
}): { status: 404 | 503; body: { error: string; sourceType: string } } {
  const serverCfg = getServerConfig();
  const configured =
    opts.sourceType === "github"
      ? Object.keys(serverCfg.webhook?.repo_sources ?? {}).length > 0
      : serverCfg.sources.some((s) => s.type === opts.sourceType);
  if (!configured) {
    return {
      status: 404,
      body: {
        error: `${opts.sourceType} webhook not configured`,
        sourceType: opts.sourceType,
      },
    };
  }
  return {
    status: 503,
    body: {
      error: "Server still initializing — webhook handler not yet attached",
      sourceType: opts.sourceType,
    },
  };
}

app.post(
  "/webhooks/github",
  express.raw({ type: "application/json", limit: "25mb" }),
  // Runtime guard: assert req.body is a Buffer. If a future refactor moves
  // express.json() above this route, the guard fires a loud 500 instead of
  // silently 401-ing every webhook delivery.
  assertWebhookRawBodyOrder("webhook"),
  async (req: Request, res: Response) => {
    const handler = webhookHandler;
    if (!handler) {
      const classified = classifyWebhookUnavailable({ sourceType: "github" });
      res.status(classified.status).json(classified.body);
      return;
    }
    try {
      await handler(req, res);
    } catch (err) {
      // Emit a correlation ID in BOTH the log and the response so a failed
      // delivery is greppable (mirrors the /analytics sendFile path).
      const correlationId = randomUUID().replace(/-/g, "").slice(0, 12);
      console.error(`[webhook] Handler error cid=${correlationId}:`, err);
      if (!res.headersSent) {
        res.status(500).json({
          error: "Internal webhook handler error",
          correlation_id: correlationId,
        });
      }
    }
  },
);

// Slack webhook endpoint — also before express.json() for raw body signature verification
app.post(
  "/webhooks/slack",
  express.raw({ type: "application/json", limit: "25mb" }),
  assertWebhookRawBodyOrder("slack-webhook"),
  async (req: Request, res: Response) => {
    const handler = slackWebhookHandler;
    if (!handler) {
      const classified = classifyWebhookUnavailable({ sourceType: "slack" });
      res.status(classified.status).json(classified.body);
      return;
    }
    try {
      await handler(req, res);
    } catch (err) {
      const correlationId = randomUUID().replace(/-/g, "").slice(0, 12);
      console.error(`[slack-webhook] Handler error cid=${correlationId}:`, err);
      if (!res.headersSent) {
        res.status(500).json({
          error: "Internal webhook handler error",
          correlation_id: correlationId,
        });
      }
    }
  },
);

// Discord webhook endpoint — also before express.json() for raw body signature verification
app.post(
  "/webhooks/discord",
  express.raw({ type: "application/json", limit: "25mb" }),
  assertWebhookRawBodyOrder("discord-webhook"),
  async (req: Request, res: Response) => {
    const handler = discordWebhookHandler;
    if (!handler) {
      const classified = classifyWebhookUnavailable({ sourceType: "discord" });
      res.status(classified.status).json(classified.body);
      return;
    }
    try {
      await handler(req, res);
    } catch (err) {
      const correlationId = randomUUID().replace(/-/g, "").slice(0, 12);
      console.error(
        `[discord-webhook] Handler error cid=${correlationId}:`,
        err,
      );
      if (!res.headersSent) {
        res.status(500).json({
          error: "Internal webhook handler error",
          correlation_id: correlationId,
        });
      }
    }
  },
);

// JSON parser for all other routes
app.use(express.json());
// Form-encoded parser for OAuth /token POSTs
app.use(express.urlencoded({ extended: false }));

// DEBUG: opt-in trace for requests from claude.ai IPs to diagnose auth flow.
// Gated behind PATHFINDER_TRACE_CLAUDE_AI=1 so production logs stay clean —
// the hardcoded IP prefixes are here purely to help reproduce a specific
// auth-flow bug and should not fire in general deployments.
if (process.env.PATHFINDER_TRACE_CLAUDE_AI === "1") {
  app.use((req, _res, next) => {
    // Route through the shared helper so tracing, rate limiting, and
    // analytics dev-bypass all agree on the resolved IP (and all share
    // the same X-Forwarded-For spoof protection when trust_proxy=false).
    const ip = clientIp(req, isTrustingProxy());
    if (
      ip.startsWith("160.79.106") ||
      ip.startsWith("104.192.205") ||
      (req.headers["user-agent"] as string | undefined)?.includes(
        "python-httpx",
      )
    ) {
      console.log(
        `[trace] ${req.method} ${req.path} ip=${ip} ua=${req.headers["user-agent"]} auth=${req.headers.authorization ? "bearer" : "none"}`,
      );
    }
    next();
  });
}

// ---------------------------------------------------------------------------
// OAuth 2.1 ceremonial flow — RFC-compliant endpoints. GET /authorize renders
// a server-side consent screen (HMAC-bound nonce, POSTed to /authorize/consent)
// instead of auto-approving.
// Opportunistic bearer auth on /mcp lets existing unauthenticated clients
// keep working while claude.ai-style clients can complete the OAuth handshake.
// ---------------------------------------------------------------------------

app.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
app.get("/.well-known/oauth-authorization-server", authorizationServerHandler);
app.post("/register", registerHandler);
app.get("/authorize", authorizeHandler);
app.post("/authorize/consent", consentHandler);
app.post("/token", tokenHandler);
app.post("/revoke", revocationHandler);

// ---------------------------------------------------------------------------
// MCP endpoint — session-based (initialize once, then tool calls reuse session)
// ---------------------------------------------------------------------------

const transports: Record<string, NodeStreamableHTTPServerTransport> = {};
const sseTransports: Record<string, SSEServerTransport> = {};
const sessionLastActivity: Record<string, number> = {};
let SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes default, overridden by config
let MAX_SESSIONS: number | undefined;
const sessionHasBeenUsed: Record<string, boolean> = {};
let SESSION_UNUSED_TTL_MS = 15 * 60 * 1000; // 15 minutes default for unused sessions

/**
 * Total session count across both Streamable-HTTP and SSE transports.
 * Exported for tests and SSE handler dep injection.
 */
export function getTotalSessionCount(
  t: Record<string, unknown>,
  s: Record<string, unknown>,
): number {
  return Object.keys(t).length + Object.keys(s).length;
}

/**
 * Returns true when the global session cap has been reached. When
 * maxSessions is undefined the cap is disabled and this always returns false.
 */
export function isAtGlobalCapacity(
  t: Record<string, unknown>,
  s: Record<string, unknown>,
  maxSessions: number | undefined,
): boolean {
  if (maxSessions === undefined) return false;
  return getTotalSessionCount(t, s) >= maxSessions;
}

let ipLimiter: IpSessionLimiter | undefined;
let workspaceManager: WorkspaceManager | undefined;

/**
 * Single source of truth for the pre-clamp Retry-After hint derived from
 * SESSION_TTL_MS. Each /mcp rate-limit rejection path (pre-check, sync-race
 * tryAdd fail, race-fallback inside onsessioninitialized) used to duplicate
 * `Math.max(1, Math.round(SESSION_TTL_MS / 1000))` inline — four copies
 * diverging silently whenever one got refactored. Centralising it here keeps
 * header + body in lockstep; final clamping still happens inside
 * `clampRetryAfterSeconds` so the documented ceiling (300s) is enforced
 * regardless of how large SESSION_TTL_MS grows.
 */
export function retryAfterSecondsFromTtl(): number {
  return Math.max(1, Math.round(SESSION_TTL_MS / 1000));
}

/**
 * Short-lived set of session IDs that were torn down inline during /mcp init:
 * by handleSessionInitRaceFallback, or by rollbackSessionAfterConnectFailure
 * after a server.connect / completeInitRequestSafely throw or after the
 * transport rejects the initialize. Both paths call
 * transport.close(), and the SDK's close() runs transport.onclose
 * synchronously, before close() resolves. When the route's onclose sees the
 * marker, it skips its cleanup chain (sessionStateManager.cleanup,
 * ipLimiter.remove, workspaceManager.cleanup) and the "Session X closed
 * (N active)" log.
 *
 * The two helpers do not clean up the same amount inline:
 * - rollbackSessionAfterConnectFailure runs the full chain itself, so
 *   skipping the onclose chain prevents a double cleanup.
 * - handleSessionInitRaceFallback deletes only the transports and
 *   sessionLastActivity entries. On the tryAdd-fail caller that is enough,
 *   because tryAdd did not count the sid. On the onsessioninitialized caller
 *   (defensive, not reached today) tryAdd HAS counted the sid, and the marker
 *   suppresses the only code that would release it. That path would leak one
 *   ipLimiter slot per hit (plus the session-state and workspace entries,
 *   if any): the reaper cannot find the sid, because its map entries are
 *   gone, so it stays until the process restarts. This is a latent leak, not
 *   fixed here.
 *
 * Both of those helpers add the sid. The route's onclose consults the marker
 * to branch and drains it. drainRejectedSidForInlineRollback drains it on the
 * route's early returns that leave before onclose is wired, and the
 * rollback's close().finally drains it too. That keeps the Set bounded. Each
 * /mcp initialize uses a fresh randomUUID sid, so a drained sid is not added
 * again.
 */
const rejectedSids = new Set<string>();

/**
 * Test-only: mark a sid as rejected (so onclose suppresses its cleanup
 * chain). Production code adds sids internally from the race-fallback and
 * connect-failure rollback paths; exported so tests can verify both the marker
 * machinery and the suppression behavior independently.
 */
export function markSessionRejectedForTesting(sid: string): void {
  rejectedSids.add(sid);
}

/**
 * Test-only: query whether a sid was marked rejected (for assertions in
 * server-round2.test.ts). Does not mutate.
 */
export function wasSessionRejectedForTesting(sid: string): boolean {
  return rejectedSids.has(sid);
}

/**
 * Test-only: clear the rejected-sids set. Tests that want isolation across
 * cases can reset this in beforeEach so stale state from one test can't
 * influence another.
 */
export function __resetRejectedSidsForTesting(): void {
  rejectedSids.clear();
}

/**
 * Drain the rejected-sid marker for paths that tore the session down inline
 * and early-return from the /mcp init handler WITHOUT ever wiring
 * `transport.onclose`. The tryAdd-fail path calls
 * handleSessionInitRaceFallback, which still calls `rejectedSids.add(sid)` so
 * that if onclose WERE wired, it would suppress double-cleanup. But when no
 * onclose handler is attached, the marker would otherwise accumulate forever
 * under rate-limit hammering.
 *
 * Calling this immediately before the early-return guarantees the Set stays
 * bounded without racing the SDK's async onclose. Exported so tests can
 * assert the drain happens deterministically instead of dragging in the full
 * Express handler.
 */
export function drainRejectedSidForInlineRollback(sid: string): void {
  rejectedSids.delete(sid);
}

/**
 * Pure reaper for the Streamable-HTTP transport map. Exported so tests can
 * drive it without spinning up the full server. Mirrors
 * `reapIdleSseSessions` in sse-handlers.ts.
 *
 * Behavior contract:
 * - Closes the transport via `transport.close()` so listeners/timers inside
 *   the transport don't leak. The promise is attached via Promise.resolve +
 *   `.catch` so async rejections land in `console.error` instead of the
 *   process's unhandled-rejection stream.
 * - Coalesces `sessionLastActivity[sid] ?? 0` before the age check. Without
 *   this, a session with no recorded activity ({@link SESSION_TTL_MS}
 *   arithmetic on `undefined`) evaluates to `NaN > ttlMs`, which is always
 *   false — the session would never be reaped.
 * - Deletes map entries itself. The caller is responsible for cross-map
 *   cleanup (ipLimiter, workspace, session state) because those dependencies
 *   don't belong in a pure reaper.
 */
export function reapIdleStreamableSessions(opts: {
  transports: Record<string, { close: () => Promise<void> | void }>;
  sessionLastActivity: Record<string, number>;
  ttlMs?: number;
  usedTtlMs?: number;
  unusedTtlMs?: number;
  sessionHasBeenUsed?: Record<string, boolean>;
  now?: number;
}): string[] {
  const { transports, sessionLastActivity } = opts;
  const now = opts.now ?? Date.now();
  const reaped: string[] = [];
  for (const sid of Object.keys(transports)) {
    const last = sessionLastActivity[sid] ?? 0;
    // Two-tier TTL: used sessions get the longer TTL, unused get the shorter one.
    // Falls back to flat ttlMs for backward compatibility.
    let ttl: number;
    if (opts.usedTtlMs !== undefined && opts.unusedTtlMs !== undefined) {
      ttl = opts.sessionHasBeenUsed?.[sid] ? opts.usedTtlMs : opts.unusedTtlMs;
    } else {
      ttl = opts.ttlMs ?? 30 * 60 * 1000;
    }
    if (now - last > ttl) {
      const transport = transports[sid];
      // Async rejections must land in console.error, not the unhandled-
      // rejection stream. `void transport.close()` only catches synchronous
      // throws.
      Promise.resolve()
        .then(() => transport.close())
        .catch((e) =>
          console.error(
            `[mcp] Streamable close failed for ${sid.slice(0, 8)}:`,
            e,
          ),
        );
      delete transports[sid];
      delete sessionLastActivity[sid];
      delete opts.sessionHasBeenUsed?.[sid];
      reaped.push(sid);
    }
  }
  return reaped;
}

/**
 * Parametric reaper tick — all dependencies injected so tests can drive this
 * without module-scope state. The production tick below closes over module
 * state and delegates here.
 *
 * SSE ownership (R3 #1): reapIdleSseSessions now owns the full cleanup chain
 * inline — ipLimiter.remove, workspaceManager.cleanup, AND
 * sessionStateManager.cleanup. This supersedes the earlier "onclose-driven
 * cleanup" model: the reaper schedules transport.close() on a microtask, so
 * by the time SDK-side onclose fires, the map entry has already been deleted
 * and the handler's onclose closure no-ops. Calling cleanup only from the
 * handler onclose would leave ipLimiter counters, workspace state, AND
 * per-session shell state leaking for every reaped SSE session. See
 * sse-handlers.ts reapIdleSseSessions JSDoc for the full contract; this
 * function is purely the plumbing that hands our module-scope deps to that
 * reaper.
 */
export function reapIdleSessionsTickForTesting(opts: {
  transports: Record<string, { close: () => Promise<void> | void }>;
  sseTransports: Record<string, { close: () => Promise<void> | void }>;
  sessionLastActivity: Record<string, number>;
  ttlMs: number;
  usedTtlMs?: number;
  unusedTtlMs?: number;
  sessionHasBeenUsed?: Record<string, boolean>;
  now?: number;
  ipLimiter?: { remove: (sid: string) => void };
  workspaceManager?: { cleanup: (sid: string) => void };
  sessionStateManager?: { cleanup: (sid: string) => void };
}): void {
  const now = opts.now ?? Date.now();
  // Filter out SSE-owned sessions — they're reaped by reapIdleSseSessions
  // below and share the sessionLastActivity map. Build a shallow snapshot
  // view so the pure reaper sees only streamable-HTTP entries.
  const streamableOnly: Record<string, { close: () => Promise<void> | void }> =
    {};
  for (const sid of Object.keys(opts.transports)) {
    if (!opts.sseTransports[sid]) streamableOnly[sid] = opts.transports[sid];
  }
  const reapedStreamable = reapIdleStreamableSessions({
    transports: streamableOnly,
    sessionLastActivity: opts.sessionLastActivity,
    ttlMs: opts.ttlMs,
    usedTtlMs: opts.usedTtlMs,
    unusedTtlMs: opts.unusedTtlMs,
    sessionHasBeenUsed: opts.sessionHasBeenUsed,
    now,
  });
  for (const sid of reapedStreamable) {
    // Propagate the delete back to the canonical map. The reaper already
    // deleted from the snapshot.
    delete opts.transports[sid];

    // R4-6: per-step cleanup with a per-sid summary log so operators can
    // distinguish "all three steps ran cleanly" from "some threw" from
    // "dep wasn't injected". The aggregate log below still fires; this
    // replaces the earlier silent-success behavior.
    type StepResult = "ok" | "throw" | "skipped";
    let stateResult: StepResult = opts.sessionStateManager ? "ok" : "skipped";
    let ipLimiterResult: StepResult = opts.ipLimiter ? "ok" : "skipped";
    let workspaceResult: StepResult = opts.workspaceManager ? "ok" : "skipped";

    try {
      opts.sessionStateManager?.cleanup(sid);
    } catch (e) {
      stateResult = "throw";
      console.error(
        `[mcp] Session state cleanup failed for ${sid.slice(0, 8)}:`,
        e,
      );
    }
    try {
      opts.ipLimiter?.remove(sid);
    } catch (e) {
      ipLimiterResult = "throw";
      console.error(`[mcp] IP limiter cleanup failed:`, e);
    }
    try {
      opts.workspaceManager?.cleanup(sid);
    } catch (e) {
      workspaceResult = "throw";
      console.error(
        `[mcp] Workspace cleanup failed for ${sid.slice(0, 8)}:`,
        e,
      );
    }
    console.log(
      `[mcp] Reap cleanup sid=${sid.slice(0, 8)} state=${stateResult} ipLimiter=${ipLimiterResult} workspace=${workspaceResult}`,
    );
  }
  if (reapedStreamable.length > 0) {
    console.log(
      `[mcp] Reaped ${reapedStreamable.length} idle sessions (${Object.keys(opts.transports).length} active)`,
    );
  }

  // Reap idle SSE sessions. Ownership (see sse-handlers.ts
  // reapIdleSseSessions JSDoc): the reaper deletes map entries synchronously
  // AND runs the full cleanup chain (ipLimiter.remove, workspaceManager.
  // cleanup, sessionStateManager.cleanup) inline before scheduling
  // transport.close() on a microtask. We intentionally do NOT duplicate any
  // of those cleanup calls here — a single inline owner keeps state
  // transitions auditable and avoids double-free when onclose later fires
  // against an already-deleted map entry. This reverses the previous
  // "onclose-driven" model that was silently leaking per-session state for
  // every reaped SSE session (the close() microtask raced ahead of the
  // handler's `if (sseTransports[sid])` guard, so onclose saw a deleted
  // entry and no-opped — leaving limiter counters, workspace state, and
  // shell state stranded).
  const reapedSse = reapIdleSseSessions({
    sseTransports: opts.sseTransports,
    sessionLastActivity: opts.sessionLastActivity,
    ttlMs: opts.ttlMs,
    usedTtlMs: opts.usedTtlMs,
    unusedTtlMs: opts.unusedTtlMs,
    sessionHasBeenUsed: opts.sessionHasBeenUsed,
    now,
    ipLimiter: opts.ipLimiter,
    workspaceManager: opts.workspaceManager,
    sessionStateManager: opts.sessionStateManager,
  });
  if (reapedSse.length > 0) {
    console.log(
      `[mcp] Reaped ${reapedSse.length} idle SSE sessions (${Object.keys(opts.sseTransports).length} SSE active)`,
    );
  }
}

// Session reaper tick — started from startServer() so importing this module
// (including from tests) doesn't leak a 5-minute setInterval into the loop.
// Flushes the unknown-session 404 counts, warns at 80% session capacity, then
// runs the parametric form over module state. The parametric form does not
// flush.
function reapIdleSessionsTick(): void {
  flushUnknownSession404Counts();

  // 80% capacity warning
  if (MAX_SESSIONS !== undefined) {
    const total = getTotalSessionCount(transports, sseTransports);
    if (total >= MAX_SESSIONS * 0.8) {
      const usedCount = Object.keys(sessionHasBeenUsed).length;
      const unusedCount = total - usedCount;
      console.warn(
        `[mcp] Session capacity at ${total}/${MAX_SESSIONS} (${Math.round((total / MAX_SESSIONS) * 100)}%) — used: ${usedCount}, unused: ${unusedCount}`,
      );
    }
  }

  reapIdleSessionsTickForTesting({
    transports,
    sseTransports,
    sessionLastActivity,
    ttlMs: SESSION_TTL_MS,
    usedTtlMs: SESSION_TTL_MS,
    unusedTtlMs: SESSION_UNUSED_TTL_MS,
    sessionHasBeenUsed,
    ipLimiter,
    workspaceManager,
    sessionStateManager,
  });
}

// Defensive; not reached in production today.
export function handleSessionInitRaceFallback(opts: {
  transport: { close: () => Promise<void> | void };
  sid: string;
  ip: string;
  transports: Record<string, unknown>;
  sessionLastActivity: Record<string, number>;
  limit: number;
  currentCount: number;
  retryAfterSeconds: number;
}): void {
  const {
    transport,
    sid,
    ip,
    transports: tMap,
    sessionLastActivity: lastActivityMap,
    limit,
    currentCount,
  } = opts;
  // Clamp to the same ceiling the JSON body uses so the log hint matches
  // what clients would have received on the happy (pre-check) path.
  const retryAfterSeconds = clampRetryAfterSeconds(opts.retryAfterSeconds);
  // Loud log. This helper writes no response: the pre-connect tryAdd-fail
  // caller writes the 429 itself, and the onsessioninitialized caller (not
  // reached today) writes none. Shape mirrors the pre-check log so both
  // surfaces are greppable together, and carries the retry-after hint so ops
  // can correlate rejected initializes with the backoff window.
  console.warn(
    `[mcp] IP rate limit exceeded for ${ip} (${currentCount}/${limit}), closing session ${sid.slice(0, 8)} (race fallback, retry-after: ${retryAfterSeconds}s)`,
  );
  // Close the transport. Async rejections land in console.error instead of
  // the unhandled-rejection stream.
  Promise.resolve()
    .then(() => transport.close())
    .catch((err) => {
      console.error(
        `[mcp] race-fallback close failed for ${sid.slice(0, 8)}:`,
        err,
      );
    });
  // Inline map deletion — do NOT wait for onclose. The onclose handler
  // tolerates already-deleted entries (see transport.onclose in the POST
  // /mcp route).
  delete tMap[sid];
  delete lastActivityMap[sid];
  // Mark sid as rejected so transport.onclose (which the SDK runs
  // synchronously inside close(), scheduled on a microtask above) skips its
  // cleanup chain and the misleading "Session closed (N active)" log. This
  // helper releases nothing else: the ipLimiter slot, session state and
  // workspace are NOT freed here. That is correct for the tryAdd-fail caller
  // (tryAdd did not count the sid) but leaks the slot on the
  // onsessioninitialized caller. See rejectedSids.
  rejectedSids.add(sid);
}

/**
 * Write a 429 rate-limited response (JSON-RPC error frame + `Retry-After`
 * header) back to a caller whose /mcp init was rejected by the IP limiter
 * pre-check. Exported so tests can drive the header/body parity directly
 * without a full Express + SDK round-trip.
 *
 * Both the header and the JSON-body `retryAfterSeconds` flow through
 * `clampRetryAfterSeconds`, so a raw SESSION_TTL-derived seed (e.g. 1800s
 * from a 30-minute TTL) gets clamped to the documented ceiling (300s) on
 * BOTH surfaces. Prior to this refactor the header was set from the raw
 * input and the body was clamped in `buildRateLimitPayload`, producing a
 * mismatch (header: 1800, body: 300) that confused clients.
 */
export function write429RateLimited(
  res: Response,
  inputs: {
    id: string | number | null;
    limit: number;
    currentCount: number;
    retryAfterSeconds: number;
  },
): void {
  // Defensive guard: if a future refactor moves the pre-check after any write
  // has happened, res.setHeader() would throw "Cannot set headers after they
  // are sent" and escape as an unhandled error. Bail with a diagnostic log so
  // operators can correlate, rather than crashing the request handler.
  if (res.headersSent) {
    console.error(
      "[mcp] 429 after headers sent — cannot write rate-limit response body/header",
    );
    return;
  }
  const clamped = clampRetryAfterSeconds(inputs.retryAfterSeconds);
  const frame = jsonRpcRateLimitError(inputs.id, {
    limit: inputs.limit,
    currentCount: inputs.currentCount,
    retryAfterSeconds: clamped,
  });
  res.setHeader("Retry-After", String(clamped));
  res.status(429).json(frame);
}

/**
 * Post-accept handler for a /mcp initialize. The POST /mcp initialize branch
 * calls it only after server.connect and the initialize request completed
 * and the transport assigned a session id. A connect throw or a
 * transport-rejected initialize (406, 400) rolls back and returns first, so
 * it never reaches this call. The `onsessioninitialized` callback does not
 * call it. Kept as a separate
 * function so the "new session accepted" side effects (the connect log line +
 * the pathfinder.session.created telemetry emit) can be unit-tested in
 * isolation without driving a full SDK lifecycle.
 *
 * Workspaces are allocated LAZILY — this handler does NOT call
 * `workspaceManager.ensureSession`; bash tool handlers allocate per-operation
 * instead. There is therefore no ensureSession failure path and no rollback:
 * the function unconditionally returns `true` (the caller treats `false` as
 * "rejected", which this handler never produces). The transport/ipLimiter
 * teardown for a stranded session lives on the caller's `transport.onclose`
 * wiring and {@link rollbackSessionAfterConnectFailure}, not here.
 *
 * Exported for tests; the only production caller is the POST /mcp initialize
 * branch.
 */
export function handleSessionInitAccept(opts: {
  transport: { close: () => Promise<void> | void; sessionId?: string };
  sid: string;
  ip: string;
  transports: Record<string, unknown>;
  sessionLastActivity: Record<string, number>;
  ipLimiter?: { remove: (sid: string) => void };
  /**
   * Accepted for call-site compatibility but no longer used by this handler:
   * workspaces are allocated lazily by the bash tool handlers, not eagerly
   * here. Retained so the production caller's options object (which wires the
   * module-scope managers) doesn't need to change.
   */
  workspaceManager?: { ensureSession: (sid: string) => void };
  /**
   * Accepted for call-site compatibility but no longer used by this handler.
   * It was previously cleared on the ensureSession rollback path, which no
   * longer exists (lazy allocation). Per-session shell-state teardown happens
   * on the caller's transport.onclose. Retained so existing call sites keep
   * compiling.
   */
  sessionStateManager?: { cleanup: (sid: string) => void };
  /**
   * Accepted for call-site compatibility but no longer used by this handler.
   * It previously carried the rollback 503 body; with no ensureSession
   * failure path there is nothing to write here. Retained so existing call
   * sites keep compiling.
   */
  res?: {
    headersSent: boolean;
    status: (code: number) => { json: (body: unknown) => unknown };
  };
  /**
   * P2P telemetry client + per-request fields needed for the
   * pathfinder.session.created event. Both optional to preserve existing
   * test call sites that don't care; production caller passes them when
   * the hosted instance has telemetry configured. Emit fires for every
   * session this handler accepts (it has no rejection path). Like the SSE
   * handler, which emits only after `await server.connect` succeeds, this
   * runs only after the transport accepted the initialize, so a rejected or
   * rolled-back initialize is not counted.
   */
  p2pTelemetry?: {
    isEnabled: () => boolean;
    emit: (event: string, props: Record<string, unknown>) => void;
  };
  userAgent?: string;
  authenticated?: boolean;
}): boolean {
  const {
    sid,
    ip,
    transports: tMap,
    p2pTelemetry,
    userAgent,
    authenticated,
  } = opts;
  // Lazy workspace allocation: ensureSession is no longer called eagerly.
  // Bash tool handlers call workspace.ensureSession(sid) lazily per-operation.
  console.log(
    `[mcp] New session ${sid.slice(0, 8)} (${Object.keys(tMap).length} active) [${ip}]`,
  );

  // Telemetry — emitted on every accepted session, after the transport
  // accepted the initialize (see the p2pTelemetry option above). The
  // client's own no-op handles disabled/unconfigured cases;
  // isEnabled() avoids constructing the property bag on every connect when
  // telemetry is off.
  if (p2pTelemetry?.isEnabled()) {
    p2pTelemetry.emit("pathfinder.session.created", {
      client_ip: ip,
      transport: "streamable_http",
      session_id_prefix: sid.slice(0, 8),
      user_agent: userAgent ?? "",
      authenticated: authenticated ?? false,
    });
  }

  return true;
}

/**
 * Rolls back a legacy session that the /mcp POST initialize handler committed
 * (maps, ipLimiter slot) before `server.connect(transport)`. The handler calls
 * it in two cases:
 *
 * - `server.connect` or `completeInitRequestSafely` throws. The caller then
 *   rethrows, so the outer catch-all writes the 500 body (preserving the
 *   pre-existing response behavior).
 * - The transport rejects the initialize (406 bad Accept, 400 malformed
 *   JSON-RPC message) before it assigns a session id. No error is thrown: the
 *   transport already wrote the 4xx, and the caller returns.
 *
 * Design invariant: cleanup runs EXACTLY ONCE for this sid.
 *
 * The inline rollback below owns the cleanup chain. It seeds `rejectedSids`
 * first, then wraps transport.onclose and forwards to the prior handler; the
 * prior (route) handler sees the marker and skips its cleanup. The marker is
 * drained in the close() `.finally`, after onclose has had its chance to run.
 *
 * Per-step try/catch on each cleanup mirrors the onclose + reaper pattern: a
 * throw from one step must not skip the others. ipLimiter.remove in
 * particular is load-bearing — a rollback that bails before ipLimiter.remove
 * leaks the counter against this IP until TTL reap, which is the exact
 * failure mode this helper exists to prevent.
 *
 * Exported for tests.
 */
export function rollbackSessionAfterConnectFailure(opts: {
  transport: {
    close: () => Promise<void> | void;
    onclose?: (() => void) | null;
  };
  sid: string;
  transports: Record<string, unknown>;
  sessionLastActivity: Record<string, number>;
  ipLimiter?: { remove: (sid: string) => void };
  sessionStateManager?: { cleanup: (sid: string) => void };
  workspaceManager?: { cleanup: (sid: string) => void };
}): void {
  const {
    transport,
    sid,
    transports: tMap,
    sessionLastActivity: lastActivityMap,
    ipLimiter: limiter,
    sessionStateManager: sessionState,
    workspaceManager: workspace,
  } = opts;

  // Wrap, not clobber: the inline rollback stays the single cleanup run and any
  // prior onclose still runs.
  const priorOnclose = transport.onclose ?? null;
  // Seed the rejected-sid marker BEFORE wiring the wrapper so the prior
  // handler (the cleanup onclose wired in the POST /mcp route) skips its
  // cleanup chain; the inline rollback below then runs exactly once.
  rejectedSids.add(sid);
  transport.onclose = () => {
    // The seeded marker makes the prior handler's cleanup a no-op; forward
    // the call so anything else chained onto onclose still runs.
    if (priorOnclose) {
      try {
        priorOnclose();
      } catch (e) {
        console.error(
          `[mcp] prior transport.onclose threw during rollback for ${sid.slice(0, 8)}:`,
          e,
        );
      }
    }
  };

  delete tMap[sid];
  delete lastActivityMap[sid];

  try {
    limiter?.remove(sid);
  } catch (e) {
    console.error(
      `[mcp] ipLimiter cleanup failed during init rollback for ${sid.slice(0, 8)}:`,
      e,
    );
  }
  try {
    sessionState?.cleanup(sid);
  } catch (e) {
    console.error(
      `[mcp] sessionStateManager cleanup failed during init rollback for ${sid.slice(0, 8)}:`,
      e,
    );
  }
  try {
    workspace?.cleanup(sid);
  } catch (e) {
    console.error(
      `[mcp] workspaceManager cleanup failed during init rollback for ${sid.slice(0, 8)}:`,
      e,
    );
  }

  // Fire-and-forget close so async rejections land in console.error rather
  // than unhandledRejection. Matches handleSessionInitRaceFallback's pattern.
  Promise.resolve()
    .then(() => transport.close())
    .catch((closeErr) => {
      console.error(
        `[mcp] transport.close failed during init rollback for ${sid.slice(0, 8)}:`,
        closeErr,
      );
    })
    .finally(() => {
      // Drain the rejected-sid marker once the close() settles, regardless
      // of whether the prior onclose fired and drained it already
      // (rejectedSids.delete is idempotent). Keeps the Set bounded.
      rejectedSids.delete(sid);
    });
}

/**
 * Drive `transport.handleRequest(req, res, body)` with defensive handling
 * for the onsessioninitialized-race case. `onsessioninitialized` fires
 * INSIDE `handleRequest`, and the race-fallback inside that callback closes
 * the transport mid-flight.
 *
 * The catch is defensive; not reached on SDK v2 today. It keeps a throw after
 * a race-fallback rejection from producing a second (500) response.
 *
 * Contract:
 *   - Always awaits handleRequest.
 *   - If `initOutcome.rejected` is true when handleRequest throws, the throw
 *     is swallowed (the race-fallback already handled the response
 *     lifecycle) and a diagnostic `[mcp]` log records the suppression so
 *     operators can still correlate. Resolves to undefined.
 *   - If `initOutcome.rejected` is false, the throw is re-thrown so the
 *     outer handler's catch-all produces its standard 500 JSON-RPC error.
 *
 * Exported for tests so the try/catch branching can be covered without a
 * full Express+SDK round trip.
 */
export async function completeInitRequestSafely<TReq, TRes, TBody>(
  transport: {
    handleRequest: (req: TReq, res: TRes, body: TBody) => Promise<void>;
  },
  req: TReq,
  res: TRes,
  body: TBody,
  initOutcome: { rejected: boolean },
): Promise<void> {
  try {
    await transport.handleRequest(req, res, body);
  } catch (err) {
    if (initOutcome.rejected) {
      // Race-fallback already closed the transport; suppress the throw so the
      // outer catch-all does not write a second (500) response.
      console.warn(
        "[mcp] handleRequest threw after race-fallback rejected session; suppressed:",
        err,
      );
      return;
    }
    throw err;
  }
}

/**
 * Shutdown helper: closes every open transport (both Streamable-HTTP and
 * legacy SSE), clears the backing maps, and logs per-transport failures.
 * Extracted from the graceful-shutdown handler so tests can verify the
 * close-and-clear semantics without starting the full server.
 *
 * Uses Promise.allSettled on each map so one slow/rejecting close doesn't
 * stall subsequent closes — keeping shutdown within the orchestrator's
 * kill-deadline even if a single transport misbehaves. Failures are logged
 * with the sid prefix so operators can correlate.
 */
export async function closeAllSessions(opts: {
  transports: Record<string, { close: () => Promise<void> | void }>;
  sseTransports: Record<string, { close: () => Promise<void> | void }>;
  sessionHasBeenUsed?: Record<string, boolean>;
}): Promise<void> {
  const { transports: tMap, sseTransports: sseMap } = opts;

  const streamableSids = Object.keys(tMap);
  const sseSids = Object.keys(sseMap);

  // R3 #11: run the two close batches in parallel rather than sequentially.
  // Shutdown latency upper bound becomes max(streamableClose, sseClose)
  // instead of their sum, which matters when the orchestrator's kill-
  // deadline is tight and both maps are non-trivial. allSettled semantics
  // still isolate a single slow/rejecting close from the rest.
  const [streamableResults, sseResults] = await Promise.all([
    Promise.allSettled(
      streamableSids.map((sid) =>
        Promise.resolve().then(() => tMap[sid].close()),
      ),
    ),
    Promise.allSettled(
      sseSids.map((sid) => Promise.resolve().then(() => sseMap[sid].close())),
    ),
  ]);

  // R3 #12 — track which sids rejected so the summary log can name them.
  // Per-sid error logs stay for full-stack diagnosis; the summary is what
  // operators grep for when they just want the count + labels.
  const streamableRejectedSids: string[] = [];
  streamableResults.forEach((result, i) => {
    const sid = streamableSids[i];
    if (result.status === "rejected") {
      streamableRejectedSids.push(sid);
      console.error(
        `[shutdown] Streamable-HTTP transport close failed for ${sid.slice(0, 8)}:`,
        result.reason,
      );
    }
    delete tMap[sid];
    if (opts.sessionHasBeenUsed) delete opts.sessionHasBeenUsed[sid];
  });
  if (streamableSids.length > 0) {
    if (streamableRejectedSids.length > 0) {
      // Summary first so a log scanner gate-filtering for "rejected" still
      // sees the aggregate count. Label list is full-sids truncated to 8
      // chars to stay parseable.
      console.error(
        `[shutdown] Streamable-HTTP close: ${streamableRejectedSids.length} of ${streamableSids.length} rejected — sids: ${streamableRejectedSids.map((s) => s.slice(0, 8)).join(", ")}`,
      );
    }
    console.log(
      `[shutdown] Closed ${streamableSids.length} Streamable-HTTP transport${streamableSids.length === 1 ? "" : "s"}`,
    );
  }

  const sseRejectedSids: string[] = [];
  sseResults.forEach((result, i) => {
    const sid = sseSids[i];
    if (result.status === "rejected") {
      sseRejectedSids.push(sid);
      console.error(
        `[shutdown] SSE transport close failed for ${sid.slice(0, 8)}:`,
        result.reason,
      );
    }
    delete sseMap[sid];
    if (opts.sessionHasBeenUsed) delete opts.sessionHasBeenUsed[sid];
  });
  if (sseSids.length > 0) {
    if (sseRejectedSids.length > 0) {
      console.error(
        `[shutdown] SSE close: ${sseRejectedSids.length} of ${sseSids.length} rejected — sids: ${sseRejectedSids.map((s) => s.slice(0, 8)).join(", ")}`,
      );
    }
    console.log(
      `[shutdown] Closed ${sseSids.length} SSE transport${sseSids.length === 1 ? "" : "s"}`,
    );
  }
}

let sessionReaperInterval: ReturnType<typeof setInterval> | undefined;

// Resolved during startServer() from server.trust_proxy in the loaded config.
// Read by every IP-extraction site (trace middleware, /mcp, SSE handlers),
// mostly via `clientIp(req, isTrustingProxy())`. Defaults to false: if
// startServer() hasn't run yet, or the config omits the flag, we IGNORE
// X-Forwarded-For and fall back to the socket address — matching the
// hardened, spoof-resistant default documented in types.ts.
// R4-14: widened to match the types.ts schema. Express's `app.set("trust
// proxy", …)` accepts boolean | number | string[] (list of CIDRs) so the
// config surface exposes all three. `clientIp` accepts the same union; most
// call sites pass it the boolean from `isTrustingProxy()` below.
let trustProxy: boolean | number | string[] = false;

/**
 * Reduce the widened `trust_proxy` config value to a boolean for `clientIp`
 * and the analytics-dev-bypass guard. Anything other than the literal `false`
 * (including `true`, a positive hop count, or any non-empty CIDR list) means
 * "we're honoring X-Forwarded-For in some form" — the spoof risk surface
 * is identical from `clientIp`'s perspective, so we collapse to a boolean.
 */
function isTrustingProxy(
  value: boolean | number | string[] = trustProxy,
): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

/**
 * Test-only accessor for the module-level trustProxy flag. The flag is set
 * by startServer() in production; tests that exercise isLocalhostReq and
 * analyticsAuth behavior under `trust_proxy=true` without booting the full
 * server use this setter to drive the exact code path. Always pair with a
 * reset to `false` in an afterEach / finally so other tests don't inherit
 * the stale value.
 */
export function __setTrustProxyForTesting(
  value: boolean | number | string[],
): void {
  trustProxy = value;
}

/**
 * R4-3 — dispatch an existing-session /mcp request and update its activity
 * stamp AFTER the transport handler returns successfully. A throw from
 * handleRequest propagates to the outer catch-all in the /mcp route
 * WITHOUT bumping sessionLastActivity — so a consistently-failing transport
 * eventually crosses the TTL threshold and the idle reaper sweeps it
 * instead of infinitely re-refreshing the stamp on every failed call.
 *
 * Exported so tests can assert the success/throw branch of the ordering
 * contract without standing up Express + a live SDK transport.
 */
export async function handleExistingSessionRequest<TReq, TRes>(opts: {
  sid: string;
  transport: {
    handleRequest: (req: TReq, res: TRes, body?: unknown) => Promise<void>;
  };
  req: TReq;
  res: TRes;
  sessionLastActivity: Record<string, number>;
  /** Optional clock injection for deterministic tests. */
  now?: () => number;
}): Promise<void> {
  const now = opts.now ?? Date.now;
  await opts.transport.handleRequest(
    opts.req,
    opts.res,
    (opts.req as unknown as { body?: unknown })?.body,
  );
  // Stamp update runs AFTER await returns without throwing — a throw
  // propagates out before this line executes.
  opts.sessionLastActivity[opts.sid] = now();
}

/**
 * Look up the transport for a client-sent Mcp-Session-Id. Own keys only:
 * the session maps are plain objects, so a bare `map[sid]` resolves ids
 * such as "constructor" or "__proto__" to inherited Object.prototype
 * members. Those ids get undefined here, so the routes answer them as
 * unknown sessions.
 */
export function getLiveTransport<T>(
  map: Record<string, T>,
  sessionId: string | undefined,
): T | undefined {
  return sessionId && Object.hasOwn(map, sessionId)
    ? map[sessionId]
    : undefined;
}

/**
 * Classify an /mcp request by its Mcp-Session-Id header. Rules, in order
 * (an empty header counts as absent):
 *   1. header present and a transport exists -> "route"
 *   2. POST initialize (header absent or unknown) -> "new-session"
 *   3. header present but unknown -> "unknown-session" (the route answers 404)
 *   4. otherwise -> "no-session" (400 for POST and DELETE, 405 for GET)
 *
 * POST routes a live session before it calls this, so it always passes
 * hasTransport: false. Exported so tests can cover the decision table
 * without Express.
 */
export function classifyMcpSessionRequest(opts: {
  method: "POST" | "GET" | "DELETE";
  sessionId: string | undefined;
  hasTransport: boolean;
  isInitialize: boolean;
}): "route" | "new-session" | "unknown-session" | "no-session" {
  if (opts.sessionId && opts.hasTransport) return "route";
  if (opts.method === "POST" && opts.isInitialize) return "new-session";
  if (opts.sessionId) return "unknown-session";
  return "no-session";
}

/** Period of the idle-session reaper tick, which also flushes the 404 counts. */
export const SESSION_REAPER_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Unknown-session 404s per method since the last reset (module load, boot,
 * a flush, or the test seam). The count holds no client-supplied bytes, so
 * the flushed line cannot carry them.
 */
const unknownSession404Counts: Record<"POST" | "GET" | "DELETE", number> = {
  POST: 0,
  GET: 0,
  DELETE: 0,
};

/**
 * Date.now() when unknownSession404Counts were last reset (module load, boot,
 * a flush, or the test seam). The flushed line reports the time since then
 * as its window.
 */
let unknownSession404WindowStartMs = Date.now();

/** Zero the unknown-session 404 counts and start a new window at `now`. */
function resetUnknownSession404Counts(now: number): void {
  unknownSession404Counts.GET = 0;
  unknownSession404Counts.POST = 0;
  unknownSession404Counts.DELETE = 0;
  unknownSession404WindowStartMs = now;
}

/**
 * Write one `[mcp] 404 unknown-session-id window_s=<N> ...` line with the
 * per-method counts of unknown-session 404s since the last reset, then reset
 * the counts. N is the elapsed time since that reset, rounded to the
 * nearest second. It is about the reaper period for each tick, and shorter
 * for the flushes on shutdown() and stop(). Writes nothing when the total is
 * 0, but still starts a new window. Exported so tests can flush without
 * waiting for the tick.
 */
export function flushUnknownSession404Counts(): void {
  const now = Date.now();
  const windowS = Math.round((now - unknownSession404WindowStartMs) / 1000);
  const { GET, POST, DELETE } = unknownSession404Counts;
  const total = GET + POST + DELETE;
  resetUnknownSession404Counts(now);
  if (total > 0) {
    console.warn(
      `[mcp] 404 unknown-session-id window_s=${windowS} total=${total} GET=${GET} POST=${POST} DELETE=${DELETE}`,
    );
  }
}

/** @internal — test seam: zeroes the unknown-session 404 counts and starts a new window now. */
export function __resetUnknownSession404CountsForTesting(): void {
  resetUnknownSession404Counts(Date.now());
}

/**
 * Write the 404 JSON-RPC "Session not found" response for an /mcp request
 * that carried an unknown or expired Mcp-Session-Id, and count it under its
 * method for {@link flushUnknownSession404Counts}. MCP Streamable HTTP,
 * session management: a client that gets this 404 must start a new session
 * with an initialize request that carries no session id.
 */
export function writeUnknownSession404(
  res: Response,
  opts: { method: "POST" | "GET" | "DELETE"; body?: unknown },
): void {
  unknownSession404Counts[opts.method] += 1;
  // JSON-RPC 2.0: the response id echoes the request id, and is null only
  // when it cannot be determined. Only a single message with a string or
  // number id qualifies; GET/DELETE carry no body, so they stay null.
  const bodyId =
    typeof opts.body === "object" && opts.body !== null
      ? (opts.body as { id?: unknown }).id
      : undefined;
  const id =
    typeof bodyId === "string" || typeof bodyId === "number" ? bodyId : null;
  res.status(404).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "Session not found" },
    id,
  });
}

export {
  requestSourceFromHeaders,
  __resetWarnedRequestSourcesForTesting,
} from "./request-context.js";

/**
 * Write the per-tool `[mcp]` line for a tools/call or tools/list body. The
 * legacy existing-session branch and the modern (stateless) branch of
 * POST /mcp both call this, so operators and log consumers see the same
 * line for the same call on either protocol era. Other methods log nothing.
 * Every value written here comes from the client (on the modern leg this runs
 * before SDK validation): the tool name, the args, and the ip (from
 * X-Forwarded-For when trust_proxy is on). Each goes through safeLogToken:
 * printable ASCII is logged unchanged, and CR/LF, U+2028/U+2029, C1 controls
 * and DEL (which JSON.stringify keeps raw) cannot forge lines.
 */
function logMcpCall(body: unknown, rawIp: string): void {
  const ip = safeLogToken(rawIp);
  const rpc = body as Record<string, unknown> | undefined;
  const method = rpc?.method as string | undefined;
  if (method === "tools/call") {
    const params = rpc?.params as Record<string, unknown> | undefined;
    const rawToolName = params?.name ?? "unknown";
    const toolName = safeLogToken(String(rawToolName));
    const args = params?.arguments as Record<string, unknown> | undefined;
    const toolCfg = getServerConfig().tools.find((t) => t.name === rawToolName);
    if (toolCfg?.type === "collect") {
      try {
        const dataPreview = safeLogToken(
          JSON.stringify(args ?? {}).slice(0, 200),
        );
        console.log(`[mcp] ${toolName}(${dataPreview}) [${ip}]`);
      } catch {
        console.log(`[mcp] ${toolName}(<unserializable>) [${ip}]`);
      }
    } else if (toolCfg?.type === "bash") {
      const cmd = safeLogToken(
        JSON.stringify(args?.command ?? "").slice(0, 200),
      );
      console.log(`[mcp] ${toolName}(${cmd}) [${ip}]`);
    } else {
      const query = safeLogToken(String(args?.query ?? ""));
      const limit = args?.limit;
      const extra = limit ? ` limit=${safeLogToken(String(limit))}` : "";
      console.log(`[mcp] ${toolName}("${query}"${extra}) [${ip}]`);
    }
  } else if (method === "tools/list") {
    console.log(`[mcp] tools/list [${ip}]`);
  }
}

/** Answer a modern request refused by the per-IP rate limit (429). */
function writeModernRateLimited(
  res: Response,
  id: string | number | null,
  retryAfterSeconds: number,
): void {
  res
    .status(429)
    .set("Retry-After", String(retryAfterSeconds))
    .json({
      jsonrpc: "2.0",
      id,
      error: {
        code: JSONRPC_RATE_LIMIT_CODE,
        message: "Rate limited: too many requests from this IP",
        data: { retryAfterSeconds },
      },
    });
}

/**
 * Most body bytes a refused request may send after its early 429 before the
 * socket is closed. Equal to the SDK's request body limit (4 MiB), past which
 * the read would have answered 413 anyway.
 */
const REFUSED_BODY_DISCARD_LIMIT = 4 * 1024 * 1024;

/**
 * Answer an early 429 to a request whose body has not been read. The answer
 * keeps the connection open (no Connection: close), and the body is
 * discarded as it arrives, never buffered. A client that writes its whole
 * body before it reads the answer then gets the 429 and its Retry-After.
 * Closing the socket while body bytes still arrive makes the peer's TCP
 * stack reset the connection, and that client sees ECONNRESET or EPIPE in
 * place of the answer. Node would discard the rest of the body by itself
 * once the response ends, but with no limit; this listener closes the socket
 * when the body runs past REFUSED_BODY_DISCARD_LIMIT.
 */
function writeEarlyModernRateLimited(
  req: Request,
  res: Response,
  retryAfterSeconds: number,
): void {
  let discarded = 0;
  req.on("data", (chunk: Buffer) => {
    discarded += chunk.length;
    if (discarded > REFUSED_BODY_DISCARD_LIMIT) req.socket.destroy();
  });
  writeModernRateLimited(res, null, retryAfterSeconds);
}

/**
 * Classify a POST /mcp as modern or legacy. When classification throws, this
 * writes the answer itself (or, for a client abort, nothing) and returns
 * "answered", so the outer catch never sees it:
 * - the SDK's RequestBodyTooLargeError (body over its size limit) answers the
 *   same 413 JSON-RPC error that toNodeHandler writes, with connection: close;
 * - a client abort mid-body returns quietly, since nobody is listening;
 * - anything else logs "[mcp] era classification failed" and answers 500,
 *   echoing the parsed body's id when there is one.
 * The SDK does not export RequestBodyTooLargeError, so it is matched by name
 * and status, as the SDK's toWebRequest docstring describes.
 */
async function classifyEra(
  route: ModernMcpRoute,
  req: Request,
  res: Response,
): Promise<"modern" | "legacy" | "answered"> {
  try {
    return (await route.isModern(req)) ? "modern" : "legacy";
  } catch (err) {
    if (
      err instanceof Error &&
      err.name === "RequestBodyTooLargeError" &&
      Reflect.get(err, "status") === 413
    ) {
      if (!res.headersSent) {
        res
          .status(413)
          .set("Connection", "close")
          .json({
            jsonrpc: "2.0",
            error: { code: -32000, message: err.message },
            id: null,
          });
      }
      return "answered";
    }
    // req.destroyed is no signal here: Node sets it once the body has been
    // read in full, which is the normal case. A gone client shows as a
    // destroyed socket or response, or as the "aborted" ECONNRESET error.
    if (
      req.socket?.destroyed ||
      res.destroyed ||
      (err instanceof Error && Reflect.get(err, "code") === "ECONNRESET")
    ) {
      return "answered";
    }
    console.error(
      "[mcp] era classification failed [%s]:",
      clientIp(req, isTrustingProxy()),
      err,
    );
    if (!res.headersSent) {
      const bodyId =
        typeof req.body === "object" && req.body !== null
          ? Reflect.get(req.body, "id")
          : undefined;
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id:
          typeof bodyId === "string" || typeof bodyId === "number"
            ? bodyId
            : null,
      });
    }
    return "answered";
  }
}

/**
 * Per-IP cap on POST /mcp bodies that era classification is reading at once
 * (see MAX_CONCURRENT_BODY_READS_PER_IP and the route).
 */
const bodyReadCap = new ConcurrentReadCap(MAX_CONCURRENT_BODY_READS_PER_IP);

app.post("/mcp", bearerMiddleware, async (req: Request, res: Response) => {
  try {
    // Modern (2026-07-28, stateless) requests go to the per-request handler.
    // Every POST is classified, including one whose req.body is undefined: a
    // `req.body !== undefined` guard would send a modern body with a non-JSON
    // Content-Type to the legacy leg, and it would not get the modern 415.
    // When express.json did not parse the body (a non-JSON or missing
    // Content-Type), the classifier reads the request stream, up to the SDK's
    // 4 MiB limit, before the rest of admission control runs (only the
    // per-IP concurrent read cap and the per-IP rate limit for a
    // modern-by-header request run earlier; see below). A small body still
    // reaches the legacy transport's 415 with no hang. The read can fail: an oversized body answers 413 (on either leg),
    // a client abort ends the request quietly, and any other failure is
    // logged and answers 500. See classifyEra.
    //
    // Origin policy: the modern path allows every Origin and never answers
    // 403. Pathfinder is a public, unauthenticated, read-only documentation
    // server that is never bound to localhost in production, and the
    // DNS-rebinding attack the spec's Origin rule defends against needs a
    // privileged local server to target. The app-wide cors({ origin: "*" })
    // stays. An opt-in Origin allowlist for localhost self-hosting is in
    // the backlog.
    //
    // The per-IP rate limit runs before the body read for a request that is
    // modern from its headers alone: express.json left the body unread and
    // the MCP-Protocol-Version header names the modern revision (the same
    // header test the classifier uses). Such a request spends its token now,
    // so an IP with an empty bucket gets its 429 before the classifier reads
    // up to 4 MiB, and concurrent requests cannot all start a read on the
    // same last token. Admission after the read does not spend a second
    // token for it. The token stays spent when the read then classifies the
    // request as legacy (for example a non-JSON body). Its answer does not
    // change while the IP has tokens left, but from an IP with an empty
    // bucket it gets this modern 429, not the legacy answer. The early 429
    // cannot echo the JSON-RPC id (the body is unread), and it discards the
    // rest of the body so the answer reaches the client (see
    // writeEarlyModernRateLimited). Every other request is classified
    // first and meets the limiter only if it is modern. The in-flight
    // ceiling stays after the read: its subscriptions/listen exemption needs
    // the method from the body.
    //
    // The header check alone does not bound the read: the SDK classifies by
    // body first, so a client that leaves the header out still has its
    // body read before its 429. Every unparsed body therefore first takes a
    // per-IP read slot, with or without the header and on either era. An IP
    // that already holds MAX_CONCURRENT_BODY_READS_PER_IP slots gets the
    // early 429 (Retry-After 1), and its body is discarded, not buffered.
    // The slot is held only for the classifier's read, and one finally frees
    // it on every path: the read ends, the read fails (413 or 500), the
    // client goes away mid-body (the read then fails and classifyEra
    // returns), and the early 429 below. A client that stalls mid-body
    // holds its slot until Node's request timeout closes the socket. A
    // request under the cap is answered exactly as before. With the kill
    // switch off there is no classifier read, so no slot is taken. An IP in
    // server.allowlist takes no slot, as it bypasses the per-IP limits.
    let releaseRead: (() => void) | undefined;
    const readIp =
      modernRoute && req.body === undefined
        ? clientIp(req, isTrustingProxy())
        : undefined;
    if (readIp !== undefined && !ipLimiter?.isAllowlisted(readIp)) {
      const ip = readIp;
      releaseRead = bodyReadCap.tryAcquire(ip);
      if (!releaseRead) {
        console.warn(
          `[mcp] concurrent body read cap reached for ${ip}, refused before reading the body`,
        );
        writeEarlyModernRateLimited(req, res, 1);
        return;
      }
    }
    let tokenSpentBeforeRead = false;
    let era: "modern" | "legacy" | "answered";
    try {
      if (
        modernRoute &&
        modernLimiter &&
        req.body === undefined &&
        claimsModernProtocolByHeader(req)
      ) {
        const ip = clientIp(req, isTrustingProxy());
        const early = modernLimiter.take(ip);
        if (!early.ok) {
          console.warn(
            `[mcp] modern rate limit exceeded for ${ip}, refused before reading the body`,
          );
          writeEarlyModernRateLimited(req, res, early.retryAfterSeconds);
          return;
        }
        tokenSpentBeforeRead = true;
      }
      era = modernRoute ? await classifyEra(modernRoute, req, res) : "legacy";
    } finally {
      releaseRead?.();
    }
    if (era === "answered") return;
    if (era === "modern" && modernRoute) {
      // Admission order: per-IP rate limit, then the global in-flight
      // ceiling, then client.seen, then the per-tool log line and the
      // handler. A 429 or 503 is never counted as seen or logged as a call.
      const ip = clientIp(req, isTrustingProxy());
      const bodyId =
        typeof req.body === "object" && req.body !== null
          ? Reflect.get(req.body, "id")
          : undefined;
      const reqId =
        typeof bodyId === "string" || typeof bodyId === "number"
          ? bodyId
          : null;

      const limit = tokenSpentBeforeRead ? undefined : modernLimiter?.take(ip);
      if (limit && !limit.ok) {
        console.warn(`[mcp] modern rate limit exceeded for ${ip}`);
        writeModernRateLimited(res, reqId, limit.retryAfterSeconds);
        return;
      }

      // A subscriptions/listen request is an open-ended SSE stream that
      // stays open until the client goes away. It does not take a ceiling
      // slot: if it did, a few clients holding listen streams could pin
      // every slot, and all other modern requests would answer 503. Listen
      // streams are still rate limited per IP above, and the SDK caps the
      // number of open streams (maxSubscriptions).
      const isListen =
        typeof req.body === "object" &&
        req.body !== null &&
        Reflect.get(req.body, "method") === "subscriptions/listen";

      // The slot is held until handle() settles, not until the response
      // closes. On a client abort the response closes while the tool still
      // runs; handle() waits for the tool (ModernServerContext.trackWork),
      // but no longer than server.modern_request_timeout_ms. At that deadline
      // handle() aborts the request signal and returns, and the slot is
      // freed even if the tool has not stopped: a tool that ignores the
      // signal keeps running with no slot. So the ceiling bounds requests
      // inside handle(), not tool work that outlives its deadline. Freeing
      // the slot on close would let abort-and-repeat run any number of
      // handlers at once. The finally below also frees the slot for a
      // response that closed before admission, and when a step throws.
      let releaseSlot: (() => void) | undefined;
      if (modernCeiling && !isListen) {
        const release = modernCeiling.tryAcquire();
        if (!release) {
          console.warn(
            `[mcp] modern in-flight ceiling reached, rejecting request [${ip}]`,
          );
          res
            .status(503)
            .set("Retry-After", "1")
            .json({
              jsonrpc: "2.0",
              id: reqId,
              error: {
                code: JSONRPC_CAPACITY_CODE,
                message: "Server busy: too many requests in flight",
                data: { retryAfterSeconds: 1 },
              },
            });
          return;
        }
        releaseSlot = release;
      }

      try {
        // Cap the UA (same USER_AGENT_MAX_LEN the analytics writer applies) so
        // the dedup key and the outbound payload stay bounded: a raw header can
        // be many KB, and a UA that varies only past the cap must not count as
        // a new client and trigger another POST.
        const userAgent = (req.headers["user-agent"] ?? "").slice(
          0,
          USER_AGENT_MAX_LEN,
        );
        const seenClaim = p2pTelemetry?.isEnabled()
          ? clientSeenDeduper?.claim(ip, userAgent)
          : undefined;
        if (p2pTelemetry && seenClaim) {
          p2pTelemetry.emit(
            CLIENT_SEEN_EVENT,
            {
              client_ip: ip,
              user_agent: userAgent,
              transport: "streamable_http",
              protocol_era: "modern",
              authenticated: !!(req as Request & { auth?: AuthContext }).auth,
            },
            // claim() marked this client as seen before the send. On a failed
            // send, hold it back only for the short failure backoff, so a
            // later request retries it once the backoff has passed.
            { onFailure: () => seenClaim.fail() },
          );
        }

        logMcpCall(req.body, ip);
        await modernRoute.handle(req, res);
      } finally {
        releaseSlot?.();
      }
      return;
    }
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const ip = clientIp(req, isTrustingProxy());

    // Existing session — route to its transport
    const existingTransport = getLiveTransport(transports, sessionId);
    if (sessionId && existingTransport) {
      logMcpCall(req.body, ip);
      // R4-3 — update sessionLastActivity AFTER handleRequest returns
      // successfully, not before. Pre-refresh let a consistently-throwing
      // transport keep bumping its stamp on every failed request and evade
      // the idle reaper. Routing through the helper below also makes the
      // success-vs-throw contract unit-testable without spinning up Express.
      await handleExistingSessionRequest({
        sid: sessionId,
        transport: existingTransport,
        req,
        res,
        sessionLastActivity,
      });
      return;
    }

    // Classify once per request; the handshake below reuses the result.
    const initialize = isInitializeRequest(req.body) ? req.body : undefined;
    const disposition = classifyMcpSessionRequest({
      method: "POST",
      sessionId,
      hasTransport: false,
      isInitialize: initialize !== undefined,
    });

    // Unknown or expired session id on a non-initialize request: 404 (see
    // writeUnknownSession404).
    if (disposition === "unknown-session") {
      writeUnknownSession404(res, { method: "POST", body: req.body });
      return;
    }

    // New session — must be an initialize request. An initialize that carries
    // a stale Mcp-Session-Id also lands here. That is safe: the SDK skips
    // session validation for initialize, and nothing below reads the header.
    if (disposition === "new-session") {
      // Global session cap — reject before doing any per-IP work.
      if (isAtGlobalCapacity(transports, sseTransports, MAX_SESSIONS)) {
        const total = getTotalSessionCount(transports, sseTransports);
        console.error(
          `[mcp] Global session cap reached: ${total}/${MAX_SESSIONS}`,
        );
        res
          .status(503)
          .set("Retry-After", "30")
          .json(
            buildCapacityPayload({
              totalSessions: total,
              maxSessions: MAX_SESSIONS!,
              retryAfterSeconds: 30,
            }),
          );
        return;
      }

      // Pre-check the IP limiter BEFORE creating the transport. The previous
      // flow created the transport, let onsessioninitialized run, then
      // transport.close()'d — which produced a silent disconnect on the
      // client side with no indication of why. Checking up front lets us
      // write a structured JSON-RPC error + 429 response so the client
      // can surface the rate-limit reason, the cap, the current count,
      // and a retry-after hint. Allowlisted IPs skip the check entirely.
      if (
        ipLimiter &&
        !ipLimiter.isAllowlisted(ip) &&
        ipLimiter.getSessionCount(ip) >= ipLimiter.getMax()
      ) {
        const currentCount = ipLimiter.getSessionCount(ip);
        const limit = ipLimiter.getMax();
        const retryAfterSeconds = retryAfterSecondsFromTtl();
        console.warn(
          `[mcp] IP rate limit exceeded for ${ip} (${currentCount}/${limit}), rejecting /mcp init with JSON-RPC error`,
        );
        const reqId =
          (req.body as { id?: string | number | null } | undefined)?.id ?? null;
        // Header and JSON body flow through the same clampRetryAfterSeconds
        // call via write429RateLimited so the two values stay in lockstep.
        // Previously the header took the raw SESSION_TTL-derived seed while
        // the body was clamped, producing a 1800/300 mismatch.
        write429RateLimited(res, {
          id: reqId,
          limit,
          currentCount,
          retryAfterSeconds,
        });
        return;
      }

      // Pre-generate the session ID so the ipLimiter.tryAdd runs
      // SYNCHRONOUSLY BEFORE createMcpServer / server.connect /
      // transport.handleRequest, and a rejected init can skip all three.
      // Workspaces are not allocated here: bash tool handlers allocate them
      // lazily per operation (see handleSessionInitAccept).
      const preSid = randomUUID();
      // Flag set by the onsessioninitialized closure when its race-fallback
      // fires, so the outer handler (completeInitRequestSafely) knows the
      // session was rejected. That branch is defensive and not reached today
      // (see the comment inside the callback).
      const initOutcome: { rejected: boolean } = { rejected: false };
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => preSid,
        enableJsonResponse: true,
        onsessioninitialized: (sid) => {
          // The route already registered both maps for preSid (below,
          // before handleSessionInitAccept), and tryAdd already ran
          // synchronously below; a failed tryAdd returns before
          // handleRequest. So the writes here re-assign entries that already
          // exist and are idempotent: they only make the maps hold the sid
          // the SDK reports. The route's own registration is the one the
          // count log, the rollback and onclose depend on, so do not remove
          // it in favor of this callback. The initOutcome.rejected check is
          // defensive.
          if (initOutcome.rejected) return;
          transports[sid] = transport;
          sessionLastActivity[sid] = Date.now();
          // Defensive: this branch is unreachable under Node's
          // single-threaded execution — the synchronous tryAdd below has
          // already counted this sid, so `getSessionCount(ip)` can be AT
          // MOST `getMax()`, never strictly greater. tryAdd itself rejects
          // at `>= getMax()`, meaning a successful tryAdd guarantees
          // post-increment <= max. The branch stays as defense-in-depth
          // against a future refactor that (a) introduces an async boundary
          // between tryAdd and this callback, or (b) admits a second
          // concurrent init from the same IP before this fires. `>` (not
          // `>=`) is required: `>=` would incorrectly fire on the NORMAL
          // last-allowed session (count exactly at cap after tryAdd) and
          // reject legitimate traffic.
          if (
            ipLimiter &&
            !ipLimiter.isAllowlisted(ip) &&
            ipLimiter.getSessionCount(ip) > ipLimiter.getMax()
          ) {
            handleSessionInitRaceFallback({
              transport,
              sid,
              ip,
              transports,
              sessionLastActivity,
              limit: ipLimiter.getMax(),
              currentCount: ipLimiter.getSessionCount(ip),
              retryAfterSeconds: retryAfterSecondsFromTtl(),
            });
            initOutcome.rejected = true;
          }
        },
      });

      // Synchronous pre-flight: tryAdd the sid to the ipLimiter BEFORE
      // spinning up the MCP server. A failed tryAdd rejects this init.
      if (ipLimiter && !ipLimiter.tryAdd(ip, preSid)) {
        // tryAdd failed. The pre-check above and this tryAdd run in the same
        // synchronous turn, so no other request can raise the count between
        // them; in practice tryAdd fails here only on a sid collision (see
        // tryAddWithReason in ip-limiter.ts). Defensive either way.
        // Delegate to the shared race-fallback helper (inline map delete,
        // rejected-sid mark, loud log). Because the transport was just
        // constructed and hasn't been connected, transport.close() is the
        // only teardown needed.
        transports[preSid] = transport;
        sessionLastActivity[preSid] = Date.now();
        handleSessionInitRaceFallback({
          transport,
          sid: preSid,
          ip,
          transports,
          sessionLastActivity,
          limit: ipLimiter.getMax(),
          currentCount: ipLimiter.getSessionCount(ip),
          retryAfterSeconds: retryAfterSecondsFromTtl(),
        });
        // Write the structured 429 inline here — the race-fallback helper
        // can't write a body mid-SDK-lifecycle, but pre-connect we still
        // own the response.
        if (!res.headersSent) {
          write429RateLimited(res, {
            id:
              (req.body as { id?: string | number | null } | undefined)?.id ??
              null,
            limit: ipLimiter.getMax(),
            currentCount: ipLimiter.getSessionCount(ip),
            retryAfterSeconds: retryAfterSecondsFromTtl(),
          });
        }
        // The race-fallback helper intentionally seeds
        // rejectedSids so that IF `transport.onclose` were wired, it would
        // suppress double-cleanup. But we early-return BEFORE wiring onclose
        // on this path, so nothing will ever consume the marker. Drain it
        // here to keep the Set bounded under rate-limit hammering.
        drainRejectedSidForInlineRollback(preSid);
        return;
      }
      // Register maps now so the rollbacks below have something to delete +
      // sessionStateManager cleanup runs against a live entry.
      transports[preSid] = transport;
      sessionLastActivity[preSid] = Date.now();
      // handleSessionInitAccept (the "New session" log and the
      // pathfinder.session.created event) runs further down, only after the
      // transport accepted the initialize. A rejected initialize must not
      // announce a session that never existed.
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (!sid) return;
        // Rejected-sid suppression (R3 #3 / H1): the race-fallback or the
        // connect-failure rollback tore this session down inline. Running
        // the chain again here would (a) emit a misleading "Session closed"
        // log for a session that was never opened, and (b) double-clean up
        // after the connect-failure rollback, which already ran the full
        // chain. The race-fallback did NOT release the ipLimiter slot, so on
        // that path skipping the chain leaks it (see rejectedSids). Drain the
        // marker here so the Set doesn't grow unbounded.
        if (rejectedSids.has(sid)) {
          rejectedSids.delete(sid);
          console.log(
            `[mcp] Session ${sid.slice(0, 8)} rejected, cleanup skipped (already torn down inline)`,
          );
          return;
        }
        // Tolerate already-deleted entries: a benign race between a client
        // disconnect and the reaper can leave an entry missing from the
        // map. Run the cleanup chain regardless so ipLimiter/workspace
        // state for this sid is released.
        delete transports[sid];
        delete sessionLastActivity[sid];
        delete sessionHasBeenUsed[sid];
        // Per-operation try/catch so a throw from one cleanup step
        // doesn't skip the others — this mirrors the reaper tick above
        // and prevents ipLimiter / workspace state from drifting when
        // sessionStateManager.cleanup throws (the original failure mode
        // leaked IP-limiter counters, eventually rejecting new sessions
        // from that IP).
        try {
          sessionStateManager.cleanup(sid);
        } catch (e) {
          console.error(
            `[mcp] Session state cleanup failed for ${sid.slice(0, 8)}:`,
            e,
          );
        }
        try {
          ipLimiter?.remove(sid);
        } catch (e) {
          console.error(`[mcp] IP limiter cleanup failed:`, e);
        }
        try {
          workspaceManager?.cleanup(sid);
        } catch (e) {
          console.error(
            `[mcp] Workspace cleanup failed for ${sid.slice(0, 8)}:`,
            e,
          );
        }
        const total = getTotalSessionCount(transports, sseTransports);
        const capInfo = MAX_SESSIONS
          ? ` (${total}/${MAX_SESSIONS})`
          : ` (${total} active)`;
        console.log(`[mcp] Session ${sid.slice(0, 8)} closed${capInfo}`);
      };
      // Capture the request-origin tag, client IP, User-Agent and auth client
      // id from the init request via requestContext (same trust-proxy
      // boundary the oauth surface uses). Each session gets its own server
      // instance, so closing over these constants tags every subsequent tool
      // call in the session with the init request's values; later requests
      // in the session do not change them. UA is truncated by the analytics
      // writer (USER_AGENT_MAX_LEN), so the raw header is handed over here.
      const ctx = requestContext(req);
      const hs = handshakeOf(initialize);
      const requestSource = ctx.requestSource;
      const sessionClientIp = ctx.ip;
      const sessionUserAgent = ctx.userAgent;
      const analyticsCtx: SessionAnalyticsContext = Object.freeze({
        transport: "streamable_http",
        protocol_era: "legacy",
        protocol_version: hs.protocolVersion,
        client_name: hs.clientName,
        auth_client_id: ctx.authClientId,
      });
      // Z-1: server.connect(transport) can throw AFTER this route committed
      // the maps, the ipLimiter counter and the onclose wiring. Without an
      // explicit rollback, the session is stranded against
      // max_sessions_per_ip until TTL reap because nothing calls
      // transport.close(), so onclose never fires. The rollback covers a
      // connect throw; a completeInitRequestSafely rethrow is also covered
      // (defensive; not reached on SDK v2 today). Rethrow into the outer
      // catch-all so the 500 response behavior is preserved. createMcpServer runs
      // inside the try so a throw from it is rolled back the same way.
      try {
        const server = createMcpServer(
          bashInstances,
          sessionStateManager,
          () => transport.sessionId ?? undefined,
          bashTelemetry,
          workspaceManager,
          {
            onToolCall: () => {
              const sid = transport.sessionId;
              if (sid) sessionHasBeenUsed[sid] = true;
            },
          },
          () => requestSource,
          () => sessionClientIp,
          () => sessionUserAgent,
          () => analyticsCtx,
        );
        await server.connect(transport);
        // Swallows a handleRequest throw after a race-fallback rejection
        // (see completeInitRequestSafely). Defensive; not reached today.
        await completeInitRequestSafely(
          transport,
          req,
          res,
          req.body,
          initOutcome,
        );
      } catch (connectErr) {
        rollbackSessionAfterConnectFailure({
          transport,
          sid: preSid,
          transports,
          sessionLastActivity,
          ipLimiter,
          sessionStateManager,
          workspaceManager,
        });
        throw connectErr;
      }
      // The transport can reject the initialize itself (406 bad Accept, 400
      // malformed JSON-RPC message) before it assigns a session id. The sid
      // was already committed above (maps, ipLimiter slot), so without this
      // rollback it would hold the per-IP slot until the idle reaper ran,
      // and a client retrying in a loop would lock itself out with 429s.
      if (!initOutcome.rejected && transport.sessionId === undefined) {
        console.warn(
          `[mcp] initialize rejected by transport (${res.statusCode}), rolled back session ${preSid.slice(0, 8)} [${ip}]`,
        );
        rollbackSessionAfterConnectFailure({
          transport,
          sid: preSid,
          transports,
          sessionLastActivity,
          ipLimiter,
          sessionStateManager,
          workspaceManager,
        });
        return;
      }
      // The transport accepted the initialize: announce the session (the
      // "New session" log and the pathfinder.session.created event). Running
      // this after the rejection check above keeps a client that loops on a
      // rejected initialize from sending an unbounded number of events for
      // sessions that never existed. handleSessionInitAccept always returns
      // true (lazy workspace allocation), so its result is not checked.
      handleSessionInitAccept({
        transport,
        sid: preSid,
        ip,
        transports,
        sessionLastActivity,
        ipLimiter,
        workspaceManager,
        sessionStateManager,
        res,
        p2pTelemetry,
        userAgent: req.headers["user-agent"] ?? "",
        authenticated: !!(req as Request & { auth?: AuthContext }).auth,
      });
      // Log the initialize only when connect and completeInitRequestSafely
      // did not throw (a throw leaves above), initOutcome.rejected is false,
      // and res.statusCode is below 400.
      if (!initOutcome.rejected && res.statusCode < 400) {
        console.log(
          `[mcp] initialize protocol=${
            hs.protocolVersion ? safeLogToken(hs.protocolVersion) : "none"
          } client=${
            hs.clientName ? safeLogToken(hs.clientName) : "none"
          } [${safeLogToken(String(sessionClientIp))}]`,
        );
      }
      return;
    }

    // Invalid request
    res.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "Bad Request: No valid session. Send an initialize request first.",
      },
      id: null,
    });
  } catch (error) {
    console.error("[MCP] Error handling POST request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// SSE stream for server-initiated notifications.
// Returns 405 when the Mcp-Session-Id header is missing or empty — the SDK
// interprets this as "server doesn't offer SSE at GET" which is the expected
// no-auth path. Returning 400 instead would cause the SDK to throw and trigger
// auth flow. An unknown session id gets 404 (see writeUnknownSession404).
//
// Intentionally NOT wrapped in `bearerMiddleware`. An unauthenticated
// client that probes GET /mcp without a Mcp-Session-Id expects a
// protocol-level 405 (Method Not Allowed); a 401 from bearer-auth would
// cause the MCP SDK to kick off its auth dance against the wrong endpoint.
// Authenticated GETs are gated by the Mcp-Session-Id — a session-scoped
// secret already established through the bearer-gated POST /mcp path, so
// there's no auth regression from skipping the middleware here.
app.get("/mcp", async (req: Request, res: Response) => {
  // Mirror POST /mcp's outer try/catch so a throw from handleRequest (stream
  // teardown mid-flight, transport bug) lands in a structured 500 rather
  // than escaping to Express's default error handler.
  try {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = getLiveTransport(transports, sessionId);
    const disposition = classifyMcpSessionRequest({
      method: "GET",
      sessionId,
      hasTransport: !!transport,
      isInitialize: false,
    });
    if (disposition === "unknown-session") {
      writeUnknownSession404(res, { method: "GET" });
      return;
    }
    if (disposition === "route" && transport) {
      await transport.handleRequest(req, res);
    } else {
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method Not Allowed" },
        id: null,
      });
    }
  } catch (error) {
    console.error("[MCP] Error handling GET request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Session termination
app.delete("/mcp", bearerMiddleware, async (req: Request, res: Response) => {
  // Mirror POST /mcp's outer try/catch — transport.handleRequest can throw
  // during teardown (closed stream, partial write) and we'd rather surface a
  // structured 500 than leak the throw.
  try {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = getLiveTransport(transports, sessionId);
    const disposition = classifyMcpSessionRequest({
      method: "DELETE",
      sessionId,
      hasTransport: !!transport,
      isInitialize: false,
    });
    if (disposition === "unknown-session") {
      writeUnknownSession404(res, { method: "DELETE" });
      return;
    }
    if (disposition === "route" && transport) {
      await transport.handleRequest(req, res);
    } else {
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Missing session ID" },
        id: null,
      });
    }
  } catch (error) {
    console.error("[MCP] Error handling DELETE request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Legacy SSE transport — /sse (GET, opens stream) + /messages (POST, client→server)
//
// Claude.ai's web connector and older MCP clients probe /sse before falling
// back to Streamable HTTP. Hidden showcase docs point users at
// https://mcp.copilotkit.ai/sse, so we serve both transports side-by-side.
// ---------------------------------------------------------------------------

const sseHandlers = createSseHandlers({
  sseTransports,
  sessionLastActivity,
  ipLimiter: () => ipLimiter,
  workspaceManager: () => workspaceManager,
  // Late-bound via getter: trustProxy is resolved inside startServer() from
  // the loaded config, after this handler factory has already been invoked
  // at module-load time. Collapse to boolean for the SSE handlers' clientIp
  // contract — the spoof-risk surface is identical whether we're trusting by
  // hop count, CIDR list, or a blanket `true`.
  trustProxy: () => isTrustingProxy(),
  rateLimitRetryAfterSeconds: () => retryAfterSecondsFromTtl(),
  // Late-bound: p2pTelemetry is constructed inside startServer().
  p2pTelemetry: () => p2pTelemetry,
  isAtGlobalCapacity: () =>
    isAtGlobalCapacity(transports, sseTransports, MAX_SESSIONS),
  getTotalSessionCount: () => getTotalSessionCount(transports, sseTransports),
  getMaxSessions: () => MAX_SESSIONS,
  sessionHasBeenUsed,
  createMcpServer: (req?: Request) => {
    let transportRef: SSEServerTransport | undefined;
    // Capture the request-origin tag from the /sse init request (when the
    // handler provides it) so every tool call in this SSE session records the
    // declared origin. Defaults to 'user' when the header/req is absent.
    // requestContext(req) also reads the auth client id that bearerMiddleware
    // set on GET /sse. It is taken at GET /sse only; a bearer on a later
    // POST /messages does not change it. Absent `req`, the fallbacks below
    // apply.
    const ctx = req ? requestContext(req) : undefined;
    const requestSource = ctx
      ? ctx.requestSource
      : normalizeRequestSource(undefined);
    // Same per-session capture for client IP + User-Agent. When `req` is
    // absent (a caller that omits it) both are undefined and the analytics
    // writer stores NULL.
    const sessionClientIp = ctx?.ip;
    const sessionUserAgent = ctx?.userAgent;
    // GET /sse carries no initialize body: protocol version and client name
    // come from the initialize POSTed to /messages (recordHandshake, keyed by
    // the transport), read lazily on every call.
    const getAnalyticsContext = (): SessionAnalyticsContext => {
      const hs = handshakeFor(transportRef);
      return {
        transport: "sse",
        protocol_era: "legacy",
        protocol_version: hs?.protocolVersion ?? null,
        client_name: hs?.clientName ?? null,
        auth_client_id: ctx?.authClientId ?? null,
      };
    };
    // The handler creates the transport first, then calls createMcpServer()
    // and connect(transport). We need the sessionId late-bound so bash tools
    // can discover it via getSessionId().
    const server = createMcpServer(
      bashInstances,
      sessionStateManager,
      () => transportRef?.sessionId,
      bashTelemetry,
      workspaceManager,
      {
        onToolCall: () => {
          const sid = transportRef?.sessionId;
          if (sid) sessionHasBeenUsed[sid] = true;
        },
      },
      () => requestSource,
      () => sessionClientIp,
      () => sessionUserAgent,
      getAnalyticsContext,
    );
    // Intercept connect() so we can capture the transport reference for
    // the getSessionId closure above.
    const origConnect = server.connect.bind(server);
    server.connect = async (t) => {
      transportRef = t as SSEServerTransport;
      return origConnect(t);
    };
    return server;
  },
});

app.get("/sse", ...sseHandlers.getHandler);
app.post("/messages", ...sseHandlers.postHandler);

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

/**
 * Operator-facing projection of one index_state row, shared by /health and the
 * admin `index-stats` op so the two shapes stay in sync.
 *
 * `next_acquire` / `next_acquire_reason` answer the question that cost us a
 * silent no-op in production: will the next run for this source actually walk
 * anything? A reindex that reported success while writing zero rows was
 * indistinguishable from a real one; now the pending decision (and WHY) is
 * visible before the run rather than inferred afterwards from row counts.
 */
export function projectIndexStateForOperators(s: IndexState): {
  type: string;
  key: string;
  status: IndexStatus | undefined;
  last_indexed: Date | null | undefined;
  commit: string | null;
  error: string | null;
  next_acquire: "full" | "incremental" | null;
  next_acquire_reason: string | null;
  quarantined_items: Array<{
    id: string;
    attempts: number;
    since: string;
    error: string;
  }>;
} {
  // The source may have been removed from the config while its index_state
  // row survives; there is then no current config to compare against.
  const sourceConfig = getServerConfig().sources.find(
    (candidate) => candidate.name === s.source_key,
  );
  const decision = sourceConfig
    ? decideAcquisition(
        s.last_commit_sha,
        s.config_fingerprint,
        computeSourceConfigFingerprint(sourceConfig),
      )
    : null;
  return {
    type: s.source_type,
    key: s.source_key,
    status: s.status,
    last_indexed: s.last_indexed_at,
    commit: s.last_commit_sha?.slice(0, 8) ?? null,
    error: s.error_message ?? null,
    next_acquire: decision?.mode ?? null,
    next_acquire_reason: decision?.reason ?? null,
    // Items the orchestrator gave up holding the state token for. They are
    // NOT in the index, so listing them here is the whole point: a
    // quarantined item must never be an invisible gap. Only quarantined
    // entries are projected — an item mid-retry is already reflected by
    // `status: "error"`.
    quarantined_items: Object.entries(s.item_failures ?? {})
      .filter(([, record]) => record.quarantined)
      .map(([id, record]) => ({
        id,
        attempts: record.attempts,
        since: record.first_failed_at,
        error: record.last_error,
      })),
  };
}

export interface HealthRouteDeps {
  getIndexStats?: typeof getIndexStats;
  getWebhookDeliveryStats?: typeof getWebhookDeliveryStats;
}

export function registerHealthRoute(
  app: express.Express,
  deps: HealthRouteDeps = {},
): void {
  const _getIndexStats = deps.getIndexStats ?? getIndexStats;
  const _getWebhookDeliveryStats =
    deps.getWebhookDeliveryStats ?? getWebhookDeliveryStats;

  app.get("/health", async (_req: Request, res: Response) => {
    const uptime = Math.floor((Date.now() - startedAt.getTime()) / 1000);
    const needsDb =
      hasSearchTools() ||
      hasKnowledgeTools() ||
      hasCollectTools() ||
      hasBashSemanticSearch();

    if (!needsDb) {
      res.json({
        status: "ok",
        server: getServerConfig().server.name,
        uptime_seconds: uptime,
        started_at: startedAt.toISOString(),
        indexing: false,
        index: "not_configured",
      });
      return;
    }

    try {
      const [stats, deliveryStats] = await Promise.all([
        _getIndexStats(),
        _getWebhookDeliveryStats().catch((err) => {
          console.error(
            "[health] Failed to fetch webhook delivery stats:",
            err,
          );
          return null;
        }),
      ]);
      res.json({
        status: "ok",
        server: getServerConfig().server.name,
        uptime_seconds: uptime,
        started_at: startedAt.toISOString(),
        indexing:
          (orchestratorRef as IndexingOrchestrator | null)?.isIndexing() ??
          false,
        index: {
          total_chunks: stats.totalChunks,
          by_source: stats.bySource,
          indexed_repos: stats.indexedRepos,
          sources: stats.indexStates.map(projectIndexStateForOperators),
        },
        ...(deliveryStats ? { webhook_deliveries: deliveryStats } : {}),
      });
    } catch (err) {
      // Log the full error server-side for operators, but never surface
      // err.message in the response body: /health is unauthenticated and
      // probed by every load balancer, and errors from the DB driver can
      // contain DATABASE_URL fragments, table/schema names, and internal
      // host:port info. Keep the response body to fixed, sanitized fields.
      console.error("[health] Database unavailable:", err);
      res.status(503).json({
        status: "degraded",
        server: getServerConfig().server.name,
        uptime_seconds: uptime,
        started_at: startedAt.toISOString(),
        index: "unavailable",
      });
    }
  });
}

registerHealthRoute(app);

// ---------------------------------------------------------------------------
// llms.txt and llms-full.txt — cached, invalidated on reindex
// ---------------------------------------------------------------------------

let cachedLlmsTxt: string | null = null;
let cachedLlmsFullTxt: string | null = null;
let cachedFaqTxt: string | null = null;

app.get("/llms.txt", async (_req: Request, res: Response) => {
  try {
    if (!cachedLlmsTxt) {
      const chunks = await getAllChunksForLlms();
      cachedLlmsTxt = generateLlmsTxt(chunks, getServerConfig().server.name);
    }
    res.type("text/plain").send(cachedLlmsTxt);
  } catch (err) {
    console.error("[llms.txt] Generation failed:", err);
    res
      .status(503)
      .type("text/plain")
      .send("# Service unavailable\nIndex not ready.");
  }
});

app.get("/llms-full.txt", async (_req: Request, res: Response) => {
  try {
    if (!cachedLlmsFullTxt) {
      const chunks = await getAllChunksForLlms();
      cachedLlmsFullTxt = generateLlmsFullTxt(chunks);
    }
    res.type("text/plain").send(cachedLlmsFullTxt);
  } catch (err) {
    console.error("[llms-full.txt] Generation failed:", err);
    res
      .status(503)
      .type("text/plain")
      .send("Service unavailable — index not ready.");
  }
});

/**
 * Deps hook for the /faq.txt handler. Lets tests swap the DB + config
 * boundaries without reimplementing the handler. Mirrors the pattern used
 * by registerAnalyticsRoutes().
 */
export interface FaqRouteDeps {
  getFaqChunks?: typeof getFaqChunks;
  getServerConfig?: typeof getServerConfig;
}

/**
 * Reset the module-level /faq.txt cache. Test-only helper so suites can
 * assert the retry-on-partial-failure behaviour (second request must
 * re-enter the fetch path when the previous response was partial).
 */
export function __resetFaqCacheForTesting(): void {
  cachedFaqTxt = null;
}

/**
 * Register GET /faq.txt. Extracted so tests can mount the real handler
 * against stubbed deps; the production call site in module init passes no
 * deps and uses the imported getFaqChunks/getServerConfig.
 *
 * Partial-failure policy: if any per-source fetch throws, we serve the
 * partial result ONCE with `Cache-Control: no-store` and
 * `X-Partial-Sources: <failed names>` so operators/agents can detect the
 * gap, and we do NOT populate `cachedFaqTxt`. The next request re-enters
 * the fetch path. Previously the partial body was cached and served 200
 * OK until the next reindex invalidation — hours of silent gaps.
 */
export function registerFaqRoute(
  app: express.Express,
  deps: FaqRouteDeps = {},
): void {
  const _getFaqChunks = deps.getFaqChunks ?? getFaqChunks;
  const _getServerConfig = deps.getServerConfig ?? getServerConfig;

  app.get("/faq.txt", async (_req: Request, res: Response) => {
    try {
      if (cachedFaqTxt) {
        res.type("text/plain").send(cachedFaqTxt);
        return;
      }

      const serverCfg = _getServerConfig();
      // Find FAQ sources: sources with category === 'faq'
      const faqSources = serverCfg.sources
        .filter((s) => "category" in s && s.category === "faq")
        .map((s) => ({
          name: s.name,
          confidenceThreshold: isSlackSourceConfig(s)
            ? s.confidence_threshold
            : isDiscordSourceConfig(s)
              ? s.confidence_threshold
              : 0.7,
        }));

      if (faqSources.length === 0) {
        cachedFaqTxt = generateFaqTxt([], serverCfg.server.name, []);
        res.type("text/plain").send(cachedFaqTxt);
        return;
      }

      // Fetch FAQ chunks per source. Track which sources failed so we can
      // refuse to cache a partial result.
      const allChunks: FaqChunkResult[] = [];
      const failedSources: string[] = [];
      for (const src of faqSources) {
        try {
          const chunks = await _getFaqChunks(
            [src.name],
            src.confidenceThreshold,
          );
          allChunks.push(...chunks);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[faq.txt] Failed to fetch chunks for source "${src.name}": ${msg}`,
          );
          failedSources.push(src.name);
        }
      }

      const body = generateFaqTxt(allChunks, serverCfg.server.name, faqSources);

      if (failedSources.length > 0) {
        // Partial result — serve once, do NOT cache, surface the failure
        // via headers so downstream can alert / filter.
        res.setHeader("X-Partial-Sources", failedSources.join(","));
        res.setHeader("Cache-Control", "no-store");
        res.type("text/plain").send(body);
        return;
      }

      cachedFaqTxt = body;
      res.type("text/plain").send(cachedFaqTxt);
    } catch (err) {
      console.error("[faq.txt] Generation failed:", err);
      res
        .status(503)
        .type("text/plain")
        .send("# Service unavailable\nFAQ index not ready.");
    }
  });
}

registerFaqRoute(app);

// ---------------------------------------------------------------------------
// skill.md — dynamically generated from server config
// ---------------------------------------------------------------------------

app.get(
  "/.well-known/skills/default/skill.md",
  (_req: Request, res: Response) => {
    try {
      res.type("text/markdown").send(
        generateSkillMd(getServerConfig(), {
          modernProtocol: modernRoute !== undefined,
        }),
      );
    } catch (err) {
      console.error("[skill.md] Generation failed:", err);
      res.status(500).type("text/plain").send("Error generating skill.md");
    }
  },
);

// ---------------------------------------------------------------------------
// Analytics — /analytics (dashboard HTML) and /api/analytics/auth-mode are
// public (unauthenticated); every other /api/analytics/* route is gated by
// analyticsAuth below.
// ---------------------------------------------------------------------------

let autoGeneratedAnalyticsToken: string | null = null;

/**
 * Test-only: reset the module-level auto-generated analytics token. Tests
 * that depend on "no token yet" semantics must call this in `beforeEach`
 * because the token persists across test cases otherwise (mockReset on the
 * config hook is not enough — the token is cached here).
 */
export function __resetAnalyticsTokenForTesting(): void {
  autoGeneratedAnalyticsToken = null;
}

/**
 * R4-8 — startup-time guard for the production-analytics token.
 *
 * Previously `getAnalyticsToken()` would auto-generate a process-ephemeral
 * UUID when analytics was enabled without an explicit token. That token was
 * unique per replica, so in multi-replica deployments the dashboard could
 * authenticate against replica A and then hit replica B on the next request
 * and be rejected with 401 (replica B minted its own different UUID).
 *
 * The fix: at startup, when `analytics.enabled && nodeEnv === "production"`
 * and neither `analytics.token` nor the ANALYTICS_TOKEN env var is set, we
 * throw a clear error so operators discover the missing config BEFORE the
 * server starts serving. The existing runtime throw inside
 * `getAnalyticsToken()` remains as a defense-in-depth second check; this
 * assert just moves the discovery to process boot.
 *
 * Pure function so tests can drive every combination of
 * (nodeEnv × enabled × configuredToken × envToken) without booting the full
 * server.
 */
export function assertAnalyticsTokenConfigured(opts: {
  nodeEnv: string;
  analyticsEnabled: boolean;
  configuredToken: string | undefined;
  envToken: string | undefined;
}): void {
  if (!opts.analyticsEnabled) return;
  if (opts.nodeEnv !== "production") return;
  // Treat empty string same as undefined — `analytics.token: ""` in YAML
  // otherwise silently skips the guard.
  const hasConfigured =
    !!opts.configuredToken && opts.configuredToken.length > 0;
  const hasEnv = !!opts.envToken && opts.envToken.length > 0;
  if (hasConfigured || hasEnv) return;
  throw new Error(
    "ANALYTICS_TOKEN required in production (set analytics.token in config " +
      "or the ANALYTICS_TOKEN env var). Auto-generated tokens are " +
      "process-ephemeral and break multi-replica deployments — a dashboard " +
      "authenticated against one replica will 401 on another.",
  );
}

/**
 * Return true if the request originated from a loopback interface. Trusts
 * ONLY `req.socket.remoteAddress` (not `X-Forwarded-For` — that's client-
 * controlled and would let anyone forge "I'm localhost").
 *
 * Node's dual-stack sockets can report loopback in several forms:
 * - `127.0.0.1` (IPv4)
 * - `::1` (IPv6 loopback)
 * - `::ffff:127.0.0.1` (IPv4-mapped IPv6, common)
 * - `0:0:0:0:0:ffff:127.0.0.1` (same, unnormalized expanded form — seen in
 *   some test harnesses and older runtimes)
 *
 * Rather than hardcode every textual form, we parse the address via
 * ipaddr.js and compare against the canonical loopback ranges. Unparseable
 * addresses (empty string, "unknown", etc.) return false so a malformed
 * remote never accidentally counts as localhost.
 */
// 127.0.0.0/8 base address used by isLocalhostReq's IPv4 loopback match.
// Hoisted to a module-level constant so the per-request path doesn't re-parse
// the same literal on every call (cheap individually, but /mcp can receive
// it thousands of times/sec under load).
const LOOPBACK_IPV4_BASE = ipaddr.IPv4.parse("127.0.0.0");

function isLocalhostReq(req: Request): boolean {
  // Fail-closed when the server trusts forwarded headers. With
  // `trust_proxy=true` AND NODE_ENV=development AND a local reverse proxy
  // (Docker sidecar, ngrok, localhost tunnel, k8s sidecar), every request's
  // socket peer is 127.0.0.1 — so the dev bypass would effectively
  // unauthenticate analytics for the entire public internet. We refuse the
  // dev bypass entirely in that combo; operators who need it should drop
  // trust_proxy or bind the dev server directly without a fronting proxy.
  // A startup WARN is emitted from startServer() when both flags are set so
  // this behavior isn't silent.
  if (isTrustingProxy()) return false;
  const addr = req.socket?.remoteAddress ?? "";
  if (!addr) return false;
  try {
    let parsed = ipaddr.parse(addr);
    if (parsed.kind() === "ipv6") {
      const v6 = parsed as ipaddr.IPv6;
      if (v6.isIPv4MappedAddress()) parsed = v6.toIPv4Address();
    }
    if (parsed.kind() === "ipv4") {
      // 127.0.0.0/8 is the IPv4 loopback range.
      return (parsed as ipaddr.IPv4).match([LOOPBACK_IPV4_BASE, 8]);
    }
    // IPv6 loopback is exactly ::1.
    return (parsed as ipaddr.IPv6).toNormalizedString() === "0:0:0:0:0:0:0:1";
  } catch (err) {
    // R3 #14 — emit a warn-level log so an operator bisecting why the
    // analytics dev-bypass stopped working can see that the parse itself
    // failed. This path only fires on malformed TCP peer addresses, which
    // in practice is very rare — so warn-level isn't spammy, and it's
    // visible in production log aggregators that filter out debug. Return
    // contract is unchanged — unparseable addresses still resolve to
    // "not localhost" (fail-closed).
    console.warn(
      `[isLocalhostReq] ipaddr.parse failed for addr=${addr}: ${formatErrorForLog(err)}`,
    );
    return false;
  }
}

/**
 * Test-only export — isLocalhostReq is module-scoped because the live
 * path needs access to the module-level `trustProxy` mutable flag. Tests
 * drive it via this helper so they don't have to spoof TCP sockets.
 */
export function __isLocalhostReqForTesting(req: Request): boolean {
  return isLocalhostReq(req);
}

/**
 * Compute the auth-mode response body for `/api/analytics/auth-mode`.
 *
 * Dev bypass is advertised only when BOTH (a) NODE_ENV=development and
 * (b) the request came from a loopback interface. This means a dev server
 * bound to 0.0.0.0 won't advertise `dev: true` to LAN callers — so the
 * dashboard's client-side "skip the token prompt in dev" behaviour can't
 * accidentally expose analytics on a local network.
 *
 * Exported so tests can cover the four NODE_ENV × localhost combinations
 * in isolation without having to spoof req.socket.remoteAddress via TCP.
 */
export function getAuthMode(req: Request): { dev: boolean } {
  const config = getConfig();
  const dev = config.nodeEnv === "development" && isLocalhostReq(req);
  return { dev };
}

/**
 * Short fingerprint for logging so we can correlate sessions without
 * disclosing the full token in server logs.
 */
function tokenFingerprint(token: string): string {
  return token.slice(0, 8) + "…";
}

function getAnalyticsToken(): string | undefined {
  const analyticsCfg = getAnalyticsConfig();
  const configured = analyticsCfg?.token || process.env.ANALYTICS_TOKEN;
  if (configured) return configured;

  // Production must never auto-generate — an operator-supplied token is
  // required so the dashboard isn't accidentally exposed.
  if (analyticsCfg?.enabled && getConfig().nodeEnv === "production") {
    throw new Error(
      "ANALYTICS_TOKEN required in production (set analytics.token in config or ANALYTICS_TOKEN env var)",
    );
  }

  // Auto-generate a token when analytics is enabled but no token is configured
  if (analyticsCfg?.enabled && !autoGeneratedAnalyticsToken) {
    autoGeneratedAnalyticsToken =
      randomUUID().replace(/-/g, "") +
      randomUUID().replace(/-/g, "").slice(0, 16);
    // Log only a short fingerprint, not the full token. Operators needing
    // the full token should set ANALYTICS_TOKEN explicitly.
    console.log(
      `[analytics] No token configured — auto-generated token fingerprint=${tokenFingerprint(
        autoGeneratedAnalyticsToken,
      )} — set ANALYTICS_TOKEN env var to use a stable value`,
    );
  }
  return autoGeneratedAnalyticsToken ?? undefined;
}

/**
 * Shared bearer-token check for every privileged surface — analytics, Atlas
 * ratification, AND admin ops. All three reuse the one admin-access bearer
 * token (`ANALYTICS_TOKEN`); Atlas and admin ops intentionally reuse the same
 * configured token source without tying availability to analytics.enabled
 * (`requireAnalyticsEnabled: false`). A wrong token → 401 (RFC 7235).
 */
function bearerTokenAuth(
  req: Request,
  res: Response,
  next: express.NextFunction,
  opts: {
    logPrefix: "analytics" | "atlas" | "admin-ops";
    configReadFailureDescription: string;
    requireAnalyticsEnabled: boolean;
    disabledResponse?: { status: number; body: Record<string, string> };
    tokenDescription: string;
    invalidTokenDescription: string;
  },
): void {
  // Mirror the getAnalyticsToken() pattern: a throw from the config read
  // (e.g. corrupt YAML on hot reload, env parse failure) would otherwise
  // escape the Express middleware as an unhandled exception. Convert it to
  // a 503 so callers see a stable error shape and operators get a
  // diagnostic log line.
  let analyticsCfg: ReturnType<typeof getAnalyticsConfig>;
  let config: ReturnType<typeof getConfig>;
  try {
    analyticsCfg = getAnalyticsConfig();
    config = getConfig();
  } catch (err) {
    console.error(
      `[${opts.logPrefix}] auth misconfigured: config read failed: ${formatErrorForLog(err)}`,
    );
    res.status(503).json({
      error: "misconfigured",
      error_description: opts.configReadFailureDescription,
    });
    return;
  }

  if (opts.requireAnalyticsEnabled && !analyticsCfg?.enabled) {
    const disabled = opts.disabledResponse ?? {
      status: 404,
      body: { error: "Feature not enabled" },
    };
    res.status(disabled.status).json(disabled.body);
    return;
  }

  // Skip token check in development mode — but only from localhost. A dev
  // server bound to 0.0.0.0 must not become an unauthenticated analytics
  // endpoint for anyone on the LAN.
  if (config.nodeEnv === "development" && isLocalhostReq(req)) {
    next();
    return;
  }

  let token: string | undefined;
  try {
    token = getAnalyticsToken();
  } catch (err) {
    console.error(
      `[${opts.logPrefix}] auth misconfigured: ${formatErrorForLog(err)}`,
    );
    res.status(503).json({
      error: "misconfigured",
      error_description: opts.tokenDescription,
    });
    return;
  }

  if (!token) {
    // Should not happen — getAnalyticsToken auto-generates or throws.
    // Fail closed rather than silently bypassing auth.
    console.error(`[${opts.logPrefix}] auth misconfigured: no token available`);
    res.status(503).json({
      error: "misconfigured",
      error_description: opts.tokenDescription,
    });
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    // Match the 503 branch's envelope shape ({error, error_description})
    // so every failure surface speaks one format.
    res.status(401).json({
      error: "unauthorized",
      error_description:
        "Missing or invalid Authorization header. Use: Bearer <token>",
    });
    return;
  }

  const provided = authHeader.slice(7);
  const providedBuf = Buffer.from(provided, "utf8");
  const tokenBuf = Buffer.from(token, "utf8");
  // R4-18 — dedicated early return on length mismatch BEFORE calling
  // timingSafeEqual. crypto.timingSafeEqual REQUIRES same-length buffers;
  // passing different lengths throws ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH
  // which would escape as an unhandled 500. The previous shape fused the
  // check into `len !== len || !timingSafeEqual(...)` — correct today
  // because || short-circuits, but a future refactor swapping operator
  // precedence or reordering the operands would crash at the call. The
  // early return is both self-documenting and robust to refactor errors.
  //
  // Separating the checks does NOT leak a timing oracle on token length:
  // the correct token length is already observable via the error body
  // shape and the call latency to any non-constant-time string op in
  // JavaScript. The value of timingSafeEqual is protecting the BYTES of
  // the secret once the lengths match, which this structure preserves.
  if (providedBuf.length !== tokenBuf.length) {
    res.status(401).json({
      error: "unauthorized",
      error_description: opts.invalidTokenDescription,
    });
    return;
  }
  if (!timingSafeEqual(providedBuf, tokenBuf)) {
    res.status(401).json({
      error: "unauthorized",
      error_description: opts.invalidTokenDescription,
    });
    return;
  }

  next();
}

/**
 * Analytics auth middleware — exported so tests can import and exercise the
 * real code instead of reimplementing the logic in test doubles.
 */
export function analyticsAuth(
  req: Request,
  res: Response,
  next: express.NextFunction,
): void {
  // Message is conditional on nodeEnv so non-prod operators don't get a
  // misleading "requires ANALYTICS_TOKEN in production" hint when the root
  // cause is something else (e.g. a downstream config-read failure). The
  // production copy still surfaces the concrete remediation step.
  const prodTokenMsg =
    "Analytics requires ANALYTICS_TOKEN in production (env var or analytics.token in config).";
  const nonProdTokenMsg =
    "Analytics token unavailable — check analytics config / logs.";
  let tokenDescription: string;
  try {
    tokenDescription =
      getConfig().nodeEnv === "production" ? prodTokenMsg : nonProdTokenMsg;
  } catch (err) {
    console.error(
      `[analytics] auth misconfigured: config read failed: ${formatErrorForLog(err)}`,
    );
    res.status(503).json({
      error: "misconfigured",
      error_description: "Analytics config read failed",
    });
    return;
  }

  bearerTokenAuth(req, res, next, {
    logPrefix: "analytics",
    configReadFailureDescription: "Analytics config read failed",
    requireAnalyticsEnabled: true,
    disabledResponse: {
      status: 404,
      body: { error: "Analytics not enabled" },
    },
    tokenDescription,
    invalidTokenDescription: "Invalid analytics token",
  });
}

function atlasRatificationAuth(
  req: Request,
  res: Response,
  next: express.NextFunction,
): void {
  const prodTokenMsg =
    "Atlas ratification requires ANALYTICS_TOKEN in production (env var or analytics.token in config).";
  const nonProdTokenMsg =
    "Atlas ratification token unavailable — check analytics token config / logs.";
  let tokenDescription: string;
  try {
    tokenDescription =
      getConfig().nodeEnv === "production" ? prodTokenMsg : nonProdTokenMsg;
  } catch (err) {
    console.error(
      `[atlas] auth misconfigured: config read failed: ${formatErrorForLog(err)}`,
    );
    res.status(503).json({
      error: "misconfigured",
      error_description: "Atlas ratification config read failed",
    });
    return;
  }

  bearerTokenAuth(req, res, next, {
    logPrefix: "atlas",
    configReadFailureDescription: "Atlas ratification config read failed",
    requireAnalyticsEnabled: false,
    tokenDescription,
    invalidTokenDescription: "Invalid atlas ratification token",
  });
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Result of parsing analytics filter query params.
 *
 * When `ok` is `false`, the caller should respond with
 * `res.status(status).json(body)` — `body` carries
 * `{ error, error_description }`. When `ok` is `true`, `filter` is safe to
 * pass to the DB layer.
 */
export type AnalyticsFilterParseResult =
  | { ok: true; filter: AnalyticsFilter }
  | {
      ok: false;
      status: 400;
      body: { error: string; error_description: string };
    };

export function parseAnalyticsFilter(req: Request): AnalyticsFilterParseResult {
  const filter: AnalyticsFilter = {};

  // Defense-in-depth: Express parses `?from=a&from=b` as an array, and
  // nested-object parsers can yield objects. Reject any non-string shape
  // for every filter name up front so downstream casts (and the positive-
  // int parser for days/limit) can assume string-or-undefined. The list
  // includes `days` and `limit` even though parsePositiveIntParam has its
  // own array guard — rejecting here returns a consistent 400 envelope
  // (`{ error: "invalid_request", error_description: "..." }`) regardless
  // of which endpoint the request hit.
  const rejectArray = (
    name: string,
  ): AnalyticsFilterParseResult | undefined => {
    const v = req.query[name];
    if (v !== undefined && typeof v !== "string") {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: `${name} must be a single string value`,
        },
      };
    }
    return undefined;
  };
  for (const name of [
    "from",
    "to",
    "tool_type",
    "source",
    "request_source",
    "days",
    "limit",
  ]) {
    const err = rejectArray(name);
    if (err) return err;
  }

  // After the array rejection above, these are narrowed to string | undefined.
  // Use a typeof check (not `as string` casts) so future changes to rejectArray
  // surface as real type errors instead of silently hiding a bad narrowing.
  // Reject empty strings with 400: an empty filter value is almost certainly
  // a client bug (e.g. `?tool_type=` from a blank select) and would otherwise
  // pass through to LIKE as an unbounded wildcard match. Returning 400 makes
  // the bug visible rather than silently dropping the param.
  if (typeof req.query.tool_type === "string") {
    if (req.query.tool_type.length === 0) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "tool_type must be a non-empty string",
        },
      };
    }
    filter.tool_type = req.query.tool_type;
  }
  if (typeof req.query.source === "string") {
    if (req.query.source.length === 0) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "source must be a non-empty string",
        },
      };
    }
    filter.source = req.query.source;
  }

  // request_source selects the analytics audience. Omitting it keeps the
  // default (real users only — see AnalyticsFilter). Accepted values are the
  // canonical origins plus the literal "all" for the unfiltered view. An
  // unrecognized value is a client bug; reject with 400 rather than silently
  // falling back so a typo doesn't quietly skew which audience the dashboard
  // shows.
  if (typeof req.query.request_source === "string") {
    const allowed = [...REQUEST_SOURCE_VALUES, "all"];
    if (!allowed.includes(req.query.request_source)) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: `request_source must be one of ${allowed.join(", ")}`,
        },
      };
    }
    filter.request_source = req.query.request_source as RequestSource | "all";
  }

  const fromRaw =
    typeof req.query.from === "string" ? req.query.from : undefined;
  const toRaw = typeof req.query.to === "string" ? req.query.to : undefined;

  // Both or neither — half-specified ranges are a client bug.
  if ((fromRaw && !toRaw) || (!fromRaw && toRaw)) {
    return {
      ok: false,
      status: 400,
      body: {
        error: "invalid_request",
        error_description: "from/to must be provided together",
      },
    };
  }

  if (fromRaw && toRaw) {
    if (!ISO_DATE_RE.test(fromRaw) || !ISO_DATE_RE.test(toRaw)) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "from/to must be YYYY-MM-DD",
        },
      };
    }
    // Parse as UTC start-of-day / end-of-day so the inclusive range
    // covers both endpoints regardless of client time zone.
    const from = new Date(fromRaw + "T00:00:00.000Z");
    const to = new Date(toRaw + "T23:59:59.999Z");
    // The regex only checks shape — it accepts calendar-nonsense like
    // 2025-13-01 or 2025-04-00 which `new Date()` turns into Invalid Date.
    // Calling `.toISOString()` on an Invalid Date throws RangeError and
    // escapes this parser as a 500. Guard before the roundtrip check so
    // both "invalid month/day" and "silent rollover" (Feb 30 -> Mar 2)
    // return a clean 400.
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "from/to must be a valid calendar date",
        },
      };
    }
    // Reject calendar-invalid dates (e.g. 2026-02-30 which `new Date()`
    // silently rolls forward to March 2). Re-serialize the parsed Date back
    // to YYYY-MM-DD in UTC and require it to match the original input.
    const fromRoundtrip = from.toISOString().slice(0, 10);
    const toRoundtrip = to.toISOString().slice(0, 10);
    if (fromRoundtrip !== fromRaw || toRoundtrip !== toRaw) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "from/to must be a valid calendar date",
        },
      };
    }
    // Reject ranges where from > to — clients should swap before sending.
    if (from.getTime() > to.getTime()) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "from must be <= to",
        },
      };
    }
    // Cap the range width. Without this, a client could send
    // from=1970-01-01&to=9999-12-31 and the DB would scan every row. Use
    // the same upper bound as the rolling `days` preset so both code paths
    // agree on "how much history is addressable".
    const rangeDays = Math.ceil(
      (to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000),
    );
    if (rangeDays > MAX_DAYS) {
      return {
        ok: false,
        status: 400,
        body: {
          error: "invalid_request",
          error_description: `from/to range must be <= ${MAX_DAYS} days`,
        },
      };
    }
    filter.from = from;
    filter.to = to;
  }

  return { ok: true, filter };
}

/**
 * Parse a query parameter as a positive integer. Returns the default when the
 * value is absent. On invalid input, returns `{ error: string }` where
 * `error` is a human-readable phrase (e.g. "must be > 0"). The wrapper
 * functions `parseDaysOrError` / `parseLimitOrError` embed this string into
 * the `error_description` field of the 400 envelope (not a top-level
 * `error` field — that slot carries the machine-readable "invalid_request"
 * code).
 */
export function parsePositiveIntParam(
  raw: unknown,
  defaultValue: number,
  max: number,
): number | { error: string } {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  if (typeof raw !== "string") return { error: "must be a string" };
  // R4-10: STRICT /^\d+$/ guard BEFORE Number.parseInt. Without this, inputs
  // like "1.5", "1e3", " 123", and "123abc" would be silently coerced by
  // parseInt's permissive grammar (truncating at the first non-digit / after
  // implicit trim) and the function would return a plausible-looking
  // positive integer for gibberish input. See the dedicated test cases.
  if (!/^\d+$/.test(raw)) return { error: "must be a positive integer" };
  const n = Number.parseInt(raw, 10);
  if (n <= 0) return { error: "must be > 0" };
  if (n > max) return { error: `must be <= ${max}` };
  return n;
}

// Upper bound for the `days` query parameter. Kept above the all-time
// sentinel so the UI's "All time" preset (which sends days=ALL_TIME_DAYS —
// the canonical value, 99999, lives in db/analytics.ts and is mirrored by
// docs/analytics.html ALL_TIME_DAYS) is admitted, not rejected. A request at
// or above ALL_TIME_DAYS is treated by the DB layer as "no lower time bound"
// (see buildDateWindow), so the totals span every row. If you lower MAX_DAYS,
// keep it strictly above ALL_TIME_DAYS (99999) or the "All time" preset will
// 400.
//
// Exported so tests can reference the constant directly instead of
// hardcoding the numeric literal (keeps one source of truth).
export const MAX_DAYS = 100000;
const MAX_LIMIT = 200;

/**
 * Result envelope matching {@link AnalyticsFilterParseResult} so day/limit
 * parse errors emit the same `{error, error_description}` body shape as
 * from/to validation. Callers check `ok` and forward `status`/`body` on
 * failure, keeping the error surface uniform across all parsers.
 */
type NumberParseResult =
  | { ok: true; value: number }
  | {
      ok: false;
      status: 400;
      body: { error: string; error_description: string };
    };

function parseDaysOrError(req: Request): NumberParseResult {
  const result = parsePositiveIntParam(req.query.days, 7, MAX_DAYS);
  if (typeof result === "object") {
    return {
      ok: false,
      status: 400,
      body: {
        error: "invalid_request",
        error_description: `days ${result.error}`,
      },
    };
  }
  return { ok: true, value: result };
}

type SharedClientIdsParseResult =
  | { ok: true; value: string[] }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Parse `?shared_client_ids=a,b` for the summary endpoint: a list of OAuth
 * client ids that many users share, separated by commas or newlines (LF or
 * CRLF), the same way the weekly report script parses its SHARED_CLIENT_IDS
 * secret. Entries are trimmed, empty entries are dropped and duplicates are
 * removed. Absent gives `[]`. An array value, more than
 * {@link SHARED_CLIENT_IDS_MAX} ids, or an id longer than
 * {@link AUTH_CLIENT_ID_MAX_LEN} gives a 400.
 */
export function parseSharedClientIds(req: Request): SharedClientIdsParseResult {
  const raw = req.query.shared_client_ids;
  const bad = (description: string): SharedClientIdsParseResult => ({
    ok: false,
    status: 400,
    body: { error: "invalid_request", error_description: description },
  });
  if (raw === undefined) return { ok: true, value: [] };
  if (typeof raw !== "string") {
    return bad("shared_client_ids must be a single string value");
  }
  const ids = [
    ...new Set(
      raw
        .split(/[,\r\n]/)
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
  if (ids.length > SHARED_CLIENT_IDS_MAX) {
    return bad(
      `shared_client_ids lists more than ${SHARED_CLIENT_IDS_MAX} ids`,
    );
  }
  if (ids.some((id) => [...id].length > AUTH_CLIENT_ID_MAX_LEN)) {
    return bad(
      `shared_client_ids has an id longer than ${AUTH_CLIENT_ID_MAX_LEN} characters`,
    );
  }
  return { ok: true, value: ids };
}

function parseLimitOrError(req: Request): NumberParseResult {
  const result = parsePositiveIntParam(req.query.limit, 50, MAX_LIMIT);
  if (typeof result === "object") {
    return {
      ok: false,
      status: 400,
      body: {
        error: "invalid_request",
        error_description: `limit ${result.error}`,
      },
    };
  }
  return { ok: true, value: result };
}

/**
 * Dependency hooks so tests can mount the real analytics routes without
 * needing a full DB. Defaults resolve to the production implementations.
 */
export interface AnalyticsRouteDeps {
  getAnalyticsSummary?: typeof getAnalyticsSummary;
  getTopQueries?: typeof getTopQueries;
  getEmptyQueries?: typeof getEmptyQueries;
  getBlockedQueries?: typeof getBlockedQueries;
  getRelayExclusions?: typeof getRelayExclusions;
  getToolCounts?: typeof getToolCounts;
  getToolBreakdown?: typeof getToolBreakdown;
  analyticsHtmlPath?: string;
}

/**
 * Register the public analytics routes on an Express app. Split out so tests
 * can mount the real handlers against a test DB (via `deps`) instead of
 * reimplementing the logic in a test double.
 */
export function registerAnalyticsRoutes(
  app: express.Express,
  deps: AnalyticsRouteDeps = {},
): void {
  const _getAnalyticsSummary = deps.getAnalyticsSummary ?? getAnalyticsSummary;
  const _getTopQueries = deps.getTopQueries ?? getTopQueries;
  const _getEmptyQueries = deps.getEmptyQueries ?? getEmptyQueries;
  const _getBlockedQueries = deps.getBlockedQueries ?? getBlockedQueries;
  const _getRelayExclusions = deps.getRelayExclusions ?? getRelayExclusions;
  const _getToolCounts = deps.getToolCounts ?? getToolCounts;
  const _getToolBreakdown = deps.getToolBreakdown ?? getToolBreakdown;
  const _analyticsHtmlPath =
    deps.analyticsHtmlPath ?? path.resolve(__dirname, "../docs/analytics.html");

  app.get(
    "/api/analytics/summary",
    analyticsAuth,
    async (req: Request, res: Response) => {
      // Parse outside the try/catch so the 500 error log below can read
      // `parsed.filter` and `daysParsed.value` for request-context logging.
      // Parsers don't throw — they return ok/error envelopes — so this keeps
      // the 500 branch reserved for DB-layer failures while still surfacing
      // exactly which filter/window blew up.
      const parsed = parseAnalyticsFilter(req);
      if (!parsed.ok) {
        res.status(parsed.status).json(parsed.body);
        return;
      }
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      const sharedParsed = parseSharedClientIds(req);
      if (!sharedParsed.ok) {
        res.status(sharedParsed.status).json(sharedParsed.body);
        return;
      }
      try {
        const summary = await _getAnalyticsSummary(
          parsed.filter,
          daysParsed.value,
          { sharedClientIds: sharedParsed.value },
        );
        res.json(summary);
      } catch (err) {
        console.error(
          "[analytics] Summary query failed (filter=%s days=%s ip=%s):",
          JSON.stringify(parsed.filter),
          daysParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch analytics summary" });
      }
    },
  );

  app.get(
    "/api/analytics/queries",
    analyticsAuth,
    async (req: Request, res: Response) => {
      const parsed = parseAnalyticsFilter(req);
      if (!parsed.ok) {
        res.status(parsed.status).json(parsed.body);
        return;
      }
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      const limitParsed = parseLimitOrError(req);
      if (!limitParsed.ok) {
        res.status(limitParsed.status).json(limitParsed.body);
        return;
      }
      try {
        const queries = await _getTopQueries(
          daysParsed.value,
          limitParsed.value,
          parsed.filter,
        );
        res.json(queries);
      } catch (err) {
        console.error(
          "[analytics] Top queries failed (filter=%s days=%s limit=%s ip=%s):",
          JSON.stringify(parsed.filter),
          daysParsed.value,
          limitParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch top queries" });
      }
    },
  );

  app.get(
    "/api/analytics/empty-queries",
    analyticsAuth,
    async (req: Request, res: Response) => {
      const parsed = parseAnalyticsFilter(req);
      if (!parsed.ok) {
        res.status(parsed.status).json(parsed.body);
        return;
      }
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      const limitParsed = parseLimitOrError(req);
      if (!limitParsed.ok) {
        res.status(limitParsed.status).json(limitParsed.body);
        return;
      }
      try {
        const queries = await _getEmptyQueries(
          daysParsed.value,
          limitParsed.value,
          parsed.filter,
        );
        res.json(queries);
      } catch (err) {
        console.error(
          "[analytics] Empty queries failed (filter=%s days=%s limit=%s ip=%s):",
          JSON.stringify(parsed.filter),
          daysParsed.value,
          limitParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch empty queries" });
      }
    },
  );

  app.get(
    "/api/analytics/blocked-queries",
    analyticsAuth,
    async (req: Request, res: Response) => {
      // Blocked-queries panel has no filter wiring: it surfaces rows the
      // abuse blocklist short-circuited BEFORE retrieval, so tool/source/
      // request-source filters carry no meaning here (the row never reached
      // the layer those filters describe). We still parse `days` so the
      // window matches the rest of the dashboard.
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      try {
        const groups = await _getBlockedQueries(daysParsed.value);
        res.json(groups);
      } catch (err) {
        console.error(
          "[analytics] Blocked queries failed (days=%s ip=%s):",
          daysParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch blocked queries" });
      }
    },
  );

  // What the machine-relay exclusion removed from every other panel in this
  // window, one row per rule. The exclusion is deliberately enumerable: a
  // silently filtered category is how relayed SEO spam reached the published
  // reports unnoticed in the first place. Counts only — the excluded TEXT
  // stays reachable on demand via `?request_source=relay` on the sibling
  // endpoints, so it is never rendered into a panel or a report by default.
  app.get(
    "/api/analytics/relay-exclusions",
    analyticsAuth,
    async (req: Request, res: Response) => {
      const parsed = parseAnalyticsFilter(req);
      if (!parsed.ok) {
        res.status(parsed.status).json(parsed.body);
        return;
      }
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      try {
        const rows = await _getRelayExclusions(daysParsed.value, parsed.filter);
        res.json(rows);
      } catch (err) {
        console.error(
          "[analytics] Relay exclusions failed (days=%s ip=%s):",
          daysParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch relay exclusions" });
      }
    },
  );

  app.get(
    "/api/analytics/tool-counts",
    analyticsAuth,
    async (req: Request, res: Response) => {
      const parsed = parseAnalyticsFilter(req);
      if (!parsed.ok) {
        res.status(parsed.status).json(parsed.body);
        return;
      }
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      try {
        const counts = await _getToolCounts(daysParsed.value, parsed.filter);
        res.json(counts);
      } catch (err) {
        console.error(
          "[analytics] Tool counts failed (filter=%s days=%s ip=%s):",
          JSON.stringify(parsed.filter),
          daysParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch tool counts" });
      }
    },
  );

  // Full tool_name breakdown (un-collapsed counterpart to tool-counts, which
  // only exposes the first-hyphen prefix). Powers the weekly search report's
  // per-search-tool and explore-command breakdowns. Same filter/window parsing
  // as the sibling tool-counts endpoint.
  app.get(
    "/api/analytics/tool-breakdown",
    analyticsAuth,
    async (req: Request, res: Response) => {
      const parsed = parseAnalyticsFilter(req);
      if (!parsed.ok) {
        res.status(parsed.status).json(parsed.body);
        return;
      }
      const daysParsed = parseDaysOrError(req);
      if (!daysParsed.ok) {
        res.status(daysParsed.status).json(daysParsed.body);
        return;
      }
      try {
        const breakdown = await _getToolBreakdown(
          daysParsed.value,
          parsed.filter,
        );
        res.json(breakdown);
      } catch (err) {
        console.error(
          "[analytics] Tool breakdown failed (filter=%s days=%s ip=%s):",
          JSON.stringify(parsed.filter),
          daysParsed.value,
          clientIp(req, trustProxy),
          err,
        );
        res.status(500).json({ error: "Failed to fetch tool breakdown" });
      }
    },
  );

  app.get("/api/analytics/auth-mode", (req: Request, res: Response) => {
    res.json(getAuthMode(req));
  });

  app.get("/analytics", (_req: Request, res: Response) => {
    if (!getAnalyticsConfig()?.enabled) {
      res.status(404).json({ error: "Analytics not enabled" });
      return;
    }
    // `dotfiles: "allow"` is required so the file serves from paths that
    // contain a dot-prefixed segment (e.g. git worktrees under `.claude/`).
    // Without it, Express's `send` returns 404 for any path with a dotfile
    // component, regardless of whether the file itself exists.
    //
    // The error callback turns a missing file (ENOENT — can happen if the
    // package was installed without docs/analytics.html) into a clean 404
    // JSON response instead of letting Express's default handler hang / 500.
    res.sendFile(_analyticsHtmlPath, { dotfiles: "allow" }, (err) => {
      if (!err) return;
      if (res.headersSent) {
        // The response already started streaming; we can't change status
        // or body. Log so a mid-stream failure is visible rather than
        // silently dropped.
        console.error(
          `[analytics] sendFile failed mid-stream path=${_analyticsHtmlPath}:`,
          err,
        );
        return;
      }
      // Type-guarded access to Node's errno code — sendFile can reject with
      // errors that don't carry one, so check before using.
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as NodeJS.ErrnoException).code
          : undefined;
      if (code === "ENOENT") {
        console.warn(
          `[analytics] dashboard HTML missing at ${_analyticsHtmlPath} — serving 404`,
        );
        res.status(404).json({ error: "analytics dashboard not available" });
        return;
      }
      // R3 #8 — emit a correlation ID in BOTH the server log and the
      // response body. Operators who get a user report can grep logs for
      // the ID the user saw and jump straight to the failing stack
      // without cross-referencing timestamps. Using short randomUUID
      // slices keeps the ID operator-readable while still collision-safe
      // at our failure-log volumes.
      const correlationId = randomUUID().replace(/-/g, "").slice(0, 12);
      console.error(
        `[analytics] sendFile failed path=${_analyticsHtmlPath} cid=${correlationId}:`,
        err,
      );
      // Emit snake_case `correlation_id` in the response body to match the
      // convention analyticsAuth already uses for OAuth-style
      // `error_description` (RFC 6749 snake_case). Internal variable stays
      // camelCase per JS convention; only the wire format standardizes.
      res.status(500).json({
        error: "analytics dashboard unavailable",
        correlation_id: correlationId,
      });
    });
  });
}

// R4-19: single surface — `registerAnalyticsRoutes` is the canonical way to
// mount the analytics routes. Production wires it up inside startServer()
// before app.listen(); tests that want the real handlers call it on their
// own app. Do NOT add a module-load-time side-effect call here: that created
// a second surface that (a) confused readers about which was canonical and
// (b) coupled mere module import (e.g. an unrelated re-export in a test
// fixture) to mutating the module-level app.

function atlasActor(req: Request): string {
  const header = req.header("X-Atlas-Actor");
  return header?.trim() || "atlas-admin";
}

function atlasCanonicalKeyFromBody(req: Request): string {
  const value = req.body?.canonicalKey;
  return typeof value === "string" ? value.trim() : "";
}

function handleAtlasRatificationError(
  res: Response,
  action: "approve" | "reject",
  err: unknown,
): void {
  const message = err instanceof Error ? err.message : String(err);
  if (
    err instanceof AtlasSeedNotPendingError ||
    (err as { code?: string })?.code === "ATLAS_SEED_NOT_PENDING"
  ) {
    res.status(409).json({
      // LOCKSTEP: this template MUST stay byte-identical to the client-side
      // detection in AtlasHttpClient (src/atlas/client.ts), which substring-
      // matches the 409 body for `atlas_candidate_not_${action}able` to
      // swallow the idempotent not-pending case. For action="approve" it
      // yields "atlas_candidate_not_approveable" — "approveable" (sic), not
      // dictionary "approvable" — but both sides derive it mechanically from
      // `${action}able`, so the wire is consistent. Do NOT "fix" the spelling
      // on one side only: change both in lockstep or not at all, or the
      // client stops recognizing not-pending 409s and throws instead of
      // no-opping.
      error: `atlas_candidate_not_${action}able`,
      error_description: message,
    });
    return;
  }
  console.error(`[atlas] Failed to ${action} seed candidate:`, err);
  res.status(500).json({ error: `Failed to ${action} atlas candidate` });
}

async function approveAtlasCandidate(
  canonicalKey: string,
  req: Request,
  res: Response,
): Promise<void> {
  if (!canonicalKey) {
    res.status(400).json({
      error: "atlas_candidate_key_required",
      error_description: "canonicalKey is required",
    });
    return;
  }

  // The DB write and the reindex enqueue are split into two phases on purpose.
  // Only DB-write failures (and pre-write validation) flow through
  // handleAtlasRatificationError → 409/500. Once the approval is durably
  // persisted, a reindex-enqueue hiccup must NEVER report the committed
  // approval as a failure — otherwise the reviewer retries, hits
  // AtlasSeedNotPendingError (already approved), and gets a confusing 409.
  let candidate: AtlasSeedEntry;
  try {
    candidate = await approveAtlasSeedEntry(canonicalKey, atlasActor(req));
  } catch (err) {
    handleAtlasRatificationError(res, "approve", err);
    return;
  }

  // Phase 2: best-effort reindex enqueue, AFTER the approval is committed.
  let reindexQueued = false;
  if (orchestratorRef) {
    try {
      // This synchronous try/catch only traps errors because
      // queueSourceReindex is synchronous (returns void; the real impl
      // swallows its own async drain rejection). If it were ever made
      // async/Promise-returning, this would need `await` inside the try or
      // the rejection would escape unhandled.
      orchestratorRef.queueSourceReindex(candidate.sourceName);
      reindexQueued = true;
    } catch (err) {
      // Approval is already durable; a queue failure must NOT 500. Mirror the
      // no-orchestrator branch's contract: 200 + reindexQueued:false, with a
      // loud log so the missed reindex is greppable and actionable.
      console.error(
        `[atlas] Approved candidate "${canonicalKey}" (source "${candidate.sourceName}"): ` +
          `approval persisted but reindex enqueue FAILED — approved content will NOT be ` +
          `indexed until a reindex runs for source "${candidate.sourceName}".`,
        err,
      );
    }
  } else {
    // The ratification routes mount unconditionally, but orchestratorRef is
    // only wired when search/knowledge tools are enabled. With Atlas sources
    // but no such tools, approval persists yet nothing drives a reindex — so
    // make the gap loud and actionable rather than silently returning 200.
    console.error(
      `[atlas] Approved candidate "${canonicalKey}" (source "${candidate.sourceName}"): ` +
        `approval persisted but reindex NOT queued — no indexing orchestrator is wired ` +
        `(search/knowledge tools disabled). Approved content will NOT be indexed until a ` +
        `reindex runs for source "${candidate.sourceName}".`,
    );
  }
  res.json({ candidate, reindexQueued });
}

async function rejectAtlasCandidate(
  canonicalKey: string,
  req: Request,
  res: Response,
): Promise<void> {
  if (!canonicalKey) {
    res.status(400).json({
      error: "atlas_candidate_key_required",
      error_description: "canonicalKey is required",
    });
    return;
  }

  const reason =
    typeof req.body?.reason === "string" && req.body.reason.trim()
      ? req.body.reason.trim()
      : "rejected by reviewer";
  try {
    const candidate = await rejectAtlasSeedEntry(
      canonicalKey,
      atlasActor(req),
      reason,
    );
    res.json({ candidate });
  } catch (err) {
    handleAtlasRatificationError(res, "reject", err);
  }
}

export function registerAtlasRatificationRoutes(app: express.Express): void {
  app.get(
    "/api/atlas/candidates",
    atlasRatificationAuth,
    async (req: Request, res: Response) => {
      const sourceName =
        typeof req.query.source === "string" && req.query.source.trim()
          ? req.query.source.trim()
          : undefined;
      try {
        const candidates = await listPendingAtlasSeedCandidates({ sourceName });
        res.json({ candidates });
      } catch (err) {
        console.error("[atlas] Failed to list seed candidates:", err);
        res.status(500).json({ error: "Failed to list atlas candidates" });
      }
    },
  );

  app.post(
    "/api/atlas/candidates/approve",
    atlasRatificationAuth,
    async (req: Request, res: Response) => {
      await approveAtlasCandidate(atlasCanonicalKeyFromBody(req), req, res);
    },
  );

  app.post(
    "/api/atlas/candidates/reject",
    atlasRatificationAuth,
    async (req: Request, res: Response) => {
      await rejectAtlasCandidate(atlasCanonicalKeyFromBody(req), req, res);
    },
  );

  // GET /api/search — the live lexical RAG-corpus probe. This is the route
  // AtlasHttpClient.search drives for the harvest's rag-dedup gate
  // (src/atlas/rag-dedup.ts): tsvector keyword search over the indexed
  // `chunks` table (textSearchChunks — no embedding call, no OpenAI env), so
  // it is available wherever the ratification routes are. Same bearer as the
  // other atlas surfaces; the response is `{ hits: [...] }` with the
  // SearchHit field names the client contract expects (src/atlas/client.ts)
  // — the client fail-louds on a 200 without a `hits` array, so an empty
  // result MUST still carry `hits: []`.
  app.get(
    "/api/search",
    atlasRatificationAuth,
    async (req: Request, res: Response) => {
      // Express parses `?text=a&text=b` as an array (and extended parsers can
      // yield objects). Reject any non-string shape up front with the same
      // envelope the analytics filter parser's rejectArray emits, so the
      // typeof narrowings below can assume string-or-undefined instead of
      // silently dropping a duplicated `source` filter. (`limit` is already
      // covered: parsePositiveIntParam rejects non-strings.)
      for (const name of ["text", "source"] as const) {
        const v = req.query[name];
        if (v !== undefined && typeof v !== "string") {
          res.status(400).json({
            error: "invalid_request",
            error_description: `${name} must be a single string value`,
          });
          return;
        }
      }

      const text =
        typeof req.query.text === "string" ? req.query.text.trim() : "";
      if (!text) {
        res.status(400).json({
          error: "atlas_search_text_required",
          error_description: "text is required",
        });
        return;
      }

      const limit = parseLimitOrError(req);
      if (!limit.ok) {
        res.status(limit.status).json(limit.body);
        return;
      }

      // Optional source filter — empty/whitespace counts as ABSENT (the
      // module's empty-is-absent rule, same as the candidates list above).
      // An unknown/unconfigured source returns 200 `hits: []`, never 400 —
      // deliberate atlas READ-path convention (same as the candidates list;
      // textSearchChunks cannot tell unknown-source from zero-chunks, and
      // chunks can outlive config entries). 400-on-unknown-source applies to
      // write/enqueue ops only (adminReindexOp).
      const sourceName =
        typeof req.query.source === "string" && req.query.source.trim()
          ? req.query.source.trim()
          : undefined;

      try {
        const rows = await textSearchChunks(text, limit.value, sourceName);
        res.json({
          hits: rows.map((r) => ({
            id: r.id,
            content: r.content,
            sourceUrl: r.source_url,
            title: r.title,
            sourceName: r.source_name,
            score: r.similarity,
          })),
        });
      } catch (err) {
        console.error("[atlas] Search probe failed:", err);
        res.status(500).json({ error: "Failed to search atlas corpus" });
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Admin ops control surface — POST /admin/:op (+ index-stats read op)
//
// A remotely-triggerable, authenticated control plane for operational tasks
// that previously required DB surgery + a redeploy (e.g. forcing a reindex).
// Deliberately built as an OPERATION REGISTRY rather than a set of one-off
// routes so that future ops are a single registration line.
//
// ----------------------------------------------------------------------
// HOW TO REGISTER A NEW OP
// ----------------------------------------------------------------------
// 1. Pick a kebab-case op name (it becomes the URL segment: POST /admin/<op>).
// 2. Add one entry to `buildAdminOpRegistry()` below:
//
//      "config-reload": async (_req, _body) => {
//        reloadServerConfig();              // call the existing impl
//        return { status: 200, body: { reloaded: true } };
//      },
//
// 3. Return an `AdminOpResult` — `{ status, body }`. Validate inputs inside
//    the handler and return `{ status: 400, body: { error, ... } }` on bad
//    input; the dispatcher turns any thrown error into a 500.
// 4. Reuse EXISTING logic (orchestrator methods, DB queries, config helpers)
//    — do not duplicate it here. The registry is plumbing, not business logic.
//
// Documented extension points (intentionally NOT implemented yet — register
// them here when the need is real, following the recipe above):
//   - `config-reload`           — hot-reload server/source config from disk.
//   - `setting-set`             — flip a runtime setting (e.g. search_mode).
//   - `reembed`                 — re-embed existing chunks without re-crawl.
//   - `atlas-cache-invalidate`  — drop the Atlas page cache.
//   - `smoke`                   — run a self-check / readiness probe.
//
// Auth: the shared admin-access bearer token (`ANALYTICS_TOKEN`) — the SAME
// credential that gates analytics and Atlas ratification. One "admin access"
// secret governs all three privileged surfaces; no separate admin token is
// provisioned. FAIL-CLOSED: when no token is configured the routes return 503
// (misconfigured); 401 on a missing/invalid token. Decoupled from
// analytics.enabled, and honors the same dev-localhost bypass as the other
// privileged surfaces (production is unaffected under trust_proxy).
// ---------------------------------------------------------------------------

/**
 * Uniform result shape every admin op returns. The dispatcher writes
 * `res.status(status).json(body)`. Keep ops side-effecting + returning this
 * envelope rather than touching `res` directly, so the dispatcher owns the
 * single response-writing path (and its error handling).
 */
export interface AdminOpResult {
  status: number;
  body: unknown;
}

/** A registered admin op: validates `body`, performs the action, returns a result. */
export type AdminOp = (req: Request, body: unknown) => Promise<AdminOpResult>;

/**
 * Injectable boundaries for the admin ops routes so tests can exercise the
 * real handlers without a live DB. Mirrors the `deps` pattern used by
 * registerAnalyticsRoutes / registerHealthRoute.
 */
export interface AdminOpsRouteDeps {
  getIndexStats?: typeof getIndexStats;
}

/**
 * Bearer auth for the admin ops surface. Reuses the shared admin-access
 * bearer token (`ANALYTICS_TOKEN`) via `bearerTokenAuth`, mirroring
 * `atlasRatificationAuth` — one credential gates analytics, Atlas
 * ratification, AND admin ops. Decoupled from analytics.enabled
 * (`requireAnalyticsEnabled: false`): 503 when no token is configured,
 * 401 on a missing/invalid token, and honors the dev-localhost bypass.
 */
function adminOpsAuth(
  req: Request,
  res: Response,
  next: express.NextFunction,
): void {
  const prodTokenMsg =
    "Admin ops require ANALYTICS_TOKEN in production (env var or analytics.token in config).";
  const nonProdTokenMsg =
    "Admin ops token unavailable — check analytics token config / logs.";
  let tokenDescription: string;
  try {
    tokenDescription =
      getConfig().nodeEnv === "production" ? prodTokenMsg : nonProdTokenMsg;
  } catch (err) {
    console.error(
      `[admin-ops] auth misconfigured: config read failed: ${formatErrorForLog(err)}`,
    );
    res.status(503).json({
      error: "misconfigured",
      error_description: "Admin ops config read failed",
    });
    return;
  }

  bearerTokenAuth(req, res, next, {
    logPrefix: "admin-ops",
    configReadFailureDescription: "Admin ops config read failed",
    requireAnalyticsEnabled: false,
    tokenDescription,
    invalidTokenDescription: "Invalid admin token",
  });
}

/**
 * Validate + dispatch the `reindex` op against the live orchestrator.
 *
 * Body shapes:
 *   { "scope": "full" }                    → queueFullReindex()
 *   { "scope": "source", "source": "<n>" } → queueSourceReindex(name)
 *   { "scope": "repo",   "repo": "<url>" } → queueIncrementalReindex(url)
 *
 * All three orchestrator methods are fire-and-forget (return void, dedupe
 * internally), so we return 202 Accepted with `{ queued: <what> }`.
 *
 * Non-202 outcomes:
 *   - 400 invalid_request — scope missing/unknown, or source/repo missing for
 *     a scoped reindex.
 *   - 400 unknown_source / unknown_repo — a scoped target that doesn't match
 *     any configured source/repo (a typo fails loud rather than silently
 *     no-op-ing in the orchestrator drain).
 *   - 503 orchestrator_unavailable — no indexing orchestrator is wired
 *     (search/knowledge tools disabled).
 *   - 503 config_unavailable — getServerConfig() threw on a misconfigured
 *     environment while validating a scoped target.
 */
async function adminReindexOp(
  _req: Request,
  body: unknown,
): Promise<AdminOpResult> {
  const b = (body ?? {}) as Record<string, unknown>;
  const scope = b.scope;

  if (scope !== "full" && scope !== "source" && scope !== "repo") {
    return {
      status: 400,
      body: {
        error: "invalid_request",
        error_description: 'scope must be one of "full", "source", "repo"',
      },
    };
  }

  // orchestratorRef is only wired when search/knowledge tools are enabled. If
  // it's absent, make the gap loud + actionable rather than silently 202-ing.
  if (!orchestratorRef) {
    console.error(
      "[admin-ops] reindex requested but NO orchestrator is wired " +
        "(search/knowledge tools disabled) — nothing was queued.",
    );
    return {
      status: 503,
      body: {
        error: "orchestrator_unavailable",
        error_description:
          "No indexing orchestrator is wired (search/knowledge tools disabled).",
      },
    };
  }

  if (scope === "full") {
    orchestratorRef.queueFullReindex();
    return { status: 202, body: { queued: "full" } };
  }

  // For scoped reindexes we validate the target against the configured
  // sources so a typo fails loud (400) rather than 202-ing then silently
  // no-op-ing in the orchestrator drain. getServerConfig() can throw on a
  // misconfigured environment — treat that as 503, never 202.
  let configuredSources: ServerConfig["sources"];
  try {
    configuredSources = getServerConfig().sources;
  } catch (err) {
    console.error(
      "[admin-ops] reindex config read failed:",
      formatErrorForLog(err),
    );
    return {
      status: 503,
      body: {
        error: "config_unavailable",
        error_description: "Server configuration is unavailable.",
      },
    };
  }

  if (scope === "source") {
    const source = typeof b.source === "string" ? b.source.trim() : "";
    if (!source) {
      return {
        status: 400,
        body: {
          error: "invalid_request",
          error_description: 'source is required when scope is "source"',
        },
      };
    }
    if (!configuredSources.some((s) => s.name === source)) {
      return {
        status: 400,
        body: {
          error: "unknown_source",
          error_description: `No configured source named '${source}'`,
        },
      };
    }
    orchestratorRef.queueSourceReindex(source);
    return { status: 202, body: { queued: { source } } };
  }

  // scope === "repo"
  const repo = typeof b.repo === "string" ? b.repo.trim() : "";
  if (!repo) {
    return {
      status: 400,
      body: {
        error: "invalid_request",
        error_description: 'repo is required when scope is "repo"',
      },
    };
  }
  if (
    !configuredSources.some((s) => isFileSourceConfig(s) && s.repo === repo)
  ) {
    return {
      status: 400,
      body: {
        error: "unknown_repo",
        error_description: `No configured source with repo '${repo}'`,
      },
    };
  }
  orchestratorRef.queueIncrementalReindex(repo);
  return { status: 202, body: { queued: { repo } } };
}

/**
 * Best-effort Slack notification for an admin op invocation. Reuses the same
 * SLACK_WEBHOOK_URL the reindex-audit notifier uses. Swallows failures but
 * logs them loudly — a notifier outage must never fail the op.
 */
async function notifyAdminOpToSlack(
  op: string,
  summary: string,
): Promise<void> {
  let webhookUrl = "";
  try {
    webhookUrl = getConfig().slackWebhookUrl;
  } catch {
    // getConfig can throw on a misconfigured environment; the op itself
    // already succeeded, so don't surface this as an op failure.
    return;
  }
  if (!webhookUrl) return;
  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `🛠️ *Pathfinder admin op* — \`${op}\`: ${summary}`,
      }),
    });
    if (!response.ok) {
      console.error(
        `[admin-ops] Slack webhook returned ${response.status}: ${await response
          .text()
          .catch(() => "(no body)")}`,
      );
    }
  } catch (err) {
    console.error("[admin-ops] Slack notify failed:", formatErrorForLog(err));
  }
}

/**
 * Build the op registry. `deps` lets tests inject the DB boundary for the
 * read ops without a live database.
 */
function buildAdminOpRegistry(
  deps: AdminOpsRouteDeps,
): Record<string, AdminOp> {
  const _getIndexStats = deps.getIndexStats ?? getIndexStats;

  return {
    // Mutating op — queue an indexing job. Fires a best-effort Slack notice.
    reindex: async (req, body) => {
      const result = await adminReindexOp(req, body);
      if (result.status === 202) {
        // notifyAdminOpToSlack swallows all its own errors and never rejects,
        // so this is fire-and-forget; `void` marks the intentional non-await.
        // Guard the `queued` extraction so a future op whose 202 body lacks it
        // can't emit `undefined` into the Slack message.
        const queued =
          result.body &&
          typeof result.body === "object" &&
          "queued" in result.body
            ? (result.body as { queued: unknown }).queued
            : result.body;
        void notifyAdminOpToSlack("reindex", JSON.stringify(queued));
      }
      return result;
    },

    // Read op — per-source index state. Reuses the SAME getIndexStats() the
    // /health route uses (and the SAME projection) so the shape stays in sync.
    "index-stats": async () => {
      try {
        const stats = await _getIndexStats();
        return {
          status: 200,
          body: {
            total_chunks: stats.totalChunks,
            by_source: stats.bySource,
            indexed_repos: stats.indexedRepos,
            sources: stats.indexStates.map(projectIndexStateForOperators),
          },
        };
      } catch (err) {
        // /health intentionally hides err.message (DB URLs can leak); the
        // admin surface is authenticated, but mirror the sanitized shape.
        console.error(
          "[admin-ops] index-stats failed:",
          formatErrorForLog(err),
        );
        return {
          status: 503,
          body: { error: "index_unavailable" },
        };
      }
    },
  };
}

/**
 * Register the admin ops control surface. `POST /admin/:op` dispatches through
 * the registry; unknown ops → 404. A `GET /admin/index-stats` alias is mounted
 * for the read op so it can be polled with a plain GET.
 */
export function registerAdminOpsRoutes(
  app: express.Express,
  deps: AdminOpsRouteDeps = {},
): void {
  const registry = buildAdminOpRegistry(deps);

  const dispatch = async (req: Request, res: Response): Promise<void> => {
    const op = typeof req.params.op === "string" ? req.params.op : "";
    const handler = registry[op];
    if (!handler) {
      res.status(404).json({
        error: "unknown_op",
        error_description: `Unknown admin op "${op}".`,
        available_ops: Object.keys(registry),
      });
      return;
    }

    const body = req.body ?? {};
    // Audit log: op, args summary, client IP, timestamp. Mirrors the file's
    // bracket-prefixed console style. The body is summarized (not dumped) to
    // keep the log line bounded; reindex bodies are tiny but a future op might
    // carry a larger payload.
    const ip = clientIp(req, isTrustingProxy());
    console.log(
      `[admin-ops] ${new Date().toISOString()} op="${op}" ip=${ip} args=${JSON.stringify(
        body,
      ).slice(0, 500)}`,
    );

    try {
      const result = await handler(req, body);
      res.status(result.status).json(result.body);
    } catch (err) {
      console.error(`[admin-ops] op "${op}" threw:`, formatErrorForLog(err));
      res.status(500).json({
        error: "admin_op_failed",
        error_description: `Admin op "${op}" failed.`,
      });
    }
  };

  app.post("/admin/:op", adminOpsAuth, dispatch);
  // Convenience GET alias for the read-only index-stats op so it can be polled
  // without a request body. Mutating ops stay POST-only.
  app.get("/admin/index-stats", adminOpsAuth, (req, res) => {
    req.params.op = "index-stats";
    return dispatch(req, res);
  });
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

export async function startServer(
  options?: ServerOptions,
): Promise<StartedServer> {
  // Top-level try/catch around the entire startup sequence so synchronous
  // throws from getConfig/getServerConfig AND async failures from
  // initializeSchema/checkAndIndex carry a uniform '[startup] fatal:' log
  // prefix before propagating. Without this wrapper, failures escape as
  // bare rejections: index.ts' .catch prints them, but ops can't grep for
  // a single stable token to correlate startup-crash incidents across
  // deployments. Re-throw so callers (src/index.ts and its process.exit
  // path) keep their existing exit-code contract.
  try {
    return await startServerInner(options);
  } catch (err) {
    console.error("[startup] fatal:", err);
    throw err;
  }
}

async function startServerInner(
  options?: ServerOptions,
): Promise<StartedServer> {
  if (options?.configPath) {
    process.env.PATHFINDER_CONFIG = options.configPath;
  }

  // The origin lock: on (1 or log) without its secret, or an unknown value,
  // stops startup here, before anything listens.
  originLock = cloudflareLock(process.env);
  console.log(
    originLock
      ? `[startup] cloudflare origin lock: ${originLock.mode} (X-Origin-Auth required on all but GET /health; CF-Connecting-IP is the client IP when it passes)`
      : "[startup] cloudflare origin lock: off",
  );

  const cfg = getConfig();
  const serverCfg = getServerConfig();

  const port = options?.port ?? cfg.port;

  // Configure proxy trust BEFORE anything reads req.ip. When enabled,
  // Express walks X-Forwarded-For and populates req.ip; when disabled,
  // XFF is ignored entirely (see src/ip-util.ts for the security rationale
  // — a blindly-trusted XFF lets any client claim an allowlisted IP and
  // bypass the per-IP session limiter).
  //
  // Security semantics of `app.set("trust proxy", true)`:
  //   Express's `trust proxy = true` does NOT set a hop count. It means
  //   Express trusts EVERY address in the X-Forwarded-For chain and uses
  //   the leftmost (client-supplied, potentially spoofable) entry as
  //   `req.ip`. This is ONLY safe when the fronting reverse proxy
  //   discards any client-supplied XFF header and sets its own trusted
  //   value before the request reaches us. See the cautionary warning in
  //   pathfinder.example.yaml next to `server.trust_proxy` and the Express
  //   "trust proxy" docs (https://expressjs.com/en/guide/behind-proxies.html).
  //   For tighter single-hop deployments, set a numeric hop count
  //   (e.g. `app.set('trust proxy', 1)`) instead.
  //
  // We ALWAYS call app.set here (both branches) so a re-entry with a
  // flipped config value doesn't leave Express's internal state stuck on
  // the previous value — the module-level `trustProxy` var and Express
  // must agree, always.
  trustProxy = serverCfg.server.trust_proxy ?? false;
  setTrustingProxy(() => isTrustingProxy());
  // Fail-loud guard: if a refactor ever dead-strips the setTrustingProxy
  // call above, the OAuth IP resolver would silently degrade to the fail-safe
  // `() => false` default and XFF/XFP would be ignored with no operator
  // signal. Assert the injection landed so the regression crashes startup
  // instead of leaking into production behavior.
  assertOauthIpResolverInjected();
  app.set("trust proxy", trustProxy);
  if (isTrustingProxy()) {
    // R4-14: print the configured value so operators can confirm the shape
    // (blanket boolean, hop count, or CIDR list) actually took effect.
    const rendered = Array.isArray(trustProxy)
      ? `[${trustProxy.join(", ")}]`
      : String(trustProxy);
    console.log(
      `[startup] trust_proxy=${rendered} — honoring X-Forwarded-For (reverse proxy must strip/rewrite this header)`,
    );
    if (trustProxy === true) {
      // `true` trusts every hop and takes the LEFTMOST X-Forwarded-For entry:
      // the client's own claim, unless the proxy in front replaces the
      // header. A hop count trusts only the entries our own proxies added.
      console.warn(
        "[startup] trust_proxy=true trusts every X-Forwarded-For hop: a client can choose its own IP unless the proxy in front replaces the header. Set a hop count (e.g. trust_proxy: 1 for one proxy) or a list of the proxies' CIDRs",
      );
    }
    if (cfg.nodeEnv === "development") {
      // Dev bypass and trust_proxy=true is an unsupported combination:
      // isLocalhostReq fails closed so the dev bypass is effectively
      // disabled, but operators should know the combo doesn't behave like
      // either flag would alone.
      console.warn(
        "[startup] trust_proxy=true + NODE_ENV=development is unsupported — analytics dev bypass is DISABLED to prevent exposing the dashboard via a fronting proxy",
      );
    }
  } else {
    // R3 #18: give operators a positive confirmation that the hardened
    // default is in effect. Without this, an operator who enabled
    // trust_proxy expecting it to take effect had to grep for the absence
    // of the truthy log above to infer the state — fragile.
    //
    // Non-production warning (test/staging/unset all count): emit the
    // reminder as a WARN so dev/staging operators running locally or in
    // preview environments surface the hardening in console output, where
    // they're most likely to be surprised by XFF being ignored (e.g. when
    // spoofing a client IP for local testing). In production we stay at
    // INFO level so the ops log isn't noised up with a steady-state
    // confirmation on every boot.
    if (cfg.nodeEnv === "production") {
      console.log(
        "[startup] trust_proxy=false — X-Forwarded-For ignored; client IP derived from socket (hardened default)",
      );
    } else {
      console.warn(
        `[startup] trust_proxy=false (NODE_ENV=${cfg.nodeEnv ?? "<unset>"}) — X-Forwarded-For ignored; client IP derived from socket (hardened default). Set trust_proxy in pathfinder.yaml when running behind a reverse proxy.`,
      );
    }
  }

  // R4-13 — assert document-extraction peer deps (pdf-parse / mammoth) are
  // present when the config wires document sources with PDF/DOCX file
  // patterns. Surfacing the missing peer now (instead of at first-file
  // indexing time hours later) gives operators the install command
  // alongside the rest of their startup errors.
  await assertDocumentPeerDepsForSources(
    serverCfg.sources as ReadonlyArray<{
      type: string;
      file_patterns?: string[];
      [key: string]: unknown;
    }>,
  );

  // #88 — eager local-embeddings preflight. When embedding.provider is
  // "local" but @xenova/transformers is absent (the default slim image case),
  // FAIL LOUDLY at boot with an actionable message instead of booting a
  // healthy-looking server that explodes at first embed (the prior lazy throw
  // in indexing/embeddings.ts:loadModel). Mirrors the document peer-dep guard
  // above. The wrapper in startServer() prefixes "[startup] fatal:" and the
  // index.ts .catch path exits non-zero, so this surfaces as a boot failure.
  await assertLocalEmbeddingDepForProvider(serverCfg.embedding?.provider);

  // R4-8 — refuse to start in production when analytics is enabled but no
  // stable token is configured. The runtime `getAnalyticsToken()` throw is
  // too late: the error only surfaces on the first /api/analytics request
  // AND — worse — a pre-R4-8 replica would auto-generate its own token and
  // silently start answering with an unshared secret. Fail loudly here so
  // the missing ANALYTICS_TOKEN is discovered at deploy time, not hours
  // later when the dashboard starts randomly 401-ing against the other
  // replicas.
  const analyticsCfg = getAnalyticsConfig();
  assertAnalyticsTokenConfigured({
    nodeEnv: cfg.nodeEnv,
    analyticsEnabled: !!analyticsCfg?.enabled,
    configuredToken: analyticsCfg?.token,
    envToken: process.env.ANALYTICS_TOKEN,
  });

  // Configure session TTL and IP rate limiter from config
  const maxSessionsPerIp = serverCfg.server.max_sessions_per_ip ?? 20;
  SESSION_TTL_MS = (serverCfg.server.session_ttl_minutes ?? 30) * 60 * 1000;
  MAX_SESSIONS = serverCfg.server.max_sessions ?? 1000;
  SESSION_UNUSED_TTL_MS =
    (serverCfg.server.session_unused_ttl_minutes ?? 15) * 60 * 1000;
  const allowlist = serverCfg.server.allowlist ?? [];
  ipLimiter = new IpSessionLimiter(maxSessionsPerIp, { allowlist });
  if (allowlist.length > 0) {
    console.log(
      `[startup] IP allowlist: ${allowlist.length} entr${allowlist.length === 1 ? "y" : "ies"} (bypasses max_sessions_per_ip, the per-IP concurrent body-read cap, and the modern per-IP rate limit when PATHFINDER_MODERN_PROTOCOL is on; not modern_max_inflight)`,
    );
  }

  // Start the idle-session reaper. Running it from here (rather than at
  // module import) keeps test imports free of leaked timers.
  if (!sessionReaperInterval) {
    resetUnknownSession404Counts(Date.now());
    sessionReaperInterval = setInterval(
      reapIdleSessionsTick,
      SESSION_REAPER_INTERVAL_MS,
    );
  }
  console.log(
    `[startup] IP rate limit: ${maxSessionsPerIp} sessions/IP, TTL: ${serverCfg.server.session_ttl_minutes ?? 30}m, unused TTL: ${serverCfg.server.session_unused_ttl_minutes ?? 15}m, global cap: ${MAX_SESSIONS}`,
  );

  // Initialize workspace manager if any bash tool has workspace enabled
  const hasBashWorkspace = serverCfg.tools.some(
    (t) => t.type === "bash" && t.bash?.workspace === true,
  );
  const workspaceDir =
    process.env.WORKSPACE_DIR ?? "/tmp/pathfinder-workspaces";
  if (hasBashWorkspace) {
    workspaceManager = new WorkspaceManager(workspaceDir);
    console.log(`[startup] Workspace manager enabled (dir: ${workspaceDir})`);
  }

  // Kill switch (PATHFINDER_MODERN_PROTOCOL, read at startup). Off: no modern
  // route, so POST /mcp serves only the legacy protocol. The factory runs per
  // request, so the module-level bashTelemetry and workspaceManager are read
  // when a request arrives, not here.
  if (cfg.modernProtocol) {
    modernLimiter = new ModernRateLimiter({
      rpm: serverCfg.server.modern_rpm_per_ip ?? 120,
      burst: serverCfg.server.modern_burst_per_ip ?? 60,
      allowlist,
    });
    modernCeiling = new InflightCeiling(
      serverCfg.server.modern_max_inflight ?? 200,
    );
    clientSeenDeduper = new ClientSeenDeduper();
  } else {
    modernLimiter = undefined;
    modernCeiling = undefined;
    clientSeenDeduper = undefined;
  }
  modernRoute = cfg.modernProtocol
    ? createModernMcpRoute({
        onerror: logModernMcpError,
        requestTimeoutMs: serverCfg.server.modern_request_timeout_ms ?? 60000,
        buildServer: (ctx) => {
          const analyticsCtx: SessionAnalyticsContext = Object.freeze({
            transport: "streamable_http",
            protocol_era: "modern",
            protocol_version: ctx.protocolVersion,
            client_name: ctx.clientName,
            auth_client_id: ctx.authClientId,
          });
          return createMcpServer(
            bashInstances,
            sessionStateManager,
            () => undefined,
            bashTelemetry,
            workspaceManager,
            undefined,
            () => ctx.requestSource,
            () => ctx.ip,
            () => ctx.userAgent,
            () => analyticsCtx,
            { era: "modern", trackWork: ctx.trackWork, signal: ctx.signal },
          );
        },
      })
    : undefined;

  const needsDb =
    hasSearchTools() ||
    hasKnowledgeTools() ||
    hasCollectTools() ||
    hasBashSemanticSearch();

  if (needsDb) {
    console.log("[startup] Initializing database schema...");
    await initializeSchema();
    console.log("[startup] Database schema ready.");

    // Set up bash telemetry with periodic flush. Guard against double-init:
    // startup() isn't expected to run twice in a process lifetime, but a
    // stray re-entry would leak a second interval that shutdown() can't
    // clean up (only the most recent handle lives in the module slot). The
    // sessionReaperInterval init above uses the same defensive guard.
    bashTelemetry = new BashTelemetry(insertCollectedData);
    if (!telemetryFlushInterval) {
      telemetryFlushInterval = setInterval(() => {
        bashTelemetry
          ?.flush()
          .catch((err) =>
            console.error(
              "[telemetry] Periodic flush failed:",
              formatErrorForLog(err),
            ),
          );
      }, 60_000);
    }
    console.log("[startup] Bash telemetry enabled (60s flush interval).");
  }

  // P2P telemetry — constructed unconditionally so the SSE/mcp emit sites
  // always have an instance to call. The instance no-ops internally when
  // url is unset (OSS deployments) or PATHFINDER_TELEMETRY_DISABLED is on.
  // Logging the active state at startup makes the hosted-vs-OSS posture
  // visible in operator logs without leaking the URL itself.
  p2pTelemetry = new P2PTelemetry({
    url: cfg.p2pTelemetryUrl,
    disabled: cfg.p2pTelemetryDisabled,
    packageVersion: cfg.packageVersion,
  });
  console.log(
    `[startup] P2P telemetry ${p2pTelemetry.isEnabled() ? "enabled" : "disabled"}.`,
  );

  // Log active sources from config
  const sourceNames = serverCfg.sources.map((s) => `${s.name} (${s.type})`);
  console.log(`[startup] Active sources: ${sourceNames.join(", ")}`);

  // Build shared Bash instances for bash tools. The filesystem is shared;
  // per-session CWD tracking is handled at the tool registration layer.
  const bashTools = serverCfg.tools.filter((t) => t.type === "bash");
  const searchToolNames = serverCfg.tools
    .filter((t) => t.type === "search")
    .map((t) => t.name);
  for (const tool of bashTools) {
    const toolSources = serverCfg.sources.filter((s) =>
      tool.sources.includes(s.name),
    );
    const virtualFiles = tool.bash?.virtual_files === true;
    const filesMap = await buildBashFilesMap(toolSources, {
      virtualFiles,
      searchToolNames: virtualFiles ? searchToolNames : undefined,
      cloneDir: cfg.cloneDir,
    });
    bashInstances.set(tool.name, new Bash({ files: filesMap, cwd: "/" }));
    console.log(
      `[startup] Bash tool "${tool.name}": ${Object.keys(filesMap).length} files loaded`,
    );
  }

  // Indexing and webhooks only needed when search tools are configured
  if (hasSearchTools() || hasKnowledgeTools()) {
    const orchestrator = new IndexingOrchestrator();
    orchestratorRef = orchestrator;
    webhookHandler = createWebhookHandler(orchestrator);

    // Wire up Slack webhook if any slack sources are configured
    const hasSlackSources = serverCfg.sources.some((s) => s.type === "slack");
    if (hasSlackSources) {
      slackWebhookHandler = createSlackWebhookHandler(orchestrator);
      console.log("[startup] Slack webhook handler enabled");
    }

    // Wire up Discord webhook if any discord sources are configured
    const hasDiscordSources = serverCfg.sources.some(
      (s) => s.type === "discord",
    );
    if (hasDiscordSources) {
      discordWebhookHandler = createDiscordWebhookHandler(orchestrator);
      console.log("[startup] Discord webhook handler enabled");
    }

    orchestrator.onReindexComplete = (sourceNames) => {
      // Invalidate caches so next request regenerates
      cachedLlmsTxt = null;
      cachedLlmsFullTxt = null;
      cachedFaqTxt = null;
      refreshBashInstances(sourceNames, "reindex").catch((err) => {
        console.error("[reindex] Bash refresh failed:", err);
      });
      runReindexAudit(sourceNames).catch((err) => {
        console.error("[reindex-audit] Audit failed:", err);
      });
    };

    // R3 #5: use two distinct catches so an index-check failure and a
    // bash-refresh failure surface under distinguishable log prefixes.
    // Previously the combined `.then(refresh).catch(...)` mis-labeled
    // refresh failures as "[startup] Initial index check failed:" — an
    // operator reading logs couldn't tell which operation actually broke.
    runStartupIndexAndBashRefresh(orchestrator, serverCfg.sources);

    orchestrator.startNightlyReindex();
  } else {
    console.log("[startup] No search tools configured — skipping indexing");
  }

  // R4-19: explicit mount — the module-load side-effect was removed so this
  // is now the single call site for the production app.
  registerAtlasRatificationRoutes(app);
  registerAnalyticsRoutes(app);
  registerAdminOpsRoutes(app);

  const serverName = serverCfg.server.name;
  const server = app.listen(port, (err?: Error) => {
    // Express 5 also calls this callback on a listen error (it registers it
    // with server.once("error")). Print the banner only after a real bind; the
    // "error" handler below reports the failure and exits 1.
    if (err) return;
    console.log(`[${serverName}] Running at http://localhost:${port}/mcp`);
    console.log(`[health] http://localhost:${port}/health`);
  });
  server.on("error", (err: NodeJS.ErrnoException) => {
    // Bypassing the graceful shutdown path on a server-level error (previously
    // `process.exit(1)` inline) left telemetry unflushed, open transports
    // abandoned, and the DB pool not closed. Route through the existing
    // `shutdown` helper so the teardown sequence is consistent with
    // SIGINT/SIGTERM. `shutdown` and the state it uses are declared below.
    // This works because net emits a listen "error" asynchronously (on a
    // later tick), after this function has run to the end and initialized
    // them. Do not add an `await` between `app.listen` and those
    // declarations.
    if (err.code === "EADDRINUSE") {
      console.error(
        `[startup] Port ${port} is already in use. Set PORT env var to use a different port.`,
      );
    } else {
      console.error(`[startup] Server error:`, err);
    }
    // A listen/server error is a failure: exit 1 after the same cleanup so an
    // ON_FAILURE restart policy (railway.toml) restarts the process. Wrap in
    // catch so a shutdown failure still terminates instead of hanging.
    shutdown(`server-error:${err.code ?? "unknown"}`, 1).catch(
      (shutdownErr) => {
        console.error("[startup] shutdown-on-error failed:", shutdownErr);
        process.exit(1);
      },
    );
  });

  // -------------------------------------------------------------------
  // Graceful shutdown
  // -------------------------------------------------------------------

  // Upper bound for the cleanup below. The steps include remote round-trips
  // (the telemetry flush and the DB pool end), so one can stall on the
  // network. Railway sends SIGKILL 10s after SIGTERM, so the bound is 8s: the
  // forced exit then happens, with our exit code and log line, before the
  // SIGKILL. Without a bound, a step that never settles leaves the process
  // alive: on a listen error nothing then exits 1, and ON_FAILURE never
  // restarts it.
  const SHUTDOWN_DEADLINE_MS = 8_000;
  let shutdownPromise: Promise<void> | undefined;
  let shutdownExitCode = 0;

  // The first call wins. A later call (for example from the server "error"
  // handler) neither starts a second teardown nor changes the exit code: a
  // second run would find the pool already taken and reach process.exit(0)
  // first, which turns a failure into a clean exit.
  function shutdown(signal: string, exitCode = 0): Promise<void> {
    if (shutdownPromise) {
      console.log(
        `[shutdown] Received ${signal} during shutdown, keeping exit code ${shutdownExitCode}`,
      );
      return shutdownPromise;
    }
    shutdownExitCode = exitCode;
    shutdownPromise = runShutdown(signal, exitCode);
    return shutdownPromise;
  }

  async function runShutdown(signal: string, exitCode: number): Promise<void> {
    // Arm the deadline first, so that it also bounds a step that throws.
    // A forced exit means cleanup did not finish, so it is always a failure
    // (exit 1), also when a clean exit 0 was intended. Deliberately not
    // unref'd: if a hung step is the only thing left, the loop could
    // otherwise drain and exit with a code other than the forced one.
    const forcedExitCode = exitCode === 0 ? 1 : exitCode;
    setTimeout(() => {
      console.error(
        `[shutdown] Cleanup exceeded ${SHUTDOWN_DEADLINE_MS}ms, forcing exit ${forcedExitCode}`,
      );
      process.exit(forcedExitCode);
    }, SHUTDOWN_DEADLINE_MS);
    console.log(`\n[shutdown] Received ${signal}, shutting down...`);
    // A step below that throws when it is not expected to is a bug, so the
    // process exits 1 after the remaining steps have run.
    let unexpectedFailure = false;
    if (telemetryFlushInterval) {
      clearInterval(telemetryFlushInterval);
      telemetryFlushInterval = undefined;
    }
    if (sessionReaperInterval) {
      clearInterval(sessionReaperInterval);
      sessionReaperInterval = undefined;
    }
    try {
      flushUnknownSession404Counts();
    } catch (e) {
      console.error("[shutdown] Unknown-session 404 count flush failed:", e);
      unexpectedFailure = true;
    }
    try {
      await bashTelemetry?.flush();
    } catch (e) {
      console.error("[shutdown] Telemetry flush failed:", e);
    }
    // Close all open transports (both Streamable-HTTP and legacy SSE) so
    // hanging streams don't block exit. Pre-R2 this loop only iterated
    // `sseTransports`, leaving Streamable-HTTP sessions open past shutdown.
    // closeAllSessions runs each map's closes in parallel via
    // Promise.allSettled so one slow/rejecting stream doesn't stall the
    // rest past the orchestrator's kill-deadline.
    try {
      await closeAllSessions({ transports, sseTransports, sessionHasBeenUsed });
    } catch (e) {
      console.error("[shutdown] closeAllSessions threw:", e);
    }
    try {
      workspaceManager?.cleanupAll();
    } catch (e) {
      console.error("[shutdown] Workspace cleanup failed:", e);
    }
    try {
      await closePool();
    } catch (e) {
      console.error("[shutdown] DB pool close failed:", e);
    }
    process.exit(unexpectedFailure ? 1 : exitCode);
  }

  // A repeated signal (for example a second Ctrl-C, or the platform's SIGTERM
  // during a listen-error shutdown) means "stop now": exit at once with the
  // first call's exit code instead of waiting for cleanup or the deadline.
  // By design a repeated signal is an operator abort, so it keeps the first
  // signal's code, while the unattended deadline always exits 1.
  // A shutdown rejection is a failure: log it and exit 1, as the server
  // "error" handler does.
  function onSignal(signal: NodeJS.Signals): void {
    if (shutdownPromise) {
      console.error(
        `[shutdown] Received ${signal} during shutdown, forcing exit ${shutdownExitCode}`,
      );
      process.exit(shutdownExitCode);
    }
    shutdown(signal).catch((shutdownErr) => {
      console.error(`[shutdown] ${signal} shutdown failed:`, shutdownErr);
      process.exit(1);
    });
  }
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  return {
    server,
    async stop() {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      if (telemetryFlushInterval) {
        clearInterval(telemetryFlushInterval);
        telemetryFlushInterval = undefined;
      }
      flushUnknownSession404Counts();
      if (sessionReaperInterval) {
        clearInterval(sessionReaperInterval);
        sessionReaperInterval = undefined;
      }
      // close() also cancels a bind that is still pending. Its callback then
      // gets ERR_SERVER_NOT_RUNNING, which is not a failure here.
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err?: NodeJS.ErrnoException) =>
          !err || err.code === "ERR_SERVER_NOT_RUNNING"
            ? resolve()
            : reject(err),
        ),
      );
    },
  };
}
