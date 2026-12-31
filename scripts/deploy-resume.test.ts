import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { Account, Keypair, StrKey } from '@stellar/stellar-sdk';
import {
    computeWasmHash,
    invoke,
    resolveDeploySettings,
    setResumeState,
    uploadStepKey,
    uploadWasm,
} from './deploy';

const PASSPHRASE = 'Test SDF Network ; September 2015';
const account = Keypair.random();
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));

/** An RPC server stub that records each call and confirms every transaction. */
function fakeServer() {
    const calls: string[] = [];
    let sequence = 1;
    return {
        calls,
        getAccount: async (publicKey: string) => {
            calls.push('getAccount');
            return new Account(publicKey, String(sequence++));
        },
        simulateTransaction: async () => {
            calls.push('simulateTransaction');
            return {} as never;
        },
        prepareTransaction: async (tx: { sign: (kp: Keypair) => void }) => {
            calls.push('prepareTransaction');
            return tx as never;
        },
        sendTransaction: async () => {
            calls.push('sendTransaction');
            return { status: 'PENDING', hash: 'abc' } as never;
        },
        getTransaction: async () => {
            calls.push('getTransaction');
            return { status: 'SUCCESS' } as never;
        },
    };
}

let dir: string;
let statePath: string;
let state: Record<string, string>;
const quiet = { log: console.log };

beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-resume-'));
    statePath = path.join(dir, '.deploy-state.testnet.json');
    state = {};
    setResumeState({ state, path: statePath });
    console.log = () => {};
});

afterEach(async () => {
    console.log = quiet.log;
    setResumeState(null);
    await fs.remove(dir);
});

test('invoke() makes no RPC call for an invocation already in the state file', async () => {
    const server = fakeServer();
    state[`invoke:${CONTRACT_ID}:initialize`] = 'done';

    await invoke(server as never, CONTRACT_ID, 'initialize', [], account, PASSPHRASE);

    assert.deepEqual(server.calls, []);
});

test('invoke() reads the account inside the step and records it as done', async () => {
    const server = fakeServer();

    await invoke(server as never, CONTRACT_ID, 'initialize', [], account, PASSPHRASE);

    assert.equal(server.calls[0], 'getAccount');
    assert.ok(server.calls.includes('sendTransaction'));
    assert.equal((await fs.readJson(statePath))[`invoke:${CONTRACT_ID}:initialize`], 'done');
});

test('uploadWasm() checkpoints by contract name and WASM hash', async () => {
    const wasmPath = path.join(dir, 'lending_pool.wasm');
    const bytes = Buffer.from('fake wasm bytes');
    await fs.writeFile(wasmPath, bytes);
    const server = fakeServer();

    const hash = await uploadWasm(server as never, wasmPath, account, PASSPHRASE, 'lending_pool');

    assert.deepEqual(hash, computeWasmHash(bytes));
    const key = uploadStepKey('lending_pool', hash);
    assert.equal(key, `upload:lending_pool:${hash.toString('hex')}`);
    assert.equal((await fs.readJson(statePath))[key], hash.toString('hex'));
    assert.equal(server.calls.filter(call => call === 'sendTransaction').length, 1);
});

test('uploadWasm() skips an upload already recorded on resume', async () => {
    const wasmPath = path.join(dir, 'loan_manager.optimized.wasm');
    const bytes = Buffer.from('already uploaded');
    await fs.writeFile(wasmPath, bytes);
    const hash = computeWasmHash(bytes);
    state[uploadStepKey('loan_manager', hash)] = hash.toString('hex');
    const server = fakeServer();

    const result = await uploadWasm(server as never, wasmPath, account, PASSPHRASE);

    // The default name drops `.optimized.wasm`, so it matches the recorded key.
    assert.deepEqual(result, hash);
    assert.deepEqual(server.calls, []);
});

test('uploadWasm() uploads again when the WASM was rebuilt', async () => {
    const wasmPath = path.join(dir, 'remittance_nft.wasm');
    const oldHash = computeWasmHash(Buffer.from('old build'));
    state[uploadStepKey('remittance_nft', oldHash)] = oldHash.toString('hex');
    await fs.writeFile(wasmPath, Buffer.from('new build'));
    const server = fakeServer();

    const result = await uploadWasm(server as never, wasmPath, account, PASSPHRASE, 'remittance_nft');

    assert.notDeepEqual(result, oldHash);
    assert.ok(server.calls.includes('sendTransaction'));
});

test('resolveDeploySettings() requires SECRET_KEY and reads the default config', async () => {
    await assert.rejects(resolveDeploySettings('testnet', {}), /SECRET_KEY environment variable is required/);

    const settings = await resolveDeploySettings('testnet', { SECRET_KEY: 'S-test' });
    assert.equal(settings.configPath, path.join(__dirname, 'deploy-config.json'));
    assert.equal(settings.rpcUrl, 'https://soroban-testnet.stellar.org');
    assert.equal(settings.networkPassphrase, PASSPHRASE);
    assert.equal(settings.secretKey, 'S-test');
});

test('resolveDeploySettings() honours DEPLOY_CONFIG_PATH, SOROBAN_RPC_URL and SOROBAN_NETWORK_PASSPHRASE', async () => {
    const configPath = path.join(dir, 'custom-config.json');
    await fs.writeJson(configPath, {
        staging: {
            rpcUrl: 'https://rpc.from-config.example',
            networkPassphrase: 'Config passphrase',
            token: 'CTOKEN',
            contracts: {},
        },
    });

    const fromFile = await resolveDeploySettings('staging', {
        SECRET_KEY: 'S-test',
        DEPLOY_CONFIG_PATH: configPath,
    });
    assert.equal(fromFile.configPath, configPath);
    assert.equal(fromFile.rpcUrl, 'https://rpc.from-config.example');
    assert.equal(fromFile.networkPassphrase, 'Config passphrase');

    const overridden = await resolveDeploySettings('staging', {
        SECRET_KEY: 'S-test',
        DEPLOY_CONFIG_PATH: configPath,
        SOROBAN_RPC_URL: 'https://rpc.from-env.example',
        SOROBAN_NETWORK_PASSPHRASE: 'Env passphrase',
    });
    assert.equal(overridden.rpcUrl, 'https://rpc.from-env.example');
    assert.equal(overridden.networkPassphrase, 'Env passphrase');
});

test('resolveDeploySettings() names a missing config file or network', async () => {
    await assert.rejects(
        resolveDeploySettings('testnet', { SECRET_KEY: 'S', DEPLOY_CONFIG_PATH: path.join(dir, 'nope.json') }),
        /Deploy config not found/,
    );
    await assert.rejects(resolveDeploySettings('moonnet', { SECRET_KEY: 'S' }), /No config for network: moonnet/);
});
