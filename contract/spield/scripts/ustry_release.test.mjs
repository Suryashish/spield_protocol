import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANIFEST_DIR,
  PLACEHOLDER_HASH,
  RELEASE_WASMS,
  checkPinned,
  compareToManifest,
  fillManifest,
  manifestHeader,
  parseRustcVersion,
  parseStellarVersion,
  toolchainAdvice,
  toolchainInfo,
  parseSha256Sums,
  pinnedHash,
  releaseCheck,
  toolchainProblems,
} from './ustry_release.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const RUSTC_OK = 'rustc 1.96.1 (abcdef123 2026-05-01)';
const STELLAR_OK = 'stellar 27.0.0 (5a7c5fe)\nstellar-xdr 27.0.0';
const manifest = `# pinned\n${A}  spield_ustry_series.wasm\n${B}  spield_rwa_token.wasm\n${C}  spield_ustry_market.wasm\n`;
const hashes = { 'spield_ustry_series.wasm': A, 'spield_rwa_token.wasm': B };
const base = { network: 'mainnet', hashes, manifestText: manifest, rustcOutput: RUSTC_OK, stellarOutput: STELLAR_OK };

test('a build whose hashes are all pinned is accepted on mainnet', () => {
  const r = releaseCheck(base);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('mainnet refuses a WASM whose sha256 is not in the manifest', () => {
  const r = releaseCheck({ ...base, hashes: { ...hashes, 'spield_rwa_token.wasm': 'd'.repeat(64) } });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /spield_rwa_token\.wasm hashes to d+, but SHA256SUMS pins b+/);
});

test('mainnet refuses a file the manifest does not list at all', () => {
  const r = releaseCheck({ ...base, hashes: { ...hashes, 'spield_extra.wasm': A } });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /spield_extra\.wasm is not in SHA256SUMS/);
});

test('the placeholder manifest refuses to deploy to mainnet', () => {
  const placeholder = `${PLACEHOLDER_HASH}  spield_ustry_series.wasm\n${PLACEHOLDER_HASH}  spield_rwa_token.wasm\n${PLACEHOLDER_HASH}  spield_ustry_market.wasm\n`;
  const r = releaseCheck({ ...base, manifestText: placeholder });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /still the placeholder/);
});

test('a missing manifest refuses on mainnet', () => {
  const r = releaseCheck({ ...base, manifestText: null });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /manifest .* is missing/);
});

test('deploy path: the deploy machine\'s compiler is informational only, the pin decides', () => {
  // The default rustc here is 1.99.1 and the CLI may be anything: a pinned build still deploys.
  const r = releaseCheck({ ...base, rustcOutput: 'rustc 1.99.1 (58cf8f9c3 2026-10-13)', stellarOutput: 'stellar 26.1.0 (x)' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.problems, []);
  assert.match(r.info, /rustc 1\.99\.1/);
  assert.match(r.info, /irrelevant for a deploy/);
  // Unreadable or missing toolchain output does not block it either.
  assert.equal(releaseCheck({ ...base, rustcOutput: '', stellarOutput: undefined }).ok, true);
  // But an unpinned build still refuses regardless of the compiler.
  assert.equal(releaseCheck({ ...base, rustcOutput: RUSTC_OK, hashes: { ...hashes, 'spield_rwa_token.wasm': 'd'.repeat(64) } }).ok, false);
});

test('toolchainInfo prints the facts and flags nothing when the pinned compiler is present', () => {
  assert.doesNotMatch(toolchainInfo({ rustcOutput: RUSTC_OK, stellarOutput: STELLAR_OK }), /irrelevant/);
  assert.match(toolchainInfo({ rustcOutput: RUSTC_OK, stellarOutput: STELLAR_OK }), /rustc 1\.96\.1, stellar CLI 27\.0\.0/);
  assert.match(toolchainInfo({ rustcOutput: '' }), /rustc not found/);
});

test('fill / verify-build path: only that path requires rustc 1.96.1 and CLI 27.0.0', () => {
  assert.equal(toolchainProblems({ rustcOutput: 'rustc 1.99.1 (x)', stellarOutput: STELLAR_OK }).length, 1);
  assert.match(toolchainProblems({ rustcOutput: 'rustc 1.99.1 (x)' }).join(), /rustc is 1\.99\.1/);
  assert.match(toolchainProblems({ rustcOutput: RUSTC_OK, stellarOutput: 'stellar 26.1.0 (x)' }).join(), /stellar CLI is 26\.1\.0/);
  assert.equal(toolchainProblems({ rustcOutput: '' }).length, 1); // unreadable fails closed
  assert.equal(parseStellarVersion(STELLAR_OK), '27.0.0');
  assert.match(toolchainAdvice(), /RUSTUP_TOOLCHAIN=1\.96\.1 stellar contract build/);
});

test('--allow-unpinned is refused on mainnet', () => {
  const r = releaseCheck({ ...base, allowUnpinned: true });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /testnet only/);
  // and it does not rescue an unpinned build there
  const r2 = releaseCheck({ ...base, allowUnpinned: true, hashes: { ...hashes, 'spield_ustry_series.wasm': 'e'.repeat(64) } });
  assert.equal(r2.ok, false);
});

test('testnet refuses an unpinned build unless --allow-unpinned, which only warns', () => {
  const unpinned = { ...base, network: 'testnet', hashes: { ...hashes, 'spield_ustry_series.wasm': 'e'.repeat(64) } };
  assert.equal(releaseCheck(unpinned).ok, false);
  const r = releaseCheck({ ...unpinned, allowUnpinned: true });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.length >= 1);
});

test('the testnet-only NAV feed is checked only if the manifest lists it', () => {
  const withNav = { ...base, network: 'testnet', hashes: { ...hashes, 'spield_ustry_nav.wasm': 'f'.repeat(64) }, optionalNames: ['spield_ustry_nav.wasm'] };
  assert.equal(releaseCheck(withNav).ok, true);
  assert.equal(releaseCheck({ ...withNav, manifestText: `${manifest}${A}  spield_ustry_nav.wasm\n` }).ok, false);
});

test('manifest parsing: comments, uppercase hashes and malformed lines', () => {
  const m = parseSha256Sums(`# c\n\n${A.toUpperCase()}  x.wasm\n${B} *y.wasm\n`);
  assert.equal(m.get('x.wasm'), A);
  assert.equal(m.get('y.wasm'), B);
  assert.throws(() => parseSha256Sums('not-a-hash  x.wasm'), /not a sha256/);
  assert.throws(() => parseSha256Sums('onlyonefield'), /<sha256>  <file name>/);
  assert.throws(() => parseSha256Sums(`${A}  x.wasm\n${B}  x.wasm`), /twice/);
});

test('checkPinned and pinnedHash agree on the placeholder', () => {
  const m = parseSha256Sums(`${PLACEHOLDER_HASH}  x.wasm\n${A}  y.wasm`);
  assert.equal(checkPinned(m, 'x.wasm', A).ok, false);
  assert.equal(checkPinned(m, 'y.wasm', A).ok, true);
  assert.equal(pinnedHash(`${PLACEHOLDER_HASH}  x.wasm`, 'x.wasm'), null);
  assert.equal(pinnedHash(`${A}  x.wasm`, 'x.wasm'), A);
});

test('toolchain parsing', () => {
  assert.equal(parseRustcVersion('rustc 1.96.1 (abc 2026-01-01)'), '1.96.1');
  assert.equal(parseRustcVersion('garbage'), null);
  assert.deepEqual(toolchainProblems({ rustcOutput: RUSTC_OK }), []);
  assert.equal(toolchainProblems({ rustcOutput: RUSTC_OK, stellarOutput: 'stellar 27.0.1' }).length, 1);
});

test('the committed SHA256SUMS parses and is still the placeholder, so mainnet refuses today', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const text = fs.readFileSync(path.join(root, MANIFEST_DIR, 'SHA256SUMS'), 'utf8');
  const m = parseSha256Sums(text);
  assert.deepEqual([...m.keys()].sort(), ['spield_rwa_token.wasm', 'spield_ustry_market.wasm', 'spield_ustry_series.wasm']);
  const filled = [...m.values()].filter((h) => h !== PLACEHOLDER_HASH);
  if (filled.length === 0) {
    const r = releaseCheck({ ...base, manifestText: text });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /placeholder/);
  } else {
    // Once the owner fills it in, every line must be a real hash, never a mix.
    assert.equal(filled.length, m.size);
  }
});

const names = Object.fromEntries(RELEASE_WASMS.map((n, i) => [n, ['1', '2', '3'][i].repeat(64)]));

test('compareToManifest: match, mismatch, placeholder and unlisted', () => {
  const m = parseSha256Sums(`${names[RELEASE_WASMS[0]]}  ${RELEASE_WASMS[0]}\n${A}  ${RELEASE_WASMS[1]}\n${PLACEHOLDER_HASH}  ${RELEASE_WASMS[2]}`);
  const rows = compareToManifest(m, { ...names, 'spield_extra.wasm': A });
  assert.deepEqual(rows.map((r) => r.status), ['match', 'mismatch', 'placeholder', 'unlisted']);
  assert.equal(compareToManifest(null, names)[0].status, 'unlisted');
});

test('fillManifest replaces placeholders, keeps comments, and rewrites the header once complete', () => {
  const placeholder = `# PLACEHOLDER\n# more\n${RELEASE_WASMS.map((n) => `${PLACEHOLDER_HASH}  ${n}`).join('\n')}\n`;
  const header = manifestHeader({ rustc: '1.96.1', cli: '27.0.0', stamp: '2026-11-22' });
  const r = fillManifest(placeholder, names, { header });
  assert.deepEqual(r.changed, RELEASE_WASMS);
  assert.deepEqual(r.conflicts, []);
  const m = parseSha256Sums(r.text);
  for (const n of RELEASE_WASMS) assert.equal(m.get(n), names[n]);
  assert.doesNotMatch(r.text, /PLACEHOLDER/);
  assert.match(r.text, /rustc 1\.96\.1 and stellar CLI 27\.0\.0/);
  // The filled manifest now accepts that build on mainnet and nothing else.
  assert.equal(releaseCheck({ network: 'mainnet', hashes: names, manifestText: r.text }).ok, true);
  assert.equal(releaseCheck({ network: 'mainnet', hashes: { ...names, [RELEASE_WASMS[0]]: A }, manifestText: r.text }).ok, false);
  // Re-filling the same build changes nothing.
  assert.deepEqual(fillManifest(r.text, names, { header }).changed, []);
});

test('fillManifest never silently changes a real pin; --force does', () => {
  const pinned = RELEASE_WASMS.map((n) => `${A}  ${n}`).join('\n') + '\n';
  const r = fillManifest(pinned, names);
  assert.equal(r.conflicts.length, 3);
  assert.equal(r.text, pinned);
  assert.deepEqual(r.changed, []);
  const forced = fillManifest(pinned, names, { force: true });
  assert.equal(parseSha256Sums(forced.text).get(RELEASE_WASMS[0]), names[RELEASE_WASMS[0]]);
});

test('fillManifest appends a file the manifest did not list and keeps a partial manifest partial', () => {
  const partial = `${PLACEHOLDER_HASH}  ${RELEASE_WASMS[0]}\n`;
  const r = fillManifest(partial, { [RELEASE_WASMS[0]]: names[RELEASE_WASMS[0]], [RELEASE_WASMS[1]]: names[RELEASE_WASMS[1]] }, { header: '# HEADER' });
  assert.equal(parseSha256Sums(r.text).size, 2);
  assert.ok(r.text.startsWith('# HEADER')); // no placeholder left, so the header is rewritten
  const still = fillManifest(`${PLACEHOLDER_HASH}  ${RELEASE_WASMS[0]}\n${PLACEHOLDER_HASH}  ${RELEASE_WASMS[1]}\n`, { [RELEASE_WASMS[0]]: A }, { header: '# HEADER' });
  assert.ok(!still.text.startsWith('# HEADER')); // a placeholder remains: header untouched
});
