/** In-app navigation: the back-office Router listens for popstate and swaps the page without reloading. */
import { lp } from "./locale-path";
import { prefetch, resetCache } from "./api";
import { resolveRoute } from "./routes";
import { ALL, isAllProjects, setProjectCookie } from "./scope";
import { forgetAll, rememberAll, takeAll } from "./from-all";

/** Keep a monitor-template link while project switching falls back to the monitor list. Inputs are namespaced as input.*; secret inputs are never encoded in these links. */
export function monitorTemplateSearch(search: string): string {
  const params = new URLSearchParams(search);
  const template = params.get("template") ?? "";
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(template)) return "";
  const kept = new URLSearchParams({ template });
  for (const [key, value] of params) {
    if (key.startsWith("input.")) kept.append(key, value);
  }
  return `?${kept.toString()}`;
}

export function navigate(to: string) {
  history.pushState(null, "", lp(to));
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * The active workspace or project changed: drop every remembered read and have the shell and the page fetch again, without
 * reloading the document. List pages stay where they are; a detail page belongs to the old project, so it falls back to Monitors.
 */
export function switchScope() {
  forgetAll(); // an explicit choice of project or workspace wins over "back to All"
  resetCache();
  const hit = resolveRoute(location.pathname);
  if (!hit || hit.params.length) history.pushState(null, "", lp(`/app${monitorTemplateSearch(location.search)}`));
  prefetch(location.pathname);
  window.dispatchEvent(new Event("ou:scope"));
}

/** Works in one project from now on (the switcher and the badges of the "All projects" view). */
export function selectProject(id: string) {
  document.cookie = setProjectCookie(id);
  switchScope();
}

/**
 * A detail page opened from the "All projects" view (or from a link) belongs to one project: from here on work in that
 * project, so what the page does and what the sidebar shows agree. The page itself stays where it is.
 */
export function adoptProject(id: string | null | undefined) {
  if (!id || !isAllProjects()) return;
  rememberAll();
  document.cookie = setProjectCookie(id);
  resetCache();
  window.dispatchEvent(new Event("ou:project"));
  window.dispatchEvent(new Event("ou:changed"));
}

/**
 * The back link of a detail page opened from the "All projects" view: go back to that view rather than staying in the
 * page's project. Does nothing when the visitor came from a project or picked one since.
 */
export function backToAll() {
  if (!takeAll()) return;
  document.cookie = setProjectCookie(ALL);
  resetCache();
  window.dispatchEvent(new Event("ou:project"));
  window.dispatchEvent(new Event("ou:changed"));
}
