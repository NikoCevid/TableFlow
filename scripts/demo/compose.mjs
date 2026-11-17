// Runs `docker compose` for the demo stack (pnpm demo:up, demo:down, ...):
//
//   node scripts/demo/compose.mjs up -d --build --wait
//
// Why not `docker compose` directly: on Windows, Docker Compose v5 builds
// through `buildx bake` and gives bake the build context as the working
// directory is spelled (`c:\...` in some terminals, VS Code's among them) but
// the Dockerfile with an upper-case drive letter (`C:\...\Dockerfile`). Bake
// compares the two as text, takes the Dockerfile for a file outside the
// context and refuses without `--allow=fs.read=...` (seen with Docker 29.9.2,
// Compose v5.6.1, buildx v0.38.1; A-198). So the drive letter is made upper
// case first, and the paths agree again. Everywhere else this changes nothing.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const normalised = root.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
process.chdir(normalised);

const result = spawnSync(
  'docker',
  [
    'compose',
    '-p',
    'tableflow-demo',
    '-f',
    'docker-compose.yml',
    '-f',
    'docker-compose.demo.yml',
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit', cwd: normalised },
);
if (result.error !== undefined) {
  process.stderr.write(`docker compose could not be started: ${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
