import { createI18n } from 'vue-i18n';
import english from '../locales/en.json' with { type: 'json' };
import { installTranslator } from './messages';
import { pluralRule } from './plurals';

const packagedCatalogs = Object.fromEntries(
  Object.entries(import.meta.glob('../locales/generated/*.json', { eager: true, import: 'default' }))
    .map(([file, catalog]) => [file.slice(file.lastIndexOf('/') + 1, -'.json'.length), catalog]),
);
const messages = { ...packagedCatalogs, en: english };
const pluralRules = Object.fromEntries(Object.keys(messages).map((locale) => [locale, pluralRule(locale)]));

export const i18n = createI18n({
  legacy: false,
  locale: 'en',
  fallbackLocale: 'en',
  messages: messages as Record<string, any>,
  pluralRules,
  missingWarn: false,
  fallbackWarn: false,
});

type LocaleCatalog = Parameters<typeof i18n.global.setLocaleMessage>[1];

export function setLocaleMessages(locale: string, catalog: LocaleCatalog): void {
  pluralRules[locale] = pluralRule(locale);
  i18n.global.setLocaleMessage(locale, catalog);
}

export function resolvePreferredLocale(
  preferences: readonly string[],
  availableLocales: readonly string[] = i18n.global.availableLocales,
): string {
  for (const language of preferences) {
    let locale: string;
    try {
      locale = new Intl.Locale(language).baseName;
    } catch {
      continue;
    }
    while (locale) {
      if (availableLocales.includes(locale)) return locale;
      const separator = locale.lastIndexOf('-');
      locale = separator === -1 ? '' : locale.slice(0, separator);
    }
  }
  return 'en';
}

installTranslator((key, params, count) => count === undefined
  ? i18n.global.t(key, params)
  : i18n.global.t(key, params, count));
