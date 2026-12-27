# The test set

Each folder is one app that installs without an error and then fails to load.

| File | Meaning |
|---|---|
| `package.json`, `package-lock.json` | Exact versions, for cases that use packages from npm |
| `packages/` | Only for made-up cases: becomes `node_modules` |
| `server.js` or `entry.mjs` | The smallest file that fails |
| `expected.json` | The start file, and the finding that willboot must report |
| `NOTES.md` | Where the case comes from, its cause, and the date it was checked |

`node testset/run.mjs` copies the made-up cases to a temporary folder, asks willboot, and starts the app in real Node to
confirm that it fails. Cases with a lockfile are skipped: install those in a container without secrets.

There is one case so far, and it is made up. The real public cases listed in the blueprint still have to be added.

Rules: name the cause, not the person. If a version is removed from npm, mark the case instead of copying the package.
