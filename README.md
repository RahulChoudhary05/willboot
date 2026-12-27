# willboot

**It installed. Will it boot?** A command that finds packages which installed without an error but will crash your
Node.js app. It reads files and never runs them.

> **Status: 0.1.0, an early test version.** The engine and the command line work and are tested. The trial on independent apps
> has not been done. See [what was measured](docs/limits.md).

- [How to use it](packages/cli/README.md)
- [The engine, for use in other tools](packages/core/README.md)
- [Docker](docs/docker.md) · [Common errors](docs/errors.md) · [Limits](docs/limits.md)

## Working on willboot

Needs Node 22.18 or newer.

| Command | |
|---|---|
| `npm ci --ignore-scripts` | Install |
| `npm run check` | Types, build and all tests |
| `npm run testset` | The [test set](testset/README.md) of broken apps |
| `npm run compare -- <project>...` | Same questions to willboot and to real Node |
| `node scripts/compare-boot.mjs <project>...` | Loads installed packages in a locked-down Node, and compares |
| `node scripts/compare-loaders.mjs <bindings> <node-gyp-build>` | Compares the loader rules with the real packages |
| `npm run mutate` | Breaks the engine on purpose. The tests must notice |

A new check starts as `ADVICE`. It may fail builds only after it has been compared with the real thing.

MIT © Rahul Choudhary
