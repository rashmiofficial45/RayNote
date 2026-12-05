#!/usr/bin/env node

const { spawnSync } = require('child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const cli = path.join(rootDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const args = process.argv.slice(2);
const options = { cwd: rootDir, stdio: 'inherit', env: process.env };

function run(binary, argv) {
  const result = spawnSync(binary, argv, options);
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

function main() {
  if (args[0] !== 'build') return run(process.execPath, [cli, ...args]);

  const runnerArguments = args.indexOf('--');
  const end = runnerArguments === -1 ? args.length : runnerArguments;
  if (args.slice(1, end).some(arg => arg === '--no-bundle' || arg === '--help' || arg === '-h')) {
    return run(process.execPath, [cli, ...args]);
  }
  const tauriArgs = [];
  let target;
  let isDebug = false;
  let wantsDmg = true;
  let hasBundleOption = false;
  for (let i = 0; i < end; i++) {
    const arg = args[i];
    const [option, inlineValue] = arg.split('=', 2);
    if (option === '--bundles' || option === '-b') {
      hasBundleOption = true;
      const values = inlineValue === undefined ? [] : [inlineValue];
      while (i + 1 < end && /^(?:app|dmg|ios)(?:,(?:app|dmg|ios))*$/.test(args[i + 1])) {
        values.push(args[++i]);
      }
      const bundles = values.flatMap(value => value.split(','));
      wantsDmg = bundles.includes('dmg');
      if (wantsDmg) {
        const adjusted = [...new Set(bundles.map(bundle => bundle === 'dmg' ? 'app' : bundle))].join(',');
        tauriArgs.push(...(inlineValue === undefined ? [option, adjusted] : [`${option}=${adjusted}`]));
      } else {
        tauriArgs.push(arg, ...values.slice(inlineValue === undefined ? 0 : 1));
      }
    } else {
      tauriArgs.push(arg);
      if (option === '--target' || option === '-t') target = inlineValue ?? args[i + 1];
      if (arg === '--debug' || arg === '-d') isDebug = true;
    }
  }
  if (!hasBundleOption) tauriArgs.push('--bundles', 'app');
  tauriArgs.push(...args.slice(end));
  if (!wantsDmg) return run(process.execPath, [cli, ...tauriArgs]);

  const workDir = mkdtempSync(path.join(tmpdir(), 'raynote-build-'));
  try {
    const marker = path.join(workDir, 'started');
    writeFileSync(marker, '');
    const buildStatus = run(process.execPath, [cli, ...tauriArgs]);
    if (buildStatus !== 0) return buildStatus;

    const dmgArgs = ['--built-after', marker];
    if (target) dmgArgs.push('--target', target);
    if (isDebug) dmgArgs.push('--debug');
    return run('bash', [path.join(rootDir, 'scripts', 'package-dmg.sh'), ...dmgArgs]);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

process.exitCode = main();
