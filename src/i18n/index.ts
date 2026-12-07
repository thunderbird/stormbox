import { createI18n } from 'vue-i18n';
import english from '../locales/en.json' with { type: 'json' };
import { installTranslator } from './messages';
import { pluralRule } from './plurals';

const pluralRules: Record<string, ReturnType<typeof pluralRule>> = { en: pluralRule('en') };

export const i18n = createI18n({
  legacy: false,
  locale: 'en',
  fallbackLocale: 'en',
  messages: { en: english } as Record<string, any>,
  pluralRules,
  missingWarn: false,
  fallbackWarn: false,
});

type LocaleCatalog = Parameters<typeof i18n.global.setLocaleMessage>[1];

export function setLocaleMessages(locale: string, catalog: LocaleCatalog): void {
  pluralRules[locale] = pluralRule(locale);
  i18n.global.setLocaleMessage(locale, catalog);
}

const packagedCatalogs = Object.fromEntries(
  Object.entries(import.meta.glob<LocaleCatalog>('../locales/generated/*.json', { import: 'default' }))
    .map(([file, load]) => [file.slice(file.lastIndexOf('/') + 1, -'.json'.length), load]),
);

export async function loadPreferredLocale(preferences: readonly string[], catalogs = packagedCatalogs): Promise<string> {
  for (const language of preferences) {
    let locale: string;
    try {
      locale = new Intl.Locale(language).baseName;
    } catch {
      continue;
    }
    while (locale) {
      if (locale === 'en') return 'en';
      if (Object.hasOwn(catalogs, locale)) {
        try {
          setLocaleMessages(locale, await catalogs[locale]());
          return locale;
        } catch (error) {
          console.warn('Could not load locale', locale, error);
          return 'en';
        }
      }
      const separator = locale.lastIndexOf('-');
      locale = separator === -1 ? '' : locale.slice(0, separator);
    }
  }
  return 'en';
}

installTranslator((key, params, count) => count === undefined
  ? i18n.global.t(key, params)
  : i18n.global.t(key, params, count));
