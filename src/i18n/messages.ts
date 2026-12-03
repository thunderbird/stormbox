import english from '../locales/en.json' with { type: 'json' };

export type MessageParams = Record<string, unknown>;

function namedParams(value: unknown): MessageParams {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as MessageParams : {};
}

type Translator = (key: string, params: MessageParams, count?: number) => string;
let translate: Translator | undefined;

/** The UI installs Vue I18n; workers keep stable English diagnostics. */
export function installTranslator(translator: Translator): void {
  translate = translator;
}

/** English-only diagnostic fallback, without a Vue dependency in workers. */
export function sourceText(key: string, params: MessageParams = {}, count?: number): string {
  params = namedParams(params);
  let value: unknown = english;
  for (const segment of key.split('.')) {
    value = value && typeof value === 'object' && Object.hasOwn(value, segment)
      ? (value as Record<string, unknown>)[segment] : undefined;
  }
  if (typeof value !== 'string') return key;
  const branches = value.split(/\s+\|\s+/);
  const n = count ?? Number(params.count ?? params.n);
  const message = branches.length === 1 ? value
    : branches[branches.length === 2 ? (n === 1 ? 0 : 1) : (n === 0 ? 0 : n === 1 ? 1 : 2)];
  return message.replace(/\{'([^']*)'\}|\{(\w+)\}/g, (match, literal, name) =>
    literal ?? String(Object.hasOwn(params, name) ? params[name] : (name === 'count' || name === 'n' ? n : match)));
}

export function t(key: string, params: MessageParams = {}, count?: number): string {
  return translate ? translate(key, params, count) : sourceText(key, params, count);
}

export class LocalizedError extends Error {
  readonly messageKey: string;
  readonly messageParams: MessageParams;

  constructor(key: string, params: MessageParams = {}, options?: ErrorOptions) {
    super(sourceText(key, params), options);
    this.messageKey = key;
    this.messageParams = params;
    Object.defineProperty(this, 'message', { get: () => t(key, params), configurable: true });
  }
}

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'messageKey' in error
    && typeof error.messageKey === 'string') {
    const message = t(error.messageKey, namedParams('messageParams' in error ? error.messageParams : null));
    if (message !== error.messageKey) return message;
    if ('message' in error && typeof error.message === 'string') return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function errorDescription(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  if ('descriptionKey' in error && typeof error.descriptionKey === 'string') {
    const description = t(error.descriptionKey, namedParams('descriptionParams' in error ? error.descriptionParams : null));
    if (description !== error.descriptionKey) return description;
  }
  if ('description' in error && typeof error.description === 'string') return error.description;
  return null;
}
