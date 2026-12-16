/**
 * Host-side link probe for `charlotte_dev_audit`'s link checker.
 *
 * The link checker runs from the Node host process, not the browser sandbox,
 * and the URLs it probes come from the audited page. Without a guard, a page
 * could make Charlotte request internal services (cloud metadata at
 * 169.254.169.254, localhost admin endpoints, the LAN). This module makes the
 * probe safe by reusing the navigation guard's classifier
 * ({@link resolveAndClassifyHost}) instead of a separate IP parser:
 *
 * - Every hop is classified on its **resolved** IP, so IPv4-mapped IPv6,
 *   NAT64, IPv6 ULA/link-local, CGNAT and every other range in the deny-set
 *   are covered, however the host is spelled.
 * - The connection is **pinned** to the IP that was classified (a custom
 *   `lookup` that returns only that address), so a second DNS answer cannot
 *   swap in a private IP between the check and the connect (DNS rebinding).
 * - Redirects are followed **manually**, up to a hop cap, and each target is
 *   classified before it is requested. A public link that 302s to an internal
 *   host is stopped at the redirect.
 * - DNS failures **fail closed**: the link is not probed.
 * - URLs with embedded credentials (`http://user:pass@host/`) are refused at
 *   every hop; `node:http` would otherwise send them as a Basic
 *   `Authorization` header.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { resolveAndClassifyHost, type LookupAll } from "../browser/navigation-guard.js";
import { PACKAGE_VERSION } from "../version.js";

/** Default number of redirects followed before giving up. */
export const DEFAULT_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Sent on every probe. `node:http` sends no User-Agent by default, and some
 * sites (e.g. Wikipedia, Reddit) answer a UA-less request with 403, which the
 * audit would report as a broken link.
 */
export const LINK_PROBE_USER_AGENT = `Charlotte-dev-audit/${PACKAGE_VERSION} (+https://github.com/TickTockBent/charlotte)`;

export interface LinkProbeOptions {
  /** CIDR carve-outs from the deny-set (config `allowPrivateNetworks`). */
  allowlist: string[];
  /** Overall budget for the probe, all hops included. */
  timeoutMs: number;
  /** Redirects followed before the probe stops. Default {@link DEFAULT_MAX_REDIRECTS}. */
  maxRedirects?: number;
  /** DNS lookup override, for tests. Defaults to the guard's real lookup. */
  lookupAll?: LookupAll;
}

export type LinkProbeResult =
  /** A non-redirect response was received from an allowed host. */
  | { outcome: "checked"; status: number; finalUrl: string }
  /** A hop was refused before any request was sent to it. */
  | {
      outcome: "blocked";
      url: string;
      reason: "denied-range" | "resolution-failed" | "unsupported-url";
      ip?: string;
      matchedRange?: string;
    }
  /** The redirect chain was longer than the hop cap. */
  | { outcome: "too-many-redirects"; url: string }
  /** Network error or timeout. */
  | { outcome: "failed"; url: string; error: string };

interface HeadResponse {
  status: number;
  location?: string;
}

/**
 * Send one HEAD request to `targetUrl`, connecting only to `pinnedIp`. TLS
 * still verifies against the URL's hostname; only the address is fixed.
 */
function headRequestPinned(
  targetUrl: URL,
  pinnedIp: string,
  signal: AbortSignal,
): Promise<HeadResponse> {
  const transport = targetUrl.protocol === "https:" ? https : http;
  const pinnedFamily = net.isIPv6(pinnedIp) ? 6 : 4;

  // Node calls lookup with `all: true` when autoSelectFamily is on, and with a
  // single-answer callback otherwise. Both return only the vetted address.
  const pinnedLookup = ((
    _hostname: string,
    lookupOptions: { all?: boolean },
    callback: (...callbackArgs: unknown[]) => void,
  ) => {
    if (lookupOptions?.all) {
      callback(null, [{ address: pinnedIp, family: pinnedFamily }]);
    } else {
      callback(null, pinnedIp, pinnedFamily);
    }
  }) as unknown as net.LookupFunction;

  return new Promise((resolve, reject) => {
    const request = transport.request(
      targetUrl,
      {
        method: "HEAD",
        agent: false,
        signal,
        lookup: pinnedLookup,
        headers: { "User-Agent": LINK_PROBE_USER_AGENT, Accept: "*/*" },
      },
      (response) => {
        const locationHeader = response.headers.location;
        resolve({ status: response.statusCode ?? 0, location: locationHeader });
        response.resume();
        request.destroy();
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/** Follow `startUrl` hop by hop, classifying each hop before requesting it. */
async function followRedirectsGuarded(
  startUrl: string,
  options: LinkProbeOptions,
  signal: AbortSignal,
): Promise<LinkProbeResult> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentUrl = startUrl;

  for (let hopIndex = 0; hopIndex <= maxRedirects; hopIndex++) {
    // The overall timer has already resolved the result; don't spend a DNS
    // lookup or a request on a hop nobody will see.
    if (signal.aborted) {
      return { outcome: "failed", url: currentUrl, error: "timeout" };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(currentUrl);
    } catch {
      return { outcome: "blocked", url: currentUrl, reason: "unsupported-url" };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { outcome: "blocked", url: currentUrl, reason: "unsupported-url" };
    }
    // Embedded credentials would become a Basic Authorization header.
    if (parsedUrl.username !== "" || parsedUrl.password !== "") {
      return { outcome: "blocked", url: currentUrl, reason: "unsupported-url" };
    }

    const classification = await resolveAndClassifyHost(
      parsedUrl.hostname,
      options.allowlist,
      options.lookupAll, // undefined falls back to the real DNS lookup
    );
    if (classification.denied || !classification.ip) {
      return {
        outcome: "blocked",
        url: currentUrl,
        reason: classification.reason ?? "resolution-failed",
        ...(classification.ip ? { ip: classification.ip } : {}),
        ...(classification.matchedRange ? { matchedRange: classification.matchedRange } : {}),
      };
    }

    let response: HeadResponse;
    try {
      response = await headRequestPinned(parsedUrl, classification.ip, signal);
    } catch (error: unknown) {
      return {
        outcome: "failed",
        url: currentUrl,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (REDIRECT_STATUSES.has(response.status) && response.location) {
      try {
        currentUrl = new URL(response.location, currentUrl).href;
      } catch {
        return { outcome: "blocked", url: response.location, reason: "unsupported-url" };
      }
      continue;
    }

    return { outcome: "checked", status: response.status, finalUrl: currentUrl };
  }

  return { outcome: "too-many-redirects", url: currentUrl };
}

/**
 * Probe a link with HEAD under the SSRF guard. Never throws. A link is only
 * reported as `checked` when every hop resolved to an allowed address.
 */
export async function probeLink(url: string, options: LinkProbeOptions): Promise<LinkProbeResult> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  // The timer also bounds DNS, which the abort signal does not reach.
  const timeoutPromise = new Promise<LinkProbeResult>((resolve) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      resolve({ outcome: "failed", url, error: "timeout" });
    }, options.timeoutMs);
  });

  try {
    return await Promise.race([
      followRedirectsGuarded(url, options, controller.signal),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}
