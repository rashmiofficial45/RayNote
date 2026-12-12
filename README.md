# RayNote

> **A minimal, always-on-top floating note-taking app for macOS — inspired by Raycast Notes.**

RayNote is a hyper-fast, distraction-free notes companion built with **Tauri v2 (Rust) + React 19 + TypeScript + TipTap v3 + SQLite FTS5**. It floats above every app — including fullscreen spaces — and is summoned in milliseconds via a global hotkey.

---

## ✨ Highlights

- 🚀 **Quick access** through a floating window and global shortcuts
- 📌 **Always-on-top NSPanel** at window level 1000 — above fullscreen Xcode, Chrome, Final Cut Pro
- ⌨️ **Global hotkeys** `⌘⇧Space` / `⌘⇧N` to toggle from anywhere in macOS
- 📝 **TipTap v3** rich-text editor with Slash commands, task lists, code highlighting (20+ languages)
- 💾 **SQLite + FTS5** with WAL mode — sub-millisecond full-text search across all notes
- 🎨 **6 accent themes**, 3 color modes (Dark / Light / System), 6 typography families
- 🔒 **Autosave and recovery** for local notes

---

## 🏗️ Tech Stack

| Layer | Technologies |
|---|---|
| **Native Backend** | Rust 2021 · Tauri v2 · objc2 · tauri-nspanel |
| **Database** | SQLite 3 (bundled) · rusqlite 0.41 · FTS5 |
| **Frontend** | React 19 · TypeScript 6 · Vite 8 |
| **Editor** | TipTap v3 · ProseMirror |
| **Styling** | Tailwind CSS v4 · Vanilla CSS tokens |
| **Package Manager** | pnpm |

---

## 📋 Prerequisites

Before running RayNote locally, ensure you have all of the following installed:

### 1. Rust & Cargo
```bash
# Install via rustup (recommended)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Verify installation
rustc --version   # rustc 1.94 or later
cargo --version
```

### 2. Node.js
```bash
# Install via nvm (recommended) or from https://nodejs.org
nvm install --lts
node --version   # v22.12 or later
```

### 3. pnpm
```bash
# Install globally via npm
npm install -g pnpm

# Verify installation
pnpm --version   # v12 for the release workflow
```

### 4. Tauri CLI v2
```bash
# Installed automatically as a dev dependency, but also available globally
cargo install tauri-cli --version "^2"
```

### 5. macOS System Requirements

- **Release architecture** is Apple Silicon (arm64).
- **Tested configuration** is macOS 27.3 on Apple Silicon. The bundle declares macOS 11.0 as the Apple Silicon deployment minimum. Earlier macOS releases need separate runtime validation.
- **Source builds** require Xcode Command Line Tools. Install them with `xcode-select --install`.

---

## 🚀 Getting Started

### 1. Clone the repository
```bash
git clone https://github.com/rashmiofficial45/RayNote.git
cd RayNote
```

### 2. Install frontend dependencies
```bash
pnpm install
```

### 3. Run in Development Mode (recommended)
```bash
pnpm tauri dev
```

This command:
- Starts the **Vite dev server** on `http://localhost:1420` (with Hot Module Replacement)
- Compiles the **Rust backend** in debug mode
- Opens the RayNote floating window with DevTools accessible

> **First run takes longer** (~2–5 min) while Cargo downloads and compiles all Rust crates. Subsequent runs are fast.

---

## 🌍 Running for Different Environments

### Development (`dev`)

Fast iteration with HMR, Rust debug symbols, and verbose logging.

```bash
pnpm tauri dev
```

| Property | Value |
|---|---|
| Frontend URL | `http://localhost:1420` |
| HMR WebSocket | `ws://localhost:1421` |
| Rust build profile | `debug` |
| Binary size | ~50–80 MB (unoptimized) |
| Rust logs | Printed to terminal via `eprintln!` |
| DevTools | Enabled (right-click → Inspect) |

**Environment variables for dev:**
```bash
# Optionally set a remote dev host (for remote Tauri development)
TAURI_DEV_HOST=<your-ip> pnpm tauri dev
```

---

### Local macOS Build

Build the optimized Apple Silicon application and a fresh local disk image. The disk image builder requires `dmgbuild`.

```bash
pnpm tauri build --target aarch64-apple-darwin
```

| Property | Value |
|---|---|
| Frontend | Vite production build into `dist/` |
| Rust build profile | `release` (LTO · codegen-units=1 · opt-level=3 · stripped) |
| Output artifacts | `src-tauri/target/aarch64-apple-darwin/release/bundle/` |
| Bundle targets | `.dmg` and `.app` (macOS) |

**Output locations after build:**
```
src-tauri/target/aarch64-apple-darwin/release/bundle/
├── dmg/
│   └── rayNote_<version>_aarch64.dmg   # Local test disk image
└── macos/
    └── rayNote.app                 # App bundle
```

The installer displays `RayNote.app`. Keep the existing build and updater archive filenames for compatibility. Local builds use the same HTTPS feed and public verification key as releases. **Check for Updates** in Settings → About fetches the latest version inside RayNote. Installation requires **Update & Restart**.

Build just the app bundle with `pnpm exec tauri build --target aarch64-apple-darwin --bundles app`. Both build paths leave the installed app alone. For public downloads and in-app updates, use the [release workflow](#public-releases-and-updates).

To build only the frontend (no Tauri bundle):
```bash
pnpm build        # Runs: tsc && vite build → output in dist/
```

To preview the built frontend in a browser (no Tauri):
```bash
pnpm preview
```

---

### Debug Build (verbose Rust output)

To run with extra Rust diagnostic output logged to the terminal:

```bash
RUST_LOG=debug pnpm tauri dev
```

To see only RayNote-specific logs:
```bash
RUST_LOG=raynote=debug pnpm tauri dev
```

> Diagnostic panel configuration info is also printed in `debug_assertions` mode automatically (visible in terminal during `pnpm tauri dev`).

---

### Public Releases and Updates

The free release uses ad hoc macOS code signing for Apple Silicon and a separate Tauri signature for in-app updates. It runs on GitHub's standard public runners and requires no Apple Developer membership. The [release workflow](.github/workflows/release.yml) verifies the DMG, the `rayNote.app.tar.gz` archive and its `.sig`, `latest.json`, and `SHA256SUMS` before making the release public. [GitHub Releases](https://github.com/rashmiofficial45/rayNote/releases) · [GitHub runner pricing](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job)

**One-time setup**

1. Reuse the existing Tauri updater key pair. Installed builds trust the public key embedded when they were built. If a production key has never been created, generate it once with `pnpm exec tauri signer generate -w /secure/private/path/raynote-updater.key`. Store the private key, its password, and a backup in a credential vault.
2. In **GitHub → Settings → Secrets and variables → Actions**, set the secret `TAURI_SIGNING_PRIVATE_KEY` to the private key file contents and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to its password, if set. The workflow can also read these settings from a `release` environment restricted to release tags. Set the Actions **variable** `RAYNOTE_UPDATER_PUBLIC_KEY` to the matching `.pub` file contents. With the GitHub CLI, run:

   ```bash
   gh variable set RAYNOTE_UPDATER_PUBLIC_KEY --repo rashmiofficial45/RayNote < ~/.tauri/raynote.key.pub
   ```

   A build shipped with a different updater key will reject releases signed by the new key. Keep one production key pair across releases. If the previous key is unavailable, users of those builds need a manual installer to switch keys.

**Publish a version**

Set the next version in `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml`. Refresh the Cargo lockfile with `cargo check --manifest-path src-tauri/Cargo.toml`, verify the change, and commit it to `main`. Use an annotated tag so its message becomes the release notes on GitHub and in the app. Pushing the tag initiates public publication.

```bash
version=$(node -p "require('./package.json').version")
python3 scripts/release-assets.py validate-tag "v$version" &&
  git tag -a "v$version" -m "RayNote $version" -m "Describe what changed for users." &&
  git push --atomic origin main "refs/tags/v$version"
```

If asset verification leaves an incomplete draft, inspect and remove that unpublished draft before rerunning the failed job. Published releases remain immutable in this workflow.

If GitHub did not create a run for an already-pushed tag, verify the tag points to the reviewed commit and that no run or draft exists. Then dispatch the same workflow from `main` for that tag with `gh workflow run release.yml --ref main -f release_tag="v$version"`. Leave the tag on its original commit.

**Release checklist for coding agents**

1. Confirm the intended version and approval to publish. Review the diff for secrets, confirm that the configured public key still matches the production key, and run the regression suites.
2. Push the reviewed commit and matching annotated tag. Watch the **Publish RayNote for macOS** workflow through the publish job. If any check fails, stop and report it. The workflow publishes the DMG, update archive, signature, manifest, and checksums as one release. A failed run must never be worked around by uploading an unverified asset.
3. Download the public assets and check `SHA256SUMS`. Confirm that `latest.json` names the new version and points to its Apple Silicon archive. Use a separate macOS account or another Apple Silicon Mac for the upgrade test and keep personal note data out of that account.

**Install and approve on macOS**

Download the Apple Silicon DMG from the official release. Optionally compare `shasum -a 256 rayNote_0.1.3_aarch64.dmg` with that release's `SHA256SUMS`. Open the image, drag RayNote to Applications, then launch it from Applications. If macOS blocks the launch, and you've verified the source, open **System Settings → Privacy & Security → Open Anyway** and confirm. Keep Gatekeeper enabled. macOS or device management policy may require approval again after an update. [Apple’s approval instructions](https://support.apple.com/en-us/102445)

Existing users need the first updater-enabled DMG once. After that, the app checks shortly after opening and every six hours while running. **Settings → About → Software Updates** shows release notes, download progress, and **Update & Restart**. The app verifies the HTTPS download and saves pending edits before restarting.

**Verify a public upgrade**

After the first approved release, install its downloaded DMG on an Apple Silicon test Mac or test account. Create a disposable note and change a preference, then publish a second approved version with the same key. Reopen the older app and wait for its automatic update notice. In **Settings → About**, open the release notes and choose **Update & Restart**. Confirm that the new version opens, the existing note and an edit made just before the update survive, and the preference persists. Record any additional macOS approval prompt during the restart or next normal launch. Draft releases cannot serve unauthenticated update clients.

**Optional notarized mode**

Set the `release` environment variable `RAYNOTE_RELEASE_MODE` to `notarized` only if you later have a Developer ID Application certificate and App Store Connect notarization credentials. Add secrets `APPLE_CERTIFICATE` (base64 PKCS#12), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_API_KEY`, `APPLE_API_ISSUER`, and `APPLE_API_KEY_P8_B64` (base64 API private key). The workflow then also requires Hardened Runtime, notarization, stapling, and Gatekeeper verification. Keep the same Tauri key pair in either mode.

---

## 📁 Project Structure

```
RayNote/
├── src/                          # React + TypeScript frontend
│   ├── main.tsx                  # Entry point — routes to App or SettingsApp
│   ├── App.tsx                   # Main floating notes window
│   ├── SettingsApp.tsx           # Settings window (multi-pane)
│   ├── index.css                 # Global styles, Tailwind v4, CSS tokens
│   ├── components/               # Reusable UI components
│   ├── editor/                   # TipTap editor, extensions, SlashCommand
│   ├── lib/                      # theme.ts, settingsSync.ts, aliases.ts
│   └── assets/                   # Fonts, icons
│
├── src-tauri/                    # Rust + Tauri backend
│   ├── src/
│   │   ├── main.rs               # Binary entry point
│   │   ├── lib.rs                # Tauri setup, NSPanel config, global shortcuts
│   │   ├── commands.rs           # All Tauri IPC command handlers
│   │   └── database.rs           # SQLite + FTS5 persistence layer
│   ├── Cargo.toml                # Rust dependencies
│   ├── tauri.conf.json           # Tauri app configuration
│   ├── capabilities/             # Tauri v2 permission scopes
│   └── icons/                    # App icons (PNG, ICNS, ICO)
│
├── public/                       # Static assets served as-is
├── index.html                    # HTML shell
├── vite.config.ts                # Vite + Tailwind configuration
├── tsconfig.json                 # TypeScript config
├── package.json                  # npm scripts and JS dependencies
└── pnpm-lock.yaml                # Lockfile
```

---

## 🗄️ Data Storage

RayNote stores all data **locally on your Mac**. No cloud, no telemetry.

| File | Location | Purpose |
|---|---|---|
| `raynote.db` | `~/Library/Application Support/com.raynote.desktop/` | SQLite database (all notes + FTS5 index) |
| `window_state.json` | Same directory | Saved window position and size |
| `window_size.json` | Same directory | Saved window dimensions (legacy fallback) |
| `menubar_preference.json` | Same directory | Menu bar icon preference |

To open the data folder from within the app: **Settings (`⌘,`) → Storage → Open in Finder**

---

## ⌨️ Key Shortcuts (Quick Reference)

| Action | Shortcut |
|---|---|
| **Toggle window (global)** | `⌘⇧Space` or `⌘⇧N` |
| **New note** | `⌘N` |
| **Quick Open / Browse notes** | `⌘P` |
| **Command Palette** | `⌘K` |
| **Find & Replace in note** | `⌘F` |
| **Open Settings** | `⌘,` |
| **Export note as Markdown** | `⇧⌘E` |
| **Pin / Unpin note** | `⇧⌘P` |
| **Hide window** | `⌘W` |
| **Quit** | `⌘Q` |

> Full shortcut reference: **In-app `⌘/`** or press `⌘K` for the Command Palette.

---

## 🛠️ Troubleshooting

### Port 1420 already in use
Vite requires port 1420 to be free (strict mode). Kill whatever is using it:
```bash
lsof -ti :1420 | xargs kill -9
```

### Rust compilation errors on first run
Make sure Xcode CLT are installed and up to date:
```bash
xcode-select --install
sudo xcode-select --switch /Library/Developer/CommandLineTools
```

### `tauri: command not found`
Install the Tauri CLI globally or use the local dev dependency:
```bash
# Option A — via cargo
cargo install tauri-cli --version "^2"

# Option B — use pnpm dlx
pnpm dlx @tauri-apps/cli dev
```

### Window does not appear on first launch
The app runs as a macOS **Accessory** (no Dock icon by design). Use the global shortcut `⌘⇧Space` to summon it, or look for the menu bar icon in the top-right of your screen.

### Slow first Cargo build
This is expected. Rust is compiling all dependencies (including SQLite, objc2, and Tauri plugins) from source. Subsequent builds use Cargo's incremental cache and are fast.

---

## 📦 Scripts Reference

| Command | Description |
|---|---|
| `pnpm install` | Install all JS/TS dependencies |
| `pnpm dev` | Start Vite frontend dev server only (no Tauri) |
| `pnpm build` | TypeScript check + Vite production build |
| `pnpm preview` | Preview the production Vite build in browser |
| `pnpm tauri dev` | **Full dev mode** — Vite + Rust backend + app window |
| `pnpm tauri build` | **Full production build** — optimized binary + `.dmg`/`.app` |

---

## 📄 License

MIT — see [`LICENSE`](./LICENSE).

