import { describe, expect, it } from "vitest";
import {
  buildTotpUri,
  generateTotp,
  generateTotpSecret,
  verifyTotp,
} from "@/lib/totp";

// RFC 6238 test secret: ASCII "12345678901234567890" encoded as base32.
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("TOTP", () => {
  it("matches the RFC 6238 SHA-1 test vector", () => {
    expect(generateTotp(RFC_SECRET, 59_000)).toBe("287082");
  });

  it("verifies a current code and rejects a wrong one", () => {
    expect(verifyTotp(RFC_SECRET, "287082", 0, 59_000)).toBe(true);
    expect(verifyTotp(RFC_SECRET, "000000", 0, 59_000)).toBe(false);
  });

  it("tolerates one period of clock skew", () => {
    const code = generateTotp(RFC_SECRET, 59_000);
    expect(verifyTotp(RFC_SECRET, code, 1, 59_000 + 30_000)).toBe(true);
    expect(verifyTotp(RFC_SECRET, code, 0, 59_000 + 30_000)).toBe(false);
  });

  it("generates distinct base32 secrets", () => {
    const first = generateTotpSecret();
    const second = generateTotpSecret();
    expect(first).toMatch(/^[A-Z2-7]{32}$/);
    expect(first).not.toBe(second);
    expect(verifyTotp(first, generateTotp(first))).toBe(true);
  });

  it("rejects malformed tokens", () => {
    expect(verifyTotp(RFC_SECRET, "abc")).toBe(false);
    expect(verifyTotp(RFC_SECRET, "12345")).toBe(false);
    expect(verifyTotp(RFC_SECRET, "1234567")).toBe(false);
  });

  it("builds an otpauth URI", () => {
    const uri = buildTotpUri({
      secret: RFC_SECRET,
      accountName: "user@example.com",
      issuer: "Amir Islamic Collection",
    });
    expect(uri).toContain("otpauth://totp/");
    expect(uri).toContain(`secret=${RFC_SECRET}`);
    expect(uri).toContain("digits=6");
    expect(uri).toContain("period=30");
  });
});
