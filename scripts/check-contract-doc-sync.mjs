#!/usr/bin/env node

/**
 * check-contract-doc-sync.mjs
 *
 * Verifies that contract entrypoint names and access-control sections documented
 * in ARCHITECTURE.md match actual #[contractimpl] blocks in the Soroban contracts.
 *
 * Checks both directions, and exits with code 1 if either fails:
 *   - every entrypoint documented in ARCHITECTURE.md exists in a #[contractimpl]
 *     block, and
 *   - every public #[contractimpl] entrypoint is documented in ARCHITECTURE.md,
 *     so a new entrypoint cannot ship without its access-control note.
 *
 * Usage:
 *   node scripts/check-contract-doc-sync.mjs
 */

import { readFileSync } from "fs";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

export const CONTRACT_MAPPINGS = {
  "Remittance NFT": "contracts/remittance_nft/src/lib.rs",
  "Loan Manager": "contracts/loan_manager/src/lib.rs",
  "Lending Pool": "contracts/lending_pool/src/lib.rs",
  "Multisig Governance": "contracts/multisig_governance/src/lib.rs",
};

/**
 * Blanks out Rust comments (line, doc and block comments) and the contents of string and
 * char literals, keeping every other character and all newlines in place. Doc
 * comments often quote signatures such as `pub fn propose_admin(...)`, and a
 * brace inside a comment or string would otherwise unbalance block matching.
 */
export const stripRustComments = (rustSource) => {
  let out = "";
  let i = 0;
  const n = rustSource.length;
  while (i < n) {
    const c = rustSource[i];
    const next = rustSource[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && rustSource[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && next === "*") {
      let depth = 0;
      do {
        if (rustSource[i] === "/" && rustSource[i + 1] === "*") {
          depth++;
          out += "  ";
          i += 2;
        } else if (rustSource[i] === "*" && rustSource[i + 1] === "/") {
          depth--;
          out += "  ";
          i += 2;
        } else {
          out += rustSource[i] === "\n" ? "\n" : " ";
          i++;
        }
      } while (i < n && depth > 0);
    } else if (c === '"') {
      out += c;
      i++;
      while (i < n && rustSource[i] !== '"') {
        if (rustSource[i] === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        out += rustSource[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) {
        out += '"';
        i++;
      }
    } else if (c === "'" && /^'(\\.|[^\\'])'/.test(rustSource.slice(i, i + 4))) {
      // A char literal such as '{' (not a lifetime like 'a).
      const literal = rustSource.slice(i).match(/^'(\\.|[^\\'])'/)[0];
      out += "'" + " ".repeat(literal.length - 2) + "'";
      i += literal.length;
    } else {
      out += c;
      i++;
    }
  }
  return out;
};

/**
 * Extracts public entrypoint names declared inside #[contractimpl] blocks in Rust source code.
 * Comments and string contents are ignored.
 */
export const parseContractImplMethods = (rawRustSource) => {
  const rustSource = stripRustComments(rawRustSource);
  const methods = new Set();
  const implRegex = /#\[contractimpl\]\s*impl(?:\s+<[^>]+>)?\s+\w+(?:\s+for\s+\w+)?\s*\{/g;
  let match;

  while ((match = implRegex.exec(rustSource)) !== null) {
    const startIndex = match.index + match[0].length;
    let depth = 1;
    let endIndex = startIndex;

    while (endIndex < rustSource.length && depth > 0) {
      const char = rustSource[endIndex];
      if (char === "{") depth++;
      else if (char === "}") depth--;
      endIndex++;
    }

    const body = rustSource.slice(startIndex, endIndex - 1);
    const fnRegex = /pub fn\s+(\w+)\s*\(/g;
    let fnMatch;
    while ((fnMatch = fnRegex.exec(body)) !== null) {
      methods.add(fnMatch[1]);
    }
  }

  return methods;
};

/**
 * Parses documented contract entrypoints from ARCHITECTURE.md access-control sections.
 * Returns a Map of contract name -> Set of documented entrypoint names.
 */
export const parseDocumentedMethods = (markdownContent) => {
  const result = new Map();
  for (const name of Object.keys(CONTRACT_MAPPINGS)) {
    result.set(name, new Set());
  }

  // Look for contract headings such as:
  // **Remittance NFT Contract**: or ### Remittance NFT Contract
  const lines = markdownContent.split("\n");
  let currentContract = null;
  let inAccessControl = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("### Access Control") || trimmed.startsWith("## Access Control")) {
      inAccessControl = true;
      continue;
    }

    if (inAccessControl && (trimmed.startsWith("## ") || trimmed.startsWith("# "))) {
      // Exited access control section into next major section
      break;
    }

    if (!inAccessControl) {
      continue;
    }

    // Check for contract header
    for (const name of Object.keys(CONTRACT_MAPPINGS)) {
      if (
        trimmed.includes(`**${name}`) ||
        trimmed.includes(`### ${name}`) ||
        trimmed.includes(`#### ${name}`)
      ) {
        currentContract = name;
        break;
      }
    }

    if (!currentContract) continue;

    // Check for documented entrypoints in format:
    // - `entrypoint_name`: description
    // or - `entrypoint1`, `entrypoint2`: description
    if (trimmed.startsWith("-") || trimmed.startsWith("*")) {
      const codeMatches = trimmed.matchAll(/`([a-z0-9_]+)`/g);
      for (const m of codeMatches) {
        const fnName = m[1];
        // Filter out non-entrypoint tokens or keywords if needed
        result.get(currentContract)?.add(fnName);
      }
    }
  }

  return result;
};

/**
 * Compares documented entrypoints with the ones in code. Returns both kinds of
 * drift, each sorted: documented but absent from code (`missingMethods`), and
 * in code but not documented (`undocumentedMethods`).
 */
export const compareMethods = (docMethods, actualMethods) => ({
  missingMethods: [...docMethods].filter((method) => !actualMethods.has(method)).sort(),
  undocumentedMethods: [...actualMethods].filter((method) => !docMethods.has(method)).sort(),
});

/**
 * True when this module is the script node was asked to run. `process.argv[1]`
 * is resolved first, so `node scripts/check-contract-doc-sync.mjs` (a relative
 * path) runs the check just like an absolute path does.
 */
export const isDirectRun = (moduleUrl, argvPath) =>
  Boolean(argvPath) && fileURLToPath(moduleUrl) === resolve(argvPath);

export const runChecks = ({ docPath, repoRoot } = {}) => {
  const docFile = docPath || join(root, "ARCHITECTURE.md");
  const baseDir = repoRoot || root;

  const docContent = readFileSync(docFile, "utf-8");
  const documented = parseDocumentedMethods(docContent);

  let hasError = false;

  for (const [contractName, relPath] of Object.entries(CONTRACT_MAPPINGS)) {
    const fullPath = join(baseDir, relPath);
    let rustSource;
    try {
      rustSource = readFileSync(fullPath, "utf-8");
    } catch (err) {
      console.error(`❌ Could not read contract source: ${relPath} (${err.message})`);
      hasError = true;
      continue;
    }

    const actualMethods = parseContractImplMethods(rustSource);
    const docMethods = documented.get(contractName) || new Set();

    if (docMethods.size === 0) {
      console.error(`❌ No documented entrypoints found for ${contractName} in ${docFile}`);
      hasError = true;
      continue;
    }

    const { missingMethods, undocumentedMethods } = compareMethods(docMethods, actualMethods);

    if (missingMethods.length > 0) {
      console.error(
        `❌ ${contractName}: documented entrypoint(s) [${missingMethods.join(", ")}] not found in #[contractimpl] in ${relPath}`
      );
      hasError = true;
    }
    if (undocumentedMethods.length > 0) {
      console.error(
        `❌ ${contractName}: #[contractimpl] entrypoint(s) [${undocumentedMethods.join(", ")}] in ${relPath} are not documented under Access Control in ${docFile}`
      );
      hasError = true;
    }
    if (missingMethods.length === 0 && undocumentedMethods.length === 0) {
      console.log(
        `✅ ${contractName}: all ${actualMethods.size} #[contractimpl] entrypoints are documented, and every documented one exists, in ${relPath}`
      );
    }
  }

  return !hasError;
}

// Run CLI if invoked directly
if (isDirectRun(import.meta.url, process.argv[1])) {
  console.log("Checking contract documentation sync against code...");
  const success = runChecks();
  if (!success) {
    console.error("\nDoc sync check failed! Please fix entrypoint discrepancies.");
    process.exit(1);
  }
  console.log("\nAll contract documentation is in sync with code!");
}
