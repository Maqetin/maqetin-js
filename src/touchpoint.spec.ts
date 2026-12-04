import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CLICK_ID_KEYS,
  decodeTouchpoint,
  encodeTouchpoint,
  landingFromUrl,
  parseCookies,
  serializeCookie,
} from './touchpoint.js';

interface CaptureCase {
  name: string;
  url: string;
  expect: { campaign: Record<string, unknown> | null };
}

const fixture = JSON.parse(
  readFileSync(new URL('../conformance/click-ids.json', import.meta.url), 'utf8'),
) as { capture: { cases: CaptureCase[] } };

const wire = JSON.parse(
  readFileSync(new URL('../conformance/batch.wire.json', import.meta.url), 'utf8'),
) as {
  properties: {
    batch: {
      items: {
        oneOf: Array<{
          properties: {
            context: {
              properties: { campaign: { properties: { clickIds: { properties: object } } } };
            };
          };
        }>;
      };
    };
  };
};

describe('the click ids and UTM parameters of a landing URL (conformance/click-ids.json)', () => {
  it.each(fixture.capture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(landingFromUrl(c.url) ?? null).toEqual(c.expect.campaign);
  });

  it('captures the click ids the wire schema allows, in its order', () => {
    const track = wire.properties.batch.items.oneOf[1];
    const allowed = Object.keys(
      track?.properties.context.properties.campaign.properties.clickIds.properties ?? {},
    );
    expect([...CLICK_ID_KEYS]).toEqual(allowed);
  });

  it('leaves out a click id over 256 characters, and keeps the first value of a name', () => {
    expect(
      landingFromUrl(`https://a.example/?gclid=${'x'.repeat(257)}&fbclid=f1&fbclid=f2`),
    ).toEqual({
      clickIds: { fbclid: 'f1' },
    });
  });
});

describe('the mq_tp value', () => {
  it('round-trips the click ids and the capture time', () => {
    const tp = { clickIds: { fbclid: 'IwAR0_a b&c=d', gclid: 'g1' }, capturedAtMs: 1792749600000 };
    const value = encodeTouchpoint(tp);
    expect(value).toBe('gclid=g1&fbclid=IwAR0_a%20b%26c%3Dd&t=1792749600000');
    expect(value).not.toMatch(/[\s",;\\]/);
    expect(decodeTouchpoint(value)).toEqual(tp);
  });

  it('carries s=1 once the click ids were sent, after the time', () => {
    const tp = { clickIds: { gclid: 'g1' }, capturedAtMs: 1792749600000, sent: true as const };
    expect(encodeTouchpoint(tp)).toBe('gclid=g1&t=1792749600000&s=1');
    expect(decodeTouchpoint('gclid=g1&t=1792749600000&s=1')).toEqual(tp);
    expect(decodeTouchpoint('gclid=g1&t=1792749600000&s=0')).not.toHaveProperty('sent');
  });

  it.each([
    ['an old value', 'old'],
    ['no time', 'gclid=g1'],
    ['no click id', 't=1792749600000'],
    ['a name off the list', 'GCLID=g1&t=1'],
    ['a bad escape', 'gclid=%E0%A4%A&t=1'],
    ['a lone surrogate', 'gclid=\uD800&t=1'],
    ['empty', ''],
  ])('reads %s as no touchpoint', (_name, value) => {
    expect(decodeTouchpoint(value)).toBeUndefined();
  });
});

describe('cookies', () => {
  it('parses a Cookie header; the first cookie of a name wins', () => {
    expect(parseCookies('mq_aid=a1; _fbc="fb.1.2.x"; mq_aid=a2; junk')).toEqual({
      mq_aid: 'a1',
      _fbc: 'fb.1.2.x',
    });
    expect(parseCookies(undefined)).toEqual({});
  });

  it('writes SameSite=Lax, path /, never HttpOnly', () => {
    expect(
      serializeCookie('mq_aid', 'a1', { maxAgeSeconds: 10, domain: 'example.com', secure: true }),
    ).toBe('mq_aid=a1; Max-Age=10; Path=/; Domain=example.com; SameSite=Lax; Secure');
  });

  it('refuses a value that would add an attribute', () => {
    const decoded = landingFromUrl('https://a.example/?fbclid=a%3B%20Domain%3Devil')?.clickIds
      ?.fbclid;
    expect(decoded).toBe('a; Domain=evil');
    expect(() =>
      serializeCookie('_fbc', decoded as string, { maxAgeSeconds: 10, secure: true }),
    ).toThrow();
    expect(serializeCookie('mq_aid', '', { maxAgeSeconds: 0, secure: true })).toBe(
      'mq_aid=; Max-Age=0; Path=/; SameSite=Lax; Secure',
    );
  });
});
