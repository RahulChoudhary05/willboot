# @willboot/core

The engine of [willboot](https://www.npmjs.com/package/willboot). It checks whether an installed Node.js app can load
everything it needs, without running any of its code.

```js
import { check } from '@willboot/core';

const report = await check({ cwd: process.cwd(), entries: ['server.js'], target: { os: 'linux', cpu: 'x64', libc: 'musl' } });
if (!report.ready) console.log(report.findings);
```

| Function | |
|---|---|
| `check(options)` | The full report |
| `inspect(options)` | The report, plus `why(packageName)` |
| `compare(before, after)` | New, fixed and unchanged findings |
| `resolve(text, fromFile, target?, mode?)` | What Node would load for one import |
| `readImports(file, target?)` | The imports of one file |

Two things to know when you use it in a server or an editor:

- The work is synchronous, so run it in a worker. `onFile` tells you which file is being read, and `skipFiles` leaves
  files out. The command line uses both to stop a file that takes too long.
- Texts in a report come from the packages. Escape them before you print them.

MIT © Rahul Choudhary
