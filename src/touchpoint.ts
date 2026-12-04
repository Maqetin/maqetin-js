// What the web client and the server cookie helper share about a touchpoint: the click ids and UTM parameters of a
// landing URL, and the first-party cookies that keep them (`mq_aid`, `mq_tp`, Meta's `_fbc`).

/** The click ids the SDK captures, exact case, in the order of the wire schema. Yahoo has no documented one. */
export const CLICK_ID_KEYS = [
  'gclid',
  'gbraid',
  'wbraid',
  'dclid',
  'fbclid',
  'ttclid',
  'li_fat_id',
  'ScCid',
  'msclkid',
  'twclid',
  'rdt_cid',
  'epik',
  'tblci',
  'dicbo',
] as const;

export type ClickIdKey = (typeof CLICK_ID_KEYS)[number];
export type ClickIds = Partial<Record<ClickIdKey, string>>;

/** The UTM parameters of a URL, under the names `context.campaign` gives them. */
export interface Utm {
  source?: string;
  medium?: string;
  name?: string;
  term?: string;
  content?: string;
}

/** What a landing URL carries: its UTM parameters and its click ids, each only when present. */
export interface Landing extends Utm {
  clickIds?: ClickIds;
}

const UTM = {
  utm_source: 'source',
  utm_medium: 'medium',
  utm_campaign: 'name',
  utm_term: 'term',
  utm_content: 'content',
} as const;

/** The caps of the wire schema: a UTM value is cut, a click id over its cap is left out (a cut id matches nothing). */
const UTM_CAP = 100;
export const CLICK_ID_CAP = 256;

const CLICK_ID_SET: ReadonlySet<string> = new Set(CLICK_ID_KEYS);

export function isClickIdKey(key: string): key is ClickIdKey {
  return CLICK_ID_SET.has(key);
}

function decode(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return undefined; // a bad escape: that one value is left out
  }
}

/** The pairs of a query string (`a=1&b=2`), decoded; a pair with a bad escape is left out. */
function pairs(query: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const at = pair.indexOf('=');
    const key = decode(at < 0 ? pair : pair.slice(0, at));
    const value = decode(at < 0 ? '' : pair.slice(at + 1));
    if (key !== undefined && value !== undefined) out.push([key, value]);
  }
  return out;
}

/**
 * The UTM parameters and click ids of a URL's query (never of its fragment), or nothing when it has none. Names are
 * matched in exact case (`GCLID` is not `gclid`); values are kept as received. The first value of a name wins.
 */
export function landingFromUrl(href: string): Landing | undefined {
  const query = href.split('#', 1)[0]?.split('?').slice(1).join('?');
  if (query === undefined || query === '') return undefined;
  const landing: Landing = {};
  const clickIds: ClickIds = {};
  for (const [key, value] of pairs(query)) {
    if (value === '') continue;
    if (Object.hasOwn(UTM, key)) {
      const name = UTM[key as keyof typeof UTM];
      if (landing[name] === undefined) landing[name] = value.slice(0, UTM_CAP);
    } else if (isClickIdKey(key) && clickIds[key] === undefined && value.length <= CLICK_ID_CAP) {
      clickIds[key] = value;
    }
  }
  if (Object.keys(clickIds).length > 0) landing.clickIds = clickIds;
  return Object.keys(landing).length > 0 ? landing : undefined;
}

/** The anonymous id cookie: 395 days, about the 13-month tracer life CNIL recommends. */
export const MQ_AID = 'mq_aid';
export const MQ_AID_MAX_AGE = 395 * 24 * 60 * 60;
/** The click id cookie: 90 days, the longest any platform accepts a click id. */
export const MQ_TP = 'mq_tp';
export const MQ_TP_MAX_AGE = 90 * 24 * 60 * 60;
/** Meta's click cookie, in Meta's documented form `fb.<subdomainIndex>.<creationTimeMs>.<fbclid>`. */
export const FBC = '_fbc';
export const FBC_MAX_AGE = 90 * 24 * 60 * 60;

/** The click ids of a touchpoint, when they were captured (ms since the epoch), and whether the web SDK sent them. */
export interface StoredTouchpoint {
  clickIds: ClickIds;
  capturedAtMs: number;
  sent?: true;
}

/**
 * The `mq_tp` value: the click ids as query pairs in `CLICK_ID_KEYS` order, then `t=<capture time in ms>`, then `s=1`
 * once the web SDK has sent them (the server helper never writes it). Every character is one a cookie value may hold
 * (no space, comma, semicolon, quote or backslash), and every language decodes it with its URL query parser. Example:
 * `gclid=Cj0K&fbclid=IwAR0&t=1792749600000`.
 */
export function encodeTouchpoint(tp: StoredTouchpoint): string {
  const parts: string[] = [];
  for (const key of CLICK_ID_KEYS) {
    const value = tp.clickIds[key];
    if (value !== undefined) parts.push(`${key}=${encodeURIComponent(value)}`);
  }
  parts.push(`t=${Math.floor(tp.capturedAtMs)}`);
  if (tp.sent === true) parts.push('s=1');
  return parts.join('&');
}

/** False for a string `encodeURIComponent` refuses (a lone surrogate, which only stored garbage holds). */
function encodable(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

/** An `mq_tp` value read back, or nothing when it holds no click id or no valid time (an old or foreign value). */
export function decodeTouchpoint(value: string | undefined): StoredTouchpoint | undefined {
  if (value === undefined || value === '') return undefined;
  const clickIds: ClickIds = {};
  let capturedAtMs: number | undefined;
  let sent = false;
  for (const [key, v] of pairs(value)) {
    if (key === 's') sent = v === '1';
    else if (key === 't') {
      const t = /^\d{1,15}$/.test(v) ? Number(v) : Number.NaN;
      if (Number.isSafeInteger(t)) capturedAtMs = t;
    } else if (
      isClickIdKey(key) &&
      v !== '' &&
      v.length <= CLICK_ID_CAP &&
      clickIds[key] === undefined &&
      encodable(v)
    ) {
      clickIds[key] = v;
    }
  }
  if (capturedAtMs === undefined || Object.keys(clickIds).length === 0) return undefined;
  return sent ? { clickIds, capturedAtMs, sent } : { clickIds, capturedAtMs };
}

const MAX_AGE_MS = MQ_TP_MAX_AGE * 1_000;
const CLOCK_SKEW_MS = 24 * 60 * 60 * 1_000;

/** A touchpoint at most 90 days old. A capture time a day ahead is a clock that runs fast; further ahead it is garbage. */
export function isFresh(tp: StoredTouchpoint | undefined, nowMs: number): tp is StoredTouchpoint {
  return (
    tp !== undefined &&
    nowMs - tp.capturedAtMs <= MAX_AGE_MS &&
    tp.capturedAtMs - nowMs <= CLOCK_SKEW_MS
  );
}

/** True when two sets of click ids hold the same names and values. */
export function sameClickIds(a: ClickIds, b: ClickIds): boolean {
  return CLICK_ID_KEYS.every((key) => a[key] === b[key]);
}

/** The cookies of a `Cookie` header (or `document.cookie`), by name. The first cookie of a name wins, as browsers send the most specific first. */
export function parseCookies(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (name === '' || Object.hasOwn(out, name)) continue;
    let value = part.slice(at + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    out[name] = value;
  }
  return out;
}

export interface CookieAttributes {
  maxAgeSeconds: number;
  /** The registrable domain for cross-subdomain identity; absent: a host-only cookie. */
  domain?: string;
  secure: boolean;
}

/** RFC 6265 cookie-octets: no control character, space, `"`, `,`, `;` or `\\`, so a value cannot add an attribute. */
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;

export function isCookieValue(value: string): boolean {
  return COOKIE_VALUE.test(value);
}

/** A cookie as `Set-Cookie` (or `document.cookie`) takes it: `SameSite=Lax`, path `/`, never `HttpOnly` (the web SDK reads it). */
export function serializeCookie(name: string, value: string, attrs: CookieAttributes): string {
  // a decoded click id or a stored id could hold `;` and add an attribute: refused, never written
  if (value !== '' && !isCookieValue(value))
    throw new Error(`maqetin-js: not a cookie value for ${name}`);
  let out = `${name}=${value}; Max-Age=${Math.floor(attrs.maxAgeSeconds)}; Path=/`;
  if (attrs.domain !== undefined) out += `; Domain=${attrs.domain}`;
  out += '; SameSite=Lax';
  if (attrs.secure) out += '; Secure';
  return out;
}
