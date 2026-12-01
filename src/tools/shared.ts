import { z } from "zod";

// Marks every tool as safe to call without confirmation: nothing here writes, and all of it talks to Atlassian.
export const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: true } as const;

// Jira accepts an issue key in any case and also a numeric id, so only the length is checked here.
export const issueKeyParam = z.string().min(2);

/**
 * Optional `limit` argument of the listing tools, with the cap and default spelled out in the description.
 *
 * @param max Largest accepted value.
 * @param fallback Value the tool uses when the argument is omitted.
 * @param noun Plural noun of what is listed, e.g. "projects".
 * @returns Zod schema for the argument.
 */
export function limitParam(max: number, fallback: number, noun: string) {
  return z.number().int().min(1).max(max).optional().describe(`Max ${noun} to return (default ${fallback}).`);
}

export const rawFlag = z.boolean().optional().describe("Return the unprocessed Jira JSON (debugging only; large).");
export const nextPageTokenParam = z
  .string()
  .optional()
  .describe("Token from the previous result's nextPageToken line, to fetch the next page.");

/**
 * Case-insensitive substring match used by the listing tools' `query` filters.
 *
 * @param query Filter text; empty matches everything.
 * @param haystack Values searched for the text.
 * @returns True when the query is empty or found.
 */
export function matchesQuery(query: string | undefined, ...haystack: (string | undefined)[]): boolean {
  const needle = query?.trim().toLowerCase();
  return !needle || haystack.join(" ").toLowerCase().includes(needle);
}
