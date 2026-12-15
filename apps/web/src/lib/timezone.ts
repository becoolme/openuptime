/** The same shape the API accepts: UTC or an IANA region/name pair, checked by Intl rather than a list snapshot. */
export function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value === "UTC" || value.includes("/");
  } catch {
    return false;
  }
}

type IntlWithZones = typeof Intl & { supportedValuesOf?: (key: "timeZone") => string[] };

/** Browser-provided IANA zones for suggestions; validation stays independent so a missing list never rejects a valid zone. */
export function timeZones(): string[] {
  const zones = (Intl as IntlWithZones).supportedValuesOf?.("timeZone") ?? [];
  return zones.includes("UTC") ? zones : ["UTC", ...zones];
}
