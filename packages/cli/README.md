# willboot

**It installed. Will it boot?**

`npm install` can finish without an error and your Node.js app can still crash with `Cannot find module`. willboot finds
those crashes before your users do. It reads your files, and never runs them.

```sh
npx willboot server.js
```

Use your own start file in place of `server.js`: the file you start with `node`.

> **Early test version.** It works and is tested, but it hasn't been tried on many apps by other people yet.
> [What was measured, and what wasn't](https://github.com/RahulChoudhary05/willboot/blob/main/docs/limits.md)

## What you see

**When everything is there:**

```
✓ Ready: everything reachable from server.js can be loaded
  2 files, 1 optional feature off, for win32-x64, Node 24.16.0
```

**When something is missing:**

```
✗ BOOT   pretty-logs cannot find "tiny-colors"
         server.js:1 → pretty-logs/index.js:1 → tiny-colors  (missing)
  Why    pretty-logs uses tiny-colors but never declares it
  Fix    npm install tiny-colors
         Add it yourself for now, and tell the pretty-logs maintainers

  Not ready: 1 failure
  Checked 2 files from server.js for win32-x64, Node 24.16.0
```

How to read it:

- **First line:** what goes wrong.
- **Second line:** the way from your code to the missing file, with line numbers.
- **Why:** the reason. It starts with "Likely" when willboot can't be certain.
- **Fix:** what to do about it.

## Why not just start the app?

Because some crashes wait. This app starts, and `/` works. The first visitor to `/order` crashes it:

```js
http.createServer((req, res) => {
  if (req.url === '/order') require('./routes/order')(req, res);  // this loads a package with a missing file
  else res.end('ok');
}).listen(3000);
```

willboot follows that import too, and calls it `PATH`: the app starts, then crashes when it gets there.

## What it finds

- A package that uses another package without declaring it
- A file that an install script should have made, when the script didn't run
- A package in `devDependencies` that production needs
- Native files made for another system, such as a Windows file in a Linux image
- A path that a package no longer exports
- Your own files that are missing, for example after a Docker `COPY`
- `import { x }` when the file no longer exports `x`
- Files that exist but that Node refuses: a `.css` import made for a bundler, JSON without `with { type: "json" }`, broken
  JSON, TypeScript inside a package, or `require` in an ES module

## What the results mean

| Result | Meaning | Fails the build? |
|---|---|---|
| `BOOT` | The app crashes when it starts | **Yes** |
| `PATH` | The app starts, then crashes when it gets to this code | **Yes** |
| `ADVICE` | Something is missing, but perhaps you never use it | No |
| Optional feature | Something is missing, and the code handles that | No |
| Unknown | The name is worked out while running, so willboot can't tell | No |

Add `--verbose` to list the last three.

Exit codes: `0` no failure, `1` at least one failure, `2` willboot could not do its job.

## Use it in your project

You need Node 22.12 or newer.

**On your computer.** Run `npx willboot server.js`, or install it with `npm install --save-dev willboot`. Without a file
name, it uses `main` and `bin` from your `package.json`, or a simple start script such as `node server.js`.

Do you start with `node --import ./tracing.js server.js`? Name both files: `npx willboot ./tracing.js server.js`.

**In GitHub Actions.** Put it after the install and the build:

```yaml
- run: npm ci
- run: npm run build --if-present
- run: npx --yes willboot dist/server.js --format github
```

**In Docker.** Run it inside the image, because that is where the real files are:

```dockerfile
RUN npx --yes willboot server.js
```

The [Docker guide](https://github.com/RahulChoudhary05/willboot/blob/main/docs/docker.md) has a full example.

**In a project that already has findings.** Accept them once, then fail only on new ones:

```sh
npx willboot server.js --baseline
npx willboot server.js --diff willboot-baseline.json
```

## Common tasks

| I want to | Command |
|---|---|
| Check for Alpine Linux | `npx willboot server.js --target linux-x64-musl` |
| Check for another Node version | `npx willboot server.js --node 22` |
| See how my app reaches a package | `npx willboot server.js --why some-package` |
| Report the problem to a package's maintainer | `npx willboot server.js --issue` |
| Read the result in a script | `npx willboot server.js --format json` |
| See findings without failing | `npx willboot server.js --warn-only` |
| Fail on advice too | `npx willboot server.js --strict` |

`npx willboot --help` lists every option.

## Settings

You don't need any. To save your choices, add a `willboot.config.json`:

```json
{
  "entries": ["dist/server.js"],
  "target": "linux-x64-musl",
  "ignore": [
    { "package": "some-lib", "import": "optional-thing", "reason": "We never call this", "until": "2027-06-30" }
  ]
}
```

Every ignored finding needs a reason. After the `until` date, it comes back. You can also set `node`, `conditions` and
`failOn`.

## Is it safe to run?

- It never runs your code or the code of your packages.
- It never goes online and sends nothing anywhere. Only `npx` goes online, to download willboot.
- It uses no AI.
- It starts one other program, `git`, and only for `--diff <branch>`. It reads four environment variables: `PATH` (to find
  git), `CI`, `NO_COLOR` and `TERM`.
- It writes a cache in `node_modules/.cache/willboot`, and a baseline file if you ask for one. `--no-cache` turns the
  cache off.

## What it can't tell you

- **It is not a test.** "Ready" means that the files can be found and loaded, not that your app works.
- **It is not a security scanner.** A harmful package can load perfectly.
- **It can't follow names that are worked out while running**, such as `require('./lang/' + code)`.
- TypeScript start files, Yarn Plug'n'Play, Bun and Deno are not supported. With TypeScript, check the built JavaScript.

## Help

- [Common load errors, and what to do](https://github.com/RahulChoudhary05/willboot/blob/main/docs/errors.md)
- [Limits and measurements](https://github.com/RahulChoudhary05/willboot/blob/main/docs/limits.md)
- [Use the engine in your own tool](https://www.npmjs.com/package/@willboot/core)
- [Work on willboot](https://github.com/RahulChoudhary05/willboot/blob/main/docs/develop.md)
- Wrong result? [Open an issue](https://github.com/RahulChoudhary05/willboot/issues) with the output of
  `npx willboot server.js --verbose`. Remove private names first.

MIT © Rahul Choudhary
