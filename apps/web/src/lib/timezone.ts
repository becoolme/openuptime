/** The same shape the API accepts: UTC or an IANA region/name pair, checked by Intl rather than a list snapshot. */
export function validTimeZone(value: string): boolean {
  const zone = value.trim();
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone === "UTC" || zone.includes("/");
  } catch {
    return false;
  }
}

type IntlWithZones = typeof Intl & { supportedValuesOf?: (key: "timeZone") => string[] };

/** Browser-provided IANA zones for suggestions; validation stays independent so a missing list never rejects a valid zone. */
export function timeZones(): string[] {
  try {
    const zones = (Intl as IntlWithZones).supportedValuesOf?.("timeZone") ?? [];
    return zones.includes("UTC") ? zones : ["UTC", ...zones];
  } catch {
    return ["UTC"];
  }
}
