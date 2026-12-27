# willboot

**It installed. Will it boot?** willboot finds packages that installed without an error but will crash your Node.js app.

```sh
npx willboot server.js
```

```
✗ PATH   nativedb crashes when this code runs
         server.js:1 → nativedb/index.js:1 → ./build/addon.js  (missing)
  Why    Likely: nativedb has an install script, and the file it needs isn't there
  Fix    npm approve-scripts nativedb
         Then reinstall. If your npm doesn't know this command, use: npm rebuild nativedb. An install script
         runs code on your machine, so approve only a package you trust.

  Not ready: 1 failure
```

It starts at your start file and follows every import through `node_modules`, using Node's own rules for the system that
will run your app. It reads files. It never runs them, never goes online, and uses no AI.

## When does it fail?

Only when three things are all true: the file is **missing**, your app **reaches** it, and somebody **promised** that it
would be there. Everything else is information.

| Result | Meaning | Fails the build |
|---|---|---|
| `BOOT` | The app crashes when it starts | Yes |
| `PATH` | The app starts, then crashes when it gets to this code | Yes |
| `ADVICE` | Missing, but perhaps you never use it | No (`--strict`: yes) |
| Optional feature | Missing, and the code handles that | No |
| Unknown | The name is worked out while running, so willboot can't tell | No |

Exit codes: `0` no failure, `1` at least one failure, `2` willboot could not do its job.

## In CI

Run it after the install and the build:

```yaml
- run: npm ci
- run: npm run build --if-present
- run: npx willboot dist/server.js --format github
```

To start with a project that already has findings, accept them once with `npx willboot --baseline`, commit
`willboot-baseline.json`, and then use `--diff willboot-baseline.json` to fail only on new ones.

In Docker, run it inside the image, where the right files are. See the
[Docker guide](https://github.com/RahulChoudhary05/willboot/blob/main/docs/docker.md).

## Options

| Option | |
|---|---|
| `[entry...]` | Start files. Default: `bin` and `main` from package.json |
| `--target linux-x64-musl` | Check for another system |
| `--node 24` | Check for another Node version |
| `-C`, `--conditions <name>` | Extra condition, as in `node --conditions` |
| `--format text\|json\|github` | Output format |
| `--baseline`, `--diff <file or branch>` | Accept what is there, then fail only on new findings |
| `--why <package>` | How does my app reach this package? |
| `--issue` | A report to paste into an issue for a maintainer |
| `--strict`, `--warn-only` | Advice fails too, or nothing fails |
| `--quiet`, `--verbose` | Less or more |
| `--config <file>` | Default: `willboot.config.json` |
| `--no-cache`, `--no-color` | |

`willboot.config.json` can set `entries`, `target`, `node`, `conditions`, `failOn` and `ignore`:

```json
{
  "entries": ["dist/server.js"],
  "ignore": [{ "package": "some-lib", "import": "optional-thing", "reason": "We never call this", "until": "2027-06-30" }]
}
```

## What it can't tell you

- **Not a security scanner.** A malicious package can load perfectly. Use a security tool for that.
- **Not a test.** "Ready" means that the files can be found and loaded, not that your app works. A native file is
  reported as present, never as working.
- Imports with a name that is worked out while running are listed as unknown.
- TypeScript start files, Yarn Plug'n'Play, Bun and Deno are not supported.

More in [Limits](https://github.com/RahulChoudhary05/willboot/blob/main/docs/limits.md). Needs Node 22.12 or newer.

MIT © Rahul Choudhary
