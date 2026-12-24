import * as vscode from "vscode";
import type { Logger } from "../utils/logger";
import { fetchJiraIdentity, type FetchLike } from "../xray/jira-project-search";
import type { XrayCredentialStore } from "../xray/xray-credential-store";
import { jiraCloudSite } from "./jira-defects";

export const JIRA_SITE_KEY = "specwright.defects.jiraSite";
const saved = new vscode.EventEmitter<void>();

/** Fires only after both the credential transaction and workspace host update have settled. */
export const onDidSaveJiraConnection = saved.event;

export const noRedirect: FetchLike = (url, init) => fetch(url, { ...init, redirect: "error" });

export function jiraConnectionSite(state: vscode.Memento, xraySite: string): string | undefined {
  return jiraCloudSite(state.get<string>(JIRA_SITE_KEY) ?? xraySite);
}

/** The Defects and Connections entry points deliberately share one native, secret-safe Jira setup. */
export async function setupJiraConnection(
  state: vscode.Memento,
  xraySite: string,
  credentials: XrayCredentialStore,
  logger: Logger,
  signal: AbortSignal,
): Promise<string | undefined> {
  const current = state.get<string>(JIRA_SITE_KEY) ?? xraySite;
  const address = await vscode.window.showInputBox({
    title: "Connect Jira Cloud for Defects", prompt: "Enter the Jira Cloud site",
    value: current, placeHolder: "acme.atlassian.net",
    validateInput: (value) => (jiraCloudSite(value) ? undefined : "Enter a Jira Cloud host ending in .atlassian.net."),
  });
  if (!address) {return undefined;}
  const site = jiraCloudSite(address);
  if (!site) {return undefined;}
  const known = await credentials.getJiraCredentials(site);
  let jira = known;
  if (known) {
    const existing = "Use saved Jira credentials";
    const selection = await vscode.window.showQuickPick([existing, "Enter a new API token"], { title: "Jira Cloud sign-in" });
    if (!selection) {return undefined;}
    if (selection !== existing) {jira = undefined;}
  }
  if (!jira) {
    const email = (await vscode.window.showInputBox({
      title: "Jira Cloud account", prompt: "Enter the email address for your Atlassian account",
      validateInput: (value) => (/^[^\s:@]+@[^\s:@]+$/.test(value.trim()) && value.length <= 320 ? undefined : "Enter a valid email address."),
    }))?.trim();
    if (!email) {return undefined;}
    const token = (await vscode.window.showInputBox({
      title: "Jira Cloud API token", prompt: "Enter your Atlassian API token", password: true, ignoreFocusOut: true,
      validateInput: (value) => (value.trim() && value.length <= 4096 ? undefined : "Enter an API token."),
    }))?.trim();
    if (!token) {return undefined;}
    jira = { email, token };
  }
  signal.throwIfAborted();
  await fetchJiraIdentity({ site, credentials: jira, logger, signal, fetchImpl: noRedirect });
  signal.throwIfAborted();
  if (jira !== known) {await credentials.setJiraCredentials(site, jira.email, jira.token);}
  await state.update(JIRA_SITE_KEY, site);
  saved.fire();
  return site;
}
