# Changes

## 0.2.0

**A build that was green can turn red.** 0.1.0 checked that every file exists. 0.2.0 also checks that Node accepts it, so
it finds crashes that 0.1.0 called "Ready". To accept what is there today: `npx willboot server.js --baseline`.

New failures it finds:

- `import { x }` from an ES module or JSON file that has no export `x`
- Files that Node can't run, such as `.css`, `.svg` and `.jsx` made for a bundler
- JSON imported without `with { type: "json" }`, and JSON that is not valid
- TypeScript files inside `node_modules`
- `import` or `export` in a file that Node reads as CommonJS
- `require`, `module`, `exports`, `__dirname` or `__filename` in an ES module
- `require()` of an ES module that uses `await using`
- Imports in default values, such as `const { a = require("x") } = y`

A file that the parser refuses is now shown as advice. Before, it was only listed with `--verbose`.

Other changes:

- Without a file name, a simple start script such as `node --import ./trace.js server.js` is used when `main` is missing or
  points to nothing
- Names that the package `module-alias` handles are "unknown" and no longer a false `BOOT`
- Reading files is faster
- The command reads only the environment variables it needs, instead of passing all of them along
- For users of `@willboot/core`: new error codes, import kinds and causes. The report format is still `"schema": 1`

## 0.1.0

First version.
