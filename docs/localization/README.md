# Stormbox string requirements

Put every app-written string people read or hear in [the English catalog](../../src/locales/en.json). Include labels, accessible names, announcements, help, errors shown in the UI, and generated copy such as reply headers.

Keep these values in code or data:

- HTML, CSS, URLs, identifiers, protocol values, and keyboard bindings. Translate display labels such as `Ctrl` and `Esc` where appropriate.
- Brand names and fixed values the app writes, such as default tag names and generated contact or identity copy names. Pass user and server data through as supplied. Use stable values when comparing or parsing data.
- Developer diagnostics that the UI never displays.

Write complete messages with punctuation. Give each new placeholder a name that describes its value and pass that name to `t`. Translators keep placeholder names and can move them. For example, the catalog has `"{name} moved up, now {position} of {total}."` and the code calls `t('tagDefinitionsEditor.movedUp', { name, position, total })`. A translation can use the order `"{position} of {total} — {name} moved up."`

Use `LocalizedText` with named slots for inline links or other markup. Render translations as text and keep HTML in the template. Escape literal braces, pipes, and at signs with [Vue I18n literal interpolation](https://vue-i18n.intlify.dev/guide/essentials/syntax#literal-interpolation), for example `{'@'}`.

For plurals, write complete forms separated by ` | ` and pass the numeric count as the third argument, as in `t('counts.messages', { count }, count)`. Include `{count}` in each form that displays it. Use the locale's CLDR categories in order: zero, one, two, few, many, other. English uses one and other, with an optional explicit zero form. Register catalogs with `setLocaleMessages` in [src/i18n/index.ts](../../src/i18n/index.ts).

Preserve existing English wording, number and date formats, and behavior when extracting text. English is the initial and fallback locale. Run `npm run check:locales` in the dev container to check syntax, placeholders, plurals, and missing or unused keys.
