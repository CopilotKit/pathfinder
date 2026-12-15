import { describe, it, expect } from "vitest";
import type { IncomingMessage } from "node:http";
import type { Request } from "express";
import {
  checkOrigin,
  cloudflareClientIp,
  cloudflareLock,
  isOriginExempt,
  originAuthMatches,
} from "../cloudflare.js";
import { clientIp } from "../ip-util.js";

function makeReq(
  headers: Record<string, string>,
  remoteAddress = "203.0.113.9",
): Request {
  return {
    headers,
    socket: { remoteAddress },
    ip: headers["x-forwarded-for"]?.split(",")[0]?.trim(),
  } as unknown as Request;
}

describe("cloudflareLock (PATHFINDER_CLOUDFLARE)", () => {
  it("is off when the flag is unset, empty or 0", () => {
    expect(cloudflareLock({})).toBeNull();
    expect(cloudflareLock({ PATHFINDER_CLOUDFLARE: "" })).toBeNull();
    expect(cloudflareLock({ PATHFINDER_CLOUDFLARE: " 0 " })).toBeNull();
    // Off never needs the secret.
    expect(
      cloudflareLock({
        PATHFINDER_CLOUDFLARE: "0",
        PATHFINDER_CLOUDFLARE_SECRET: "",
      }),
    ).toBeNull();
  });

  it("is enforce for 1 and log for log, with the secret", () => {
    expect(
      cloudflareLock({
        PATHFINDER_CLOUDFLARE: "1",
        PATHFINDER_CLOUDFLARE_SECRET: "s",
      }),
    ).toEqual({ mode: "enforce", secret: "s" });
    expect(
      cloudflareLock({
        PATHFINDER_CLOUDFLARE: "log",
        PATHFINDER_CLOUDFLARE_SECRET: " s ",
      }),
    ).toEqual({ mode: "log", secret: "s" });
  });

  it("refuses 1 or log without a secret, so the server never starts unprotected", () => {
    for (const flag of ["1", "log"]) {
      expect(() => cloudflareLock({ PATHFINDER_CLOUDFLARE: flag })).toThrow(
        /PATHFINDER_CLOUDFLARE_SECRET is not set/,
      );
      expect(() =>
        cloudflareLock({
          PATHFINDER_CLOUDFLARE: flag,
          PATHFINDER_CLOUDFLARE_SECRET: "  ",
        }),
      ).toThrow(/PATHFINDER_CLOUDFLARE_SECRET is not set/);
    }
  });

  it("refuses any other value", () => {
    for (const flag of ["true", "yes", "2", "enforce", "LOG"]) {
      expect(() =>
        cloudflareLock({
          PATHFINDER_CLOUDFLARE: flag,
          PATHFINDER_CLOUDFLARE_SECRET: "s",
        }),
      ).toThrow(/must be 0, 1 or log/);
    }
  });
});

describe("originAuthMatches", () => {
  it("matches only the exact secret", () => {
    expect(originAuthMatches("s3cret", "s3cret")).toBe(true);
    expect(originAuthMatches("s3cret ", "s3cret")).toBe(false);
    expect(originAuthMatches("S3CRET", "s3cret")).toBe(false);
    expect(originAuthMatches("s3cre", "s3cret")).toBe(false);
    expect(originAuthMatches(undefined, "s3cret")).toBe(false);
    expect(originAuthMatches(["s3cret", "s3cret"], "s3cret")).toBe(false);
  });

  it("never matches an empty secret", () => {
    expect(originAuthMatches("", "")).toBe(false);
  });
});

describe("isOriginExempt", () => {
  it("exempts only GET and HEAD of exactly /health", () => {
    expect(isOriginExempt("GET", "/health")).toBe(true);
    expect(isOriginExempt("HEAD", "/health")).toBe(true);
    expect(isOriginExempt("POST", "/health")).toBe(false);
    expect(isOriginExempt("GET", "/health/")).toBe(false);
    expect(isOriginExempt("GET", "/HEALTH")).toBe(false);
    expect(isOriginExempt("GET", "/healthz")).toBe(false);
    expect(isOriginExempt("GET", "/mcp")).toBe(false);
  });
});

describe("checkOrigin and the client IP", () => {
  const lock = { mode: "enforce" as const, secret: "s3cret" };

  it("names the reason a request fails", () => {
    expect(checkOrigin(makeReq({}) as IncomingMessage, lock)).toEqual({
      ok: false,
      reason: "no_header",
    });
    expect(
      checkOrigin(
        makeReq({ "x-origin-auth": "nope" }) as IncomingMessage,
        lock,
      ),
    ).toEqual({ ok: false, reason: "wrong_header" });
    expect(
      checkOrigin(
        makeReq({ "x-origin-auth": "s3cret" }) as IncomingMessage,
        lock,
      ),
    ).toEqual({ ok: true });
  });

  it("uses CF-Connecting-IP only after a passed check", () => {
    const req = makeReq({
      "x-origin-auth": "s3cret",
      "cf-connecting-ip": "198.51.100.77",
    });
    // Not checked yet (lock off): never read.
    expect(cloudflareClientIp(req)).toBeUndefined();
    expect(clientIp(req, false)).toBe("203.0.113.9");
    checkOrigin(req, lock);
    expect(cloudflareClientIp(req)).toBe("198.51.100.77");
    expect(clientIp(req, false)).toBe("198.51.100.77");
    expect(clientIp(req, 1)).toBe("198.51.100.77");
  });

  it("ignores a spoofed CF-Connecting-IP without the right X-Origin-Auth", () => {
    const cases: Record<string, string>[] = [
      { "cf-connecting-ip": "160.79.106.35" },
      { "x-origin-auth": "nope", "cf-connecting-ip": "160.79.106.35" },
    ];
    for (const headers of cases) {
      const req = makeReq(headers);
      checkOrigin(req, lock);
      expect(cloudflareClientIp(req)).toBeUndefined();
      expect(clientIp(req, false)).toBe("203.0.113.9");
    }
  });

  it("ignores a CF-Connecting-IP that is not an IP address", () => {
    const req = makeReq({
      "x-origin-auth": "s3cret",
      "cf-connecting-ip": "not-an-ip",
    });
    checkOrigin(req, lock);
    expect(cloudflareClientIp(req)).toBeUndefined();
    expect(clientIp(req, false)).toBe("203.0.113.9");
  });
});
