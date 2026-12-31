# RayNote

**A floating notebook for macOS that opens over any app.** Press `⌘⇧Space`, write, and get back to work. Notes stay on your Mac, with no account and no telemetry.

**[Download for Mac](https://raynote.rashmiranjanparija.in/download)** · [Try the web demo](https://raynote.rashmiranjanparija.in/#preview) · [Performance case study](https://www.rashmiranjanparija.in/case-studies/raynote) · [Developer guide](docs/DEVELOPMENT.md)

![RayNote website showing the floating note window with a checklist](docs/screenshots/web-demo.webp)

## What it does

- **Opens anywhere.** A native macOS panel floats above other windows, including fullscreen apps.
- **Finds notes offline.** SQLite FTS5 searches titles and text together.
- **Formats as you type.** Slash commands add checklists, tables and highlighted code blocks. Type `[[` to link notes.
- **Protects your writing.** Notes save automatically, deleted notes can be restored from Trash, and any note exports to Markdown.
- **Adapts to you.** Choose dark, light or system mode, one of six accent colors, and your typeface.

## Install

[Download the universal DMG](https://raynote.rashmiranjanparija.in/download) for Apple Silicon and Intel Macs, or use Homebrew:

```bash
brew install --cask rashmiofficial45/raynote/raynote
```

RayNote is not notarized by Apple, so macOS may block the first launch. Check the download against `SHA256SUMS` in the [latest release](https://github.com/rashmiofficial45/RayNote/releases/latest), then follow [Apple's instructions](https://support.apple.com/en-us/102445) to approve it. RayNote is tested on Apple Silicon with macOS 27.3 and declares macOS 11 as its minimum.

## Performance

A single-letter search used to match common words across the whole library and hold the database while the user was still typing. In the benchmarked build, queries under three characters use cached titles and previews instead, and longer queries keep full-text search.

| Query | Before | After |
| --- | ---: | ---: |
| `a` | 2,846.97 ms | **0.091 ms** |
| `pe` | 78.91 ms | **0.188 ms** |
| `performance` | 0.32 ms | 3.017 ms |

The trade-off is visible in the last row: full-word search became slower, and short queries cover less of each note. These are database timings from 5 runs over 47 notes with about 10.5 MB of text. They do not include time to paint. [Case study and raw data](https://www.rashmiranjanparija.in/case-studies/raynote)

## How it works

```mermaid
flowchart LR
  K[Global shortcut] --> P[Native floating panel]
  P --> E[React and TipTap editor]
  E -->|Autosave| C[Tauri commands in Rust]
  E -->|Search| C
  C --> D[(SQLite with FTS5)]
```

| Layer | Technologies |
| --- | --- |
| Native app | Rust, Tauri v2, objc2, tauri-nspanel |
| Storage and search | SQLite in WAL mode, rusqlite, FTS5 |
| Interface | React 19, TypeScript, TipTap v3, Tailwind CSS v4, Vite |
| Delivery | GitHub Actions, signed in-app updates, Homebrew |

The [architecture reference](docs/ARCHITECTURE.md) maps features to source files.

## Key Shortcuts (Quick Reference)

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

## Data Storage

RayNote stores all data **locally on your Mac**. No cloud, no telemetry.

| File | Location | Purpose |
|---|---|---|
| `raynote.db` | `~/Library/Application Support/com.raynote.desktop/` | SQLite database (all notes + FTS5 index) |
| `window_state.json` | Same directory | Saved window position and size |
| `window_size.json` | Same directory | Saved window dimensions (legacy fallback) |
| `menubar_preference.json` | Same directory | Menu bar icon preference |

To open the data folder from within the app: **Settings (`⌘,`) → Storage → Open in Finder**

## Run from source

You need macOS, Xcode Command Line Tools, Rust, Node.js 22.12 or newer and pnpm.

```bash
git clone https://github.com/rashmiofficial45/RayNote.git
cd RayNote
pnpm install
pnpm tauri dev
```

Run the frontend tests with `pnpm test`. The [developer guide](docs/DEVELOPMENT.md) covers setup, build options and troubleshooting.

## Public Releases and Updates

A stable version tag builds, checks and publishes the app, then updates Homebrew. See [release configuration](docs/DEVELOPMENT.md#public-releases-and-updates) and the [release guide](docs/RayNote-Release-Guide.md).

## License

MIT. See [LICENSE](LICENSE).
