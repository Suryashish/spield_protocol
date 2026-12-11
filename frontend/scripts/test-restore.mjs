// Tests for src/lib/restore.ts: expired (archived) Soroban state before a user transaction.
//
//   node scripts/test-restore.mjs          offline: every branch, against a mocked RPC
//   node scripts/test-restore.mjs --live   also testnet, with real transactions:
//     A. automatic restore (protocol 23+): one ordinary call on an archived contract restores it
//     B. restore-first path: the RPC answer is given a restore preamble (as an older RPC would),
//        the helper signs and sends a real RestoreFootprint, rebuilds, and the call then succeeds
//
// The live run funds a throwaway testnet account with friendbot and uses up two archived
// contracts from contract/spield/TESTNET*.md (or RESTORE_TEST_CONTRACTS=C...,C...). Testnet only.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { build } from 'vite';

const LIVE = process.argv.includes('--live');
const outputDirectory = await mkdtemp(join(process.cwd(), '.restore-test-'));
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

try {
  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: true,
      outDir: outputDirectory,
      emptyOutDir: true,
      rollupOptions: { input: { restore: 'src/lib/restore.ts' }, output: { entryFileNames: '[name].mjs' } },
    },
  });
  const R = await import(`${pathToFileURL(join(outputDirectory, 'restore.mjs')).href}?t=${Date.now()}`);

  // ── offline ────────────────────────────────────────────────────────────────────────────────
  console.log('offline');
  const kp = Keypair.random();
  const source = kp.publicKey();
  const passphrase = Networks.TESTNET;
  const contractId = 'CDYAM3NGY5I3SUGPCDQUS25MGCIWT2YOBDSWYT6SJNIPN6A6OOUSSCZY';
  const instanceKey = (id) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(id).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
  }));
  const callTx = (account) => new TransactionBuilder(account, { fee: '100', networkPassphrase: passphrase })
    .addOperation(new Contract(contractId).call('version')).setTimeout(60).build();
  const data = (archived) => {
    const base = new SorobanDataBuilder().setReadWrite([instanceKey(contractId)]).setResourceFee(1000).build();
    if (archived === undefined) return base;
    const resources = base.resources();
    return new xdr.SorobanTransactionData({
      ext: new xdr.SorobanTransactionDataExt(1, new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: archived })),
      resources,
      resourceFee: base.resourceFee(),
    });
  };
  const success = (archived) => ({
    id: '1', latestLedger: 1, events: [], _parsed: true, minResourceFee: '1000',
    transactionData: new SorobanDataBuilder(data(archived)),
    result: { auth: [], retval: xdr.ScVal.scvU32(1) },
  });
  const preamble = () => ({
    minResourceFee: '5000',
    transactionData: new SorobanDataBuilder().setReadWrite([instanceKey(contractId)]).setResourceFee(10),
  });
  const restoreSim = () => ({ ...success(), restorePreamble: preamble() });

  await check('autoRestoredEntryCount reads ext.v1 archived entries', () => {
    assert.equal(R.autoRestoredEntryCount(success([0, 1])), 2);
    assert.equal(R.autoRestoredEntryCount(success([])), 0);
    assert.equal(R.autoRestoredEntryCount(success()), 0);
    assert.equal(R.autoRestoredEntryCount({ id: '1', latestLedger: 1, events: [], _parsed: true, error: 'x' }), 0);
  });

  await check('needsRestoreFirst only on a restore preamble', () => {
    assert.equal(R.needsRestoreFirst(restoreSim()), true);
    assert.equal(R.needsRestoreFirst(success([0])), false);
  });

  await check('buildRestoreTransaction: one RestoreFootprint op, footprint kept, fee >= preamble', () => {
    const tx = R.buildRestoreTransaction(new Account(source, '7'), preamble(), '100', passphrase);
    assert.equal(tx.operations.length, 1);
    assert.equal(tx.operations[0].type, 'restoreFootprint');
    assert.equal(tx.sequence, '8');
    const sd = tx.toEnvelope().v1().tx().ext().sorobanData();
    assert.equal(sd.resources().footprint().readWrite()[0].toXDR('base64'), instanceKey(contractId).toXDR('base64'));
    assert.equal(sd.resourceFee().toString(), '5000', 'raised to minResourceFee');
    assert.equal(tx.fee, '5100', 'inclusion + resource');
  });

  await check('simulateWithRestore: no restore needed, built once', async () => {
    let builds = 0;
    let restores = 0;
    const out = await R.simulateWithRestore({
      build: async () => { builds += 1; return callTx(new Account(source, '1')); },
      simulate: async () => success([0]),
      restore: async () => { restores += 1; return 'h'; },
    });
    assert.equal(builds, 1);
    assert.equal(restores, 0);
    assert.deepEqual(out.restoreHashes, []);
  });

  await check('simulateWithRestore: preamble -> restore once -> rebuild -> simulate again', async () => {
    const seen = [];
    let seq = 1;
    const out = await R.simulateWithRestore({
      build: async () => callTx(new Account(source, String(seq))),
      simulate: async (tx) => { seen.push(tx.sequence); return seen.length === 1 ? restoreSim() : success(); },
      restore: async (p) => { assert.equal(p.minResourceFee, '5000'); seq = 2; return 'restorehash'; },
    });
    assert.deepEqual(seen, ['2', '3'], 'second build is on the sequence after the restore');
    assert.deepEqual(out.restoreHashes, ['restorehash']);
    assert.equal(R.needsRestoreFirst(out.sim), false);
  });

  await check('simulateWithRestore: stops after maxRestores (no wallet loop)', async () => {
    let restores = 0;
    await assert.rejects(R.simulateWithRestore({
      build: async () => callTx(new Account(source, '1')),
      simulate: async () => restoreSim(),
      restore: async () => { restores += 1; return 'h'; },
    }), (e) => e instanceof R.RestoreFailedError);
    assert.equal(restores, 1);
  });

  // A mocked RPC for restoreArchivedState.
  const mockServer = ({ simulate, send, statuses, seqAfter = '1' } = {}) => {
    const calls = { sent: [], gets: 0, accounts: 0 };
    let applied = false;
    return {
      calls,
      getAccount: async () => { calls.accounts += 1; return new Account(source, applied ? seqAfter : '0'); },
      simulateTransaction: async (tx) => simulate?.(tx) ?? {
        ...success(), transactionData: new SorobanDataBuilder(tx.toEnvelope().v1().tx().ext().sorobanData()).setResourceFee(4000),
      },
      sendTransaction: async (tx) => { calls.sent.push(tx); return send?.(tx) ?? { status: 'PENDING', hash: tx.hash().toString('hex') }; },
      getTransaction: async () => {
        calls.gets += 1;
        const status = (statuses ?? ['NOT_FOUND', 'SUCCESS'])[Math.min(calls.gets - 1, (statuses ?? ['NOT_FOUND', 'SUCCESS']).length - 1)];
        if (status === 'SUCCESS') applied = true;
        if (status === 'THROW') throw new Error('404');
        return { status };
      },
    };
  };
  const keySigner = (key) => async (envelope, { networkPassphrase }) => {
    const tx = TransactionBuilder.fromXDR(envelope, networkPassphrase);
    tx.sign(key);
    return { signedTxXdr: tx.toXDR() };
  };
  const base = { preamble: preamble(), address: source, inclusionFee: '100', networkPassphrase: passphrase, pollIntervalMs: 0 };

  await check('restoreArchivedState: signs, sends a RestoreFootprint, waits for SUCCESS and the sequence', async () => {
    const server = mockServer({ statuses: ['THROW', 'NOT_FOUND', 'SUCCESS'] });
    let submitted = null;
    const hash = await R.restoreArchivedState({ ...base, server, sign: keySigner(kp), onRestoreSubmitted: (h) => { submitted = h; } });
    assert.equal(server.calls.sent.length, 1);
    const sent = server.calls.sent[0];
    assert.equal(sent.operations[0].type, 'restoreFootprint');
    assert.equal(sent.signatures.length, 1);
    assert.equal(hash, sent.hash().toString('hex'));
    assert.equal(submitted, hash);
    assert.ok(server.calls.accounts >= 2, 'reads the account again after SUCCESS');
  });

  await check('restoreArchivedState: wallet rejection sends nothing', async () => {
    const server = mockServer();
    await assert.rejects(
      R.restoreArchivedState({ ...base, server, sign: async () => ({ signedTxXdr: '', error: { message: 'User declined' } }) }),
      (e) => e instanceof R.RestoreFailedError && /User declined/.test(e.message),
    );
    assert.equal(server.calls.sent.length, 0);
  });

  await check('restoreArchivedState: a wallet that changes the transaction is refused', async () => {
    const server = mockServer();
    const tamper = async (envelope, { networkPassphrase }) => {
      const tx = TransactionBuilder.fromXDR(envelope, networkPassphrase);
      const other = new TransactionBuilder(new Account(source, '41'), { fee: tx.fee, networkPassphrase })
        .setSorobanData(tx.toEnvelope().v1().tx().ext().sorobanData())
        .addOperation(Operation.restoreFootprint({})).setTimeout(60).build();
      other.sign(kp);
      return { signedTxXdr: other.toXDR() };
    };
    await assert.rejects(R.restoreArchivedState({ ...base, server, sign: tamper }), /changed the restore/);
    assert.equal(server.calls.sent.length, 0);
  });

  await check('restoreArchivedState: refused send, on-chain failure, simulation error', async () => {
    await assert.rejects(
      R.restoreArchivedState({ ...base, server: mockServer({ send: (tx) => ({ status: 'ERROR', hash: tx.hash().toString('hex') }) }), sign: keySigner(kp) }),
      /refused the restore/,
    );
    await assert.rejects(
      R.restoreArchivedState({ ...base, server: mockServer({ statuses: ['FAILED'] }), sign: keySigner(kp) }),
      /failed on-chain/,
    );
    await assert.rejects(
      R.restoreArchivedState({ ...base, server: mockServer({ simulate: () => ({ id: '1', latestLedger: 1, events: [], _parsed: true, error: 'boom' }) }), sign: keySigner(kp) }),
      /Could not prepare the restore/,
    );
  });

  await check('restoreArchivedState: a send that throws reports "may or may not have been sent"', async () => {
    const server = mockServer();
    server.sendTransaction = async () => { throw new Error('Failed to fetch'); };
    await assert.rejects(R.restoreArchivedState({ ...base, server, sign: keySigner(kp) }), (e) => /may or may not/.test(e.message) && typeof e.hash === "string");
  });

  await check('restoreArchivedState: gives up after maxPolls', async () => {
    await assert.rejects(
      R.restoreArchivedState({ ...base, maxPolls: 3, server: mockServer({ statuses: ['NOT_FOUND'] }), sign: keySigner(kp) }),
      /did not confirm in time/,
    );
  });

  await check('ArchivedStateEvent listeners: delivered, isolated, removable', () => {
    const got = [];
    const off = R.onArchivedState((e) => got.push(e.kind));
    const offBad = R.onArchivedState(() => { throw new Error('ui bug'); });
    R.emitArchivedState({ kind: 'auto', entries: 2 });
    off();
    offBad();
    R.emitArchivedState({ kind: 'restore-start' });
    assert.deepEqual(got, ['auto']);
  });

  // ── live testnet ───────────────────────────────────────────────────────────────────────────
  if (LIVE) {
    console.log('live testnet');
    const server = new rpc.Server('https://soroban-testnet.stellar.org');
    const version = await server.getVersionInfo();
    console.log(`  rpc ${version.version}, protocol ${version.protocolVersion}`);
    const user = Keypair.random();
    const fund = await fetch(`https://friendbot.stellar.org/?addr=${user.publicKey()}`);
    assert.ok(fund.ok, `friendbot ${fund.status}`);
    console.log(`  funded throwaway ${user.publicKey()}`);
    const sign = keySigner(user);

    const ids = process.env.RESTORE_TEST_CONTRACTS?.split(',')
      ?? [...new Set((await Promise.all(['TESTNET.md', 'TESTNET_SR.md', '90MINUTEMARKET.md']
        .map((f) => readFile(join('..', 'contract', 'spield', f), 'utf8').catch(() => ''))))
        .join('\n').match(/C[A-Z2-7]{55}/g) ?? [])];
    const latest = async () => (await server.getLatestLedger()).sequence;
    const instance = async (id) => (await server.getLedgerEntries(instanceKey(id))).entries[0];
    const isArchived = async (id) => {
      const entry = await instance(id);
      return entry ? entry.liveUntilLedgerSeq < await latest() : false;
    };
    const call = async (id, account) => new TransactionBuilder(account, { fee: '10000', networkPassphrase: passphrase })
      .addOperation(new Contract(id).call('version')).setTimeout(120).build();
    const submit = async (tx) => {
      tx.sign(user);
      const sent = await server.sendTransaction(tx);
      assert.equal(sent.status, 'PENDING', JSON.stringify(sent.errorResult ?? sent.status));
      const done = await server.pollTransaction(sent.hash, { attempts: 60 });
      assert.equal(done.status, 'SUCCESS', `tx ${sent.hash}`);
      return sent.hash;
    };

    // Archived contracts whose `version()` simulates, with what the simulation restores.
    const usable = [];
    for (const id of ids) {
      if (usable.length === 2) break;
      if (!(await isArchived(id))) continue;
      const sim = await server.simulateTransaction(await call(id, new Account(user.publicKey(), '0')));
      if (rpc.Api.isSimulationSuccess(sim) && R.autoRestoredEntryCount(sim) > 0) usable.push(id);
    }
    assert.equal(usable.length, 2, 'need two archived contracts with a version() method');
    const [autoId, explicitId] = usable;

    await check(`A. automatic restore: one call on archived ${autoId.slice(0, 6)}… restores it`, async () => {
      const tx = await call(autoId, await server.getAccount(user.publicKey()));
      const sim = await server.simulateTransaction(tx);
      assert.ok(rpc.Api.isSimulationSuccess(sim));
      assert.equal(R.needsRestoreFirst(sim), false, 'protocol 23+ RPC gives no restore preamble');
      const entries = R.autoRestoredEntryCount(sim);
      assert.ok(entries > 0);
      const hash = await submit(rpc.assembleTransaction(tx, sim).build());
      const entry = await instance(autoId);
      assert.ok(entry.liveUntilLedgerSeq > await latest(), 'instance is live again');
      console.log(`        restored ${entries} entries in the call itself: ${hash}`);
      console.log(`        resource fee ${sim.minResourceFee} stroops (${Number(sim.minResourceFee) / 1e7} XLM)`);
    });

    await check(`B. restore-first path: real RestoreFootprint, then the call, on ${explicitId.slice(0, 6)}…`, async () => {
      // The keys the call would restore, taken from a real simulation.
      const probe = await server.simulateTransaction(await call(explicitId, new Account(user.publicKey(), '0')));
      const probeData = probe.transactionData.build();
      const rw = probeData.resources().footprint().readWrite();
      const archivedKeys = probeData.ext().resourceExt().archivedSorobanEntries().map((i) => rw[i]);
      let restoreHashes = [];
      let first = true;
      const out = await R.simulateWithRestore({
        build: async () => call(explicitId, await server.getAccount(user.publicKey())),
        // First answer pretends to be an older RPC: a restore preamble for exactly those keys.
        simulate: async (tx) => {
          const sim = await server.simulateTransaction(tx);
          if (!first) return sim;
          first = false;
          return { ...sim, restorePreamble: { minResourceFee: '0', transactionData: new SorobanDataBuilder().setReadWrite(archivedKeys) } };
        },
        restore: (p) => R.restoreArchivedState({ server, preamble: p, address: user.publicKey(), inclusionFee: '10000', networkPassphrase: passphrase, sign }),
      });
      restoreHashes = out.restoreHashes;
      assert.equal(restoreHashes.length, 1);
      const restoreTx = await server.getTransaction(restoreHashes[0]);
      assert.equal(restoreTx.status, 'SUCCESS');
      assert.ok((await instance(explicitId)).liveUntilLedgerSeq > await latest(), 'restore brought the instance back');
      assert.equal(R.autoRestoredEntryCount(out.sim), 0, 'nothing left to restore after the restore');
      const hash = await submit(rpc.assembleTransaction(out.tx, out.sim).build());
      console.log(`        restore ${restoreHashes[0]}`);
      console.log(`        call    ${hash}`);
    });
  }

  console.log(`\n${passed} checks passed${LIVE ? ' (offline + live testnet)' : ' (offline)'}`);
} finally {
  await rm(outputDirectory, { recursive: true, force: true });
}
