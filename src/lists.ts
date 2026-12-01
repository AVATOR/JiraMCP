/**
 * Narrows an unchecked value to a list of present entries.
 *
 * Atlassian occasionally answers with an object, `null` or nothing where a list is documented,
 * so callers use this instead of casting. Null entries are dropped.
 *
 * @param value Value that should be an array.
 * @returns The non-null entries, or an empty list when the value is not an array.
 */
export function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter((entry) => entry !== null && entry !== undefined) as T[]) : [];
}
