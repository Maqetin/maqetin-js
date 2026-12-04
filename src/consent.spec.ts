import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchWireSchema } from '../test/wire.js';
import { type ClientOptions, type FetchResponseLike, MaqetinClient } from './index.js';
import { encodeTouchpoint } from './touchpoint.js';

const PUBLIC_KEY = 'mq_live_consentTESTkey0123456789abcdefghijklmnop';
const NOW = new Date('2026-10-01T10:00:00.000Z');
const DAY = 24 * 60 * 60 * 1_000;
const LANDING = 'https://brand.example/landing?utm_source=ads&gclid=Cj0KCQ&fbclid=IwAR0';

const ID_KEYS = [
  'maqetin.anonymousId',
  'maqetin.deviceId',
  'maqetin.userId',
  'maqetin.touchpoint',
  'maqetin.touchpointSent',
];
const ID_COOKIES = ['mq_aid', 'mq_tp', '_fbc'];

type Value = 'granted' | 'denied' | 'unset';
type Item = Record<string, unknown> & {
  type?: string;
  event?: string;
  userId?: string;
  anonymousId?: string;
  action?: string;
  context?: {
    consent?: Record<string, unknown>;
    campaign?: { clickIds?: Record<string, string>; capturedAt?: string };
    userAgentData?: Record<string, unknown>;
  };
};

interface State {
  name: string;
  consentMode: 'required' | 'optOut';
  analytics: Value;
  adStorage: Value;
  childDirected: boolean;
  expect: Record<string, boolean>;
}

interface Transition {
  name: string;
  consentMode: 'required' | 'optOut';
  from: { analytics: Value };
  do: string;
  to?: { analytics: Value };
  expect: Record<string, boolean>;
}

const machine = JSON.parse(
  readFileSync(new URL('../conformance/consent-state-machine.json', import.meta.url), 'utf8'),
) as { states: State[]; transitions: Transition[] };

/**
 * A browser's cookies: one per name, scope (host-only, or a `Domain`) and path, listed oldest first as `document.cookie`
 * lists them. `get` is the first one a script reads. `set` without a domain is a host-only cookie, as a server sets it.
 */
class Jar {
  readonly entries: Array<{ name: string; domain?: string; path: string; value: string }> = [];

  #find(name: string, domain: string | undefined, path: string) {
    return this.entries.findIndex((e) => e.name === name && e.domain === domain && e.path === path);
  }

  get(name: string): string | undefined {
    return this.entries.find((e) => e.name === name)?.value;
  }

  has(name: string): boolean {
    return this.entries.some((e) => e.name === name);
  }

  get size(): number {
    return this.entries.length;
  }

  set(name: string, value: string, domain?: string, path = '/'): void {
    const at = this.#find(name, domain, path);
    if (at >= 0) (this.entries[at] as { value: string }).value = value;
    else this.entries.push({ name, value, path, ...(domain === undefined ? {} : { domain }) });
  }

  delete(name: string, domain?: string, path = '/'): void {
    const at = this.#find(name, domain, path);
    if (at >= 0) this.entries.splice(at, 1);
  }

  header(): string {
    return this.entries.map((e) => `${e.name}=${e.value}`).join('; ');
  }
}

/**
 * A browser for one test: `localStorage` and `document.cookie` that log every read and write, a page URL, `navigator`
 * and a gateway that checks every batch against the wire schema. A second client on the same Device is a page reload.
 */
const devices: Device[] = [];

class Device {
  readonly ls = new Map<string, string>();
  readonly lsLog: Array<{ op: 'get' | 'set' | 'remove'; key: string }> = [];
  readonly cookies = new Jar();
  readonly cookieLog: Array<{ op: 'read' } | { op: 'write'; cookie: string }> = [];
  readonly sent: Item[] = [];
  readonly invalid: unknown[] = [];
  hrefReads = 0;
  lsBlocked = false;
  cookiesBlocked = false;

  constructor(
    public href = LANDING,
    public navigator: Record<string, unknown> = {
      userAgent: 'Mozilla/5.0 test',
      language: 'en-GB',
    },
  ) {
    devices.push(this);
  }

  install(): void {
    const dev = this;
    const blockedLs = () => {
      throw new Error('SecurityError');
    };
    vi.stubGlobal('window', {});
    vi.stubGlobal('addEventListener', () => undefined);
    vi.stubGlobal('navigator', this.navigator);
    vi.stubGlobal('location', {
      get href() {
        dev.hrefReads += 1;
        return dev.href;
      },
      get hostname() {
        return new URL(dev.href).hostname;
      },
      get protocol() {
        return new URL(dev.href).protocol;
      },
    });
    vi.stubGlobal(
      'localStorage',
      this.lsBlocked
        ? { getItem: blockedLs, setItem: blockedLs, removeItem: blockedLs }
        : {
            getItem: (key: string) => {
              dev.lsLog.push({ op: 'get', key });
              return dev.ls.get(key) ?? null;
            },
            setItem: (key: string, value: string) => {
              dev.lsLog.push({ op: 'set', key });
              dev.ls.set(key, value);
            },
            removeItem: (key: string) => {
              dev.lsLog.push({ op: 'remove', key });
              dev.ls.delete(key);
            },
          },
    );
    vi.stubGlobal('document', {
      title: 'Landing',
      referrer: '',
      visibilityState: 'visible',
      addEventListener: () => undefined,
      get cookie() {
        dev.cookieLog.push({ op: 'read' });
        return dev.cookies.header();
      },
      set cookie(cookie: string) {
        dev.cookieLog.push({ op: 'write', cookie });
        if (dev.cookiesBlocked) return;
        const [pair = '', ...attrs] = cookie.split(';').map((p) => p.trim());
        const at = pair.indexOf('=');
        const maxAge = attrs.find((a) => a.startsWith('Max-Age='));
        const domain = attrs
          .find((a) => a.startsWith('Domain='))
          ?.slice(7)
          .replace(/^\./, '')
          .toLowerCase();
        const host = new URL(dev.href).hostname;
        // a browser refuses a Domain the page's host is not within
        if (domain !== undefined && domain !== host && !host.endsWith(`.${domain}`)) return;
        if (maxAge !== undefined && Number(maxAge.slice(8)) <= 0)
          dev.cookies.delete(pair.slice(0, at), domain);
        else dev.cookies.set(pair.slice(0, at), pair.slice(at + 1), domain);
      },
    });
  }

  client(opts: Partial<ClientOptions> = {}) {
    this.install();
    const onError = vi.fn();
    const fetch = vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { batch: Item[] };
      if (!BatchWireSchema.safeParse(body).success) this.invalid.push(body);
      this.sent.push(...body.batch);
      return { status: 202, headers: { get: () => null } } as FetchResponseLike;
    });
    const c = new MaqetinClient({
      publicKey: PUBLIC_KEY,
      endpoint: 'https://ingest.example.test',
      fetch,
      onError,
      random: () => 1,
      flushIntervalMs: 10_000,
      ...opts,
    });
    return { c, onError, fetch };
  }

  /** The consent record the host stored on an earlier visit. */
  storeConsent(analytics: Value, adStorage: Value = 'unset'): void {
    this.ls.set('maqetin.consent', JSON.stringify({ analytics, adStorage }));
  }

  idWrites(): string[] {
    return [
      ...this.lsLog.filter((e) => e.op === 'set' && ID_KEYS.includes(e.key)).map((e) => e.key),
      ...this.cookieLog
        .filter((e) => e.op === 'write')
        .map((e) => (e as { cookie: string }).cookie)
        .filter((c) => ID_COOKIES.some((n) => c.startsWith(`${n}=`)) && !/Max-Age=0\b/.test(c)),
    ];
  }

  idReads(): number {
    return (
      this.lsLog.filter((e) => e.op === 'get' && ID_KEYS.includes(e.key)).length +
      this.cookieLog.filter((e) => e.op === 'read').length
    );
  }

  storedIds(): string[] {
    return [
      ...ID_KEYS.filter((k) => this.ls.has(k)),
      ...ID_COOKIES.filter((k) => this.cookies.has(k)),
    ];
  }

  tracks(event?: string): Item[] {
    return this.sent.filter(
      (i) => i.type === 'track' && (event === undefined || i.event === event),
    );
  }

  withClickIds(): Item[] {
    return this.sent.filter((i) => i.context?.campaign?.clickIds !== undefined);
  }
}

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // every batch any client sent is one the gateway accepts
  for (const dev of devices.splice(0)) expect(dev.invalid).toEqual([]);
});

function consentErrors(onError: ReturnType<typeof vi.fn>) {
  return onError.mock.calls.map((c) => c[0]).filter((e) => e.kind === 'consent');
}

describe('every state of conformance/consent-state-machine.json', () => {
  it.each(machine.states.map((s) => [s.name, s] as const))('%s', async (_name, state) => {
    const dev = new Device();
    dev.storeConsent(state.analytics, state.adStorage);
    const { c, onError, fetch } = dev.client({
      consentMode: state.consentMode,
      childDirected: state.childDirected,
    });
    const queued = c.track('state.checked');
    await c.flush();

    const checks: Record<string, (want: boolean) => void> = {
      stores_identifier: (want) => {
        if (want) {
          expect(dev.ls.get('maqetin.anonymousId')).toEqual(expect.any(String));
          expect(dev.cookies.get('mq_aid')).toBe(dev.ls.get('maqetin.anonymousId'));
        } else {
          expect(dev.idWrites()).toEqual([]);
          expect(dev.idReads()).toBe(0);
          expect(dev.storedIds()).toEqual([]);
        }
      },
      reads_click_ids: (want) => {
        if (want) {
          expect(dev.withClickIds()).toHaveLength(1);
          expect(dev.withClickIds()[0]?.context?.campaign?.clickIds).toEqual({
            gclid: 'Cj0KCQ',
            fbclid: 'IwAR0',
          });
        } else {
          expect(dev.withClickIds()).toEqual([]);
          expect(dev.ls.has('maqetin.touchpoint')).toBe(false);
          expect(dev.cookies.has('mq_tp')).toBe(false);
        }
      },
      queues_event: (want) => {
        expect(queued).toBe(want);
        if (!want) {
          expect(consentErrors(onError)).toEqual([expect.objectContaining({ dropped: 1 })]);
          expect(dev.hrefReads).toBe(0);
        }
      },
      sends_event: (want) => {
        if (want) expect(dev.tracks('state.checked')).toHaveLength(1);
        else expect(fetch).not.toHaveBeenCalled();
      },
      may_store_consent_record: (want) => {
        expect(want).toBe(true);
        const before = dev.storedIds();
        expect(c.setConsent({ v: 2 })).toBe(true);
        expect(JSON.parse(dev.ls.get('maqetin.consent') ?? '{}')).toMatchObject({
          analytics: state.analytics,
          v: 2,
        });
        expect(dev.storedIds()).toEqual(before);
      },
      // The SDK fetches no config yet: the only request it makes is a batch, checked by sends_event.
      may_fetch_config: (want) => expect(want).toBe(true),
      sends_identifier: (want) => {
        expect(want).toBe(false);
        expect(fetch).not.toHaveBeenCalled();
        expect(dev.storedIds()).toEqual([]);
      },
    };
    for (const [key, want] of Object.entries(state.expect)) {
      const check = checks[key];
      if (check === undefined) throw new Error(`no check for expect key ${key}`);
      check(want);
    }
    expect(dev.invalid).toEqual([]);
  });
});

describe('every transition of conformance/consent-state-machine.json', () => {
  const actions: Record<string, (c: MaqetinClient) => void> = {
    "setConsent({ analytics: 'denied' })": (c) => c.setConsent({ analytics: 'denied' }),
    'optOut()': (c) => c.optOut(),
    'optIn()': (c) => c.optIn(),
    'wipeLocalData()': (c) => c.wipeLocalData(),
    'reset()': (c) => c.reset(),
  };

  it.each(machine.transitions.map((t) => [t.name, t] as const))('%s', async (_name, t) => {
    const action = actions[t.do];
    if (action === undefined) throw new Error(`no action for ${t.do}`);
    const dev = new Device();
    dev.storeConsent(t.from.analytics, 'granted');
    const { c, onError } = dev.client({ consentMode: t.consentMode });
    const collecting = c.identify('u_1');
    c.track('before');
    const before = { anonymousId: dev.ls.get('maqetin.anonymousId'), ids: dev.storedIds() };
    action(c);
    const afterQueued = c.track('after');
    await vi.runAllTimersAsync();
    await c.flush();

    const checks: Record<string, (want: boolean) => void> = {
      stops_collecting: (want) => {
        expect(want).toBe(true);
        expect(collecting).toBe(true);
        expect(afterQueued).toBe(false);
        expect(dev.tracks('after')).toEqual([]);
      },
      deletes_unsent_queue: (want) => {
        expect(want).toBe(true);
        expect(dev.tracks('before')).toEqual([]);
        expect(dev.sent.filter((i) => i.type === 'identify')).toEqual([]);
        expect(consentErrors(onError)).toContainEqual(expect.objectContaining({ dropped: 3 }));
      },
      deletes_stored_ids: (want) => {
        expect(want).toBe(true);
        expect(before.ids).toEqual(expect.arrayContaining(['maqetin.anonymousId', 'mq_aid']));
        expect(dev.storedIds()).toEqual([]);
      },
      deletes_consent_record: (want) => {
        expect(want).toBe(true);
        expect(dev.ls.has('maqetin.consent')).toBe(false);
      },
      starts_collecting: (want) => {
        expect(want).toBe(true);
        expect(collecting).toBe(false);
        expect(afterQueued).toBe(true);
        expect(dev.tracks('after')).toHaveLength(1);
        // the view of the page the visitor is on goes when consent comes
        expect(dev.tracks('page.viewed')).toHaveLength(1);
        expect(dev.ls.get('maqetin.anonymousId')).toEqual(expect.any(String));
      },
      new_anonymous_id: (want) => {
        expect(want).toBe(true);
        const after = dev.tracks('after')[0];
        expect(after?.anonymousId).toEqual(expect.any(String));
        expect(after?.anonymousId).not.toBe(before.anonymousId);
        expect(dev.ls.get('maqetin.anonymousId')).toBe(after?.anonymousId);
        expect(dev.cookies.get('mq_aid')).toBe(after?.anonymousId);
      },
      forgets_user: (want) => {
        expect(want).toBe(true);
        expect(dev.tracks('after')[0]).not.toHaveProperty('userId');
        expect(dev.ls.has('maqetin.userId')).toBe(false);
      },
      sends_detach: (want) => {
        expect(want).toBe(true);
        const detach = dev.sent.filter((i) => i.type === 'device');
        expect(detach).toEqual([
          expect.objectContaining({
            action: 'detach',
            platform: 'web',
            userId: 'u_1',
            anonymousId: before.anonymousId,
            deviceId: dev.ls.get('maqetin.deviceId'),
          }),
        ]);
      },
    };
    for (const [key, want] of Object.entries(t.expect)) {
      const check = checks[key];
      if (check === undefined) throw new Error(`no check for expect key ${key}`);
      check(want);
    }
    if (t.to !== undefined) {
      const record = JSON.parse(dev.ls.get('maqetin.consent') ?? '{}') as { analytics?: string };
      expect(record.analytics).toBe(t.to.analytics);
      for (const item of dev.tracks('after'))
        expect(item.context?.consent?.analytics).toBe(t.to.analytics);
    }
    expect(dev.invalid).toEqual([]);
  });
});

describe('consent', () => {
  it('a grant after a withdrawal starts a new anonymous id', async () => {
    const dev = new Device('https://brand.example/');
    const { c } = dev.client({ consentMode: 'optOut' });
    c.track('first');
    await c.flush();
    c.optOut();
    c.optIn();
    c.track('second');
    await c.flush();
    const [first, second] = [dev.tracks('first')[0], dev.tracks('second')[0]];
    expect(second?.anonymousId).toEqual(expect.any(String));
    expect(second?.anonymousId).not.toBe(first?.anonymousId);
  });

  it('a batch held for an identity token is never sent after a withdrawal, and is reported once as consent', async () => {
    const dev = new Device('https://brand.example/');
    const { c, onError, fetch } = dev.client({
      consentMode: 'optOut',
      autoPageViews: false,
      onIdentityTokenExpiring: () => undefined,
    });
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch).not.toHaveBeenCalled();
    c.optOut();
    await vi.runAllTimersAsync();
    expect(fetch).not.toHaveBeenCalled();
    expect(onError.mock.calls.map((call) => call[0])).toEqual([
      expect.objectContaining({ kind: 'consent', dropped: 1 }),
    ]);
  });

  it('an onError that tracks on the withdrawal report sends nothing', async () => {
    const dev = new Device('https://brand.example/');
    let client: MaqetinClient | undefined;
    const tracked: boolean[] = [];
    const { c } = dev.client({
      consentMode: 'optOut',
      autoPageViews: false,
      onError: (err) => {
        if (err.kind === 'consent' && /withdrawn/.test(err.message))
          tracked.push(client?.track('consent_withdrawn') ?? true);
      },
    });
    client = c;
    c.track('queued');
    c.optOut();
    await vi.runAllTimersAsync();
    await c.flush();
    expect(tracked).toEqual([false]);
    expect(dev.sent).toEqual([]);
    expect(dev.storedIds()).toEqual([]);
  });

  it('a withdrawal expires the cookies host-only, on the host and its parents, and on cookieDomain', () => {
    const dev = new Device('https://www.brand.example/?gclid=g1');
    const { c } = dev.client({ consentMode: 'optOut', cookieDomain: 'brand.example' });
    expect(dev.cookies.has('mq_aid')).toBe(true);
    const from = dev.cookieLog.length;
    c.optOut();
    const expired = dev.cookieLog
      .slice(from)
      .filter((e) => e.op === 'write')
      .map((e) => (e as { cookie: string }).cookie);
    expect(expired).toEqual(
      ['mq_aid', 'mq_tp'].flatMap((name) => [
        `${name}=; Max-Age=0; Path=/; SameSite=Lax; Secure`,
        `${name}=; Max-Age=0; Path=/; Domain=www.brand.example; SameSite=Lax; Secure`,
        `${name}=; Max-Age=0; Path=/; Domain=brand.example; SameSite=Lax; Secure`,
      ]),
    );
  });

  it('setChildDirected(true) is a withdrawal: nothing is kept and nothing goes', async () => {
    const dev = new Device();
    const { c, fetch } = dev.client({ consentMode: 'optOut' });
    c.track('queued');
    c.setChildDirected(true);
    expect(c.track('child')).toBe(false);
    await vi.runAllTimersAsync();
    expect(fetch).not.toHaveBeenCalled();
    expect(dev.storedIds()).toEqual([]);
  });

  it.each([
    ['the consent tool now says denied', { consent: { analytics: 'denied' as const } }],
    ['the visitor is now child-directed', { childDirected: true }],
  ])('a start without the consent the last visit had deletes its ids: %s', async (_name, opts) => {
    const dev = new Device();
    const first = dev.client({ autoPageViews: false });
    first.c.setConsent({ analytics: 'granted', adStorage: 'granted' });
    first.c.track('first');
    await first.c.flush();
    expect(dev.storedIds()).toEqual(
      expect.arrayContaining(['maqetin.anonymousId', 'mq_aid', 'mq_tp']),
    );
    const reads = dev.cookieLog.filter((e) => e.op === 'read').length;

    const second = dev.client({ autoPageViews: false, ...opts });
    expect(second.c.track('second')).toBe(false);
    expect(dev.storedIds()).toEqual([]);
    expect(dev.cookieLog.filter((e) => e.op === 'read')).toHaveLength(reads);

    // a third load with no option keeps to the last answer it was given
    const third = dev.client({ autoPageViews: false });
    third.c.track('third');
    await third.c.flush();
    const firstId = dev.tracks('first')[0]?.anonymousId;
    if ('consent' in opts) expect(dev.tracks('third')).toEqual([]);
    else expect(dev.tracks('third')[0]?.anonymousId).not.toBe(firstId);
  });

  it('a closed client starts nothing: a grant after close() reads and writes no id and sends no page view', async () => {
    const dev = new Device();
    const { c, fetch } = dev.client();
    await c.close();
    c.optIn();
    c.setConsent({ adStorage: 'granted' });
    await vi.runAllTimersAsync();
    expect(dev.idWrites()).toEqual([]);
    expect(dev.idReads()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(dev.ls.get('maqetin.consent') ?? '{}')).toMatchObject({
      analytics: 'granted',
      adStorage: 'granted',
    });
  });

  it('a closed client in optOut mode starts nothing after wipeLocalData, and still deletes on a withdrawal', async () => {
    const dev = new Device();
    const { c } = dev.client({ consentMode: 'optOut' });
    await c.close();
    expect(dev.storedIds()).toEqual(
      expect.arrayContaining(['maqetin.anonymousId', 'mq_aid', 'mq_tp']),
    );
    c.wipeLocalData();
    expect(dev.storedIds()).toEqual([]);
    const writes = dev.idWrites().length;
    c.setConsent({ adStorage: 'granted' });
    expect(dev.idWrites()).toHaveLength(writes);
    expect(dev.storedIds()).toEqual([]);
  });

  it('a withdrawal after close() still deletes the ids', async () => {
    const dev = new Device();
    const { c } = dev.client({ consentMode: 'optOut' });
    await c.close();
    c.optOut();
    expect(dev.storedIds()).toEqual([]);
  });

  describe('ids an older version kept without a consent record', () => {
    function legacy(): Device {
      const dev = new Device('https://brand.example/');
      dev.ls.set('maqetin.anonymousId', 'legacy-anon');
      dev.ls.set('maqetin.userId', 'u_1');
      dev.ls.set('maqetin.deviceId', 'legacy-device');
      dev.cookies.set('mq_aid', 'legacy-anon');
      return dev;
    }

    it.each([
      [
        "setConsent({ analytics: 'denied' })",
        {},
        (c: MaqetinClient) => c.setConsent({ analytics: 'denied' }),
      ],
      ['optOut()', {}, (c: MaqetinClient) => c.optOut()],
      ['setChildDirected(true)', {}, (c: MaqetinClient) => c.setChildDirected(true)],
      [
        'the consent option says denied',
        { consent: { analytics: 'denied' as const } },
        () => undefined,
      ],
      ['childDirected: true at start', { childDirected: true }, () => undefined],
      ['a stored record that says denied', 'denied' as const, () => undefined],
    ])('are deleted, unread, by an explicit denial: %s', (_name, opts, act) => {
      const dev = legacy();
      if (opts === 'denied') dev.storeConsent('denied');
      const { c } = dev.client(typeof opts === 'string' ? {} : opts);
      act(c);
      expect(dev.storedIds()).toEqual([]);
      expect(dev.idReads()).toBe(0);
    });

    it('are kept while nothing is decided (required mode, unset)', () => {
      const dev = legacy();
      const { c } = dev.client();
      c.setConsent({ v: 1 });
      expect(dev.storedIds()).toEqual([
        'maqetin.anonymousId',
        'maqetin.deviceId',
        'maqetin.userId',
        'mq_aid',
      ]);
    });
  });

  it('wipeLocalData in optOut mode deletes everything, then collects again under a new id', async () => {
    const dev = new Device('https://brand.example/');
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    c.setConsent({ v: 1 });
    c.track('before');
    await c.flush();
    const before = dev.tracks('before')[0]?.anonymousId;
    c.wipeLocalData();
    expect(dev.ls.has('maqetin.consent')).toBe(false);
    expect(dev.ls.get('maqetin.anonymousId')).not.toBe(before);
    c.track('after');
    await c.flush();
    expect(dev.tracks('after')[0]?.anonymousId).not.toBe(before);
    expect(dev.tracks('after')[0]?.context?.consent).not.toHaveProperty('v');
  });

  it('every event carries the consent snapshot, with the text version and when it was set', async () => {
    const dev = new Device('https://brand.example/');
    const { c } = dev.client({ autoPageViews: false });
    c.setConsent({ analytics: 'granted', adUserData: 'denied', push: 'granted', v: 3 });
    c.track('x');
    await c.flush();
    expect(dev.tracks('x')[0]?.context?.consent).toEqual({
      analytics: 'granted',
      adStorage: 'unset',
      adUserData: 'denied',
      adPersonalization: 'unset',
      push: 'granted',
      gpc: false,
      childDirected: false,
      v: 3,
      ts: NOW.toISOString(),
    });
    expect(dev.invalid).toEqual([]);
  });

  it.each([
    ['a date alone', { ts: '2026-01-01' }, { ts: '2026-01-01T00:00:00.000Z' }],
    ['an offset', { ts: '2026-01-01T12:00:00+02:00' }, { ts: '2026-01-01T10:00:00.000Z' }],
    ['a year past 9999', { ts: '+275760-09-13T00:00:00.000Z' }, {}],
    ['no date', { ts: 'yesterday' }, {}],
    ['a version that is text', { v: '3' }, {}],
    ['a negative version', { v: -1 }, {}],
    ['a version with a fraction', { v: 1.5 }, {}],
  ])('a stored record with %s goes in RFC 3339 or not at all', async (_name, extra, want) => {
    const dev = new Device('https://brand.example/');
    dev.ls.set('maqetin.consent', JSON.stringify({ analytics: 'granted', ...extra }));
    const { c } = dev.client({ autoPageViews: false });
    c.track('x');
    await c.flush();
    const consent = dev.tracks('x')[0]?.context?.consent;
    expect(consent?.ts).toBe((want as { ts?: string }).ts);
    expect(consent).not.toHaveProperty('v');
    expect(dev.invalid).toEqual([]);
  });

  it('the init consent option is merged over the stored record', async () => {
    const dev = new Device('https://brand.example/');
    dev.storeConsent('denied', 'granted');
    const { c } = dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    c.track('x');
    await c.flush();
    expect(dev.tracks('x')[0]?.context?.consent).toMatchObject({
      analytics: 'granted',
      adStorage: 'granted',
    });
  });

  it('refuses a consent value it does not know, and a bad consentMode', () => {
    const dev = new Device('https://brand.example/');
    const { c, onError } = dev.client();
    expect(c.setConsent({ analytics: 'yes' as Value })).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'invalid_call' }));
    expect(() => dev.client({ consentMode: 'off' as 'optOut' })).toThrow(/consentMode/);
    expect(() => dev.client({ consent: { v: -1 } })).toThrow(/consent\.v/);
  });

  it('disableAutoCollection still sends the snapshot, and reads no URL', async () => {
    const dev = new Device();
    const { c } = dev.client({
      consentMode: 'optOut',
      disableAutoCollection: true,
      autoPageViews: false,
    });
    c.track('x');
    await c.flush();
    expect(Object.keys(dev.tracks('x')[0]?.context ?? {})).toEqual(['consent']);
    expect(dev.ls.has('maqetin.touchpoint')).toBe(false);
  });
});

describe('Global Privacy Control', () => {
  it('is reported in the snapshot, and does not stop collection', async () => {
    const dev = new Device('https://brand.example/', { globalPrivacyControl: true });
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    expect(c.track('x')).toBe(true);
    await c.flush();
    expect(dev.tracks('x')[0]?.context?.consent?.gpc).toBe(true);
  });

  it('is false when the browser has none', async () => {
    const dev = new Device('https://brand.example/', {});
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    c.track('x');
    await c.flush();
    expect(dev.tracks('x')[0]?.context?.consent?.gpc).toBe(false);
  });
});

describe('userAgentData', () => {
  const uaData = {
    brands: Array.from({ length: 12 }, (_, i) => ({
      brand: `B${i}${'b'.repeat(120)}`,
      version: `${i}${'9'.repeat(40)}`,
    })),
    mobile: false,
    platform: `macOS${'x'.repeat(80)}`,
    getHighEntropyValues: () => {
      throw new Error('never called');
    },
  };

  it('is sent, cut to the wire caps, with ad storage consent', async () => {
    const dev = new Device('https://brand.example/', { userAgentData: uaData });
    dev.storeConsent('granted', 'granted');
    const { c } = dev.client({ autoPageViews: false });
    c.track('x');
    await c.flush();
    const sent = dev.tracks('x')[0]?.context?.userAgentData as {
      brands: Array<{ brand: string; version: string }>;
      platform: string;
      mobile: boolean;
    };
    expect(sent.brands).toHaveLength(10);
    expect(sent.brands[0]?.brand).toHaveLength(100);
    expect(sent.brands[0]?.version).toHaveLength(32);
    expect(sent.platform).toHaveLength(64);
    expect(sent.mobile).toBe(false);
    expect(dev.invalid).toEqual([]);
  });

  it('is not sent without ad storage consent', async () => {
    const dev = new Device('https://brand.example/', { userAgentData: uaData });
    dev.storeConsent('granted', 'denied');
    const { c } = dev.client({ autoPageViews: false });
    c.track('x');
    await c.flush();
    expect(dev.tracks('x')[0]?.context).not.toHaveProperty('userAgentData');
  });

  it('a getter that throws costs nothing', async () => {
    const nav = {};
    Object.defineProperty(nav, 'userAgentData', {
      get() {
        throw new Error('blocked');
      },
    });
    const dev = new Device('https://brand.example/', nav);
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    expect(c.track('x')).toBe(true);
    await c.flush();
    expect(dev.tracks('x')[0]?.context).not.toHaveProperty('userAgentData');
  });
});

describe('where the anonymous id lives', () => {
  async function anonymousIdOf(dev: Device): Promise<string | undefined> {
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    c.track('x');
    await c.flush();
    return dev.tracks('x').at(-1)?.anonymousId;
  }

  it('both work: localStorage and the mq_aid cookie, and a reload keeps it', async () => {
    const dev = new Device('https://brand.example/');
    const first = await anonymousIdOf(dev);
    expect(dev.ls.get('maqetin.anonymousId')).toBe(first);
    expect(dev.cookies.get('mq_aid')).toBe(first);
    expect(await anonymousIdOf(dev)).toBe(first);
  });

  it('cookies blocked: in localStorage only, and a reload keeps it', async () => {
    const dev = new Device('https://brand.example/');
    dev.cookiesBlocked = true;
    const first = await anonymousIdOf(dev);
    expect(dev.ls.get('maqetin.anonymousId')).toBe(first);
    expect(dev.cookies.size).toBe(0);
    expect(await anonymousIdOf(dev)).toBe(first);
  });

  it('localStorage blocked: in the mq_aid cookie only, and a reload keeps it', async () => {
    const dev = new Device('https://brand.example/');
    dev.lsBlocked = true;
    const first = await anonymousIdOf(dev);
    expect(dev.ls.size).toBe(0);
    expect(dev.cookies.get('mq_aid')).toBe(first);
    expect(await anonymousIdOf(dev)).toBe(first);
  });

  it('both blocked: in memory only, and a reload starts a new one', async () => {
    const dev = new Device('https://brand.example/');
    dev.lsBlocked = true;
    dev.cookiesBlocked = true;
    const first = await anonymousIdOf(dev);
    expect(first).toEqual(expect.any(String));
    expect(dev.ls.size + dev.cookies.size).toBe(0);
    const second = await anonymousIdOf(dev);
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });

  it('a server-set mq_aid wins over localStorage, which takes its value, and is never rewritten', async () => {
    const dev = new Device('https://brand.example/');
    dev.cookies.set('mq_aid', 'srv-aid-1');
    dev.ls.set('maqetin.anonymousId', 'old-ls-id');
    expect(await anonymousIdOf(dev)).toBe('srv-aid-1');
    expect(dev.ls.get('maqetin.anonymousId')).toBe('srv-aid-1');
    expect(dev.cookieLog.filter((e) => e.op === 'write')).toEqual([]);
  });

  it('a cookie value over 64 characters is not an id', async () => {
    const dev = new Device('https://brand.example/');
    dev.cookies.set('mq_aid', 'x'.repeat(65));
    dev.ls.set('maqetin.anonymousId', 'ls-id');
    expect(await anonymousIdOf(dev)).toBe('ls-id');
    expect(dev.cookies.get('mq_aid')).toBe('ls-id');
  });

  it.each([
    ['the server on brand.example, the client host-only', 'brand.example', undefined],
    ['the server host-only, the client on brand.example', undefined, 'brand.example'],
  ])(
    'cookie scopes differ (%s): reset() and a withdrawal still hold',
    async (_name, serverDomain, cookieDomain) => {
      const dev = new Device('https://www.brand.example/');
      dev.cookies.set('mq_aid', 'srv-aid-1', serverDomain);
      dev.cookies.set('mq_tp', `gclid=srv&t=${NOW.getTime()}`, serverDomain);
      const opts = { consentMode: 'optOut' as const, autoPageViews: false, cookieDomain };
      const first = dev.client(opts);
      first.c.track('before');
      first.c.reset();
      first.c.track('after');
      await first.c.flush();
      const after = dev.tracks('after')[0]?.anonymousId;
      expect(dev.tracks('before')[0]?.anonymousId).toBe('srv-aid-1');
      expect(after).not.toBe('srv-aid-1');
      expect(dev.cookies.entries.filter((e) => e.name === 'mq_aid')).toHaveLength(1);
      expect(first.onError).not.toHaveBeenCalled();

      const reload = dev.client(opts);
      reload.c.track('reload');
      await reload.c.flush();
      expect(dev.tracks('reload')[0]?.anonymousId).toBe(after);

      reload.c.optOut();
      expect(dev.cookies.size).toBe(0);
    },
  );

  it('a withdrawal expires a cookie on any parent domain of the host, without cookieDomain', () => {
    const dev = new Device('https://shop.eu.brand.example/');
    dev.cookies.set('mq_aid', 'a1', 'brand.example');
    dev.cookies.set('mq_aid', 'a2', 'eu.brand.example');
    dev.cookies.set('mq_tp', `gclid=g&t=${NOW.getTime()}`, 'shop.eu.brand.example');
    dev.cookies.set('mq_tp', `gclid=g&t=${NOW.getTime()}`);
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    c.optOut();
    expect(dev.cookies.entries).toEqual([]);
  });

  it('an analytics withdrawal leaves _fbc alone: an ad platform may hold it under its own ads grant', () => {
    const dev = new Device('https://www.brand.example/');
    dev.cookies.set('_fbc', `fb.1.${NOW.getTime()}.IwAR0`, 'brand.example');
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    c.optOut();
    expect(dev.cookies.has('_fbc')).toBe(true);
  });

  it.each([
    [
      'ad storage denied while collecting, ads never on',
      { consent: { analytics: 'granted' as const } },
      (c: MaqetinClient) => c.setConsent({ adStorage: 'denied' }),
    ],
    [
      'ad storage denied with analytics undecided',
      {},
      (c: MaqetinClient) => c.setConsent({ adStorage: 'denied' }),
    ],
    [
      'a start with ad storage denied and analytics undecided',
      { consent: { adStorage: 'denied' as const } },
      () => undefined,
    ],
  ])('%s expires _fbc', (_name, opts, act) => {
    const dev = new Device('https://www.brand.example/');
    dev.cookies.set('_fbc', `fb.1.${NOW.getTime()}.IwAR0`, 'brand.example');
    const { c } = dev.client({ ...opts, autoPageViews: false });
    act(c);
    expect(dev.cookies.has('_fbc')).toBe(false);
  });

  it('ad storage back to unset keeps _fbc: only a denial deletes it', () => {
    const dev = new Device('https://www.brand.example/?gclid=g1');
    dev.cookies.set('_fbc', `fb.1.${NOW.getTime()}.IwAR0`, 'brand.example');
    const { c } = dev.client({
      consent: { analytics: 'granted', adStorage: 'granted' },
      autoPageViews: false,
    });
    c.setConsent({ adStorage: 'unset' });
    expect(dev.cookies.has('_fbc')).toBe(true);
  });

  it.each([['a host with an underscore', 'https://my_app.brand.example/']])(
    'a withdrawal on %s expires a cookie on the parent domain',
    (_name, href) => {
      const dev = new Device(href);
      dev.cookies.set('mq_aid', 'a1', 'brand.example');
      const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
      c.optOut();
      expect(dev.cookies.has('mq_aid')).toBe(false);
    },
  );

  it('a start with ad storage denied expires _fbc', () => {
    const dev = new Device('https://www.brand.example/');
    dev.cookies.set('_fbc', `fb.1.${NOW.getTime()}.IwAR0`, 'brand.example');
    dev.client({
      consent: { analytics: 'granted', adStorage: 'denied' },
      autoPageViews: false,
    });
    expect(dev.cookies.has('_fbc')).toBe(false);
  });

  it.each([
    ['ad storage is withdrawn', (c: MaqetinClient) => c.setConsent({ adStorage: 'denied' })],
    [
      'analytics and ad storage are denied',
      (c: MaqetinClient) => c.setConsent({ analytics: 'denied', adStorage: 'denied' }),
    ],
    ['wipeLocalData()', (c: MaqetinClient) => c.wipeLocalData()],
  ])('the _fbc cookie a server set is expired in every scope when %s', (_name, act) => {
    const dev = new Device('https://www.brand.example/');
    dev.cookies.set('_fbc', `fb.1.${NOW.getTime()}.IwAR0`, 'brand.example');
    dev.cookies.set('_fbc', `fb.2.${NOW.getTime()}.IwAR0`);
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    act(c);
    expect(dev.cookies.has('_fbc')).toBe(false);
  });

  it('a location with no hostname: the scopes come from the page address', () => {
    const dev = new Device('https://www.brand.example/');
    dev.cookies.set('mq_aid', 'a1', 'brand.example');
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    vi.stubGlobal('location', { href: dev.href });
    c.optOut();
    expect(dev.cookies.has('mq_aid')).toBe(false);
  });

  it('a cookie the SDK cannot replace (another path) is reported, once the write is read back', async () => {
    const dev = new Device('https://brand.example/');
    dev.cookies.set('mq_aid', 'path-aid', undefined, '/shop');
    const { c, onError } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    c.reset();
    expect(onError.mock.calls.map((call) => call[0])).toEqual([
      expect.objectContaining({
        kind: 'invalid_call',
        message: expect.stringContaining('cookieDomain'),
        dropped: 0,
      }),
    ]);
  });

  it('a storage the host passes turns the cookie layer off', async () => {
    const dev = new Device('https://brand.example/');
    const { memoryStorage } = await import('./index.js');
    const { c } = dev.client({ consentMode: 'optOut', storage: memoryStorage() });
    c.track('x');
    await c.flush();
    expect(dev.cookieLog).toEqual([]);
  });
});

describe('touchpoints', () => {
  it('the click ids go on the first event only: not on the next one, nor after a reload', async () => {
    const dev = new Device();
    const { c } = dev.client({ consentMode: 'optOut' });
    c.track('next');
    await c.flush();
    const [view] = dev.tracks('page.viewed');
    expect(view?.context?.campaign).toEqual({
      source: 'ads',
      clickIds: { gclid: 'Cj0KCQ', fbclid: 'IwAR0' },
      capturedAt: NOW.toISOString(),
    });
    expect(dev.tracks('next')[0]?.context?.campaign).toBeUndefined();
    expect(dev.ls.get('maqetin.touchpoint')).toBe(`gclid=Cj0KCQ&fbclid=IwAR0&t=${NOW.getTime()}`);
    expect(dev.cookies.get('mq_tp')).toBe(dev.ls.get('maqetin.touchpoint'));

    vi.setSystemTime(NOW.getTime() + 60_000);
    const reload = dev.client({ consentMode: 'optOut' });
    reload.c.track('after-reload');
    await reload.c.flush();
    expect(dev.withClickIds()).toHaveLength(1);
    expect(dev.sent.filter((i) => i.context?.campaign !== undefined)).toHaveLength(1);
    expect(dev.invalid).toEqual([]);
  });

  it('a UTM-only landing sends its campaign once: on the first track, never on an identify or the next track', async () => {
    const dev = new Device('https://brand.example/landing?utm_source=linkedin&utm_campaign=b2b');
    const { c } = dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    c.identify('u_1');
    c.track('pricing.viewed');
    c.track('signed.up');
    await c.flush();
    const withCampaign = dev.sent.filter((i) => i.context?.campaign !== undefined);
    expect(withCampaign).toHaveLength(1);
    expect(withCampaign[0]).toMatchObject({ type: 'track', event: 'pricing.viewed' });
    expect(withCampaign[0]?.context?.campaign).toEqual({ source: 'linkedin', name: 'b2b' });
  });

  it('a new campaign on the same page is a new touch; going back to one already sent is not', async () => {
    const dev = new Device('https://brand.example/?utm_source=google');
    const { c } = dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    c.track('a');
    dev.href = 'https://brand.example/?utm_source=tiktok';
    c.track('b');
    dev.href = 'https://brand.example/?utm_source=google';
    c.track('c');
    await c.flush();
    const source = (i: Item) => (i.context?.campaign as { source?: string } | undefined)?.source;
    expect(dev.sent.map(source)).toEqual(['google', 'tiktok', undefined]);
  });

  it('without ad storage the campaign still goes once, without click ids', async () => {
    const dev = new Device();
    const { c } = dev.client({ consent: { analytics: 'granted', adStorage: 'denied' } });
    c.track('next');
    await c.flush();
    expect(dev.tracks('page.viewed')[0]?.context?.campaign).toEqual({ source: 'ads' });
    expect(dev.tracks('next')[0]?.context?.campaign).toBeUndefined();
  });

  it('a campaign sent with the click ids is not sent again on a page without them', async () => {
    const dev = new Device('https://brand.example/?gclid=G1');
    const { c } = dev.client({
      consent: { analytics: 'granted', adStorage: 'granted' },
      autoPageViews: false,
    });
    c.identify('u_1');
    dev.href = 'https://brand.example/p?utm_source=news';
    c.track('a');
    c.track('b');
    await c.flush();
    expect(dev.tracks('a')[0]?.context?.campaign).toMatchObject({
      source: 'news',
      clickIds: { gclid: 'G1' },
    });
    expect(dev.tracks('b')[0]?.context?.campaign).toBeUndefined();
  });

  it('a campaign sent with the click ids is not sent again after ad storage is withdrawn', async () => {
    const dev = new Device('https://brand.example/?utm_source=ads&gclid=G1');
    const { c } = dev.client({ consent: { analytics: 'granted', adStorage: 'granted' } });
    c.setConsent({ adStorage: 'denied' });
    c.track('next');
    await c.flush();
    expect(dev.tracks('page.viewed')[0]?.context?.campaign).toMatchObject({ source: 'ads' });
    expect(dev.tracks('next')[0]?.context?.campaign).toBeUndefined();
  });

  it('a refused track does not use up the campaign', async () => {
    const dev = new Device('https://brand.example/?utm_source=google');
    const { c } = dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    c.track('too.big', { blob: 'x'.repeat(40_000) });
    c.track('next');
    await c.flush();
    expect(dev.tracks('next')[0]?.context?.campaign).toEqual({ source: 'google' });
  });

  it('an identify never carries the click ids: the next track does (a touchpoint is made from a track)', async () => {
    const dev = new Device();
    const { c } = dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    c.setConsent({ adStorage: 'granted' });
    c.identify('u_1');
    c.track('signed.up');
    await c.flush();
    const withIds = dev.sent.filter((i) => i.context?.campaign?.clickIds !== undefined);
    expect(withIds.map((i) => i.type)).toEqual(['track']);
    expect(withIds[0]).toMatchObject({ event: 'signed.up' });
  });

  it('the consent option stamps a new answer once; the same answer on the next load keeps its time', () => {
    const dev = new Device();
    dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    const first = JSON.parse(dev.ls.get('maqetin.consent') ?? '{}').ts;
    expect(first).toBe(NOW.toISOString());
    vi.setSystemTime(NOW.getTime() + DAY);
    dev.client({ consent: { analytics: 'granted' }, autoPageViews: false });
    expect(JSON.parse(dev.ls.get('maqetin.consent') ?? '{}').ts).toBe(first);
    dev.client({ consent: { analytics: 'granted', adStorage: 'granted' }, autoPageViews: false });
    expect(JSON.parse(dev.ls.get('maqetin.consent') ?? '{}').ts).toBe(
      new Date(NOW.getTime() + DAY).toISOString(),
    );
  });

  it('setConsent with the same answer again keeps its time', () => {
    const dev = new Device();
    const { c } = dev.client({ autoPageViews: false });
    c.setConsent({ analytics: 'granted' });
    vi.setSystemTime(NOW.getTime() + 1_000);
    c.setConsent({ analytics: 'granted' });
    expect(JSON.parse(dev.ls.get('maqetin.consent') ?? '{}').ts).toBe(NOW.toISOString());
    c.setConsent({ analytics: 'granted', v: 2 });
    expect(JSON.parse(dev.ls.get('maqetin.consent') ?? '{}').ts).toBe(
      new Date(NOW.getTime() + 1_000).toISOString(),
    );
  });

  it('new click ids are a new touchpoint, sent once', async () => {
    const dev = new Device();
    await dev.client({ consentMode: 'optOut' }).c.flush();
    dev.href = 'https://brand.example/?msclkid=m1';
    await dev.client({ consentMode: 'optOut' }).c.flush();
    expect(dev.withClickIds().map((i) => i.context?.campaign?.clickIds)).toEqual([
      { gclid: 'Cj0KCQ', fbclid: 'IwAR0' },
      { msclkid: 'm1' },
    ]);
  });

  it('the mq_tp cookie a server set is used on a page without click ids', async () => {
    const dev = new Device('https://brand.example/pricing');
    const captured = NOW.getTime() - DAY;
    dev.cookies.set(
      'mq_tp',
      encodeTouchpoint({ clickIds: { gclid: 'srv' }, capturedAtMs: captured }),
    );
    const { c } = dev.client({ consentMode: 'optOut' });
    await c.flush();
    expect(dev.tracks('page.viewed')[0]?.context?.campaign).toEqual({
      clickIds: { gclid: 'srv' },
      capturedAt: new Date(captured).toISOString(),
    });
    // the server's cookie holds these click ids: it is not written over
    expect(dev.cookieLog.filter((e) => e.op === 'write' && e.cookie.startsWith('mq_tp='))).toEqual(
      [],
    );
  });

  it('click ids already sent are not sent again when a server rewrote mq_tp with a new time', async () => {
    const dev = new Device();
    await dev.client({ consentMode: 'optOut' }).c.flush();
    expect(dev.withClickIds()).toHaveLength(1);
    vi.setSystemTime(NOW.getTime() + DAY);
    dev.cookies.set(
      'mq_tp',
      encodeTouchpoint({
        clickIds: { gclid: 'Cj0KCQ', fbclid: 'IwAR0' },
        capturedAtMs: Date.now(),
      }),
    );
    dev.ls.delete('maqetin.touchpoint');
    dev.href = 'https://brand.example/pricing';
    await dev.client({ consentMode: 'optOut' }).c.flush();
    expect(dev.tracks('page.viewed')).toHaveLength(2);
    expect(dev.withClickIds()).toHaveLength(1);
  });

  it('a touchpoint older than 90 days is ignored, and its stored copy deleted', async () => {
    const dev = new Device('https://brand.example/pricing');
    dev.ls.set(
      'maqetin.touchpoint',
      encodeTouchpoint({ clickIds: { gclid: 'old' }, capturedAtMs: NOW.getTime() - 91 * DAY }),
    );
    const { c } = dev.client({ consentMode: 'optOut' });
    await c.flush();
    expect(dev.withClickIds()).toEqual([]);
    expect(dev.ls.has('maqetin.touchpoint')).toBe(false);
  });

  it('a capture time far in the future is garbage, not a touchpoint', async () => {
    const dev = new Device('https://brand.example/pricing');
    dev.cookies.set('mq_tp', 'gclid=x&t=999999999999999');
    const { c } = dev.client({ consentMode: 'optOut' });
    await c.flush();
    expect(dev.tracks('page.viewed')).toHaveLength(1);
    expect(dev.withClickIds()).toEqual([]);
  });

  it('the click ids wait for an event the queue takes', async () => {
    const dev = new Device();
    const { c } = dev.client({ consentMode: 'optOut', autoPageViews: false });
    expect(c.track('refused', { n: 1n })).toBe(false);
    c.track('taken');
    await c.flush();
    expect(dev.withClickIds().map((i) => i.event)).toEqual(['taken']);
  });

  it('localStorage blocked: the click ids still go once on this page', async () => {
    const dev = new Device();
    dev.lsBlocked = true;
    dev.cookiesBlocked = true;
    const { c } = dev.client({ consentMode: 'optOut' });
    c.track('next');
    await c.flush();
    expect(dev.withClickIds()).toHaveLength(1);
  });

  it.each([
    ['localStorage', 'ls'],
    ['the mq_tp cookie', 'cookie'],
  ] as const)(
    'a lone surrogate in %s is no touchpoint, and throws nowhere',
    async (_name, where) => {
      const value = `gclid=\uD800&t=${NOW.getTime()}`;
      const stored = (dev: Device) =>
        where === 'ls' ? dev.ls.set('maqetin.touchpoint', value) : dev.cookies.set('mq_tp', value);
      const atStart = new Device('https://brand.example/pricing');
      stored(atStart);
      const first = atStart.client({ consent: { analytics: 'granted', adStorage: 'granted' } });
      await first.c.flush();
      expect(atStart.tracks('page.viewed')).toHaveLength(1);
      expect(atStart.withClickIds()).toEqual([]);

      const later = new Device('https://brand.example/pricing');
      stored(later);
      const { c } = later.client();
      expect(c.setConsent({ analytics: 'granted', adStorage: 'granted' })).toBe(true);
      await c.flush();
      expect(later.tracks('page.viewed')).toHaveLength(1);
      expect(later.withClickIds()).toEqual([]);
    },
  );

  it('ad storage granted later captures the touchpoint then; denied deletes it', async () => {
    const dev = new Device();
    dev.storeConsent('granted');
    const { c } = dev.client({ autoPageViews: false });
    c.track('before');
    c.setConsent({ adStorage: 'granted' });
    c.track('granted');
    await c.flush();
    expect(dev.tracks('before')[0]?.context?.campaign).toEqual({ source: 'ads' });
    expect(dev.tracks('granted')[0]?.context?.campaign?.clickIds).toEqual({
      gclid: 'Cj0KCQ',
      fbclid: 'IwAR0',
    });
    c.setConsent({ adStorage: 'denied' });
    expect(dev.ls.has('maqetin.touchpoint')).toBe(false);
    expect(dev.ls.has('maqetin.touchpointSent')).toBe(false);
    expect(dev.cookies.has('mq_tp')).toBe(false);
    expect(dev.cookies.has('mq_aid')).toBe(true);
  });
});
