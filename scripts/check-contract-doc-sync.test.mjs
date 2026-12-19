import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONTRACT_MAPPINGS,
  compareMethods,
  isDirectRun,
  parseContractImplMethods,
  parseDocumentedMethods,
  runChecks,
  stripRustComments,
} from "./check-contract-doc-sync.mjs";

/** Writes a repo with one-method contracts and the given ARCHITECTURE.md into a temp dir. */
const fixtureRepo = (architecture, extraLoanManagerFn = "") => {
  const dir = mkdtempSync(join(tmpdir(), "doc-sync-"));
  const names = {
    "Remittance NFT": "mint",
    "Loan Manager": "request_loan",
    "Lending Pool": "deposit",
    "Multisig Governance": "execute",
  };
  for (const [contract, relPath] of Object.entries(CONTRACT_MAPPINGS)) {
    mkdirSync(join(dir, relPath, ".."), { recursive: true });
    const extra = contract === "Loan Manager" ? extraLoanManagerFn : "";
    writeFileSync(
      join(dir, relPath),
      `#[contractimpl]\nimpl C {\n    pub fn ${names[contract]}(env: Env) {}\n${extra}}\n`,
    );
  }
  const docPath = join(dir, "ARCHITECTURE.md");
  writeFileSync(docPath, architecture);
  return { dir, docPath };
};

const SYNCED_DOC = `
### Access Control

**Remittance NFT Contract**:
- \`mint\`: Admin

**Loan Manager Contract**:
- \`request_loan\`: Borrower

**Lending Pool Contract**:
- \`deposit\`: Lender

**Multisig Governance Contract**:
- \`execute\`: Signers

## Security Model
`;

/** Runs `fn` with console output captured; returns its result and the error lines. */
const captured = (fn) => {
  const { log, error } = console;
  const errors = [];
  console.log = () => {};
  console.error = (message) => errors.push(String(message));
  try {
    return { result: fn(), errors };
  } finally {
    console.log = log;
    console.error = error;
  }
};

describe("check-contract-doc-sync", () => {
  it("extracts methods from #[contractimpl] blocks", () => {
    const rustSource = `
      pub struct MyContract;

      #[contractimpl]
      impl MyContract {
          pub fn initialize(env: Env, admin: Address) {}
          pub fn deposit(env: Env, amount: i128) -> i128 {}
          fn private_helper() {}
      }
    `;

    const methods = parseContractImplMethods(rustSource);
    assert.deepEqual(Array.from(methods).sort(), ["deposit", "initialize"]);
  });

  it("extracts documented methods from Access Control markdown", () => {
    const md = `
### Access Control

**Remittance NFT Contract**:
- \`mint\`: Only admin or authorized minter
- \`update_score\`: Authorized minters

**Loan Manager Contract**:
- \`request_loan\`: Borrower
- \`approve_loan\`, \`reject_loan\`: Admin

## Other Section
- \`not_checked\`: ignored
    `;

    const docMethods = parseDocumentedMethods(md);
    assert.deepEqual(Array.from(docMethods.get("Remittance NFT")).sort(), ["mint", "update_score"]);
    assert.deepEqual(Array.from(docMethods.get("Loan Manager")).sort(), ["approve_loan", "reject_loan", "request_loan"]);
  });

  it("ignores signatures quoted in comments and braces inside strings", () => {
    const rustSource = `
      #[contractimpl]
      impl Governance {
          /// Each target must expose:
          ///   pub fn propose_admin(env: Env, new_admin: Address)
          pub fn finalize(env: Env) {
              let _ = "}"; // a stray } in a comment
              /* pub fn hidden() { */
          }
          pub fn execute(env: Env) {}
      }
    `;

    assert.deepEqual(Array.from(parseContractImplMethods(rustSource)).sort(), ["execute", "finalize"]);
  });

  it("keeps line numbers when stripping comments", () => {
    const source = "a // one\n/* two\nthree */ b\n'{' c";
    const stripped = stripRustComments(source);

    assert.equal(stripped.split("\n").length, source.split("\n").length);
    assert.match(stripped, /^a\s+\n\s+b\n'\s'\sc$/);
  });

  it("reports drift in both directions", () => {
    const { missingMethods, undocumentedMethods } = compareMethods(
      new Set(["deposit", "old_entrypoint"]),
      new Set(["deposit", "withdraw", "get_shares"]),
    );

    assert.deepEqual(missingMethods, ["old_entrypoint"]);
    assert.deepEqual(undocumentedMethods, ["get_shares", "withdraw"]);
  });

  it("passes when code and docs list the same entrypoints", () => {
    const { dir, docPath } = fixtureRepo(SYNCED_DOC);

    const { result, errors } = captured(() => runChecks({ docPath, repoRoot: dir }));

    assert.equal(result, true);
    assert.deepEqual(errors, []);
  });

  it("fails on a #[contractimpl] entrypoint missing from ARCHITECTURE.md", () => {
    const { dir, docPath } = fixtureRepo(SYNCED_DOC, "    pub fn sweep_fees(env: Env) {}\n");
    const { result, errors } = captured(() => runChecks({ docPath, repoRoot: dir }));

    assert.equal(result, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Loan Manager: .*\[sweep_fees\].*not documented/);
  });

  it("fails on a documented entrypoint that no longer exists", () => {
    const { dir, docPath } = fixtureRepo(SYNCED_DOC.replace("- `deposit`: Lender", "- `deposit`, `old_deposit`: Lender"));

    const { result, errors } = captured(() => runChecks({ docPath, repoRoot: dir }));

    assert.equal(result, false);
    assert.match(errors[0], /Lending Pool: documented entrypoint\(s\) \[old_deposit\] not found/);
  });

  it("treats a relative argv path as a direct run", () => {
    const script = join(dirname(fileURLToPath(import.meta.url)), "check-contract-doc-sync.mjs");
    const moduleUrl = pathToFileURL(script).href;

    assert.equal(isDirectRun(moduleUrl, script), true);
    assert.equal(isDirectRun(moduleUrl, relative(process.cwd(), script)), true);
    assert.equal(isDirectRun(moduleUrl, "other-script.mjs"), false);
    assert.equal(isDirectRun(moduleUrl, undefined), false);
  });
});
