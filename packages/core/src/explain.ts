import path from 'node:path';
import type { Disk, Package } from './disk.ts';
import { has, inNodeModules, packageName } from './disk.ts';
import type { Graded } from './graph.ts';
import { describeNative, platformOf } from './native.ts';
import { removedBuiltin, targetName } from './target.ts';
import type { Cause, Fix, Target } from './types.ts';

/** Only plain npm names go into a suggested command, so a hostile name can't add options or shell code. */
const SAFE_NAME = /^(?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*$/i;

const BUILT_FOLDER = /\.node$|(?:^|[\\/])(?:build|prebuilds|binding|bin|dist|generated|compiled|vendor|out|release|debug|\.prisma)(?:[\\/]|$)/i;

const SCRIPT_RISK = 'An install script runs code on your machine, so approve only a package you trust.';

export interface Explanation {
  title: string;
  cause: Cause;
  fix: Fix;
}

export function isSafeName(name: string): boolean {
  return SAFE_NAME.test(name) && name.length <= 214;
}

export function hasInstallScript(disk: Disk, pkg: Package): boolean {
  const s = pkg.json.scripts;
  return ['preinstall', 'install', 'postinstall'].some((k) => has(s, k)) || disk.isFile(path.join(pkg.dir, 'binding.gyp'));
}

function command(text: string, ...names: string[]): string | null {
  return names.every(isSafeName) ? text : null;
}

export function explain(disk: Disk, target: Target, { edge, level }: Graded, asker: string): Explanation {
  const { fact, from } = edge;
  const failure = edge.failure!;
  const pkg = disk.owner(from);
  const own = !inNodeModules(from);
  const { json } = pkg;
  const wanted = packageName(fact.text);
  const inside = fact.loader !== undefined || /^[./#]/.test(fact.text) || path.isAbsolute(fact.text) || wanted === json.name;
  const when = level === 4 ? 'when your app starts' : 'when this code runs';
  const cannotFind = `${asker} cannot find "${fact.text}"`;
  const fix = (cmd: string | null, text: string, actor: Fix['actor'], ...alternatives: string[]): Fix => ({ command: cmd, text, actor, alternatives });
  const cause = (kind: Cause['kind'], sure: boolean, text: string): Cause => ({ kind, sure, text });
  const approve = (name: string): Fix =>
    fix(command(`npm approve-scripts ${name}`, name), `Then reinstall. If your npm doesn't know this command, use: npm rebuild ${isSafeName(name) ? name : '<package>'}. ${SCRIPT_RISK}`, 'you');

  if (removedBuiltin(fact.text, target.node) && !fact.loader && failure.where === undefined) {
    return {
      title: `${asker} needs the built-in "${fact.text}", which Node ${target.node} doesn't have`,
      cause: cause('node-too-new', true, `Node 26 removed "${fact.text}"`),
      fix: fix(null, own ? 'Use the public "node:stream" module instead' : `Update ${asker}, or use Node 24`, own ? 'you' : 'both'),
    };
  }

  switch (failure.code) {
    case 'WRONG_NATIVE_BINARY': {
      const found = failure.native ? describeNative(failure.native) : 'another system';
      return {
        title: `${asker} has a native file for ${found}, need ${targetName(target)}`,
        cause: cause('wrong-binary', true, 'node_modules was installed on, or copied from, a different system'),
        fix: fix('npm ci', 'Install on the machine that runs the app. Keep node_modules in .dockerignore', 'you'),
      };
    }
    case 'NATIVE_FILE_MISSING': {
      const scripted = hasInstallScript(disk, pkg);
      return {
        title: `${asker} has no native file for ${targetName(target)}`,
        cause: scripted
          ? cause('install-script', false, `${asker} has an install script, and the file it needs isn't there`)
          : cause('platform-package', false, `${asker} ships no native file for this system`),
        fix: scripted ? approve(json.name ?? asker) : fix(null, `Use a version of ${asker} that supports ${targetName(target)}`, 'both'),
      };
    }
    case 'EXPORT_NOT_FOUND':
      return {
        title: `${asker} imports "${failure.name}" from "${fact.text}", which doesn't export it`,
        cause: cause('missing-export', true, failure.name === 'default' ? 'The file has no default export' : 'Node checks imported names before it runs anything'),
        fix: inside || own
          ? fix(null, own ? 'Correct the name. If it is a TypeScript type, use "import type"' : `Pin the last version of ${asker} that worked, and report it`, own ? 'you' : 'both')
          : fix(null, `Use versions of ${asker} and ${wanted} that fit together. An update may have removed the name`, 'both'),
      };
    case 'ERR_IMPORT_ATTRIBUTE_MISSING':
      return {
        title: `${asker} imports "${fact.text}" without saying that it is JSON`,
        cause: cause('wrong-format', true, 'Node loads JSON with import only when the type is written down'),
        fix: fix(null, own ? 'Add: with { type: "json" }' : `Update ${asker}, or pin the last version that worked`, own ? 'you' : 'both'),
      };
    case 'ERR_UNKNOWN_FILE_EXTENSION':
    case 'NOT_JAVASCRIPT':
      return {
        title: `${asker} loads "${fact.text}", a file type that Node can't run`,
        cause: cause('wrong-format', true, 'Bundlers accept files such as .css and .svg. Node does not'),
        fix: fix(null, own ? 'Remove the import, or bundle the app before you start it' : `${asker} is made for a bundler. Bundle it, or don't load it in Node`, 'you'),
      };
    case 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING':
      return {
        title: `${asker} loads "${fact.text}", which is TypeScript inside node_modules`,
        cause: cause('wrong-format', true, 'Node runs TypeScript files of your own, but refuses them in packages'),
        fix: fix(null, 'The package has to ship JavaScript. Build it first, or use a version that does', 'both'),
      };
    case 'INVALID_JSON':
      return {
        title: `${asker} can't load "${fact.text}": it is not valid JSON`,
        cause: cause('wrong-format', true, 'The file is empty, cut off, or contains comments or a trailing comma'),
        fix: own ? fix(null, 'Correct the file', 'you') : fix('npm ci', `Reinstall. If it stays broken, pin the last version of ${asker} that worked`, 'both'),
      };
    case 'INVALID_JAVASCRIPT':
      return {
        title: `${asker} loads "${fact.text}", which doesn't look like valid JavaScript`,
        cause: cause('wrong-format', false, 'It may contain JSX, type annotations, a merge conflict, or syntax that is newer than willboot'),
        fix: fix(null, own ? 'Build it first, or correct the file. To be sure, run: node --check <file>' : 'To be sure, run node --check on the file. If it fails, pin the last version that worked', own ? 'you' : 'both'),
      };
    case 'ESM_IN_COMMONJS':
      return {
        title: `${asker} loads "${fact.text}", which uses import or export where Node expects CommonJS`,
        cause: cause('wrong-format', true, 'The file ends in .cjs, or its package.json does not say "type": "module"'),
        fix: fix(null, own ? 'Name the file .mjs, or set "type": "module" in package.json' : 'Use a version that ships CommonJS for Node, or report it', own ? 'you' : 'both'),
      };
    case 'COMMONJS_IN_ESM':
      return {
        title: `${asker} uses ${fact.text} in an ES module, where it doesn't exist`,
        cause: cause('wrong-format', true, 'require, module, exports, __dirname and __filename exist only in CommonJS files'),
        fix: fix(null, own ? (/^__/.test(fact.text) ? 'Use import.meta.dirname or import.meta.filename' : 'Use import and export, or name the file .cjs') : `Update ${asker}, or pin the last version that worked`, own ? 'you' : 'both'),
      };
    case 'ERR_REQUIRE_ESM':
      return {
        title: `${asker} uses require() on "${fact.text}", which is an ES module`,
        cause: cause('esm-only', true, `Node ${target.node} can't require() ES modules`),
        fix: fix(null, 'Use Node 22.12 or newer, or load it with import()', own ? 'you' : 'both'),
      };
    case 'ERR_REQUIRE_ASYNC_MODULE':
      return {
        title: `${asker} uses require() on "${fact.text}", which waits at the top level`,
        cause: cause('async-module', true, "An ES module with a top-level await can't be loaded with require()"),
        fix: fix(null, 'Load it with import() instead', own ? 'you' : 'both'),
      };
    case 'ERR_UNKNOWN_BUILTIN_MODULE':
      return {
        title: `${asker} needs the built-in "${fact.text}", which Node ${target.node} doesn't have`,
        cause: cause('node-too-old', true, `"${fact.text}" was added in a later Node version`),
        fix: fix(null, 'Use a newer Node version', 'you'),
      };
    case 'ERR_INVALID_PACKAGE_CONFIG':
    case 'ERR_INVALID_PACKAGE_TARGET':
      return {
        title: `${asker} can't load "${fact.text}": its package.json is not valid`,
        cause: cause('invalid-package', true, 'Node refuses to read this package.json'),
        fix: fix('npm ci', 'Reinstall. If it stays broken, pin the last version that worked', 'both'),
      };
    case 'ERR_PACKAGE_PATH_NOT_EXPORTED':
      return {
        title: `${asker} can't use "${fact.text}": the package doesn't export that path`,
        cause: cause('not-exported', true, `${wanted} doesn't list this path in its "exports"`),
        fix: fix(null, own ? `Import a path that ${wanted} exports, or pin the last version that had it` : `Pin the last versions of ${asker} and ${wanted} that worked together, and report it to ${asker}`, own ? 'you' : 'both'),
      };
    default:
  }

  if (inside) {
    const target = failure.where ? path.relative(pkg.dir, failure.where) : fact.text;
    if (own) {
      const built = BUILT_FOLDER.test(target);
      return {
        title: cannotFind,
        cause: cause('own-file', true, 'This file of your own project does not exist'),
        fix: fix(null, built ? 'Build your project first, then check again' : 'Correct the path, or add the file. If you use Docker, check that it is copied', 'you'),
      };
    }
    const title = `${asker} crashes ${when}`;
    if (BUILT_FOLDER.test(target) && hasInstallScript(disk, pkg)) {
      return { title, cause: cause('install-script', false, `${asker} has an install script, and the file it needs isn't there`), fix: approve(json.name ?? asker) };
    }
    return {
      title,
      cause: cause('incomplete-package', false, 'The package is incomplete: a broken release, or a partial copy of node_modules'),
      fix: fix('npm ci', `Reinstall. If the file is still missing, pin the last version of ${asker} that worked`, 'both'),
    };
  }

  // The package was found, but not the file inside it.
  if (failure.pkgDir !== undefined || (failure.where !== undefined && fact.text !== wanted)) {
    const other = disk.manifest(failure.pkgDir ?? '') ?? null;
    if (other && fact.text === wanted && hasInstallScript(disk, other)) {
      return { title: `${wanted} crashes ${when}`, cause: cause('install-script', false, `${wanted} has an install script, and its main file isn't there`), fix: approve(wanted) };
    }
    return {
      title: cannotFind,
      cause: cause('incomplete-package', false, `${wanted} is installed, but this file isn't in it. An update may have removed it`),
      fix: fix(null, `Pin the last version of ${wanted} that worked`, own ? 'you' : 'both'),
    };
  }

  if (platformOf(wanted) && (has(json.optionalDependencies, wanted) || has(json.dependencies, wanted))) {
    return {
      title: cannotFind,
      cause: cause('platform-package', false, 'The package made for this system was not installed'),
      fix: fix('npm ci', "Install on the target, or pass npm's --os, --cpu and --libc", 'you'),
    };
  }
  const install = command(`npm install ${wanted}`, wanted);
  const optional = has(json.optionalDependencies, wanted) || json.peerDependenciesMeta?.[wanted]?.optional === true;
  if (own) {
    if (has(json.dependencies, wanted) || optional || has(json.peerDependencies, wanted)) {
      return { title: cannotFind, cause: cause('not-installed', true, `${wanted} is in your package.json but not in node_modules`), fix: fix('npm ci', 'Install again. If you use Docker, check that all of node_modules is copied', 'you') };
    }
    if (has(json.devDependencies, wanted)) {
      return { title: cannotFind, cause: cause('dev-dependency', true, `${wanted} is only in devDependencies, which a production install leaves out`), fix: fix(command(`npm install --save-prod ${wanted}`, wanted), 'Move it to dependencies', 'you') };
    }
    return { title: cannotFind, cause: cause('undeclared', true, `${wanted} is not in your package.json`), fix: fix(install, 'Add it to your dependencies', 'you') };
  }
  const tell = `tell the ${asker} maintainers`;
  if (optional) {
    return level === 4
      ? { title: cannotFind, cause: cause('not-really-optional', true, `${asker} calls it optional but always loads it`), fix: fix(install, `Install it, and ${tell}`, 'both') }
      : { title: cannotFind, cause: cause('optional', true, `${wanted} is optional for ${asker}`), fix: fix(install, 'Install it only if you use this feature', 'you') };
  }
  if (has(json.dependencies, wanted)) {
    return { title: cannotFind, cause: cause('not-installed', true, `${asker} lists ${wanted}, but it isn't in node_modules`), fix: fix('npm ci', 'Install again, or copy all of node_modules', 'you') };
  }
  if (has(json.peerDependencies, wanted)) {
    return { title: cannotFind, cause: cause('not-installed', true, `${asker} expects your app to install ${wanted}`), fix: fix(install, 'Add it to your dependencies', 'you') };
  }
  const dev = has(json.devDependencies, wanted);
  return {
    title: cannotFind,
    cause: dev
      ? cause('dev-dependency', true, `${asker} lists ${wanted} only as a dev dependency`)
      : cause('undeclared', true, `${asker} uses ${wanted} but never declares it`),
    fix: fix(install, `Add it yourself for now, and ${tell}`, 'both'),
  };
}
