import { g } from './runtime.js';
import { isCookieValue, parseCookies, serializeCookie } from './touchpoint.js';

/** The page's first-party cookies, through `document.cookie`. Never throws, though `document.cookie` may (a sandboxed frame). */
export interface CookieJar {
  get(name: string): string | undefined;
  /** Writes a script cookie; false when the browser did not keep it (cookies blocked). */
  set(name: string, value: string, maxAgeSeconds: number): boolean;
  /**
   * Expires the cookie in every scope this page may have set it in: host-only, the host and each parent domain (not a
   * bare top-level domain), and `domain`. It reads no cookie first.
   */
  remove(name: string): void;
}

const HOST = /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/;

/** The host and each of its parent domains down to two labels; none for an IP address or a single-label host. */
function parentDomains(host: string): string[] {
  if (!HOST.test(host) || /^[\d.]+$/.test(host)) return [];
  const labels = host.split('.');
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'));
}

/** The cookie layer of a web page, or nothing outside one. It touches `document.cookie` only when called. */
export function documentCookies(domain: string | undefined): CookieJar | undefined {
  const doc = g.document;
  if (doc === undefined || g.window === undefined) return undefined;
  const read = (): Record<string, string> | undefined => {
    try {
      const header = doc.cookie;
      return typeof header === 'string' ? parseCookies(header) : undefined;
    } catch {
      return undefined;
    }
  };
  const write = (cookie: string): void => {
    try {
      doc.cookie = cookie;
    } catch {
      // blocked: the read back says so
    }
  };
  const secure = (): boolean => {
    const protocol = g.location?.protocol;
    if (typeof protocol === 'string') return protocol === 'https:';
    const href = g.location?.href;
    return typeof href === 'string' && href.startsWith('https:');
  };
  return {
    get: (name) => read()?.[name],
    set(name, value, maxAgeSeconds) {
      if (!isCookieValue(value) || read() === undefined) return false;
      write(
        serializeCookie(name, value, {
          maxAgeSeconds,
          secure: secure(),
          ...(domain === undefined ? {} : { domain }),
        }),
      );
      return read()?.[name] === value;
    },
    remove(name) {
      const isSecure = secure();
      write(serializeCookie(name, '', { maxAgeSeconds: 0, secure: isSecure }));
      const host = g.location?.hostname ?? g.location?.href?.match(/^https?:\/\/([^/?#:@]+)/)?.[1];
      const scopes = new Set(typeof host === 'string' ? parentDomains(host.toLowerCase()) : []);
      if (domain !== undefined) scopes.add(domain.replace(/^\./, '').toLowerCase());
      for (const scope of scopes)
        write(serializeCookie(name, '', { maxAgeSeconds: 0, secure: isSecure, domain: scope }));
    },
  };
}
