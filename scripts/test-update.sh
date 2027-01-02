#!/usr/bin/env bash
# Update the previous public RayNote to a new one on this Mac, as users will.
#   test-update.sh ASSETS_DIR   Test built assets before they are published.
#   test-update.sh --live       Test the public update feed.
# The app under test is a temporary copy. It is only opened on a CI machine,
# because opening it here would use your own notes.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
repo=${GITHUB_REPOSITORY:-rashmiofficial45/RayNote}
source=${1:?Usage: test-update.sh ASSETS_DIR or --live}
work=$(mktemp -d)
server=
cleanup() {
  if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT

fetch() { curl -fsSL --retry 5 --retry-all-errors --connect-timeout 10 -o "$2" "$1"; }
app_version() { /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist"; }

live_feed="https://github.com/$repo/releases/latest/download/latest.json"
if [[ "$source" == --live ]]; then
  fetch "$live_feed" "$work/latest.json"
else
  cp "$source/latest.json" "$work/latest.json"
fi
to=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$work/latest.json")

# The newest public release below this version is what most people have.
gh api "repos/$repo/releases?per_page=100" > "$work/releases.json"
from=$(python3 - "$work/releases.json" "$to" <<'PY'
import json, re, sys
parse = lambda text: tuple(map(int, text.split(".")))
versions = [r["tag_name"][1:] for r in json.load(open(sys.argv[1]))
            if not r["draft"] and not r["prerelease"] and re.fullmatch(r"v\d+\.\d+\.\d+", r["tag_name"])]
print(max((v for v in versions if parse(v) < parse(sys.argv[2])), key=parse))
PY
)
echo "Updating RayNote $from to $to on $(uname -m)"
fetch "https://github.com/$repo/releases/download/v$from/rayNote.app.tar.gz" "$work/old.tar.gz"
mkdir "$work/Applications"
tar -xzf "$work/old.tar.gz" -C "$work/Applications"
app="$work/Applications/rayNote.app"
test "$(app_version "$app")" = "$from"

if [[ "$source" == --live ]]; then
  feed=$live_feed
else
  # Same signed archive and feed. Only the download address changes, because
  # the real one does not exist until the release is public.
  mkdir "$work/feed"
  cp "$source/rayNote.app.tar.gz" "$work/feed/"
  python3 -u - "$work" <<'PY' &
import functools, http.server, json, pathlib, socketserver, sys
work = pathlib.Path(sys.argv[1])
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=work / "feed")
# Not HTTPServer: it looks up this machine's name first, which can take longer
# than the update itself on a CI Mac.
server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
server.daemon_threads = True
base = f"http://127.0.0.1:{server.server_address[1]}"
feed = json.loads((work / "latest.json").read_text())
for platform in feed["platforms"].values():
    platform["url"] = f"{base}/rayNote.app.tar.gz"
(work / "feed/latest.json").write_text(json.dumps(feed))
(work / "address.tmp").write_text(f"{base}/latest.json")
(work / "address.tmp").rename(work / "address")
server.serve_forever()
PY
  server=$!
  disown "$server"
  for _ in {1..600}; do
    if [[ -f "$work/address" ]] || ! kill -0 "$server" 2>/dev/null; then break; fi
    sleep 0.1
  done
  [[ -f "$work/address" ]] || { echo "::error::The local test server did not start."; exit 1; }
  feed=$(cat "$work/address")
fi

data="$HOME/Library/Application Support/com.raynote.desktop"
database="$data/raynote.db"
# Opens the app, waits until it has used its notes database, and stops it.
run_app() {
  "$app/Contents/MacOS/raynote" > "$work/app.log" 2>&1 &
  local pid=$!
  for _ in {1..60}; do
    if [[ -f "$database" ]]; then break; fi
    sleep 1
  done
  sleep 10
  if ! kill -0 "$pid" 2>/dev/null; then
    cat "$work/app.log"
    echo "::error::RayNote $(app_version "$app") closed by itself after opening."
    exit 1
  fi
  kill "$pid"
  wait "$pid" 2>/dev/null || true
  test "$(sqlite3 "$database" 'PRAGMA integrity_check')" = ok
}

if [[ "${CI:-}" == true ]]; then
  test ! -e "$data" || { echo "::error::Expected a clean machine."; exit 1; }
  run_app
fi

RAYNOTE_TEST_APP="$app" RAYNOTE_TEST_FROM="$from" RAYNOTE_TEST_TO="$to" RAYNOTE_TEST_FEED="$feed" \
  cargo test --manifest-path "$root/src-tauri/Cargo.toml" --locked --lib updates_an_installed_app -- --ignored --exact updates::tests::updates_an_installed_app 2>&1 | tee "$work/test.log"
grep -q '1 passed' "$work/test.log"

test "$(app_version "$app")" = "$to"
codesign --verify --deep --strict "$app"
archs=$(lipo -archs "$app/Contents/MacOS/raynote")
[[ " $archs " == *" arm64 "* && " $archs " == *" x86_64 "* ]]
if [[ "${CI:-}" == true ]]; then
  run_app
  rm -rf -- "$data"
  echo "RayNote $to opens after the update with the notes database intact."
fi
echo "Update from $from to $to works on $(uname -m)."
