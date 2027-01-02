# 🚀 RayNote • Publish a Mac update

**Release dashboard** · [GitHub Actions](https://github.com/rashmiofficial45/RayNote/actions/workflows/release.yml) · [Latest release](https://github.com/rashmiofficial45/RayNote/releases/latest) · [Website](https://raynote.rashmiranjanparija.in/) · [Homebrew](https://github.com/rashmiofficial45/homebrew-raynote)

> **The trigger is a Git tag.** Push a new stable tag in the form `vX.Y.Z` with the reviewed commit on `main`. GitHub builds and publishes the Mac app. A normal push to `main` alone leaves the public version unchanged. You can publish from Terminal without opening RayNote, uploading a DMG or logging in to the website server.

## 🗺️ How one update reaches users

1. **GitHub builds the app.** The [release workflow](https://github.com/rashmiofficial45/RayNote/blob/main/.github/workflows/release.yml) checks the tag against the project version, runs tests and builds one universal app for Apple Silicon and Intel. It requests an Apple Silicon host first. If GitHub cannot assign one, RayNote automatically requests an Intel host once for the same tag.
2. **GitHub publishes the update.** It verifies the DMG, `rayNote.app.tar.gz`, its `.sig` signature, `latest.json` and `SHA256SUMS` in a draft, then marks the release **Latest**.
3. **The website follows Latest.** Both download buttons use [the permanent download link](https://raynote.rashmiranjanparija.in/download). It redirects to the latest `rayNote.dmg`. An app release needs no website deployment. Changes to website text, design or screenshots still need a separate deployment.
4. **Existing Macs see the update.** RayNote checks [latest.json](https://github.com/rashmiofficial45/RayNote/releases/latest/download/latest.json) about 2 seconds after startup, every six hours while running, and when its window is opened after an hour or more. From 0.1.16, it then downloads and verifies the new version by itself. Users choose **Restart**, or the update installs when they quit. Older versions still need **Update & Restart**. RayNote saves pending edits and checks the database backup before installing, then shows **What’s New** once. Your own Mac follows the same process.
5. **Homebrew follows publication.** The release workflow checks the DMG and updates the [cask version, URL and checksum](https://github.com/rashmiofficial45/homebrew-raynote/blob/main/Casks/raynote.rb). The next Homebrew install or upgrade can use that version. If the tap step fails after publication, repair just the tap. The installer can already be live.

---

## 📋 Before you start

- [ ] Finish the code changes and test the feature with sample notes.
- [ ] Use **Terminal on your Mac**. Run one block at a time in the same tab. Stop on errors.
- [ ] Have Git, GitHub CLI (`gh`), Node.js, pnpm, Python 3.11+, Rust/Cargo and Xcode Command Line Tools available. The current release runner uses Node 22, pnpm 12.5.1 and Rust 1.98.1.
- [ ] Check that GitHub credentials, signing keys, personal notes, backups and test exports are outside the commit.

- [ ] Keep the original updater key pair. The public key in `src-tauri/tauri.conf.json` and GitHub’s `RAYNOTE_UPDATER_PUBLIC_KEY` variable must match. See [release configuration](https://github.com/rashmiofficial45/RayNote#public-releases-and-updates) if access or signing settings changed.
- [ ] Check for a release already in progress before pushing another tag.

> **Step 6 publishes the release.** Step 3 suggests the next patch version using the live release. Always check that the tag is unused.

## 1️⃣ Open the project and check GitHub

Open a terminal inside your RayNote checkout.

```bash
cd "$(git rev-parse --show-toplevel)"
git remote get-url --push origin
git status -sb
gh auth status
git fetch origin --tags
PROJECT_ROOT=$PWD
gh release view --repo rashmiofficial45/RayNote --json tagName,url
```

- [ ] The push destination belongs to `rashmiofficial45/RayNote`. The existing remote may spell it `rayNote`.
- [ ] GitHub CLI shows the correct account. If signed out, run `gh auth login` and check again.
- [ ] You are on the branch containing your work. This guide publishes the commit you are on, called `HEAD`. It works from `codex/raynote-performance` even if your local `main` is behind. Use the branch check in Step 2 to confirm you have the latest remote changes.

## 2️⃣ Commit only the changes you want to ship

**Already committed your code?** Go straight to the branch check below.

```bash
git add -p
git diff --cached --stat
git diff --cached
```

Use `y` to include a change and `n` to skip it. Press `q` to leave the diff viewer. For a new file, use `git add -- "path/to/your-file"` with its real path and review `git diff --cached` again. Avoid `git add .` when the folder contains unrelated work.

```bash
GIT_EDITOR=nano git commit
```

Write a short description in Nano. Press **Control + O**, **Return**, then **Control + X** to save and exit.

### Check the branch

```bash
git log --oneline origin/main..HEAD
git diff --stat origin/main...HEAD
git merge-base --is-ancestor origin/main HEAD && echo "Base OK"
```

- [ ] Every listed commit is ready for public release. Review the complete change with `git diff origin/main...HEAD`.
- [ ] You see **Base OK**. If it is missing, finish or set aside your local edits. On a clean branch, run `git merge origin/main`, resolve any conflicts and repeat the branch check. Never force-push to get past this check.

## 3️⃣ Choose the version and update the files

For a patch release, calculate the next version from GitHub. To plan a different release, set `VERSION` to the intended three numbers and rebuild `TAG`.

```bash
LATEST=$(gh release view --repo rashmiofficial45/RayNote --json tagName --jq .tagName) &&
VERSION=$(python3 -c 'import sys, runpy
major, minor, patch = runpy.run_path("scripts/release-assets.py")["parse_tag"](sys.argv[1])
print(f"{major}.{minor}.{patch + 1}")' "$LATEST") &&
TAG="v$VERSION" &&
echo "Latest $LATEST • Proposed $TAG"
git tag --list "$TAG"
gh release list --repo rashmiofficial45/RayNote --limit 5
```

- [ ] The tag list prints nothing. If the version was already tagged, even for a failed build, investigate the previous run. Pick a higher unused version for code changes. To resume the same tagged build, see the recovery section.
- [ ] The proposed version is higher than the public version and has no existing draft.
- [ ] Run `git status --short`. If the output is empty, skip the optional block and go to **Edit the version**.

### Optional • Keep unrelated work separate

If other drafts remain in the folder, first confirm that all intended code is committed. This opens a clean copy of that commit on a new local release branch. Uncommitted drafts stay in the original folder.

```bash
release_dir="$(mktemp -d)/RayNote"
git worktree add -b "codex/release-$VERSION" "$release_dir" HEAD &&
cd "$release_dir" &&
pwd
```

Open the folder printed by `pwd` in your editor. Make all remaining edits there. Keep this Terminal tab open.

### Edit the version

Change only the app version in these three files. Use the three numbers printed by `echo "$VERSION"` in each.

- [ ] `package.json` → top-level `"version"`
- [ ] `src-tauri/tauri.conf.json` → top-level `"version"`
- [ ] `src-tauri/Cargo.toml` → `version` under `[package]`

Write 2 to 5 short highlights for this version in `src/whatsNew.json` and set its `version`. RayNote shows them once after the update. The tests and the release stop if this file is for another version.

Leave the application identifier `com.raynote.desktop` unchanged so existing libraries stay connected. Cargo updates the fourth file, `src-tauri/Cargo.lock`, when you run this block.

```bash
pnpm install --frozen-lockfile &&
cargo check --manifest-path src-tauri/Cargo.toml &&
python3 scripts/release-assets.py validate-tag "$TAG" &&
echo "Version check passed"
```

**Expected** · `Version check passed`. If you reopen Terminal, return to the correct project folder and set `VERSION` and `TAG` again.

## 4️⃣ Run the checks and commit the version

One native test writes sample text to the macOS clipboard. Save any clipboard contents you need before running the native suite.

```bash
pnpm exec tsc --noEmit &&
pnpm test:regression &&
cargo test --manifest-path src-tauri/Cargo.toml --locked &&
cargo test --manifest-path scripts/verify-updater/Cargo.toml --locked &&
pnpm audit --prod --audit-level high &&
python3 -B -m unittest discover -b -s scripts -p 'test_*.py' &&
echo "Release checks passed"
```

- [ ] **Release checks passed** appears. This covers TypeScript, frontend tests and build, Rust tests, the production dependency audit, publication checks and Homebrew tests.
- [ ] In a separate test account, verify the feature you changed, save and reopen a sample note, and check your most important shortcuts.

```bash
git add -- package.json src/whatsNew.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
git diff --cached --check
git diff --cached
```

Expect four version changes and the new highlights. The lockfile should change the `raynote` package version. Investigate unexpected dependency changes or unrelated staged files before committing.

```bash
git commit -m "chore(release): prepare RayNote $VERSION" &&
git status --short &&
git log -1 --oneline
```

- [ ] `git status --short` prints no files between the commit output and the final commit summary.

## 5️⃣ Write the public release notes and preview the push

RayNote uses the **annotated tag message** for both GitHub release notes and the in-app update description. Write for users. Describe only changes included in this release.

```bash
python3 scripts/release-assets.py validate-tag "$TAG" &&
GIT_EDITOR=nano git tag -a "$TAG"
```

In Nano, write a title, a blank line and a few short bullets. Replace this sample with the version and changes you actually tested.

```text
RayNote X.Y.Z — Easier editing

- Keep heading styles when creating a checklist.
- Restore typing focus after closing Find.
```

Save with **Control + O**, **Return**, **Control + X**. The tag is still local. The preview below runs without publishing.

```bash
git tag -n30 --list "$TAG"
git push --dry-run --atomic --no-follow-tags origin HEAD:refs/heads/main "refs/tags/$TAG"
```

- [ ] The notes are accurate and contain no private information.
- [ ] The preview shows the intended `main` update and one new version tag. No rejected refs or unexpected branches appear.

## 6️⃣ Publish the update

> 🔴 **This step goes live.** Run it once when you are ready for users to receive the update. The final command sends the reviewed commit to remote `main` and pushes only your chosen version tag. An [atomic push](https://git-scm.com/docs/git-push) sends both changes together or rejects them together.

```bash
(
  set -eu
  test -n "$VERSION"
  test "$TAG" = "v$VERSION"
  test -z "$(git status --porcelain)"
  test "$(git cat-file -t "refs/tags/$TAG")" = tag
  test "$(git rev-parse HEAD)" = "$(git rev-parse "refs/tags/$TAG^{commit}")"
  python3 scripts/release-assets.py validate-tag "$TAG"
  git fetch origin main
  git merge-base --is-ancestor origin/main HEAD
  existing=$(git ls-remote --refs origin "refs/tags/$TAG")
  test -z "$existing"
  git push --atomic --no-follow-tags origin HEAD:refs/heads/main "refs/tags/$TAG"
)
```

If the block stops before Git prints a push result, check `echo $?` immediately. A nonzero result means a check or the push failed. Confirm the version, clean working tree, tag target and branch history before retrying.

## 7️⃣ Watch GitHub Actions

Open [Publish RayNote for macOS](https://github.com/rashmiofficial45/RayNote/actions/workflows/release.yml) and select the run for your tag. To watch in Terminal instead, run this after the workflow appears.

```bash
RUN_ID=$(gh run list --repo rashmiofficial45/RayNote --workflow release.yml --event push \
  --commit "$(git rev-parse "refs/tags/$TAG^{commit}")" \
  --json databaseId,headBranch --jq "[.[] | select(.headBranch == \"$TAG\")][0].databaseId // empty")
test -n "$RUN_ID" && gh run watch "$RUN_ID" --repo rashmiofficial45/RayNote --exit-status
```

The command above follows the original tag push. If it ends with **The job was not acquired**, open [Recover unavailable Mac runner](https://github.com/rashmiofficial45/RayNote/actions/workflows/recover-macos.yml). A successful retry request starts a separate **Publish vX.Y.Z on Intel** run in [Publish RayNote for macOS](https://github.com/rashmiofficial45/RayNote/actions/workflows/release.yml). Follow that run through all its jobs. GitHub keeps the original run red even after the release succeeds. For a manual dispatch, use the URL printed by `gh workflow run`.

- [ ] **build** passed. The workflow checked configuration and versions, tested the app, checked both CPU architectures and signed the updater.
- [ ] **test-update** passed on Apple Silicon and Intel. Each Mac opened the previous public version, updated it with the new signed files and opened the result. If one fails, nothing is published. A recovery run on Intel tests Intel only.
- [ ] **publish** passed. The publish job checked the build commit and remote tag, validated the uploaded draft and marked the release **Latest**.
- [ ] **confirm** passed. The public feed, update and installer match the tested files.
- [ ] **homebrew** passed. The tap points to the same release. The standalone repair workflow calls this same action in a job named **sync**.

> If only Homebrew fails, the website and in-app update may already be live. Use the Homebrew-only retry below.

## 8️⃣ Verify the public update

### Website, update feed and Homebrew

This check downloads the public DMG, updater archive and feed to a temporary folder and compares them with the release checksums. It also checks both Mac update URLs and the public Homebrew cask. It leaves the app in Applications untouched. Allow a few minutes on a slow connection.

```bash
(
  set -eu
  repo=rashmiofficial45/RayNote
  test "$TAG" = "v$VERSION"
  test "$(gh release view --repo "$repo" --json tagName --jq .tagName)" = "$TAG"
  check_dir=$(mktemp -d)
  echo "Verification files in $check_dir"
  cd "$check_dir"
  gh release download "$TAG" --repo "$repo" --pattern SHA256SUMS
  curl -fLsS --retry 2 --max-time 240 -o rayNote.dmg \
    https://raynote.rashmiranjanparija.in/download
  curl -fLsS --retry 2 --max-time 180 -o latest.json \
    "https://github.com/$repo/releases/latest/download/latest.json"
  curl -fLsS --retry 2 --max-time 300 -o rayNote.app.tar.gz \
    "https://github.com/$repo/releases/download/$TAG/rayNote.app.tar.gz"
  grep -E '  (rayNote\.dmg|latest\.json|rayNote\.app\.tar\.gz)$' SHA256SUMS > selected.txt
  test "$(wc -l < selected.txt)" -eq 3
  shasum -a 256 -c selected.txt
  hdiutil verify rayNote.dmg
  test "$(plutil -extract version raw latest.json)" = "$VERSION"
  archive="https://github.com/$repo/releases/download/$TAG/rayNote.app.tar.gz"
  test "$(plutil -extract platforms.darwin-aarch64.url raw latest.json)" = "$archive"
  test "$(plutil -extract platforms.darwin-x86_64.url raw latest.json)" = "$archive"
  gh api -H 'Accept: application/vnd.github.raw+json' \
    repos/rashmiofficial45/homebrew-raynote/contents/Casks/raynote.rb > raynote.rb
  digest=$(shasum -a 256 rayNote.dmg | awk '{print $1}')
  grep -Fx "  version \"$VERSION\"" raynote.rb
  grep -Fx "  sha256 \"$digest\"" raynote.rb
  echo "Website, feed and Homebrew match $TAG"
)
```

- [ ] All three files show `OK` and the last line names the intended version. The printed temporary folder contains the verification downloads. You can remove that folder after checking them.
- [ ] Open [the RayNote website](https://raynote.rashmiranjanparija.in/) and click **Download for Mac**. Confirm the DMG opens.

### Existing app and personal Mac

- [ ] On a test Mac or isolated account with an older production build, create a sample note with an image.
- [ ] Go to **RayNote → Settings → About → Software Updates → Check for Updates**. Confirm the offered version and release notes.
- [ ] Choose **Update & Restart**. Confirm the new version in **About**, reopen the sample note and check the image and text.
- [ ] Check again. The updated app should say **You’re up to date**.
- [ ] To update your own Mac, save your work and use the same in-app flow. If an older build times out, copy the command from **Update manually** in Settings, quit RayNote, then run the command in Terminal. Without Homebrew, quit RayNote and use [the latest DMG](https://raynote.rashmiranjanparija.in/download).

### Optional • Close the extra working copy

Only if you created the temporary copy in Step 3, confirm it contains no uncommitted work and the release is safely on GitHub. Run this in the same Terminal tab. It removes that clean working copy and keeps its branch.

```bash
cd "${PROJECT_ROOT:?Use the same Terminal tab}" &&
git worktree remove "${release_dir:?Use the same Terminal tab}"
```

Before your next release, fetch and integrate the new remote `main` into your development branch. On a clean branch with no divergent commits, use `git fetch origin && git merge --ff-only origin/main`.

---

## 🧯 If something goes wrong

### Git refuses the push

A rejected atomic push leaves both remote refs unchanged. Run `git fetch origin --tags`, then compare your branch with `origin/main`. If the remote moved ahead, integrate and retest the change. If branch rules require a pull request, merge the reviewed version commit first and tag the resulting commit on `main`. If you already created a local tag for a different commit, stop and check both the tag and GitHub release status before continuing.

### No run appeared after pushing the tag

Check [Actions](https://github.com/rashmiofficial45/RayNote/actions/workflows/release.yml) and [all releases, including drafts](https://github.com/rashmiofficial45/RayNote/releases). Confirm the tag exists on GitHub, points to your reviewed commit and is on `main`. Only when there is no run, draft or published release for it, start the workflow manually.

```bash
gh workflow run release.yml --repo rashmiofficial45/RayNote \
  --ref main -f release_tag="$TAG"
```

### GitHub cannot allocate a Mac

1. **Wait for the allocation result.** A queued job can still start. The [recovery workflow](https://github.com/rashmiofficial45/RayNote/blob/main/.github/workflows/recover-macos.yml) checks the completed tag run, the build's runner assignment and GitHub's failure annotation. A confirmed allocation failure before the first step qualifies for one automatic retry. A user cancellation, failed test, signing error or publication error stops the process.
2. **Check the Intel run.** Recovery pins the original commit and the current tag object. Both hosts run the full suite, build both architectures and verify the signed archive and version using the same Rust library as the app updater. The Intel host runs frontend tests serially. Building the verifier from locked Rust sources avoids building Homebrew tools from source. The Homebrew cask still updates after publication.
3. **If no retry starts**, inspect the recovery log. A newer release run, a changed tag, an existing draft or an existing release can block recovery. To inspect an old run without releasing anything, choose **Run workflow** in **Recover unavailable Mac runner** and enter its numeric run ID.
4. **If both pools are unavailable**, wait for capacity. Confirm no active or newer release, draft or published release exists for this version, and confirm the tag still points to the reviewed commit on `main`. Use the original tag for one manual request. Choose `intel_runner=false` for Apple Silicon or `true` for Intel. Manual requests never trigger another automatic fallback.

```bash
gh workflow run release.yml --repo rashmiofficial45/RayNote \
  --ref main -f release_tag="${TAG:?Set the original tag}" -f intel_runner=true
```

### Build or publication failed

- **Tests or signing failed.** Check the first failing step. Keep the test assertions and existing updater key. If the app or tagged scripts need a fix, commit it and choose a higher unused version.
- **test-update could not get a Mac.** Nothing is public yet. Choose **Re-run failed jobs** on that run within 7 days.
- **test-update failed after starting.** The update would fail for users too. Fix the cause and choose a higher unused version.
- **confirm failed.** The release is public. Re-run that job once, then compare the files as in Step 8.
- **A draft exists.** Stop and inspect it. The publisher refuses duplicates. Preserve published assets and tags. Only retry publication after resolving the incomplete draft.
- **The release is already public.** Verify Step 8 first. A failed final job can leave the app available even when the overall run is red.
- **Only the workflow changed.** [GitHub reruns use the original commit and ref](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs). If no release, draft or active job exists, dispatch the fixed workflow from `main` for the same verified tag. The build still uses the app code and packaging scripts from that tag.

### Only Homebrew failed

1. Confirm the tag is public and **Latest**. Check the [Homebrew tap](https://github.com/rashmiofficial45/homebrew-raynote/blob/main/Casks/raynote.rb). If its version and checksum match Step 8, the tap is already current.
2. A delayed **Latest** or transient read failure gets up to three attempts inside the job, with waits of 5 and 15 seconds. Newer releases, authorization errors and checksum mismatches stop the sync. Investigate those failures before retrying.
3. For a 403, check the `release` environment’s `HOMEBREW_TAP_DEPLOY_KEY` and the tap’s write-enabled deploy key. Both jobs use the same [SSH checkout action](https://github.com/rashmiofficial45/RayNote/blob/main/.github/actions/sync-homebrew/action.yml). Verify that checkout used the tap’s SSH remote. Never print the private key.
4. Run only the [tap repair](https://github.com/rashmiofficial45/RayNote/actions/workflows/homebrew.yml) against the verified tag. It refuses a different Latest and skips a duplicate commit. It does not build, publish or install the app.

```bash
gh workflow run homebrew.yml --repo rashmiofficial45/RayNote \
  --ref main -f release_tag="${TAG:?Set the published tag}"
```

Open the printed run URL and confirm **sync** passed. Repeat Step 8. Omitting `release_tag` selects the latest stable release.

### The website or app still shows an older version

- Check the [Latest release](https://github.com/rashmiofficial45/RayNote/releases/latest) and verify that `rayNote.dmg` and `latest.json` are present. Retry Step 8 after any redirect delay.
- The website shortcut `/download` must keep pointing to [the permanent GitHub installer URL](https://github.com/rashmiofficial45/RayNote/releases/latest/download/rayNote.dmg). A hard-coded version would leave users on that specific build.
- Older releases such as 0.1.8 can time out on slow connections. Quit the app and use the [website’s Homebrew copy button](https://raynote.rashmiranjanparija.in/#manual-update) or the DMG. Check the installed version in **About** afterward.

### macOS blocks first launch

RayNote currently uses ad hoc macOS signing. The Tauri update signature and Apple notarization are separate checks. Keep macOS security protections enabled and review [Apple’s guidance](https://support.apple.com/en-us/102445).

---

## 📝 Release record • Duplicate for each update

- **Version and tag** —
- **Date and commit** —
- **What changed for users** —
- **GitHub Actions run** —
- **Published release link** —
- [ ] Website DMG and checksum verified
- [ ] In-app upgrade and note recovery verified
- [ ] Homebrew cask verified
- [ ] Personal Mac updated if desired
- **Issues to follow up** —
