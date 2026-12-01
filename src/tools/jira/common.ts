import type { JiraClient } from "../../jira-client.js";

/**
 * Picks the explicit project key or the configured default.
 *
 * @param client Jira client holding the configured default project.
 * @param projectKey Key given by the caller, if any.
 * @returns The project key to use.
 */
export function resolveProject(client: JiraClient, projectKey: string | undefined): string {
  const resolved = projectKey ?? client.defaultProject;

  if (!resolved) {
    throw new Error("projectKey is required when JIRA_DEFAULT_PROJECT is not set");
  }

  return resolved;
}

/**
 * Sentence for the jira_get_issue description that names the configured custom fields.
 *
 * @param client Jira client holding the custom field mappings.
 * @returns The sentence with a leading space, or an empty string without custom fields.
 */
export function customFieldsHint(client: JiraClient): string {
  return client.customFields.length
    ? ` Returns these configured custom fields: ${client.customFields
        .map((field) => (field.alias === field.id ? field.id : `${field.alias} (${field.id})`))
        .join(", ")}.`
    : "";
}
