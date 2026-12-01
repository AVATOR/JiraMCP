/**
 * Validation of identifiers that are placed into API paths.
 *
 * `encodeURIComponent` leaves `.` and `..` untouched and `new URL()` collapses them, so an id
 * such as `..` would turn `/issue/../comment` into a different endpoint. Real Jira and
 * Confluence ids (numeric ids, issue keys, filter and sprint ids) never need those characters.
 */

const SAFE_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

/**
 * Checks that a value is safe to use as one path segment of an Atlassian REST URL.
 *
 * @param label Human-readable name of the value, used in the error message.
 * @param value The id received from a tool call.
 * @returns The same value, when it is a plain id.
 * @throws Error when the value is empty, is `.` or `..`, or holds slashes, whitespace or other punctuation.
 */
export function safePathId(label: string, value: string | number): string {
  const text = String(value).trim();
  if (!SAFE_ID.test(text)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(String(value).slice(0, 40))}`);
  }
  return text;
}
