import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  parseErrorCodeKeys,
  parseFrontendMappedKeys,
  findMissingErrorCodeMappings,
  checkErrorCodeMappings,
} from './check-error-code-mappings.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function makeTempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'remitlend-error-codes-'));
  mkdirSync(join(root, 'backend/src/errors'), { recursive: true });
  mkdirSync(join(root, 'frontend/src/app/utils'), { recursive: true });
  return root;
}

test('parseErrorCodeKeys extracts enum members', () => {
  const keys = parseErrorCodeKeys(`
    export enum ErrorCode {
      BAD_REQUEST = 'BAD_REQUEST',
      NOT_FOUND = 'NOT_FOUND',
    }
  `);
  assert.deepEqual(keys, ['BAD_REQUEST', 'NOT_FOUND']);
});

test('parseFrontendMappedKeys extracts mapped keys', () => {
  const keys = parseFrontendMappedKeys(`
    export const ERROR_CODE_MESSAGES: Record<ErrorCode, string> = {
      BAD_REQUEST: 'Bad request',
      NOT_FOUND: 'Not found',
    };
  `);
  assert.deepEqual([...keys].sort(), ['BAD_REQUEST', 'NOT_FOUND']);
});

test('findMissingErrorCodeMappings reports missing backend codes', () => {
  const missing = findMissingErrorCodeMappings(
    ['BAD_REQUEST', 'NOT_FOUND', 'INTERNAL_SERVER_ERROR'],
    new Set(['BAD_REQUEST', 'NOT_FOUND']),
  );
  assert.deepEqual(missing, ['INTERNAL_SERVER_ERROR']);
});

test('checkErrorCodeMappings passes when all mappings exist', () => {
  const root = makeTempRepo();
  try {
    const backendPath = join(root, 'backend/src/errors/errorCodes.ts');
    const frontendPath = join(root, 'frontend/src/app/utils/transactionErrors.ts');
    writeFileSync(
      backendPath,
      `export enum ErrorCode {\n  BAD_REQUEST = 'BAD_REQUEST',\n  NOT_FOUND = 'NOT_FOUND',\n}\n`,
    );
    writeFileSync(
      frontendPath,
      `export const ERROR_CODE_MESSAGES: Record<ErrorCode, string> = {\n  BAD_REQUEST: 'Bad request',\n  NOT_FOUND: 'Not found',\n};\n`,
    );

    const result = checkErrorCodeMappings({ backendPath, frontendPath });
    assert.deepEqual(result.missingCodes, []);
    assert.equal(result.errorCodeKeys.length, 2);
    assert.equal(result.frontendCodeKeys.size, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkErrorCodeMappings reports missing mappings from files', () => {
  const root = makeTempRepo();
  try {
    const backendPath = join(root, 'backend/src/errors/errorCodes.ts');
    const frontendPath = join(root, 'frontend/src/app/utils/transactionErrors.ts');
    writeFileSync(
      backendPath,
      `export enum ErrorCode {\n  BAD_REQUEST = 'BAD_REQUEST',\n  NOT_FOUND = 'NOT_FOUND',\n}\n`,
    );
    writeFileSync(
      frontendPath,
      `export const ERROR_CODE_MESSAGES: Record<ErrorCode, string> = {\n  BAD_REQUEST: 'Bad request',\n};\n`,
    );

    const result = checkErrorCodeMappings({ backendPath, frontendPath });
    assert.deepEqual(result.missingCodes, ['NOT_FOUND']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default paths resolve relative to script location (not cwd)', () => {
  // Smoke check: importing the module gives repo-rooted defaults.
  // We don't call run(); we just ensure paths are absolute and point inside this repo.
  const root = join(__dirname, '..');
  const result = checkErrorCodeMappings();
  assert.equal(result.backendPath.startsWith(root), true);
  assert.equal(result.frontendPath.startsWith(root), true);
});
