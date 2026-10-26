import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * Production bundle of a Node.js service:
 *
 *   pnpm exec tsx scripts/bundle.ts api      -> apps/api/dist/main.mjs
 *   pnpm exec tsx scripts/bundle.ts api-telemetry -> apps/api/dist/telemetry.mjs
 *   pnpm exec tsx scripts/bundle.ts worker   -> apps/worker/dist/main.mjs
 *   pnpm exec tsx scripts/bundle.ts ops      -> packages/database/dist/ops.mjs
 *
 * The workspace packages are TypeScript sources (`main: ./src/index.ts`), so
 * they are compiled INTO the bundle; every npm dependency stays an import and
 * is installed next to it (`pnpm deploy --prod`), native modules included.
 * `dist/` sits at the same depth as `src/`, so paths the code derives from
 * import.meta.url (the repository root) resolve the same way.
 *
 * Decorators: the tsconfig has experimentalDecorators and no decorator
 * metadata, which esbuild honours (A-03: every constructor uses @Inject).
 */
const TARGETS = {
  api: { dir: 'apps/api', entry: 'src/main.ts', out: 'dist/main.mjs' },
  // Loaded before the API with `node --import` (tracing, A-174).
  'api-telemetry': { dir: 'apps/api', entry: 'src/telemetry.ts', out: 'dist/telemetry.mjs' },
  worker: { dir: 'apps/worker', entry: 'src/main.ts', out: 'dist/main.mjs' },
  ops: { dir: 'packages/database', entry: 'scripts/ops.ts', out: 'dist/ops.mjs' },
} as const;
type Target = keyof typeof TARGETS;

const app = process.argv[2];
if (app === undefined || !Object.hasOwn(TARGETS, app)) {
  process.stderr.write(`usage: bundle.ts <${Object.keys(TARGETS).join('|')}>\n`);
  process.exit(2);
}
const target = TARGETS[app as Target];

const root = fileURLToPath(new URL('../', import.meta.url));
const appDir = `${root}${target.dir}`;
for (const suffix of ['', '.map']) {
  rmSync(`${appDir}/${target.out}${suffix}`, { force: true });
}

const result = await build({
  entryPoints: [`${appDir}/${target.entry}`],
  outfile: `${appDir}/${target.out}`,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  tsconfig: `${appDir}/tsconfig.json`,
  sourcemap: 'linked',
  // Readable stack traces in production logs (no secrets are in the code).
  minify: false,
  keepNames: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
  // CommonJS dependencies that call require() from inside the ESM bundle.
  banner: {
    js: "import { createRequire as __tfCreateRequire } from 'node:module'; const require = __tfCreateRequire(import.meta.url);",
  },
  plugins: [
    {
      name: 'external-npm-packages',
      setup(context) {
        // Bare specifiers that are not workspace packages: npm dependencies.
        context.onResolve({ filter: /^[^./]/ }, (args) =>
          args.path.startsWith('@tableflow/') || args.path.startsWith('node:')
            ? undefined
            : { path: args.path, external: true },
        );
      },
    },
  ],
});

const inputs = Object.keys(result.metafile.inputs);
const workspace = inputs.filter((path) => /(^|\/)packages\//.test(path)).length;
process.stdout.write(
  `bundled ${target.dir}/${target.out} (${String(inputs.length)} modules, ${String(workspace)} from packages/)\n`,
);
