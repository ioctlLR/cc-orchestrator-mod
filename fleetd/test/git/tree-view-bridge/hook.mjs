// Resolve hook for test/git/tree-view.test.ts (7a): when step 1's test/policy/citations.test.ts imports
// `../helpers/tree-view.ts`, it gets ./fs-shaped.ts instead, which answers every TreeView call from the
// git-backed view (src/git/tree-view.ts). Only that one import of that one file is redirected; the case
// table itself runs unchanged. Registered by the test with module.register(..., { data: { adapter } }).

let adapter;

export function initialize(data) {
  adapter = data?.adapter;
}

export async function resolve(specifier, context, next) {
  if (adapter !== undefined && specifier === '../helpers/tree-view.ts'
    && typeof context.parentURL === 'string' && context.parentURL.endsWith('/test/policy/citations.test.ts')) {
    return next(adapter, context);   // through tsx's resolve, so its load takes the .ts
  }
  return next(specifier, context);
}
