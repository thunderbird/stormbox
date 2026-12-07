import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import compilerDom from '@vue/compiler-dom';
import { parse } from 'vue/compiler-sfc';
import { baseCompile } from '@intlify/message-compiler';

const { NodeTypes } = compilerDom;
const cssFunctions = /^(?:translate[XYZ]?|translate3d|scale[XYZ]?|scale3d|rotate[XYZ]?|rotate3d|skew[XY]?|matrix(?:3d)?|perspective|var|calc|url|rgba?|hsla?|linear-gradient)\(/i;

export function flattenMessages(value, prefix = '', result = Object.create(null)) {
  if (!isCatalogObject(value)) throw new Error(`Invalid catalog object: ${prefix}`);
  for (const [key, message] of Object.entries(value)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof message === 'string') result[fullKey] = message;
    else flattenMessages(message, fullKey, result);
  }
  return result;
}

function messageFormat(message, label) {
  const { ast } = baseCompile(message, { onError(error) { throw new Error(`${label}: ${error.message}`); } });
  const branches = ast.body.cases ?? [ast.body];
  const formNames = branches.map((branch) => {
    const names = new Set();
    for (const item of branch.items) {
      if ('index' in item) throw new Error(`${label}: use named parameters`);
      if (typeof item.key === 'string') names.add(item.key);
      else if ('key' in item) throw new Error(`${label}: use a complete message instead of linking to another key`);
    }
    return names;
  });
  const names = new Set(formNames.flatMap((form) => [...form]));
  return { names, formNames, forms: branches.length };
}

function inspectReference(key, args, plural, messages, filename, used, formats) {
  if (!Object.hasOwn(messages, key)) throw new Error(`${filename}: unknown message ${key}`);
  used.add(key);
  if (!formats.has(key)) formats.set(key, messageFormat(messages[key], key));
  const { names, forms } = formats.get(key);
  if (forms > 1 && !plural) throw new Error(`${filename}: pass a plural count for ${key}`);
  if (!args) return;
  for (const name of names) {
    if (plural && (name === 'count' || name === 'n')) continue;
    if (!args.has(name)) throw new Error(`${filename}: missing parameter ${name} for ${key}`);
  }
}

function candidates(node, bindings, seen = new Set()) {
  if (!node || seen.has(node)) return [];
  const next = new Set(seen).add(node);
  const resolve = (value) => candidates(value, bindings, next);
  if (ts.isIdentifier(node) && bindings.has(node.text)) return resolve(bindings.get(node.text));
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return resolve(node.expression);
  }
  if (ts.isConditionalExpression(node)) return [...resolve(node.whenTrue), ...resolve(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return [...resolve(node.left), ...resolve(node.right)];
  }
  if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
    const property = ts.isPropertyAccessExpression(node) ? node.name.text
      : (ts.isStringLiteralLike(node.argumentExpression) || ts.isNumericLiteral(node.argumentExpression)
        ? node.argumentExpression.text : undefined);
    return resolve(node.expression).flatMap((value) => {
      if (ts.isArrayLiteralExpression(value)) {
        return property === undefined ? value.elements.flatMap(resolve) : resolve(value.elements[Number(property)]);
      }
      if (ts.isObjectLiteralExpression(value)) {
        return value.properties
          .filter((entry) => ts.isPropertyAssignment(entry) && (property === undefined || propertyName(entry.name) === property))
          .flatMap((entry) => resolve(entry.initializer));
      }
      return [];
    });
  }
  return [node];
}

function propertyName(node) {
  return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
}

function addBindings(tree, bindings) {
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) bindings.set(declaration.name.text, declaration.initializer);
    }
  }
}

function validateTree(tree, messages, filename, bindings, used, formats) {
  function visit(node, scope) {
    if (ts.isBlock(node)) {
      scope = new Map(scope);
      addBindings(node, scope);
    }
    if (ts.isStringLiteralLike(node) && Object.hasOwn(messages, node.text)) used.add(node.text);
    if (ts.isPropertyAssignment(node) && ['messageKey', 'descriptionKey'].includes(propertyName(node.name))) {
      for (const key of candidates(node.initializer, scope).filter(ts.isStringLiteralLike)) {
        inspectReference(key.text, null, true, messages, filename, used, formats);
      }
    }
    const called = ts.isCallExpression(node) || ts.isNewExpression(node);
    if (called && ['t', '$t', 'sourceText', 'LocalizedError'].includes(node.expression.getText(tree))) {
      const [key, params, count] = node.arguments ?? [];
      const args = !params ? new Set()
        : (ts.isObjectLiteralExpression(params) && !params.properties.some(ts.isSpreadAssignment)
          ? new Set(params.properties.map((item) => propertyName(item.name))) : null);
      for (const literal of candidates(key, scope).filter(ts.isStringLiteralLike)) {
        inspectReference(literal.text, args, Boolean(count), messages, filename, used, formats);
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  }
  visit(tree, bindings);
}

function scriptTree(filename, code) {
  return ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

export function validateSourceText(code, messages, filename = 'source') {
  if (filename.endsWith('.vue')) return checkVue(code, messages, filename, new Set(), new Map());
  const tree = scriptTree(filename, code);
  const bindings = new Map();
  addBindings(tree, bindings);
  validateTree(tree, messages, filename, bindings, new Set(), new Map());
}

function checkVue(source, messages, filename, used, formats) {
  const { descriptor } = parse(source);
  const bindings = new Map();
  const scripts = [descriptor.script, descriptor.scriptSetup].filter(Boolean)
    .map((script) => scriptTree(filename, script.content));
  for (const tree of scripts) addBindings(tree, bindings);
  for (const tree of scripts) validateTree(tree, messages, filename, bindings, used, formats);
  const checkExpression = (expression) => {
    if (expression) validateTree(scriptTree(filename, expression), messages, filename, bindings, used, formats);
  };
  function walkTemplate(node) {
    if (node.type === NodeTypes.INTERPOLATION) checkExpression(node.content.content);
    if (node.type === NodeTypes.ELEMENT) {
      for (const prop of node.props) {
        if (prop.type === NodeTypes.DIRECTIVE) checkExpression(prop.exp?.content);
      }
      if (node.tag === 'LocalizedText' || node.tag === 'i18n-t') {
        const key = node.props.find((prop) => prop.type === NodeTypes.ATTRIBUTE && prop.name === 'keypath')?.value?.content;
        const boundKey = node.props.find((prop) => prop.name === 'bind' && prop.arg?.content === 'keypath')?.exp?.content;
        const plural = node.props.some((prop) => prop.name === 'bind' && prop.arg?.content === 'plural');
        const slots = new Set(node.children.flatMap((child) => (child.props ?? [])
          .filter((prop) => prop.name === 'slot' && prop.arg?.isStatic)
          .map((prop) => prop.arg.content)));
        if (key) inspectReference(key, slots, plural, messages, filename, used, formats);
        if (boundKey) {
          const expression = scriptTree(filename, `(${boundKey})`).statements[0]?.expression;
          for (const literal of candidates(expression, bindings).filter(ts.isStringLiteralLike)) {
            inspectReference(literal.text, slots, plural, messages, filename, used, formats);
          }
        }
      }
    }
    for (const child of node.children ?? []) walkTemplate(child);
  }
  if (descriptor.template?.ast) walkTemplate(descriptor.template.ast);
}

export function validateReferences(directory = path.resolve('src'), catalog = path.join(directory, 'locales/en.json')) {
  const messages = flattenMessages(JSON.parse(fs.readFileSync(catalog, 'utf8')));
  const used = new Set();
  const formats = new Map();
  function walk(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const filename = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(filename);
      else if (/\.(?:vue|ts|js)$/.test(entry.name)) {
        const source = fs.readFileSync(filename, 'utf8');
        if (entry.name.endsWith('.vue')) checkVue(source, messages, filename, used, formats);
        else {
          const tree = scriptTree(filename, source);
          const bindings = new Map();
          addBindings(tree, bindings);
          validateTree(tree, messages, filename, bindings, used, formats);
        }
      }
    }
  }
  walk(directory);
  return Object.keys(messages).filter((key) => !used.has(key));
}

function validateMessage(message, label, expected, locale, pluralCategories) {
  if (!expected) throw new Error(`${label}: unknown message`);
  if (typeof message !== 'string') throw new Error(`${label}: expected a string`);
  if (!message.trim()) throw new Error(`${label}: empty message`);
  if (/<\/?[a-z][^>]*>/i.test(message)) throw new Error(`${label}: use named slots for markup`);
  if (cssFunctions.test(message)) throw new Error(`${label}: keep CSS in the application code`);
  const actual = messageFormat(message, label);
  const plural = expected.forms > 1;
  if (actual.forms !== (plural ? pluralCategories.length : 1) && !(locale === 'en' && plural && actual.forms === 3)) {
    throw new Error(`${label}: expected ${plural ? pluralCategories.length : 1} message forms`);
  }
  const optional = plural ? new Set(['count', 'n']) : new Set();
  if ([...actual.names].some((name) => !expected.names.has(name) && !optional.has(name))
      || [...expected.names].some((name) => !actual.names.has(name) && !optional.has(name))) {
    throw new Error(`${label}: named parameters must match English (${[...expected.names].join(', ')})`);
  }
  for (const name of optional) {
    if (expected.formNames.at(-1).has(name) && !actual.formNames.at(-1).has(name)) {
      throw new Error(`${label}: the other form needs parameter ${name}`);
    }
  }
  for (const name of expected.names) {
    if (optional.has(name) || !expected.formNames.every((form) => form.has(name))) continue;
    if (!actual.formNames.every((form) => form.has(name))) {
      throw new Error(`${label}: every form needs parameter ${name}`);
    }
  }
}

function isCatalogObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createCatalogValidator(sourceCatalog) {
  const source = JSON.parse(fs.readFileSync(sourceCatalog, 'utf8'));
  const formats = new Map(Object.entries(flattenMessages(source))
    .map(([key, value]) => [key, messageFormat(value, `en.json:${key}`)]));

  return function validateCatalog(file, locale, warn) {
    const label = warn ? file : path.basename(file);
    function report(error) {
      if (!warn) throw error;
      warn(error.message);
    }

    let catalog;
    let pluralCategories;
    try {
      if (Intl.getCanonicalLocales(locale)[0] !== locale) throw new Error(`use a canonical BCP 47 locale: ${locale}`);
      ({ pluralCategories } = new Intl.PluralRules(locale).resolvedOptions());
      catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isCatalogObject(catalog)) throw new Error('expected a catalog object');
    } catch (error) {
      report(new Error(`${label}: ${error.message}`));
      return { messages: {}, count: 0 };
    }

    let count = 0;
    function validateEntries(entries, sourceEntries, prefix) {
      const messages = Object.create(null);
      for (const [name, message] of Object.entries(entries)) {
        const key = prefix ? `${prefix}.${name}` : name;
        const sourceValue = Object.hasOwn(sourceEntries, name) ? sourceEntries[name] : undefined;
        if (isCatalogObject(sourceValue) && isCatalogObject(message)) {
          const group = validateEntries(message, sourceValue, key);
          if (Object.keys(group).length) messages[name] = group;
          continue;
        }
        try {
          if (isCatalogObject(sourceValue)) throw new Error(`${label}:${key}: expected a message group`);
          const expected = typeof sourceValue === 'string' ? formats.get(key) : undefined;
          validateMessage(message, `${label}:${key}`, expected, locale, pluralCategories);
          messages[name] = message;
          count += 1;
        } catch (error) {
          report(error);
        }
      }
      return messages;
    }

    const messages = validateEntries(catalog, source, '');
    return { messages, count };
  };
}

export function validateCatalogs(directory = path.resolve('src/locales'), sourceCatalog = path.join(directory, 'en.json')) {
  const files = fs.readdirSync(directory).filter((name) => name.endsWith('.json'));
  const validateCatalog = createCatalogValidator(sourceCatalog);
  let count = 0;
  for (const file of files) {
    count += validateCatalog(path.join(directory, file), file.slice(0, -5)).count;
  }
  return { locales: files.length, messages: count };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = validateCatalogs();
  const unused = validateReferences();
  if (unused.length > 0) throw new Error(`Unused messages:\n${unused.join('\n')}`);
  console.log(`Validated ${result.messages} messages in ${result.locales} catalogs.`);
}
