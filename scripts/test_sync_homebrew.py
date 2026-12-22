import hashlib
import unittest

from sync_homebrew import LEGACY_URL, URL, stable_version, update_cask, verify_installer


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
