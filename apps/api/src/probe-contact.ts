import { log } from "@openuptime/kit/logger";
import type { ProbeStatusUpdate, Repo } from "@openuptime/repo";
import { probeReason } from "./probe-info";

/** An unchanged contact is written again only this often, so busy regions do not rewrite one row on every check. */
export const PROBE_CONTACT_WRITE_MS = 30_000;

export type ProbeContact = {
  region: string;
  url: string;
  at: Date;
  /** Why the contact failed; null when the probe answered, whatever it said about the target. */
  failure: string | null;
  info: ProbeStatusUpdate["info"] | null;
};

const keys = new Map<string, string>();
/** The key a probe's record is kept under: it follows the endpoint when the list is reordered, without storing the URL. */
export async function probeInstanceKey(url: string): Promise<string> {
  let key = keys.get(url);
  if (!key) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)));
    key = [...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
    keys.set(url, key);
  }
  return key;
}

const written = new Map<string, { at: number; state: string }>();
/** Forgets what was written (tests). */
export function resetProbeContacts() { written.clear(); }

/**
 * Merges a contact into the shared record when it says something new, or refreshes it now and then. An unavailable
 * record never fails or changes a check.
 */
export async function recordProbeContact(repo: Repo | undefined, contact: ProbeContact): Promise<void> {
  if (!repo || typeof repo.recordProbeStatus !== "function") return;
  // Free-form transport errors can contain the probe's private endpoint; the shared record keeps only the class.
  const failureReason = contact.failure === null ? null
    : /^Probe unreachable\b/i.test(contact.failure) ? "Probe unreachable" : probeReason(contact.failure);
  const id = `${contact.region}\u0000${contact.url}`;
  const state = JSON.stringify([failureReason, contact.info?.version ?? null, contact.info?.capabilities ?? null]);
  const last = written.get(id);
  const at = contact.at.getTime();
  if (last && last.state === state && at - last.at < PROBE_CONTACT_WRITE_MS) return;
  // Claimed before the write, so checks running side by side do not all write.
  const claim = { at, state };
  written.set(id, claim);
  try {
    await repo.recordProbeStatus({
      region: contact.region,
      instance: await probeInstanceKey(contact.url),
      attemptedAt: contact.at,
      ...(failureReason === null ? { succeededAt: contact.at } : { failedAt: contact.at, failureReason }),
      ...(contact.info ? { info: contact.info } : {}),
    });
  } catch (e) {
    if (written.get(id) === claim) written.delete(id);
    log.warn("could not record probe status", { err: e, region: contact.region });
  }
}
