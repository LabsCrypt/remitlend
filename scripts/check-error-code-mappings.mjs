import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, '..');

export const DEFAULT_BACKEND_PATH = path.join(repoRoot, 'backend/src/errors/errorCodes.ts');
export const DEFAULT_FRONTEND_PATH = path.join(
  repoRoot,
  'frontend/src/app/utils/transactionErrors.ts',
);

export function readSource(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found at ${filePath}`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

export function parseErrorCodeKeys(backendContent) {
  const enumMatch = backendContent.match(/export\s+enum\s+ErrorCode\s*\{([\s\S]*?)\}/);
  if (!enumMatch) {
    throw new Error('Could not parse ErrorCode enum in backend/src/errors/errorCodes.ts');
  }

  const enumBody = enumMatch[1];
  const errorCodeKeys = [];
  const keyRegex = /^\s*([A-Z0-9_]+)\s*=/gm;
  let match;

  while ((match = keyRegex.exec(enumBody)) !== null) {
    errorCodeKeys.push(match[1]);
  }

  return errorCodeKeys;
}

export function parseFrontendMappedKeys(frontendContent) {
  const messagesMatch = frontendContent.match(
    /export\s+const\s+ERROR_CODE_MESSAGES\s*(?::\s*Record<[^>]+>)?\s*=\s*\{([\s\S]*?)\};/,
  );

  if (!messagesMatch) {
    throw new Error(
      'Could not parse ERROR_CODE_MESSAGES in frontend/src/app/utils/transactionErrors.ts',
    );
  }

  const messagesBody = messagesMatch[1];
  const frontendCodeKeys = new Set();
  const frontendKeyRegex = /^\s*([A-Z0-9_]+)\s*:/gm;
  let fMatch;

  while ((fMatch = frontendKeyRegex.exec(messagesBody)) !== null) {
    frontendCodeKeys.add(fMatch[1]);
  }

  return frontendCodeKeys;
}

export function findMissingErrorCodeMappings(errorCodeKeys, frontendCodeKeys) {
  return errorCodeKeys.filter((code) => !frontendCodeKeys.has(code));
}

export function checkErrorCodeMappings({
  backendPath = DEFAULT_BACKEND_PATH,
  frontendPath = DEFAULT_FRONTEND_PATH,
} = {}) {
  const backendContent = readSource(backendPath);
  const frontendContent = readSource(frontendPath);

  const errorCodeKeys = parseErrorCodeKeys(backendContent);
  const frontendCodeKeys = parseFrontendMappedKeys(frontendContent);
  const missingCodes = findMissingErrorCodeMappings(errorCodeKeys, frontendCodeKeys);

  return {
    backendPath,
    frontendPath,
    errorCodeKeys,
    frontendCodeKeys,
    missingCodes,
  };
}

function run() {
  const { backendPath, frontendPath, errorCodeKeys, frontendCodeKeys, missingCodes } =
    checkErrorCodeMappings();

  console.log(`Found ${errorCodeKeys.length} backend ErrorCode definitions.`);
  console.log(`Found ${frontendCodeKeys.size} frontend ERROR_CODE_MESSAGES mappings.`);

  if (missingCodes.length > 0) {
    console.error(
      '::error::CI GUARD FAILURE: The following backend ErrorCode(s) lack frontend message mappings in frontend/src/app/utils/transactionErrors.ts:',
    );
    for (const missing of missingCodes) {
      console.error(`  - ${missing}`);
    }
    process.exit(1);
  }

  console.log('✅ Success: All backend ErrorCode definitions have corresponding frontend message mappings!');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
  }
}
