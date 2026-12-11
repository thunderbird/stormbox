# Stormbox string requirements

Put every app-written string people read or hear in [the English catalog](../../src/locales/en.json). Include labels, accessible names, announcements, help, errors shown in the UI, keyboard labels such as `Ctrl` or `Esc`, and generated copy such as reply headers.

Keep these values in code or data:

- HTML, CSS, URLs, identifiers, protocol values, and keyboard bindings.
- Standalone brand names and fixed values the app writes, such as stored default tag names and generated contact or identity copy names. Use stable values when comparing or parsing data.
- Developer diagnostics that the UI never displays.

Translate a folder's display name only when its server role and stored name match a recognized pair. Use Spam and Trash as the English and fallback labels for recognized junk and trash names. For the other roles, use the stored name in English or when the active locale has no translation. Show the stored name in the rename field. Translate a tag's display name only when its stored name exactly matches one of the five default names, regardless of its keyword. Keep other tag names verbatim. Never save a translation back to the server or settings.

Write complete messages with punctuation. Give each new placeholder a name that describes its value and pass that name to `t`. Translators keep placeholder names and can move them. For example, `tagDefinitionsEditor.movedUp` contains `"{name} moved up, now {position} of {total}."` and the code passes `{ name, position, total }` to `t`. A translation can use the order `"{position} of {total} — {name} moved up."`

Use `LocalizedText` with named slots for inline links or other markup. Render translations as text and keep HTML in the template. Escape literal braces, pipes, and at signs with [Vue I18n literal interpolation](https://vue-i18n.intlify.dev/guide/essentials/syntax#literal-interpolation), for example `{'@'}`.

For plurals, write complete forms separated by ` | ` and pass the numeric count as the third argument, as in `t('counts.messages', { count }, count)`. Keep `{count}` in the final form when the English final form displays it. If a message contains two independent counts, pluralize each separately. Use the locale's CLDR categories in order: zero, one, two, few, many, other. English uses one and other, with an optional explicit zero form.

Preserve existing English wording, number and date formats, and behavior when extracting text. English is the initial and fallback locale. Run `npm run check:locales` in the dev container to check syntax, placeholders, plurals, and missing or unused keys.

## Import translations

Submit translated catalogs to [thundermail-l10n](https://github.com/thunderbird/thundermail-l10n) at `<locale>/stormbox/messages.json`, for example `fr/stormbox/messages.json`. Use canonical BCP 47 tags and the same JSON structure and message keys as the English catalog. Translate only the messages you have finished. Omit the others so Stormbox can use the English text. Keep the English source catalog in Stormbox.

To test a translation, run the importer from your dev container with `--from` set to the path to your `thundermail-l10n` checkout. To make a host checkout available to the importer, run this from the Stormbox directory.

```sh
docker compose -f .devcontainer/docker-compose.yml run --rm --no-deps \
  -v "/absolute/path/to/thundermail-l10n:/l10n:ro" \
  app npm run l10n:prepare -- --from /l10n --locale fr
```

Start or restart the dev server with `VITE_LOCALE=fr npm run dev` inside the dev container. To test a production build, use `VITE_LOCALE=fr npm run build` and `npm run preview`. By default, Stormbox uses the display language saved in Thunderbird Accounts when that language is included in the build. Stormbox uses the language from the Keycloak ID token before rendering and checks the live preference after connecting and when you return to the app. If no supported account preference is available, Stormbox follows the browser's language preferences. The app loads all imported catalogs at startup. Missing and skipped messages use English. The importer warns and skips invalid messages and catalogs it cannot read or parse.

Omit `--locale` to import every available Stormbox catalog. Each successful import replaces the staged catalogs, including when it finds no usable translations. Use `npm run l10n:prepare -- --clear` to remove them.

GitHub deployments check out `thundermail-l10n` from `main` and run the same importer before building. If the checkout contains no Stormbox catalogs, the deployment uses bundled English. A regular local build can run with only the Stormbox checkout.
