# RayNote agent guide

RayNote is a macOS notes app built with Tauri v2, Rust, React and TipTap. Read [the architecture reference](docs/ARCHITECTURE.md) for the database schema and the feature-to-file map. The [developer guide](docs/DEVELOPMENT.md) covers setup, builds and releases.

## Rules

- **Cache:** any change to the note metadata cache in `src-tauri/src/database.rs` must also increment `cache_gen`.
- **Migrations:** gate schema changes behind `PRAGMA user_version`. Update `SCHEMA` in `src-tauri/src/database/recovery.rs` at the same time.
- **Old names:** keep the existing `notefast` database filenames, localStorage keys, URL scheme and event names. Users' data depends on them.
- **Design:** follow the [Liquid Glass guidelines](.agents/skills/liquid-glass-design/SKILL.md) for interface changes.

## Checks

Run `pnpm test` and `pnpm build`. On a Mac, also run `cargo test --manifest-path src-tauri/Cargo.toml --locked`.
