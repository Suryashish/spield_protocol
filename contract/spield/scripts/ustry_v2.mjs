// Shared plumbing for the USTRY v2 stack (spield-ustry-series + SEP-40 feed).
// Keys are never in code: a signer is either an S… secret in an environment variable or a named
// `stellar keys` identity on the operator machine.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const PROFILES = Object.freeze({
  testnet: {
    rpc: 'https://soroban-testnet.stellar.org',
    passphrase: Networks.TESTNET,
    reader: 'GDXHBXYT23MUJWOKNZLTRBYJA2H6LDIL2DVHJCVITEFKQK5QUT2LPBJF', // any funded account; simulation only
    // Etherfuse sandbox USTRY (issuer GC3CW7…) — no RedStone feed exists for it.
    asset: 'CCUGMX7HX6CH6T4XNPALQ7HCVU37RLUNHAYNSAIALTPFHFQVIRIHALBC',
    oracle: null, // deployed: spield-ustry-nav
    // cap: unsplit receipts; split_cap: backing behind PT/YT (USTRY-ISSUES #11). 1,000 USTRY each.
    params: { max_age: 46_800, grace: 3 * 86_400, max_apr_bps: 2_000, cap: '10000000000', split_cap: '10000000000', window: 16 },
    nav: { min_interval: 3_600, max_move_bps: 500 },
    term: 30 * 86_400,
    oracleWasm: null, // our own spield-ustry-nav; its hash is recorded at deploy
    horizon: 'https://horizon-testnet.stellar.org',
  },
  mainnet: {
    rpc: 'https://mainnet.sorobanrpc.com',
    passphrase: Networks.PUBLIC,
    reader: 'GCXYXZHRDYGY56JTAQX4EKURGGJLIW2RSIMFADVS5BDK3AT6GZWPLUFY', // any funded account; simulation only
    // Genuine USTRY SAC and RedStone's SEP-40 wrapper, as verified in research/ustry/README.md.
    asset: 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR',
    oracle: 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF',
    // Guarded-launch profile (proper-test-of-ustry.md §8.6):
    //  * max_apr_bps 800 — a bad RedStone print can move at most ~0.36% of PT principal to YT on a
    //    30-day term (2000 allowed 1.32%). USTRY NAV grows ~3.6%/yr, so 8% leaves 2x headroom.
    //  * max_age 90,000 s (25 h) — RedStone's 12 h heartbeat lands at 43,210–43,220 s, so 13 h left
    //    only ~1 h before one late print closed entry. A stale split is zero-sum within the
    //    splitter's own PT/YT, so the wider window costs other holders nothing.
    //  * split_cap 1,000 USTRY of backing behind PT/YT: what YT buys and pool depth draw on. Raise
    //    only together with pool depth (MN-L2).
    //  * cap 1,000 USTRY of unsplit receipts, a separate bucket (USTRY-ISSUES #11) so parked
    //    receipts cannot close minting. Receipts never reach the pool. Total at risk is the sum.
    params: { max_age: 90_000, grace: 7 * 86_400, max_apr_bps: 800, cap: '10000000000', split_cap: '10000000000', window: 16 },
    nav: null,
    term: 30 * 86_400,
    // RedStone SEP-40 wrapper code as verified on 2026-10-25 and again on 2026-11-21. The keeper
    // alerts if it changes: the owner can swap it without a timelock.
    oracleWasm: '5700be217a7b5d91324bdc529fd1e8047c275647c9c576aaa5a2ca46f64fd04a',
    // RedStone's owner can repoint a feed (update_feed / remove_feed) or hand the contract to another
    // owner with no code change and no timelock, so the code hash alone does not cover it
    // (USTRY-ISSUES.md #16). The keeper alerts if the AssetToFeed mapping for the USTRY SAC or the
    // instance owner differs from these, both read on chain on 2026-11-22 (probe_ustry_oracle.mjs).
    oracleFeed: 'USTRY',
    oracleOwner: 'GCXYXZHRDYGY56JTAQX4EKURGGJLIW2RSIMFADVS5BDK3AT6GZWPLUFY',
    // Etherfuse's public mainnet NAV (the endpoint probe_ustry_oracle.mjs reads). The keeper compares
    // RedStone's lastprice with it. The testnet sandbox NAV is what our own relay publishes, so
    // there is nothing independent to compare on testnet.
    navApi: 'https://api.etherfuse.com/lookup/tokens/cost/ustry',
    horizon: 'https://horizon.stellar.org',
  },
});

export function profile(network) {
  const p = PROFILES[network];
  if (!p) throw new Error(`Unknown network "${network}" (testnet | mainnet)`);
  return p;
}

/** `env:NAME` reads an S… secret from the environment; anything else is a `stellar keys` name. */
export function keypair(spec) {
  if (!spec) throw new Error('No signer given');
  if (spec.startsWith('env:')) {
    const secret = process.env[spec.slice(4)];
    if (!secret) throw new Error(`Environment variable ${spec.slice(4)} is empty`);
    return Keypair.fromSecret(secret.trim());
  }
  const secret = execFileSync('stellar', ['keys', 'secret', spec], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return Keypair.fromSecret(secret);
}

export const address = (v) => new Address(v).toScVal();
export const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
export const u64 = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
export const u32 = (v) => nativeToScVal(Number(v), { type: 'u32' });
/** SEP-40 `Asset::Stellar(address)`. */
export const stellarAsset = (v) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(v).toScVal()]);
export const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function client(network) {
  const p = profile(network);
  const server = new rpc.Server(p.rpc);
  async function checkNetwork() {
    const n = await server.getNetwork();
    if (n.passphrase !== p.passphrase) throw new Error(`RPC ${p.rpc} is not ${network}`);
  }
  async function view(contract, method, args = [], source) {
    await checkNetwork();
    const tx = new TransactionBuilder(new Account(source ?? p.reader, '0'), {
      fee: '100',
      networkPassphrase: p.passphrase,
    })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error.split('\n')[0]}`);
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }
  /** Simulate, sign, submit and wait. Returns { hash, value }. Never replays an uncertain send. */
  async function send(kp, contract, method, args = []) {
    await checkNetwork();
    const source = await server.getAccount(kp.publicKey());
    const tx = new TransactionBuilder(source, { fee: '1000', networkPassphrase: p.passphrase })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(120)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error.split('\n')[0]}`);
    const ready = rpc.assembleTransaction(tx, sim).build();
    ready.sign(kp);
    const sent = await server.sendTransaction(ready);
    if (!['PENDING', 'DUPLICATE'].includes(sent.status))
      throw new Error(`${method}: not accepted (${sent.status})`);
    for (let n = 0; n < 40; n++) {
      const r = await server.getTransaction(sent.hash);
      if (r.status === 'SUCCESS')
        return { hash: sent.hash, value: r.returnValue ? scValToNative(r.returnValue) : null };
      if (r.status === 'FAILED') throw new Error(`${method}: transaction ${sent.hash} failed`);
      await sleep(1500);
    }
    throw new Error(`${method}: ${sent.hash} still unconfirmed — check it before retrying`);
  }
  /**
   * Simulate, sign, submit and wait for any host-function operation (upload, create, invoke).
   * Returns { hash, value }. Never replays an uncertain send.
   */
  async function invoke(kp, operation, label = 'operation') {
    await checkNetwork();
    const source = await server.getAccount(kp.publicKey());
    const tx = new TransactionBuilder(source, { fee: '1000', networkPassphrase: p.passphrase })
      .addOperation(operation)
      .setTimeout(120)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${label}: ${sim.error.split('\n')[0]}`);
    const ready = rpc.assembleTransaction(tx, sim).build();
    ready.sign(kp);
    const sent = await server.sendTransaction(ready);
    if (!['PENDING', 'DUPLICATE'].includes(sent.status))
      throw new Error(`${label}: not accepted (${sent.status})`);
    for (let n = 0; n < 40; n++) {
      const r = await server.getTransaction(sent.hash);
      if (r.status === 'SUCCESS')
        return { hash: sent.hash, value: r.returnValue ? scValToNative(r.returnValue) : null };
      if (r.status === 'FAILED') throw new Error(`${label}: transaction ${sent.hash} failed`);
      await sleep(1500);
    }
    throw new Error(`${label}: ${sent.hash} still unconfirmed — check it before retrying`);
  }
  /** Install WASM bytes (idempotent on chain). Returns the hex hash. */
  async function upload(kp, wasm) {
    const r = await invoke(kp, Operation.uploadContractWasm({ wasm }), 'upload');
    return Buffer.from(r.value).toString('hex');
  }
  /** Instantiate `wasmHash` with constructor `args` (ScVals). Returns the C… address. */
  async function create(kp, wasmHash, args = []) {
    const r = await invoke(
      kp,
      Operation.createCustomContract({
        address: new Address(kp.publicKey()),
        wasmHash: Buffer.from(wasmHash, 'hex'),
        salt: randomBytes(32),
        constructorArgs: args,
      }),
      'create',
    );
    if (!/^C[A-Z2-7]{55}$/.test(r.value)) throw new Error(`create: unexpected result ${r.value}`);
    return r.value;
  }
  async function ledgerTime() {
    const l = await server.getLatestLedger();
    const tx = await fetch(
      network === 'testnet'
        ? `https://horizon-testnet.stellar.org/ledgers/${l.sequence}`
        : `https://horizon.stellar.org/ledgers/${l.sequence}`,
    ).then((r) => r.json());
    return Math.floor(Date.parse(tx.closed_at) / 1000);
  }
  /**
   * The code a contract is actually running, read from its on-chain instance entry, plus how long
   * that entry lives. `{ wasmHash: hex, liveUntil: ledger, latest: ledger }`.
   */
  async function contractInfo(contractId) {
    await checkNetwork();
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        // A value in some stellar-base builds, a factory in others.
        durability:
          typeof xdr.ContractDataDurability.persistent === 'function'
            ? xdr.ContractDataDurability.persistent()
            : xdr.ContractDataDurability.persistent,
      }),
    );
    const r = await server.getLedgerEntries(key);
    const e = r.entries?.[0];
    if (!e) throw new Error(`${contractId}: no contract instance on chain`);
    // stellar-sdk ≥17 exposes XDR as plain properties (`.value`, `.instance`, `.wasmHash`);
    // older builds use accessor methods. Support both so an SDK bump cannot silently skip this.
    let wasmHash;
    if (typeof e.val.contractData === 'function') {
      const exe = e.val.contractData().val().instance().executable();
      if (exe.switch().name !== 'contractExecutableWasm')
        throw new Error(`${contractId}: not a WASM contract (${exe.switch().name})`);
      wasmHash = Buffer.from(exe.wasmHash()).toString('hex');
    } else {
      const exe = e.val.value?.val?.instance?.executable;
      if (!exe?.wasmHash) throw new Error(`${contractId}: not a WASM contract (${exe?.type ?? 'unknown'})`);
      wasmHash = Buffer.from(exe.wasmHash.value ?? exe.wasmHash).toString('hex');
    }
    if (!/^[0-9a-f]{64}$/.test(wasmHash)) throw new Error(`${contractId}: unreadable code hash`);
    return {
      wasmHash,
      liveUntil: e.liveUntilLedgerSeq,
      latest: r.latestLedger,
    };
  }
  /** Horizon account record, or null if the account does not exist. */
  async function account(g) {
    const res = await fetch(`${p.horizon}/accounts/${g}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Horizon ${res.status} for ${g}`);
    return res.json();
  }
  return { server, view, send, invoke, upload, create, ledgerTime, contractInfo, account, profile: p };
}

/**
 * Whether a Horizon account record is a real multisig for Soroban admin calls (USTRY-ISSUES.md #3).
 *
 * Two thresholds matter. `require_auth` for a classic account uses the MEDIUM threshold, so the
 * admin calls need `med`. Changing signers or thresholds (SetOptions) needs the HIGH threshold, so
 * whoever can reach `high` alone can rewrite the signer set and take the account whatever `med` says.
 * An account with three weight-1 signers, med 2 and high 1 therefore looks like a 2-of-3 but is
 * really one key. The account passes only if ALL of these hold:
 *   - at least two active signers, all plain ed25519 keys (the master key counts like any other)
 *   - high >= med
 *   - no single signer, the master key included, reaches med, and none reaches high
 *   - at least two distinct keys are needed to reach high (and to reach med)
 *   - the signers together can reach both thresholds, so the account is not locked
 * Returns `{ ok, reason, failures, signers, threshold (med), high, minForMed, minForHigh }`.
 */
export function multisigReport(acct) {
  if (!acct) return { ok: false, reason: 'account does not exist', failures: ['account does not exist'] };
  const signers = (acct.signers ?? []).filter((s) => s.weight > 0);
  // A threshold of 0 still needs one valid signature, so it behaves as 1.
  const med = Math.max(1, Number(acct.thresholds?.med_threshold ?? 0));
  const high = Math.max(1, Number(acct.thresholds?.high_threshold ?? 0));
  const weights = signers.map((s) => s.weight).sort((a, b) => b - a);
  const heaviest = weights[0] ?? 0;
  const total = weights.reduce((n, w) => n + w, 0);
  const keysNeeded = (t) => {
    let sum = 0;
    for (const [i, w] of weights.entries()) if ((sum += w) >= t) return i + 1;
    return Infinity;
  };
  const minForMed = keysNeeded(med);
  const minForHigh = keysNeeded(high);
  const failures = [];
  const odd = signers.filter((s) => s.type !== undefined && s.type !== 'ed25519_public_key');
  if (signers.length < 2) failures.push(`${signers.length} active signer(s)`);
  if (odd.length) failures.push(`${odd.length} signer(s) are not plain ed25519 keys (${odd.map((s) => s.type).join(', ')})`);
  if (high < med) failures.push(`high threshold ${high} is below the medium threshold ${med}: signer changes need less than admin calls`);
  if (heaviest >= med) failures.push(`one key (weight ${heaviest}) meets the medium threshold ${med}`);
  if (heaviest >= high) failures.push(`one key (weight ${heaviest}) meets the high threshold ${high}, so it can change the signers and take the account`);
  if (total < med || total < high) failures.push(`signers total ${total}, below threshold med ${med} / high ${high}: unusable`);
  if (signers.length >= 2 && total >= high && minForHigh < 2) failures.push('fewer than two keys are needed to reach the high threshold');
  const ok = failures.length === 0;
  return {
    ok,
    reason: ok
      ? `${signers.length} signers, medium threshold ${med}, high threshold ${high} (${minForMed} keys for medium, ${minForHigh} for high)`
      : failures.join('; '),
    failures,
    signers,
    threshold: med,
    high,
    minForMed,
    minForHigh,
  };
}
