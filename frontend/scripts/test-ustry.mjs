import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import {
  Account,
  TransactionBuilder,
  Address,
  Horizon,
  Networks,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
const temporary = await mkdtemp(join(process.cwd(), '.ustry-test-'));
const wallet = 'GDXHBXYT23MUJWOKNZLTRBYJA2H6LDIL2DVHJCVITEFKQK5QUT2LPBJF';
const entry = join(temporary, 'entry.ts');
await writeFile(
  entry,
  `export * from '../src/lib/config';export * from '../src/lib/ustry';export * from '../src/lib/ustry-conversion';export * from '../src/lib/ustry-route';export {server,writeContract} from '../src/lib/soroban';`,
);
try {
  const obs = (price, ageSecs = 0) => ({ price, timestamp: BigInt(Math.floor(Date.now() / 1000) - ageSecs) });
  for (const network of ['testnet', 'mainnet']) {
    const out = join(temporary, network);
    await build({
      configFile: false,
      logLevel: 'silent',
      resolve: { alias: { '@': join(process.cwd(), 'src') } },
      plugins: [
        {
          name: 'test-wallet',
          load(id) {
            if (id.endsWith('/src/lib/stellar.ts'))
              return `export const signWithWallet=(...args)=>globalThis.__ustrySigner(...args);`;
          },
        },
      ],
      define: {
        'import.meta.env.VITE_NETWORK': JSON.stringify(network),
        'import.meta.env.VITE_SR': JSON.stringify('__test_override__'),
        'import.meta.env.VITE_RPC_URL_FALLBACK': JSON.stringify(''),
      },
      build: {
        ssr: true,
        outDir: out,
        emptyOutDir: true,
        rollupOptions: { input: entry, output: { entryFileNames: 'entry.mjs' } },
      },
    });
    const app = await import(pathToFileURL(join(out, 'entry.mjs')));
    const ustry = app.getSeriesById('testnet-ustry-1');
    assert.ok(ustry);
    assert.equal(ustry.source, 'ustry');
    assert.equal(ustry.contracts, undefined);
    for (const id of ['series', 'oracle', 'receipt', 'pt', 'yt', 'asset'])
      assert.ok(StrKey.isValidContract(ustry.ustry[id]));
    assert.equal(
      new Set(['series', 'oracle', 'receipt', 'pt', 'yt', 'asset'].map((k) => ustry.ustry[k])).size,
      6,
    );
    if (network === 'mainnet') {
      assert.ok(app.getSeriesForNetwork('mainnet').every((s) => s.source === 'blend'));
      const initial = app.getActiveSeriesId();
      app.setActiveSeriesId(ustry.id);
      assert.equal(app.getActiveSeriesId(), initial);
      assert.throws(() => app.ustryContracts(ustry), /not available on/);
      // Mainnet conversion profile: genuine Etherfuse USTRY, Circle USDC only, tighter bounds.
      const MAINNET_USTRY = 'GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC';
      const MAINNET_USDC = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
      const MAINNET_SAC = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
      assert.equal(app.CONVERSION.network, 'mainnet');
      assert.equal(app.CONVERSION.passphrase, Networks.PUBLIC);
      assert.equal(app.USTRY_ISSUER, MAINNET_USTRY);
      assert.deepEqual(app.CONVERSION.usdc.map((u) => u.issuer), [MAINNET_USDC]);
      assert.equal(app.SLIPPAGE_LABEL, '0.5%');
      assert.equal(app.swapAsset('USTRY', MAINNET_USTRY).contractId(Networks.PUBLIC), MAINNET_SAC);
      // A synthetic mainnet series (nothing is deployed yet) pointing at the real USTRY SAC.
      const placeholder = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
      const mainnetSeries = {
        source: 'ustry', id: 'mainnet-ustry-test', name: 'USTRY Test', durationLabel: '30 Days',
        network: 'mainnet', expiry: Math.floor(Date.now() / 1000) + 86400, maturityDate: '',
        fixedAprPct: 0, ptCode: 'PT-USTRY', description: '',
        ustry: {
          version: 2, network: 'mainnet', series: placeholder(1), oracle: 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF',
          receipt: placeholder(2), pt: placeholder(3), yt: placeholder(4), asset: MAINNET_SAC,
          expiry: Math.floor(Date.now() / 1000) + 86400, maxAge: 46800,
        },
      };
      app.ALL_SERIES.push(mainnetSeries);
      app.setActiveSeriesId(mainnetSeries.id);
      assert.equal(app.getActiveSeriesId(), mainnetSeries.id);
      const usdcM = app.swapAsset('USDC', MAINNET_USDC);
      const ustryM = app.swapAsset('USTRY', MAINNET_USTRY);
      const nav = obs(108000000n); // $1.08, observed now
      let route = { destination_amount: '925.0000000', path: [] };
      Horizon.Server.prototype.strictSendPaths = (src, amount, dests) => ({
        call: async () => ({
          records: [
            {
              source_asset_code: src.code, source_asset_issuer: src.issuer,
              destination_asset_code: dests[0].code, destination_asset_issuer: dests[0].issuer,
              source_amount: amount, destination_amount: route.destination_amount, path: route.path,
            },
          ],
        }),
      });
      // 1000 USDC -> 925 USTRY = $1.0811/USTRY, +10 bps over NAV: accepted, 0.5% minimum.
      const q = await app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, nav);
      assert.equal(q.output, 9250000000n);
      // The on-chain minimum is the NAV bound (921.3193293 USTRY = $1.0854), tighter than the
      // 0.5% slippage minimum (920.375), so no fill can land more than 50 bps from NAV.
      assert.equal(app.navFloor(usdcM, 10000000000n, 108000000n), 9213193293n);
      assert.equal(q.minimum, 9213193293n);
      // Selling: 1000 USTRY at NAV $1.08 must return at least $1074.60.
      assert.equal(app.navFloor(ustryM, 10000000000n, 108000000n), 10746000000n);
      // NAV freshness: a 13h+ old or future-dated NAV refuses to quote, with a typed error the
      // exit panel uses to fall back to an in-kind USTRY payout.
      for (const [stale, pattern] of [
        [obs(108000000n, 46801), /h old \(limit 13h\)/],
        [obs(108000000n, -120), /in the future/],
        [null, /NAV is unavailable/],
      ]) {
        const failure = await app
          .conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, stale)
          .catch((e) => e);
        assert.match(failure.message, pattern);
        assert.ok(failure instanceof app.NavUnavailableError);
      }
      await app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, obs(108000000n, 46700));
      // Exits (USTRY to USDC) go ahead on a stale NAV, bounded by the last known value, because
      // the contracts' exits never read the oracle. Entries stay blocked (checked above).
      const staleNav = obs(108000000n, 46801);
      route = { destination_amount: '1076.0000000', path: [] };
      const staleExit = await app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000000000n, staleNav);
      assert.equal(staleExit.output, 10760000000n);
      assert.ok(staleExit.navStaleSecs >= 46801, 'a stale exit says how old the NAV is');
      assert.equal((await app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000000000n, nav)).navStaleSecs, undefined);
      assert.ok(app.navIsStale(staleNav, 46800) && !app.navIsStale(nav, 46800) && !app.navIsStale(null, 46800));
      assert.ok(!app.navIsStale(obs(108000000n, -120), 46800), 'a future-dated NAV is not merely stale');
      // Selling above a stale NAV is the benign side (NAV only rises); a fresh NAV still refuses it.
      route = { destination_amount: '1090.0000000', path: [] };
      await app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000000000n, staleNav);
      await assert.rejects(app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000000000n, nav), /broken/);
      // Selling well below even the stale NAV is still refused.
      route = { destination_amount: '1070.0000000', path: [] };
      await assert.rejects(app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000000000n, staleNav), /pays/);
      // A missing or future-dated NAV still blocks exits: there is no last known value.
      await assert.rejects(app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000000000n, null), /NAV is unavailable/);
      // The cap message names the cap.
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000010000n, nav),
        /capped at 1,000 USDC per transaction/,
      );
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, ustryM, usdcM, 10000010000n, nav),
        /capped at 1,000 USTRY per transaction/,
      );
      route = { destination_amount: '925.0000000', path: [] };
      // 1000 USDC -> 920 USTRY = $1.0870/USTRY, +65 bps: refused on mainnet (testnet allows 200).
      route = { destination_amount: '920.0000000', path: [] };
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, nav),
        /above the/,
      );
      // The stale 106.7 USDC ask on the real book must never be accepted.
      route = { destination_amount: '9.3720000', path: [] };
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, nav),
        /above the/,
      );
      // Testnet assets and hops are not tradable from a mainnet build.
      route = { destination_amount: '925.0000000', path: [] };
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, app.swapAsset('USDC', app.GATAL_ISSUER), ustryM, 10000000000n, nav),
        /supported asset pair/,
      );
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, usdcM, app.swapAsset('USTRY', 'GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4'), 10000000000n, nav),
        /supported asset pair/,
      );
      route = { destination_amount: '925.0000000', path: [{ asset_code: 'USDC', asset_issuer: app.CIRCLE_ISSUER }] };
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, nav),
        /No executable liquidity/,
      );
      // A series whose asset is not genuine USTRY is refused before any quote.
      mainnetSeries.ustry.asset = placeholder(9);
      await assert.rejects(
        app.conversionQuote(wallet, mainnetSeries.id, usdcM, ustryM, 10000000000n, nav),
        /does not accept the USTRY asset/,
      );
      mainnetSeries.ustry.asset = MAINNET_SAC;
      continue;
    }
    assert.equal(app.quantity('1.0000001'), 10000001n);
    assert.equal(app.quantity('12345678901234567.1234567'), 123456789012345671234567n);
    for (const invalid of ['0', '-1', '1e3', '1.00000001', '.1', '1.', 'NaN', ''])
      assert.throws(() => app.quantity(invalid));
    assert.equal(app.units(10000001n), '1.0000001');
    assert.equal(app.units(-1n), '-0.0000001');
    assert.equal(app.getActiveSrContracts().sr, '__test_override__');
    app.setActiveSeriesId('testnet-series-1');
    assert.equal(app.getActiveSrContracts().sr, app.getSeriesById('testnet-series-1').contracts.sr);
    app.setActiveSeriesId(ustry.id);
    assert.throws(() => app.getActiveSrContracts(), /unavailable for this source/);
    const revision = app.getActiveSeriesRevision();
    app.setActiveSeriesId('testnet-series-2');
    app.setActiveSeriesId(ustry.id);
    assert.ok(app.getActiveSeriesRevision() > revision);
    const c = ustry.ustry;
    const observation = { price: 110000000n, timestamp: BigInt(Math.floor(Date.now() / 1000)) };
    const state = {
      high_water: 110000000n,
      factor: 909090909090909091n,
      cursor: 1,
      last_observation: observation,
      finalized: false,
      receipts: 0n,
      face: 0n,
      backing: 0n,
      total_yt: 0n,
    };
    let wrongIdentity = false;
    let brokenSync = false;
    let offlineOracle = false;
    let history = [observation];
    app.server.simulateTransaction = async (tx) => {
      const call = tx.operations[0].func.invokeContract();
      const method = call.functionName().toString();
      if ((method === 'observations' && offlineOracle) || (method === 'sync' && brokenSync))
        return { error: 'HostError: Error(Contract, #9)' };
      const values = {
        config: {
          asset: wrongIdentity ? c.pt : c.asset,
          oracle: c.oracle,
          expiry: BigInt(ustry.expiry),
          max_age: 46800n,
          paused: false,
          tokens: [c.receipt, c.pt, c.yt],
        },
        state,
        sync: state,
        observations: history,
        balance: 0n,
      };
      return { result: { retval: nativeToScVal(values[method]) } };
    };
    const snapshot = await app.readUstry(ustry, null);
    assert.equal(snapshot.latest.price, 110000000n);
    assert.equal(snapshot.syncError, null);
    brokenSync = true;
    assert.match((await app.readUstry(ustry, null)).syncError, /#9/);
    offlineOracle = true;
    state.finalized = true;
    const settled = await app.readUstry(ustry, null);
    assert.equal(settled.navAvailable, false);
    assert.equal(settled.syncError, null);
    assert.equal(settled.settledOnChain, true);
    assert.equal(settled.cannotSettle, false);
    state.finalized = false;
    offlineOracle = false;
    // Series 1 (expired) can settle only on a sample from the maxAge before expiry, and its
    // oracle refuses back-dated samples, so a feed that stopped earlier locks PT/YT for good.
    const at = (secs) => ({ price: 110000000n, timestamp: BigInt(secs) });
    history = [at(ustry.expiry - 12 * 86400)];
    assert.equal((await app.readUstry(ustry, null)).cannotSettle, true);
    history = [at(ustry.expiry - 12 * 86400), at(ustry.expiry + 86400)];
    assert.equal((await app.readUstry(ustry, null)).cannotSettle, true);
    history = [at(ustry.expiry - 12 * 86400), at(ustry.expiry - 3600), at(ustry.expiry + 60)];
    assert.equal((await app.readUstry(ustry, null)).cannotSettle, false);
    history = [observation];
    wrongIdentity = true;
    await assert.rejects(app.readUstry(ustry, null), /identity differs/);
    assert.equal(
      app.entitlement({ factor: 1000000000000000000n, yt: 10000000n, accrued: 2n }, state),
      909092n,
    );
    // Testnet profile must be exactly what the app used before conversion became network-aware.
    assert.equal(app.CONVERSION.network, 'testnet');
    assert.equal(app.USTRY_ISSUER, 'GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4');
    // Funding routes: what the deposit card draws is what it signs, one edge per signature.
    const shape = (r) => ({ nodes: r.nodes.map((n) => n.kind), edges: r.edges.map((e) => `${e.kind}:${e.label}`) });
    assert.deepEqual(shape(app.fundRoute('ptyt', 'enter', 'usdc')), { nodes: ['usdc', 'ustry', 'ptyt'], edges: ['dex:Stellar DEX', 'series:Mint'] });
    assert.deepEqual(shape(app.fundRoute('ptyt', 'enter', 'ustry')), { nodes: ['ustry', 'ptyt'], edges: ['series:Mint'] });
    assert.deepEqual(shape(app.fundRoute('ptyt', 'exit', 'usdc')), { nodes: ['ptyt', 'ustry', 'usdc'], edges: ['series:Combine', 'dex:Stellar DEX'] });
    assert.deepEqual(shape(app.fundRoute('ptyt', 'exit', 'ustry')), { nodes: ['ptyt', 'ustry'], edges: ['series:Combine'] });
    assert.deepEqual(shape(app.fundRoute('ptyt', 'exit', 'ustry', true)), { nodes: ['pt', 'ustry'], edges: ['series:Redeem'] });
    assert.deepEqual(shape(app.fundRoute('receipt', 'enter', 'usdc')), { nodes: ['usdc', 'ustry', 'receipt'], edges: ['dex:Stellar DEX', 'series:Deposit'] });
    assert.deepEqual(shape(app.fundRoute('receipt', 'exit', 'ustry')), { nodes: ['receipt', 'ustry'], edges: ['series:Withdraw'] });
    assert.deepEqual(shape(app.fundRoute('receipt', 'exit', 'usdc')), { nodes: ['receipt', 'ustry', 'usdc'], edges: ['series:Withdraw', 'dex:Stellar DEX'] });
    // Face and payout use the contract's floor rounding. Series 2's live factor on 2026-11-16:
    // 10 USTRY mints 11.0810799 face (10 x the $1.108108 high-water, floored), and that face
    // redeems for 9.9999999 USTRY: rounding always favours the series, never the caller.
    const liveFactor = 902439112433084140n;
    assert.equal(app.faceFor(100000000n, liveFactor), 110810799n);
    assert.equal(app.tokensFor(110810799n, liveFactor), 99999999n);
    assert.equal(app.faceFor(100000000n, 0n), 0n);
    // Circle test USDC is the only USDC: the sandbox USTRY book trades only against it. GATAL
    // (the Blend testnet asset) reached USTRY only through a GATAL/Circle pool ~60x off.
    assert.deepEqual(app.CONVERSION.usdc.map((u) => u.issuer), [app.CIRCLE_ISSUER]);
    assert.equal(app.MAX_NAV_DEVIATION_BPS, 200n);
    assert.equal(app.SLIPPAGE_LABEL, '1%');
    const source = app.swapAsset('USDC', app.CIRCLE_ISSUER),
      destination = app.swapAsset('USTRY', app.USTRY_ISSUER);
    const route = (destination_amount, issuer = app.CIRCLE_ISSUER) => () => ({
      call: async () => ({
        records: [
          {
            source_asset_code: 'USDC',
            source_asset_issuer: issuer,
            destination_asset_code: 'USTRY',
            destination_asset_issuer: app.USTRY_ISSUER,
            source_amount: '1.0000000',
            destination_amount,
            path: [],
          },
        ],
      }),
    });
    Horizon.Server.prototype.strictSendPaths = route('0.9000000');
    const quote = await app.conversionQuote(wallet, ustry.id, source, destination, 10000000n, obs(110000000n));
    // Testnet: 1 USDC for 0.9 USTRY is +1.0% over a $1.10 NAV. The 2% NAV floor
    // (ceil(1e19 / (1.1e8 * 10200)) = 8912656) is tighter than the 1% slippage minimum (8910000).
    assert.equal(quote.minimum, 8912656n);
    await assert.rejects(
      app.conversionQuote(wallet, ustry.id, source, destination, 10000000n, obs(110000000n, 46801)),
      /h old/,
    );
    assert.deepEqual(quote.path, []);
    app.setActiveSeriesId('testnet-series-2');
    app.setActiveSeriesId(ustry.id);
    await assert.rejects(app.executeConversion(wallet, quote), /expired or selection changed/);
    const fresh = await app.conversionQuote(wallet, ustry.id, source, destination, 10000000n, obs(110000000n));
    fresh.expires = Date.now() - 1;
    await assert.rejects(app.executeConversion(wallet, fresh), /expired/);
    // GATAL is no longer a USTRY conversion asset on testnet, even with a sane route.
    Horizon.Server.prototype.strictSendPaths = route('0.9000000', app.GATAL_ISSUER);
    await assert.rejects(
      app.conversionQuote(wallet, ustry.id, app.swapAsset('USDC', app.GATAL_ISSUER), destination, 10000000n, obs(110000000n)),
      /supported asset pair/,
    );
    // A route priced ~70x better than NAV (the 2026-11-15 GATAL shape) is refused, not minted.
    Horizon.Server.prototype.strictSendPaths = route('63.1742107');
    await assert.rejects(
      app.conversionQuote(wallet, ustry.id, source, destination, 10000000n, obs(110000000n)),
      /market for this USDC asset is broken/,
    );
    Horizon.Server.prototype.strictSendPaths = route('0.9000000');
    // NAV guard, both sides: within 2% passes; paying >2% over NAV or selling >2% under it is
    // refused, and so is a price >2% better than NAV (a broken market, not a bargain).
    app.assertNavBound(source, 10000000n, 9000000n, 110000000n);
    app.assertNavBound(destination, 10000000n, 11200000n, 110000000n);
    assert.throws(() => app.assertNavBound(source, 10000000n, 15000000n, 110000000n), /market for this USDC asset is broken/);
    assert.throws(() => app.assertNavBound(destination, 10000000n, 11300000n, 110000000n), /market for this USDC asset is broken/);
    assert.throws(() => app.assertNavBound(source, 10000000n, 15000000n, 110000000n, app.CIRCLE_ISSUER), /smaller amount/);
    assert.throws(() => app.assertNavBound(source, 10000000n, 8900000n, 110000000n), /above the/);
    app.assertNavBound(destination, 10000000n, 10900000n, 110000000n);
    assert.throws(() => app.assertNavBound(destination, 10000000n, 4640000n, 110000000n), /below the/);
    assert.throws(() => app.assertNavBound(source, 10000000n, 9000000n, 0n), /NAV is unavailable/);
    await assert.rejects(
      app.conversionQuote(wallet, ustry.id, source, destination, 10000000n, obs(0n)),
      /NAV is unavailable/,
    );
    Horizon.Server.prototype.strictSendPaths = () => ({ call: async () => ({ records: [] }) });
    await assert.rejects(
      app.conversionQuote(wallet, ustry.id, source, destination, 10000000n, obs(110000000n)),
      /No executable/,
    );
    await assert.rejects(app.writeUstry(ustry, wallet, 'unknown'), /Unsupported/);
    // Actual writeContract pipeline, with RPC and signer fixture: changing away and back
    // during the wallet prompt must still prevent submission.
    let sends = 0;
    let sequence = 100;
    rpc.Server.prototype.getAccount = async () => new Account(wallet, String(sequence++));
    rpc.Server.prototype.getFeeStats = async () => ({ sorobanInclusionFee: { p90: '100' } });
    rpc.Server.prototype.simulateTransaction = async () => ({
      _parsed: true,
      id: '1',
      latestLedger: 1,
      minResourceFee: '100',
      transactionData: new SorobanDataBuilder(),
      result: { auth: [], retval: nativeToScVal(null) },
      events: [],
    });
    rpc.Server.prototype.sendTransaction = async () => {
      sends++;
      throw new Error('Submission must not happen');
    };
    globalThis.__ustrySigner = async (xdr) => {
      app.setActiveSeriesId('testnet-series-2');
      app.setActiveSeriesId(ustry.id);
      return { signedTxXdr: xdr };
    };
    await assert.rejects(
      app.writeContract(wallet, c.series, 'claim_yield', [new Address(wallet).toScVal()]),
      /Series changed while signing/,
    );
    assert.equal(sends, 0);
    globalThis.__ustrySigner = async (envelope) => {
      const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
      const changed = TransactionBuilder.cloneFrom(tx, { fee: '999999' }).build();
      return { signedTxXdr: changed.toXDR() };
    };
    await assert.rejects(
      app.writeContract(wallet, c.series, 'claim_yield', [new Address(wallet).toScVal()]),
      /Wallet changed the requested transaction/,
    );
    assert.equal(sends, 0);
  }
  console.log(
    'PASS: exact amounts, contract identity, Blend override isolation, network gating, source revision guards, stale sync handling, issuer-specific paths, slippage minimums, expired quotes and pre-broadcast cancellation.',
  );
} finally {
  delete globalThis.__ustrySigner;
  await rm(temporary, { recursive: true, force: true });
}
