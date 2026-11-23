// Build provenance for the USTRY deploy scripts (USTRY-ISSUES.md #4).
//
// Hashing the local target/ WASM and then comparing the chain with that same file proves nothing:
// any local build passes, including one made with the wrong toolchain or from a modified tree. The
// reference is a committed manifest instead: pinned-wasm/ustry-v2-release/SHA256SUMS, produced by
// a release build with rustc 1.96.1 and stellar CLI 27.0.0.
//
// Two different jobs, kept apart on purpose:
//   * DEPLOY (deploy_ustry_v2.mjs, deploy_ustry_market.mjs): refuses any WASM whose sha256 is not
//     listed in SHA256SUMS. That pin alone proves which build goes on chain, so the compiler on the
//     deploy machine is irrelevant there; it is only printed for information.
//   * FILL / VERIFY (`node ustry_release.mjs fill | verify-build`, below): the one place the
//     compiler matters, because it produces the bytes that get pinned. It requires rustc 1.96.1 and
//     stellar CLI 27.0.0 (`RUSTUP_TOOLCHAIN=1.96.1 stellar contract build`) and writes or compares
//     SHA256SUMS.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

export const REQUIRED_RUSTC = '1.96.1';
export const REQUIRED_STELLAR_CLI = '27.0.0';
/** What an unfilled SHA256SUMS line carries instead of a hash. It never matches a real build. */
export const PLACEHOLDER_HASH = 'REPLACE_WITH_RELEASE_BUILD_SHA256';
export const MANIFEST_DIR = 'pinned-wasm/ustry-v2-release';
/** The three binaries a mainnet USTRY deployment is made of, in manifest order. */
export const RELEASE_WASMS = ['spield_ustry_series.wasm', 'spield_rwa_token.wasm', 'spield_ustry_market.wasm'];
export const WASM_DIR = 'target/wasm32v1-none/release';

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Parse `<sha256>  <file name>` lines (the `sha256sum` / `shasum -a 256` format). Blank lines and
 * `#` comments are ignored. A hash is 64 hex digits or the PLACEHOLDER_HASH marker; anything else
 * is a malformed manifest and throws, so a typo cannot quietly pin nothing.
 */
export function parseSha256Sums(text) {
  const out = new Map();
  for (const [i, raw] of String(text ?? '').split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(\S+)\s+\*?(\S+)$/.exec(line);
    if (!m) throw new Error(`SHA256SUMS line ${i + 1} is not "<sha256>  <file name>": ${line}`);
    const [, sum, name] = m;
    if (sum !== PLACEHOLDER_HASH && !/^[0-9a-fA-F]{64}$/.test(sum))
      throw new Error(`SHA256SUMS line ${i + 1}: "${sum}" is not a sha256`);
    if (out.has(name)) throw new Error(`SHA256SUMS lists ${name} twice`);
    out.set(name, sum === PLACEHOLDER_HASH ? sum : sum.toLowerCase());
  }
  return out;
}

/** Whether one local WASM hash is pinned. Returns `{ ok, reason }`. */
export function checkPinned(manifest, name, sha) {
  if (!manifest) return { ok: false, reason: 'no manifest' };
  const pinned = manifest.get(name);
  if (!pinned) return { ok: false, reason: `${name} is not in SHA256SUMS` };
  if (pinned === PLACEHOLDER_HASH)
    return {
      ok: false,
      reason: `${name} is still the placeholder in SHA256SUMS: fill it from a rustc ${REQUIRED_RUSTC} release build first`,
    };
  if (pinned !== String(sha).toLowerCase())
    return { ok: false, reason: `${name} hashes to ${sha}, but SHA256SUMS pins ${pinned}` };
  return { ok: true, reason: 'pinned' };
}

/** `rustc 1.96.1 (abc 2026-01-01)` → `1.96.1`, or null. */
export const parseRustcVersion = (out) => /^rustc\s+(\d+\.\d+\.\d+(?:-\S+)?)/.exec(String(out ?? '').trim())?.[1] ?? null;
/** `stellar 27.0.0 (hash)` → `27.0.0`, or null. */
export const parseStellarVersion = (out) => /^stellar\s+(\d+\.\d+\.\d+(?:-\S+)?)/m.exec(String(out ?? '').trim())?.[1] ?? null;

/**
 * Every reason this machine cannot PRODUCE the pinned build (used by `fill` / `verify-build`, never
 * by a deploy). `stellarOutput` is checked only when given.
 */
export function toolchainProblems({ rustcOutput, stellarOutput }) {
  const problems = [];
  const rustc = parseRustcVersion(rustcOutput);
  if (rustc !== REQUIRED_RUSTC)
    problems.push(`rustc is ${rustc ?? 'unreadable'}, the pinned release build needs ${REQUIRED_RUSTC}`);
  if (stellarOutput !== undefined) {
    const cli = parseStellarVersion(stellarOutput);
    if (cli !== REQUIRED_STELLAR_CLI)
      problems.push(`stellar CLI is ${cli ?? 'unreadable'}, the pinned release build needs ${REQUIRED_STELLAR_CLI}`);
  }
  return problems;
}

/**
 * Decide whether a deploy may go ahead. Pure: takes the facts, returns what is wrong.
 *
 *   network        'mainnet' | 'testnet'
 *   hashes         { 'spield_ustry_series.wasm': <sha256>, … }  the local WASMs about to be deployed
 *   optionalNames  names that are checked only when SHA256SUMS lists them (the testnet-only NAV feed)
 *   manifestText   contents of SHA256SUMS, or null when the file is missing
 *   allowUnpinned  testnet only: downgrade every finding to a warning
 *   rustcOutput, stellarOutput   what the deploy machine reports. INFORMATIONAL ONLY: the sha256 pin
 *                  already proves which build is deployed, so a different compiler here changes
 *                  nothing. It is returned in `info` for the log, never as a problem.
 *
 * Returns `{ ok, problems, warnings, info }`. `ok` is false whenever a mainnet deploy would be
 * unpinned, and on testnet unless `allowUnpinned`. `allowUnpinned` on mainnet is itself a problem.
 */
export function releaseCheck({ network, hashes, optionalNames = [], manifestText, rustcOutput, stellarOutput, allowUnpinned = false }) {
  const findings = [];
  let manifest = null;
  if (manifestText == null) findings.push(`pinned manifest ${MANIFEST_DIR}/SHA256SUMS is missing`);
  else {
    try {
      manifest = parseSha256Sums(manifestText);
    } catch (e) {
      findings.push(e.message);
    }
  }
  for (const [name, sha] of Object.entries(hashes)) {
    if (optionalNames.includes(name) && !manifest?.has(name)) continue;
    const r = checkPinned(manifest, name, sha);
    if (!r.ok && r.reason !== 'no manifest') findings.push(r.reason);
  }
  const problems = [];
  const warnings = [];
  if (network === 'mainnet') {
    if (allowUnpinned) problems.push('--allow-unpinned is testnet only');
    problems.push(...findings);
  } else if (allowUnpinned) warnings.push(...findings);
  else problems.push(...findings);
  return { ok: problems.length === 0, problems, warnings, info: toolchainInfo({ rustcOutput, stellarOutput }) };
}

/** One printable line about the deploy machine's toolchain. Never a failure. */
export function toolchainInfo({ rustcOutput, stellarOutput } = {}) {
  const rustc = parseRustcVersion(rustcOutput);
  const parts = [`rustc ${rustc ?? 'not found'}`];
  if (stellarOutput !== undefined) parts.push(`stellar CLI ${parseStellarVersion(stellarOutput) ?? 'not found'}`);
  const note =
    rustc === REQUIRED_RUSTC
      ? ''
      : ` (not ${REQUIRED_RUSTC}; irrelevant for a deploy: the SHA256SUMS pin proves the build. It matters only when filling the manifest)`;
  return `deploy machine toolchain (informational): ${parts.join(', ')}${note}`;
}

/** The pinned hash for one file name, or null when it is missing or still the placeholder. */
export function pinnedHash(manifestText, name) {
  const h = manifestText == null ? undefined : parseSha256Sums(manifestText).get(name);
  return h && h !== PLACEHOLDER_HASH ? h : null;
}

/** Read SHA256SUMS under `root`, or null when it does not exist. */
export function readManifestText(root, dir = MANIFEST_DIR) {
  const f = path.join(root, dir, 'SHA256SUMS');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
}

/**
 * Run `rustc --version` (and `stellar version` when asked) in the contract workspace. There is no
 * rust-toolchain file there: the compiler is whatever rustup's default is, unless RUSTUP_TOOLCHAIN
 * is set in the environment (which is how `fill` / `verify-build` select 1.96.1).
 */
export function readToolchain(root, { stellar = false } = {}) {
  const run = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  return { rustcOutput: run('rustc', ['--version']), ...(stellar ? { stellarOutput: run('stellar', ['version']) } : {}) };
}

/**
 * The whole pre-flight, for a deploy script: hash the local WASMs and check them against the
 * manifest (the toolchain is only printed), and throw with every problem listed. Returns `{ hashes (by file name), warnings }`.
 * Call it before the first transaction.
 */
export function assertReleaseBuild({ root, network, wasmPaths, optionalNames = [], allowUnpinned = false, needStellarCli = false }) {
  const hashes = {};
  for (const p of wasmPaths) {
    if (!fs.existsSync(p)) throw new Error(`Build ${path.basename(p, '.wasm')} first: stellar contract build`);
    hashes[path.basename(p)] = sha256Hex(fs.readFileSync(p));
  }
  const r = releaseCheck({
    network,
    hashes,
    optionalNames,
    manifestText: readManifestText(root),
    allowUnpinned,
    ...readToolchain(root, { stellar: needStellarCli }),
  });
  console.log(r.info);
  for (const w of r.warnings) console.warn(`WARNING (unpinned, testnet): ${w}`);
  if (!r.ok)
    throw new Error(
      `Refusing to deploy an unpinned build:\n- ${r.problems.join('\n- ')}\n` +
        `Fill ${MANIFEST_DIR}/SHA256SUMS from a pinned release build first: node scripts/ustry_release.mjs fill.` +
        (network === 'testnet' ? ' (Testnet only: --allow-unpinned.)' : ''),
    );
  return { hashes, warnings: r.warnings };
}

// ---------------------------------------------------------------- fill / verify-build (the only place the compiler matters)

/**
 * Compare local WASM hashes with the manifest. Returns one row per name:
 * `{ name, status: 'match' | 'mismatch' | 'placeholder' | 'unlisted', pinned, actual }`.
 */
export function compareToManifest(manifest, hashes) {
  return Object.entries(hashes).map(([name, actual]) => {
    const pinned = manifest?.get(name) ?? null;
    const status = pinned == null ? 'unlisted' : pinned === PLACEHOLDER_HASH ? 'placeholder' : pinned === String(actual).toLowerCase() ? 'match' : 'mismatch';
    return { name, status, pinned, actual };
  });
}

/** The header `fill` writes once every line is a real hash. */
export const manifestHeader = ({ rustc, cli, stamp }) =>
  [
    `# Pinned sha256 of the USTRY v2 release build. Written by \`node scripts/ustry_release.mjs fill\` on ${stamp}.`,
    `# Built with rustc ${rustc} and stellar CLI ${cli} (RUSTUP_TOOLCHAIN=${rustc} stellar contract build).`,
    '# The deploy scripts refuse any WASM whose sha256 is not listed here; see README.md in this folder.',
    '# Format: <sha256>  <file name>',
  ].join('\n');

/**
 * Put real hashes into the manifest text. Placeholder and missing lines are filled; a line that
 * already holds a different real hash is a CONFLICT and nothing is written unless `force`, because
 * changing a pin must be deliberate. Returns `{ text, changed, conflicts }` where `text` is the new
 * file content (unchanged when there are unforced conflicts).
 */
export function fillManifest(text, hashes, { force = false, header = null } = {}) {
  const manifest = parseSha256Sums(text ?? '');
  const conflicts = [];
  const changed = [];
  for (const [name, actual] of Object.entries(hashes)) {
    const pinned = manifest.get(name);
    if (pinned && pinned !== PLACEHOLDER_HASH && pinned !== actual.toLowerCase()) conflicts.push({ name, pinned, actual });
    if (pinned !== actual.toLowerCase()) changed.push(name);
  }
  if (conflicts.length && !force) return { text: text ?? '', changed: [], conflicts };
  const lines = String(text ?? '').split('\n');
  const seen = new Set();
  const out = lines.map((raw) => {
    const m = /^(\S+)(\s+\*?)(\S+)$/.exec(raw.trim());
    if (!m || raw.trim().startsWith('#') || !(m[3] in hashes)) return raw;
    seen.add(m[3]);
    return `${hashes[m[3]].toLowerCase()}  ${m[3]}`;
  });
  while (out.length && out.at(-1) === '') out.pop();
  for (const name of Object.keys(hashes)) if (!seen.has(name)) out.push(`${hashes[name].toLowerCase()}  ${name}`);
  let result = `${out.join('\n')}\n`;
  const complete = ![...parseSha256Sums(result).values()].includes(PLACEHOLDER_HASH);
  if (complete && header) {
    const body = result.split('\n');
    let i = 0;
    while (i < body.length && body[i].startsWith('#')) i++;
    result = `${header}\n${body.slice(i).join('\n')}`;
  }
  return { text: result, changed, conflicts };
}

/** What to tell someone whose machine cannot produce the pinned build. */
export const toolchainAdvice = () =>
  [
    `The pinned bytes come from rustc ${REQUIRED_RUSTC} and stellar CLI ${REQUIRED_STELLAR_CLI}; a different compiler changes the hash.`,
    `  rustup toolchain install ${REQUIRED_RUSTC} --target wasm32v1-none      # once; 1.96.1 can sit beside your default`,
    `  RUSTUP_TOOLCHAIN=${REQUIRED_RUSTC} stellar contract build               # builds with 1.96.1 without changing the default`,
    `  (cargo +${REQUIRED_RUSTC} build --release --target wasm32v1-none also selects 1.96.1, but use \`stellar contract build\` so the bytes match how the pin is made.)`,
    `  stellar CLI ${REQUIRED_STELLAR_CLI}: cargo install --locked stellar-cli --version ${REQUIRED_STELLAR_CLI}`,
    `Then re-run this command with RUSTUP_TOOLCHAIN=${REQUIRED_RUSTC} set (or pass --build to build here).`,
  ].join('\n');

function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (n) => rest.includes(`--${n}`);
  if (!['fill', 'verify-build'].includes(cmd)) {
    console.error(
      'usage: node scripts/ustry_release.mjs <fill | verify-build> [--build] [--force]\n' +
        '  verify-build  hash the three WASMs and compare with SHA256SUMS (exit 1 on any difference)\n' +
        '  fill          write those hashes into SHA256SUMS (refuses to change a real pin without --force)\n' +
        `  --build       run \`stellar contract build\` first, with RUSTUP_TOOLCHAIN=${REQUIRED_RUSTC} unless already set`,
    );
    process.exit(2);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (flag('build')) process.env.RUSTUP_TOOLCHAIN ||= REQUIRED_RUSTC;
  const tc = readToolchain(root, { stellar: true });
  console.log(`rustc: ${parseRustcVersion(tc.rustcOutput) ?? 'not found'}   stellar CLI: ${parseStellarVersion(tc.stellarOutput) ?? 'not found'}`);
  const problems = toolchainProblems(tc);
  if (problems.length) {
    console.error(`\nCannot ${cmd} on this toolchain:\n- ${problems.join('\n- ')}\n\n${toolchainAdvice()}`);
    process.exit(1);
  }
  if (flag('build')) {
    console.log('\nstellar contract build ...');
    const r = spawnSync('stellar', ['contract', 'build'], { cwd: root, stdio: 'inherit', env: process.env });
    if (r.status !== 0) {
      console.error('stellar contract build failed');
      process.exit(1);
    }
  }
  const hashes = {};
  for (const name of RELEASE_WASMS) {
    const f = path.join(root, WASM_DIR, name);
    if (!fs.existsSync(f)) {
      console.error(`${f} is missing. Build first (RUSTUP_TOOLCHAIN=${REQUIRED_RUSTC} stellar contract build) or pass --build.`);
      process.exit(1);
    }
    hashes[name] = sha256Hex(fs.readFileSync(f));
  }
  const text = readManifestText(root);
  const rows = compareToManifest(text == null ? null : parseSha256Sums(text), hashes);
  for (const r of rows) console.log(`${r.status.padEnd(11)} ${r.actual}  ${r.name}${r.status === 'mismatch' ? `  (pinned ${r.pinned})` : ''}`);
  if (cmd === 'verify-build') {
    const bad = rows.filter((r) => r.status !== 'match');
    if (bad.length) {
      console.error(`\n${bad.length} of ${rows.length} do not match SHA256SUMS. ${bad.some((r) => r.status === 'placeholder') ? 'Run `fill` to pin them.' : 'This build is not the pinned release.'}`);
      process.exit(1);
    }
    console.log('\nAll three WASMs match the pinned manifest.');
    return;
  }
  const rustc = parseRustcVersion(tc.rustcOutput);
  const cli = parseStellarVersion(tc.stellarOutput);
  const res = fillManifest(text, hashes, { force: flag('force'), header: manifestHeader({ rustc, cli, stamp: new Date().toISOString().slice(0, 10) }) });
  const describe = (c) => `- ${c.name}: pinned ${c.pinned}, this build ${c.actual}`;
  // `fillManifest` reports conflicts even when forced; only an unforced conflict stops the write.
  if (res.conflicts.length && !flag('force')) {
    console.error(`\nRefusing to overwrite a real pin (pass --force only if you mean to re-pin):\n${res.conflicts.map(describe).join('\n')}`);
    process.exit(1);
  }
  if (res.conflicts.length) console.log(`\nRe-pinning (--force):\n${res.conflicts.map(describe).join('\n')}`);
  fs.mkdirSync(path.join(root, MANIFEST_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, MANIFEST_DIR, 'SHA256SUMS'), res.text);
  console.log(res.changed.length ? `\nWrote ${MANIFEST_DIR}/SHA256SUMS (${res.changed.join(', ')}).\nBuild a second time from a clean checkout and run verify-build before committing.` : '\nSHA256SUMS already matches this build; nothing to write.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
