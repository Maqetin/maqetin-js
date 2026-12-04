import {
  type ConsentRecord,
  consentProblem,
  consentSnapshot,
  isConsentMode,
  mergeConsent,
  readConsent,
  sameConsent,
  unsetConsent,
  userAgentData,
} from './consent.js';
import {
  ANONYMOUS_ID_KEY,
  browserStorage,
  CONSENT_KEY,
  collectContext,
  DEVICE_ID_KEY,
  detectChannel,
  memoryStorage,
  persistentId,
  type StorageLike,
  TOUCHPOINT_KEY,
  TOUCHPOINT_SENT_KEY,
  USER_ID_KEY,
} from './context.js';
import { type CookieJar, documentCookies } from './cookies.js';
import { DEFAULT_INGEST_ENDPOINT } from './endpoints.js';
import { identifyProblem, isNonEmptyString } from './identify.js';
import { MAX_CALL_BYTES, withinUserIdLength } from './limits.js';
import { onNavigate } from './navigation.js';
import { pageContext } from './page.js';
import {
  EventQueue,
  type HoldDecision,
  type QueuedCall,
  type QueueOptions,
  type SendResult,
} from './queue.js';

type Held = Extract<SendResult, { kind: 'hold' }>;

import { count, timestampProblem, warnOnce } from './options.js';
import { readReason } from './reason.js';
import {
  clearTimer,
  type FetchLike,
  g,
  setTimer,
  utf8Length,
  uuid,
  withTimeout,
} from './runtime.js';
import {
  type IdentityToken,
  isIdentityTokenCode,
  readIdentityToken,
  TOKEN_REQUIRED,
} from './token.js';
import {
  decodeTouchpoint,
  encodeTouchpoint,
  FBC,
  isFresh,
  landingFromUrl,
  MQ_AID,
  MQ_AID_MAX_AGE,
  MQ_TP,
  MQ_TP_MAX_AGE,
  type StoredTouchpoint,
  sameClickIds,
} from './touchpoint.js';
import { trackProblem } from './track.js';
import type {
  Channel,
  ConsentInput,
  ConsentMode,
  DeviceItem,
  EventContext,
  IdentityTokenReason,
  IdentityTokenRequest,
  MaqetinError,
  QueueItem,
} from './types.js';

const KEEPALIVE_MAX_BYTES = 60_000;
const TOKEN_HEADER = 'Maqetin-Identity-Token';
/** Ask for a new token this long before `exp`, or at half the time left if that is sooner. */
const TOKEN_LEAD_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;

/** A promise that resolves on the next `fire()`; each fire starts a new one. */
function signal(): { readonly promise: Promise<void>; fire(): void } {
  let resolve: () => void = () => undefined;
  let promise = new Promise<void>((r) => {
    resolve = r;
  });
  return {
    get promise() {
      return promise;
    },
    fire() {
      resolve();
      promise = new Promise<void>((r) => {
        resolve = r;
      });
    },
  };
}

/** The user a stored id names, if it is one the gateway accepts; otherwise nobody (the visitor is anonymous). */
function storedUserId(storage: StorageLike): string | undefined {
  const stored = read(storage, USER_ID_KEY);
  return isNonEmptyString(stored) && withinUserIdLength(stored) ? stored : undefined;
}

/** A stored value, or nothing when the storage refuses the read. */
function read(storage: StorageLike, key: string): string | undefined {
  try {
    return storage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function write(storage: StorageLike, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // unwritable storage: the value lasts this page
  }
}

function remove(storage: StorageLike, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // a storage that cannot forget: nothing more the SDK can do
  }
}

/** An anonymous id the SDK keeps: 1 to 64 characters, as `persistentId` takes it. */
function isAnonymousId(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && value.length <= 64;
}

const TOUCHPOINT_MAX_AGE_MS = MQ_TP_MAX_AGE * 1_000;

/**
 * Where the batches go: an http(s) address, or, on a web page, a path on the page's own origin (a first-party proxy,
 * see the README). A path is resolved here, once, against the page: Node's `fetch` cannot resolve one, so outside a
 * page it would fail inside every send and be retried. A path that a browser reads as another host (`//host`, a
 * backslash or a tab after the first slash) resolves to that host and is refused.
 */
function resolveEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== 'string') throw new Error('maqetin-js needs an http(s) endpoint');
  if (/^https?:\/\//.test(endpoint)) return endpoint;
  if (!endpoint.startsWith('/')) throw new Error('maqetin-js needs an http(s) endpoint');
  const page = detectChannel() === 'web' ? g.location?.href : undefined;
  if (page === undefined)
    throw new Error(
      'maqetin-js: an endpoint that is a path works on a web page only; give the full https:// address',
    );
  try {
    const Url = g.URL;
    const home = Url && new Url(page);
    const resolved = Url && home && new Url(endpoint, home.href);
    if (home && resolved && /^https?:$/.test(resolved.protocol) && resolved.origin === home.origin)
      return resolved.href;
  } catch {
    // an address the platform cannot parse is refused below
  }
  throw new Error('maqetin-js needs an http(s) endpoint');
}

export interface ClientOptions {
  /**
   * The public key, `mq_live_...` (the publishable kind). Sent only as the `Authorization: Bearer` header; never logged or
   * reported. A secret key is refused: it belongs on a server, never in a client.
   */
  publicKey: string;
  /**
   * The ingestion gateway. Default `https://in.maqetin.com`. On a web page it may also be a path on your own site
   * (`/relay`) that your server forwards to the gateway, so the page sends to its own domain.
   */
  endpoint?: string;
  /** Send when this many calls are queued (at most 100, the gateway's batch limit). Default 20. */
  flushAt?: number;
  /** Send whatever is queued this long after the first call. Default 100 ms: events reach the profile and the event store in near real time. */
  flushIntervalMs?: number;
  /** Calls queued at most; a call beyond it is refused and reported. Default 1000. */
  maxQueueSize?: number;
  /** Retries of one batch on 5xx/429/network errors before it is dropped and reported. Default 10. */
  maxRetries?: number;
  /** Backoff: attempt n waits a random time up to min(retryMaxMs, retryBaseMs * 2^n). Defaults 500 ms and 30 s. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Gives up on a request after this long and retries it (same messageIds). Default 10 000 ms. */
  requestTimeoutMs?: number;
  /**
   * Records a page view (`page.viewed`) when the client starts (or, before consent, when consent comes) and whenever a
   * single-page app moves to a new path (`pushState`, `replaceState`, back and forward). Web only. Default true.
   */
  autoPageViews?: boolean;
  /** Turns the auto-collected `context` off. */
  disableAutoCollection?: boolean;
  /**
   * Every dropped call is reported here (never silent), with the gateway's `error` and `at` when it gave them. Default:
   * one `console.warn` per kind of failure.
   */
  onError?: (err: MaqetinError) => void;
  /**
   * Asked for a new identity token for the user: before the current one expires, when there is none for a batch that
   * names the user, and when the gateway refused one. Return the token (or a promise of it), or call
   * `setIdentityToken` later. Until a new token comes, that user's calls are held, not dropped.
   */
  onIdentityTokenExpiring?: (request: IdentityTokenRequest) => unknown;
  /**
   * `required` (default): nothing is stored, read or sent until `analytics` is granted. `optOut`: the SDK collects until
   * the host denies `analytics`; use it only where the law allows.
   */
  consentMode?: ConsentMode;
  /** The consent your consent tool holds now, merged over the record the SDK kept from the last `setConsent`. */
  consent?: Partial<ConsentInput>;
  /** A child-directed site or audience: the SDK stores no id and sends nothing. */
  childDirected?: boolean;
  /**
   * The registrable domain (`brand.example`) for the `mq_aid` and `mq_tp` cookies, so the visitor keeps one id across
   * subdomains. Default: cookies for the page's own host.
   */
  cookieDomain?: string;
  /**
   * Where the ids and the consent record live. Default: `localStorage` and first-party cookies in a browser, memory in
   * Node. A storage you pass replaces both: no cookie is read or written.
   */
  storage?: StorageLike;
  fetch?: FetchLike;
  random?: () => number;
}

/**
 * Maqetin JS SDK (web and Node), Scope §4.2: `identify` and `track`, batched to `POST /v1/batch`, retried with
 * capped backoff and jitter, `messageId` on every call (the gateway's `eventId`, kept across retries) and `sentAt`
 * on every batch (clock-skew correction).
 */
export class MaqetinClient {
  readonly #publicKey: string;
  readonly #endpoint: string;
  readonly #fetch: FetchLike;
  readonly #queueOptions: QueueOptions;
  #queue: EventQueue;
  readonly #storage: StorageLike;
  readonly #cookies: CookieJar | undefined;
  readonly #consentMode: ConsentMode;
  #consent: ConsentRecord;
  #childDirected: boolean;
  /** Analytics consent as last applied: ids are kept and calls are taken only while it is true. */
  #collecting = false;
  /** Ad storage consent as last applied: click ids and `userAgentData` only while it is true. */
  #adCollecting = false;
  readonly #pageViews: boolean;
  #deviceId: string | undefined;
  #touchpoint: StoredTouchpoint | undefined;
  /** The touchpoint last sent, for a storage that cannot keep it. */
  #touchpointSent: StoredTouchpoint | undefined;
  /** The touchpoint of the event being made: marked sent once the queue took the event. */
  #touchpointPending: StoredTouchpoint | undefined;
  /** The UTM campaigns already sent from this page (as JSON), and the one the event being built carries. */
  readonly #campaignsSent = new Set<string>();
  #campaignPending: string | undefined;
  readonly #channel: Channel;
  readonly #autoCollect: boolean;
  readonly #onError: (err: MaqetinError) => void;
  readonly #timeoutMs: number;
  #userId: string | undefined;
  #lastPath: string | undefined;
  #stopPageViews: () => void = () => undefined;
  /** Empty while the SDK is not collecting. */
  #anonymousId = '';
  readonly #onTokenNeeded: ((request: IdentityTokenRequest) => unknown) | undefined;
  #token: IdentityToken | undefined;
  #tokenTimer: unknown;
  #asking: { userId: string } | undefined;
  /** The user the host gave no first token for: their calls go without one until a token or another user comes. */
  #noTokenFor: string | undefined;
  #closed = false;
  /** A cookie a write could not replace, reported once the call that wrote it is done. */
  #hidden: string | undefined;
  #wake = signal();

  constructor(options: ClientOptions) {
    if (typeof options.publicKey !== 'string' || options.publicKey.length === 0)
      throw new Error('maqetin-js needs a publicKey');
    // A secret key reads every contact of the workspace and stays on a server. A page that held one would hand it to
    // anyone who opens the page source, so the SDK never accepts it, in any case, with a space or a scheme in front.
    // The message names no part of the key.
    if (/mq_sec_/i.test(options.publicKey))
      throw new Error(
        'maqetin-js: this is a secret key. A web page or an app holds a public key only; keep secret keys on your server',
      );
    const endpoint = resolveEndpoint(options.endpoint ?? DEFAULT_INGEST_ENDPOINT);
    const fetchImpl = options.fetch ?? g.fetch?.bind(globalThis);
    if (!fetchImpl) throw new Error('maqetin-js needs fetch (pass options.fetch)');
    this.#publicKey = options.publicKey;
    this.#endpoint = endpoint.replace(/\/+$/, '');
    this.#fetch = fetchImpl;
    const mode = options.consentMode ?? 'required';
    if (!isConsentMode(mode))
      throw new Error("maqetin-js: consentMode must be 'required' or 'optOut'");
    const problem = options.consent === undefined ? undefined : consentProblem(options.consent);
    if (problem) throw new Error(`maqetin-js: ${problem}`);
    const domain = options.cookieDomain;
    if (domain !== undefined && (typeof domain !== 'string' || !/^[A-Za-z0-9.-]+$/.test(domain)))
      throw new Error('maqetin-js: cookieDomain must be a domain name, such as brand.example');
    this.#consentMode = mode;
    this.#childDirected = options.childDirected === true;
    this.#storage = options.storage ?? browserStorage() ?? memoryStorage();
    this.#channel = detectChannel();
    // A host that passes its own storage was promised ids that live there only (memoryStorage: until the page closes).
    this.#cookies =
      options.storage === undefined && this.#channel === 'web'
        ? documentCookies(domain)
        : undefined;
    // The consent record is the one thing the SDK reads before consent. The host's current answer is kept over it.
    const stored = readConsent(read(this.#storage, CONSENT_KEY) ?? null);
    this.#consent = mergeConsent(stored, options.consent ?? {});
    if (options.consent !== undefined) {
      // an answer the record did not hold yet is a new answer: it gets its time now. The same answer on every page load
      // keeps the first time, so Maqetin keeps one consent record for it, not one per load
      if (stored.ts === undefined || !sameConsent(stored, this.#consent))
        this.#consent.ts = new Date().toISOString();
      write(this.#storage, CONSENT_KEY, JSON.stringify(this.#consent));
    }
    this.#autoCollect = options.disableAutoCollection !== true;
    this.#onError = options.onError ?? warnOnce();
    this.#timeoutMs = count('requestTimeoutMs', options.requestTimeoutMs, 10_000, 1);
    this.#onTokenNeeded = options.onIdentityTokenExpiring;
    this.#queueOptions = {
      send: (items) => this.#send(items),
      decide: (userId, held) => this.#decide(userId, held),
      ask: (userId, held) => held.ask !== TOKEN_REQUIRED && this.#ask(userId, held.ask),
      gaveUp: (userId) => {
        if (userId === this.#userId && this.#token?.sub !== userId) this.#noTokenFor = userId;
      },
      woken: () => this.#wake.promise,
      flushAt: count('flushAt', options.flushAt, 20, 1),
      flushIntervalMs: count('flushIntervalMs', options.flushIntervalMs, 100, 0),
      maxQueueSize: count('maxQueueSize', options.maxQueueSize, 1_000, 1),
      maxRetries: count('maxRetries', options.maxRetries, 10, 0),
      retryBaseMs: count('retryBaseMs', options.retryBaseMs, 500, 0),
      retryMaxMs: count('retryMaxMs', options.retryMaxMs, 30_000, 0),
      random: options.random ?? Math.random,
      onError: (err) => this.#report(err),
    };
    this.#queue = new EventQueue(this.#queueOptions);
    // A closing tab would lose what is queued in memory: send it while the page is still there (F9).
    if (this.#channel === 'web' && typeof g.addEventListener === 'function') {
      g.addEventListener('pagehide', () => void this.flush());
    }
    this.#pageViews = this.#channel === 'web' && options.autoPageViews !== false;
    if (this.#analyticsAllowed()) {
      this.#start();
      this.#viewThisPage();
    } else if (this.#allows(stored, false) || this.#refused() || stored.analytics === 'denied') {
      // consent the last visit had is gone, or the visitor said no: ids kept before (an older version kept them without
      // asking) go too. A visitor with nothing decided keeps them until the consent tool answers.
      this.#forgetStoredIds();
    } else this.#forgetFbcIfDenied();
    if (this.#pageViews) this.#watchPages();
    // Mobile Safari often never fires pagehide: a page that goes to the background is the last sure moment to send.
    const doc = g.document;
    if (this.#channel === 'web' && typeof doc?.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState === 'hidden') void this.flush();
      });
    }
  }

  /**
   * Identifies the user (and remembers them for `track`). `token` is the identity token your server signed for this
   * user. Returns false if the call was refused (reported).
   */
  identify(
    userId: string,
    traits: Record<string, unknown> = {},
    options: { timestamp?: Date; token?: string } = {},
  ): boolean {
    if (!this.#collecting) return this.#noConsent('identify');
    const problem = identifyProblem(userId, traits) ?? timestampProblem(options.timestamp);
    if (problem) return this.#invalid(problem);
    const token =
      options.token === undefined ? undefined : readIdentityToken(options.token, userId);
    if (typeof token === 'string') return this.#invalid(`identify: ${token}`);
    const call = this.#serialize({
      type: 'identify',
      userId,
      ...this.#base(options.timestamp),
      traits,
    });
    if (typeof call === 'string') return this.#invalid(call);
    const changed = this.#userId !== userId;
    this.#userId = userId;
    try {
      this.#storage.setItem(USER_ID_KEY, userId);
    } catch {
      // unwritable storage: the user stays identified for this page only
    }
    if (token !== undefined) this.#setToken(token);
    else if (this.#token !== undefined && this.#token.sub !== userId) this.#setToken(undefined);
    if (changed) {
      this.#noTokenFor = undefined;
      this.#wake.fire();
    }
    return this.#push(call);
  }

  /**
   * Gives the SDK a new identity token for the identified user (kept in memory only). Calls held for this user are sent
   * again with it. Returns false if it was refused (reported): no user identified, not a JWT, or for another user.
   */
  setIdentityToken(token: string): boolean {
    if (!this.#collecting) return this.#noConsent('setIdentityToken');
    if (this.#userId === undefined)
      return this.#invalid('setIdentityToken needs an identified user: call identify first');
    const read = readIdentityToken(token, this.#userId);
    if (typeof read === 'string') return this.#invalid(`setIdentityToken: ${read}`);
    this.#setToken(read);
    return true;
  }

  /**
   * Records an event for the identified user, or `options.userId`. Before any identify (and after `reset()`) the
   * event is about the anonymous visitor and carries only the `anonymousId`; a later identify of that visitor
   * links it to the user. Returns false if refused (reported).
   */
  track(
    event: string,
    properties: Record<string, unknown> = {},
    options: { userId?: string; timestamp?: Date } = {},
  ): boolean {
    if (!this.#collecting) return this.#noConsent('track');
    // Only an absent userId falls back to the identified user: a null or empty one is a mistake to report.
    const userId = options.userId === undefined ? this.#userId : options.userId;
    const problem = trackProblem(event, properties, userId) ?? timestampProblem(options.timestamp);
    if (problem) return this.#invalid(problem);
    const call = this.#serialize({
      type: 'track',
      ...(userId === undefined ? {} : { userId }),
      ...this.#base(options.timestamp, true),
      event,
      properties,
    });
    if (typeof call === 'string') return this.#invalid(call);
    return this.#push(call);
  }

  /**
   * Records a page view: `page.viewed`, with the page (`path`, `url`, `title`, `referrer`) as properties so a journey
   * can filter on it. The caller's properties are kept beside them and never replace them. In Node there is no page:
   * only the caller's properties are sent.
   */
  page(properties: Record<string, unknown> = {}, options: { timestamp?: Date } = {}): boolean {
    if (!this.#collecting) return this.#noConsent('page');
    return this.track('page.viewed', { ...properties, ...pageContext() }, options);
  }

  /**
   * The automatic page views after the first: each new path (a change of query or fragment is not one). Without consent
   * the page is not even read.
   */
  #watchPages(): void {
    this.#stopPageViews = onNavigate(() => {
      if (!this.#collecting) return;
      const path = pageContext()?.path;
      if (path === undefined || path === this.#lastPath) return;
      this.#lastPath = path;
      this.page();
    });
  }

  /** The automatic view of the page the visitor is on now: when the client starts, or when consent comes. */
  #viewThisPage(): void {
    if (!this.#pageViews || this.#closed) return;
    this.#lastPath = pageContext()?.path;
    this.page();
  }

  /**
   * Sets the host's consent; purposes not given keep their value. `v` is the version of your consent text. A changed
   * answer is stamped with the time now; the same answer again keeps its time. A grant of
   * `analytics` starts collecting (the view of the current page goes then); a withdrawal drops what is queued and
   * deletes the stored ids. Returns false if refused (reported).
   */
  setConsent(consent: Partial<ConsentInput>): boolean {
    const problem = consentProblem(consent);
    if (problem) return this.#invalid(`setConsent: ${problem}`);
    this.#applyConsent(() => {
      const next = mergeConsent(this.#consent, consent);
      // the same answer again (a consent tool that calls back on every load) keeps its time: one record per answer
      if (next.ts === undefined || !sameConsent(this.#consent, next))
        next.ts = new Date().toISOString();
      this.#consent = next;
      write(this.#storage, CONSENT_KEY, JSON.stringify(this.#consent));
    });
    return true;
  }

  /** `setConsent({ analytics: 'granted' })`. */
  optIn(): void {
    this.setConsent({ analytics: 'granted' });
  }

  /** `setConsent({ analytics: 'denied' })`: stops collecting, drops what is queued, deletes the stored ids. */
  optOut(): void {
    this.setConsent({ analytics: 'denied' });
  }

  /** A child-directed visitor: no id is stored and nothing is sent. Turning it on is a withdrawal. */
  setChildDirected(childDirected: boolean): void {
    this.#applyConsent(() => {
      this.#childDirected = childDirected === true;
    });
  }

  /**
   * Deletes everything the SDK keeps on the device: the queued calls, the ids, the touchpoint and the consent record.
   * Consent is `unset` again: in `required` mode nothing is collected until the next grant.
   */
  wipeLocalData(): void {
    if (this.#collecting) this.#stop();
    else this.#forgetStoredIds();
    this.#cookies?.remove(FBC);
    remove(this.#storage, CONSENT_KEY);
    this.#consent = unsetConsent();
    if (this.#analyticsAllowed()) this.#start();
  }

  /** Whether `analytics` lets the SDK keep ids and send events. A child-directed visitor never does. */
  #analyticsAllowed(): boolean {
    return this.#allows(this.#consent, this.#childDirected);
  }

  #allows(consent: ConsentRecord, childDirected: boolean): boolean {
    if (childDirected) return false;
    return this.#consentMode === 'required'
      ? consent.analytics === 'granted'
      : consent.analytics !== 'denied';
  }

  /** Whether the click ids and `userAgentData` may be read and kept. */
  #adAllowed(): boolean {
    const ad = this.#consent.adStorage;
    return (
      this.#analyticsAllowed() &&
      (ad === 'granted' || (this.#consentMode === 'optOut' && ad !== 'denied'))
    );
  }

  /** Changes the consent state, then starts or stops what it now allows. */
  #applyConsent(change: () => void): void {
    change();
    this.#forgetFbcIfDenied();
    const allowed = this.#analyticsAllowed();
    if (allowed && !this.#collecting) {
      this.#start();
      this.#viewThisPage();
    } else if (!allowed && this.#collecting) this.#stop();
    else if (allowed) {
      const ad = this.#adAllowed();
      if (ad && !this.#adCollecting) this.#startAds();
      else if (!ad && this.#adCollecting) this.#stopAds();
      this.#reportHidden();
    } else if (this.#refused()) this.#forgetStoredIds();
  }

  /** An explicit no: `analytics` denied, or a child-directed visitor. */
  #refused(): boolean {
    return this.#consent.analytics === 'denied' || this.#childDirected;
  }

  /** Consent is here: the ids from the device (or new ones), the identified user, and the touchpoint. Not once closed. */
  #start(): void {
    if (this.#closed) return;
    this.#collecting = true;
    this.#anonymousId = this.#readAnonymousId();
    this.#keepAnonymousId(this.#anonymousId);
    this.#userId = storedUserId(this.#storage);
    if (this.#adAllowed()) this.#startAds();
    else this.#forgetFbcIfDenied();
    this.#reportHidden();
  }

  /** Consent is withdrawn: what is queued is dropped, the user and the token are forgotten, the stored ids deleted. */
  #stop(): void {
    const dropped = this.#queue.abandon(false);
    if (!this.#closed) this.#queue = new EventQueue(this.#queueOptions);
    this.#collecting = false;
    this.#adCollecting = false;
    this.#userId = undefined;
    this.#noTokenFor = undefined;
    this.#setToken(undefined);
    this.#wake.fire();
    this.#anonymousId = '';
    this.#deviceId = undefined;
    this.#touchpoint = undefined;
    this.#touchpointSent = undefined;
    this.#campaignsSent.clear();
    this.#forgetStoredIds();
    // last: an onError that calls back in finds nothing collecting
    if (dropped > 0)
      this.#report({
        kind: 'consent',
        message: 'consent was withdrawn; the calls not yet accepted were dropped',
        dropped,
      });
  }

  #forgetStoredIds(): void {
    for (const key of [
      ANONYMOUS_ID_KEY,
      DEVICE_ID_KEY,
      USER_ID_KEY,
      TOUCHPOINT_KEY,
      TOUCHPOINT_SENT_KEY,
    ])
      remove(this.#storage, key);
    this.#cookies?.remove(MQ_AID);
    this.#cookies?.remove(MQ_TP);
    this.#forgetFbcIfDenied();
  }

  /**
   * `_fbc` is an ad platform's click cookie, which its own script may have set under an ads grant: only a denial of ad
   * storage (or `wipeLocalData()`) deletes it, never an `analytics` answer.
   */
  #forgetFbcIfDenied(): void {
    if (this.#consent.adStorage === 'denied') this.#cookies?.remove(FBC);
  }

  /** A cookie a server set wins over `localStorage`: script storage is the one Safari deletes. */
  #readAnonymousId(): string {
    const cookie = this.#cookies?.get(MQ_AID);
    if (isAnonymousId(cookie)) return cookie;
    const stored = read(this.#storage, ANONYMOUS_ID_KEY);
    return isAnonymousId(stored) ? stored : uuid();
  }

  /**
   * Keeps the id in `localStorage` and in the `mq_aid` cookie. A cookie that already holds it is never written again: a
   * server-set cookie lives longer than any a script may set.
   */
  #keepAnonymousId(id: string): void {
    if (read(this.#storage, ANONYMOUS_ID_KEY) !== id) write(this.#storage, ANONYMOUS_ID_KEY, id);
    if (this.#cookies !== undefined && this.#cookies.get(MQ_AID) !== id)
      this.#setCookie(MQ_AID, id, MQ_AID_MAX_AGE);
  }

  /**
   * Writes a cookie after expiring it in every scope, so one a server set on another domain cannot shadow it. One still
   * read back with another value (a cookie on another path) is reported by `#reportHidden`.
   */
  #setCookie(name: string, value: string, maxAgeSeconds: number): void {
    const cookies = this.#cookies;
    if (cookies === undefined) return;
    cookies.remove(name);
    cookies.set(name, value, maxAgeSeconds);
    const back = cookies.get(name);
    if (back !== undefined && back !== value) this.#hidden = name;
  }

  /** Reports a cookie `#setCookie` could not replace; called once the state is settled. */
  #reportHidden(): void {
    const name = this.#hidden;
    this.#hidden = undefined;
    if (name !== undefined)
      this.#report({
        kind: 'invalid_call',
        message: `another ${name} cookie (another domain or path) hides the one the SDK wrote: give cookieDomain the domain your server sets its cookies on`,
        dropped: 0,
      });
  }

  #device(): string {
    this.#deviceId ??= persistentId(this.#storage, DEVICE_ID_KEY);
    return this.#deviceId;
  }

  /**
   * Ad storage consent is here: the touchpoint of this page's URL (its click ids), else the one kept in the `mq_tp`
   * cookie or in `localStorage`. One older than 90 days is ignored. Nothing is read with auto-collection off.
   */
  #startAds(): void {
    if (this.#closed) return;
    this.#adCollecting = true;
    if (!this.#autoCollect) return;
    const now = Date.now();
    const fresh = (tp: StoredTouchpoint | undefined): tp is StoredTouchpoint => isFresh(tp, now);
    const href = g.location?.href;
    const clickIds = typeof href === 'string' ? landingFromUrl(href)?.clickIds : undefined;
    const cookie = decodeTouchpoint(this.#cookies?.get(MQ_TP));
    const stored = decodeTouchpoint(read(this.#storage, TOUCHPOINT_KEY));
    if (stored !== undefined && !fresh(stored)) remove(this.#storage, TOUCHPOINT_KEY);
    const kept = [cookie, stored].filter(fresh);
    // a reload of the landing URL is the same touchpoint, not a new one
    const tp =
      clickIds === undefined
        ? kept[0]
        : (kept.find((k) => sameClickIds(k.clickIds, clickIds)) ?? { clickIds, capturedAtMs: now });
    this.#touchpoint = tp;
    if (tp === undefined) return;
    const value = encodeTouchpoint(tp);
    if (read(this.#storage, TOUCHPOINT_KEY) !== value) write(this.#storage, TOUCHPOINT_KEY, value);
    if (this.#cookies !== undefined && !(cookie && sameClickIds(cookie.clickIds, tp.clickIds))) {
      const left = Math.floor((tp.capturedAtMs + TOUCHPOINT_MAX_AGE_MS - now) / 1_000);
      if (left > 0) this.#setCookie(MQ_TP, value, left);
    }
  }

  /** Ad storage consent is withdrawn: the touchpoint is forgotten and deleted. */
  #stopAds(): void {
    this.#adCollecting = false;
    this.#touchpoint = undefined;
    this.#touchpointSent = undefined;
    remove(this.#storage, TOUCHPOINT_KEY);
    remove(this.#storage, TOUCHPOINT_SENT_KEY);
    this.#cookies?.remove(MQ_TP);
    this.#forgetFbcIfDenied();
  }

  /** The touchpoint's click ids, once: on the first event after it was captured, then never again for it. */
  #clickIdsDue(): StoredTouchpoint | undefined {
    const tp = this.#touchpoint;
    if (tp === undefined) return undefined;
    // the same click ids are the same touchpoint, whatever time a later write gave them
    const sent = (other: StoredTouchpoint | undefined) =>
      other !== undefined && sameClickIds(other.clickIds, tp.clickIds);
    if (
      sent(this.#touchpointSent) ||
      sent(decodeTouchpoint(read(this.#storage, TOUCHPOINT_SENT_KEY)))
    )
      return undefined;
    this.#touchpointPending = tp;
    return tp;
  }

  /** Queues an event; the click ids it carries count as sent only once it is queued. */
  #push(call: QueuedCall): boolean {
    const pending = this.#touchpointPending;
    const campaign = this.#campaignPending;
    this.#touchpointPending = undefined;
    this.#campaignPending = undefined;
    const queued = this.#queue.push(this.#withToken(call));
    if (queued && campaign !== undefined) {
      if (this.#campaignsSent.size >= 32) this.#campaignsSent.clear();
      this.#campaignsSent.add(campaign);
    }
    if (queued && pending !== undefined && this.#adCollecting) {
      this.#touchpointSent = pending;
      write(this.#storage, TOUCHPOINT_SENT_KEY, encodeTouchpoint(pending));
    }
    return queued;
  }

  /**
   * Whether the event being built is the touch of the page's UTM campaign. A touchpoint is one per landing, so the
   * campaign goes once: with the click ids when they are due, never again once they were sent (a reload of the
   * landing page), and otherwise on the first track of each campaign value this page sees.
   */
  #campaignDue(utm: EventContext['campaign'], clickIdsDue: boolean): boolean {
    const key = utm === undefined ? undefined : JSON.stringify(utm);
    if (clickIdsDue) {
      this.#campaignPending = key;
      return true;
    }
    if (key === undefined) return false;
    if (this.#campaignsSent.has(key)) return false;
    if (this.#adCollecting && this.#touchpoint !== undefined) {
      const href = g.location?.href;
      const urlIds = typeof href === 'string' ? landingFromUrl(href)?.clickIds : undefined;
      if (urlIds !== undefined && sameClickIds(urlIds, this.#touchpoint.clickIds)) return false;
    }
    this.#campaignPending = key;
    return true;
  }

  /**
   * Forgets the user (logout): later tracks are anonymous until a new identify; a new anonymous id starts. On a web page
   * it first sends a `detach` for this browser that names the user. Does nothing without consent.
   */
  reset(): void {
    if (!this.#collecting) return;
    if (this.#channel === 'web') this.#detach();
    this.#userId = undefined;
    this.#noTokenFor = undefined;
    this.#setToken(undefined);
    this.#wake.fire();
    // A new id in memory whatever the storage does: a storage that cannot forget the old id must not give it back.
    this.#anonymousId = uuid();
    remove(this.#storage, USER_ID_KEY);
    this.#keepAnonymousId(this.#anonymousId);
    this.#reportHidden();
  }

  /** The `device` item that tells the server this browser no longer belongs to the user or to the old anonymous id. */
  #detach(): void {
    const item: DeviceItem = {
      type: 'device',
      action: 'detach',
      platform: 'web',
      deviceId: this.#device(),
      anonymousId: this.#anonymousId,
      ...(this.#userId === undefined ? {} : { userId: this.#userId }),
      messageId: uuid(),
      timestamp: new Date().toISOString(),
    };
    const call = this.#serialize(item);
    if (typeof call !== 'string') this.#queue.push(this.#withToken(call));
  }

  /** Sends everything queued now. */
  flush(): Promise<void> {
    return this.#queue.flush();
  }

  /** Flushes and stops: later calls are refused. Call before a Node process exits. */
  close(): Promise<void> {
    this.#stopPageViews();
    this.#closed = true;
    clearTimer(this.#tokenTimer);
    this.#tokenTimer = undefined;
    this.#wake.fire();
    return this.#queue.close();
  }

  /** Keeps the token and asks for the next one before it expires. A new value wakes the held batches. */
  #setToken(token: IdentityToken | undefined): void {
    if (token?.value === this.#token?.value) return;
    this.#token = token;
    this.#noTokenFor = undefined;
    clearTimer(this.#tokenTimer);
    this.#tokenTimer = undefined;
    if (token !== undefined && !this.#closed) {
      const left = token.exp * 1_000 - Date.now();
      if (left > 0) {
        const askAt = Date.now() + left - Math.min(TOKEN_LEAD_MS, left / 2);
        const arm = (): void => {
          // a timer holds at most about 24.8 days: a later ask is armed again when it fires
          this.#tokenTimer = setTimer(
            () => {
              this.#tokenTimer = undefined;
              if (this.#token !== token) return;
              if (Date.now() < askAt) arm();
              else if (this.#userId === token.sub) this.#ask(token.sub, 'expiring');
            },
            Math.min(askAt - Date.now(), MAX_TIMER_MS),
          );
        };
        arm();
      }
    }
    this.#wake.fire();
  }

  /** The current token rides with a call for its user, so a call made before `reset()` or a user switch keeps it. */
  #withToken(call: QueuedCall): QueuedCall {
    const token = this.#token;
    return call.userId !== undefined && token?.sub === call.userId
      ? { ...call, token: token.value }
      : call;
  }

  /**
   * One request to the host per user at a time; an answer that has not come within `requestTimeoutMs` no longer blocks
   * the next one. A token it returns is used as if passed to `setIdentityToken`.
   */
  #ask(userId: string, reason: IdentityTokenReason): boolean {
    const ask = this.#onTokenNeeded;
    if (ask === undefined || this.#closed || this.#asking?.userId === userId) return false;
    const mine = { userId };
    this.#asking = mine;
    const done = (): void => {
      if (this.#asking === mine) this.#asking = undefined;
    };
    const timer = setTimer(done, this.#timeoutMs);
    let answer: unknown;
    try {
      answer = ask({ userId, reason });
    } catch {
      clearTimer(timer);
      done();
      return true;
    }
    Promise.resolve(answer)
      .then(
        (token) => {
          if (typeof token === 'string' && this.#userId === userId && !this.#closed)
            this.setIdentityToken(token);
        },
        () => undefined,
      )
      .finally(() => {
        clearTimer(timer);
        done();
      });
    return true;
  }

  /**
   * A held batch goes again once a token for its user is here that is not the one refused. A batch waiting for its first
   * token is sent without one once no token can come (its user is gone or the client is closing), as with no callback.
   * A batch whose token the gateway refused is dropped then, and at once when there is no callback to ask. A batch the
   * gateway refused for having no token was sent without one because none could come (no callback, the host gave up, its
   * user is gone or is not the identified user): it is sent again if a token for its user is here now, else dropped at
   * once, never asked for again.
   */
  #decide(userId: string | undefined, held: Held): HoldDecision {
    const token = this.#token;
    if (userId !== undefined && token?.sub === userId && token.value !== held.token)
      return { resend: true };
    const gone = this.#closed || userId === undefined || userId !== this.#userId;
    if (held.ask === 'missing') return gone ? { resend: true } : 'wait';
    if (this.#closed) return { drop: 'the client was closed' };
    if (held.ask === TOKEN_REQUIRED)
      return {
        drop: 'the gateway requires an identity token for its user (token_required) and none is set',
      };
    if (gone) return { drop: 'its user is no longer the identified user' };
    if (this.#onTokenNeeded === undefined)
      return {
        drop: `the gateway refused the identity token (${held.ask}) and there is no onIdentityTokenExpiring to ask`,
      };
    return 'wait';
  }

  /** `touch`: a track, which may carry the touchpoint's click ids (Maqetin records a touchpoint from a track only). */
  #base(at?: Date, touch = false) {
    return {
      messageId: uuid(),
      anonymousId: this.#anonymousId,
      timestamp: (at ?? new Date()).toISOString(),
      channel: this.#channel,
      context: this.#context(touch),
    };
  }

  /** The consent snapshot always; the auto-collected fields unless turned off; the ad fields with ad storage consent. */
  #context(touch: boolean): EventContext {
    this.#touchpointPending = undefined;
    this.#campaignPending = undefined;
    const consent = consentSnapshot(this.#consent, this.#childDirected);
    if (!this.#autoCollect) return { consent };
    const ctx = collectContext(this.#storage, this.#device());
    const utm = ctx.campaign;
    delete ctx.campaign;
    if (this.#adCollecting) {
      const ua = userAgentData();
      if (ua !== undefined) ctx.userAgentData = ua;
    }
    const tp = touch && this.#adCollecting ? this.#clickIdsDue() : undefined;
    if (touch && this.#campaignDue(utm, tp !== undefined)) {
      ctx.campaign = { ...utm };
      if (tp !== undefined) {
        ctx.campaign.clickIds = tp.clickIds;
        ctx.campaign.capturedAt = new Date(tp.capturedAtMs).toISOString();
      }
    }
    ctx.consent = consent;
    return ctx;
  }

  /**
   * The call as JSON, once, with its size: a value JSON cannot hold (a cycle, a BigInt) or a call over MAX_CALL_BYTES is
   * a reason to refuse this call alone, so it never makes the batch it would join fail.
   */
  #serialize(item: QueueItem): QueuedCall | string {
    let json: string;
    try {
      json = JSON.stringify(item);
    } catch {
      return `${item.type} has a value JSON cannot hold (a cycle or a BigInt)`;
    }
    const bytes = utf8Length(json);
    if (bytes > MAX_CALL_BYTES)
      return `${item.type} is ${bytes} bytes as JSON, over ${MAX_CALL_BYTES}`;
    return item.userId === undefined ? { json, bytes } : { json, bytes, userId: item.userId };
  }

  async #send(calls: readonly QueuedCall[]): Promise<SendResult> {
    const body = `{"batch":[${calls.map((c) => c.json).join(',')}],"sentAt":${JSON.stringify(new Date().toISOString())}}`;
    const size = calls.reduce((n, c) => n + c.bytes, 0);
    // A batch holds one user's calls or anonymous ones only, so one token covers it: the newest one for that user, or
    // else the one its calls were made with.
    const user = calls[0]?.userId;
    let token = user !== undefined && this.#token?.sub === user ? this.#token.value : undefined;
    for (let i = calls.length - 1; user !== undefined && token === undefined && i >= 0; i--)
      token = calls[i]?.token;
    if (
      user !== undefined &&
      token === undefined &&
      this.#onTokenNeeded &&
      !this.#closed &&
      user === this.#userId &&
      user !== this.#noTokenFor
    )
      return { kind: 'hold', ask: 'missing' };
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#publicKey}`,
      'Content-Type': 'application/json',
    };
    if (token !== undefined) headers[TOKEN_HEADER] = token;
    const res = await withTimeout(this.#timeoutMs, (signal) =>
      this.#fetch(`${this.#endpoint}/v1/batch`, {
        method: 'POST',
        headers,
        body,
        // Browsers refuse keepalive bodies above 64 KiB (it would fail on every retry): only below 60 KB (F8).
        keepalive: this.#channel === 'web' && size < KEEPALIVE_MAX_BYTES,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (res.status >= 200 && res.status < 300) return { kind: 'ok' };
    // The body may hang after the status arrived: its read has its own timeout and then gives no reason.
    const secrets = token === undefined ? [this.#publicKey] : [this.#publicKey, token];
    const reason = await withTimeout(this.#timeoutMs, () => readReason(res, secrets)).catch(
      (): { error?: string; at?: string[] } => ({}),
    );
    if (res.status === 401 && isIdentityTokenCode(reason.error))
      return { kind: 'hold', ask: reason.error, ...(token === undefined ? {} : { token }) };
    if (
      res.status === 401 &&
      reason.error === TOKEN_REQUIRED &&
      user !== undefined &&
      token === undefined
    )
      return { kind: 'hold', ask: TOKEN_REQUIRED };
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'));
      return {
        kind: 'retry',
        status: res.status,
        reason,
        ...(Number.isFinite(retryAfter) && retryAfter > 0
          ? { retryAfterMs: retryAfter * 1_000 }
          : {}),
      };
    }
    return { kind: 'reject', status: res.status, reason };
  }

  #noConsent(call: string): false {
    const why = this.#childDirected
      ? 'the visitor is child-directed'
      : `analytics consent is ${this.#consent.analytics} (consentMode ${this.#consentMode})`;
    this.#report({ kind: 'consent', message: `${call} was dropped: ${why}`, dropped: 1 });
    return false;
  }

  #invalid(message: string): false {
    this.#report({ kind: 'invalid_call', message, dropped: 1 });
    return false;
  }

  #report(err: MaqetinError): void {
    try {
      this.#onError(err);
    } catch {
      // a throwing error handler must not break the queue
    }
  }
}
