import { describe, expect, test } from "bun:test";
import { denialReason, isLoopbackHost } from "./security.ts";

const req = (headers: Record<string, string>, method = "GET") =>
  new Request("http://127.0.0.1:4747/api/x", { method, headers });

describe("isLoopbackHost", () => {
  test("accepts loopback with/without port", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.1:4747")).toBe(true);
    expect(isLoopbackHost("localhost:4747")).toBe(true);
    expect(isLoopbackHost("[::1]:4747")).toBe(true);
  });
  test("rejects non-loopback and empty", () => {
    expect(isLoopbackHost("evil.com")).toBe(false);
    expect(isLoopbackHost("evil.com:4747")).toBe(false);
    expect(isLoopbackHost(null)).toBe(false);
  });
});

describe("denialReason", () => {
  test("allows a same-origin loopback request", () => {
    expect(denialReason(req({ host: "127.0.0.1:4747" }))).toBeNull();
    expect(
      denialReason(req({ host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747" }, "POST")),
    ).toBeNull();
  });

  test("blocks DNS-rebinding via non-loopback Host", () => {
    // Attacker rebinds evil.com → 127.0.0.1; browser still sends Host: evil.com.
    expect(denialReason(req({ host: "evil.com:4747" }))).toBe("non-loopback Host");
  });

  test("blocks cross-origin CSRF (simple request from another site)", () => {
    expect(
      denialReason(req({ host: "127.0.0.1:4747", origin: "http://evil.com" }, "POST")),
    ).toBe("cross-origin request");
  });

  test("blocks cross-site per Sec-Fetch-Site even without Origin", () => {
    expect(
      denialReason(req({ host: "127.0.0.1:4747", "sec-fetch-site": "cross-site" }, "POST")),
    ).toBe("cross-site request");
  });
});
