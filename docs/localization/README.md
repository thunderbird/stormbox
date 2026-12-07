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

## Import translations

Submit translated catalogs to [thundermail-l10n](https://github.com/thunderbird/thundermail-l10n) at `<locale>/stormbox/messages.json`, for example `fr/stormbox/messages.json`. Use canonical BCP 47 tags and the same JSON structure and message keys as the English catalog. Translate only the messages you have finished. Omit the others so Stormbox can use the English text. Keep the English source catalog in Stormbox.

To test a translation, make your checkout of `thundermail-l10n` available inside the dev container and run these commands there.

```sh
npm run l10n:prepare -- --from /l10n --locale fr
VITE_LOCALE=fr npm run dev
```

If the checkout is outside the container's mounts, run the import in a one-off container. The generated catalogs are available to your regular dev container through the Stormbox workspace mount.

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/workspace" -v "/absolute/path/to/thundermail-l10n:/l10n:ro" \
  -w /workspace devcontainer-app \
  npm run l10n:prepare -- --from /l10n --locale fr
```

Omit `--locale` to import every available Stormbox catalog. Each successful import replaces the staged catalogs. To test a production build, use `VITE_LOCALE=fr npm run build` and `npm run preview`. Without the override, Stormbox follows the browser's language preferences among English and the languages included in the build. Missing messages use English. Use `npm run l10n:prepare -- --clear` to remove the staged catalogs.

For GitHub deployments, set `STORMBOX_L10N_COMMIT` to the full SHA of a commit in `thundermail-l10n` that contains Stormbox catalogs. Set it as a repository variable or per deployment environment. The deploy job checks out that commit and runs the same import before building. With the variable unset, the job builds with the bundled English catalog alone.
