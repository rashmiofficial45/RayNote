#!/usr/bin/env bash
set -euo pipefail

require_settings() {
  local name
  for name in "$@"; do
    if [[ -z "${!name:-}" ]]; then
      printf 'Missing release setting: %s\n' "$name" >&2
      exit 1
    fi
  done
}

require_settings RUNNER_TEMP GITHUB_REPOSITORY GITHUB_REF_NAME CARGO_TARGET_DIR \
  RAYNOTE_UPDATER_PUBLIC_KEY TAURI_SIGNING_PRIVATE_KEY
export RAYNOTE_RELEASE_MODE="${RAYNOTE_RELEASE_MODE:-adhoc}"
case "$RAYNOTE_RELEASE_MODE" in
  adhoc)
    # Force the free path even if Apple credentials are present in the environment.
    unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID \
      APPLE_API_ISSUER APPLE_API_KEY APPLE_API_KEY_PATH APPLE_API_KEY_P8_B64
    export APPLE_SIGNING_IDENTITY=-
    ;;
  notarized)
    require_settings APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY \
      APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_P8_B64
    if [[ "$APPLE_SIGNING_IDENTITY" != "Developer ID Application: "* ]]; then
      printf 'APPLE_SIGNING_IDENTITY must name a Developer ID Application identity.\n' >&2
      exit 1
    fi
    ;;
  *) printf 'RAYNOTE_RELEASE_MODE must be adhoc or notarized.\n' >&2; exit 1 ;;
esac

target=universal-apple-darwin
version=${GITHUB_REF_NAME#v}
out="$RUNNER_TEMP/raynote-release"
scratch="$(mktemp -d "$RUNNER_TEMP/raynote-signing.XXXXXX")"
keychain="$scratch/release.keychain-db"
previous_keychains=()
restore_keychains=false
cleanup() {
  if $restore_keychains; then
    security list-keychains -d user -s "${previous_keychains[@]}" || true
  fi
  if [[ -f "$keychain" ]]; then
    security delete-keychain "$keychain" 2>/dev/null || true
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

umask 077
if [[ "$RAYNOTE_RELEASE_MODE" == notarized ]]; then
  while IFS= read -r path; do
    previous_keychains+=("$path")
  done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"//; s/"$//')
  printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$scratch/certificate.p12"
  printf '%s' "$APPLE_API_KEY_P8_B64" | base64 --decode > "$scratch/notary-key.p8"
  export APPLE_API_KEY_PATH="$scratch/notary-key.p8"
  keychain_password="$(openssl rand -hex 24)"
  security create-keychain -p "$keychain_password" "$keychain"
  security set-keychain-settings -lut 3600 "$keychain"
  security unlock-keychain -p "$keychain_password" "$keychain"
  security import "$scratch/certificate.p12" -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null
  restore_keychains=true
  security list-keychains -d user -s "$keychain" "${previous_keychains[@]}"
  security find-identity -v -p codesigning "$keychain" | grep -Fq "\"$APPLE_SIGNING_IDENTITY\""
  # Tauri should use the temporary keychain above for both the app and updater archive.
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_API_KEY_P8_B64
fi

python3 scripts/release-assets.py configure "$GITHUB_REPOSITORY" "$GITHUB_REF_NAME" "$scratch/release.json"
touch "$scratch/build-start"
pnpm exec tauri build --target "$target" --bundles app --config "$scratch/release.json" -- --locked

app="$CARGO_TARGET_DIR/$target/release/bundle/macos/rayNote.app"
archive="$app.tar.gz"
signature="$archive.sig"
mkdir "$out" "$scratch/extracted"
python3 scripts/release-assets.py prepare "$GITHUB_REPOSITORY" "$GITHUB_REF_NAME" "$archive" "$out" "$scratch"

test -s "$archive" && test -s "$signature"
lipo "$app/Contents/MacOS/raynote" -verify_arch arm64 x86_64
test "$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$app/Contents/Info.plist")" = "$MACOSX_DEPLOYMENT_TARGET"
for arch in arm64 x86_64; do
  test "$(xcrun vtool -arch "$arch" -show-build "$app/Contents/MacOS/raynote" | awk '$1 == "minos" {print $2}')" = "$MACOSX_DEPLOYMENT_TARGET"
done
test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version"
codesign --verify --deep --strict "$app"
codesign -dv --verbose=4 "$app" 2>"$scratch/codesign.txt"
if [[ "$RAYNOTE_RELEASE_MODE" == notarized ]]; then
  grep -Fxq "Authority=$APPLE_SIGNING_IDENTITY" "$scratch/codesign.txt"
  grep -Eq 'flags=.*\([^)]*runtime' "$scratch/codesign.txt"
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
else
  grep -Fxq 'Signature=adhoc' "$scratch/codesign.txt"
fi

# Use the same signed app for manual downloads and for in-app updates.
tar -xzf "$archive" -C "$scratch/extracted"
archived_app="$scratch/extracted/rayNote.app"
codesign --verify --deep --strict "$archived_app"
if [[ "$RAYNOTE_RELEASE_MODE" == notarized ]]; then
  xcrun stapler validate "$archived_app"
fi
cmp "$app/Contents/MacOS/raynote" "$archived_app/Contents/MacOS/raynote"
cmp "$app/Contents/Info.plist" "$archived_app/Contents/Info.plist"

dmg="$out/rayNote_${version}_aarch64.dmg"
bash scripts/package-dmg.sh --app "$app" --target "$target" --built-after "$scratch/build-start" --output "$dmg"
if [[ "$RAYNOTE_RELEASE_MODE" == notarized ]]; then
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --keychain "$keychain" --timestamp "$dmg"
  codesign --verify --strict "$dmg"
  xcrun notarytool submit "$dmg" --wait --timeout 20m --output-format json \
    --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER" > "$scratch/notary-result.json"
  python3 -c 'import json, sys; sys.exit(0 if json.load(open(sys.argv[1]))["status"] == "Accepted" else 1)' "$scratch/notary-result.json"
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
  spctl --assess --type open --context context:primary-signature -vv "$dmg"
fi

# GitHub's latest/download link needs the same name on every stable release.
# Keep the versioned names for older clients and the Homebrew tap.
cp "$dmg" "$out/rayNote.dmg"
cp "$dmg" "$out/rayNote_${version}_x64.dmg"
(
  cd "$out"
  shasum -a 256 rayNote.dmg "rayNote_${version}_aarch64.dmg" "rayNote_${version}_x64.dmg" rayNote.app.tar.gz rayNote.app.tar.gz.sig latest.json > SHA256SUMS
)
