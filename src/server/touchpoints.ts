// The server's half of touchpoint capture: on the landing request, read the click ids and UTM parameters, and answer
// the first-party cookies that keep them. A cookie the site's own server sets outlives one a script sets in Safari.
import {
  type ClickIds,
  decodeTouchpoint,
  encodeTouchpoint,
  FBC,
  FBC_MAX_AGE,
  isCookieValue,
  isFresh,
  type Landing,
  landingFromUrl,
  MQ_AID,
  MQ_AID_MAX_AGE,
  MQ_TP,
  MQ_TP_MAX_AGE,
  parseCookies,
  sameClickIds,
  serializeCookie,
} from '../touchpoint.js';

export type { ClickIds, Landing };

/** The request the helper reads: its absolute URL and its headers. A Web `Request` fits. */
export interface TouchpointRequest {
  url: string;
  headers: { get(name: string): string | null | undefined };
}

export interface TouchpointOptions {
  /**
   * The visitor's choices. A purpose allows its cookies when `granted`, or in an opt-out jurisdiction unless `denied`.
   * `analytics` keeps `mq_aid` (and allows `send`); `adStorage` keeps `mq_tp` and `_fbc`. Without `analytics`, `mq_aid`
   * follows `adStorage`.
   */
  consent?: {
    analytics?: 'granted' | 'denied' | 'unset';
    adStorage?: 'granted' | 'denied' | 'unset';
  };
  /** `opt-out` (for example most US states): cookies are written until the visitor denies. Default `opt-in`. */
  jurisdiction?: 'opt-in' | 'opt-out';
  /** The registrable domain (`example.com`) to share the cookies across subdomains. Default: host-only cookies. */
  domain?: string;
  /** Also queue the touchpoint as a `page.viewed` for the visitor. Only with analytics consent; click ids only with ad storage. */
  send?: boolean;
}

export interface TouchpointResult {
  /** The visitor's `mq_aid`, kept or new. Absent without analytics consent. */
  anonymousId?: string;
  /** The click ids of the request URL. Reading the URL stores nothing, so they are returned without consent too. */
  clickIds?: ClickIds;
  /** The UTM parameters of the request URL (and its click ids), under `context.campaign`'s names. */
  campaign?: Landing;
  /** The `Set-Cookie` header values to send with the response, one header each. Empty when nothing is written. */
  setCookies: string[];
}

export interface TouchpointInput {
  url: string;
  cookieHeader: string | null;
  analytics?: 'granted' | 'denied' | 'unset' | undefined;
  adStorage?: 'granted' | 'denied' | 'unset' | undefined;
  jurisdiction?: 'opt-in' | 'opt-out' | undefined;
  domain?: string | undefined;
  nowMs: number;
  newAnonymousId: () => string;
}

export interface CookieWrite {
  name: string;
  value: string;
  domain?: string;
}

export interface TouchpointCookies {
  anonymousId?: string;
  campaign?: Landing;
  clickIds?: ClickIds;
  /** Whether ad storage allows the click ids to be kept and sent. */
  adAllowed: boolean;
  writes: CookieWrite[];
  setCookies: string[];
  /** The request URL when it is absolute http(s). */
  parsed?: ParsedUrl;
  /** When the touchpoint `mq_tp` now holds was captured (ms), when one was written. */
  capturedAtMs?: number;
}

/** The parts of a parsed URL the helper reads. This source loads no DOM or Node types, so `URL` is reached this way. */
export interface ParsedUrl {
  href: string;
  origin: string;
  protocol: string;
  hostname: string;
  pathname: string;
}

const UrlCtor = (globalThis as unknown as { URL?: new (url: string) => ParsedUrl }).URL;

const MAX_AID = 64;
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

const MAX_AGE: Record<string, number> = {
  [MQ_AID]: MQ_AID_MAX_AGE,
  [MQ_TP]: MQ_TP_MAX_AGE,
  [FBC]: FBC_MAX_AGE,
};

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_AID && isCookieValue(value);
}

/** The request URL when it is absolute http(s), else nothing: a path alone carries no host to count `_fbc` from. */
export function absoluteUrl(url: unknown): ParsedUrl | undefined {
  if (typeof url !== 'string' || UrlCtor === undefined) return undefined;
  try {
    const parsed = new UrlCtor(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The cookie domain without a leading dot, lower case; a value that is not a host name is ignored. */
function cookieDomain(domain: unknown): string | undefined {
  if (typeof domain !== 'string') return undefined;
  const d = domain.replace(/^\./, '').toLowerCase();
  return HOSTNAME.test(d) ? d : undefined;
}

/** Meta's subdomain index: the labels of the cookie's domain minus one (`example.com` 1, `www.example.com` 2). */
function subdomainIndex(host: string): number {
  return Math.max(0, host.split('.').length - 1);
}

type Choice = 'granted' | 'denied' | 'unset' | undefined;

/** A known answer as given; anything else a caller passes (`false`, `null`, `'no'`) counts as `denied`. */
function choiceOf(value: unknown): Choice {
  if (value === undefined) return undefined;
  return value === 'granted' || value === 'denied' || value === 'unset' ? value : 'denied';
}

function allows(choice: Choice, jurisdiction: TouchpointInput['jurisdiction']): boolean {
  return choice === 'granted' || (jurisdiction === 'opt-out' && choice !== 'denied');
}

/**
 * What the landing request carries and the cookies to answer with. `mq_aid` needs analytics consent (ad storage when
 * `analytics` is not given); `mq_tp` and `_fbc` need ad storage. A purpose is allowed when granted, or in an opt-out
 * jurisdiction unless denied. Order of writes: `mq_aid`, `mq_tp`, `_fbc`.
 */
export function touchpointCookies(input: TouchpointInput): TouchpointCookies {
  const parsed = absoluteUrl(input.url);
  const landing = parsed === undefined ? undefined : landingFromUrl(parsed.href);
  const clickIds = landing?.clickIds;
  const out: TouchpointCookies = {
    ...(landing === undefined ? {} : { campaign: landing }),
    ...(clickIds === undefined ? {} : { clickIds }),
    ...(parsed === undefined ? {} : { parsed }),
    adAllowed: allows(choiceOf(input.adStorage), input.jurisdiction),
    writes: [],
    setCookies: [],
  };
  const analytics = allows(
    choiceOf(input.analytics) ?? choiceOf(input.adStorage),
    input.jurisdiction,
  );
  if (!analytics && !out.adAllowed) return out;

  const domain = cookieDomain(input.domain);
  const maxAge: Record<string, number> = {};
  const write = (name: string, value: string, maxAgeSeconds?: number) => {
    out.writes.push({ name, value, ...(domain === undefined ? {} : { domain }) });
    if (maxAgeSeconds !== undefined) maxAge[name] = maxAgeSeconds;
  };
  const cookies = parseCookies(input.cookieHeader);

  const kept = cookies[MQ_AID];
  if (analytics && validId(kept)) {
    out.anonymousId = kept;
  } else if (analytics) {
    const fresh = input.newAnonymousId();
    if (validId(fresh)) {
      out.anonymousId = fresh;
      write(MQ_AID, fresh);
    }
  }

  // `mq_tp` takes the latest click ids. One that holds them already keeps its capture time and the rest of its life, and
  // is written again from here so a cookie the page wrote (capped in some browsers) becomes a server cookie
  if (clickIds !== undefined && out.adAllowed) {
    const kept = decodeTouchpoint(cookies[MQ_TP]);
    // a capture time ahead of this server's clock is not kept: the cookie would outlive the 90 days
    if (
      isFresh(kept, input.nowMs) &&
      kept.capturedAtMs <= input.nowMs &&
      sameClickIds(kept.clickIds, clickIds)
    ) {
      const left = Math.floor((kept.capturedAtMs + MQ_TP_MAX_AGE * 1000 - input.nowMs) / 1000);
      if (left > 0) {
        write(MQ_TP, encodeTouchpoint(kept), left);
        out.capturedAtMs = kept.capturedAtMs;
      }
    } else {
      write(MQ_TP, encodeTouchpoint({ clickIds, capturedAtMs: input.nowMs }));
      out.capturedAtMs = input.nowMs;
    }
    const fbclid = clickIds.fbclid;
    if (fbclid !== undefined && isCookieValue(fbclid) && parsed !== undefined) {
      const stored = cookies[FBC];
      const storedClick = stored?.split('.').slice(3).join('.');
      if (storedClick !== fbclid) {
        const host = domain ?? parsed.hostname.toLowerCase();
        write(FBC, `fb.${subdomainIndex(host)}.${Math.floor(input.nowMs)}.${fbclid}`);
      }
    }
  }

  out.setCookies = out.writes.map((w) =>
    serializeCookie(w.name, w.value, {
      maxAgeSeconds: maxAge[w.name] ?? (MAX_AGE[w.name] as number),
      ...(w.domain === undefined ? {} : { domain: w.domain }),
      secure: true,
    }),
  );
  return out;
}
