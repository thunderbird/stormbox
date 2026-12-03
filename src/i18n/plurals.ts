const categoryOrder = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;

export function pluralRule(locale: string) {
  const rules = new Intl.PluralRules(locale);
  const supported = rules.resolvedOptions().pluralCategories;
  const categories = categoryOrder.filter((category) => supported.includes(category));
  return (count: number, choices: number): number => {
    const category = rules.select(count);
    if (choices === 1) return 0;
    if (locale === 'en' && choices === 3) return count === 0 ? 0 : category === 'one' ? 1 : 2;
    return categories.indexOf(category);
  };
}
