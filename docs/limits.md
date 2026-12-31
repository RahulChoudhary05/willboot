# Limits, and what was measured

## What willboot can't see

- **Names worked out while running**, such as `require('./lang/' + code)`. They are listed as unknown.
- **Whether a native file works.** Its header is read (system, processor, C library), but the file is never loaded.
- **Some missing names.** `import { x } from 'y'` is checked when `y` is an ES module or JSON. It is not checked when `y` is
  CommonJS or a Node built-in, or passes on names from one with `export *`.
- **Loader hooks given on the command line**, such as `node --import tsx`. A hook that your code sets itself is noticed: then
  findings about file types become advice.
- **Whether unreadable code is really wrong.** A file that the parser refuses is shown as advice, because the syntax could
  also be newer than willboot.
- **Anything outside imports**: missing environment variables, databases, bugs.
- **Whether late code really runs.** `PATH` means that the app can get there, not that it will today.
- **Security.** willboot doesn't say whether a package is safe.
- Imports from preload files (`node --import`), TypeScript files, Yarn Plug'n'Play, Bun and Deno. Files over 5 MB are
  listed as unread.
- For another Node version, built-in modules and loading rules are known up to the versions in `packages/core/src/target.ts`.

`ADVICE` can be a real crash. If a package loads something late that it never declared, willboot can't know whether you use
that part, so it tells you and lets the build pass. Use `--strict` if you prefer to stop.

## What was measured

For version 0.1.0, on 27 December 2026, on one Windows 11 laptop with Node 24.16.0, using packages that were already installed on it:

| Question | Result |
|---|---|
| Same answer as Node for real imports, from 126 projects | 24,945 of 24,945. Node could not find 840 of them |
| Packages loaded in real Node, compared with the `BOOT` verdict | 791. No false alarm, no missed failure, and one real failure found by both. 26 stopped for other reasons, such as needing a browser or a native file, which the test blocks |
| Rules for `bindings` and `node-gyp-build`, compared with the real packages on random folders | 1,500 of 1,500 |
| About 1,000 files | 4 to 9 seconds the first time, 0.3 seconds after that |

For the checks that are new in 0.2.0, on 31 December 2026, on the same laptop:

| Question | Result |
|---|---|
| Main files of 2,466 installed packages, with everything they load | No finding from the new checks, so no false alarm. It also means that no real failure was in there |
| 52 small made-up apps for the new checks, each also started in real Node | Same answer for all of them |
| Reading and checking 1,128 files without a cache | 2.7 seconds, was 4.2 |

Almost everything in that sample was healthy, so it says a lot about false alarms and little about how many real failures
are found. The projects belong to one person, so they are not independent either.

## Not measured yet

- 50 apps by other people, and 20 known failures from public issues
- npm 12 and Docker
- Real projects on Linux and macOS, or on other Node versions. Only the test suite runs there
