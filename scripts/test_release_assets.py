"""Exercise release gates locally without calling GitHub or using signing credentials."""

import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("release_assets", Path(__file__).with_name("release-assets.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

REPO = "rashmiofficial45/RayNote"
VERSION = "0.1.10"
TAG = "v" + VERSION


class PreflightTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(release, "ROOT", root))
        self.enterContext(patch.dict(os.environ, {
            "MACOSX_DEPLOYMENT_TARGET": "11.0", release.APP_PUBLIC_KEY: "fixture-key",
            "RAYNOTE_RELEASE_MODE": "adhoc",
        }))
        native = root / "src-tauri"
        native.mkdir()
        self.lock = native / "Cargo.lock"
        self.lock.write_text(f'[[package]]\nname="raynote"\nversion="{VERSION}"\n')
        (native / "Cargo.toml").write_text(f'[package]\nname="raynote"\nversion="{VERSION}"\n')
        release.write_json(root / "package.json", {"version": VERSION})
        (root / "src").mkdir()
        self.highlights = root / "src/whatsNew.json"
        release.write_json(self.highlights, {"version": VERSION, "items": [{"title": "New", "description": "Thing"}]})
        self.config = native / "tauri.conf.json"
        self.updater = {"pubkey": "fixture-key", "requireSignedVersion": True,
                        "endpoints": [f"https://github.com/{REPO}/releases/latest/download/latest.json"]}
        release.write_json(self.config, {
            "identifier": "com.raynote.desktop", "version": VERSION,
            "bundle": {"macOS": {"minimumSystemVersion": "11.0"}},
            "plugins": {"updater": self.updater},
        })
        self.output = root / "release.json"

    def test_matching_config(self):
        release.configure(REPO, TAG, self.output)
        self.assertEqual(release.read_json(self.output)["plugins"]["updater"], self.updater)

    def test_missing_stale_or_duplicate_lock_entry(self):
        entry = self.lock.read_text()
        for bad in (entry.replace("raynote", "other"), entry.replace(VERSION, "0.1.9"), entry * 2):
            self.lock.write_text(bad)
            with self.assertRaisesRegex(SystemExit, "Cargo.lock"):
                release.validate_tag(TAG)

    def test_missing_highlights_stop_the_release(self):
        for bad in ({"version": "0.1.9", "items": [{}]}, {"version": VERSION, "items": []}):
            release.write_json(self.highlights, bad)
            with self.assertRaisesRegex(SystemExit, "whatsNew.json"):
                release.validate_tag(TAG)

    def test_incompatible_updater_stops_before_config_write(self):
        config = release.read_json(self.config)
        for change in ({"pubkey": "different-key"}, {"endpoints": []}, {"requireSignedVersion": False}):
            config["plugins"]["updater"] = self.updater | change
            release.write_json(self.config, config)
            with self.assertRaises(SystemExit) as error:
                release.configure(REPO, TAG, self.output)
            self.assertNotIn("fixture-key", str(error.exception))
            self.assertNotIn("different-key", str(error.exception))
            self.assertFalse(self.output.exists())


class ConfirmTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.url = f"https://github.com/{REPO}/releases/download/{TAG}/{release.UPDATE_ARCHIVE}"
        release.write_json(self.folder / "latest.json", {
            "version": VERSION, "platforms": {platform: {"url": self.url} for platform in release.PLATFORMS}})
        (self.folder / release.UPDATE_ARCHIVE).write_bytes(b"archive")
        (self.folder / "rayNote.dmg").write_bytes(b"installer")
        self.public = self.enterContext(patch.object(release, "public_bytes"))

    def serve(self, url):
        return (self.folder / url.rsplit("/", 1)[1]).read_bytes()

    def test_waits_until_the_public_files_match(self):
        calls = []

        def delayed(url):
            calls.append(url)
            if len(calls) == 1:
                raise OSError("not found")
            return b"old" if len(calls) < 4 else self.serve(url)

        self.public.side_effect = delayed
        release.confirm(REPO, TAG, self.folder, attempts=3, wait=0)
        self.assertIn(self.url, calls)
        self.assertEqual(len(calls), 6)

    def test_a_wrong_public_file_fails(self):
        self.public.side_effect = lambda url: b"old" if url.endswith(".tar.gz") else self.serve(url)
        with self.assertRaisesRegex(SystemExit, "don't match"):
            release.confirm(REPO, TAG, self.folder, attempts=2, wait=0)


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.api = self.enterContext(patch.object(release, "github_json"))
        self.run = self.enterContext(patch.object(release.subprocess, "run"))
        for name in ("rayNote.dmg", f"rayNote_{VERSION}_x64.dmg", f"rayNote_{VERSION}_aarch64.dmg"):
            (self.folder / name).write_bytes(b"universal")
        archive = release.UPDATE_ARCHIVE
        (self.folder / archive).write_bytes(b"archive")
        (self.folder / (archive + ".sig")).write_text("fixture-signature")
        release.write_json(self.folder / "latest.json", {
            "version": VERSION, "notes": "Release notes", "archive_size": len(b"archive"),
            "platforms": {platform: {
                "signature": "fixture-signature",
                "url": f"https://github.com/{REPO}/releases/download/{TAG}/{archive}",
            } for platform in release.PLATFORMS},
        })
        self.sums = self.folder / "SHA256SUMS"
        self.sums.write_text("".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n"
                                     for p in self.folder.iterdir()))
        self.draft = {"tag_name": TAG, "draft": True, "prerelease": False, "assets": [
            {"name": p.name, "state": "uploaded", "digest": "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest()}
            for p in self.folder.iterdir()
        ]}
        old = {"tag_name": "v0.1.9", "draft": False, "prerelease": False}
        self.before = [[old]]
        self.after = [[self.draft], [old]]
        self.api.side_effect = [{"visibility": "public"}, self.before, self.after]

    def test_matching_assets_promote_complete_draft(self):
        release.publish(REPO, TAG, self.folder)
        create, edit = [call.args[0] for call in self.run.call_args_list]
        self.assertEqual(create[:4], ["gh", "release", "create", TAG])
        self.assertIn("--draft", create)
        self.assertIn("--verify-tag", create)
        self.assertEqual(edit, ["gh", "release", "edit", TAG, "--repo", REPO, "--draft=false", "--latest"])

    def test_duplicate_checksum_stops_before_github(self):
        self.sums.write_text(self.sums.read_text() + self.sums.read_text().splitlines()[0] + "\n")
        with self.assertRaisesRegex(SystemExit, "Duplicate"):
            release.publish(REPO, TAG, self.folder)
        self.api.assert_not_called()
        self.run.assert_not_called()

    def test_preexisting_draft_blocks_create(self):
        self.before.append([self.draft])
        with self.assertRaisesRegex(SystemExit, "already exists"):
            release.publish(REPO, TAG, self.folder)
        self.run.assert_not_called()

    def test_newer_stable_on_later_page_during_upload_blocks_promotion(self):
        self.after.append([{"tag_name": "v0.1.11", "draft": False, "prerelease": False}])
        with self.assertRaisesRegex(SystemExit, "must increase"):
            release.publish(REPO, TAG, self.folder)
        self.run.assert_called_once()
        self.assertEqual(self.run.call_args.args[0][2], "create")

    def test_unverified_asset_blocks_promotion(self):
        self.draft["assets"][0]["digest"] = None
        with self.assertRaisesRegex(SystemExit, "complete draft"):
            release.publish(REPO, TAG, self.folder)
        self.run.assert_called_once()
        self.assertEqual(self.run.call_args.args[0][2], "create")


class RunnerRecoveryTests(unittest.TestCase):
    """GitHub reports a failed workflow but a cancelled, unassigned build."""

    def setUp(self):
        self.commit = "a" * 40
        self.tag_object = "b" * 40
        self.run = {
            "head_branch": TAG, "head_sha": self.commit, "head_repository": {"full_name": REPO},
            "event": "push", "path": ".github/workflows/release.yml", "run_attempt": 1,
            "status": "completed", "conclusion": "failure", "run_number": 17,
        }
        self.build = {"id": 12, "name": "build", "runner_id": 0, "runner_name": "",
                      "steps": [], "labels": ["macos-15"], "conclusion": "cancelled"}
        self.jobs = [self.build, {"name": "publish", "conclusion": "skipped"},
                     {"name": "homebrew", "conclusion": "skipped"}]
        self.errors = [{"annotation_level": "failure", "message":
                        "The job was not acquired by Runner of type hosted even after multiple attempts"}]
        self.history = [self.run]
        self.releases = []
        self.target = {"type": "commit", "sha": self.commit}
        self.responses = {
            "/actions/runs/1": self.run, "/actions/runs/1/attempts/1/jobs": {"jobs": self.jobs},
            "/check-runs/12/annotations": self.errors,
            "/actions/workflows/release.yml/runs": {"workflow_runs": self.history},
            "/releases?per_page=100": [self.releases],
            f"/git/ref/tags/{TAG}": {"object": {"type": "tag", "sha": self.tag_object}},
            f"/git/tags/{self.tag_object}": {"object": self.target},
        }
        self.enterContext(patch.object(release, "github_json", side_effect=lambda _, path: self.responses[path]))

    def test_one_eligible_build_is_bound_to_both_revisions(self):
        self.assertEqual(release.runner_fallback(REPO, "1", "1"), {
            "tag": TAG, "commit": self.commit, "tag_object": self.tag_object,
        })
        self.target["sha"] = "c" * 40
        with self.assertRaisesRegex(SystemExit, "original release commit"):
            release.runner_fallback(REPO, "1", "1")

    def test_no_recursion_cancellation_or_untrusted_source(self):
        for field, value in [
            ("event", "workflow_dispatch"), ("event", "pull_request"),
            ("conclusion", "cancelled"), ("conclusion", "success"), ("status", "queued"),
            ("path", ".github/workflows/other.yml"), ("head_repository", {"full_name": "other/fork"}),
            ("head_branch", "main"), ("head_branch", "v0.1.2\ncommit=bad"), ("run_attempt", 2),
        ]:
            with self.subTest(field=field, value=value), patch.dict(self.run, {field: value}):
                self.assertIsNone(release.runner_fallback(REPO, "1", "1"))

    def test_no_retry_after_any_runner_started_or_if_failure_is_ambiguous(self):
        for field, value in [
            ("runner_id", 1), ("runner_name", "Mac"), ("steps", [{"name": "Test"}]),
            ("labels", ["macos-15-intel"]), ("conclusion", "failure"),
        ]:
            with self.subTest(field=field), patch.dict(self.build, {field: value}):
                self.assertIsNone(release.runner_fallback(REPO, "1", "1"))
        with patch.dict(self.jobs[1], {"conclusion": "failure"}):
            self.assertIsNone(release.runner_fallback(REPO, "1", "1"))
        self.errors.clear()
        self.assertIsNone(release.runner_fallback(REPO, "1", "1"))

    def test_never_displace_newer_work_or_duplicate_a_draft_or_release(self):
        self.history.append({"run_number": 18})
        self.assertIsNone(release.runner_fallback(REPO, "1", "1"))
        self.history.pop()
        for draft in (True, False):
            self.releases[:] = [{"tag_name": TAG, "draft": draft, "prerelease": False}]
            self.assertIsNone(release.runner_fallback(REPO, "1", "1"))

    def test_manual_inspection_never_sets_dispatch_outputs(self):
        output = Path(self.enterContext(tempfile.TemporaryDirectory())) / "output"
        with patch.dict(os.environ, {"GITHUB_OUTPUT": str(output), "SOURCE_ATTEMPT": "1",
                                     "GITHUB_EVENT_NAME": "workflow_dispatch"}):
            release.inspect_run(REPO, "1")
            self.assertFalse(output.exists())
            os.environ["GITHUB_EVENT_NAME"] = "workflow_run"
            release.inspect_run(REPO, "1")
            self.assertEqual(output.read_text().splitlines(),
                             [f"tag={TAG}", f"commit={self.commit}", f"tag_object={self.tag_object}"])
