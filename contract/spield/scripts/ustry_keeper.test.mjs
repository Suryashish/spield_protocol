// Runs the real keeper entry point. These cases fail before any network call, so they are offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const keeper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ustry_keeper.mjs');
const run = (args, env = {}) =>
  spawnSync(process.execPath, [keeper, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
    env: { PATH: process.env.PATH, ...env }, // no USTRY_EXPECT_ADMIN unless a test sets it
  });

/** A lib directory holding one mainnet series record, so the keeper knows a series exists. */
const libWithMainnetSeries = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-lib-'));
  fs.writeFileSync(path.join(dir, 'ustry-v2-mainnet-test.json'), JSON.stringify({ version: 2, network: 'mainnet', series: 'C' + 'A'.repeat(55), label: 'test' }));
  return dir;
};

test('mainnet with a series record but no --expect-admin or USTRY_EXPECT_ADMIN fails, even in --dry-run', () => {
  const r = run(['mainnet', '--dry-run'], { USTRY_KEEPER_LIB: libWithMainnetSeries() });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /expected admin is mandatory once a series exists/);
});

test('mainnet with a series record and an empty USTRY_EXPECT_ADMIN (an unset GitHub variable) fails too', () => {
  const r = run(['mainnet', '--dry-run'], { USTRY_KEEPER_LIB: libWithMainnetSeries(), USTRY_EXPECT_ADMIN: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mandatory/);
});

test('mainnet with a requested --series (no record yet) also needs the expected admin', () => {
  const emptyLib = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-lib-'));
  const r = run(['mainnet', '--dry-run', '--series', 'C' + 'B'.repeat(55)], { USTRY_KEEPER_LIB: emptyLib });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mandatory/);
});

test('mainnet with a non-G expected admin fails', () => {
  const r = run(['mainnet', '--dry-run', '--expect-admin', 'not-an-address']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /must be a G… account/);
});

test('no signer and no --dry-run still refuses', () => {
  const r = run(['testnet']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--key/);
});

test('--ttl-extend-to-days must be above --ttl-extend-days', () => {
  const r = run(['testnet', '--dry-run', '--ttl-extend-days', '14', '--ttl-extend-to-days', '14']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /must be larger than --ttl-extend-days/);
});

test('--measure only makes sense with --dry-run', () => {
  const r = run(['testnet', '--key', 'env:NOPE', '--measure']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--measure only simulates/);
});
