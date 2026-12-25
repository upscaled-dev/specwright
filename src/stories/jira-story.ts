import { readJira, type JiraConnection } from "../xray/jira-request";
import { defectIssueKey, jiraCloudSite } from "../defects/jira-defects";
import { record } from "../webview/protocol-validation";

export const MAX_CRITERIA = 200;

export interface JiraStory {
  title: string;
  criteria: Map<string, string>;
  children: Set<string>;
  readable: boolean;
  notice: string;
}

// Jira paragraphs can split a single identifier across formatted text nodes.
function* lines(value: unknown, depth = 0): Generator<string> {
  if (depth > 24) {return;}
  if (typeof value === "string") {yield* value.split(/\r?\n/); return;}
  if (!record(value) || !Array.isArray(value["content"])) {return;}
  if (value["type"] === "paragraph" || value["type"] === "heading") {
    const text = value["content"].map((node: unknown) => {
      if (record(node) && typeof node["text"] === "string") {return node["text"];}
      return record(node) && node["type"] === "hardBreak" ? "\n" : " ";
    }).join("");
    yield* text.split(/\r?\n/);
    return;
  }
  for (const child of value["content"]) {yield* lines(child, depth + 1);}
}

export function fetchStory(connection: JiraConnection, key: string, field: string, subtaskType: string): Promise<JiraStory> {
  if (jiraCloudSite(connection.site) !== connection.site || defectIssueKey(key) !== key ||
    !/^(description|customfield_\d+)$/.test(field)) {throw new Error("Invalid Jira story request.");}
  return readJira(connection, `issue/${key}?fields=summary,subtasks,${field}`, { operation: "jira.issues.read" },
    ({ ok, data }) => {
      if (!ok || !record(data) || data["key"] !== key || !record(data["fields"])) {
        throw new Error("Jira could not confirm this story.");
      }
      const fields = data["fields"];
      const title = fields["summary"];
      if (typeof title !== "string" || !title.trim()) {throw new Error("Jira did not return a summary.");}
      const criteria = new Map<string, string>();
      const ambiguous = new Set<string>();
      const add = (id: string, label: string): void => {
        if (criteria.has(id)) {ambiguous.add(id);}
        else if (criteria.size < MAX_CRITERIA) {criteria.set(id, label.trim().slice(0, 500));}
        else {throw new Error("Too many acceptance criteria.");}
      };
      const value = fields[field];
      const readable = value === null || typeof value === "string" ||
        (record(value) && value["type"] === "doc" && Array.isArray(value["content"]));
      for (const line of lines(readable ? value : undefined)) {
        const match = /^\s*(AC-[A-Za-z0-9_]{1,48})\s*:\s*(\S.*)$/i.exec(line);
        if (match?.[1] && match[2]) {add(match[1].toUpperCase(), match[2]);}
      }
      const children = new Set<string>();
      const subtasks = fields["subtasks"];
      if (Array.isArray(subtasks)) {
        for (const task of subtasks) {
          if (!record(task) || !record(task["fields"]) || typeof task["key"] !== "string") {continue;}
          const type = task["fields"]["issuetype"];
          const summary = task["fields"]["summary"];
          const child = defectIssueKey(task["key"]);
          if (child && child !== key && record(type) && type["name"] === subtaskType && typeof summary === "string") {
            children.add(child);
            add(child, summary);
          }
        }
      }
      for (const id of ambiguous) {criteria.delete(id);}
      const notice = ambiguous.size ? "Duplicate criterion IDs were ignored. Review Jira."
        : !readable ? "Criteria text unavailable. Local mappings and visible subtasks are shown."
        : criteria.size ? "Showing identified criteria from Jira." : "Jira returned no explicit criteria.";
      return { title: title.slice(0, 500), criteria, children, readable, notice };
    });
}
