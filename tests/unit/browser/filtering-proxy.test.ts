/**
 * The in-process SSRF filtering proxy, driven directly over loopback sockets
 * (no browser). The end-to-end guard behaviour through Chromium is covered in
 * tests/integration/remote-ssrf.test.ts.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import {
  BoundedTtlCache,
  splitAuthority,
  startFilteringProxy,
  type FilteringProxyHandle,
} from "../../../src/browser/filtering-proxy.js";
import type { LookupAll, NavigationDenyInfo } from "../../../src/browser/navigation-guard.js";
import { pollUntil } from "../../helpers/poll.js";

const silentLogger = { debug: () => {}, warn: () => {}, error: () => {} };
const LOOPBACK_ALLOWLIST = ["127.0.0.0/8", "::1/128"];

/** Whether this machine can bind the IPv6 loopback address at all. */
async function detectIpv6Loopback(): Promise<boolean> {
  return new Promise((resolve) => {
    const probeServer = net.createServer();
    probeServer.once("error", () => resolve(false));
    probeServer.listen(0, "::1", () => probeServer.close(() => resolve(true)));
  });
}

interface OriginServer {
  port: number;
  requests: http.IncomingMessage[];
  close: () => Promise<void>;
}

async function startOriginServer(
  bindAddress: string,
  handler: http.RequestListener = (request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`hello from ${request.headers.host}`);
  },
): Promise<OriginServer> {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((request, response) => {
    requests.push(request);
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, bindAddress, resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ProxiedResponse {
  statusCode: number;
  body: string;
}

/** Send an absolute-form request through the proxy, as Chromium does. */
function requestThroughProxy(
  proxy: FilteringProxyHandle,
  absoluteUrl: string,
  extraHeaders: Record<string, string> = {},
): Promise<ProxiedResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: proxy.host,
        port: proxy.port,
        method: "GET",
        path: absoluteUrl,
        headers: { host: new URL(absoluteUrl).host, ...extraHeaders },
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            statusCode: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/** Write raw bytes to the proxy and collect what comes back until it closes or goes quiet. */
function rawExchange(proxy: FilteringProxyHandle, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxy.port, proxy.host, () => socket.write(payload));
    let received = "";
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (quietTimer) clearTimeout(quietTimer);
      socket.destroy();
      resolve(received);
    };
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf-8");
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, 200);
    });
    socket.on("close", finish);
    socket.on("error", reject);
  });
}

describe("filtering proxy", () => {
  let ipv6LoopbackAvailable = false;
  let proxy: FilteringProxyHandle | undefined;
  const openOrigins: OriginServer[] = [];
  const denials: NavigationDenyInfo[] = [];

  async function startProxy(
    options: { allowlist?: string[]; lookupAll?: LookupAll } = {},
  ): Promise<FilteringProxyHandle> {
    proxy = await startFilteringProxy({
      allowlist: options.allowlist ?? LOOPBACK_ALLOWLIST,
      onDeny: (info) => denials.push(info),
      logger: silentLogger,
      ...(options.lookupAll ? { lookupAll: options.lookupAll } : {}),
    });
    return proxy;
  }

  async function startOrigin(
    bindAddress: string,
    handler?: http.RequestListener,
  ): Promise<OriginServer> {
    const origin = await startOriginServer(bindAddress, handler);
    openOrigins.push(origin);
    return origin;
  }

  beforeAll(async () => {
    ipv6LoopbackAvailable = await detectIpv6Loopback();
  });

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    await Promise.all(openOrigins.splice(0).map((origin) => origin.close()));
    denials.length = 0;
  });

  describe("plain HTTP", () => {
    it("forwards to an allowlisted IPv4 literal and keeps the Host header", async () => {
      const origin = await startOrigin("127.0.0.1");
      const activeProxy = await startProxy();

      const response = await requestThroughProxy(
        activeProxy,
        `http://127.0.0.1:${origin.port}/page`,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(`hello from 127.0.0.1:${origin.port}`);
      expect(origin.requests[0].url).toBe("/page");
    });

    it("forwards to an allowlisted IPv6 literal", async (context) => {
      if (!ipv6LoopbackAvailable) context.skip();
      const origin = await startOrigin("::1");
      const activeProxy = await startProxy();

      // Before the fix the proxy passed "[::1]" as the connect host, the
      // lookup failed with ENOTFOUND, and every such request came back 502.
      const response = await requestThroughProxy(activeProxy, `http://[::1]:${origin.port}/page`);

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(`hello from [::1]:${origin.port}`);
    });

    it("forwards to a hostname that resolves to an IPv6 address", async (context) => {
      if (!ipv6LoopbackAvailable) context.skip();
      const origin = await startOrigin("::1");
      const lookupAll: LookupAll = async () => [{ address: "::1", family: 6 }];
      const activeProxy = await startProxy({ lookupAll });

      const response = await requestThroughProxy(
        activeProxy,
        `http://ipv6-only.test:${origin.port}/page`,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(`hello from ipv6-only.test:${origin.port}`);
    });

    it("does not forward headers addressed to the proxy", async () => {
      const origin = await startOrigin("127.0.0.1");
      const activeProxy = await startProxy();

      await requestThroughProxy(activeProxy, `http://127.0.0.1:${origin.port}/`, {
        "proxy-authorization": "Basic c2VjcmV0",
        "proxy-connection": "keep-alive",
        "x-kept": "yes",
      });

      const forwardedHeaders = origin.requests[0].headers;
      expect(forwardedHeaders["proxy-authorization"]).toBeUndefined();
      expect(forwardedHeaders["proxy-connection"]).toBeUndefined();
      expect(forwardedHeaders["x-kept"]).toBe("yes");
    });

    it("refuses a denied address by dropping the connection and reports it", async () => {
      const origin = await startOrigin("127.0.0.1");
      const activeProxy = await startProxy({ allowlist: [] });

      await expect(
        requestThroughProxy(activeProxy, `http://127.0.0.1:${origin.port}/secret`),
      ).rejects.toThrow();

      expect(origin.requests).toHaveLength(0);
      expect(denials).toHaveLength(1);
      expect(denials[0].ip).toBe("127.0.0.1");
    });

    it("stops the upstream request when the client goes away mid-response", async () => {
      let upstreamConnectionClosed = false;
      const origin = await startOrigin("127.0.0.1", (request) => {
        // Never answer: the request stays open until someone closes it.
        request.socket.on("close", () => {
          upstreamConnectionClosed = true;
        });
      });
      const activeProxy = await startProxy();

      const clientSocket = net.connect(activeProxy.port, activeProxy.host);
      await new Promise<void>((resolve) => clientSocket.once("connect", resolve));
      clientSocket.write(
        `GET http://127.0.0.1:${origin.port}/slow HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\n\r\n`,
      );
      await pollUntil(() => origin.requests.length === 1, {
        message: "the proxy never forwarded the request upstream",
      });
      expect(upstreamConnectionClosed).toBe(false);

      clientSocket.destroy();

      await pollUntil(() => upstreamConnectionClosed, {
        message: "the upstream request was left open after the client disconnected",
      });
    });
  });

  describe("CONNECT", () => {
    it("tunnels to an allowlisted IPv6 literal", async (context) => {
      if (!ipv6LoopbackAvailable) context.skip();
      const origin = await startOrigin("::1");
      const activeProxy = await startProxy();

      const received = await rawExchange(
        activeProxy,
        `CONNECT [::1]:${origin.port} HTTP/1.1\r\nHost: [::1]:${origin.port}\r\n\r\n` +
          `GET /tunnelled HTTP/1.1\r\nHost: [::1]:${origin.port}\r\nConnection: close\r\n\r\n`,
      );

      expect(received).toContain("200 Connection Established");
      expect(received).toContain(`hello from [::1]:${origin.port}`);
    });

    it.each(["[::1", "[::1]443", "[]:443", ":443"])(
      "answers 400 to the malformed authority %s",
      async (malformedAuthority) => {
        const activeProxy = await startProxy();

        const received = await rawExchange(
          activeProxy,
          `CONNECT ${malformedAuthority} HTTP/1.1\r\nHost: example.test\r\n\r\n`,
        );

        expect(received).toContain("400 Bad Request");
        expect(denials).toHaveLength(0);
      },
    );
  });

  describe("ws:// upgrade", () => {
    it("replays the handshake without the headers addressed to the proxy", async () => {
      let handshakeSeenByOrigin = "";
      const rawOrigin = net.createServer((socket) => {
        socket.on("data", (chunk: Buffer) => {
          handshakeSeenByOrigin += chunk.toString("utf-8");
          if (handshakeSeenByOrigin.includes("\r\n\r\n")) {
            socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
          }
        });
      });
      await new Promise<void>((resolve) => rawOrigin.listen(0, "127.0.0.1", resolve));
      const originPort = (rawOrigin.address() as AddressInfo).port;
      try {
        const activeProxy = await startProxy();

        const received = await rawExchange(
          activeProxy,
          `GET http://127.0.0.1:${originPort}/socket?room=1 HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${originPort}\r\n` +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n" +
            "Proxy-Authorization: Basic c2VjcmV0\r\n" +
            "Proxy-Connection: keep-alive\r\n\r\n",
        );

        expect(received).toContain("101 Switching Protocols");
        expect(handshakeSeenByOrigin).toContain("GET /socket?room=1 HTTP/1.1");
        expect(handshakeSeenByOrigin).toContain("Upgrade: websocket");
        expect(handshakeSeenByOrigin).toContain("Connection: Upgrade");
        expect(handshakeSeenByOrigin).toContain("Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==");
        expect(handshakeSeenByOrigin.toLowerCase()).not.toContain("proxy-");
      } finally {
        await new Promise<void>((resolve) => rawOrigin.close(() => resolve()));
      }
    });
  });
});

describe("splitAuthority", () => {
  it.each([
    ["example.test:8443", { host: "example.test", port: 8443 }],
    ["example.test", { host: "example.test", port: 443 }],
    ["[2001:db8::1]:8443", { host: "2001:db8::1", port: 8443 }],
    ["[::1]", { host: "::1", port: 443 }],
  ])("splits %s", (authority, expected) => {
    expect(splitAuthority(authority)).toEqual(expected);
  });

  it.each(["[::1", "[::1]443", "[]:443", ":443", ""])("rejects %j", (authority) => {
    expect(splitAuthority(authority)).toBeNull();
  });
});

describe("BoundedTtlCache", () => {
  function createCache(maxEntries: number, ttlMs: number) {
    let currentTime = 1_000;
    const cache = new BoundedTtlCache<string>(maxEntries, ttlMs, () => currentTime);
    return {
      cache,
      advance: (elapsedMs: number) => {
        currentTime += elapsedMs;
      },
    };
  }

  it("returns a value until it expires, then forgets it", () => {
    const { cache, advance } = createCache(10, 5_000);
    cache.set("a.test", "first");

    advance(4_999);
    expect(cache.get("a.test")).toBe("first");

    advance(1);
    expect(cache.get("a.test")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("never holds more than its limit, however many hosts are written", () => {
    const { cache } = createCache(100, 5_000);

    for (let hostIndex = 0; hostIndex < 10_000; hostIndex++) {
      cache.set(`host-${hostIndex}.test`, "value");
    }

    expect(cache.size).toBe(100);
    // The most recent writes survive; the oldest were evicted.
    expect(cache.get("host-9999.test")).toBe("value");
    expect(cache.get("host-0.test")).toBeUndefined();
  });

  it("sweeps expired entries before evicting live ones", () => {
    const { cache, advance } = createCache(3, 5_000);
    cache.set("stale-1.test", "stale");
    cache.set("stale-2.test", "stale");
    advance(4_000);
    cache.set("live.test", "live");
    advance(2_000); // the two stale entries are now past their TTL

    cache.set("new.test", "new");

    expect(cache.size).toBe(2);
    expect(cache.get("live.test")).toBe("live");
    expect(cache.get("new.test")).toBe("new");
  });

  it("refreshes the age of a key that is written again", () => {
    const { cache } = createCache(2, 5_000);
    cache.set("first.test", "1");
    cache.set("second.test", "2");
    cache.set("first.test", "1 again");

    cache.set("third.test", "3");

    expect(cache.get("second.test")).toBeUndefined();
    expect(cache.get("first.test")).toBe("1 again");
    expect(cache.get("third.test")).toBe("3");
  });
});
