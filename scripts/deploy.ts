import {
    Keypair,
    Operation,
    TransactionBuilder,
    rpc as Rpc,
    Address,
    nativeToScVal,
    xdr,
    StrKey,
} from '@stellar/stellar-sdk';
import { createHash } from 'crypto';
import * as fs from 'fs-extra';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config();

export const DEFAULT_CONFIG_PATH = path.join(__dirname, 'deploy-config.json');
const POLL_INTERVAL_MS = 2000;
export const MAX_POLL_ATTEMPTS = 60;
const ENV_BLOCK_HEADER = '# RemitLend contracts';

// Compute the SHA-256 hash of WASM bytes — this is the on-chain upload key.
export function computeWasmHash(wasm: Buffer): Buffer {
    return createHash('sha256').update(wasm).digest();
}

/**
 * Resolves the WASM artifact path.
 * The canonical artifact produced by `scripts/build.sh` is `<name>.optimized.wasm`.
 * If the configured artifact is `.optimized.wasm` but is not found (e.g. optimizer CLI was
 * not available during build), falls back to the unoptimized `<name>.wasm` with a logged warning.
 * If the configured artifact is `.wasm`, attempts to resolve the canonical `.optimized.wasm`
 * first, or uses `.wasm` with a warning.
 * Never fails silently or uploads empty data.
 */
export function resolveWasmPath(configuredPath: string, basePath: string = __dirname): string {
    const absolutePath = path.isAbsolute(configuredPath)
        ? configuredPath
        : path.resolve(basePath, configuredPath);

    if (absolutePath.endsWith('.optimized.wasm')) {
        if (fs.existsSync(absolutePath)) {
            return absolutePath;
        }
        const fallbackPath = absolutePath.replace(/\.optimized\.wasm$/, '.wasm');
        if (fs.existsSync(fallbackPath)) {
            console.warn(
                `WARNING: Canonical optimized WASM not found at ${absolutePath}. ` +
                `Falling back to unoptimized artifact: ${fallbackPath}. ` +
                `Ensure stellar/soroban CLI is installed and ./scripts/build.sh was executed.`
            );
            return fallbackPath;
        }
        throw new Error(
            `WASM binary not found: Neither canonical artifact '${absolutePath}' nor fallback '${fallbackPath}' exists. Run ./scripts/build.sh first.`
        );
    }

    if (absolutePath.endsWith('.wasm')) {
        const optimizedPath = absolutePath.replace(/\.wasm$/, '.optimized.wasm');
        if (fs.existsSync(optimizedPath)) {
            return optimizedPath;
        }
        if (fs.existsSync(absolutePath)) {
            console.warn(
                `WARNING: Canonical optimized WASM not found at ${optimizedPath}. ` +
                `Using unoptimized artifact: ${absolutePath}. ` +
                `Ensure stellar/soroban CLI is installed and ./scripts/build.sh was executed.`
            );
            return absolutePath;
        }
        throw new Error(
            `WASM binary not found: Neither canonical artifact '${optimizedPath}' nor fallback '${absolutePath}' exists. Run ./scripts/build.sh first.`
        );
    }

    if (fs.existsSync(absolutePath)) {
        return absolutePath;
    }
    throw new Error(`WASM binary not found at '${absolutePath}'. Run ./scripts/build.sh first.`);
}

// Deterministic per-contract salt so re-runs don't stomp each other's addresses.
function contractSalt(name: string): Buffer {
    return createHash('sha256').update(`remitlend:${name}`).digest();
}

// Extract the newly created contract ID from transaction result metadata.
function extractContractId(resultMeta: xdr.TransactionMeta): string {
    const v3 = resultMeta.v3();
    for (const opMeta of v3.operations()) {
        for (const change of opMeta.changes()) {
            if (change.switch().name !== 'ledgerEntryCreated') continue;
            const data = change.created().data();
            if (data.switch().name !== 'contractData') continue;
            const cd = data.contractData();
            if (cd.key().switch().name !== 'scvLedgerKeyContractInstance') continue;
            const contract = cd.contract();
            if (contract.switch().name === 'scAddressTypeContract') {
                return StrKey.encodeContract(
                    Buffer.from(contract.contractId() as unknown as Uint8Array),
                );
            }
        }
    }
    throw new Error('Could not extract contract ID from transaction metadata');
}

// Poll until the transaction leaves NOT_FOUND, giving up after maxAttempts.
export const pollTransaction = async (
    server: Pick<Rpc.Server, 'getTransaction'>,
    hash: string,
    maxAttempts: number = MAX_POLL_ATTEMPTS,
    intervalMs: number = POLL_INTERVAL_MS,
): Promise<Rpc.Api.GetTransactionResponse> => {
    let txResponse = await server.getTransaction(hash);
    let attempts = 1;
    while (txResponse.status === 'NOT_FOUND') {
        if (attempts >= maxAttempts) {
            throw new Error(`Timed out waiting for transaction ${hash} after ${attempts} attempts`);
        }
        await new Promise(resolve => setTimeout(resolve, intervalMs));
        txResponse = await server.getTransaction(hash);
        attempts++;
    }
    return txResponse;
}

// The deployer key is the only signer, so admin-gated calls cannot succeed
// when a different admin is configured. Reject that config up front.
export const resolveAdminAddress = (configAdmin: string | undefined, deployerPublicKey: string): string => {
    if (!configAdmin || configAdmin === 'YOUR_ADMIN_PUBLIC_KEY') return deployerPublicKey;
    if (configAdmin !== deployerPublicKey) {
        throw new Error(
            `config.admin (${configAdmin}) differs from the deployer key (${deployerPublicKey}). ` +
            `deploy.ts only signs with SECRET_KEY, so admin-gated calls would fail. ` +
            `Deploy with the admin's key, or leave admin as YOUR_ADMIN_PUBLIC_KEY.`,
        );
    }
    return configAdmin;
}

// Replace any previous "RemitLend contracts" block instead of appending a duplicate.
export const upsertEnvBlock = (existing: string, block: string): string => {
    const lines = existing.split(/\r?\n/);
    const kept: string[] = [];
    let inBlock = false;
    for (const line of lines) {
        if (line.startsWith(ENV_BLOCK_HEADER)) {
            inBlock = true;
            continue;
        }
        if (inBlock && /^[A-Z0-9_]+=/.test(line)) continue;
        inBlock = false;
        kept.push(line);
    }
    return kept.join('\n').replace(/\n+$/, '') + '\n' + block.replace(/^\n+/, '\n') + '\n';
}

const upsertEnvFile = async (filePath: string, block: string): Promise<void> => {
    const existing = (await fs.pathExists(filePath)) ? await fs.readFile(filePath, 'utf8') : '';
    await fs.outputFile(filePath, upsertEnvBlock(existing, block));
}

// Per-step state so a failed deploy can be re-run and resume where it stopped.
type DeployState = Record<string, string>;

export const runStep = async (
    state: DeployState,
    statePath: string,
    key: string,
    fn: () => Promise<string>,
): Promise<string> => {
    if (state[key] !== undefined) {
        console.log(`  ${key}: already done, skipping`);
        return state[key];
    }
    const value = await fn();
    state[key] = value;
    await fs.writeJson(statePath, state, { spaces: 2 });
    return value;
}

let resumeState: { state: DeployState; path: string } | null = null;

/** The checkpoint key of one WASM upload: the contract name and the SHA-256 of its bytes. */
export const uploadStepKey = (contractName: string, wasmHash: Buffer): string =>
    `upload:${contractName}:${wasmHash.toString('hex')}`;

export interface DeployNetworkConfig {
    rpcUrl: string;
    networkPassphrase: string;
    admin?: string;
    token: string;
    contracts: Record<string, { wasm: string }>;
}

export interface DeploySettings {
    network: string;
    /** Absolute path of the config file that was read. */
    configPath: string;
    config: DeployNetworkConfig;
    rpcUrl: string;
    networkPassphrase: string;
    secretKey: string;
}

/**
 * Reads the deploy settings for `network`. The environment can override the
 * config file (see docs/ENVIRONMENT.md, "Contracts / Scripts"):
 *
 * - `SECRET_KEY` (required): the deployer's secret key, the only signer.
 * - `DEPLOY_CONFIG_PATH`: the config file, relative to the working directory;
 *   defaults to `scripts/deploy-config.json`.
 * - `SOROBAN_RPC_URL`, `SOROBAN_NETWORK_PASSPHRASE`: override the network's
 *   `rpcUrl` and `networkPassphrase` from the config file.
 */
export async function resolveDeploySettings(
    network: string,
    env: NodeJS.ProcessEnv = process.env,
): Promise<DeploySettings> {
    const configPath = env.DEPLOY_CONFIG_PATH
        ? path.resolve(env.DEPLOY_CONFIG_PATH)
        : DEFAULT_CONFIG_PATH;
    if (!(await fs.pathExists(configPath))) {
        throw new Error(`Deploy config not found at ${configPath} (set DEPLOY_CONFIG_PATH or create it).`);
    }
    const config = (await fs.readJson(configPath))[network] as DeployNetworkConfig | undefined;
    if (!config) throw new Error(`No config for network: ${network} in ${configPath}`);

    const secretKey = env.SECRET_KEY;
    if (!secretKey) throw new Error('SECRET_KEY environment variable is required');

    const rpcUrl = env.SOROBAN_RPC_URL || config.rpcUrl;
    const networkPassphrase = env.SOROBAN_NETWORK_PASSPHRASE || config.networkPassphrase;
    if (!rpcUrl) throw new Error(`No RPC URL: set SOROBAN_RPC_URL or ${network}.rpcUrl in ${configPath}`);
    if (!networkPassphrase) {
        throw new Error(
            `No network passphrase: set SOROBAN_NETWORK_PASSPHRASE or ${network}.networkPassphrase in ${configPath}`,
        );
    }

    return { network, configPath, config, rpcUrl, networkPassphrase, secretKey };
}

const step = (key: string, fn: () => Promise<string>): Promise<string> =>
    resumeState ? runStep(resumeState.state, resumeState.path, key, fn) : fn();

async function sendTx(
    server: Pick<Rpc.Server, 'simulateTransaction' | 'prepareTransaction' | 'sendTransaction' | 'getTransaction'>,
    tx: ReturnType<TransactionBuilder['build']>,
    account: Keypair,
): Promise<Rpc.Api.GetSuccessfulTransactionResponse> {
    const sim = await server.simulateTransaction(tx);
    if (Rpc.Api.isSimulationError(sim)) {
        throw new Error(`Simulation failed: ${JSON.stringify(sim.error, null, 2)}`);
    }

    const preparedTx = await server.prepareTransaction(tx);
    preparedTx.sign(account);

    const sendResponse = await server.sendTransaction(preparedTx);
    if (sendResponse.status !== 'PENDING') {
        throw new Error(`Send failed: ${JSON.stringify(sendResponse, null, 2)}`);
    }

    console.log(`    tx ${sendResponse.hash} … polling`);

    const txResponse = await pollTransaction(server, sendResponse.hash);

    if (txResponse.status !== 'SUCCESS') {
        throw new Error(`Transaction failed: ${JSON.stringify(txResponse, null, 2)}`);
    }

    return txResponse as Rpc.Api.GetSuccessfulTransactionResponse;
}

// Upload WASM bytecode to the network and return its SHA-256 hash.
//
// The upload is checkpointed under the contract name and the hash of the
// bytes, so resuming a failed deployment skips binaries it already uploaded
// (no account read, no transaction), while a rebuilt binary has a new hash and
// is uploaded again.
export async function uploadWasm(
    server: Pick<Rpc.Server, 'getAccount'> & Parameters<typeof sendTx>[0],
    wasmPath: string,
    account: Keypair,
    networkPassphrase: string,
    contractName: string = path.basename(wasmPath).replace(/(\.optimized)?\.wasm$/, ''),
): Promise<Buffer> {
    const resolvedPath = resolveWasmPath(wasmPath);
    const wasm = await fs.readFile(resolvedPath);
    const wasmHash = computeWasmHash(wasm);

    const uploaded = await step(uploadStepKey(contractName, wasmHash), async () => {
        console.log(`  uploading ${path.basename(resolvedPath)} (hash ${wasmHash.toString('hex').slice(0, 12)}…)`);

        const source = await server.getAccount(account.publicKey());
        const tx = new TransactionBuilder(source, { fee: '100000', networkPassphrase })
            .addOperation(Operation.uploadContractWasm({ wasm }))
            .setTimeout(30)
            .build();

        await sendTx(server, tx, account);
        return wasmHash.toString('hex');
    });
    return Buffer.from(uploaded, 'hex');
}

// Instantiate a contract from an uploaded WASM hash. Returns the new contract ID.
async function createInstance(
    server: Rpc.Server,
    wasmHash: Buffer,
    salt: Buffer,
    account: Keypair,
    networkPassphrase: string,
): Promise<string> {
    return step(`create:${salt.toString('hex')}`, async () => {
        const source = await server.getAccount(account.publicKey());
        const tx = new TransactionBuilder(source, { fee: '100000', networkPassphrase })
            .addOperation(
                Operation.createCustomContract({
                    address: Address.fromString(account.publicKey()),
                    wasmHash,
                    salt,
                }),
            )
            .setTimeout(30)
            .build();

        const result = await sendTx(server, tx, account);
        return extractContractId(result.resultMetaXdr);
    });
}

// Call a contract function with positional arguments.
//
// The account read and transaction build happen inside the checkpointed step,
// so a resumed deployment makes no RPC call for an invocation it already ran.
export async function invoke(
    server: Pick<Rpc.Server, 'getAccount'> & Parameters<typeof sendTx>[0],
    contractId: string,
    method: string,
    args: unknown[],
    account: Keypair,
    networkPassphrase: string,
): Promise<void> {
    await step(`invoke:${contractId}:${method}`, async () => {
        const source = await server.getAccount(account.publicKey());
        const tx = new TransactionBuilder(source, { fee: '100000', networkPassphrase })
            .addOperation(
                Operation.invokeHostFunction({
                    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
                        new xdr.InvokeContractArgs({
                            contractAddress: Address.fromString(contractId).toScAddress(),
                            functionName: method,
                            args: args.map(arg => nativeToScVal(arg)),
                        }),
                    ),
                    auth: [],
                }),
            )
            .setTimeout(30)
            .build();

        await sendTx(server, tx, account);
        return 'done';
    });
}

/**
 * Points the checkpoint helpers at a state file, or clears them with `null`
 * (every step then runs). For tests, and for `main()`.
 */
export const setResumeState = (next: { state: DeployState; path: string } | null): void => {
    resumeState = next;
};

export interface DeployedContracts {
    nftContractId: string;
    poolContractId: string;
    managerContractId: string;
    govContractId: string;
    poolTokenAddress: string;
}

export function buildFrontendEnvBlock(
    network: string,
    contracts: Pick<DeployedContracts, 'nftContractId' | 'poolContractId' | 'managerContractId' | 'govContractId'>,
    date: Date = new Date(),
): string {
    return [
        ``,
        `# RemitLend contracts — ${network} — ${date.toISOString()}`,
        `NEXT_PUBLIC_NFT_CONTRACT_ID=${contracts.nftContractId}`,
        `NEXT_PUBLIC_POOL_CONTRACT_ID=${contracts.poolContractId}`,
        `NEXT_PUBLIC_MANAGER_CONTRACT_ID=${contracts.managerContractId}`,
        `NEXT_PUBLIC_GOVERNANCE_CONTRACT_ID=${contracts.govContractId}`,
    ].join('\n');
}

export function buildBackendEnvBlock(
    network: string,
    contracts: DeployedContracts,
    date: Date = new Date(),
): string {
    return [
        ``,
        `# RemitLend contracts — ${network} — ${date.toISOString()}`,
        `LOAN_MANAGER_CONTRACT_ID=${contracts.managerContractId}`,
        `LENDING_POOL_CONTRACT_ID=${contracts.poolContractId}`,
        `REMITTANCE_NFT_CONTRACT_ID=${contracts.nftContractId}`,
        `MULTISIG_GOVERNANCE_CONTRACT_ID=${contracts.govContractId}`,
        `POOL_TOKEN_ADDRESS=${contracts.poolTokenAddress}`,
    ].join('\n');
}

async function main() {
    const network = process.argv[2] || 'testnet';
    const settings = await resolveDeploySettings(network);
    const { config, secretKey } = settings;
    // WASM paths in the config are relative to the config file's directory.
    const configDir = path.dirname(settings.configPath);

    const account = Keypair.fromSecret(secretKey);
    // Fall back to the deployer's own key when admin is not set in config.
    const adminAddr = resolveAdminAddress(config.admin, account.publicKey());

    const statePath = path.join(__dirname, `.deploy-state.${network}.json`);
    setResumeState({
        path: statePath,
        state: (await fs.pathExists(statePath)) ? await fs.readJson(statePath) : {},
    });

    const server = new Rpc.Server(settings.rpcUrl);
    const passphrase = settings.networkPassphrase;

    console.log(`\nRemitLend deployment → ${network}`);
    console.log(`config: ${settings.configPath}`);
    console.log(`rpc   : ${settings.rpcUrl}`);
    console.log(`admin : ${adminAddr}`);
    console.log(`token : ${config.token}\n`);

    // ── 1. Upload all WASM binaries ─────────────────────────────────────────────
    console.log('[1/4] Uploading WASM binaries…');
    const nftWasmHash = await uploadWasm(
        server,
        path.resolve(configDir, config.contracts.remittance_nft.wasm),
        account,
        passphrase,
        'remittance_nft',
    );
    const poolWasmHash = await uploadWasm(
        server,
        path.resolve(configDir, config.contracts.lending_pool.wasm),
        account,
        passphrase,
        'lending_pool',
    );
    const managerWasmHash = await uploadWasm(
        server,
        path.resolve(configDir, config.contracts.loan_manager.wasm),
        account,
        passphrase,
        'loan_manager',
    );
    const govWasmHash = await uploadWasm(
        server,
        path.resolve(configDir, config.contracts.multisig_governance.wasm),
        account,
        passphrase,
        'multisig_governance',
    );

    // ── 2. Instantiate contracts ────────────────────────────────────────────────
    console.log('\n[2/4] Creating contract instances…');

    console.log('  RemittanceNFT');
    const nftContractId = await createInstance(server, nftWasmHash, contractSalt('nft'), account, passphrase);
    console.log(`    → ${nftContractId}`);

    console.log('  LendingPool');
    const poolContractId = await createInstance(server, poolWasmHash, contractSalt('pool'), account, passphrase);
    console.log(`    → ${poolContractId}`);

    console.log('  LoanManager');
    const managerContractId = await createInstance(server, managerWasmHash, contractSalt('manager'), account, passphrase);
    console.log(`    → ${managerContractId}`);

    console.log('  Governance');
    const govContractId = await createInstance(server, govWasmHash, contractSalt('governance'), account, passphrase);
    console.log(`    → ${govContractId}`);

    // ── 3. Initialize in dependency order ──────────────────────────────────────
    //
    // Ordering constraints:
    //   a. NFT must be initialized before authorize_minter can be called.
    //   b. authorize_minter(LoanManager) must run BEFORE LoanManager.initialize,
    //      because LoanManager.initialize asserts it is already an authorized minter.
    //   c. LendingPool has no dependency on NFT or LoanManager at init time.
    //   d. LoanManager.initialize takes (nft, pool, token, admin) so both NFT and
    //      Pool addresses must be known first.
    //   e. Governance.initialize takes (admin, targets). It governs every
    //      RemitLend protocol contract that maintains an admin role: LendingPool,
    //      LoanManager, and RemittanceNFT. Target selection must match the Admin API:
    //      each target exposes propose_admin(new_admin: Address), ccept_admin(),
    //      and set_admin(new_admin: Address). At deploy time, each target proposes
    //      Governance as its admin and Governance.accept_target_admins completes the
    //      handover. When finalize_admin_transfer runs, Governance cross-invokes
    //      propose_admin(new_admin) on all targets, which the new admin completes
    //      by calling ccept_admin().
    //   f. set_loan_manager on NFT and Pool must run AFTER LoanManager exists
    //      but BEFORE the governance handover, since both calls require the
    //      current admin and post-handover only Governance can authorize them.

    //
    console.log('\n[3/4] Initializing contracts…');

    // NFT
    console.log('  NFT.initialize');
    await invoke(server, nftContractId, 'initialize', [adminAddr], account, passphrase);

    // Authorize LoanManager as minter BEFORE LoanManager.initialize checks for it.
    console.log('  NFT.authorize_minter(LoanManager)');
    await invoke(server, nftContractId, 'authorize_minter', [managerContractId], account, passphrase);

    // LendingPool
    console.log('  LendingPool.initialize');
    await invoke(server, poolContractId, 'initialize', [adminAddr], account, passphrase);

    // LoanManager — validates minter authorization on-chain during this call.
    console.log('  LoanManager.initialize');
    await invoke(
        server,
        managerContractId,
        'initialize',
        [nftContractId, poolContractId, config.token, adminAddr],
        account,
        passphrase,
    );

    // Register LoanManager on RemittanceNFT so the anti-credit-wash transfer
    // guard is active. Without this, transfer() skips the active-loan check
    // and defaulting borrowers can wash reputation to a clean address.
    console.log('  NFT.set_loan_manager(LoanManager)');
    await invoke(server, nftContractId, 'set_loan_manager', [managerContractId], account, passphrase);

    // Register LoanManager on LendingPool so approve_loan / refinance_loan can
    // disburse liquidity via the pool-authorized disburse_loan entrypoint.
    console.log('  LendingPool.set_loan_manager(LoanManager)');
    await invoke(server, poolContractId, 'set_loan_manager', [managerContractId], account, passphrase);

    // Governance — targets every RemitLend contract with an admin role.
    const governedContractIds = [poolContractId, managerContractId, nftContractId];
    console.log('  Governance.initialize(targets=LendingPool,LoanManager,RemittanceNFT)');
    await invoke(
        server,
        govContractId,
        'initialize',
        [adminAddr, governedContractIds.map(id => Address.fromString(id))],
        account,
        passphrase,
    );

    for (const contractId of governedContractIds) {
        console.log(`  ${contractId}.propose_admin(Governance)`);
        await invoke(server, contractId, 'propose_admin', [Address.fromString(govContractId)], account, passphrase);
    }
    console.log('  Governance.accept_target_admins');
    await invoke(server, govContractId, 'accept_target_admins', [], account, passphrase);

    // ── 4. Persist contract IDs ─────────────────────────────────────────────────
    console.log('\n[4/4] Writing contract addresses to .env files…');

    const contracts: DeployedContracts = {
        nftContractId,
        poolContractId,
        managerContractId,
        govContractId,
        poolTokenAddress: config.token,
    };

    const frontendEnvBlock = buildFrontendEnvBlock(network, contracts);
    const backendEnvBlock = buildBackendEnvBlock(network, contracts);

    await upsertEnvFile(path.join(__dirname, '../frontend/.env.local'), frontendEnvBlock);
    await upsertEnvFile(path.join(__dirname, '../backend/.env'), backendEnvBlock);
    await fs.remove(statePath);

    console.log('\nDeployment complete.');
    console.log(`  RemittanceNFT  : ${nftContractId}`);
    console.log(`  LendingPool    : ${poolContractId}`);
    console.log(`  LoanManager    : ${managerContractId}`);
    console.log(`  Governance     : ${govContractId}`);
    console.log(`  PoolToken      : ${config.token}`);
    console.log('\nNote: Contract addresses and POOL_TOKEN_ADDRESS written to backend/.env satisfy backend/src/config/env.ts validation.');
}

if (require.main === module) {
    main().catch(error => {
        console.error('\nDeployment failed:', error instanceof Error ? error.message : error);
        process.exit(1);
    });
}

