import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Page, CDPSession } from "puppeteer";
import { probeLink, LINK_PROBE_USER_AGENT } from "../../../src/dev/link-probe.js";
import { Auditor } from "../../../src/dev/auditor.js";
import type { LookupAll } from "../../../src/browser/navigation-guard.js";

/**
 * SSRF coverage for dev_audit's host-side link checker. A real HTTP server on
 * 127.0.0.1 stands in for a "public" site: only 127.0.0.1/32 is allowlisted,
 * so every other private range (including the rest of 127.0.0.0/8) stays
 * denied. A blocked hop is refused before any request is sent, which the
 * server's request log confirms. DNS for named hosts is injected.
 */

const PUBLIC_ALLOWLIST = ["127.0.0.1/32"];
const PROBE_TIMEOUT_MS = 2000;

let testServer: http.Server;
let serverPort: number;
let serverOrigin: string;
const requestLog: Array<{ method: string; path: string; host: string }> = [];
const requestHeadersLog: http.IncomingHttpHeaders[] = [];

beforeAll(async () => {
  testServer = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://placeholder");
    requestLog.push({
      method: request.method ?? "",
      path: requestUrl.pathname,
      host: request.headers.host ?? "",
    });
    requestHeadersLog.push(request.headers);

    switch (requestUrl.pathname) {
      case "/ok":
        response.writeHead(200).end();
        return;
      case "/missing":
        response.writeHead(404).end();
        return;
      case "/redirect":
        response.writeHead(302, { Location: requestUrl.searchParams.get("to") ?? "/ok" }).end();
        return;
      case "/loop":
        response.writeHead(301, { Location: "/loop" }).end();
        return;
      case "/hang":
        return; // never answer
      default:
        response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => testServer.listen(0, "127.0.0.1", resolve));
  serverPort = (testServer.address() as AddressInfo).port;
  serverOrigin = `http://127.0.0.1:${serverPort}`;
});

afterAll(async () => {
  testServer.closeAllConnections();
  await new Promise<void>((resolve) => testServer.close(() => resolve()));
});

beforeEach(() => {
  requestLog.length = 0;
  requestHeadersLog.length = 0;
});

function redirectTo(targetUrl: string): string {
  return `${serverOrigin}/redirect?to=${encodeURIComponent(targetUrl)}`;
}

describe("probeLink — allowed hosts", () => {
  it("reports the status of an allowed link", async () => {
    const result = await probeLink(`${serverOrigin}/missing`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    expect(result).toEqual({
      outcome: "checked",
      status: 404,
      finalUrl: `${serverOrigin}/missing`,
    });
    expect(requestLog).toEqual([
      { method: "HEAD", path: "/missing", host: `127.0.0.1:${serverPort}` },
    ]);
  });

  it("sends a descriptive User-Agent and Accept header", async () => {
    // node:http sends no User-Agent by default; some sites 403 a UA-less
    // request, which the audit would report as a broken link.
    await probeLink(`${serverOrigin}/ok`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    expect(LINK_PROBE_USER_AGENT).toMatch(
      /^Charlotte-dev-audit\/\d+\.\d+\.\d+\S* \(\+https:\/\/github\.com\/TickTockBent\/charlotte\)$/,
    );
    expect(requestHeadersLog).toHaveLength(1);
    expect(requestHeadersLog[0]).toMatchObject({
      "user-agent": LINK_PROBE_USER_AGENT,
      accept: "*/*",
    });
  });

  it("follows a redirect to an allowed host", async () => {
    const result = await probeLink(redirectTo(`${serverOrigin}/ok`), {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    expect(result).toEqual({ outcome: "checked", status: 200, finalUrl: `${serverOrigin}/ok` });
    expect(requestLog.map((entry) => entry.path)).toEqual(["/redirect", "/ok"]);
  });

  it("pins the connection to the classified IP (no second DNS lookup)", async () => {
    // A rebinding resolver: the first answer is allowed, any later one is IMDS.
    // If the HTTP client did its own resolution it would either fail
    // ("rebind.test" is not a real name) or reach the second answer.
    let lookupCount = 0;
    const rebindingLookup: LookupAll = async () => {
      lookupCount++;
      return lookupCount === 1
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "169.254.169.254", family: 4 }];
    };

    const result = await probeLink(`http://rebind.test:${serverPort}/ok`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
      lookupAll: rebindingLookup,
    });

    expect(result).toMatchObject({ outcome: "checked", status: 200 });
    expect(lookupCount).toBe(1);
    expect(requestLog).toEqual([
      { method: "HEAD", path: "/ok", host: `rebind.test:${serverPort}` },
    ]);
  });
});

describe("probeLink — redirects into internal hosts", () => {
  const internalTargets: Array<{ target: string; matchedRange: string; note: string }> = [
    {
      target: "http://169.254.169.254/latest/meta-data/",
      matchedRange: "169.254.0.0/16",
      note: "cloud metadata (IMDS)",
    },
    {
      target: "http://127.0.0.2/admin",
      matchedRange: "127.0.0.0/8",
      note: "loopback outside the allowlisted /32",
    },
    {
      target: "http://[::ffff:169.254.169.254]/",
      matchedRange: "169.254.0.0/16",
      note: "IPv4-mapped IPv6 metadata",
    },
    { target: "http://[fe80::1]/", matchedRange: "fe80::/10", note: "IPv6 link-local" },
    {
      target: "http://100.100.100.200/",
      matchedRange: "100.64.0.0/10",
      note: "CGNAT / Alibaba IMDS",
    },
  ];

  for (const { target, matchedRange, note } of internalTargets) {
    it(`stops a redirect to ${note} before requesting it`, async () => {
      const result = await probeLink(redirectTo(target), {
        allowlist: PUBLIC_ALLOWLIST,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      expect(result).toMatchObject({
        outcome: "blocked",
        url: new URL(target).href,
        reason: "denied-range",
        matchedRange,
      });
      // Only the first, public hop was ever requested.
      expect(requestLog.map((entry) => entry.path)).toEqual(["/redirect"]);
    });
  }

  it("stops a relative redirect that resolves to a denied host name", async () => {
    const internalLookup: LookupAll = async (hostname) =>
      hostname === "internal.test"
        ? [{ address: "::ffff:a9fe:a9fe", family: 6 }] // 169.254.169.254, hex-mapped
        : [{ address: "127.0.0.1", family: 4 }];
    const result = await probeLink(redirectTo("http://internal.test/"), {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
      lookupAll: internalLookup,
    });
    expect(result).toMatchObject({
      outcome: "blocked",
      reason: "denied-range",
      matchedRange: "169.254.0.0/16",
    });
    expect(requestLog.map((entry) => entry.path)).toEqual(["/redirect"]);
  });

  it("refuses a redirect to a URL with embedded credentials", async () => {
    const credentialedTarget = `http://user:secret@127.0.0.1:${serverPort}/ok`;
    const result = await probeLink(redirectTo(credentialedTarget), {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    expect(result).toMatchObject({
      outcome: "blocked",
      url: credentialedTarget,
      reason: "unsupported-url",
    });
    // The credentialed hop was never requested.
    expect(requestLog.map((entry) => entry.path)).toEqual(["/redirect"]);
    expect(requestHeadersLog.some((headers) => headers.authorization !== undefined)).toBe(false);
  });

  it("refuses a redirect to a non-HTTP scheme", async () => {
    const result = await probeLink(redirectTo("file:///etc/passwd"), {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "unsupported-url" });
  });

  it("gives up after the hop cap", async () => {
    const result = await probeLink(`${serverOrigin}/loop`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxRedirects: 3,
    });
    expect(result).toEqual({ outcome: "too-many-redirects", url: `${serverOrigin}/loop` });
    expect(requestLog).toHaveLength(4); // the original request plus 3 redirects
  });
});

describe("probeLink — direct internal links", () => {
  const deniedLinks: Array<{ url: string; matchedRange: string; note: string }> = [
    { url: "http://127.0.0.1/", matchedRange: "127.0.0.0/8", note: "IPv4 loopback" },
    { url: "http://[::1]/", matchedRange: "::1/128", note: "IPv6 loopback" },
    { url: "http://[0::1]/", matchedRange: "::1/128", note: "IPv6 loopback, alternate spelling" },
    { url: "http://[::]/", matchedRange: "::/128", note: "IPv6 unspecified" },
    {
      url: "http://[::ffff:127.0.0.1]/",
      matchedRange: "127.0.0.0/8",
      note: "IPv4-mapped loopback",
    },
    {
      url: "http://[::ffff:169.254.169.254]/",
      matchedRange: "169.254.0.0/16",
      note: "IPv4-mapped metadata",
    },
    { url: "http://[fe80::1]/", matchedRange: "fe80::/10", note: "IPv6 link-local" },
    { url: "http://[fc00::1]/", matchedRange: "fc00::/7", note: "IPv6 ULA" },
    { url: "http://[fd12:3456::1]/", matchedRange: "fc00::/7", note: "IPv6 ULA (fd00::/8)" },
    { url: "http://100.64.0.1/", matchedRange: "100.64.0.0/10", note: "CGNAT / Tailscale" },
    { url: "http://10.0.0.1/", matchedRange: "10.0.0.0/8", note: "RFC1918" },
    { url: "http://0.0.0.0/", matchedRange: "0.0.0.0/8", note: "this-host" },
  ];

  for (const { url, matchedRange, note } of deniedLinks) {
    it(`does not probe ${note} (${url})`, async () => {
      const result = await probeLink(url, { allowlist: [], timeoutMs: PROBE_TIMEOUT_MS });
      expect(result).toMatchObject({ outcome: "blocked", reason: "denied-range", matchedRange });
    });
  }

  it("does not probe a host name that resolves to any private address", async () => {
    const mixedLookup: LookupAll = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    const result = await probeLink("http://mixed.test/", {
      allowlist: [],
      timeoutMs: PROBE_TIMEOUT_MS,
      lookupAll: mixedLookup,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "denied-range", ip: "10.0.0.5" });
  });
});

describe("probeLink — embedded credentials", () => {
  // node:http would turn userinfo into a Basic Authorization header.
  const credentialedLinks = [
    { userinfo: "user:secret@", note: "username and password" },
    { userinfo: "user@", note: "username only" },
    { userinfo: ":secret@", note: "password only" },
  ];

  for (const { userinfo, note } of credentialedLinks) {
    it(`does not probe a link with ${note}`, async () => {
      const credentialedUrl = `http://${userinfo}127.0.0.1:${serverPort}/ok`;
      const result = await probeLink(credentialedUrl, {
        allowlist: PUBLIC_ALLOWLIST,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      expect(result).toEqual({
        outcome: "blocked",
        url: credentialedUrl,
        reason: "unsupported-url",
      });
      expect(requestLog).toHaveLength(0);
    });
  }
});

describe("probeLink — DNS failure fails closed", () => {
  it("does not probe when the lookup errors", async () => {
    const failingLookup: LookupAll = async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    };
    const result = await probeLink(`http://nxdomain.test:${serverPort}/ok`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
      lookupAll: failingLookup,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "resolution-failed" });
    expect(requestLog).toHaveLength(0);
  });

  it("does not probe when the lookup returns no answers", async () => {
    const emptyLookup: LookupAll = async () => [];
    const result = await probeLink(`http://empty.test:${serverPort}/ok`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
      lookupAll: emptyLookup,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "resolution-failed" });
    expect(requestLog).toHaveLength(0);
  });

  it("stops a redirect whose target does not resolve", async () => {
    const lookupFailingForTarget: LookupAll = async (hostname) => {
      if (hostname === "gone.test") throw new Error("ENOTFOUND");
      return [{ address: "127.0.0.1", family: 4 }];
    };
    const result = await probeLink(redirectTo("http://gone.test/"), {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: PROBE_TIMEOUT_MS,
      lookupAll: lookupFailingForTarget,
    });
    expect(result).toMatchObject({
      outcome: "blocked",
      url: "http://gone.test/",
      reason: "resolution-failed",
    });
  });
});

describe("probeLink — timeout", () => {
  it("returns a failed outcome when the server never answers", async () => {
    const result = await probeLink(`${serverOrigin}/hang`, {
      allowlist: PUBLIC_ALLOWLIST,
      timeoutMs: 200,
    });
    expect(result).toEqual({ outcome: "failed", url: `${serverOrigin}/hang`, error: "timeout" });
  });

  it("bounds a DNS lookup that never settles", async () => {
    const hangingLookup: LookupAll = () => new Promise(() => {});
    const result = await probeLink("http://slow-dns.test/", {
      allowlist: [],
      timeoutMs: 200,
      lookupAll: hangingLookup,
    });
    expect(result).toMatchObject({ outcome: "failed", error: "timeout" });
  });
});

describe("Auditor links category — SSRF guard wiring", () => {
  function fakePageWithLinks(hrefs: string[]): Page {
    const linkData = hrefs.map((href) => ({ href, text: href }));
    return { evaluate: vi.fn(async () => linkData) } as unknown as Page;
  }
  const unusedSession = {} as CDPSession;

  it("reports broken allowed links and never requests a redirect into IMDS", async () => {
    const auditor = new Auditor({ allowPrivateNetworks: PUBLIC_ALLOWLIST });
    const page = fakePageWithLinks([
      `${serverOrigin}/missing`,
      redirectTo("http://169.254.169.254/latest/meta-data/"),
    ]);

    const auditResult = await auditor.audit(page, unusedSession, ["links"]);

    expect(auditResult.findings).toHaveLength(1);
    expect(auditResult.findings[0]).toMatchObject({
      category: "links",
      severity: "warning",
      message: `Broken link (HTTP 404): ${serverOrigin}/missing`,
    });
    expect(requestLog.map((entry) => entry.path).sort()).toEqual(["/missing", "/redirect"]);
  });

  it("denies every private range by default (no allowlist)", async () => {
    const auditor = new Auditor();
    const page = fakePageWithLinks([`${serverOrigin}/missing`]);

    const auditResult = await auditor.audit(page, unusedSession, ["links"]);

    expect(auditResult.findings).toHaveLength(0);
    expect(requestLog).toHaveLength(0);
  });
});
