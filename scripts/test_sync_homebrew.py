import hashlib
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import call, patch

from sync_homebrew import LEGACY_URL, URL, stable_version, update_cask, verified_release, verify_installer


class HomebrewSyncTests(unittest.TestCase):
    version = "0.1.10"
    installer = b"universal installer"
    digest = hashlib.sha256(installer).hexdigest()
    release = {"tag_name": "v0.1.10", "draft": False, "prerelease": False}
    cask = f'cask "raynote" do\n  version "0.1.9"\n  sha256 "{"a" * 64}"\n\n{URL}\nend\n'

    def setUp(self):
        names = ["rayNote.dmg", "rayNote_0.1.10_aarch64.dmg", "rayNote_0.1.10_x64.dmg"]
        self.sums = "".join(f"{self.digest}  {name}\n" for name in names).encode()
        self.assets = [{"name": name, "digest": "sha256:" + self.digest, "state": "uploaded"}
                       for name in names]
        self.assets.append({"name": "SHA256SUMS", "state": "uploaded",
                            "digest": "sha256:" + hashlib.sha256(self.sums).hexdigest()})

    def fake_gh(self, args, **kwargs):
        if args[1] == "api":
            return subprocess.CompletedProcess(args, 0, json.dumps(self.release | {"assets": self.assets}))
        self.assertEqual(args[:4], ["gh", "release", "download", "v" + self.version])
        directory = Path(args[args.index("--dir") + 1])
        self.assertFalse(list(directory.iterdir()))
        (directory / "rayNote.dmg").write_bytes(self.installer)
        (directory / "SHA256SUMS").write_bytes(self.sums)
        return subprocess.CompletedProcess(args, 0)

    @patch("sync_homebrew.time.sleep")
    @patch("sync_homebrew.subprocess.run")
    def test_latest_catches_up_then_download_recovers(self, gh, sleep):
        directories = []

        def delayed(args, **kwargs):
            if gh.call_count == 1:
                return subprocess.CompletedProcess(args, 0, json.dumps(self.release | {"tag_name": "v0.1.9"}))
            if args[1] == "release":
                directories.append(Path(args[-1]))
                if len(directories) == 1:
                    (directories[0] / "rayNote.dmg").write_bytes(b"partial")
                    raise subprocess.CalledProcessError(1, args, stderr="HTTP 503: Service Unavailable")
            return self.fake_gh(args, **kwargs)

        gh.side_effect = delayed
        self.assertEqual(verified_release("v0.1.10"), (self.version, self.digest))
        self.assertEqual([c.args[0][1] for c in gh.call_args_list], ["api", "api", "release", "api", "release"])
        self.assertEqual(sleep.call_args_list, [call(5), call(15)])
        self.assertNotEqual(*directories)
        self.assertFalse(any(directory.exists() for directory in directories))

    @patch("sync_homebrew.time.sleep")
    @patch("sync_homebrew.subprocess.run")
    def test_manual_sync_retries_temporary_reads(self, gh, sleep):
        def interrupted(args, **kwargs):
            if gh.call_count == 1:
                raise subprocess.TimeoutExpired(args, 30)
            if gh.call_count == 2:
                raise subprocess.CalledProcessError(1, args, stderr="read: connection reset by peer")
            return self.fake_gh(args, **kwargs)

        gh.side_effect = interrupted
        self.assertEqual(verified_release(""), (self.version, self.digest))
        self.assertEqual(sleep.call_count, 2)

    @patch("sync_homebrew.time.sleep")
    @patch("sync_homebrew.subprocess.run")
    def test_stale_latest_stops_without_downloading(self, gh, sleep):
        gh.side_effect = self.fake_gh
        with self.assertRaisesRegex(ValueError, "Latest is still"):
            verified_release("v0.1.11")
        self.assertEqual([c.args[0][1] for c in gh.call_args_list], ["api"] * 3)
        self.assertEqual(sleep.call_count, 2)

    @patch("sync_homebrew.time.sleep")
    @patch("sync_homebrew.subprocess.run")
    def test_permanent_failures_stop_immediately(self, gh, sleep):
        for message in ("HTTP 401", "HTTP 403", "release not found"):
            gh.side_effect = subprocess.CalledProcessError(1, ["gh"], stderr=message)
            with self.assertRaises(subprocess.CalledProcessError):
                verified_release("")
        gh.side_effect = self.fake_gh
        with self.assertRaisesRegex(ValueError, "differs"):
            verified_release("v0.1.9")
        self.installer = b"mismatched image"
        with self.assertRaisesRegex(ValueError, "inconsistent"):
            verified_release("v0.1.10")
        sleep.assert_not_called()

    def test_stable_tag_and_manual_retry(self):
        for tag in ("", "v0.1.10"):
            self.assertEqual(stable_version(self.release, tag), self.version)
        for changes in ({"draft": True}, {"prerelease": True}, {"tag_name": "v1.0.0-beta"}):
            with self.assertRaises(ValueError):
                stable_version(self.release | changes, "")
        with self.assertRaises(ValueError):
            stable_version(self.release, "v0.1.9")

    def test_version_bump_and_repeat(self):
        digest = verify_installer(self.assets, self.version, self.sums, self.installer)
        updated = update_cask(self.cask, self.version, digest)
        self.assertEqual(updated, self.cask.replace("0.1.9", self.version).replace("a" * 64, self.digest))
        self.assertEqual(update_cask(updated, self.version, digest), updated)

    def test_migrate_existing_alias_without_changing_version_or_checksum(self):
        current = update_cask(self.cask, self.version, self.digest)
        legacy = current.replace(URL, LEGACY_URL)
        self.assertEqual(update_cask(legacy, self.version, self.digest), current)

    def test_partial_or_inconsistent_release(self):
        with self.assertRaises(ValueError):
            verify_installer(self.assets, self.version, self.sums, b"other image")
        with self.assertRaises(ValueError):
            verify_installer(self.assets, self.version, self.sums + b"\n", self.installer)
        for change in ({"state": "new"}, {"digest": "sha256:" + "b" * 64}):
            self.assets[2].update({"state": "uploaded", **change})
            with self.assertRaises(ValueError):
                verify_installer(self.assets, self.version, self.sums, self.installer)

    def test_downgrade_and_replaced_build(self):
        for version in ("0.1.8", "0.1.9"):
            with self.assertRaises(ValueError):
                update_cask(self.cask, version, self.digest)

    def test_unexpected_cask_shape(self):
        for text in (self.cask.replace(URL, ""), self.cask.replace("rayNote.dmg", "other.dmg"),
                     self.cask + "  sha256 :no_check\n", self.cask + self.cask):
            with self.assertRaises(ValueError):
                update_cask(text, self.version, self.digest)
