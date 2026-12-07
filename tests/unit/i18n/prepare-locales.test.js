import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('replaces the generated assets with the requested catalogs', () => {
  const script = resolve('scripts/prepare-locales.mjs');
  const project = mkdtempSync(join(tmpdir(), 'stormbox-locales-'));
  const locales = join(project, 'src/locales');
  const output = join(locales, 'generated');
  const source = join(project, 'thundermail-l10n');
  const french = join(source, 'fr/stormbox/messages.json');
  const german = join(source, 'de/stormbox/messages.json');
  const frenchMessages = JSON.stringify({ compose: { label: 'Pour {name}' } });
  const prepare = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: project, encoding: 'utf8' });

  try {
    mkdirSync(locales, { recursive: true });
    mkdirSync(dirname(french), { recursive: true });
    mkdirSync(dirname(german), { recursive: true });
    writeFileSync(join(locales, 'en.json'), JSON.stringify({
      compose: { label: 'To {name}', cancel: 'Cancel' },
    }));
    writeFileSync(french, frenchMessages, { mode: 0o600 });
    writeFileSync(german, JSON.stringify({ compose: { label: 'Für {name}' } }));

    const first = prepare('--from', source);
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(JSON.parse(readFileSync(join(output, 'fr.json'), 'utf8'))).toEqual(JSON.parse(frenchMessages));
    expect(existsSync(join(output, 'de.json'))).toBe(true);
    expect(existsSync(join(output, 'en.json'))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(output).mode & 0o777).toBe(0o755);
      expect(statSync(join(output, 'fr.json')).mode & 0o777).toBe(0o644);
    }

    const missing = prepare('--from', source, '--locale', 'es');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(join('es', 'stormbox', 'messages.json'));

    const selected = prepare('--from', source, '--locale', 'de');
    expect(selected.stderr).toBe('');
    expect(selected.status).toBe(0);
    expect(existsSync(join(output, 'fr.json'))).toBe(false);
    expect(existsSync(join(output, 'de.json'))).toBe(true);

    const emptySource = join(project, 'empty-l10n');
    mkdirSync(emptySource);
    const englishOnly = prepare('--from', emptySource);
    expect(englishOnly.stderr).toBe('');
    expect(englishOnly.status).toBe(0);
    expect(englishOnly.stdout).toContain('Using bundled English');
    expect(existsSync(output)).toBe(false);

    expect(prepare('--from', source, '--locale', 'de').status).toBe(0);
    expect(existsSync(join(output, 'de.json'))).toBe(true);
    expect(prepare('--clear').status).toBe(0);
    expect(existsSync(output)).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

it('warns about broken translations and imports the usable messages', () => {
  const script = resolve('scripts/prepare-locales.mjs');
  const project = mkdtempSync(join(tmpdir(), 'stormbox-locales-'));
  const locales = join(project, 'src/locales');
  const output = join(locales, 'generated');
  const source = join(project, 'thundermail-l10n');
  function writeCatalog(locale, contents) {
    const file = join(source, locale, 'stormbox', 'messages.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }

  try {
    mkdirSync(locales, { recursive: true });
    writeFileSync(join(locales, 'en.json'), JSON.stringify({
      compose: { label: 'To {name}', cancel: 'Cancel', send: 'Send', close: 'Close', copy: 'Copy' },
    }));
    writeCatalog('fr', JSON.stringify({
      compose: {
        label: 'Pour {recipient}',
        cancel: 'Annuler',
        send: 'Envoyer {}',
        close: 42,
        copy: '<b>Copier</b>',
        renamed: 'Ancien message',
      },
    }));
    writeCatalog('de', JSON.stringify({ compose: { label: 'Für {name}' } }));
    writeCatalog('es', '{');
    writeCatalog('en', JSON.stringify({ compose: { cancel: 'Stop' } }));

    const result = spawnSync(process.execPath, [script, '--from', source], { cwd: project, encoding: 'utf8' });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Prepared Stormbox catalogs: de, fr');
    expect(result.stderr).toContain('compose.label: named parameters must match English (name)');
    expect(result.stderr).toContain('compose.send: Empty placeholder');
    expect(result.stderr).toContain('compose.close: expected a string');
    expect(result.stderr).toContain('compose.copy: use named slots for markup');
    expect(result.stderr).toContain('compose.renamed: unknown message');
    expect(result.stderr).toContain(`Skipping ${join(source, 'es/stormbox/messages.json')}:`);
    expect(result.stderr).toContain('Stormbox uses its bundled English catalog.');
    expect(JSON.parse(readFileSync(join(output, 'fr.json'), 'utf8'))).toEqual({ compose: { cancel: 'Annuler' } });
    expect(JSON.parse(readFileSync(join(output, 'de.json'), 'utf8'))).toEqual({ compose: { label: 'Für {name}' } });
    expect(existsSync(join(output, 'es.json'))).toBe(false);
    expect(existsSync(join(output, 'en.json'))).toBe(false);

    const broken = spawnSync(process.execPath, [script, '--from', source, '--locale', 'es'], {
      cwd: project,
      encoding: 'utf8',
    });
    expect(broken.status).toBe(0);
    expect(broken.stdout).toContain('Using bundled English');
    expect(existsSync(output)).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
