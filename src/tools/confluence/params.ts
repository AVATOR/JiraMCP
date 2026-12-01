import { z } from "zod";

export const pageIdParam = z
  .string()
  .min(1)
  .describe("Page id, page URL (…/pages/123/Title), or exact title (then pass spaceKey).");
export const spaceKeyParam = z.string().min(1).optional().describe("Space key, to look a page up by title.");
export const cursorParam = z.string().optional().describe("Cursor from the previous result, to fetch the next page.");
