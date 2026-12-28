/** Where to go after signing in: only same-site paths, so the `next` parameter cannot be used as an open redirect. */
export function nextPath(search: string): string {
  const n = new URLSearchParams(search).get("next") ?? "";
  return n.startsWith("/") && !n.startsWith("//") && !n.includes("\\") ? n : "/app";
}

/** The sign-in address that returns to the same-site path after authentication. */
export function loginRedirectPath(pathname: string, search = ""): string {
  return `/login?next=${encodeURIComponent(pathname + search)}`;
}
