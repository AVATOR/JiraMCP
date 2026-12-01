// Renders the free-form text of Jira payloads (descriptions, custom fields, comment bodies) as Markdown.
// Shared by the Markdown formatters and the structured results, so neither depends on the other.

import { adfToMarkdown, isAdf, type AdfOptions } from "../adf.js";
import type { JiraComment } from "../types.js";

/**
 * Primitives print as-is; anything else is serialized instead of becoming "[object Object]".
 *
 * @param value Any value.
 * @returns Text form of the value.
 */
function scalar(value: unknown): string {
  return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}

/**
 * Renders an arbitrary custom field value without dragging Jira metadata along.
 *
 * @param value Raw field value (ADF, array, object or scalar).
 * @param options ADF rendering options.
 * @returns Readable text, empty string for empty values.
 */
export function fieldValue(value: unknown, options: AdfOptions = {}): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }

  if (isAdf(value)) {
    return adfToMarkdown(value, options);
  }

  if (Array.isArray(value)) {
    return value
      .map((entry) => fieldValue(entry, options))
      .filter(Boolean)
      .join(", ");
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const label = record.displayName ?? record.value ?? record.name ?? record.key;
    return label !== undefined ? scalar(label) : JSON.stringify(value);
  }

  return scalar(value);
}

/**
 * Renders a description or custom field in full, as Markdown text.
 *
 * @param value Raw field value.
 * @returns Readable text, empty string for empty values.
 */
export function issueDescription(value: unknown): string {
  return fieldValue(value, { full: true });
}

/**
 * Cuts text to maxLength and points at full:true for the rest.
 *
 * @param text Text to shorten.
 * @param maxLength Characters to keep.
 * @param commentId Comment id shown in the hint for getting the full text.
 * @returns The text, or its start followed by a truncation note.
 */
function truncate(text: string, maxLength: number, commentId: string): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength)}\n… [truncated ${text.length - maxLength} chars; full:true, commentId:${commentId}]`;
}

/**
 * The body of a comment as Markdown, truncated like the Markdown view unless full.
 *
 * @param comment Comment payload.
 * @param view Truncation limit and the full flag.
 * @returns The text and whether it was cut.
 */
export function commentBody(
  comment: JiraComment,
  view: { maxLength: number; full: boolean }
): { text: string; truncated: boolean } {
  const id = String(comment.id);
  const body = adfToMarkdown(comment.body, { full: view.full, commentId: id });
  const truncated = !view.full && body.length > view.maxLength;
  return { text: view.full ? body : truncate(body, view.maxLength, id), truncated };
}
