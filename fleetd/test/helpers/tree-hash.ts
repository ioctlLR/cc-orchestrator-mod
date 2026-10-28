// EsaBackendDeps.treeHash (7b, G328/G329: required) for rigs that do not test the loop detector. Not a test file.
// A fresh hash per call: every write, edit and bash result reads as a change of the tree, so a rig's repeated
// calls never trip 7b's sequence rule by accident (repeated reads still can: the rule is the rule).
// Spread it into the deps (`...treeHashStub()`), so the object literal type-checks before and after 7b lands.

import type { TreeHashFn } from '../../src/watch/loops.ts';

export function treeHashStub(): { treeHash: TreeHashFn } {
  let n = 0;
  return { treeHash: async () => `stub-tree-${++n}` };
}
