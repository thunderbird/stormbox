import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateCatalogs, validateReferences, validateSourceText } from '../../../scripts/check-locales.mjs';

describe('translation catalogs', () => {
  it('compile, preserve parameters, and contain no HTML', () => {
    expect(validateCatalogs().messages).toBeGreaterThan(1000);
    expect(validateReferences()).toEqual([]);
  });
  it('rejects missing message keys and interpolation parameters', () => {
    const messages = { 'example.named': 'Hello {name}', 'example.plural': '{count} item | {count} items' };
    expect(() => validateSourceText("t('example.missing')", messages)).toThrow('unknown message');
    expect(() => validateSourceText("t('example.named')", messages)).toThrow('missing parameter name');
    expect(() => validateSourceText("t('example.named', { name: value })", messages)).not.toThrow();
    expect(() => validateSourceText("t('example.plural', {}, count)", messages)).not.toThrow();
    expect(() => validateSourceText("t('example.plural', { count: 2 })", messages)).toThrow('pass a plural count');
  });

  it('checks keys stored in translation maps and error descriptions', () => {
    const messages = { 'example.label': 'Label' };
    expect(() => validateSourceText(`
      function label(kind) {
        const keys = { known: 'example.label', unknown: 'example.missing' };
        return t(keys[kind]);
      }
    `, messages)).toThrow('unknown message example.missing');
    expect(() => validateSourceText("const error = { descriptionKey: 'example.missing' };", messages))
      .toThrow('unknown message example.missing');
  });

  it('requires shared parameters in every translated plural form', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stormbox-catalogs-'));
    try {
      writeFileSync(join(directory, 'en.json'), JSON.stringify({
        inbox: '{name} has one message | {name} has {count} messages',
      }));
      writeFileSync(join(directory, 'de.json'), JSON.stringify({
        inbox: 'Eine Nachricht für {name} | {count} Nachrichten',
      }));
      expect(() => validateCatalogs(directory)).toThrow('every form needs parameter name');
      writeFileSync(join(directory, 'de.json'), JSON.stringify({
        inbox: 'Eine Nachricht für {name} | Nachrichten für {name}',
      }));
      expect(() => validateCatalogs(directory)).toThrow('the other form needs parameter count');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('checks slots for bound component message keys', () => {
    const messages = { 'example.link': 'See {link}' };
    expect(() => validateSourceText(
      `<template><LocalizedText :keypath="'example.link'" /></template>`,
      messages, 'Link.vue',
    )).toThrow('missing parameter link');
    expect(() => validateSourceText(
      `<template><LocalizedText :keypath="'example.missing'" /></template>`,
      messages, 'Link.vue',
    )).toThrow('unknown message example.missing');
    expect(() => validateSourceText(
      `<template><LocalizedText :keypath="'example.plural'" :plural="count">
          <template #link>Details</template>
        </LocalizedText></template>`,
      { 'example.plural': 'One result at {link} | {count} results at {link}' }, 'Results.vue',
    )).not.toThrow();
  });

  it('checks quoted template attributes and both Vue script blocks', () => {
    const messages = { 'example.label': 'Label' };
    expect(() => validateSourceText(
      `<template><button :title='t("example.missing")' /></template>`,
      messages, 'Button.vue',
    )).toThrow('unknown message example.missing');

    expect(() => validateSourceText(
      `<script lang="ts">const label = t('example.missing');</script>
       <script setup lang="ts">const title = t('example.label');</script>
       <template><div>{{ title }}</div></template>`,
      messages, 'Label.vue',
    )).toThrow('unknown message example.missing');
  });
});
