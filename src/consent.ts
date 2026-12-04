import { g } from './runtime.js';
import type {
  ConsentContext,
  ConsentInput,
  ConsentMode,
  ConsentValue,
  UserAgentData,
} from './types.js';

/** The host's consent as the SDK keeps it (`maqetin.consent`): the purposes, the text version and when it was set. */
export interface ConsentRecord extends ConsentInput {
  ts?: string;
}

export const PURPOSES = [
  'analytics',
  'adStorage',
  'adUserData',
  'adPersonalization',
  'push',
] as const;

export function unsetConsent(): ConsentRecord {
  return {
    analytics: 'unset',
    adStorage: 'unset',
    adUserData: 'unset',
    adPersonalization: 'unset',
    push: 'unset',
  };
}

function isConsentValue(value: unknown): value is ConsentValue {
  return value === 'granted' || value === 'denied' || value === 'unset';
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isConsentMode(value: unknown): value is ConsentMode {
  return value === 'required' || value === 'optOut';
}

/** Why a partial consent from the host is refused, or undefined when every value it holds is valid. */
export function consentProblem(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return 'consent must be an object';
  const values = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (key === 'v') {
      if (!isVersion(value)) return 'consent.v must be an integer >= 0';
    } else if ((PURPOSES as readonly string[]).includes(key)) {
      if (!isConsentValue(value)) return `consent.${key} must be 'granted', 'denied' or 'unset'`;
    } else return `consent has no purpose ${key}`;
  }
  return undefined;
}

/** The valid parts of `input` over `base`. */
export function mergeConsent(base: ConsentRecord, input: Partial<ConsentInput>): ConsentRecord {
  const out: ConsentRecord = { ...base };
  for (const key of PURPOSES) {
    const value = input[key];
    if (isConsentValue(value)) out[key] = value;
  }
  if (isVersion(input.v)) out.v = input.v;
  return out;
}

/** The stored record, or all `unset` when there is none or it cannot be read. */
export function readConsent(json: string | null): ConsentRecord {
  if (json === null) return unsetConsent();
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null) return unsetConsent();
    const record = mergeConsent(unsetConsent(), parsed as Partial<ConsentInput>);
    const ts = (parsed as { ts?: unknown }).ts;
    if (typeof ts === 'string' && !Number.isNaN(Date.parse(ts))) record.ts = ts;
    return record;
  } catch {
    return unsetConsent();
  }
}

/** True when `navigator.globalPrivacyControl` is on. Reported in the snapshot, never obeyed here. */
export function globalPrivacyControl(): boolean {
  try {
    return g.navigator?.globalPrivacyControl === true;
  } catch {
    return false;
  }
}

export function consentSnapshot(record: ConsentRecord, childDirected: boolean): ConsentContext {
  return {
    analytics: record.analytics,
    adStorage: record.adStorage,
    adUserData: record.adUserData,
    adPersonalization: record.adPersonalization,
    push: record.push,
    gpc: globalPrivacyControl(),
    childDirected,
    ...(record.v === undefined ? {} : { v: record.v }),
    ...(record.ts === undefined ? {} : { ts: record.ts }),
  };
}

/** The low-entropy `navigator.userAgentData` within the wire caps, or nothing where the browser has none. */
export function userAgentData(): UserAgentData | undefined {
  try {
    const raw = g.navigator?.userAgentData as
      | { brands?: unknown; mobile?: unknown; platform?: unknown }
      | undefined;
    if (typeof raw !== 'object' || raw === null) return undefined;
    const out: UserAgentData = {};
    if (Array.isArray(raw.brands)) {
      const brands: Array<{ brand: string; version: string }> = [];
      for (const b of raw.brands as unknown[]) {
        const { brand, version } = (b ?? {}) as { brand?: unknown; version?: unknown };
        if (typeof brand === 'string' && typeof version === 'string')
          brands.push({ brand: brand.slice(0, 100), version: version.slice(0, 32) });
        if (brands.length === 10) break;
      }
      out.brands = brands;
    }
    if (typeof raw.mobile === 'boolean') out.mobile = raw.mobile;
    if (typeof raw.platform === 'string') out.platform = raw.platform.slice(0, 64);
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}
