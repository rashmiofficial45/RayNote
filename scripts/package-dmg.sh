#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CONFIG="$ROOT_DIR/src-tauri/tauri.conf.json"
TARGET=""
PROFILE="release"
APP_SRC=""
OUTPUT=""
BUILT_AFTER=""

fail() {
  printf 'RayNote DMG: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: package-dmg.sh [--target TARGET] [--debug] [--app BUNDLE] [--built-after FILE] [--output FILE]
Build a fresh RayNote app and package it into a verified disk image.
Use --app to package one specific existing bundle. Use --built-after to require
a completed build newer than FILE instead of starting another build.
USAGE
}

while (( $# > 0 )); do
  case "$1" in
    --app|--target|--built-after|--output)
      [[ $# -gt 1 && -n "$2" && "$2" != --* ]] || fail "$1 needs a value."
      case "$1" in
        --app) APP_SRC="$2" ;;
        --target) TARGET="$2" ;;
        --built-after) BUILT_AFTER="$2" ;;
        --output) OUTPUT="$2" ;;
      esac
      shift 2 ;;
    --debug) PROFILE="debug"; shift ;;
    --help|-h) usage; exit 0 ;;
    aarch64-apple-darwin|x86_64-apple-darwin|universal-apple-darwin)
      [[ -z "$TARGET" ]] || fail "The build target was specified twice."
      TARGET="$1"; shift ;;
    *) fail "Unknown argument '$1'. See --help." ;;
  esac
done

[[ "$(uname -s)" == Darwin ]] || fail "A macOS host is required."
command -v dmgbuild >/dev/null || fail "Install dmgbuild and make it available on PATH."
[[ -f "$ROOT_DIR/src-tauri/icons/dmg-background.png" ]] || fail "Run pnpm dmg:assets first."

TARGET_ROOT="${CARGO_TARGET_DIR:-$ROOT_DIR/src-tauri/target}"
if [[ "$TARGET_ROOT" != /* ]]; then
  TARGET_ROOT="$ROOT_DIR/src-tauri/$TARGET_ROOT"
fi
BUNDLE_DIR="$TARGET_ROOT/${TARGET:+$TARGET/}$PROFILE/bundle"
BUILD_TARGET="$TARGET"
if [[ -z "$BUILD_TARGET" ]]; then
  BUILD_TARGET="$(rustc -vV | sed -n 's/^host: //p')"
fi
case "$BUILD_TARGET" in
  aarch64-apple-darwin) BUILD_ARCH="aarch64"; EXPECTED_ARCH="arm64" ;;
  x86_64-apple-darwin) BUILD_ARCH="x86_64"; EXPECTED_ARCH="x86_64" ;;
  universal-apple-darwin) BUILD_ARCH="universal"; EXPECTED_ARCH="arm64 x86_64" ;;
  *) fail "Unsupported macOS target '$BUILD_TARGET'." ;;
esac

read -r APP_VERSION BUNDLE_ID MINIMUM_SYSTEM_VERSION <<< "$(node -e '
  const config = require(process.argv[1]);
  console.log(config.version, config.identifier, config.bundle.macOS.minimumSystemVersion);
' "$CONFIG")"
[[ "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]] || fail "Invalid Tauri app version."
[[ "$MINIMUM_SYSTEM_VERSION" =~ ^[0-9]+(\.[0-9]+){1,2}$ ]] || fail "Invalid configured minimum macOS version."

WORK_DIR=""
STAGING_DIR=""
MOUNT_DIR=""
MOUNTED=false
cleanup() {
  if $MOUNTED; then
    hdiutil detach "$MOUNT_DIR" >/dev/null || return
  fi
  if [[ -n "$STAGING_DIR" ]]; then
    rm -f "$STAGING_DIR/image.dmg"
    rmdir "$MOUNT_DIR" "$STAGING_DIR"
  fi
  if [[ -n "$WORK_DIR" ]]; then
    rm -f "$WORK_DIR/started"
    rmdir "$WORK_DIR"
  fi
}
trap cleanup EXIT

if [[ -n "$BUILT_AFTER" ]]; then
  [[ -f "$BUILT_AFTER" ]] || fail "Build marker does not exist: $BUILT_AFTER"
fi
if [[ -z "$APP_SRC" ]]; then
  APP_SRC="$BUNDLE_DIR/macos/rayNote.app"
  if [[ -z "$BUILT_AFTER" ]]; then
    WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/raynote-build.XXXXXX")"
    BUILT_AFTER="$WORK_DIR/started"
    touch "$BUILT_AFTER"
    BUILD_ARGS=(exec tauri build --bundles app)
    [[ -z "$TARGET" ]] || BUILD_ARGS+=(--target "$TARGET")
    [[ "$PROFILE" != debug ]] || BUILD_ARGS+=(--debug)
    (cd "$ROOT_DIR" && pnpm "${BUILD_ARGS[@]}")
  fi
fi
APP_NAME="rayNote.app"
[[ -d "$APP_SRC" && "$(basename "$APP_SRC")" == "$APP_NAME" ]] || fail "Expected a rayNote.app bundle at $APP_SRC"
APP_SRC="$(cd "$APP_SRC" && pwd -P)"

PLIST="$APP_SRC/Contents/Info.plist"
[[ -f "$PLIST" ]] || fail "The app bundle is missing Info.plist."
plist_value() { plutil -extract "$1" raw -o - "$PLIST"; }
[[ "$(plist_value CFBundleIdentifier)" == "$BUNDLE_ID" ]] || fail "The bundle identifier differs from $BUNDLE_ID."
[[ "$(plist_value CFBundleShortVersionString)" == "$APP_VERSION" ]] || fail "The bundle version differs from $APP_VERSION."
[[ "$(plist_value LSMinimumSystemVersion)" == "$MINIMUM_SYSTEM_VERSION" ]] || fail "The bundle minimum version differs from macOS $MINIMUM_SYSTEM_VERSION."
[[ "$(plist_value CFBundleExecutable)" == raynote ]] || fail "The bundle's executable is not raynote."

EXECUTABLE="$APP_SRC/Contents/MacOS/raynote"
[[ -f "$EXECUTABLE" && -x "$EXECUTABLE" ]] || fail "The app bundle is missing an executable copy of raynote."
if [[ -n "$BUILT_AFTER" ]]; then
  node -e '
    const { statSync } = require("node:fs");
    const newer = path => statSync(path, { bigint: true }).mtimeNs;
    if (newer(process.argv[1]) <= newer(process.argv[2])) process.exitCode = 1;
  ' "$EXECUTABLE" "$BUILT_AFTER" || fail "The app executable predates the current build."
fi
ACTUAL_ARCH="$(lipo -archs "$EXECUTABLE")"
if [[ "$ACTUAL_ARCH" == 'x86_64 arm64' ]]; then ACTUAL_ARCH='arm64 x86_64'; fi
[[ "$ACTUAL_ARCH" == "$EXPECTED_ARCH" ]] || fail "The executable architecture is '$ACTUAL_ARCH', expected '$EXPECTED_ARCH'."
LINKED_MINIMUMS="$(vtool -show-build "$EXECUTABLE" | awk '
  $1 == "cmd" { command = $2 }
  $1 == "minos" || ($1 == "version" && command == "LC_VERSION_MIN_MACOSX") { print $2 }
')"
node -e '
  const [minimum, linked] = process.argv.slice(1);
  function version(value) {
    const [major, minor = 0, patch = 0] = value.split(".").map(Number);
    return (major * 1000 + minor) * 1000 + patch;
  }
  if (!linked || linked.trim().split(/\s+/).some(item => version(item) > version(minimum))) {
    process.exitCode = 1;
  }
' "$MINIMUM_SYSTEM_VERSION" "$LINKED_MINIMUMS" || fail "The executable does not support the declared macOS $MINIMUM_SYSTEM_VERSION minimum."
codesign --verify --deep --strict "$APP_SRC"

OUTPUT="${OUTPUT:-$BUNDLE_DIR/dmg/rayNote_${APP_VERSION}_${BUILD_ARCH}.dmg}"
[[ "$OUTPUT" == *.dmg ]] || fail "The output path must end in .dmg."
OUTPUT_DIR="$(python3 -c 'from pathlib import Path; import sys; print(Path(sys.argv[1]).resolve())' "$(dirname "$OUTPUT")")"
case "$OUTPUT_DIR/" in
  "$APP_SRC/"*) fail "The disk image cannot be staged inside the app bundle." ;;
esac
OUTPUT="$OUTPUT_DIR/$(basename "$OUTPUT")"
[[ ! -d "$OUTPUT" ]] || fail "The output path is a directory."
mkdir -p "$OUTPUT_DIR"

# Stage beside the destination so replacing the previous image is a single rename.
STAGING_DIR="$(mktemp -d "$OUTPUT_DIR/.raynote-dmg.XXXXXX")"
STAGED_DMG="$STAGING_DIR/image.dmg"
MOUNT_DIR="$STAGING_DIR/mount"
mkdir "$MOUNT_DIR"
(cd "$ROOT_DIR" && RAYNOTE_APP_PATH="$APP_SRC" dmgbuild -s "$ROOT_DIR/scripts/dmg_settings.py" RayNote "$STAGED_DMG")

hdiutil verify "$STAGED_DMG" >/dev/null
hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT_DIR" "$STAGED_DMG" >/dev/null
MOUNTED=true
PACKAGED_APP="$MOUNT_DIR/RayNote.app"
codesign --verify --deep --strict "$PACKAGED_APP"
[[ -x "$PACKAGED_APP/Contents/MacOS/raynote" ]] || fail "The packaged copy of raynote is not executable."
[[ "$(readlink "$MOUNT_DIR/Applications")" == /Applications ]] || fail "The disk image lacks an Applications shortcut."
python3 - "$APP_SRC" "$PACKAGED_APP" <<'PY'
import filecmp
import os
from pathlib import Path
import sys

def tree(root):
    entries = {}
    for parent, dirs, files in os.walk(root, followlinks=False):
        for name in dirs + files:
            item = Path(parent) / name
            entries[item.relative_to(root)] = (
                ("link", os.readlink(item)) if item.is_symlink() else
                ("directory", None) if item.is_dir() else
                ("file", None) if item.is_file() else
                ("unsupported", None)
            )
    return entries

source, packaged = (Path(item) for item in sys.argv[1:])
if packaged.name not in os.listdir(packaged.parent):
    sys.exit("Expected exact Finder filename RayNote.app")
left, right = tree(source), tree(packaged)
for item in sorted(left.keys() | right.keys()):
    if (left.get(item) != right.get(item)
            or left[item][0] == "unsupported"
            or (left[item][0] == "file" and not filecmp.cmp(source / item, packaged / item, shallow=False))):
        sys.exit(f"Packaged app differs from the selected app: {item}")
PY
hdiutil detach "$MOUNT_DIR" >/dev/null
MOUNTED=false

mv -f "$STAGED_DMG" "$OUTPUT"
printf 'Verified RayNote disk image: %s\n' "$OUTPUT"
