// DOMPurify reads nodeName through Node.prototype. Expose Happy DOM's concrete
// getters at that entry point for component suites that need its DOM APIs.
const prototype = Node.prototype;
const original = Object.getOwnPropertyDescriptor(prototype, 'nodeName')!;
Object.defineProperty(prototype, 'nodeName', {
  ...original,
  get(this: Node) {
    for (let current = Object.getPrototypeOf(this); current && current !== prototype;
      current = Object.getPrototypeOf(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, 'nodeName');
      if (descriptor?.get) return descriptor.get.call(this);
    }
    return original.get!.call(this);
  },
});
