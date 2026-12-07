import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateCatalogs } from './check-locales.mjs';

const localesDirectory = path.resolve('src/locales');
const outputDirectory = path.join(localesDirectory, 'generated');

function prepareLocales() {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      locale: { type: 'string' },
      clear: { type: 'boolean' },
    },
  });
  if (values.clear && !values.from && !values.locale) {
    fs.rmSync(outputDirectory, { recursive: true, force: true });
    console.log('Cleared imported Stormbox catalogs.');
    return;
  }
  if (!values.from || values.clear) {
    throw new Error('Use --from <thundermail-l10n checkout> [--locale <tag>] or --clear.');
  }

  const checkout = path.resolve(values.from);
  const catalogs = fs.readdirSync(checkout, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && (!values.locale || entry.name === values.locale))
    .map((entry) => ({
      locale: entry.name,
      file: path.join(checkout, entry.name, 'stormbox', 'messages.json'),
    }))
    .filter(({ file }) => fs.existsSync(file));
  if (catalogs.length === 0) {
    if (values.locale) {
      throw new Error(`No Stormbox catalog found at ${path.join(checkout, values.locale, 'stormbox', 'messages.json')}`);
    }
    fs.rmSync(outputDirectory, { recursive: true, force: true });
    console.log('No Stormbox catalogs found. Using bundled English.');
    return;
  }

  const stagingDirectory = fs.mkdtempSync(path.join(localesDirectory, '.generated-'));
  try {
    for (const { locale, file } of catalogs) {
      if (locale === 'en') throw new Error(`Keep the English source catalog in Stormbox: ${file}`);
      const stagedFile = path.join(stagingDirectory, `${locale}.json`);
      fs.copyFileSync(file, stagedFile);
      fs.chmodSync(stagedFile, 0o644);
    }
    validateCatalogs(stagingDirectory, path.join(localesDirectory, 'en.json'));
    fs.chmodSync(stagingDirectory, 0o755);

    fs.rmSync(outputDirectory, { recursive: true, force: true });
    fs.renameSync(stagingDirectory, outputDirectory);
  } finally {
    fs.rmSync(stagingDirectory, { recursive: true, force: true });
  }
  console.log(`Prepared Stormbox catalogs: ${catalogs.map(({ locale }) => locale).sort().join(', ')}`);
}

try {
  prepareLocales();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
