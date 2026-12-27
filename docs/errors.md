# Common load errors, and what to do

### Cannot find module '…/build/Release/x.node', right after `npm ci`

The package makes this file with an install script, and the script did not run. npm 12 runs install scripts only when you
approve them. `--ignore-scripts` has the same effect on every version.

`npm approve-scripts <package>`, then install again. Older npm versions don't have that command: use
`npm rebuild <package>`. An install script runs code on your machine, so approve only a
package you trust.

### Cannot find module 'x', but your app never uses x

A package uses `x` without listing it. That works only while another package happens to bring `x` along. Install `x`
yourself for now, and report it: `npx willboot --issue` writes the text.

### Works on the laptop, fails in production

Often `x` is in `devDependencies`, which `npm ci --omit=dev` leaves out. Move it to `dependencies`.

### invalid ELF header, not a valid Win32 application, incompatible architecture

`node_modules` was copied from another system. Install on the machine that runs the app, and add `node_modules` to
`.dockerignore`.

### ERR_PACKAGE_PATH_NOT_EXPORTED

The package has a list of public paths, and this one isn't on it, often since an update. Import a public path, or pin the
last version that worked.

### ERR_REQUIRE_ESM and ERR_REQUIRE_ASYNC_MODULE

`require()` can load an ES module from Node 22.12 on, unless that module has an `await` at its top level. Use `import()`,
or a newer Node for the first error.
