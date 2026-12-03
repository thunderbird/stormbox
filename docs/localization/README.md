# Stormbox string requirements

- Put every app-owned string people read or hear in [the English catalog](../../src/locales/en.json). Include labels, accessible names, announcements, help, errors, and generated copy such as reply headers.
- Keep code, HTML, CSS, URLs, identifiers, protocol values, shortcut bindings, developer diagnostics, and saved names out of the catalog. Keep user and server data as supplied. Pass any displayed data as an argument. Use stable values for comparisons, parsing, and storage.
- Write complete messages with punctuation. Use named placeholders such as `{name}` and `{number}`. Translators can move them within the message and must preserve their names. Use `LocalizedText` with named slots for inline markup such as links or bold text. Render translations as text, never with `v-html`.
- Write complete plural forms separated by ` | `. Use the same placeholder for the same value across forms and pass the numeric count to `t` as its third argument. Use the locale's CLDR categories in this order where applicable: zero, one, two, few, many, other. English uses one and other, with an optional explicit zero form. Register each catalog with `setLocaleMessages` so Vue I18n uses its plural rules.
- Keep existing wording, date and number formatting, and behavior when extracting strings. English ships as the initial and fallback locale.

For example, a display-only label can use `"copyLabel": "{name} (Copy {number})"`.
Call `t('example.copyLabel', { name, number })`. A translator can write `"Copy {number} of {name}"` with the same arguments. The code that assigns a saved contact or identity name uses the existing fixed format.

Run `npm run check:locales` in the dev container. It checks message syntax, placeholders, plural forms, and references. See [Vue I18n message syntax](https://vue-i18n.intlify.dev/guide/essentials/syntax) and [component interpolation](https://vue-i18n.intlify.dev/guide/advanced/component).
