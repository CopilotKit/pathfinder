import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import express from "express";
import type { Request } from "express";
import { parse as parseYaml } from "yaml";
import { clientIp } from "../ip-util.js";
import { ServerConfigSchema } from "../types.js";

/**
 * Minimal Request-shaped object. We construct the exact surface area clientIp
 * reads (ip, socket.remoteAddress, headers) so we don't have to stand up a
 * full Express stack — these tests verify the contract, not the Express
 * proxy-trust machinery itself.
 */
function makeReq(opts: {
  ip?: string;
  remoteAddress?: string;
  xff?: string;
}): Request {
  const headers: Record<string, string> = {};
  if (opts.xff !== undefined) headers["x-forwarded-for"] = opts.xff;
  return {
    ip: opts.ip,
    socket: {
      remoteAddress: opts.remoteAddress,
    } as unknown as Request["socket"],
    headers,
  } as unknown as Request;
}

describe("clientIp", () => {
  describe("trustProxy=false (default, hardened)", () => {
    it("returns socket.remoteAddress and IGNORES X-Forwarded-For (spoof defense)", () => {
      // This is the security-critical case: an attacker sends
      // `X-Forwarded-For: 160.79.106.35` trying to impersonate the
      // allowlisted Anthropic crawler. The helper MUST return the socket
      // address, not the header.
      const req = makeReq({
        xff: "160.79.106.35",
        remoteAddress: "203.0.113.99",
        // Express would populate `ip` from the XFF chain if it were
        // configured to trust a proxy — but trustProxy=false, so we
        // refuse to consult `req.ip` at all.
        ip: "160.79.106.35",
      });
      expect(clientIp(req, false)).toBe("203.0.113.99");
    });

    it("returns socket.remoteAddress when no X-Forwarded-For is present", () => {
      const req = makeReq({ remoteAddress: "198.51.100.7" });
      expect(clientIp(req, false)).toBe("198.51.100.7");
    });

    it("returns 'unknown' when socket.remoteAddress is missing", () => {
      const req = makeReq({ xff: "1.2.3.4" });
      expect(clientIp(req, false)).toBe("unknown");
    });

    it("treats empty-string socket.remoteAddress as 'unknown' (post-disconnect / HTTP/2 edge)", () => {
      // `??` does not coalesce "" — if socket.remoteAddress is the empty
      // string (observed after abrupt disconnects, in some HTTP/2 upgrade
      // paths, and in test mocks), the rate limiter would bucket every
      // such caller into a single "" counter, letting one client DoS every
      // other client in that state. Force the empty string to fall
      // through to "unknown" instead.
      const req = makeReq({ remoteAddress: "", xff: "1.2.3.4" });
      expect(clientIp(req, false)).toBe("unknown");
    });

    it("returns 'unknown' when socket.remoteAddress is the empty string and no XFF is present", () => {
      const req = makeReq({ remoteAddress: "" });
      expect(clientIp(req, false)).toBe("unknown");
    });
  });

  describe("trustProxy=true (behind a trusted reverse proxy)", () => {
    it("returns req.ip (Express populates this from the configured trust chain)", () => {
      // When Express is configured with `app.set('trust proxy', true)` the
      // framework itself walks the XFF chain and assigns the result to
      // `req.ip`. We rely on that — we do NOT re-parse XFF ourselves.
      const req = makeReq({
        ip: "160.79.106.35",
        xff: "160.79.106.35",
        remoteAddress: "10.0.0.1",
      });
      expect(clientIp(req, true)).toBe("160.79.106.35");
    });

    it("falls back to socket.remoteAddress when req.ip is unset", () => {
      // Defensive: if req.ip is somehow undefined even with trustProxy=true
      // (e.g. test harness shortcut), don't crash — return the socket.
      const req = makeReq({ remoteAddress: "10.0.0.2" });
      expect(clientIp(req, true)).toBe("10.0.0.2");
    });

    it("returns 'unknown' when both req.ip and socket.remoteAddress are missing", () => {
      const req = makeReq({});
      expect(clientIp(req, true)).toBe("unknown");
    });

    it("falls through to socket.remoteAddress when req.ip is the empty string", () => {
      // If Express somehow left req.ip as "" (rather than undefined), `??`
      // would preserve it and the limiter would then key every such
      // request into a single "" counter. Treat "" the same as undefined
      // and keep walking the fallback chain.
      const req = makeReq({ ip: "", remoteAddress: "5.6.7.8" });
      expect(clientIp(req, true)).toBe("5.6.7.8");
    });

    it("returns 'unknown' when req.ip and socket.remoteAddress are both the empty string", () => {
      const req = makeReq({ ip: "", remoteAddress: "" });
      expect(clientIp(req, true)).toBe("unknown");
    });
  });
});

// D4 local guard. The per-IP limiters are keyed on clientIp(req, trust_proxy).
// The shipped deploy configs use a hop count, never `true`: `true` takes the
// leftmost entry, which is the client's own claim behind any proxy that
// appends.
//
// Railway, DNS-only host (measured Dec 15 2026 on mcp.pathfinder.copilotkit.dev):
// the edge drops a client-supplied X-Forwarded-For and the app receives
// `<client>, <railway edge>` (the edge is in 152.233.0.0/17). trust_proxy 1
// resolved every client to the edge address; 2 resolves the client.
// copilotkit-docs sits behind Cloudflare and gets its client IP from
// CF-Connecting-IP through the origin lock (src/cloudflare.ts), so it keeps 1.
const DEPLOY_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../deploy",
);

// The chain Railway delivers for a DNS-only host: client, then the edge.
const RAILWAY_CHAIN = "75.172.71.26, 152.233.76.10";

async function resolveIp(trust: number | boolean, xff: string) {
  const app = express();
  app.set("trust proxy", trust);
  app.get("/ip", (req, res) => {
    res.json({ ip: clientIp(req, trust) });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/ip`, {
      headers: { "X-Forwarded-For": xff },
    });
    return ((await res.json()) as { ip: string }).ip;
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe("trust_proxy hop-count guard (shipped deploy configs)", () => {
  for (const [name, hops] of [
    ["copilotkit-docs", 1],
    ["pathfinder-docs", 2],
    ["aimock-docs", 2],
  ] as const) {
    it(`deploy/${name}.yaml parses through ServerConfigSchema with server.trust_proxy === ${hops} (a hop count, not true)`, () => {
      const config = ServerConfigSchema.parse(
        parseYaml(readFileSync(resolve(DEPLOY_DIR, `${name}.yaml`), "utf8")),
      );
      expect(config.server?.trust_proxy).toBe(hops);
    });
  }

  for (const name of ["pathfinder-docs", "aimock-docs"] as const) {
    it(`deploy/${name}.yaml: on Railway's chain the configured hop count resolves the client, not the edge`, async () => {
      const config = ServerConfigSchema.parse(
        parseYaml(readFileSync(resolve(DEPLOY_DIR, `${name}.yaml`), "utf8")),
      );
      const trust = config.server?.trust_proxy as number;
      expect(await resolveIp(trust, RAILWAY_CHAIN)).toBe("75.172.71.26");
      // A client-forged leftmost entry is ignored.
      expect(await resolveIp(trust, `203.0.113.7, ${RAILWAY_CHAIN}`)).toBe(
        "75.172.71.26",
      );
    });
  }

  it("trust proxy 1 on Railway's chain resolves the edge address (the #201 regression)", async () => {
    expect(await resolveIp(1, RAILWAY_CHAIN)).toBe("152.233.76.10");
  });

  it("under a real Express app with trust proxy true, clientIp returns the leftmost XFF entry", async () => {
    const app = express();
    app.set("trust proxy", true);
    app.get("/ip", (req, res) => {
      res.json({ ip: clientIp(req, true) });
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/ip`, {
        headers: { "X-Forwarded-For": "198.51.100.1, 10.0.0.1" },
      });
      expect(((await res.json()) as { ip: string }).ip).toBe("198.51.100.1");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
  it("under a real Express app with trust proxy 1, a forged leftmost XFF entry is ignored: clientIp returns the entry the proxy added", async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.get("/ip", (req, res) => {
      res.json({ ip: clientIp(req, 1) });
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const { port } = server.address() as AddressInfo;
      // The client forged 160.79.106.35 (an allowlisted IP); the proxy in
      // front appended the real peer 198.51.100.50.
      const res = await fetch(`http://127.0.0.1:${port}/ip`, {
        headers: { "X-Forwarded-For": "160.79.106.35, 198.51.100.50" },
      });
      expect(((await res.json()) as { ip: string }).ip).toBe("198.51.100.50");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
