// Deploys a USTRY v2 series: [spield-ustry-nav on testnet] + spield-ustry-series + 3 claim tokens.
//
//   node deploy_ustry_v2.mjs testnet --admin alice425 --publisher ustry-publisher --label series-2
//   node deploy_ustry_v2.mjs testnet --admin alice425 --publisher ustry-publisher --label fixture --fixture
//   node deploy_ustry_v2.mjs mainnet --admin <key> --label series-1 --confirm-mainnet \
//                              --handoff-admin <multisig G…>
//
// Mainnet requires `--handoff-admin`: an account no single key controls. The deploy key proposes
// it as admin after verification; the multisig then accepts with `ustry_admin_accept.mjs`.
//
// Order of work (USTRY-ISSUES.md #3, #4, #13): everything that can be checked without a transaction
// is checked first. Nothing is deployed until
//   1. the local WASMs hash to lines of pinned-wasm/ustry-v2-release/SHA256SUMS (--allow-unpinned is
//      testnet only). The pin proves which build is deployed, so this machine's rustc is only
//      printed; the compiler matters when FILLING the manifest (node ustry_release.mjs fill),
//   2. on mainnet, RedStone's code hash, USTRY feed mapping, owner and TTL match the record, and
//   3. the --handoff-admin account passes the multisig check (medium AND high threshold).
// Each contract's on-chain code hash is then compared with the pinned hash right after it is
// created and before `bind_tokens`; a scheduled upgrade blocks the handoff proposal.
//
// Resumable: each step is journalled (privately, under ~/.spield) before the next starts, so a
// crash never deploys a second copy. The result is verified on chain, then written to
// frontend/src/lib/ustry-v2-<network>-<label>.json for the app.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fetchNav } from './ustry_nav.mjs';
import { assertNoPendingUpgrades, assertRedstoneReady, stackTargets } from './ustry_guards.mjs';
import { prepay } from './prepay_ttl.mjs';
import { assertReleaseBuild } from './ustry_release.mjs';
import { address, client, json, keypair, multisigReport, stellarAsset, u32 } from './ustry_v2.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const network = process.argv[2];
const arg = (n, f) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : f;
};
const flag = (n) => process.argv.includes(`--${n}`);
const adminKey = arg('admin');
const publisherKey = arg('publisher');
const label = arg('label');
const fixture = flag('fixture');
if (!adminKey || !label) throw new Error('--admin and --label are required');
if (network === 'mainnet' && !flag('confirm-mainnet'))
  throw new Error('Mainnet deploys spend real XLM: pass --confirm-mainnet once you have reviewed the plan');
if (network === 'mainnet' && fixture) throw new Error('Fixtures are testnet-only');
// The deploying key is a hot key. On mainnet the series is handed to a multisig right after it is
// verified (proper-test-of-ustry.md M-3): propose here, `ustry_admin_accept.mjs` to accept.
const handoff = arg('handoff-admin');
if (handoff && !/^G[A-Z2-7]{55}$/.test(handoff)) throw new Error('--handoff-admin must be a G… account');
if (network === 'mainnet' && !handoff && !flag('single-key-admin'))
  throw new Error('Mainnet needs --handoff-admin <multisig G…> (or --single-key-admin to accept the risk)');
const c = client(network);
const p = c.profile;
const admin = keypair(adminKey);
if (handoff && handoff === admin.publicKey()) throw new Error('--handoff-admin must not be the deploying key');

// ---------------------------------------------------------------- pre-flight: no transaction yet
const wasm = (name) => path.join(root, 'target/wasm32v1-none/release', `${name}.wasm`);
const wasmNames = ['spield_ustry_series', 'spield_rwa_token', ...(p.oracle ? [] : ['spield_ustry_nav'])];
// 1. The build is the pinned release build (its hash is in SHA256SUMS; the local toolchain is informational).
const { hashes: pinned } = assertReleaseBuild({
  root,
  network,
  wasmPaths: wasmNames.map(wasm),
  optionalNames: ['spield_ustry_nav.wasm'], // testnet-only feed; checked only if SHA256SUMS lists it
  allowUnpinned: flag('allow-unpinned'),
  needStellarCli: true,
});
const hash = (name) => pinned[`${name}.wasm`];
// 2. The oracle is the one we reviewed, will outlive the deploy, and still maps USTRY to its feed.
if (network === 'mainnet') {
  const rs = await assertRedstoneReady(c);
  console.log(`RedStone ${p.oracle}: code ${rs.wasmHash.slice(0, 12)}…, feed ${rs.mapping}, owner ${rs.owner}`);
}
// 3. The handoff account is a real multisig: no single key reaches medium or high.
if (handoff) {
  const report = multisigReport(await c.account(handoff));
  console.log(`handoff admin ${handoff}: ${report.reason}`);
  if (!report.ok && network === 'mainnet')
    throw new Error(`--handoff-admin is not a usable multisig: ${report.reason}`);
}

const journalDir = path.join(os.homedir(), '.spield');
fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
const journalFile = path.join(journalDir, `ustry-v2-${network}-${label}.json`);
const j = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile, 'utf8')) : {};
const save = () => fs.writeFileSync(journalFile, json(j), { mode: 0o600 });

/**
 * Deploy one contract, or reuse the one the journal already holds, and prove it runs the pinned
 * code: its on-chain hash must equal the hash of the WASM that SHA256SUMS pins. The check runs
 * right after creation and on every re-run, always before `bind_tokens`. A wrong build stays in the
 * journal so a re-run fails again instead of paying for a second deploy; clear the journal by hand
 * only after reading why it failed.
 */
async function deploy(step, name, ctor) {
  if (!j[step]) {
    const out = execFileSync(
      'stellar',
      [
        'contract', 'deploy', '--wasm', wasm(name), '--source-account', adminKey,
        '--rpc-url', p.rpc, '--network-passphrase', p.passphrase, '--', ...ctor,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    ).trim().split('\n').at(-1);
    if (!/^C[A-Z2-7]{55}$/.test(out)) throw new Error(`${step}: unexpected deploy output ${out}`);
    j[step] = out;
    save();
    console.log(`${step}: ${out}`);
  }
  const onChain = (await c.contractInfo(j[step])).wasmHash;
  if (onChain !== hash(name))
    throw new Error(
      `${step} ${j[step]} runs code ${onChain}, not the pinned ${name} ${hash(name)}. ` +
        'Nothing irreversible has run (no bind_tokens). Do not use this contract.',
    );
  return j[step];
}

const now = await c.ledgerTime();
j.expiry ??= fixture ? now + 20 * 60 : now + p.term;
save();
const params = fixture ? { ...p.params, max_age: 3_600, grace: 86_400 } : p.params;

let oracle = p.oracle;
if (!oracle) {
  if (!publisherKey) throw new Error('--publisher is required on testnet');
  const publisher = keypair(publisherKey).publicKey();
  if (publisher === admin.publicKey()) throw new Error('Publisher and admin must be different keys');
  const nav = await fetchNav();
  const t = await c.ledgerTime();
  oracle = await deploy('oracle', 'spield_ustry_nav', [
    '--admin', admin.publicKey(), '--publisher', publisher, '--asset', p.asset,
    '--price', nav.price.toString(), '--timestamp', String(t),
    '--min_interval', String(fixture ? 60 : p.nav.min_interval), '--max_move_bps', String(p.nav.max_move_bps),
  ]);
}
const series = await deploy('series', 'spield_ustry_series', [
  '--admin', admin.publicKey(), '--asset', p.asset, '--oracle', oracle,
  '--expiry', String(j.expiry), '--params', JSON.stringify(params),
]);
const names = [
  ['receipt', 'Spield sUSTRY receipt', 'sUSTRY'],
  ['pt', 'Spield PT-USTRY', 'PT-USTRY'],
  ['yt', 'Spield YT-USTRY', 'YT-USTRY'],
];
const tokens = [];
for (const [kind, [step, name, symbol]] of names.entries())
  tokens.push(await deploy(step, 'spield_rwa_token', ['--series', series, '--kind', String(kind), '--name', name, '--symbol', symbol]));
if (!j.bound) {
  const cfg = await c.view(series, 'config');
  if (cfg.tokens.length === 0) {
    const r = await c.send(admin, series, 'bind_tokens', tokens.map(address));
    console.log(`bind_tokens: ${r.hash}`);
  }
  j.bound = true;
  save();
}

// ---------------------------------------------------------------- verify on chain
const cfg = await c.view(series, 'config');
const status = await c.view(series, 'status');
const checks = {
  // A re-run after the multisig accepted sees the multisig as admin.
  admin: cfg.admin === admin.publicKey() || (!!handoff && cfg.admin === handoff),
  asset: cfg.asset === p.asset,
  oracle: cfg.oracle === oracle,
  expiry: Number(cfg.expiry) === j.expiry,
  params:
    Number(cfg.max_age) === params.max_age &&
    Number(cfg.grace) === params.grace &&
    Number(cfg.max_apr_bps) === params.max_apr_bps &&
    String(cfg.cap) === params.cap &&
    String(await c.view(series, 'split_cap')) === params.split_cap &&
    Number(cfg.window) === params.window,
  tokens: cfg.tokens.join() === tokens.join(),
  notPaused: cfg.paused === false,
  entryOpen: status.entry_open === true,
  feedLive: (await c.view(oracle, 'prices', [stellarAsset(p.asset), u32(4)]))?.length > 0,
};
for (const [kind, id] of tokens.entries()) {
  checks[`token${kind}`] =
    (await c.view(id, 'series')) === series && Number(await c.view(id, 'kind')) === kind;
}
// Re-confirm after bind_tokens that every contract still runs the pinned code (each one was already
// checked right after its deploy, before bind_tokens; `bind_tokens` only checks what a token says
// about itself, so a wrong token binary would pass every other check, M-3).
checks.seriesCode = (await c.contractInfo(series)).wasmHash === hash('spield_ustry_series');
for (const [kind, id] of tokens.entries())
  checks[`token${kind}Code`] = (await c.contractInfo(id)).wasmHash === hash('spield_rwa_token');
if (p.oracleWasm) checks.oracleCode = (await c.contractInfo(oracle)).wasmHash === p.oracleWasm;
else if (!p.oracle) checks.oracleCode = (await c.contractInfo(oracle)).wasmHash === hash('spield_ustry_nav');
console.log(json({ checks }));
if (!Object.values(checks).every(Boolean)) throw new Error('On-chain verification failed');

// Optional rent prepay (--prepay; USTRY-ISSUES decision 4). Off by default: mainnet gives every
// new contract 120 days and the contracts renew only in their final 7 days, so with no prepay a
// series is rent-free for every user until day 113 after deploy (a 60-day term, grace and about
// 46 days of exits). Pass --prepay for a longer series or exit window: it extends every instance
// and code entry to expiry + --exit-days (default 30) + 7 days, paying only missing days;
// --prepay-max-xlm (default 150 on mainnet) caps the spend.
if (!j.prepaid && flag('prepay')) {
  await prepay({
    network, keySpec: adminKey, contracts: [series, ...tokens], expiry: j.expiry,
    exitDays: Number(arg('exit-days', '30')), maxFee: network === 'mainnet' ? BigInt(Math.round(Number(arg('prepay-max-xlm', '150')) * 1e7)) : null,
  });
  j.prepaid = true;
  save();
}

// Hand the series to the multisig. It gains nothing until it calls accept_admin itself.
if (handoff && cfg.admin !== handoff) {
  // A scheduled upgrade survives accept_admin: never hand over a stack that is already armed.
  await assertNoPendingUpgrades((id, m) => c.view(id, m), stackTargets({ series, tokens }), {
    action: `propose ${handoff} as admin`,
  });
  const pending = await c.view(series, 'pending_admin');
  if (pending !== handoff) {
    const r = await c.send(admin, series, 'propose_admin', [address(handoff)]);
    console.log(`propose_admin(${handoff}): ${r.hash}`);
  }
  j.handoff = handoff;
  save();
  console.log(`Next: node ustry_admin_accept.mjs ${network} --contract ${series} --admin ${handoff}`);
}

const out = {
  version: 2,
  network,
  label,
  series,
  oracle,
  receipt: tokens[0],
  pt: tokens[1],
  yt: tokens[2],
  asset: p.asset,
  expiry: j.expiry,
  maxAge: params.max_age,
  grace: params.grace,
  maxAprBps: params.max_apr_bps,
  cap: params.cap,
  splitCap: params.split_cap,
  window: params.window,
  // The multisig the admin role was proposed to (accepted separately with ustry_admin_accept.mjs).
  ...(handoff ? { adminHandoff: handoff } : {}),
  wasm: {
    series: hash('spield_ustry_series'),
    token: hash('spield_rwa_token'),
    ...(p.oracle ? {} : { nav: hash('spield_ustry_nav') }),
  },
};
const dest = fixture
  ? path.join(root, `research/ustry/v2-fixture-${network}.json`)
  : path.join(root, `../../frontend/src/lib/ustry-v2-${network}-${label}.json`);
fs.writeFileSync(dest, json(out) + '\n');
console.log(`verified; wrote ${dest}`);
