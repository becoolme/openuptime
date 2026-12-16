import { useT, type Locale } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { authClient } from "../lib/auth-client";
import { AuthShell } from "./AuthShell";
import { SkeletonLines } from "./Skeleton";
import { nextPath as safeNext } from "../lib/next-path";
import { lp } from "../lib/locale-path";
import { errorMessage } from "../lib/errors";

// an agent sent the user here to sign in (signed OAuth query): resume its authorization request afterwards
const oauthResume = () => {
  const p = new URLSearchParams(location.search);
  return p.has("client_id") && p.has("sig") ? `/api/auth/oauth2/authorize${location.search}` : null;
};
const nextPath = () => oauthResume() ?? lp(safeNext(location.search));

type TurnstileApi = { render(el: HTMLElement, o: Record<string, unknown>): string; reset(id?: string): void; remove(id?: string): void };
const turnstileApi = () => (window as unknown as { turnstile?: TurnstileApi }).turnstile;
let turnstileScript: Promise<void> | undefined;
/** Cloudflare's Turnstile script, loaded on demand (only when the operator configured a site key). */
const loadTurnstile = () =>
  (turnstileScript ??= new Promise<void>((ok, fail) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => ok();
    s.onerror = () => { turnstileScript = undefined; fail(new Error("turnstile")); };
    document.head.append(s);
  }));

type Providers = { github: boolean; open: boolean; siteKey: string | null; legal: boolean };
type ProvidersState = "loading" | "ready" | "error";
type ErrorField = "email" | "password" | "credentials" | null;

/** Signup keeps the eight-character floor; legacy accounts with shorter passwords may still sign in. */
export const passwordMinLength = (login: boolean) => (login ? undefined : 8);
/** A widget-configured signup cannot submit before Turnstile answers. */
export const captchaSatisfied = (siteKey: string | null, token: string) => !siteKey || token.length > 0;

const authErrorField = (error: unknown): ErrorField => {
  const code = String((error as { code?: unknown } | null)?.code ?? "").toUpperCase();
  if (code === "INVALID_EMAIL" || code === "EMAIL_NOT_VERIFIED" || code.startsWith("USER_ALREADY_EXISTS")) return "email";
  if (code.startsWith("PASSWORD_") || code === "INVALID_PASSWORD") return "password";
  if (code === "INVALID_EMAIL_OR_PASSWORD") return "credentials";
  return null;
};

export default function AuthForm({ mode, lang }: { mode: "login" | "signup"; lang?: Locale }) {
  const t = useT(lang);
  // the query string is browser-only: appended to the sign-in/sign-up cross-links after mount
  const [search, setSearch] = useState("");
  useEffect(() => setSearch(location.search), []);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [errorField, setErrorField] = useState<ErrorField>(null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<Providers | null>(null);
  const [providersState, setProvidersState] = useState<ProvidersState>("loading");
  // password accepted, second step pending
  const [twoStep, setTwoStep] = useState(false);
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  // Cloudflare Turnstile on sign-up: the site key comes from the API, which only reports one when verification is on
  const [token, setToken] = useState("");
  const [captchaState, setCaptchaState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [captchaProblem, setCaptchaProblem] = useState("");
  const [captchaAttempt, setCaptchaAttempt] = useState(0);
  const widget = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | undefined>(undefined);
  const login = mode === "login";
  // this browser can use passkeys (WebAuthn); the button stays hidden where it would only fail
  const [passkeys, setPasskeys] = useState(false);
  const providersRequest = useRef(0);

  const loadProviders = async () => {
    const ask = ++providersRequest.current;
    setProvidersState("loading");
    try {
      const r = await fetch("/api/auth-providers", { credentials: "include" });
      if (!r.ok) throw new Error("auth providers");
      const d = (await r.json()) as { github?: boolean; signup?: boolean; turnstileSiteKey?: string | null; legal?: boolean };
      if (ask !== providersRequest.current) return;
      setProviders({ legal: !!d.legal, github: !!d.github, open: d.signup !== false, siteKey: d.turnstileSiteKey || null });
      setProvidersState("ready");
    } catch {
      if (ask !== providersRequest.current) return;
      setProviders(null);
      setProvidersState("error");
    }
  };

  useEffect(() => {
    // the page is static, so "already signed in" is checked here
    fetch("/api/me", { credentials: "include" }).then((r) => r.ok && (window.location.href = nextPath())).catch(() => {});
    void loadProviders();
  }, []);

  // passkeys saved for this site are offered in the email field's autofill list; picking one signs in straight away.
  // Only one request can wait at a time, so the button cancels it and starts it again when it is done.
  const left = useRef(false);
  const autofill = () => {
    PublicKeyCredential.isConditionalMediationAvailable?.().then((yes) => {
      if (!yes || left.current) return;
      authClient.signIn.passkey({ autoFill: true }).then((res) => {
        if (!left.current && res && !res.error) window.location.href = nextPath();
      }).catch(() => {});
    }).catch(() => {});
  };
  useEffect(() => {
    if (!login || providersState === "loading" || typeof window.PublicKeyCredential === "undefined") return;
    setPasskeys(true);
    left.current = false;
    autofill();
    return () => { left.current = true; };
  }, [login, providersState]);

  const fail = (message: string, field: ErrorField = null) => {
    setError(message);
    setErrorField(field);
  };

  async function withPasskey() {
    setBusy(true);
    fail("");
    try {
      const res = await authClient.signIn.passkey();
      if (!res?.error) { window.location.href = nextPath(); return; }
      // closing the browser's prompt is not an error worth showing
      const code = (res.error as { code?: string }).code;
      if (code === "USER_VERIFICATION_REQUIRED") fail(t("The passkey must confirm it is you with a fingerprint, face or PIN. Set a PIN on your security key, or sign in with your password."));
      else if (code !== "AUTH_CANCELLED" && code !== "ERROR_CEREMONY_ABORTED") fail(t("That passkey could not sign you in. Try again, or use your password."));
    } catch {
      fail(t("Something went wrong"));
    }
    setBusy(false);
    autofill();
  }

  const siteKey = providers?.siteKey ?? null;
  useEffect(() => {
    if (login || !siteKey) {
      setCaptchaState("idle");
      return;
    }
    let gone = false;
    setCaptchaState("loading");
    setCaptchaProblem("");
    loadTurnstile().then(() => {
      const api = turnstileApi();
      if (gone || !widget.current) return;
      if (!api) { setCaptchaState("error"); return; }
      try {
        widget.current.replaceChildren();
        widgetId.current = api.render(widget.current, {
          sitekey: siteKey,
          callback: (v: string) => { setToken(v); setCaptchaProblem(""); },
          "expired-callback": () => { setToken(""); setCaptchaProblem(t("The verification expired. Complete it again.")); },
          "timeout-callback": () => { setToken(""); setCaptchaProblem(t("The verification expired. Complete it again.")); },
          "error-callback": () => { setToken(""); setCaptchaProblem(t("The verification could not be completed. Try again.")); },
        });
        if (!gone) setCaptchaState("ready");
      } catch {
        if (!gone) setCaptchaState("error");
      }
    }).catch(() => { if (!gone) setCaptchaState("error"); });
    return () => {
      gone = true;
      if (widgetId.current !== undefined) turnstileApi()?.remove(widgetId.current);
      widgetId.current = undefined;
    };
  }, [login, siteKey, captchaAttempt]);

  async function submit(e: React.SyntheticEvent) {
    e.preventDefault();
    if (!login && siteKey && !token) return fail(t("Please complete the verification."));
    setBusy(true);
    fail("");
    try {
      const res = login
        ? await authClient.signIn.email({ email, password })
        : await authClient.signUp.email(
            { email, password, name: name || email.split("@")[0], callbackURL: "/app/account?verified=1" },
            siteKey ? { headers: { "x-captcha-response": token } } : undefined,
          );
      if (res.error) {
        fail(errorMessage(res.error), authErrorField(res.error));
        // a Turnstile token works once: ask for a fresh one
        if (!login && siteKey) { setToken(""); turnstileApi()?.reset(widgetId.current); }
      }
      else if (login && (res.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) { setTwoStep(true); }
      else { window.location.href = nextPath(); return; } // stay disabled while navigating
    } catch {
      fail(t("Something went wrong"));
    }
    setBusy(false);
  }

  async function verify(e: React.SyntheticEvent) {
    e.preventDefault();
    setBusy(true);
    fail("");
    try {
      const res = backup
        ? await authClient.twoFactor.verifyBackupCode({ code: code.trim() })
        : await authClient.twoFactor.verifyTotp({ code: code.trim(), trustDevice: true });
      if (res.error) fail(t("That code is not valid. Try the current one from your app."));
      else { window.location.href = nextPath(); return; }
    } catch {
      fail(t("Something went wrong"));
    }
    setBusy(false);
  }

  // sign-up depends on the options (open sign-ups, the CAPTCHA): show its shell until they answer rather than a form
  // that may vanish. Sign-in renders its form at once, server-side included; only extra buttons wait for the options.
  if (providersState === "loading" && !login) {
    return (
      <AuthShell side={mode} lang={lang}>
        <h1 className="serif">{t("Start watching.")}</h1>
        <p className="muted auth-sub">{t("Free and open source. Your first monitor in two minutes.")}</p>
        <SkeletonLines widths={["92%", "78%", "86%"]} height={42} />
      </AuthShell>
    );
  }
  if (providersState === "error" && !login) {
    return (
      <AuthShell side={mode} lang={lang}>
        <h1 className="serif">{t(login ? "Welcome back." : "Start watching.")}</h1>
        <p className="err" role="alert">{t("Could not load the sign-in options. Check your connection and try again.")}</p>
        <button type="button" className="btn primary full auth-go" onClick={() => void loadProviders()}>{t("Try again")}</button>
      </AuthShell>
    );
  }

  const github = providers?.github ?? false;
  const open = providers?.open ?? (providersState !== "error");
  const legal = providers?.legal ?? false;
  const captchaError = captchaProblem || (captchaState === "error" ? t("The verification could not load. Check your connection and try again.") : "");
  const captchaRequired = !login && !!siteKey;
  const retryCaptcha = () => {
    setCaptchaProblem("");
    const api = turnstileApi();
    if (captchaState !== "error" && api && widgetId.current !== undefined) api.reset(widgetId.current);
    else setCaptchaAttempt((n) => n + 1);
  };
  const emailInvalid = errorField === "email" || errorField === "credentials";
  const passwordInvalid = errorField === "password" || errorField === "credentials";

  if (twoStep) {
    return (
      <AuthShell side={mode} lang={lang}>
        <h1 className="serif">{t("Two-step verification")}</h1>
        <p className="muted auth-sub">{t(backup ? "Enter one of your backup codes." : "Enter the 6-digit code from your authenticator app.")}</p>
        <form className="auth-fields" onSubmit={verify}>
          <label className="fld">{t("Verification code")}<input className="in mono" autoFocus required inputMode={backup ? "text" : "numeric"} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder={backup ? "xxxxx-xxxxx" : "123456"} aria-invalid={!!error} aria-describedby={error ? "auth-error" : undefined} /></label>
          {error && <p id="auth-error" className="err" role="alert">{error}</p>}
          <button className="btn primary full auth-go" disabled={busy}>{busy ? t("Signing in…") : t("Verify")}</button>
        </form>
        <p className="muted auth-foot"><a href="#" className="auth-link" onClick={(e) => { e.preventDefault(); setBackup(!backup); setCode(""); fail(""); }}>{t(backup ? "Use your authenticator app" : "Use a backup code")}</a></p>
      </AuthShell>
    );
  }

  return (
    <AuthShell side={mode} lang={lang}>
      <h1 className="serif">{t(login ? "Welcome back." : "Start watching.")}</h1>
      <p className="muted auth-sub">{t(login ? "Sign in to see what’s up — and what isn’t." : "Free and open source. Your first monitor in two minutes.")}</p>
      {providersState === "error" && (
        <p className="err" role="alert">{t("Could not load the sign-in options. Check your connection and try again.")} <button type="button" className="btn sm" onClick={() => void loadProviders()}>{t("Try again")}</button></p>
      )}

      {login && passkeys && (
        <button type="button" className="btn full auth-oauth" disabled={busy} onClick={withPasskey} style={github ? { marginBottom: 10 } : undefined}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="4" /><path d="M2 21v-1a6 6 0 0 1 6-6h2" /><circle cx="18" cy="13" r="2.5" /><path d="M18 15.5V21l1.5-1.5L18 18l1.5-1.5" /></svg>
          {t("Sign in with a passkey")}
        </button>
      )}
      {login && passkeys && !github && <div className="auth-or"><span>{t("or")}</span></div>}
      {github && (
        <>
          <button type="button" className="btn full auth-oauth" onClick={() => authClient.signIn.social({ provider: "github", callbackURL: "/app" })}>
            <svg viewBox="0 0 16 16" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
            {t("Continue with GitHub")}
          </button>
          <div className="auth-or"><span>{t("or")}</span></div>
        </>
      )}

      <form className="auth-fields" onSubmit={submit}>
        {!login && (
          <label className="fld">{t("Name")}<input className="in" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder={t("Your name")} /></label>
        )}
        <label className="fld">{t(login ? "Email" : "Work email")}<input className="in" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete={login ? "username webauthn" : "email"} placeholder="you@company.com" aria-invalid={emailInvalid} aria-describedby={emailInvalid ? "auth-error" : undefined} /></label>
        <label className="fld">
          <span className="fld-row">{t("Password")}{login && <a href="/forgot-password" className="auth-link">{t("Forgot password?")}</a>}</span>
          <span className="pw">
            <input className="in" type={show ? "text" : "password"} required minLength={passwordMinLength(login)} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={login ? "current-password" : "new-password"} placeholder={login ? "••••••••" : t("At least 8 characters")} aria-invalid={passwordInvalid} aria-describedby={passwordInvalid ? "auth-error" : undefined} />
            <button type="button" className="pw-t" onClick={() => setShow(!show)}>{t(show ? "Hide" : "Show")}</button>
          </span>
        </label>
        {captchaRequired && (
          <div className="fld" role="group" aria-labelledby="auth-captcha-label" aria-describedby={captchaError ? "auth-captcha-error" : undefined}>
            <span id="auth-captcha-label">{t("Verification")}</span>
            <div aria-live="polite">
              <div ref={widget} className="auth-captcha" style={{ minHeight: 65 }} />
              {captchaState === "loading" && <p className="muted" role="status">{t("Loading verification…")}</p>}
              {captchaError && <p id="auth-captcha-error" className="err" role="alert">{captchaError}</p>}
              {captchaError && <button type="button" className="btn sm" style={{ marginTop: 8 }} onClick={retryCaptcha}>{t("Try again")}</button>}
            </div>
          </div>
        )}
        {error && <p id="auth-error" className="err" role="alert">{error}</p>}
        <button className="btn primary full auth-go" disabled={busy || providersState === "loading" || (captchaRequired && !captchaSatisfied(siteKey, token))}>{busy ? t(login ? "Signing in…" : "Creating account…") : t(login ? "Sign in" : "Create account")}</button>
      </form>
      {!login && !open && (
        <p className="muted" style={{ fontSize: 13.5, textAlign: "center", marginTop: 14 }}>
          {t("Sign-ups are closed here. Only people who were invited to a workspace can create an account, using the invited email address.")}
        </p>
      )}
      {!login && legal && (
        <p className="faint" style={{ fontSize: 12.5, textAlign: "center", marginTop: 14 }}>
          {t("By creating an account you agree to the")} <a href="/terms" className="auth-link">{t("Terms of Service")}</a> {t("and the")} <a href="/privacy" className="auth-link">{t("Privacy Policy")}</a>.
        </p>
      )}
      <p className="muted auth-foot">
        {login ? (open || search ? <>{t("New here?")} <a href={`/signup${search}`} className="auth-link">{t("Create an account")}</a></> : null) : <>{t("Have an account?")} <a href={`/login${search}`} className="auth-link">{t("Sign in")}</a></>}
      </p>
    </AuthShell>
  );
}
