import { useEffect, useRef, useState } from "react";
import { useBusy } from "@openuptime/ui/use-busy";
import { api, type Channel } from "../lib/api";
import { t } from "../lib/i18n";
import { pushSettingsHelp } from "../lib/push-settings";

export type Phase = "checking" | "unsupported" | "blocked" | "off" | "on";

const supported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const keyBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

/** "Chrome on macOS": a label to tell a person's browsers apart in the device list. */
function browserName() {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${b} on ${os}` : b;
}

/** Tell the server about this browser's subscription. For a workspace owner or admin it also adds the workspace's browser channel when it has none. */
function register(sub: PushSubscription) {
  const j = sub.toJSON();
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) throw new Error(t("This browser did not give us a usable push subscription."));
  return api.subscribeBrowser({ endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth }, locale: document.documentElement.lang === "zh-CN" ? "zh-CN" : "en", name: browserName() });
}

const registration = () => navigator.serviceWorker.getRegistration();

/** This browser's push subscription, if it has one. */
async function localSubscription() {
  const reg = await registration();
  return reg ? await reg.pushManager.getSubscription() : null;
}

/**
 * The state of browser notifications in the browser you are using, and the switch for it. Turning it on registers this
 * browser and, for a workspace owner or admin, adds the workspace's browser channel when it has none (the server does
 * that), so alerts start without a visit to "Add channel". Without a server push key there is nothing to turn on.
 */
export function useBrowserPush(webKey: string, channels: Channel[] | null, onChanged: () => void) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [err, setErr] = useState("");
  const [busy, run] = useBusy();

  const refresh = async () => {
    if (!supported()) return setPhase("unsupported");
    if (!(await registration())) return setPhase("unsupported"); // the worker only runs on the deployed site
    if (Notification.permission === "denied") return setPhase("blocked");
    const sub = await localSubscription().catch(() => null);
    if (!sub) return setPhase("off");
    const known = await api.pushDevices().then((d) => d.some((x) => x.token === sub.endpoint)).catch(() => false);
    setPhase(known ? "on" : "off");
  };
  useEffect(() => { if (webKey) refresh(); }, [webKey]);

  // A person fixes a blocked site in another tab or window: notice as soon as they come back, or the moment the browser says the permission changed
  useEffect(() => {
    if (phase !== "blocked") return;
    const check = () => { if (Notification.permission !== "denied") refresh(); };
    let status: PermissionStatus | undefined;
    navigator.permissions?.query({ name: "notifications" }).then((s) => { status = s; s.onchange = check; }).catch(() => {});
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      if (status) status.onchange = null;
    };
  }, [phase]);

  // A browser turned on while browsers still shared the phone channel has no channel of its own yet: ask once for it
  const healed = useRef(false);
  useEffect(() => {
    if (phase !== "on" || healed.current || channels === null || channels.some((c) => c.type === "browser")) return;
    healed.current = true;
    (async () => {
      const sub = await localSubscription();
      if (!sub) return;
      await register(sub);
      onChanged();
    })().catch(() => {});
  }, [phase, channels]);

  /** Resolves to the phase afterwards: "blocked" or "unsupported" mean the person needs the help dialog. */
  const turnOn = async (): Promise<Phase> => {
    if (phase === "blocked" || phase === "unsupported") return phase;
    let next: Phase = phase;
    await run(async () => {
      setErr("");
      try {
        const permission = await Notification.requestPermission();
        if (permission !== "granted") { next = permission === "denied" ? "blocked" : "off"; setPhase(next); return; }
        const reg = await registration();
        if (!reg) { next = "unsupported"; setPhase(next); return; }
        let sub = await reg.pushManager.getSubscription();
        // a subscription made for another server key can never receive from this one
        if (sub && !sameKey(sub, webKey)) { await sub.unsubscribe(); sub = null; }
        sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(webKey) });
        await register(sub);
        next = "on";
        setPhase(next);
        onChanged();
      } catch (e) { setErr((e as Error).message || t("Could not turn on browser notifications.")); }
    });
    return next;
  };

  const turnOff = () => run(async () => {
    setErr("");
    try {
      const sub = await localSubscription();
      if (sub) {
        await api.unsubscribeBrowser(sub.endpoint);
        await sub.unsubscribe().catch(() => {});
      }
      setPhase("off");
    } catch (e) { setErr((e as Error).message); }
  });

  return { phase, err, busy, turnOn, turnOff };
}

/** What to do when this browser cannot get notifications yet: allow them in the browser's settings, or use another browser. */
export function BrowserHelp({ phase }: { phase: Phase }) {
  const [copied, setCopied] = useState(false);
  const copyAddress = async (address: string) => {
    try { await navigator.clipboard.writeText(address); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* the address stays visible to copy by hand */ }
  };
  if (phase === "unsupported") return <p className="muted" style={{ margin: 0 }}>{t("This browser can't receive push notifications here. Open OpenUptime in a current Chrome, Edge, Firefox or Safari over HTTPS.")}</p>;
  return (
    <>
      <p className="muted" style={{ margin: "0 0 12px" }}>{t("Notifications are blocked for this site. Allow them in your browser's site settings, then come back.")}</p>
      <BlockedHelp copied={copied} onCopy={copyAddress} />
    </>
  );
}

/** How to allow notifications again. A page cannot open the browser's settings, so it names the address and lets the person copy it. */
function BlockedHelp({ copied, onCopy }: { copied: boolean; onCopy: (address: string) => void }) {
  const help = pushSettingsHelp(navigator.userAgent, location.origin, { brave: !!(navigator as { brave?: unknown }).brave });
  return (
    <div style={{ display: "grid", gap: 8, margin: "0 0 12px" }}>
      {help.address ? (
        <>
          <p className="muted" style={{ margin: 0 }}>
            {t("A web page can't open {browser}'s settings for you. Copy this address, paste it into a new tab, set Notifications to Allow, then come back here.").replace("{browser}", help.browser)}
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <code style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere", fontSize: 13 }}>{help.address}</code>
            <button className="btn sm" onClick={() => onCopy(help.address!)}>{copied ? t("Copied") : t("Copy address")}</button>
          </div>
        </>
      ) : help.safari ? (
        <p className="muted" style={{ margin: 0 }}>{t("In Safari, choose Safari → Settings → Websites → Notifications and allow this site, then come back here.")}</p>
      ) : (
        <p className="muted" style={{ margin: 0 }}>{t("Open this site's settings from the icon at the left of the address bar or in your browser's settings, allow Notifications, then come back here.")}</p>
      )}
      {help.address && <p className="faint" style={{ margin: 0, fontSize: 13 }}>{t("You can also click the icon at the left of the address bar and turn Notifications on.")}</p>}
    </div>
  );
}

/** Whether a subscription was made with this server's key. */
function sameKey(sub: PushSubscription, webKey: string) {
  const k = sub.options?.applicationServerKey;
  if (!k) return true;
  const have = new Uint8Array(k);
  const want = keyBytes(webKey);
  return have.length === want.length && have.every((b, i) => b === want[i]);
}
