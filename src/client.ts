import {
  ANONYMOUS_ID_KEY,
  browserStorage,
  collectContext,
  detectChannel,
  memoryStorage,
  persistentId,
  type StorageLike,
  USER_ID_KEY,
} from './context.js';
import { DEFAULT_INGEST_ENDPOINT } from './endpoints.js';
import { identifyProblem, isNonEmptyString } from './identify.js';
import { MAX_CALL_BYTES, withinUserIdLength } from './limits.js';
import { onNavigate } from './navigation.js';
import { pageContext } from './page.js';
import { EventQueue, type HoldDecision, type QueuedCall, type SendResult } from './queue.js';

type Held = Extract<SendResult, { kind: 'hold' }>;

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
import { trackProblem } from './track.js';
import type {
  Channel,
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

/**
 * With no `onError`, a drop is still never silent: one console warning per kind of failure (its kind and HTTP status),
 * so a wrong key shows once, not once per batch.
 */
function warnOnce(): (err: MaqetinError) => void {
  const seen = new Set<string>();
  return (err) => {
    const kind = `${err.kind}:${err.status ?? ''}`;
    if (seen.has(kind)) return;
    seen.add(kind);
    g.console?.warn?.(
      `maqetin-js: ${err.message} (${err.dropped} dropped). Later failures of this kind are not repeated; pass onError to see each one`,
    );
  };
}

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
  try {
    const stored = storage.getItem(USER_ID_KEY);
    return isNonEmptyString(stored) && withinUserIdLength(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
}

/** A `timestamp` option must be a valid Date: anything else would throw out of the call. */
function timestampProblem(at: unknown): string | undefined {
  if (at === undefined) return undefined;
  return at instanceof Date && !Number.isNaN(at.getTime())
    ? undefined
    : 'timestamp must be a valid Date';
}

/** A finite integer option, at least `min` (a NaN `maxRetries` would retry forever, F9). */
function count(name: string, value: number | undefined, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`maqetin-js: ${name} must be an integer >= ${min}`);
  }
  return value;
}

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
   * Records a page view (`page.viewed`) when the client starts and whenever a single-page app moves to a new path
   * (`pushState`, `replaceState`, back and forward). Web only. Default true.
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
  /** Where `deviceId` and `anonymousId` live. Default: `localStorage` in a browser, memory in Node. */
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
  readonly #queue: EventQueue;
  readonly #storage: StorageLike;
  readonly #channel: Channel;
  readonly #autoCollect: boolean;
  readonly #onError: (err: MaqetinError) => void;
  readonly #timeoutMs: number;
  #userId: string | undefined;
  #lastPath: string | undefined;
  #stopPageViews: () => void = () => undefined;
  #anonymousId: string;
  readonly #onTokenNeeded: ((request: IdentityTokenRequest) => unknown) | undefined;
  #token: IdentityToken | undefined;
  #tokenTimer: unknown;
  #asking: { userId: string } | undefined;
  /** The user the host gave no first token for: their calls go without one until a token or another user comes. */
  #noTokenFor: string | undefined;
  #closed = false;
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
    this.#storage = options.storage ?? browserStorage() ?? memoryStorage();
    this.#channel = detectChannel();
    this.#autoCollect = options.disableAutoCollection !== true;
    this.#onError = options.onError ?? warnOnce();
    this.#anonymousId = persistentId(this.#storage, ANONYMOUS_ID_KEY);
    this.#userId = storedUserId(this.#storage);
    this.#timeoutMs = count('requestTimeoutMs', options.requestTimeoutMs, 10_000, 1);
    this.#onTokenNeeded = options.onIdentityTokenExpiring;
    this.#queue = new EventQueue({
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
    });
    // A closing tab would lose what is queued in memory: send it while the page is still there (F9).
    if (this.#channel === 'web' && typeof g.addEventListener === 'function') {
      g.addEventListener('pagehide', () => void this.flush());
    }
    if (this.#channel === 'web' && options.autoPageViews !== false) this.#startPageViews();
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
    return this.#queue.push(this.#withToken(call));
  }

  /**
   * Gives the SDK a new identity token for the identified user (kept in memory only). Calls held for this user are sent
   * again with it. Returns false if it was refused (reported): no user identified, not a JWT, or for another user.
   */
  setIdentityToken(token: string): boolean {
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
    // Only an absent userId falls back to the identified user: a null or empty one is a mistake to report.
    const userId = options.userId === undefined ? this.#userId : options.userId;
    const problem = trackProblem(event, properties, userId) ?? timestampProblem(options.timestamp);
    if (problem) return this.#invalid(problem);
    const call = this.#serialize({
      type: 'track',
      ...(userId === undefined ? {} : { userId }),
      ...this.#base(options.timestamp),
      event,
      properties,
    });
    if (typeof call === 'string') return this.#invalid(call);
    return this.#queue.push(this.#withToken(call));
  }

  /**
   * Records a page view: `page.viewed`, with the page (`path`, `url`, `title`, `referrer`) as properties so a journey
   * can filter on it. The caller's properties are kept beside them and never replace them. In Node there is no page:
   * only the caller's properties are sent.
   */
  page(properties: Record<string, unknown> = {}, options: { timestamp?: Date } = {}): boolean {
    return this.track('page.viewed', { ...properties, ...pageContext() }, options);
  }

  /** The automatic page views: the first page now, then each new path (a change of query or fragment is not one). */
  #startPageViews(): void {
    this.#lastPath = pageContext()?.path;
    this.page();
    this.#stopPageViews = onNavigate(() => {
      const path = pageContext()?.path;
      if (path === undefined || path === this.#lastPath) return;
      this.#lastPath = path;
      this.page();
    });
  }

  /** Forgets the user (logout): later tracks are anonymous until a new identify; a new anonymous id starts. */
  reset(): void {
    this.#userId = undefined;
    this.#noTokenFor = undefined;
    this.#setToken(undefined);
    this.#wake.fire();
    // A new id in memory whatever the storage does: a storage that cannot forget the old id must not give it back.
    this.#anonymousId = uuid();
    try {
      this.#storage.removeItem(USER_ID_KEY);
      this.#storage.setItem(ANONYMOUS_ID_KEY, this.#anonymousId);
    } catch {
      // unwritable storage: the new id lasts this session
    }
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

  #base(at?: Date) {
    const context: EventContext | undefined = this.#autoCollect
      ? collectContext(this.#storage)
      : undefined;
    return {
      messageId: uuid(),
      anonymousId: this.#anonymousId,
      timestamp: (at ?? new Date()).toISOString(),
      channel: this.#channel,
      ...(context ? { context } : {}),
    };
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
