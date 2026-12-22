"""Pin the RayNote tap to the verified universal DMG of the latest stable release."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile


REPO = "rashmiofficial45/RayNote"
VERSION = r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}"
BASE_URL = "https://github.com/" + REPO + "/releases/download/v#{version}/"
URL = f'  url "{BASE_URL}rayNote.dmg"'
LEGACY_URL = '  url "' + BASE_URL + 'rayNote_#{version}_aarch64.dmg"'


def stable_version(release, expected_tag):
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not re.fullmatch("v" + VERSION, tag):
        raise ValueError("Expected a published stable RayNote version.")
    if expected_tag and tag != expected_tag:
        raise ValueError(f"Latest release {tag} differs from the requested {expected_tag}.")
    return tag[1:]


def verify_installer(assets, version, sums, installer):
    uploaded = {a["name"]: a["digest"] for a in assets if a["state"] == "uploaded"}
    if uploaded.get("SHA256SUMS") != "sha256:" + hashlib.sha256(sums).hexdigest():
        raise ValueError("The downloaded checksum file does not match the published release.")
    digests = {}
    for line in sums.decode().splitlines():
        value, name = line.split("  ", 1)
        if name in digests:
            raise ValueError(f"Duplicate checksum for {name}.")
        digests[name] = value
    digest = hashlib.sha256(installer).hexdigest()
    for name in ("rayNote.dmg", f"rayNote_{version}_x64.dmg", f"rayNote_{version}_aarch64.dmg"):
        if digests.get(name) != digest or uploaded.get(name) != "sha256:" + digest:
            raise ValueError(f"Missing or inconsistent universal installer {name}.")
    return digest


def update_cask(text, version, digest):
    versions = re.findall(r'^  version "(' + VERSION + r')"$', text, re.M)
    hashes = re.findall(r'^  sha256 "([a-f0-9]{64})"$', text, re.M)
    fields = re.findall(r"^\s*(version|sha256|url)\b", text, re.M)
    if (len(versions) != 1 or len(hashes) != 1 or not {URL, LEGACY_URL}.intersection(text.splitlines())
            or fields != ["version", "sha256", "url"]):
        raise ValueError("Unexpected RayNote cask format or installer URL.")
    old = versions[0]
    if tuple(map(int, old.split("."))) > tuple(map(int, version.split("."))):
        raise ValueError("Refusing to downgrade the cask.")
    if old == version and hashes[0] != digest:
        raise ValueError("The checksum changed for an existing version. Review manually.")
    # Use the version-pinned universal alias, including on Intel Macs.
    text = re.sub(r'^  version ".*"$', f'  version "{version}"', text, flags=re.M)
    text = re.sub(r'^  sha256 ".*"$', f'  sha256 "{digest}"', text, flags=re.M)
    return text.replace(LEGACY_URL, URL, 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cask", type=Path)
    parser.add_argument("expected_tag", nargs="?", default="")
    args = parser.parse_args()
    release = json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}/releases/latest"]))
    version = stable_version(release, args.expected_tag)
    name = "rayNote.dmg"
    with tempfile.TemporaryDirectory() as temp:
        subprocess.run(["gh", "release", "download", "v" + version, "--repo", REPO,
                        "--pattern", name, "--pattern", "SHA256SUMS", "--dir", temp], check=True)
        digest = verify_installer(release["assets"], version, Path(temp, "SHA256SUMS").read_bytes(),
                                  Path(temp, name).read_bytes())
    if args.cask.is_symlink() or args.cask.parent.is_symlink():
        raise ValueError("Expected a regular cask file in the tap.")
    before = args.cask.read_text(encoding="utf-8")
    after = update_cask(before, version, digest)
    if before != after:
        args.cask.write_text(after, encoding="utf-8")
    print(f"Verified RayNote {version} ({digest}). Cask {'updated' if before != after else 'current'}.")


if __name__ == "__main__":
    main()
