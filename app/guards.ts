export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The first value that is neither undefined nor an empty string, else "". */
export function firstNonEmpty(...vals: Array<string | undefined>): string {
  return vals.find((s) => s !== undefined && s !== "") ?? "";
}

/** `v`, or `fallback` when it is undefined or empty. */
export function orDefault(v: string | undefined, fallback: string): string {
  return v === undefined || v === "" ? fallback : v;
}

/** The values for the keys that exist in the map, in key order. */
export function lookupAll<K, V>(map: Map<K, V>, keys: Iterable<K>): V[] {
  const out: V[] = [];
  for (const k of keys) {
    const v = map.get(k);
    if (v !== undefined) out.push(v);
  }
  return out;
}
