# Fact sheet: add sub(a, b) to src/add.mjs

- src/add.mjs:1-3: `export function add(a, b)` returns `a + b`; the module is ESM (`.mjs`), no dependencies.
- test/add.test.mjs:1-3: tests import `test` from `node:test`, `assert` from `node:assert/strict`, and the module by relative path.
- test/add.test.mjs:5-7: one `test()` per behaviour, named for it, with `assert.equal`.
- The test command is `node --test` (merge.json `unit_test`); it finds `test/*.test.mjs`.
