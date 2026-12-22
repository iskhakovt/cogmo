"""What a branch changes since its base commit: the rule `.cogmo/verify` and `.cogmo/prepare` share.

Part of Cogmo's toolchain, which Cogmo replaces on each release.
"""

import os
import subprocess
from pathlib import Path

BASE_VARIABLE = "COGMO_VERIFY_BASE"
SKILLS_DIR = "skills"


def git(root: Path, *args: str) -> bytes:
    """What `git args` prints in `root`; it exits when git fails."""
    result = subprocess.run(["git", "-c", "core.fsmonitor=false", *args], cwd=root, capture_output=True, check=False)
    if result.returncode != 0:
        raise SystemExit(f"git {args[0]} failed: {result.stderr.decode(errors='replace').strip()}")
    return result.stdout


def resolve_base(root: Path) -> tuple[str | None, str]:
    """The commit `COGMO_VERIFY_BASE` names, or None and why it names none."""
    base = os.environ.get(BASE_VARIABLE, "")
    if not base:
        return None, f"{BASE_VARIABLE} is not set; it names the commit this branch was cut from"
    resolved = subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", "--end-of-options", f"{base}^{{commit}}"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if resolved.returncode != 0:
        return None, f"{BASE_VARIABLE}={base} names no commit in this repo"
    return resolved.stdout.strip(), ""


def changed_paths(root: Path, base: str, *pathspecs: str) -> list[str]:
    """The paths differing from `base` in the working tree, tracked or untracked and not ignored."""
    tracked = git(root, "diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", base, "--", *pathspecs)
    untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", *pathspecs)
    return [os.fsdecode(path) for path in (tracked + untracked).split(b"\0") if path]


def changed_skills(root: Path, base: str) -> list[str]:
    """The skills with a path under `skills/<name>/` differing from `base`."""
    parts = [path.split("/") for path in changed_paths(root, base, f"{SKILLS_DIR}/")]
    names = {part[1] for part in parts if len(part) >= 3}
    return sorted(name for name in names if (root / SKILLS_DIR / name).is_dir())
