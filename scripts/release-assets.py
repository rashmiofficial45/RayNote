"""Prepare and publish the verified universal macOS installer and signed updater feed."""

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
import tomllib
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


TAG_PATTERN = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
UPDATE_ARCHIVE = "rayNote.app.tar.gz"
PLATFORMS = ("darwin-aarch64", "darwin-x86_64")
APP_PUBLIC_KEY = "RAYNOTE_UPDATER_PUBLIC_KEY"
ROOT = Path(__file__).resolve().parent.parent


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, payload):
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def parse_tag(tag):
    match = TAG_PATTERN.fullmatch(tag)
    if match:
        return tuple(map(int, match.groups()))
    raise SystemExit("Use a stable release tag in the form v1.2.3.")


def validate_tag(tag):
    parse_tag(tag)
    version = tag[1:]
    config = read_json(ROOT / "src-tauri/tauri.conf.json")
    if config["identifier"] != "com.raynote.desktop":
        raise SystemExit("Changing the application identifier would disconnect existing note libraries.")
    package = read_json(ROOT / "package.json")
    with (ROOT / "src-tauri/Cargo.toml").open("rb") as file:
        cargo = tomllib.load(file)
    with (ROOT / "src-tauri/Cargo.lock").open("rb") as file:
        lock = tomllib.load(file)
    locked = [entry["version"] for entry in lock.get("package", []) if entry["name"] == "raynote"]
    if locked != [version] or {config["version"], package["version"], cargo["package"]["version"]} != {version}:
        raise SystemExit("The tag, Tauri config, package.json, Cargo.toml and raynote in Cargo.lock must match.")
    highlights = read_json(ROOT / "src/whatsNew.json")
    if highlights["version"] != version or not highlights["items"]:
        raise SystemExit("Write this version's highlights in src/whatsNew.json.")
    return config


def configure(repo, tag, output):
    config = validate_tag(tag)
    if os.environ.get("MACOSX_DEPLOYMENT_TARGET") != config["bundle"]["macOS"]["minimumSystemVersion"]:
        raise SystemExit("The release deployment target must match the Tauri configuration.")
    public_key = os.environ.get(APP_PUBLIC_KEY, "").strip()
    if not public_key:
        raise SystemExit(f"Set {APP_PUBLIC_KEY} to the Tauri updater public key.")
    updater = config.get("plugins", {}).get("updater", {})
    if updater.get("pubkey") != public_key:
        raise SystemExit(f"{APP_PUBLIC_KEY} must match the updater public key in tauri.conf.json.")
    endpoints = [f"https://github.com/{repo}/releases/latest/download/latest.json"]
    if updater.get("endpoints") != endpoints or updater.get("requireSignedVersion") is not True:
        raise SystemExit("The Tauri updater must use the release repository's latest.json and require signed versions.")
    notarized = os.environ.get("RAYNOTE_RELEASE_MODE") == "notarized"
    macos = {"hardenedRuntime": notarized}
    if notarized:
        macos["signingIdentity"] = os.environ["APPLE_SIGNING_IDENTITY"]
    write_json(output, {
        "bundle": {"createUpdaterArtifacts": True, "macOS": macos},
        "plugins": {"updater": {
            "pubkey": public_key,
            "endpoints": endpoints,
            "requireSignedVersion": True,
        }},
    })


def release_notes(tag):
    notes = subprocess.check_output(
        ["git", "for-each-ref", "--format=%(contents:subject)%0a%0a%(contents:body)", f"refs/tags/{tag}"],
        cwd=ROOT, text=True,
    ).strip()
    return notes[:16000] or f"RayNote {tag[1:]}"


def prepare(repo, tag, archive, output, scratch):
    version = tag[1:]
    parse_tag(tag)
    if archive.name != UPDATE_ARCHIVE:
        raise SystemExit("Unexpected name for the Tauri updater archive.")
    signature_file = archive.with_name(archive.name + ".sig")
    signature = signature_file.read_text(encoding="utf-8").strip()
    raw_signature = base64.b64decode(signature, validate=True)
    raw_public_key = base64.b64decode(os.environ[APP_PUBLIC_KEY].strip(), validate=True)

    # Tauri wraps Minisign's textual key and signature in base64.
    public_file = scratch / "public.minisign"
    minisign_file = scratch / "signature.minisign"
    public_file.write_bytes(raw_public_key)
    minisign_file.write_bytes(raw_signature)
    # Check both the bytes and the authenticated version before copying any assets.
    verifier = Path(os.environ["CARGO_TARGET_DIR"]) / "debug" / "verify-updater"
    subprocess.run([verifier, archive, public_file, minisign_file, version], check=True)

    shutil.copyfile(archive, output / UPDATE_ARCHIVE)
    shutil.copyfile(signature_file, output / signature_file.name)
    write_json(output / "latest.json", {
        "version": version,
        "notes": release_notes(tag),
        "archive_size": archive.stat().st_size,
        "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": {platform: {
            "signature": signature,
            "url": f"https://github.com/{repo}/releases/download/{tag}/{UPDATE_ARCHIVE}",
        } for platform in PLATFORMS},
    })


def github_json(repo, path):
    return json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{repo}{path}", "--paginate", "--slurp"] if "?" in path
        else ["gh", "api", f"repos/{repo}{path}"],
        text=True,
    ))


def checked_release(repo, tag, version):
    # An external publisher can advance Latest while the draft is uploading.
    match = None
    for page in github_json(repo, "/releases?per_page=100"):
        for release in page:
            other_tag = release["tag_name"]
            if other_tag == tag:
                if match is not None:
                    raise SystemExit(f"Multiple releases found for {tag}. Inspect them before retrying.")
                match = release
            elif not release["draft"] and not release["prerelease"] and TAG_PATTERN.fullmatch(other_tag):
                if parse_tag(other_tag) >= version:
                    raise SystemExit("The stable update version must increase.")
    return match


def runner_fallback(repo, run_id, expected_attempt):
    """Read-only classification. Never retry a job that started on a Mac."""
    if repo != "rashmiofficial45/RayNote" or not re.fullmatch(r"[1-9][0-9]*", run_id):
        raise SystemExit("Expected a RayNote release run ID.")
    path = f"/actions/runs/{run_id}"
    run = github_json(repo, path)
    tag, commit = run["head_branch"], run["head_sha"]
    attempt = run["run_attempt"]
    if (run["path"] != ".github/workflows/release.yml" or run["event"] != "push"
            or (run.get("head_repository") or {}).get("full_name") != repo
            or run["status"] != "completed" or run["conclusion"] != "failure"
            or (expected_attempt and str(attempt) != expected_attempt)
            or not TAG_PATTERN.fullmatch(tag or "") or not re.fullmatch(r"[a-f0-9]{40}", commit)):
        print("No recovery for this event, source, attempt or result.")
        return

    jobs = github_json(repo, f"{path}/attempts/{attempt}/jobs")["jobs"]
    builds = [job for job in jobs if job["name"] == "build"]
    if len(builds) != 1 or any(j["conclusion"] != "skipped" for j in jobs if j["name"] != "build"):
        print("Unexpected job set or a downstream job already ran.")
        return
    build = builds[0]
    if (build["conclusion"] != "cancelled" or build["labels"] != ["macos-15"]
            or build["runner_id"] or build["runner_name"] or build["steps"]):
        print("The build was assigned or started. Inspect its logs.")
        return
    annotations = github_json(repo, f"/check-runs/{build['id']}/annotations")
    if not any(a["annotation_level"] == "failure" and
               "job was not acquired by Runner of type hosted" in a["message"] for a in annotations):
        print("No confirmed GitHub runner allocation failure.")
        return
    print(f"Confirmed Apple Silicon runner allocation failure for {tag}.")

    # Don't replace a newer pending release in the shared concurrency group.
    recent = github_json(repo, "/actions/workflows/release.yml/runs")["workflow_runs"]
    if not recent or any(r["run_number"] > run["run_number"] for r in recent):
        print("A newer release run exists or the workflow history is unavailable.")
        return
    if checked_release(repo, tag, parse_tag(tag)) is not None:
        print("A release or draft already exists.")
        return
    ref = github_json(repo, f"/git/ref/tags/{tag}")["object"]
    tag_object = ref["sha"]
    if not re.fullmatch(r"[a-f0-9]{40}", tag_object):
        raise SystemExit("Invalid tag object.")
    target = github_json(repo, f"/git/tags/{tag_object}")["object"] if ref["type"] == "tag" else ref
    if target["type"] != "commit" or target["sha"] != commit:
        raise SystemExit("The tag no longer points to the original release commit.")
    return {"tag": tag, "commit": commit, "tag_object": tag_object}


def inspect_run(repo, run_id):
    plan = runner_fallback(repo, run_id, os.environ.get("SOURCE_ATTEMPT"))
    if plan:
        print(f"Eligible for one Intel build of {plan['tag']} at {plan['commit']}.")
        if os.environ.get("GITHUB_EVENT_NAME") == "workflow_run":
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                for key, value in plan.items():
                    print(f"{key}={value}", file=output)


def publish(repo, tag, output):
    version = parse_tag(tag)
    installers = {"rayNote.dmg", f"rayNote_{tag[1:]}_aarch64.dmg", f"rayNote_{tag[1:]}_x64.dmg"}
    expected_names = {
        *installers,
        UPDATE_ARCHIVE, UPDATE_ARCHIVE + ".sig", "latest.json",
    }
    actual_names = {path.name for path in output.iterdir() if path.is_file()}
    if actual_names != expected_names | {"SHA256SUMS"}:
        raise SystemExit("The release asset set is incomplete or unexpected.")
    digests = {}
    for line in (output / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
        digest, _, name = line.partition("  ")
        if name in digests or not name or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise SystemExit("Duplicate or malformed release checksum entry.")
        digests[name] = digest
    if digests.keys() != expected_names:
        raise SystemExit("Release checksum names do not match the expected assets.")
    if len({digests[name] for name in installers}) != 1:
        raise SystemExit("All download names must contain the same universal installer.")

    digests["SHA256SUMS"] = hashlib.sha256((output / "SHA256SUMS").read_bytes()).hexdigest()
    for name, expected_digest in digests.items():
        if hashlib.sha256((output / name).read_bytes()).hexdigest() != expected_digest:
            raise SystemExit(f"Release checksum mismatch for {name}.")
    manifest = read_json(output / "latest.json")
    expected_platform = {
        "signature": (output / (UPDATE_ARCHIVE + ".sig")).read_text(encoding="utf-8").strip(),
        "url": f"https://github.com/{repo}/releases/download/{tag}/{UPDATE_ARCHIVE}",
    }
    if (manifest.get("version") != tag[1:]
            or manifest.get("archive_size") != (output / UPDATE_ARCHIVE).stat().st_size
            or manifest.get("platforms") != dict.fromkeys(PLATFORMS, expected_platform)
            or not isinstance(manifest.get("notes"), str) or not manifest["notes"].strip()):
        raise SystemExit("The update manifest does not match the signed release assets.")
    if github_json(repo, "")["visibility"] != "public":
        raise SystemExit("The updater requires a public release feed accessible without a token.")

    if checked_release(repo, tag, version) is not None:
        raise SystemExit(f"A release or draft already exists for {tag}. Inspect it before retrying.")

    subprocess.run(
        ["gh", "release", "create", tag, "--repo", repo, "--draft", "--verify-tag", "--notes-file", "-",
         "--title", f"RayNote {tag[1:]}", *(str(output / name) for name in sorted(actual_names))],
        check=True, input=manifest["notes"], text=True,
    )
    # Keep this release invisible to updaters until GitHub confirms every uploaded byte.
    draft = checked_release(repo, tag, version)
    if draft is None:
        raise SystemExit("The uploaded GitHub release draft could not be found.")
    uploaded = {asset["name"]: asset.get("digest") for asset in draft["assets"] if asset["state"] == "uploaded"}
    if (not draft["draft"] or draft["prerelease"] or len(draft["assets"]) != len(digests)
            or uploaded != {name: f"sha256:{digest}" for name, digest in digests.items()}):
        raise SystemExit("GitHub did not verify the complete draft. Review it before publication.")
    subprocess.run(
        ["gh", "release", "edit", tag, "--repo", repo, "--draft=false", "--latest"],
        check=True,
    )


def public_bytes(url):
    request = urllib.request.Request(url, headers={"User-Agent": "raynote-release-check"})
    # Applies to each server address in turn, so an unreachable one is skipped soon.
    with urllib.request.urlopen(request, timeout=10) as response:
        return response.read()


def confirm(repo, tag, output, attempts=10, wait=15):
    """Read the release the way a Mac does, without a token, and compare every byte."""
    parse_tag(tag)
    latest = f"https://github.com/{repo}/releases/latest/download"
    expected = {name: hashlib.sha256((output / name).read_bytes()).hexdigest()
                for name in ("latest.json", UPDATE_ARCHIVE, "rayNote.dmg")}
    manifest = read_json(output / "latest.json")
    urls = {f"{latest}/latest.json": "latest.json", f"{latest}/rayNote.dmg": "rayNote.dmg",
            **{manifest["platforms"][platform]["url"]: UPDATE_ARCHIVE for platform in PLATFORMS}}
    for attempt in range(1, attempts + 1):
        problems = []
        for url, name in urls.items():
            try:
                if hashlib.sha256(public_bytes(url)).hexdigest() != expected[name]:
                    problems.append(f"{url} is not the {tag} file yet")
            except OSError as error:
                problems.append(f"{url}: {error}")
        if not problems:
            print(f"Every Mac is offered {tag}: the feed, update and installer match the tested files.")
            return
        print(f"Attempt {attempt} of {attempts}: " + "; ".join(problems), flush=True)
        if attempt < attempts:
            time.sleep(wait)
    raise SystemExit(f"{tag} is published, but the public files don't match. Check the release before anything else.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("validate-tag").add_argument("tag")
    inspect = commands.add_parser("inspect-run")
    inspect.add_argument("repo")
    inspect.add_argument("run_id")
    for command in ("configure", "prepare", "publish", "confirm"):
        subparser = commands.add_parser(command)
        subparser.add_argument("repo")
        subparser.add_argument("tag")
        if command == "prepare":
            subparser.add_argument("archive", type=Path)
        subparser.add_argument("output", type=Path)
        if command == "prepare":
            subparser.add_argument("scratch", type=Path)
    args = vars(parser.parse_args())
    command = args.pop("command")
    {"validate-tag": validate_tag, "inspect-run": inspect_run, "configure": configure,
     "prepare": prepare, "publish": publish, "confirm": confirm}[command](**args)


if __name__ == "__main__":
    main()
