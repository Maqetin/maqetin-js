/** Throws when `value` is not an object or holds a key outside `known`, so a fixture field no spec reads fails loudly. */
export function knownKeys<T>(value: T, known: readonly string[], where: string): T {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where}: expected an object`);
  }
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new Error(`${where}: unknown key ${unknown.join(', ')}`);
  return value;
}
