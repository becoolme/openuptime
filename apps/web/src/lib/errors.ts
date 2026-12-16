import { t } from "./i18n";

/** User-facing text for machine-readable API error codes. Unknown errors keep the server's words as a fallback. */
const BY_CODE: Record<string, string> = {
  monitor_limit: "You have reached your plan's active monitor limit. Pause a monitor or upgrade your plan.",
  interval_not_allowed: "This check interval is not available on your plan.",
  regions_not_allowed: "Your plan cannot check from that many regions.",
  unknown_region: "One of the selected regions is not available.",
  regions_not_supported: "Checks from other regions are not available for this monitor type.",
  ping_unavailable: "Ping checks are not available on this deployment.",
  target_not_allowed: "This target is not allowed.",
  credits_exhausted: "No credits left this period.",
  probe_unreachable: "The selected probe could not be reached.",
  protected_request_headers: "Only workspace owners and admins can change request settings while keeping stored headers or request body.",
  import_project_unavailable: "The selected import project is unavailable.",
  import_destination_changed: "The import destination changed; preview again.",
  mcp_refresh_requires_saved_monitor: "Save the monitor before testing a refresh token: the authorization server may rotate it, and only a saved monitor can keep the new token.",
  unknown_channel: "One of the selected alert channels is not available.",
  browser_push_not_configured: "Browser notifications are not configured on this deployment.",
  push_not_configured: "Push notifications are not configured on this deployment.",
  channel_in_use: "This channel is still used by a monitor or alert rule.",
  server_limit: "You have reached your plan's server limit. Remove a server or upgrade your plan.",
  invalid_key: "That server key is invalid.",
  branding_not_allowed: "Your plan cannot hide the OpenUptime branding.",
  dependency_self: "A monitor cannot depend on itself.",
  dependency_not_found: "The selected dependency is not available.",
  dependency_cycle: "This dependency would create a cycle.",
  INVALID_EMAIL_OR_PASSWORD: "Invalid email or password.",
  INVALID_EMAIL: "Enter a valid email address.",
  INVALID_PASSWORD: "The password is not valid.",
  PASSWORD_TOO_SHORT: "Password must be at least 8 characters.",
  PASSWORD_TOO_LONG: "Password is too long.",
  USER_ALREADY_EXISTS: "An account with this email already exists.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "An account with this email already exists.",
  EMAIL_NOT_VERIFIED: "Verify your email address before signing in.",
  VERIFICATION_FAILED: "The verification could not be completed. Try again.",
  MISSING_RESPONSE: "Please complete the verification.",
  SERVICE_UNAVAILABLE: "The verification service is unavailable. Try again later.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Please try again later.",
};

/** The localized words for an error object, preferring its machine-readable code over its English message. */
export function errorMessage(error: unknown, fallback = "Something went wrong"): string {
  const e = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof e?.code === "string" ? e.code : "";
  const known = code ? (BY_CODE[code] ?? BY_CODE[code.toUpperCase()]) : undefined;
  if (known) return t(known);
  if ((e as { name?: unknown } | null | undefined)?.name === "TypeError") return t("Could not reach the server. Check your connection and try again.");
  const message = typeof error === "string" ? error : typeof e?.message === "string" ? e.message : "";
  return message ? t(message) : t(fallback);
}
