import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { knownKeys } from '../../test/fixture.js';
import { BatchWireSchema } from '../../test/wire.js';
import { decodeTouchpoint, encodeTouchpoint } from '../touchpoint.js';
import { MaqetinServer, type ServerFetchLike } from './index.js';
import { touchpointCookies } from './touchpoints.js';

interface CookieSpec {
  maxAgeSeconds: number;
  sameSite: string;
  secure: boolean;
  httpOnly: boolean;
}

interface HelperCase {
  name: string;
  input: {
    url: string;
    cookies: Record<string, string>;
    analytics?: 'granted' | 'denied' | 'unset';
    adStorage?: 'granted' | 'denied' | 'unset';
    jurisdiction?: 'opt-in' | 'opt-out';
    domain?: string;
    nowMs: number;
    newAnonymousId: string;
  };
  expect: {
    writes: Array<{
      name: string;
      value?: string;
      valueDecoded?: Record<string, string>;
      domain?: string;
    }>;
  };
}

const fixture = JSON.parse(
  readFileSync(new URL('../../conformance/click-ids.json', import.meta.url), 'utf8'),
) as { cookieHelper: { cookies: Record<string, CookieSpec>; cases: HelperCase[] } };
const { cookies: COOKIES, cases } = knownKeys(
  fixture.cookieHelper,
  ['cookies', 'cases'],
  'cookieHelper',
);
for (const [name, spec] of Object.entries(COOKIES)) {
  knownKeys(
    spec,
    ['maxAgeSeconds', 'sameSite', 'secure', 'httpOnly'],
    `cookieHelper.cookies.${name}`,
  );
}
for (const c of cases) {
  knownKeys(c, ['name', 'input', 'expect'], `cookieHelper: ${c.name}`);
  knownKeys(c.expect, ['writes'], `cookieHelper: ${c.name}: expect`);
  for (const w of c.expect.writes) {
    knownKeys(w, ['name', 'value', 'valueDecoded', 'domain'], `cookieHelper: ${c.name}: write`);
  }
}

const NOW = 1792749600000;
const SECRET = 'mq_sec_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';

function cookieHeader(cookies: Record<string, string>): string | null {
  const pairs = Object.entries(cookies).map(([k, v]) => `${k}=${v}`);
  return pairs.length === 0 ? null : pairs.join('; ');
}

/** Maps a case input to `touchpointCookies`; an input key it does not map throws. */
function run(input: HelperCase['input']) {
  const {
    url,
    cookies,
    analytics,
    adStorage,
    jurisdiction,
    domain,
    nowMs,
    newAnonymousId,
    ...rest
  } = input;
  knownKeys(rest, [], 'cookieHelper input');
  return touchpointCookies({
    url,
    cookieHeader: cookieHeader(cookies),
    analytics,
    adStorage,
    jurisdiction,
    domain,
    nowMs,
    newAnonymousId: () => newAnonymousId,
  });
}

/** The attributes of a `Set-Cookie` value, lower-cased names. */
function attributes(setCookie: string): {
  name: string;
  value: string;
  attrs: Map<string, string>;
} {
  const [pair = '', ...rest] = setCookie.split('; ');
  const at = pair.indexOf('=');
  const attrs = new Map<string, string>();
  for (const part of rest) {
    const eq = part.indexOf('=');
    attrs.set((eq < 0 ? part : part.slice(0, eq)).toLowerCase(), eq < 0 ? '' : part.slice(eq + 1));
  }
  return { name: pair.slice(0, at), value: pair.slice(at + 1), attrs };
}

function expectAttributes(setCookie: string, domain: string | undefined): void {
  const { name, attrs } = attributes(setCookie);
  const spec = COOKIES[name];
  expect(spec, name).toBeDefined();
  if (spec === undefined) return;
  expect(attrs.get('max-age')).toBe(String(spec.maxAgeSeconds));
  expect(attrs.get('samesite')).toBe(spec.sameSite);
  expect(attrs.has('secure')).toBe(spec.secure);
  expect(attrs.has('httponly')).toBe(spec.httpOnly);
  expect(attrs.get('path')).toBe('/');
  expect(attrs.get('domain')).toBe(domain);
}

describe('touchpointCookies: the cookieHelper vectors', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const out = run(c.input);
    expect(out.writes.map((w) => w.name)).toEqual(c.expect.writes.map((w) => w.name));
    c.expect.writes.forEach((want, i) => {
      const got = out.writes[i];
      expect(got?.domain).toBe(want.domain);
      if (want.valueDecoded !== undefined) {
        const decoded = decodeTouchpoint(got?.value);
        expect(decoded?.clickIds).toEqual(want.valueDecoded);
        expect(decoded?.capturedAtMs).toBe(c.input.nowMs);
      } else {
        expect(got?.value).toBe(want.value);
      }
    });
    expect(out.setCookies).toHaveLength(out.writes.length);
    out.setCookies.forEach((setCookie, i) => {
      const { name, value } = attributes(setCookie);
      expect(name).toBe(out.writes[i]?.name);
      expect(value).toBe(out.writes[i]?.value);
      expectAttributes(setCookie, c.input.domain);
    });
  });
});

describe('touchpointCookies', () => {
  const base = {
    cookieHeader: null,
    analytics: 'granted',
    adStorage: 'granted',
    nowMs: NOW,
    newAnonymousId: () => 'a_new',
  } as const;

  it('counts the _fbc subdomain index from the host when the cookie is host-only', () => {
    const at = (url: string, domain?: string) =>
      touchpointCookies({ ...base, url, domain }).writes.find((w) => w.name === '_fbc')?.value;
    expect(at('https://example.com/?fbclid=F1')).toBe(`fb.1.${NOW}.F1`);
    expect(at('https://www.example.com/?fbclid=F1')).toBe(`fb.2.${NOW}.F1`);
    expect(at('https://www.example.com/?fbclid=F1', '.example.com')).toBe(`fb.1.${NOW}.F1`);
  });

  it('keeps an _fbc whose fbclid holds dots and is the same click', () => {
    const out = touchpointCookies({
      ...base,
      url: 'https://example.com/?fbclid=a.b.c',
      cookieHeader: 'mq_aid=a_1; _fbc=fb.1.1700000000000.a.b.c',
    });
    expect(out.writes.map((w) => w.name)).toEqual(['mq_tp']);
  });

  it('writes host-only cookies with no Domain attribute when no domain is given', () => {
    const out = touchpointCookies({ ...base, url: 'https://shop.example.com/?gclid=g1' });
    expect(out.writes.every((w) => !('domain' in w))).toBe(true);
    for (const setCookie of out.setCookies) expectAttributes(setCookie, undefined);
  });

  it('reads nothing from a URL that is not absolute http(s), and never throws', () => {
    for (const url of ['/landing?gclid=g1', 'ftp://example.com/?gclid=g1', 'not a url', '']) {
      const out = touchpointCookies({ ...base, url });
      expect(out.clickIds).toBeUndefined();
      expect(out.writes.map((w) => w.name)).toEqual(['mq_aid']);
    }
  });

  it('returns the click ids and campaign of the URL without consent, and writes nothing', () => {
    const out = touchpointCookies({
      ...base,
      analytics: 'denied',
      adStorage: 'denied',
      url: 'https://example.com/?utm_source=news&gclid=g1',
    });
    expect(out).toMatchObject({
      clickIds: { gclid: 'g1' },
      campaign: { source: 'news', clickIds: { gclid: 'g1' } },
      writes: [],
      setCookies: [],
    });
    expect(out.anonymousId).toBeUndefined();
  });

  it('writes again an mq_tp that holds the same click ids, with its time and the rest of its life', () => {
    const DAY = 24 * 60 * 60 * 1_000;
    const mqTp = (clickIds: Record<string, string>, t: number) =>
      encodeTouchpoint({ clickIds, capturedAtMs: t });
    const run = (cookie: string) =>
      touchpointCookies({
        ...base,
        url: 'https://example.com/?gclid=g1&fbclid=F1',
        cookieHeader: `mq_aid=a_1; _fbc=fb.1.1.F1; mq_tp=${cookie}`,
      });
    // the page may have written it (a capped script cookie): the server writes it again, keeping its capture time
    const same = run(mqTp({ fbclid: 'F1', gclid: 'g1' }, NOW - 89 * DAY));
    expect(same.writes.map((w) => w.name)).toEqual(['mq_tp']);
    expect(decodeTouchpoint(same.writes[0]?.value)?.capturedAtMs).toBe(NOW - 89 * DAY);
    expect(same.setCookies[0]).toContain(`Max-Age=${DAY / 1_000}`);
    // other ids, too old or a time in the future: a new capture
    for (const cookie of [
      mqTp({ gclid: 'g1' }, NOW - DAY),
      mqTp({ gclid: 'g1', fbclid: 'F1' }, NOW - 91 * DAY),
      mqTp({ gclid: 'g1', fbclid: 'F1' }, NOW + 2 * DAY),
      mqTp({ gclid: 'g1', fbclid: 'F1' }, NOW + 60 * 60 * 1_000),
    ]) {
      const out = run(cookie);
      expect(out.writes.map((w) => w.name)).toEqual(['mq_tp']);
      expect(decodeTouchpoint(out.writes[0]?.value)?.capturedAtMs).toBe(NOW);
      expect(out.setCookies[0]).toContain('Max-Age=7776000');
    }
  });

  it('overwrites a garbage mq_tp when the URL has click ids', () => {
    const out = touchpointCookies({
      ...base,
      url: 'https://example.com/?msclkid=m1',
      cookieHeader: 'mq_aid=a_1; mq_tp=%%%;;garbage',
    });
    expect(out.writes.map((w) => w.name)).toEqual(['mq_tp']);
    expect(decodeTouchpoint(out.writes[0]?.value)).toEqual({
      clickIds: { msclkid: 'm1' },
      capturedAtMs: NOW,
    });
  });

  it('replaces an mq_aid that is too long or not a cookie value', () => {
    for (const bad of ['x'.repeat(65), '"a b"']) {
      const out = touchpointCookies({
        ...base,
        url: 'https://example.com/',
        cookieHeader: `mq_aid=${bad}`,
      });
      expect(out.anonymousId).toBe('a_new');
      expect(out.writes).toEqual([{ name: 'mq_aid', value: 'a_new' }]);
    }
  });

  it('never lets a click id or a domain add a cookie attribute', () => {
    const out = touchpointCookies({
      ...base,
      url: 'https://example.com/?fbclid=a%3B%20Domain%3Devil.example&gclid=g%0D%0ASet-Cookie',
      domain: 'example.com; Secure',
    });
    expect(out.writes.find((w) => w.name === '_fbc')).toBeUndefined();
    for (const setCookie of out.setCookies) {
      const { value, attrs } = attributes(setCookie);
      expect(value).not.toMatch(/[\s;,"\\]/);
      expect([...attrs.keys()]).toEqual(['max-age', 'path', 'samesite', 'secure']);
    }
  });
});

function eventsFetch() {
  const sent: unknown[] = [];
  const fetch: ServerFetchLike = vi.fn(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return { status: 200, headers: { get: () => null }, json: async () => ({}) };
  });
  return { fetch, sent };
}

const server = (fetch: ServerFetchLike) =>
  new MaqetinServer({ secretKey: SECRET, eventsEndpoint: 'https://in.maqetin.example', fetch });

function request(url: string, headers: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { url, headers: { get: (name: string) => lower[name.toLowerCase()] ?? null } };
}

describe('MaqetinServer touchpoints.fromRequest', () => {
  it('answers the cookies and the visitor, and sends nothing unless asked', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(
      request('https://www.example.com/landing?gclid=g1&utm_source=ads', { cookie: 'mq_aid=a_1' }),
      { consent: { analytics: 'granted', adStorage: 'granted' }, domain: 'example.com' },
    );
    expect(out).toMatchObject({
      anonymousId: 'a_1',
      clickIds: { gclid: 'g1' },
      campaign: { source: 'ads', clickIds: { gclid: 'g1' } },
    });
    expect(out.setCookies).toHaveLength(1);
    expect(out.setCookies[0]).toMatch(
      /^mq_tp=gclid=g1&t=\d+; Max-Age=7776000; Path=\/; Domain=example\.com; SameSite=Lax; Secure$/,
    );
    expect(await mq.flush()).toEqual({ flushed: 0, dropped: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it('with send: true queues one wire-valid page.viewed with the campaign and click ids', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(
      request(
        'https://user:pw@www.example.com/pricing?fbclid=F1&utm_source=meta&utm_campaign=spring#top',
        {
          'User-Agent': 'Mozilla/5.0 test',
          Referer: 'https://l.facebook.com/l.php?u=secret#x',
        },
      ),
      { consent: { analytics: 'granted', adStorage: 'granted' }, send: true },
    );
    expect(out.anonymousId).toEqual(expect.any(String));
    expect(await mq.flush()).toEqual({ flushed: 1, dropped: 0 });
    expect(f.sent).toHaveLength(1);
    expect(BatchWireSchema.safeParse(f.sent[0]).success).toBe(true);
    const item = (f.sent[0] as { batch: Array<Record<string, unknown>> }).batch[0];
    expect(item).toMatchObject({
      type: 'track',
      event: 'page.viewed',
      anonymousId: out.anonymousId,
      channel: 'node',
      properties: {
        url: 'https://www.example.com/pricing',
        path: '/pricing',
        referrer: 'https://l.facebook.com/l.php',
      },
      context: {
        userAgent: 'Mozilla/5.0 test',
        campaign: {
          source: 'meta',
          name: 'spring',
          clickIds: { fbclid: 'F1' },
          capturedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        },
        library: { name: 'maqetin-js' },
      },
    });
    expect(JSON.stringify(item)).not.toMatch(/trusted|user:pw|secret/);
  });

  it('with send: true on a re-landing with the same click ids, capturedAt is the first capture', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const first = Date.now() - 24 * 60 * 60 * 1_000;
    mq.touchpoints.fromRequest(
      request('https://example.com/?gclid=g1', {
        cookie: `mq_aid=a_1; mq_tp=${encodeTouchpoint({ clickIds: { gclid: 'g1' }, capturedAtMs: first })}`,
      }),
      { consent: { analytics: 'granted', adStorage: 'granted' }, send: true },
    );
    await mq.flush();
    const item = (f.sent[0] as { batch: Array<{ context: { campaign: { capturedAt: string } } }> })
      .batch[0];
    expect(item?.context.campaign.capturedAt).toBe(new Date(first).toISOString());
  });

  it('with send: true but no consent sends nothing and writes nothing', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    for (const consent of [
      undefined,
      { adStorage: 'denied' as const },
      { adStorage: 'unset' as const },
    ]) {
      const out = mq.touchpoints.fromRequest(request('https://example.com/?gclid=g1'), {
        ...(consent === undefined ? {} : { consent }),
        send: true,
      });
      expect(out).toEqual({
        clickIds: { gclid: 'g1' },
        campaign: { clickIds: { gclid: 'g1' } },
        setCookies: [],
      });
    }
    expect(await mq.flush()).toEqual({ flushed: 0, dropped: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it('ad storage granted, analytics left out: no anonymous id, even from an mq_aid already there, and nothing sent', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(
      request('https://example.com/?gclid=g1', { cookie: 'mq_aid=a_1' }),
      { consent: { adStorage: 'granted' }, send: true },
    );
    expect(out.anonymousId).toBeUndefined();
    expect(out.setCookies.map((c) => c.split('=', 1)[0])).toEqual(['mq_tp']);
    expect(await mq.flush()).toEqual({ flushed: 0, dropped: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it('an opt-out jurisdiction, ad storage denied, analytics left out: mq_aid and one page view without click ids', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(
      request('https://example.com/?gclid=g1&utm_source=news'),
      { jurisdiction: 'opt-out', consent: { adStorage: 'denied' }, send: true },
    );
    expect(out.setCookies.map((c) => c.split('=', 1)[0])).toEqual(['mq_aid']);
    expect(await mq.flush()).toEqual({ flushed: 1, dropped: 0 });
    const item = (
      f.sent[0] as { batch: Array<{ context: { campaign?: Record<string, unknown> } }> }
    ).batch[0];
    expect(item?.context.campaign).toEqual({ source: 'news' });
  });

  it('writes in an opt-out jurisdiction without a consent choice', () => {
    const out = server(eventsFetch().fetch).touchpoints.fromRequest(
      request('https://example.com/'),
      {
        jurisdiction: 'opt-out',
      },
    );
    expect(out.setCookies.map((c) => c.split('=', 1)[0])).toEqual(['mq_aid']);
  });

  it('writes nothing in an opt-out jurisdiction once the visitor denied', () => {
    const out = server(eventsFetch().fetch).touchpoints.fromRequest(
      request('https://example.com/?gclid=g1'),
      {
        jurisdiction: 'opt-out',
        consent: { analytics: 'denied', adStorage: 'denied' },
        send: true,
      },
    );
    expect(out.setCookies).toEqual([]);
    expect(out.anonymousId).toBeUndefined();
  });

  it('never throws: a request whose getters throw answers no cookies', () => {
    const mq = server(eventsFetch().fetch);
    const throwing = {
      get url(): string {
        throw new Error('boom');
      },
      headers: { get: () => null },
    };
    expect(mq.touchpoints.fromRequest(throwing, { jurisdiction: 'opt-out' })).toEqual({
      setCookies: [],
    });
    const badHeaders = {
      url: 'https://example.com/',
      headers: {
        get: () => {
          throw new Error('boom');
        },
      },
    };
    expect(mq.touchpoints.fromRequest(badHeaders, { jurisdiction: 'opt-out' })).toEqual({
      setCookies: [],
    });
  });

  it('treats a relative request URL as no URL: no click ids and no event', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(request('/landing?gclid=g1'), {
      jurisdiction: 'opt-out',
      send: true,
    });
    expect(out.clickIds).toBeUndefined();
    expect(out.setCookies.map((c) => c.split('=', 1)[0])).toEqual(['mq_aid']);
    expect(await mq.flush()).toEqual({ flushed: 0, dropped: 0 });
  });

  it('takes a Web Request as it is', () => {
    const out = server(eventsFetch().fetch).touchpoints.fromRequest(
      new Request('https://example.com/?ttclid=t1', { headers: { cookie: 'mq_aid=a_9' } }),
      { consent: { analytics: 'granted', adStorage: 'granted' } },
    );
    expect(out).toMatchObject({ anonymousId: 'a_9', clickIds: { ttclid: 't1' } });
  });
});

describe('touchpointCookies: a consent value that is not a known answer counts as denied', () => {
  const names = (consent: { analytics?: unknown; adStorage?: unknown }) =>
    touchpointCookies({
      url: 'https://example.com/?gclid=g1',
      cookieHeader: null,
      analytics: consent.analytics as never,
      adStorage: consent.adStorage as never,
      jurisdiction: 'opt-out',
      nowMs: NOW,
      newAnonymousId: () => 'a_new',
    }).writes.map((w) => w.name);

  it.each([[false], ['no'], ['Denied'], [null], [0], [{}]])(
    'analytics %j in an opt-out jurisdiction writes no mq_aid',
    (bad) => {
      expect(names({ analytics: bad, adStorage: 'granted' })).toEqual(['mq_tp']);
    },
  );

  it.each([[false], ['no'], [null]])(
    'adStorage %j in an opt-out jurisdiction writes no mq_tp',
    (bad) => {
      expect(names({ analytics: 'granted', adStorage: bad })).toEqual(['mq_aid']);
    },
  );
});

describe('touchpointCookies: analytics consent keeps mq_aid, ad storage keeps the click ids', () => {
  const at = (input: {
    analytics?: 'granted' | 'denied' | 'unset';
    adStorage?: 'granted' | 'denied' | 'unset';
    jurisdiction?: 'opt-in' | 'opt-out';
    cookieHeader?: string;
  }) =>
    touchpointCookies({
      url: 'https://example.com/?fbclid=F1&utm_source=meta',
      cookieHeader: input.cookieHeader ?? null,
      analytics: input.analytics,
      adStorage: input.adStorage,
      jurisdiction: input.jurisdiction,
      nowMs: NOW,
      newAnonymousId: () => 'a_new',
    });
  const names = (out: ReturnType<typeof at>) => out.writes.map((w) => w.name);

  it('analytics denied, ad storage granted: the click ids are kept, no anonymous id is written or returned', () => {
    const out = at({ analytics: 'denied', adStorage: 'granted' });
    expect(names(out)).toEqual(['mq_tp', '_fbc']);
    expect(out.anonymousId).toBeUndefined();
  });

  it('analytics denied: an mq_aid already there is not returned', () => {
    const out = at({ analytics: 'denied', adStorage: 'granted', cookieHeader: 'mq_aid=a_1' });
    expect(out.anonymousId).toBeUndefined();
    expect(names(out)).toEqual(['mq_tp', '_fbc']);
  });

  it('analytics granted, ad storage denied: only mq_aid is written', () => {
    const out = at({ analytics: 'granted', adStorage: 'denied' });
    expect(names(out)).toEqual(['mq_aid']);
    expect(out.anonymousId).toBe('a_new');
  });

  it('analytics unset: no mq_aid in an opt-in jurisdiction, mq_aid in an opt-out one', () => {
    expect(names(at({ analytics: 'unset', adStorage: 'granted' }))).toEqual(['mq_tp', '_fbc']);
    expect(names(at({ analytics: 'unset', jurisdiction: 'opt-out' }))).toEqual([
      'mq_aid',
      'mq_tp',
      '_fbc',
    ]);
  });

  it('analytics denied in an opt-out jurisdiction: no mq_aid', () => {
    expect(names(at({ analytics: 'denied', jurisdiction: 'opt-out' }))).toEqual(['mq_tp', '_fbc']);
  });

  it('analytics left out is not decided: no mq_aid in an opt-in jurisdiction, whatever ad storage says', () => {
    expect(names(at({ adStorage: 'granted' }))).toEqual(['mq_tp', '_fbc']);
    expect(names(at({ adStorage: 'denied' }))).toEqual([]);
  });

  it('analytics left out in an opt-out jurisdiction: mq_aid, even with ad storage denied', () => {
    expect(names(at({ adStorage: 'denied', jurisdiction: 'opt-out' }))).toEqual(['mq_aid']);
  });
});

describe('MaqetinServer touchpoints.fromRequest: analytics consent', () => {
  it('analytics denied, ad storage granted: send: true sends nothing and no anonymous id is returned', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(
      request('https://example.com/?gclid=g1', { cookie: 'mq_aid=a_1' }),
      { consent: { analytics: 'denied', adStorage: 'granted' }, send: true },
    );
    expect(out.anonymousId).toBeUndefined();
    expect(out.setCookies.map((c) => c.split('=', 1)[0])).toEqual(['mq_tp']);
    expect(await mq.flush()).toEqual({ flushed: 0, dropped: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it('analytics granted, ad storage denied: send: true sends the UTM campaign without click ids', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    const out = mq.touchpoints.fromRequest(
      request('https://example.com/?gclid=g1&utm_source=ads&utm_campaign=spring'),
      { consent: { analytics: 'granted', adStorage: 'denied' }, send: true },
    );
    expect(out.setCookies.map((c) => c.split('=', 1)[0])).toEqual(['mq_aid']);
    expect(await mq.flush()).toEqual({ flushed: 1, dropped: 0 });
    expect(BatchWireSchema.safeParse(f.sent[0]).success).toBe(true);
    const item = (f.sent[0] as { batch: Array<{ context: { campaign?: unknown } }> }).batch[0];
    expect(item?.context.campaign).toEqual({ source: 'ads', name: 'spring' });
  });

  it('analytics granted, ad storage denied, no UTM: the event has no campaign', async () => {
    const f = eventsFetch();
    const mq = server(f.fetch);
    mq.touchpoints.fromRequest(request('https://example.com/?gclid=g1'), {
      consent: { analytics: 'granted', adStorage: 'denied' },
      send: true,
    });
    expect(await mq.flush()).toEqual({ flushed: 1, dropped: 0 });
    const item = (f.sent[0] as { batch: Array<{ context: Record<string, unknown> }> }).batch[0];
    expect(item?.context).not.toHaveProperty('campaign');
  });
});
