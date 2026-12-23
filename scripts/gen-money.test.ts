import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const TARGET = path.join(ROOT, 'backend/src/money/policy.generated.ts');

const original = fs.readFileSync(TARGET, 'utf8');
const drifted = `${original}\n// drift\n`;

try {
  fs.writeFileSync(TARGET, drifted, 'utf8');

  let exitCode = 0;
  try {
    execFileSync('npx', ['tsx', 'scripts/gen-money.ts', '--check'], {
      cwd: ROOT,
      stdio: 'pipe',
    });
  } catch (err: unknown) {
    exitCode = (err as { status?: number }).status ?? 1;
  }

  assert.notEqual(exitCode, 0, '--check should exit non-zero when generated file is stale');
  assert.equal(
    fs.readFileSync(TARGET, 'utf8'),
    drifted,
    '--check must not overwrite stale generated files on disk',
  );
  console.log('PASS: gen-money.ts --check exits non-zero on drift without modifying files');
} finally {
  fs.writeFileSync(TARGET, original, 'utf8');
}
