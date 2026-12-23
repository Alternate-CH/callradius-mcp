import { describe, expect, it } from "vitest";
import { assertPublicUrl, guardedLookup, isBlockedAddress } from "../src/mcp/net-guard.js";

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "::ffff:0:1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "2002:7f00:1::1",
    "::ffff:10.0.0.5",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::808:808",
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "140.82.112.3", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])(
    "allows %s",
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    }
  );

  it("fails closed on garbage", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
  });
});

describe("assertPublicUrl", () => {
  it.each([
    "file:///etc/passwd",
    "ftp://example.com/x",
    "http://localhost:8080/",
    "http://localhost./",
    "http://api.localhost/",
    "http://printer.local/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://2130706433/", // decimal form of 127.0.0.1
    "http://0x7f.1/", // hex/short form of 127.0.0.1
    "http://169.254.169.254/latest/meta-data/",
    "http://user:pass@example.com/",
    "not a url",
  ])("rejects %s", (url) => {
    expect(() => assertPublicUrl(url)).toThrow();
  });

  it("accepts a normal public URL", () => {
    expect(assertPublicUrl("https://example.com/docs").hostname).toBe("example.com");
  });
});

describe("guardedLookup (DNS pinning)", () => {
  it("refuses hostnames that resolve to loopback", async () => {
    const result = await new Promise<{ err: NodeJS.ErrnoException | null }>((resolve) => {
      (guardedLookup as unknown as (
        host: string,
        opts: object,
        cb: (err: NodeJS.ErrnoException | null) => void
      ) => void)("localhost", { all: true }, (err) => resolve({ err }));
    });
    expect(result.err).not.toBeNull();
    expect(result.err?.code).toBe("EBLOCKED");
  });
});
