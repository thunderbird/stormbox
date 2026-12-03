# Stormbox string requirements

Put every app-written string people read or hear in [the English catalog](../../src/locales/en.json). Include labels, accessible names, announcements, help, errors shown in the UI, keyboard labels such as `Ctrl` or `Esc`, and generated copy such as reply headers.

Keep these values in code or data:

- HTML, CSS, URLs, identifiers, protocol values, and keyboard bindings.
- Standalone brand names and fixed values the app writes, such as default tag names and generated contact or identity copy names. Pass user and server data through as supplied. Use stable values when comparing or parsing data.
- Developer diagnostics that the UI never displays.

Write complete messages with punctuation. Give each new placeholder a name that describes its value and pass that name to `t`. Translators keep placeholder names and can move them. For example, `tagDefinitionsEditor.movedUp` contains `"{name} moved up, now {position} of {total}."` and the code passes `{ name, position, total }` to `t`. A translation can use the order `"{position} of {total} — {name} moved up."`

Use `LocalizedText` with named slots for inline links or other markup. Render translations as text and keep HTML in the template. Escape literal braces, pipes, and at signs with [Vue I18n literal interpolation](https://vue-i18n.intlify.dev/guide/essentials/syntax#literal-interpolation), for example `{'@'}`.

For plurals, write complete forms separated by ` | ` and pass the numeric count as the third argument, as in `t('counts.messages', { count }, count)`. Keep `{count}` in the final form when the English final form displays it. If a message contains two independent counts, pluralize each separately. Use the locale's CLDR categories in order: zero, one, two, few, many, other. English uses one and other, with an optional explicit zero form. Register catalogs with `setLocaleMessages` in [src/i18n/index.ts](../../src/i18n/index.ts).

Preserve existing English wording, number and date formats, and behavior when extracting text. English is the initial and fallback locale. Run `npm run check:locales` in the dev container to check syntax, placeholders, plurals, and missing or unused keys.
