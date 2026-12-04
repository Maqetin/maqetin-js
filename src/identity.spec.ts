import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchWireSchema } from '../test/wire.js';
import { memoryStorage } from './context.js';
import {
  type ClientOptions,
  type FetchResponseLike,
  type IdentityTokenRequest,
  MaqetinClient,
} from './index.js';

const PUBLIC_KEY = 'mq_live_SECRETwriteKEY0123456789abcdefghijklmnop';
const NOW_S = Date.parse('2026-10-01T10:00:00.000Z') / 1_000;

type Sent = {
  headers: Record<string, string>;
  body: { batch: Array<Record<string, unknown>>; sentAt: string };
};
type Answer = number | { status: number; body: string };

/** An unsigned JWT: the SDK reads the payload only, the gateway checks the signature. */
function jwt(payload: Record<string, unknown>, sig = 'c2ln'): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'ES256', kid: 'k1' })}.${part(payload)}.${sig}`;
}
const token = (sub: string, ttlS = 3_600, sig?: string) => jwt({ sub, exp: NOW_S + ttlS }, sig);

function client(opts: Partial<ClientOptions> = {}, answers: Answer[] = []) {
  const sent: Sent[] = [];
  const queue = [...answers];
  const fetch = vi.fn(
    async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      sent.push({ headers: init.headers, body: JSON.parse(init.body) });
      const next = queue.shift() ?? 202;
      const res: FetchResponseLike =
        typeof next === 'number'
          ? { status: next, headers: { get: () => null } }
          : { status: next.status, headers: { get: () => null }, text: async () => next.body };
      return res;
    },
  );
  const onError = vi.fn();
  const c = new MaqetinClient({
    consentMode: 'optOut',
    publicKey: PUBLIC_KEY,
    endpoint: 'https://ingest.example.test',
    fetch,
    onError,
    random: () => 1,
    storage: memoryStorage(),
    autoPageViews: false,
    ...opts,
  });
  return { c, sent, onError };
}

const refused = (code: string): Answer => ({ status: 401, body: JSON.stringify({ error: code }) });
const tokenOf = (s: Sent | undefined) => s?.headers['Maqetin-Identity-Token'];
const ids = (s: Sent | undefined) => s?.body.batch.map((i) => i.messageId);

beforeEach(() => vi.useFakeTimers({ now: NOW_S * 1_000 }));
afterEach(() => vi.useRealTimers());

describe('the identity token on the wire', () => {
  it('goes in the header of a batch that names its user, never in the JSON', async () => {
    const t = token('u_1');
    const { c, sent } = client();
    expect(c.identify('u_1', {}, { token: t })).toBe(true);
    c.track('a');
    await c.flush();
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBe(t);
    expect(JSON.stringify(sent[0]?.body)).not.toContain(t.split('.')[1]);
    expect(BatchWireSchema.safeParse(sent[0]?.body).success).toBe(true);
  });

  it('anonymous calls go in their own batches, without it; a call made before reset() keeps its token', async () => {
    const { c, sent } = client({ onIdentityTokenExpiring: () => undefined });
    c.track('anon');
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    c.track('logout clicked');
    c.reset();
    c.track('anon again');
    await c.flush();
    expect(sent.map((s) => s.body.batch.map((i) => i.event ?? i.type))).toEqual([
      ['anon'],
      ['identify'],
      ['logout clicked'],
      ['anon again'],
    ]);
    expect(sent.map(tokenOf)).toEqual([undefined, token('u_1'), token('u_1'), undefined]);
  });

  it('a track for another user (options.userId) goes without a token, not held or dropped', async () => {
    const { c, sent, onError } = client({ onIdentityTokenExpiring: () => undefined });
    c.identify('u_1', {}, { token: token('u_1') });
    c.track('a', {}, { userId: 'u_9' });
    await c.flush();
    expect(sent.map(tokenOf)).toEqual([token('u_1'), undefined]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('with no callback and no token, a user batch goes as before, without the header', async () => {
    const { c, sent } = client();
    c.identify('u_1');
    await c.flush();
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBeUndefined();
  });

  it('identify of another user without a token forgets the old one', async () => {
    const { c, sent } = client();
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    c.identify('u_2');
    c.identify('u_1');
    await c.flush();
    expect(sent.map(tokenOf)).toEqual([token('u_1'), undefined, undefined]);
  });

  it('a token is read at send time: a retried batch carries the newest one', async () => {
    const { c, sent } = client({}, [503]);
    c.identify('u_1', {}, { token: token('u_1') });
    await vi.advanceTimersByTimeAsync(100);
    c.setIdentityToken(token('u_1', 7_200));
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map(tokenOf)).toEqual([token('u_1'), token('u_1', 7_200)]);
    expect(ids(sent[1])).toEqual(ids(sent[0]));
  });
});

describe('a token the SDK refuses', () => {
  it.each([
    ['not a JWT', 'abc'],
    ['no sub', jwt({ exp: NOW_S + 60 })],
    ['no exp', jwt({ sub: 'u_1' })],
    ['another user', token('u_2')],
  ])('identify with a token that has %s is refused and sends nothing', async (_, t) => {
    const { c, sent, onError } = client();
    expect(c.identify('u_1', {}, { token: t })).toBe(false);
    await c.flush();
    expect(sent).toHaveLength(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'invalid_call' }));
  });

  it('setIdentityToken needs an identified user and a token for that user', () => {
    const { c, onError } = client();
    expect(c.setIdentityToken(token('u_1'))).toBe(false);
    c.identify('u_1');
    expect(c.setIdentityToken(token('u_2'))).toBe(false);
    expect(c.setIdentityToken(token('u_1'))).toBe(true);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});

describe('asking the host for a token', () => {
  it('asks before the token expires: 60 s before exp, or at half the time left', async () => {
    const asked: IdentityTokenRequest[] = [];
    const { c } = client({ onIdentityTokenExpiring: (r) => void asked.push(r) });
    c.identify('u_1', {}, { token: token('u_1', 600) });
    await vi.advanceTimersByTimeAsync(539_999);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toEqual([{ userId: 'u_1', reason: 'expiring' }]);

    c.setIdentityToken(token('u_1', 540 + 30));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toHaveLength(2);
  });

  it('the token the callback returns is used', async () => {
    const { c, sent } = client({
      onIdentityTokenExpiring: async () => token('u_1', 7_200),
    });
    c.identify('u_1', {}, { token: token('u_1', 600) });
    await vi.advanceTimersByTimeAsync(540_000);
    c.track('later');
    await c.flush();
    expect(tokenOf(sent.at(-1))).toBe(token('u_1', 7_200));
  });

  it('with a callback and no token (a reload), the batch waits for the token instead of going without', async () => {
    const asked: IdentityTokenRequest[] = [];
    let give: (t: string) => void = () => undefined;
    const { c, sent } = client({
      onIdentityTokenExpiring: (r) => {
        asked.push(r);
        return new Promise<string>((resolve) => {
          give = resolve;
        });
      },
    });
    c.identify('u_1');
    await c.flush();
    expect(sent).toHaveLength(0);
    expect(asked).toEqual([{ userId: 'u_1', reason: 'missing' }]);
    give(token('u_1'));
    await vi.advanceTimersByTimeAsync(0);
    await c.flush();
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBe(token('u_1'));
  });
});

describe('a token the gateway refuses', () => {
  it('token_expired: the batch is held, the host is asked, the new token resends the same calls in order', async () => {
    const asked: IdentityTokenRequest[] = [];
    const { c, sent, onError } = client(
      {
        onIdentityTokenExpiring: (r) => {
          asked.push(r);
          return token('u_1', 7_200);
        },
      },
      [refused('token_expired')],
    );
    c.identify('u_1', {}, { token: token('u_1') });
    c.track('a');
    await c.flush();
    c.track('b');
    await c.flush();
    expect(asked).toEqual([{ userId: 'u_1', reason: 'token_expired' }]);
    expect(sent).toHaveLength(3);
    expect(tokenOf(sent[1])).toBe(token('u_1', 7_200));
    expect(ids(sent[1])).toEqual(ids(sent[0]));
    expect(sent[2]?.body.batch.map((i) => i.event)).toEqual(['b']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('the same token again changes nothing; flush returns while the batch is held; a new token sends it', async () => {
    const { c, sent } = client({ onIdentityTokenExpiring: () => token('u_1') }, [
      refused('invalid_signature'),
    ]);
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    c.track('behind it');
    await c.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
    c.setIdentityToken(token('u_1', 3_600, 'bmV3'));
    await c.flush();
    expect(sent).toHaveLength(3);
    expect(ids(sent[1])).toEqual(ids(sent[0]));
  });

  it('a throwing callback leaves the batch held; setIdentityToken later sends it', async () => {
    const { c, sent } = client(
      {
        onIdentityTokenExpiring: () => {
          throw new Error('host bug');
        },
      },
      [refused('no_matching_key')],
    );
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    expect(sent).toHaveLength(1);
    c.setIdentityToken(token('u_1', 3_600, 'bmV3'));
    await c.flush();
    expect(sent).toHaveLength(2);
  });

  it('a plain 401 (the key) is still dropped and reported, not held', async () => {
    const { c, sent, onError } = client({ onIdentityTokenExpiring: () => token('u_1', 7_200) }, [
      refused('unauthorized'),
    ]);
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    expect(sent).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', status: 401, error: 'unauthorized' }),
    );
  });

  it('reset drops the held calls (reported as identity) and the anonymous calls after it go', async () => {
    const { c, sent, onError } = client({ onIdentityTokenExpiring: () => undefined }, [
      refused('token_expired'),
    ]);
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    c.reset();
    c.track('anon');
    await c.flush();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'identity', dropped: 1 }));
    expect(sent.map((s) => s.body.batch.map((i) => i.event ?? i.type))).toEqual([
      ['identify'],
      ['anon'],
    ]);
  });

  it('close drops what is held, reports it and resolves', async () => {
    const { c, onError } = client({ onIdentityTokenExpiring: () => undefined }, [
      refused('sub_mismatch'),
    ]);
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    await c.close();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'identity', dropped: 1 }));
  });

  it('a body that echoes the token is not repeated to onError', async () => {
    const t = token('u_1');
    const { c, onError } = client({}, [
      { status: 400, body: JSON.stringify({ error: `bad ${t}` }) },
    ]);
    c.identify('u_1', {}, { token: t });
    await c.flush();
    const err = onError.mock.calls[0]?.[0];
    expect(err).toMatchObject({ kind: 'rejected', status: 400 });
    expect(err.error).toBeUndefined();
  });
});

describe('a hold always ends', () => {
  it('with no callback, a refused token drops the batch and reports it at once', async () => {
    const { c, sent, onError } = client({}, [refused('token_expired')]);
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    expect(sent).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'identity', dropped: 1 }));
  });

  it('a host whose every new token is refused: at most maxRetries refusals, with backoff, then dropped', async () => {
    let n = 0;
    const { c, sent, onError } = client(
      { maxRetries: 2, onIdentityTokenExpiring: () => token('u_1', 3_600, `c2ln${n++}`) },
      [refused('no_matching_key'), refused('no_matching_key'), refused('no_matching_key')],
    );
    c.identify('u_1', {}, { token: token('u_1') });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(3);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'identity', error: 'no_matching_key', dropped: 1 }),
    );
    expect(ids(sent[2])).toEqual(ids(sent[0]));
  });

  it('a callback that fails once is asked again after a backoff, and its token sends the batch', async () => {
    const answers = [Promise.reject(new Error('blip')), Promise.resolve(token('u_1', 7_200))];
    const asked: string[] = [];
    const { c, sent } = client({
      onIdentityTokenExpiring: (r) => {
        asked.push(r.reason);
        return answers.shift();
      },
    });
    answers[0]?.catch(() => undefined);
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(asked).toEqual(['missing', 'missing']);
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBe(token('u_1', 7_200));
  });

  it('a callback that never answers no longer blocks the next ask after requestTimeoutMs', async () => {
    let calls = 0;
    const { c, sent } = client({
      requestTimeoutMs: 1_000,
      onIdentityTokenExpiring: () => {
        calls += 1;
        return calls === 1 ? new Promise(() => undefined) : token('u_1');
      },
    });
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(2);
    expect(sent).toHaveLength(1);
  });

  it('a user switch during a pending ask: the new user is asked, the old calls go without a token', async () => {
    const asked: string[] = [];
    const { c, sent, onError } = client({
      onIdentityTokenExpiring: (r) => {
        asked.push(r.userId);
        return r.userId === 'u_2' ? token('u_2') : new Promise(() => undefined);
      },
    });
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(100);
    c.identify('u_2');
    await c.flush();
    expect(asked).toEqual(['u_1', 'u_2']);
    expect(sent.map((s) => [s.body.batch[0]?.userId, tokenOf(s)])).toEqual([
      ['u_1', undefined],
      ['u_2', token('u_2')],
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a host that never gives a first token: after the first ask and maxRetries more, the calls go without one', async () => {
    let asks = 0;
    const { c, sent, onError } = client({
      maxRetries: 2,
      onIdentityTokenExpiring: () => {
        asks += 1;
      },
    });
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(asks).toBe(3);
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBeUndefined();
    c.track('next');
    await c.flush();
    expect(asks).toBe(3);
    expect(sent).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a host still answering is not counted again: a slow token arrives even with no backoff', async () => {
    let asks = 0;
    const { c, sent } = client({
      retryBaseMs: 0,
      maxRetries: 1,
      onIdentityTokenExpiring: () => {
        asks += 1;
        return new Promise<string>((resolve) => setTimeout(() => resolve(token('u_1')), 50));
      },
    });
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(200);
    expect(asks).toBe(1);
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBe(token('u_1'));
  });

  it('close sends a batch still waiting for its first token without one', async () => {
    const { c, sent } = client({ onIdentityTokenExpiring: () => undefined });
    c.identify('u_1');
    await c.flush();
    expect(sent).toHaveLength(0);
    await c.close();
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBeUndefined();
  });
});

describe('a workspace that requires a token (401 token_required)', () => {
  const required = refused('token_required');
  const droppedFor = (dropped = 1) =>
    expect.objectContaining({ kind: 'identity', status: 401, error: 'token_required', dropped });

  it('with no callback, the batch is dropped at once and reported with the code', async () => {
    const { c, sent, onError } = client({}, [required]);
    c.identify('u_1');
    await c.flush();
    expect(sent).toHaveLength(1);
    expect(tokenOf(sent[0])).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(droppedFor());
  });

  it('after the host gave up, each batch of that user is dropped at once, never asked for again', async () => {
    let asks = 0;
    const { c, sent, onError } = client(
      {
        maxRetries: 1,
        onIdentityTokenExpiring: () => {
          asks += 1;
        },
      },
      [required, required],
    );
    c.identify('u_1');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asks).toBe(2);
    expect(sent).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(droppedFor());
    c.track('next');
    await c.flush();
    expect(asks).toBe(2);
    expect(sent).toHaveLength(2);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenNthCalledWith(2, droppedFor());
    c.reset();
    c.track('anon');
    await c.flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]?.body.batch.map((i) => i.event)).toEqual(['anon']);
  });

  it('a token set while the batch was in flight sends it again with the same calls', async () => {
    const sent: Sent[] = [];
    let c: MaqetinClient | undefined;
    const fetch = vi.fn(
      async (
        _url: string,
        init: { headers: Record<string, string>; body: string },
      ): Promise<FetchResponseLike> => {
        sent.push({ headers: init.headers, body: JSON.parse(init.body) });
        if (sent.length > 1) return { status: 202, headers: { get: () => null } };
        c?.setIdentityToken(token('u_1'));
        return {
          status: 401,
          headers: { get: () => null },
          text: async () => JSON.stringify({ error: 'token_required' }),
        };
      },
    );
    const onError = vi.fn();
    c = new MaqetinClient({
      consentMode: 'optOut',
      publicKey: PUBLIC_KEY,
      endpoint: 'https://ingest.example.test',
      fetch,
      onError,
      random: () => 1,
      storage: memoryStorage(),
      autoPageViews: false,
    });
    c.identify('u_1');
    await c.flush();
    expect(sent).toHaveLength(2);
    expect(tokenOf(sent[0])).toBeUndefined();
    expect(tokenOf(sent[1])).toBe(token('u_1'));
    expect(ids(sent[1])).toEqual(ids(sent[0]));
    expect(onError).not.toHaveBeenCalled();
  });

  it('a track for another user (options.userId) is dropped at once, the host is not asked', async () => {
    const asked: string[] = [];
    const { c, sent, onError } = client(
      {
        onIdentityTokenExpiring: (r) => {
          asked.push(r.userId);
        },
      },
      [202, required],
    );
    c.identify('u_1', {}, { token: token('u_1') });
    await c.flush();
    c.track('for_u2', {}, { userId: 'u_2' });
    await c.flush();
    expect(sent).toHaveLength(2);
    expect(tokenOf(sent[1])).toBeUndefined();
    expect(asked).toEqual([]);
    expect(onError).toHaveBeenCalledWith(droppedFor());
  });

  it('on a batch that carried a token (a proxy dropped the header) it is a plain rejection, sent once', async () => {
    const { c, sent, onError } = client({ onIdentityTokenExpiring: () => token('u_1', 7_200) }, [
      required,
    ]);
    c.identify('u_1', {}, { token: token('u_1') });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', status: 401, error: 'token_required' }),
    );
  });

  it('on an anonymous batch it is a plain rejection', async () => {
    const { c, onError } = client({}, [required]);
    c.track('anon');
    await c.flush();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', status: 401, error: 'token_required' }),
    );
  });
});
