// Same conventions as TexWallerApp/src/i18n: flat dotted keys, English defines them,
// other languages may be partial and fall back to English, then to the key itself.
import en from "./locales/en.js";
import it from "./locales/it.js";

const DEFAULT_LOCALE = "en";

const languageFiles = Object.freeze({
  en,
  it,
});

function getBrowserLocales() {
  if (typeof navigator === "undefined") return [];
  return navigator.languages?.length ? navigator.languages : [navigator.language];
}

function normalizeLocale(locale) {
  return locale.trim().replace("_", "-").toLowerCase();
}

export function isExtensionLocale(locale) {
  return Object.hasOwn(languageFiles, locale);
}

/** The app's chosen language (when it passes one) wins over the browser languages. */
export function resolveLocale(locales = getBrowserLocales()) {
  for (const locale of locales) {
    if (!locale) continue;

    const normalized = normalizeLocale(locale);
    if (isExtensionLocale(normalized)) {
      return normalized;
    }

    const baseLanguage = normalized.split("-")[0];
    if (isExtensionLocale(baseLanguage)) {
      return baseLanguage;
    }
  }

  return DEFAULT_LOCALE;
}

let currentLocale = resolveLocale();

export function setLocale(locale) {
  currentLocale = resolveLocale([locale, ...getBrowserLocales()]);
  applyDocumentLocale();
}

export function getCurrentLocale() {
  return currentLocale;
}

function interpolate(template, values) {
  if (!values) return template;

  return template.replace(/\{(\w+)\}/g, (match, key) => {
    const value = values[key];
    return value === null || value === undefined ? match : String(value);
  });
}

export function t(key, values) {
  const template = languageFiles[currentLocale][key] ?? en[key] ?? key;
  return interpolate(template, values);
}

export function applyDocumentLocale() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = currentLocale;
}
