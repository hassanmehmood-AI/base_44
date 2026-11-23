import { parsePhoneNumberFromString, isSupportedCountry, getCountries, type CountryCode } from "libphonenumber-js";

export type { CountryCode };
// Re-exported so every ISO-country-code validation/listing in the app (e.g.
// a Superuser setting a company's default country) goes through this same
// centralized module, never a second direct import of the underlying
// library elsewhere.
export { isSupportedCountry, getCountries };

/** The ONE place phone numbers get parsed/normalized across the whole app —
 * every flow (manual contact form, CSV import, WhatsApp, Zadarma matching)
 * is meant to go through this, per the client's explicit "un solo punto del
 * código" requirement. Nothing here talks to a database or network; this is
 * a pure, synchronous module, same convention as lib/pipeline.ts.
 *
 * Deliberately NEVER guesses a country: a local-format number (no leading
 * "+") with no defaultCountry given returns AMBIGUOUS_NO_COUNTRY rather than
 * silently assuming one. An already-international number (leading "+")
 * always resolves from its OWN embedded country code — defaultCountry is
 * never applied to override it (confirmed live against the real library:
 * parsePhoneNumberFromString ignores the country hint entirely once the
 * input starts with "+"). */
export type PhoneNormalizationResult =
  | { ok: true; e164: string; country?: CountryCode }
  | { ok: false; reason: "EMPTY" | "INVALID" | "AMBIGUOUS_NO_COUNTRY" };

export function normalizePhoneToE164(raw: string, defaultCountry?: CountryCode): PhoneNormalizationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "EMPTY" };

  const looksInternational = trimmed.startsWith("+");
  if (!looksInternational && !defaultCountry) {
    return { ok: false, reason: "AMBIGUOUS_NO_COUNTRY" };
  }

  // defaultCountry is only ever consulted for a non-"+" (local-format)
  // number — passing it alongside an already-"+"-prefixed number would be a
  // no-op anyway (per the library's own documented behavior), but omitting
  // it here makes that guarantee explicit in this file rather than relying
  // on the library's internals never changing.
  const parsed = parsePhoneNumberFromString(trimmed, looksInternational ? undefined : defaultCountry);
  if (!parsed || !parsed.isValid()) return { ok: false, reason: "INVALID" };

  return { ok: true, e164: parsed.number, country: parsed.country };
}

/** True only when both inputs normalize to the exact same real number.
 * Either input failing to normalize (ambiguous/invalid/empty) means "not
 * provably the same number" — returns false, never throws, never treats an
 * unparseable number as a wildcard match. */
export function phoneEquals(a: string, b: string, defaultCountry?: CountryCode): boolean {
  const normalizedA = normalizePhoneToE164(a, defaultCountry);
  const normalizedB = normalizePhoneToE164(b, defaultCountry);
  if (!normalizedA.ok || !normalizedB.ok) return false;
  return normalizedA.e164 === normalizedB.e164;
}

/** Every ISO country code, sorted by its localized display name — the one
 * shared implementation behind every country dropdown in the app
 * (Configuración's company-country card, the Add/Edit Contact form's country
 * selector). Previously this sort lived only inline in ConfiguracionClient —
 * moved here so a second, independent implementation never has to be kept in
 * sync by hand. Uses Intl.DisplayNames (built into the JS runtime, no extra
 * dependency) rather than a hardcoded name table, so names are always
 * correctly localized in whichever `locale` is passed. */
export function getSortedCountryOptions(locale: "en" | "es"): { code: CountryCode; label: string }[] {
  const displayNames = new Intl.DisplayNames([locale], { type: "region" });
  return getCountries()
    .map((code) => ({ code, label: displayNames.of(code) ?? code }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
