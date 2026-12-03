import { describe, expect, it } from "vitest";
import { checkHost, checkMethod, checkWrite, MAX_BODY_BYTES, newToken, tokenMatches } from "../../src/dashboard/security.ts";

const ctx = { port: 4747, token: "t".repeat(64) };
const good = { origin: "http://127.0.0.1:4747", contentType: "application/json", token: ctx.token };

describe("dashboard request guard", () => {
  it("accepts only the loopback Host with the exact port", () => {
    expect(checkHost("127.0.0.1:4747", 4747)).toBeUndefined();
    expect(checkHost("localhost:4747", 4747)).toBeUndefined();
    for (const bad of [undefined, "", "evil.test", "evil.test:4747", "127.0.0.1", "127.0.0.1:1", "localhost:4747.evil.test", "127.0.0.1:4747, evil.test"]) {
      expect(checkHost(bad, 4747)).toEqual({ status: 403, error: "Host not allowed" });
    }
  });

  it("allows only GET and POST", () => {
    expect(checkMethod("GET")).toBeUndefined();
    expect(checkMethod("POST")).toBeUndefined();
    for (const m of ["PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", undefined]) expect(checkMethod(m)).toEqual({ status: 405, error: "Method not allowed" });
  });

  it("accepts a write with the right Origin, content type and token", () => {
    expect(checkWrite(good, ctx)).toBeUndefined();
    expect(checkWrite({ ...good, origin: "http://localhost:4747", contentType: "application/json; charset=utf-8" }, ctx)).toBeUndefined();
  });

  it("rejects a missing or foreign Origin, a wrong content type and a wrong token", () => {
    expect(checkWrite({ ...good, origin: undefined }, ctx)).toEqual({ status: 403, error: "Origin not allowed" });
    expect(checkWrite({ ...good, origin: "http://evil.test" }, ctx)).toEqual({ status: 403, error: "Origin not allowed" });
    expect(checkWrite({ ...good, origin: "http://127.0.0.1:9" }, ctx)).toEqual({ status: 403, error: "Origin not allowed" });
    expect(checkWrite({ ...good, contentType: "text/plain" }, ctx)).toEqual({ status: 415, error: "Content-Type must be application/json" });
    expect(checkWrite({ ...good, contentType: undefined }, ctx)).toEqual({ status: 415, error: "Content-Type must be application/json" });
    expect(checkWrite({ ...good, token: "x" }, ctx)).toEqual({ status: 403, error: "Invalid or missing token" });
    expect(checkWrite({ ...good, token: undefined }, ctx)).toEqual({ status: 403, error: "Invalid or missing token" });
  });

  it("makes a random 64-hex token and compares it without length errors", () => {
    expect(newToken()).toMatch(/^[0-9a-f]{64}$/);
    expect(newToken()).not.toBe(newToken());
    expect(tokenMatches("abc", "abc")).toBe(true);
    expect(tokenMatches("abc", "abd")).toBe(false);
    expect(tokenMatches("abc", "abcd")).toBe(false);
    expect(MAX_BODY_BYTES).toBe(32 * 1024);
  });
});
