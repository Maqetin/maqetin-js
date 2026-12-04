import { g } from './runtime.js';
import { isCookieValue, parseCookies, serializeCookie } from './touchpoint.js';

/** The page's first-party cookies, through `document.cookie`. Never throws, though `document.cookie` may (a sandboxed frame). */
export interface CookieJar {
  get(name: string): string | undefined;
  /** Writes a script cookie; false when the browser did not keep it (cookies blocked). */
  set(name: string, value: string, maxAgeSeconds: number): boolean;
  /** Expires the host-only cookie and the one on `domain`, without reading any cookie first. */
  remove(name: string): void;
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
      write(serializeCookie(name, '', { maxAgeSeconds: 0, secure: secure() }));
      if (domain !== undefined)
        write(serializeCookie(name, '', { maxAgeSeconds: 0, secure: secure(), domain }));
    },
  };
}
