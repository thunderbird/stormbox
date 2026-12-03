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

export function setLocaleMessages(locale: string, catalog: Parameters<typeof i18n.global.setLocaleMessage>[1]): void {
  pluralRules[locale] = pluralRule(locale);
  i18n.global.setLocaleMessage(locale, catalog);
}

installTranslator((key, params, count) => count === undefined
  ? i18n.global.t(key, params)
  : i18n.global.t(key, params, count));
