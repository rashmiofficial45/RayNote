/// <reference types="node" />
// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const temporaryRoots: string[] = [];
afterEach(() => { for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function runWrapper(args: string[]) {
  const child = vi.fn().mockReturnValue({ status: 0 });
  const write = vi.fn();
  const remove = vi.fn();
  const code = readFileSync(path.join(projectRoot, 'scripts/tauri-wrapper.cjs'), 'utf8');
  vm.runInNewContext(code, {
    __dirname: path.join(projectRoot, 'scripts'),
    require: (name: string) => {
      if (name === 'child_process' || name === 'node:child_process') return { spawnSync: child };
      if (name === 'path' || name === 'node:path') return path;
      if (name === 'os' || name === 'node:os') return { tmpdir };
      if (name === 'fs' || name === 'node:fs') {
        return { mkdtempSync: () => '/mock/build', writeFileSync: write, rmSync: remove };
      }
      throw new Error(`Unexpected require ${name}`);
    },
    process: { argv: ['node', 'tauri-wrapper.cjs', ...args], execPath: '/mock/node', env: {} },
    console: { log: () => {}, error: () => {} },
  });
  return { calls: child.mock.calls, write, remove };
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'raynote-packaging-test-'));
  temporaryRoots.push(root);
  const scripts = path.join(root, 'scripts');
  const bin = path.join(root, 'bin');
  const target = 'aarch64-apple-darwin';
  const bundle = path.join(root, 'src-tauri', 'target', target, 'release', 'bundle');
  const app = path.join(bundle, 'macos', 'rayNote.app');
  const executable = path.join(app, 'Contents', 'MacOS', 'raynote');
  const dmg = path.join(bundle, 'dmg', 'rayNote_2.7.1_aarch64.dmg');
  const marker = path.join(root, 'build-marker');
  for (const dir of [scripts, bin, path.join(root, 'src-tauri', 'icons'), path.dirname(executable), path.dirname(dmg)]) {
    mkdirSync(dir, { recursive: true });
  }
  cpSync(path.join(projectRoot, 'scripts', 'package-dmg.sh'), path.join(scripts, 'package-dmg.sh'));
  const config = {
    productName: 'RayNote',
    identifier: 'com.raynote.desktop',
    version: '2.7.1',
    bundle: { macOS: { minimumSystemVersion: '11.0' } },
  };
  writeFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), JSON.stringify(config));
  writeFileSync(path.join(root, 'src-tauri', 'icons', 'dmg-background.png'), 'fixture');
  writeFileSync(path.join(app, 'Contents', 'Info.plist'), 'bundle metadata');
  writeFileSync(path.join(app, 'Contents', 'magic.txt'), 'signed resource');
  writeFileSync(executable, 'linked app executable');
  chmodSync(executable, 0o755);
  writeFileSync(marker, '');
  utimesSync(marker, new Date('2026-01-01'), new Date('2026-01-01'));
  utimesSync(executable, new Date('2025-01-01'), new Date('2025-01-01'));

  const commands = `
set -eu
case "${'${0##*/}'}" in
  uname) echo Darwin ;;
  plutil)
    case "$2" in
      CFBundleIdentifier) echo com.raynote.desktop ;;
      CFBundleExecutable) echo raynote ;;
      CFBundleShortVersionString) echo "$MOCK_VERSION" ;;
      LSMinimumSystemVersion) echo 11.0 ;;
      *) exit 97 ;;
    esac ;;
  lipo) echo "$MOCK_ARCH" ;;
  codesign) test "$1" = --verify ;;
  vtool) printf '  minos 11.0\\n' ;;
  pnpm)
    echo "BUILT_NATIVELY=$*"
    touch "$MOCK_APP/Contents/MacOS/raynote" ;;
  cp|rm|mv|mkdir)
    for arg in "$@"; do
      case "$arg" in
        /Applications|/Applications/*|/Volumes|/Volumes/*|"$HOME"/Desktop|"$HOME"/Desktop/*)
          echo "Unexpected install or Desktop write: $arg" >&2
          exit 98 ;;
      esac
    done
    exec "/bin/${'${0##*/}'}" "$@" ;;
  dmgbuild)
    echo "STAGED_APP=$RAYNOTE_APP_PATH"
    printf '%s' 'new disk image' > "${'${@: -1}'}" ;;
  hdiutil)
    case "$1" in
      attach)
        while [ "$1" != -mountpoint ]; do shift; done
        cp -R "$MOCK_APP" "$2/RayNote.app"
        if [ "$MOCK_TAMPERED" = yes ]; then
          echo corrupt > "$2/RayNote.app/Contents/magic.txt"
        fi
        ln -s /Applications "$2/Applications" ;;
      detach)
        rm -r "$2/RayNote.app"
        rm "$2/Applications" ;;
      verify) ;;
      *) exit 97 ;;
    esac ;;
  *) exit 97 ;;
esac
`;
  for (const command of ['uname', 'plutil', 'lipo', 'codesign', 'vtool', 'pnpm', 'cp', 'rm', 'mv', 'mkdir', 'dmgbuild', 'hdiutil']) {
    const script = path.join(bin, command);
    writeFileSync(script, '#!/bin/bash\n' + commands);
    chmodSync(script, 0o755);
  }

  return {
    app, dmg, marker,
    run(args: string[] = [], environment: Record<string, string> = {}) {
      return spawnSync('/bin/bash', [path.join(scripts, 'package-dmg.sh'), '--target', target, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: [bin, process.env.PATH].join(path.delimiter),
          CARGO_TARGET_DIR: '',
          MOCK_APP: app,
          MOCK_VERSION: '2.7.1',
          MOCK_ARCH: 'arm64',
          MOCK_TAMPERED: 'no',
          ...environment,
        },
      });
    },
  };
}

describe('RayNote release packaging', () => {
  it('rewrites an equals-form bundle list without altering adjacent options', () => {
    const { calls, write } = runWrapper(['build', '--bundles=app,dmg', '--target=x86_64-apple-darwin']);
    expect(calls[0][1].slice(1)).toEqual(['build', '--bundles=app', '--target=x86_64-apple-darwin']);
    expect(calls[1][1].slice(1)).toEqual(['--built-after', '/mock/build/started', '--target', 'x86_64-apple-darwin']);
    expect(write).toHaveBeenCalledWith('/mock/build/started', '');
  });

  it('preserves debug and skips custom packaging for app-only and unbundled builds', () => {
    const { calls } = runWrapper(['build', '--debug', '--bundles=dmg', '--target', 'x86_64-apple-darwin']);
    expect(calls[0][1].slice(1)).toEqual(['build', '--debug', '--bundles=app', '--target', 'x86_64-apple-darwin']);
    expect(calls[1][1].slice(1)).toContain('--debug');
    expect(runWrapper(['build', '--bundles', 'app']).calls).toHaveLength(1);
    expect(runWrapper(['build', '--no-bundle']).calls).toHaveLength(1);
  });

  it('builds a fresh app before packaging even when a cached app exists', () => {
    const { run, dmg, app } = fixture();
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('BUILT_NATIVELY=exec tauri build --bundles app --target aarch64-apple-darwin');
    expect(result.stdout).toContain(`STAGED_APP=${realpathSync(app)}`);
    expect(readFileSync(dmg, 'utf8')).toBe('new disk image');
  });

  it('refuses a cached output when the executable predates the build marker', () => {
    const { run, marker, dmg } = fixture();
    const result = run(['--built-after', marker]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/predates.*build/i);
    expect(existsSync(dmg)).toBe(false);
  });

  it.each<{ env: Record<string, string>; error: RegExp }>([
    { env: { MOCK_ARCH: 'x86_64' }, error: /architecture/i },
    { env: { MOCK_VERSION: '2.7.0' }, error: /version/i },
  ])('rejects an explicit bundle with wrong metadata: $env', ({ env, error }) => {
    const { run, app, dmg } = fixture();
    const result = run(['--app', app], env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(error);
    expect(existsSync(dmg)).toBe(false);
  });

  it('keeps the previous DMG if the newly mounted image differs from its input', () => {
    const { run, app, dmg } = fixture();
    writeFileSync(dmg, 'existing verified image');
    const result = run(['--app', app, '--output', dmg], { MOCK_TAMPERED: 'yes' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/differs.*magic.txt/i);
    expect(readFileSync(dmg, 'utf8')).toBe('existing verified image');
  });

  it('honors an explicit output for a verified prebuilt app without triggering a rebuild', () => {
    const { run, app, dmg } = fixture();
    const output = path.join(path.dirname(dmg), 'test output.dmg');
    const result = run(['--app', app, '--output', output]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('BUILT_NATIVELY=');
    expect(readFileSync(output, 'utf8')).toBe('new disk image');
    expect(existsSync(dmg)).toBe(false);
  });

  it('leaves a signed bundle alone when its directory is selected as the output', () => {
    const { run, app } = fixture();
    const insideBundle = path.join(app, 'Contents', 'installers');
    const result = run(['--app', app, '--output', path.join(insideBundle, 'rayNote.dmg')]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/inside the app bundle/i);
    expect(existsSync(insideBundle)).toBe(false);
  });

  it('prevents the Finder layout from modifying the embedded bundle’s metadata', () => {
    const { app } = fixture();
    const settings = path.join(projectRoot, 'scripts', 'dmg_settings.py');
    const result = spawnSync('python3', ['-c', `
import runpy, sys
settings = runpy.run_path(sys.argv[1])
assert settings["files"] == [(sys.argv[2], "RayNote.app")], settings["files"]
assert settings["icon_locations"]["RayNote.app"] == (165, 174)
assert settings["icon_locations"]["Applications"] == (535, 174)
assert "RayNote.app" not in settings.get("hide", [])
assert "RayNote.app" not in settings.get("hide_extensions", [])
`, settings, app], { encoding: 'utf8', env: { ...process.env, RAYNOTE_APP_PATH: app } });
    expect(result.status, result.stderr).toBe(0);
  });
});
