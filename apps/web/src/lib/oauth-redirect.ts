/**
 * Client-side guard for the last navigation of the OAuth consent flow. The signed authorization query names the one
 * redirect target the client asked for; the server may add authorization response parameters, never change the target.
 */
const RESPONSE_PARAMS = ["code", "state", "iss", "error", "error_description", "error_uri"];

const parse = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

/** True when `target` is `redirectUri` plus only the parameters an authorization response is allowed to add. */
export function matchesOAuthRedirect(target: string, redirectUri: string): boolean {
  const expected = parse(redirectUri);
  const actual = parse(target);
  if (!expected || !actual) return false;
  // A redirect URI that already uses response parameter names cannot be compared unambiguously after the server sets them.
  if (RESPONSE_PARAMS.some((key) => expected.searchParams.has(key))) return false;
  const stripped = new URL(actual.toString());
  for (const key of RESPONSE_PARAMS) stripped.searchParams.delete(key);
  return stripped.toString() === expected.toString();
}

/**
 * The navigation the consent page may perform. A final answer must go to the redirect_uri of this signed flow; while
 * the workspace picker is still before the consent step, a same-origin link to that step is accepted only when it
 * carries the same client, redirect target and PKCE challenge.
 */
export function oauthNavigationTarget(target: unknown, oauthQuery: string, origin: string, allowConsentStep = false): string | null {
  if (typeof target !== "string" || !target) return null;
  const flow = new URLSearchParams(oauthQuery);
  const redirectUri = flow.get("redirect_uri");
  if (!redirectUri) return null;
  if (matchesOAuthRedirect(target, redirectUri)) return target;

  if (!allowConsentStep) return null;
  const step = (() => {
    try {
      return new URL(target, origin);
    } catch {
      return null;
    }
  })();
  if (!step || step.origin !== origin || step.username || step.password || step.pathname !== "/oauth/consent") return null;
  const query = step.searchParams;
  for (const key of ["client_id", "redirect_uri", "code_challenge"]) {
    if ((query.get(key) ?? null) !== (flow.get(key) ?? null)) return null;
  }
  return target;
}
