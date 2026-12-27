import { describe, expect, it } from "vitest";
import { matchesOAuthRedirect, oauthNavigationTarget } from "./oauth-redirect";

const origin = "https://app.example";
const redirect = "http://127.0.0.1:33333/callback?tenant=one";
const query = new URLSearchParams({
  response_type: "code",
  client_id: "client-1",
  redirect_uri: redirect,
  scope: "mcp:read",
  state: "state-1",
  code_challenge: "challenge-1",
  code_challenge_method: "S256",
}).toString();

describe("matchesOAuthRedirect", () => {
  it("accepts the requested redirect with authorization response parameters", () => {
    expect(matchesOAuthRedirect(`${redirect}&code=abc&state=state-1&iss=https%3A%2F%2Fissuer.example`, redirect)).toBe(true);
    expect(matchesOAuthRedirect(`${redirect}&error=access_denied&error_description=User%20denied%20access&error_uri=https%3A%2F%2Fissuer.example%2Ferrors&state=state-1`, redirect)).toBe(true);
  });

  it("accepts custom-scheme native callbacks", () => {
    const native = "openuptime://auth/callback";
    expect(matchesOAuthRedirect(`${native}?code=abc&state=s`, native)).toBe(true);
  });

  it("compares query values, not one server's spelling of their encoding", () => {
    const encoded = "https://client.example/callback?tenant=a%20b&x=%2f";
    expect(matchesOAuthRedirect(`${encoded}&error=access_denied`, encoded)).toBe(true);
    expect(matchesOAuthRedirect("https://client.example/callback?tenant=a+b&x=%2F&code=abc", encoded)).toBe(true);
  });

  it("rejects another target, changed parameters and additions the server may not invent", () => {
    for (const target of [
      "https://evil.example/callback?tenant=one&code=abc",
      "http://127.0.0.1:33333/callback?tenant=two&code=abc",
      "http://127.0.0.1:33333/callback?tenant=one&extra=1&code=abc",
      "http://127.0.0.1:33333/other?tenant=one&code=abc",
      "http://127.0.0.1:44444/callback?tenant=one&code=abc",
      "//127.0.0.1:33333/callback?tenant=one&code=abc",
    ]) expect(matchesOAuthRedirect(target, redirect)).toBe(false);
  });

  it("does not treat response parameter names inside the registered redirect as unambiguous", () => {
    const ambiguous = "https://client.example/callback?state=mine";
    expect(matchesOAuthRedirect(`${ambiguous}&code=abc`, ambiguous)).toBe(false);
  });
});

describe("oauthNavigationTarget", () => {
  it("returns a valid final redirect and refuses a server-supplied outside URL", () => {
    const final = `${redirect}&code=abc&state=state-1`;
    expect(oauthNavigationTarget(final, query, origin)).toBe(final);
    expect(oauthNavigationTarget("https://evil.example/callback?code=abc", query, origin)).toBeNull();
    expect(oauthNavigationTarget(null, query, origin)).toBeNull();
  });

  it("allows the same-flow consent step only from the workspace picker", () => {
    const stepQuery = new URLSearchParams(query);
    stepQuery.set("sig", "signed");
    const step = `/oauth/consent?${stepQuery}`;
    expect(oauthNavigationTarget(step, query, origin, true)).toBe(step);
    expect(oauthNavigationTarget(`${origin}/oauth/consent?${stepQuery}`, query, origin, true)).toBe(`${origin}/oauth/consent?${stepQuery}`);
    expect(oauthNavigationTarget(step, query, origin)).toBeNull();

    for (const key of ["client_id", "redirect_uri", "code_challenge"]) {
      const changed = new URLSearchParams(stepQuery);
      changed.set(key, "changed");
      expect(oauthNavigationTarget(`/oauth/consent?${changed}`, query, origin, true)).toBeNull();
    }
    expect(oauthNavigationTarget("//evil.example/oauth/consent?" + stepQuery, query, origin, true)).toBeNull();
    expect(oauthNavigationTarget(`https://user@app.example/oauth/consent?${stepQuery}`, query, origin, true)).toBeNull();
    expect(oauthNavigationTarget("/oauth/other?" + stepQuery, query, origin, true)).toBeNull();
  });
});
