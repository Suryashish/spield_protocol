#!/usr/bin/env node
// Completes the two-step admin handoff of a USTRY series or market to a multisig account
// (proper-test-of-ustry.md M-3 / §8.6). The deploy scripts already called `propose_admin(multisig)`.
//
// 1. Build the unsigned transaction (source = the multisig; no keys needed):
//      node ustry_admin_accept.mjs mainnet --contract C… --admin G… --out accept.xdr
// 2. Collect signatures until the multisig's medium threshold is met — Stellar Lab, `stellar tx
//    sign`, or hardware wallets. Optionally add local signers here: --sign key1,env:SECRET2
// 3. Submit and verify:
//      node ustry_admin_accept.mjs mainnet --contract C… --admin G… --submit accept-signed.xdr
//
// Refuses to build or submit while the series, any claim token or the market has a scheduled
// upgrade (USTRY-ISSUES.md #13): a pending upgrade survives accept_admin, so the multisig would take
// over a contract the previous key had already armed. Cancel it with the current admin first.
// It runs on every invocation, so --submit re-checks after the days spent gathering signatures.
// The multisig account must also pass the medium AND high threshold check (#3).
//
// The transaction is valid for 7 days (--valid-hours) so signers can be gathered; it uses the
// multisig's next sequence number, so any other transaction from that account invalidates it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contract, TransactionBuilder, rpc } from '@stellar/stellar-sdk';
import { assertNoPendingUpgrades, stackTargets } from './ustry_guards.mjs';
import { client, keypair, multisigReport } from './ustry_v2.mjs';

const network = process.argv[2];
const arg = (n, f) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : f;
};
const contract = arg('contract');
const multisig = arg('admin');
const out = arg('out', 'accept-admin.xdr');
const submit = arg('submit');
const validHours = Number(arg('valid-hours', '168'));
if (!/^C[A-Z2-7]{55}$/.test(contract ?? '')) throw new Error('--contract C… (series or market) is required');
if (!/^G[A-Z2-7]{55}$/.test(multisig ?? '')) throw new Error('--admin G… (the multisig) is required');

const c = client(network);
const p = c.profile;
const current = await c.view(contract, 'admin').catch(async () => (await c.view(contract, 'config')).admin);
if (current === multisig) {
  console.log(`${contract} is already administered by ${multisig}. Nothing to do.`);
  process.exit(0);
}
const pending = await c.view(contract, 'pending_admin');
if (pending !== multisig)
  throw new Error(`${contract}'s pending admin is ${pending ?? 'none'}, not ${multisig}. Run propose_admin first.`);
const report = multisigReport(await c.account(multisig));
console.log(`multisig ${multisig}: ${report.reason}`);
if (!report.ok && network === 'mainnet') throw new Error(`Not a usable multisig: ${report.reason}`);

// Find the whole stack this contract belongs to: a market knows its series; a series knows its claim
// tokens; the market for a series comes from the app's market records (or --market).
const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../frontend/src/lib');
const isMarket = await c.view(contract, 'admin').then(() => true, () => false);
const seriesId = isMarket ? await c.view(contract, 'series') : contract;
const tokens = (await c.view(seriesId, 'config')).tokens;
let market = isMarket ? contract : arg('market');
if (!market && fs.existsSync(lib)) {
  for (const f of fs.readdirSync(lib).filter((f) => f.startsWith(`ustry-market-${network}-`) && f.endsWith('.json'))) {
    const m = JSON.parse(fs.readFileSync(path.join(lib, f), 'utf8'));
    if (m.series === seriesId && m.market) market = m.market;
  }
}
if (!market) console.warn(`WARNING: no market record for series ${seriesId}; pass --market C… so its pending upgrade is checked too.`);
const stack = stackTargets({ series: seriesId, tokens, market });
const checkNoUpgrade = () =>
  assertNoPendingUpgrades((id, m) => c.view(id, m), stack, { action: `accept admin of ${contract}` });
await checkNoUpgrade();
console.log(`no pending upgrade on the series, its ${tokens.length} claim tokens${market ? ' or the market' : ''}.`);

if (!submit) {
  const source = await c.server.getAccount(multisig);
  const tx = new TransactionBuilder(source, { fee: '10000', networkPassphrase: p.passphrase })
    .addOperation(new Contract(contract).call('accept_admin'))
    .setTimeout(validHours * 3600)
    .build();
  const sim = await c.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`accept_admin simulation: ${sim.error.split('\n')[0]}`);
  const ready = rpc.assembleTransaction(tx, sim).build();
  for (const spec of (arg('sign', '') || '').split(',').filter(Boolean)) ready.sign(keypair(spec));
  fs.writeFileSync(out, ready.toXDR() + '\n');
  console.log(`wrote ${out} (${ready.signatures.length} signature(s); medium threshold ${report.threshold}).`);
  console.log('Collect signatures, then re-run with --submit <signed file>.');
  process.exit(0);
}

const xdrText = fs.readFileSync(submit, 'utf8').trim();
const signed = TransactionBuilder.fromXDR(xdrText, p.passphrase);
if (signed.source !== multisig) throw new Error(`Transaction source is ${signed.source}, not ${multisig}`);
const sent = await c.server.sendTransaction(signed);
if (!['PENDING', 'DUPLICATE'].includes(sent.status))
  throw new Error(`not accepted (${sent.status}): ${JSON.stringify(sent.errorResult ?? '')}`.slice(0, 300));
for (let n = 0; n < 40; n++) {
  const r = await c.server.getTransaction(sent.hash);
  if (r.status === 'SUCCESS') break;
  if (r.status === 'FAILED') throw new Error(`transaction ${sent.hash} failed`);
  await new Promise((res) => setTimeout(res, 1500));
}
const now = await c.view(contract, 'admin').catch(async () => (await c.view(contract, 'config')).admin);
if (now !== multisig) throw new Error(`Submitted ${sent.hash}, but admin is still ${now}`);
console.log(`accepted: ${contract} is now administered by ${multisig} (${sent.hash})`);
