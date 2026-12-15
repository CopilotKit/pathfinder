# @copilotkit/pathfinder

## Unreleased

- **Optional Cloudflare origin lock.** `PATHFINDER_CLOUDFLARE=1` answers 403 to any request without the right `X-Origin-Auth` header (the secret in `PATHFINDER_CLOUDFLARE_SECRET`, compared in constant time); `log` serves it and logs `would_block`; unset or `0` changes nothing. `GET /health` is exempt. The server refuses to start when the flag is on without the secret, or has an unknown value. With the lock on, a request that passed it uses `CF-Connecting-IP` as the client IP; otherwise that header is never read.
- **`trust_proxy: true` now warns at startup.** It trusts every `X-Forwarded-For` hop and takes the leftmost entry, which a client can set itself unless the proxy in front replaces the header. Use a hop count or a list of proxy CIDRs. The shipped deploy configs now use `trust_proxy: 1`.
- **pathfinder-docs and aimock-docs trust two proxy hops.** On a Railway host without Cloudflare, `X-Forwarded-For` arrives as `<client>, <railway edge>`, so `trust_proxy: 1` logged and rate-limited every client as a Railway edge IP. They now use `trust_proxy: 2`. copilotkit-docs (behind Cloudflare) keeps `1`.

## 1.17.3

### Patch Changes

- **robots.txt groups with several user agents are honored.** A group that lists `*` among several `User-agent` lines now applies its `Disallow` rules; before, the crawler ignored them. A trailing `#` comment on a `User-agent` or `Disallow` line is now stripped, so the rule matches. Thanks to @RaphaelFakhri (#192)
- **A listen error exits non-zero.** If the server cannot bind its port, it now exits 1, not 0, so an `ON_FAILURE` restart policy restarts it. Shutdown cleanup is bounded at 8 seconds, and a cleanup that hangs or fails also exits 1 (#193)
- **A failed `initialize` frees its per-IP slot.** When `createMcpServer` throws during `initialize`, the per-IP session slot is released, so repeated failures no longer lock the IP out with 429 (#193)
- **Logs and errors:** session ids and client IPs are escaped in the legacy SSE log lines, so a crafted session id cannot forge log lines. The bash `related` and `qmd` commands return a generic error, not the raw database error text. The weekly report no longer logs the Slack webhook URL (#193)
- **Reports and state:** the weekly and monthly reports are no longer uploaded as public artifacts with raw queries. The public gap-analysis state stores HMACs of its keys and no longer stores raw query titles (#193)
- **robots.txt `Sitemap:` lines:** a trailing comment is stripped from a `Sitemap:` URL (#193)
- **CI:** a Sentinel workflow scans the GitHub Actions workflows for security issues (#83)

## 1.17.2

### Patch Changes

- **Docker images now use Node 24.22.1 (CVE-2026-111497).** `ghcr.io/copilotkit/pathfinder` `:latest` and `:latest-local` move from `node:20-slim` to `node:24.22.1-slim`, pinned by digest. Node 24.22.1 fixes the HIGH Brotli decompression memory bug from the Node.js October 2026 security releases; Node 20 is end-of-life and gets no fix. Pull the new image and restart (#187)
- **The `-local` image installs `@xenova/transformers` again.** On npm 11 the old install step exited 0 but did not install the package. The `-local` image also no longer carries dev dependencies (#187)
- **Engines guidance:** `engines.node` stays `>=20` in this patch release. If you run the npm package, use Node 24.22.1 or later, or Node 22.23.4 or later on the 22 line. Node 20 does not get the CVE-2026-111497 fix (#187)

## 1.17.1

### Patch Changes

- **Weekly report headline counts unique clients.** It now reads `N unique clients (M unique IPs)`, and `Legacy sessions` shows only while there are any. An optional `SHARED_CLIENT_IDS` secret counts a shared OAuth client id by IP and user agent; if the server does not confirm the list, the report fails instead of publishing an undercount (#177)
- **Session and request handling:** `/messages` answers 404, not 500, for session ids such as `constructor` or `__proto__`. A legacy `initialize` that the transport rejects (406 or 400) frees its per-IP session slot and sends no `session.created` event (#182)
- **Errors and startup checks:** the knowledge tool no longer returns raw database error text. The embedding-dimension startup check reads the declared column size, so a mismatch stops startup even on an empty database (#182)
- **Weekly report fixes:** Notion tables stay within the 100-children limit. `SHARED_CLIENT_IDS` accepts newline-separated ids as well as commas (#182)
- **Telemetry delivery:** a send counts as delivered only after a 2xx response. A failed send retries after a 5-minute backoff, and a 307 or 308 redirect is followed (#182)
- **Modern `/mcp` body limits:** a modern request from a rate-limited IP gets its 429 before the server reads the body. An IP can read at most 4 unparsed bodies at a time; allowlisted IPs are exempt (#182)
- **Bash tool:** when the modern request deadline is reached, the result gets a `deadline:` line on stderr and exit code 124. The legacy `cd` target is passed as a literal, so `$(...)` and backticks in it do not run (#182)
- **Docs:** source comments and docs are corrected. The served `skill.md` now describes each configured tool accurately, and the config page matches the code (#181)

## 1.17.0

### Minor Changes

- **MCP 2026-07-28 stateless protocol, behind a switch (off by default).** With `PATHFINDER_MODERN_PROTOCOL=true`, POST `/mcp` serves the 2026-07-28 stateless protocol with no session. Legacy sessions and `/sse` keep working. New `server.modern_*` keys bound modern requests: `modern_rpm_per_ip`, `modern_burst_per_ip`, `modern_max_inflight` and `modern_request_timeout_ms`. A new `pathfinder.client.seen` telemetry event is sent once per client per 24 hours. With the switch on, a sessionless legacy `initialize` sent as `application/json; charset=...` opens a session (it got 400 before) (#175)
- **The bash tool's shared filesystem is now read-only on both protocol eras, even with the switch off.** Writes work only under a private `/tmp`: one per session on the legacy era, one per request on the modern era. A write outside `/tmp` fails with `EROFS`. `ls /` now lists `tmp` (#175)
- **MCP SDK v2.** The server moves to the v2 MCP packages. Tool `inputSchema` in `tools/list` now uses JSON Schema 2020-12. A `tools/call` for an unknown tool returns JSON-RPC error `-32602`, not an `isError` result (#174)
- **Unknown or expired MCP session IDs return 404** (JSON-RPC `-32001`) on POST, GET and DELETE `/mcp`, so clients re-initialize after a redeploy. An `initialize` with a stale session ID opens a new session (#172)
- **`atlas` CLI negotiates the protocol.** It uses the v2 MCP client, takes the stateless protocol when the server offers it and falls back to a legacy session if not. Calls are now bounded at 10 minutes (#178)
- **Query analytics record how queries arrive:** transport, protocol era and version, client name and OAuth client id. The dashboard and weekly report show unique clients and the protocol mix (#173)

### Patch Changes

- **Search quality:** hybrid mode logs a cosine relevance score, not an RRF rank score (#146). Empty search and knowledge results carry a scope hint (#158)
- **Indexing:** the CopilotKit API reference (#159) and the AG-UI pages on docs.copilotkit.ai (#164) are indexed. The deleted AG-UI documentation mirror is no longer indexed (#169). A reindex picks up crawl-configuration changes (#160). The code source no longer wedges (#161)
- **Index audits:** the reindex audit reports index shortfalls (#162) and repository content that no source claims (#163). Index-health HEAD-fetch failures are attributable and retried (#133)
- **Analytics hygiene:** machine-relay traffic (#165), the Python replay harness (#166) and outpost-tagged relay rows (#167) are excluded from operator analytics. Empty-result reporting is re-judged against the current blocklist (#168). The blocklist covers the awards-show and election scraping wave (#156)
- **Atlas:** harvest production-readiness (#135), concrete specifics kept in distillation rewrites (#136), candidate body in the review artifact (#137), and a scoped, sanitized corpus for external builders (#138)
- **Packaging and CI:** missing local-embedding peer dependency fails loudly, and a `-local` Docker image ships (#131). The release-to-Docker publish pipeline is fixed (#130). Gap analysis runs bi-weekly (#144). GitHub Actions updates moved to Renovate (#84)

## 1.16.0

### Minor Changes

- Config validation accepts minimal RAG configs — `indexing` and per-source `chunk` now optional with defaults (#124)
- Fixed Atlas distiller LLM client "Premature close" errors, by disabling keep-alive on the test/proxy client (#127)

## 1.15.4

### Patch Changes

- **Re-ship of v1.15.3 with the broken `getBlockedQueries` SQL fixed and defensive client-side panel isolation.** v1.15.3 was reverted via PR #117 within minutes of deploy because the `/api/analytics/blocked-queries` route 500'd against real Postgres and the page's `Promise.all` then nuked the entire `/analytics` dashboard. v1.15.4 re-ships all three v1.15.3 changes (blocked filter on empty-results, new Blocked Queries panel, Pacific timestamps) with the SQL and resilience defects fixed.
- **`getBlockedQueries` SQL — rewrote as a CTE-backed correlated subquery.** The original v1.15.3 SQL grouped the outer query on `COALESCE(block_reason, '<unknown>')` but the correlated subquery referenced raw `query_log.block_reason`, which Postgres rejects as an ungrouped column reference (`subquery uses ungrouped column "query_log.block_reason" from outer query`). The fix pre-projects the COALESCEd expression into a CTE (`blocked_rows.block_reason_key`) so the outer GROUP BY and the inner correlated reference operate on the same column. Verified against the actual prod Postgres schema before push.
- **Analytics page — `Promise.all` replaced with `Promise.allSettled`.** A single panel's fetch failure used to throw out of `Promise.all` and blank the entire `/analytics` page (this is what made the v1.15.3 SQL bug catastrophic instead of merely cosmetic). Each section now renders independently: the summary endpoint failing still surfaces via the top-level error banner (the page can't render statcards without it), but per-panel failures (empty queries / blocked queries / tool counts) degrade to an empty state with a `console.error` and leave the rest of the dashboard intact. Auth (401) errors still bubble to the outer catch since a bad token fails every endpoint identically.

## 1.15.3 — REVERTED

This release was reverted via PR #117 immediately after deploy. Its `getBlockedQueries` SQL was incompatible with real Postgres (ungrouped column reference inside a correlated subquery) and its client-side `Promise.all` rendering blanked the entire `/analytics` page on a single panel's failure. See v1.15.4 for the fixed re-ship.

## 1.15.2

### Patch Changes

- **Abuse blocklist**: hard-coded query-pattern blocklist short-circuits searches for off-topic terms confirmed via production analytics (box-office news, SCOTUS/Kalshi/CFTC certiorari, etc.). Matched queries return a structured 200 response with `blocked: true` and a teaching hint pointing at the server's actual domain (CopilotKit + AG-UI documentation). Zero false-positives on legitimate documentation queries.
- **`query_log` attribution**: added `client_ip`, `user_agent`, `blocked`, `block_reason` columns. Per-request IP/UA now stored alongside the query for cross-correlation; no more session-id join against external systems for IP attribution. Schema change is additive (nullable) — backward compatible.

## 1.15.1

### Patch Changes

- **OAuth Bearer 401s emit RFC 9728 `resource_metadata` discovery hint on `WWW-Authenticate`** — wires the previously-dead `unauthorizedWithDiscovery` helper into all three `bearerMiddleware` failure paths. Discovery endpoint (`/.well-known/oauth-protected-resource`) was already live. Adds `[oauth] bearer_failure reason={empty_token|invalid_signature|expired|aud_mismatch|malformed_token} ip=<ip>` observability logs at every Bearer-401 path. Additive header change, backward compatible — spec-compliant clients ignore unknown attributes.
- **RFC 6750 §3.1 conformance**: the `WWW-Authenticate` header now retains `error="invalid_token"` alongside `resource_metadata=` and `scope="mcp"`. Per RFC 6750 §3.1 the `error=` attribute MUST be in the header when a Bearer token is presented and invalid; the helper previously dropped it (kept only in the JSON body). Strengthened `assertDiscoveryHeader` test helper now pins this invariant on all four RFC 9728 paths (empty Bearer, invalid signature, expired, aud mismatch).

## 1.15.0

### Minor Changes

- **OAuth phishing-resistance hardening**: GET `/authorize` now renders a server-rendered consent screen (HMAC-bound nonce, `CSP frame-ancestors 'none'`, `X-Frame-Options DENY`, `Referrer-Policy no-referrer`) instead of auto-approving. POST `/authorize/consent` re-validates the bound payload field-by-field and builds the final redirect URL from the nonce-bound `redirect_uri`, not the form body — the phishing-resistance invariant.
- **`redirect_uri` policy validator**: `/register` and consent re-validate every URI against a hardened policy — `https`-only except loopback (`localhost`, `127.0.0.0/8`, `[::1]`); rejects 0.0.0.0/8, RFC1918, link-local (`fe80::/10`), ULA, IPv4-mapped private; max 2048 chars per URI, max 10 URIs per client.
- **Client cap with TTL eviction**: 10,000 total / 100 per-IP cap on registered clients; lazy sweep on every register (>30d unused or >7d never-used-after-registration). `Retry-After` returned with 429 (per-IP) or 503 (total).
- **OAuth trusted-IP plumbing**: `oauthClientIp(req)` resolves the client IP via a setter-injection seam wired at server bootstrap, gating `X-Forwarded-For` and `X-Forwarded-Proto` on the same trust-proxy boundary as the rest of the server. `originOf()` no longer accepts attacker-controlled `X-Forwarded-Proto` when the proxy isn't trusted.
- **`PATHFINDER_CONSENT_HMAC_KEY` config**: New env var carrying the HMAC key for consent-nonce signing. Comma-separated for rotation (first key signs, all keys verify). ≥32 hex chars per entry. Fail-loud in production when unset; dev fallback generates an ephemeral key per process and warns.

## 1.14.0

### Minor Changes

- **`atlas` CLI**: New first-party command-line client shipped as `bin.atlas`. `atlas search` queries a Pathfinder knowledge server and `atlas feedback` submits feedback on results, with hardened `tools/call` response handling.
- **`prepublishOnly` Build Guard**: Added a `prepublishOnly` script so the published tarball always ships a fresh `dist/` (including `dist/atlas-cli.js`), preventing stale or missing build output from being released.
- **Atlas Foundation**: Off-by-default codebase-knowledge layer — additive schema, ratification endpoints, gardener, and webhook PR ingestion. Disabled unless explicitly enabled, so existing deployments are unaffected.

## 1.13.3

### Patch Changes

- **Webhook Delivery Tracking**: `webhook_deliveries` DB table logs every GitHub push webhook receipt with payload size, source, and processing outcome. 30-day retention cleanup in nightly cycle.
- **Queue Dedup & Concurrent Drain**: Reindex queue deduplicates redundant jobs for the same source. Concurrent drain allows parallel reindex of independent repos (max 3).
- **Webhook Body Size Fix**: `express.raw()` limit raised from default 100KB to 25MB — large GitHub push payloads (monorepos with many commits) were silently rejected with 413.
- **Audit Alert Dedup**: Reindex audit Slack alerts only fire on new or changed findings, preventing repeated alerts for the same stale data on every reindex cycle.

## 1.13.2

### Patch Changes

- **Post-Reindex Health Audit**: Automated integrity checks run after each reindex cycle — detects stale files in the index, scope leaks (files outside `config.path`), and chunk count divergence between DB and disk. Alerts via Slack webhook (`SLACK_WEBHOOK_URL` env var) when issues are found. Read-only — no automatic deletions.
- **Response Compression**: Added gzip/deflate/brotli compression via `compression` middleware for all HTTP responses. Text typically compresses 70-85%, especially beneficial for `/llms-full.txt`.
- **Stale Chunk Cleanup**: `fullAcquire` now detects and removes orphaned chunks from deleted files. Handles walkRoot-missing and git-rename cases. `incrementalAcquire` hardened with `config.path` scoping, `skipDirs` enforcement, and error handling on `--name-status` diff.

## 1.13.1

### Patch Changes

- **Streamable HTTP JSON Response**: Enabled `enableJsonResponse` on the Streamable HTTP MCP transport for compatibility with clients that cannot parse SSE-formatted responses (notably OpenAI Codex CLI). Fully MCP spec-compliant — the spec allows servers to return either `application/json` or `text/event-stream` for single-message responses

## 1.13.0

### Minor Changes

- **Global Session Cap**: New `server.max_sessions` config (default: 1000). Returns HTTP 503 with `CapacityPayload` when the total concurrent session count across all IPs exceeds the cap. Logs a warning at 80% utilization.
- **Two-Tier TTL**: New `server.session_unused_ttl_minutes` config (default: 15). Sessions that never invoke a tool are reaped at the shorter TTL; sessions that have invoked a tool use the existing `session_ttl_minutes` (default: 30). "Used" is tracked at the tool-invocation level, not the protocol-message level.
- **Lazy Workspace Allocation**: Workspace directories are no longer created eagerly at session init. Bash tools already create them lazily per-operation, so sessions that never invoke bash tools incur zero filesystem I/O.
- **Observability**: Session close logs show count as percentage of cap. Reaper tick logs show used/unused breakdown.

## 1.12.0

### Minor Changes

- **MCP OAuth 2.1**: Full OAuth ceremonial flow so claude.ai (and other MCP clients) can authenticate against the public Pathfinder server. Anonymous OAuth — RFC-compliant endpoints (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/token`) with auto-approve and JWT issuance. PKCE S256 required.
- **Dynamic Client Registration** (RFC 7591): claude.ai and other MCP clients auto-register; no manual client provisioning
- **HS256 JWT**: Hand-rolled with `node:crypto` — no new dependencies
- **Opportunistic bearer auth on `/mcp`**: Valid JWT accepted, invalid rejected, missing allowed (backward compatible)
- **Per-endpoint rate limiting**: 10/min `/register`, 30/min `/authorize` and `/token` per IP
- **Required env var**: `MCP_JWT_SECRET` (32+ bytes) — production throws on startup if missing

## 1.11.1

### Patch Changes

- **Analytics Filter UX**: Tool type pills (All / Search / Explore) and source sub-filters for drilling into query data without losing the big picture
- **Tool Counts Endpoint**: New `/api/analytics/tool-counts` for query volume by tool type
- **Filterable API**: All analytics endpoints accept `tool_type` and `source` query params
- **Dev Mode Auth Bypass**: Analytics dashboard and API skip token auth when `NODE_ENV=development`
- **Backfill-Safe Stats**: Avg result count and latency stats exclude reconstructed log data (`result_count=-1`)
- **Always-On Logging**: Query logging fires unconditionally — `analytics.enabled` only gates dashboard access
- **CI Fix**: Slack webhook curl in all workflows wrapped in if-guards to prevent failures when `SLACK_WEBHOOK` is unset

## 1.11.0

### Minor Changes

- **Analytics Dashboard**: Built-in query analytics with embedded Chart.js dashboard at `/analytics`. Track query volume, latency (avg + p95), empty result rates, top queries, and queries by source
- **Query Logging**: Fire-and-forget instrumentation in search and knowledge tool handlers. Logs query text, result count, top similarity score, latency, source, and session ID
- **Analytics REST API**: Three endpoints (`/api/analytics/summary`, `/queries`, `/empty-queries`) with Bearer token authentication via config or `ANALYTICS_TOKEN` env var
- **Analytics Config**: New `analytics` section in pathfinder.yaml with `enabled`, `log_queries`, `token`, and `retention_days` fields. Fully optional and backwards compatible
- **Auto-Cleanup**: Old query_log rows automatically pruned during nightly reindex cycle based on `retention_days` (default 90)
- **PGlite Compatible**: p95 latency computed in application code (not SQL `percentile_cont`) for PGlite compatibility

## 1.10.0

### Minor Changes

- **Auto-Generate from URL**: `pathfinder init --from <url>` crawls a docs site and generates a working pathfinder.yaml
- **Site Crawler**: Sitemap-first discovery with robots.txt and recursive link following fallbacks, rate limiting, SPA detection
- **Config Generator**: Auto-detects source type, derives base URL, generates complete YAML config

## 1.9.0

### Minor Changes

- **PDF/DOCX Ingestion**: New `document` source type for indexing PDF and DOCX files with page-break and section-aware chunking
- **Content Extractors**: Optional peer dependencies `pdf-parse` (PDF) and `mammoth` (DOCX), dynamically imported only when configured
- **Scanned PDF Detection**: Warns when a PDF produces very little text, indicating a scanned document

## 1.8.0

### Minor Changes

- **Hybrid Search**: Combine vector similarity and full-text keyword search using Reciprocal Rank Fusion (RRF). Three search modes: `vector` (default, unchanged), `keyword` (tsvector-based full-text), `hybrid` (both + RRF merge)
- **Keyword Search Upgrade**: Replaced ILIKE with PostgreSQL tsvector/tsquery for proper full-text search with ranking via ts_rank
- **search_mode Config**: New `search_mode` field on search tools — set to `'vector'`, `'keyword'`, or `'hybrid'` (defaults to `'vector'` for backwards compatibility)
- **tsvector Schema Migration**: Adds `tsv` tsvector column with GIN index for fast full-text search, with PGlite-safe trigger fallback

## 1.7.0

### Minor Changes

- **Local Embedding Support**: Drop the OpenAI dependency — use Ollama or local transformers.js for embeddings. Three providers: openai (existing), ollama (HTTP API), local (@xenova/transformers, zero external deps)
- **EmbeddingProvider Interface**: Abstracted embedding generation behind a provider interface with factory. Pluggable architecture for future providers
- **Conditional API Keys**: OPENAI_API_KEY only required when embedding.provider is "openai" — Ollama and local providers need no API keys
- **Dimension Mismatch Detection**: Startup check warns when configured dimensions don't match existing vector index

### Patch Changes

- Format all source files with prettier
- Make Slack webhook notifications non-fatal in CI

## 1.6.2

### Patch Changes

- Move CopilotKit deployment configs to deploy/ directory
- Rename fixture configs from mcp-docs to pathfinder
- Remove internal operations runbook from repo
- Clean up stale mcp-docs references in comments and scripts

## 1.6.1

### Patch Changes

- Add Additional Use Grant — explicitly permits hosting Pathfinder for your own or your organization's documentation
- Add LICENSING.md with plain-English license summary

## 1.6.0

### Minor Changes

- **Notion Data Provider**: Index Notion pages and database entries as searchable markdown documents. Recursive block-to-markdown conversion, database property serialization as YAML frontmatter, configurable page depth, self-throttled API client (340ms/req)
- **Deleted Page Detection**: Two-pass incremental acquire detects pages that were deleted, archived, or had integration access revoked — removes stale chunks automatically

### Patch Changes

- Improve test coverage from 53% to 75% lines across the project (1044 → 1698 tests)
- Add comprehensive tests for markdown, code, and raw-text chunkers, file provider, config, validation, search/knowledge tools, webhooks, schema, url-derivation, embeddings
- Update homepage hero text and docs site styling
- Add `getIndexedItemIds` query for provider-level deletion detection

## 1.5.0

### Minor Changes

- **Data Provider Abstraction**: Refactored SourceIndexer into DataProvider interface + IndexingPipeline, enabling API-based sources alongside file-based sources
- **Slack Data Provider**: Index Slack threads as searchable Q&A knowledge via LLM distillation (gpt-4o-mini). Configurable channels, confidence threshold, emoji-triggered reindexing
- **Discord Data Provider**: Index Discord text channels (LLM distillation) and forum channels (direct Q&A extraction at confidence 1.0). Forum posts are inherently Q&A-shaped — no LLM needed
- **FAQ Endpoint** (`/faq.txt`): Serves Q&A pairs from all FAQ-category sources, filtered by confidence at query time. Advertised via Link header
- **Knowledge MCP Tool**: New `knowledge` tool type with browse mode (full FAQ listing) and search mode (vector search scoped to FAQ sources)
- **`pathfinder validate` CLI Command**: Validates YAML config, checks env vars, probes source connectivity. Exit code 1 on errors
- **Q&A Chunker**: Renamed from slack-specific to source-agnostic, registered for both slack and discord source types

### Patch Changes

- Fix bash filesystem empty after fresh deploy when DB already has current index state
- Fix pathfinder-docs Railway service missing deployment trigger
- Always refresh bash instances after startup index check completes
- Rename "Migrate" to "Switch" in docs nav (matches aimock)
- Update docs: config reference (Slack, Discord, Knowledge tool, jump links), usage (FAQ endpoint, validate command), deploy (new env vars), README

## 1.4.0

### Minor Changes

- Add HTML source type for indexing static HTML documentation sites (cheerio-based parser)
- Content container auto-detection (main, article, [role="main"], .content, #content)
- Heading-boundary chunking with headingPath tracking (h1-h3)
- Code block preservation, list formatting, table formatting in HTML extraction
- Add pathfinder-docs.yaml for dogfooding Pathfinder on its own documentation

### Patch Changes

- Generalize smoke test script for any Pathfinder instance
- Add mobile hamburger nav menu to all docs pages
- Simplify README to match aimock style, add npm metadata (repository, homepage, keywords)
- Fix Dockerfile to copy pathfinder.yaml for production deploy
- Fix schema migration: remove version index from generateSchema (was failing on existing databases)

## 1.1.0

### Minor Changes

- Rename project from mcp-docs to Pathfinder
- Add agentic retrieval: session state, vector grep, virtual files, related command, telemetry
- Add configurable bash tool options (grep_strategy, workspace, virtual_files)
- Add Pathfinder landing page and documentation site
- Add Mintlify migration tutorial
- Add GitHub Actions for Pages deployment, releases, and Docker publishing
- Add versioning infrastructure with CHANGELOG

## 1.0.0

### Initial Release

- Semantic search over documentation and code via pgvector + OpenAI embeddings
- Bash tool filesystem exploration via just-bash virtual filesystem
- Feedback collection tools with YAML-defined schemas
- Config-driven via pathfinder.yaml
- Webhook-triggered reindexing from GitHub push events
- Nightly auto-reindex on configurable schedule
- Docker deployment support
- Elastic License 2.0
