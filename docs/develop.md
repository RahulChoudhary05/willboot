# Working on willboot

Needs Node 22.18 or newer.

| Command | |
|---|---|
| `npm ci --ignore-scripts` | Install |
| `npm run check` | Types, build and all tests |
| `npm run testset` | The [test set](../testset/README.md) of broken apps |
| `npm run compare -- <project>...` | Same questions to willboot and to real Node |
| `node scripts/compare-boot.mjs <project>...` | Loads installed packages in a locked-down Node, and compares |
| `node scripts/compare-loaders.mjs <bindings> <node-gyp-build>` | Compares the loader rules with the real packages |
| `npm run mutate` | Breaks the engine on purpose. The tests must notice |

A new check starts as `ADVICE`. It may fail builds only after it has been compared with the real thing.

`README.md` and `packages/cli/README.md` are the same text, for GitHub and for npm. Change one and copy it to the other. A
test compares them.
