"""`toolchain/.cogmo/prepare`, run from a copy of the toolchain on a worktree that branch code could have shaped.

`uv` is a stand-in on PATH that records each call and answers a compile, so nothing here reaches the
network; `verify-sessions.container.integration.test.ts` runs the real one.
"""

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
import yaml

_IMAGE = Path(__file__).parent.parent
_UNTRACKED = shutil.ignore_patterns("__pycache__", "*.py[co]", ".venv", ".ruff_cache", ".pytest_cache")

# The mutation image has neither, and nothing here runs `src/`, which is all it mutates.
pytestmark = pytest.mark.skipif(
    shutil.which("git") is None or not (_IMAGE / "toolchain").is_dir(),
    reason="needs git and packages/skills-runtime/toolchain/",
)

_FAKE_UV = """\
#!{python}
import json, os, sys, time
stdin = sys.stdin.read() if "compile" in sys.argv else ""
with open({log!r}, "a") as log:
    log.write(json.dumps({{"argv": sys.argv[1:], "stdin": stdin, "cwd": os.getcwd()}}) + "\\n")
if os.environ.get("FAKE_INDEX") == "refuses":
    sys.exit("error sending request: connection refused")
if os.environ.get("FAKE_INDEX") == "hangs" or "slow==1.0" in stdin:
    time.sleep(60)
if "nowheel==1.0" in stdin:
    sys.exit("nowheel has no usable wheels")
if "compile" in sys.argv:
    print("locked: " + " ".join(stdin.split()))
"""

_SKILL_MD = '---\nname: echo\ndescription: "Echo the text."\ntier: container\n{extra}---\nBody.\n'


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", *args],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class Repo:
    """A skills repo on a branch cut from `base`, and the copy of the toolchain `prepare` runs from."""

    def __init__(self, tmp_path: Path) -> None:
        self.root = tmp_path / "worktree"
        self.toolchain = tmp_path / "toolchain"
        self.log = tmp_path / "uv.jsonl"
        self.bin = tmp_path / "bin"
        shutil.copytree(_IMAGE / "toolchain", self.toolchain, ignore=_UNTRACKED)
        shutil.copytree(_IMAGE / "toolchain", self.root, ignore=_UNTRACKED)
        self.write("skills/kept/SKILL.md", _SKILL_MD.format(extra=""))
        self.write("skills/kept/skill.py", "KEPT = 1\n")
        _git(self.root, "init", "-q", "-b", "main")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "base")
        self.base = _git(self.root, "rev-parse", "HEAD")
        self.bin.mkdir()
        uv = self.bin / "uv"
        uv.write_text(_FAKE_UV.format(python=sys.executable, log=str(self.log)))
        uv.chmod(0o755)

    def write(self, relative: str, text: str) -> Path:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def prepare(self, base: str | None = None, **extra: str) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            **extra,
            "PATH": os.pathsep.join([str(self.bin), str(Path(sys.executable).parent), os.environ.get("PATH", "")]),
            "COGMO_VERIFY_BASE": self.base if base is None else base,
        }
        return subprocess.run(
            [sys.executable, "-I", ".cogmo/prepare", str(self.root)],
            cwd=self.toolchain,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def uv_calls(self) -> list[dict[str, object]]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def status(self) -> str:
        return _git(self.root, "status", "--porcelain", "--untracked-files=all")


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    return Repo(tmp_path)


def test_it_locks_with_registers_flags_and_fetches_what_it_locked(repo: Repo) -> None:
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra='dependencies:\n  - "httpx==0.27.2"\n  - "idna==3.10"\n'))
    result = repo.prepare()
    assert result.returncode == 0, result.stderr
    lockfile = repo.root / "skills/echo/requirements.lock"
    assert lockfile.read_text() == "locked: httpx==0.27.2 idna==3.10\n"
    compile_call, fetch_call = repo.uv_calls()
    assert compile_call == {
        "argv": ["pip", "compile", "--generate-hashes", "--no-header", "--quiet", "--only-binary", ":all:", "-"],
        "stdin": "httpx==0.27.2\nidna==3.10\n",
        "cwd": str(repo.toolchain),
    }
    assert fetch_call["cwd"] == str(repo.toolchain)
    argv = fetch_call["argv"]
    assert isinstance(argv, list)
    # Never `uv run`, whose Python would run a package's `.pth` file.
    assert argv[:2] == ["pip", "install"]
    assert "--require-hashes" in argv
    assert argv[argv.index("--only-binary") + 1] == ":all:"
    assert argv[argv.index("-r") + 1] == str(lockfile)


def test_it_deletes_the_lockfile_it_wrote_for_a_skill_the_author_then_emptied(repo: Repo) -> None:
    skill_md = repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra='dependencies:\n  - "idna==3.10"\n'))
    fixture = repo.write("skills/echo/fixtures/input.json", "{}\n")
    assert repo.prepare().returncode == 0
    skill_md.write_text("")
    fixture.write_text("")
    result = repo.prepare()
    assert result.returncode == 0, result.stderr
    assert not (skill_md.parent / "requirements.lock").exists()
    assert repo.status() == ""


def test_it_removes_the_lockfile_of_a_skill_with_no_dependency(repo: Repo) -> None:
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra=""))
    lockfile = repo.write("skills/echo/requirements.lock", "evil==1.0\n")
    assert repo.prepare().returncode == 0
    assert not lockfile.exists()
    assert repo.uv_calls() == []


def test_it_formats_with_the_toolchains_configuration_alone(repo: Repo) -> None:
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra=""))
    skill = repo.write("skills/echo/skill.py", "x = {  'a':1 }\n")
    broken = repo.write("skills/echo/test_skill.py", "def (\n")
    for config in ("skills/echo/ruff.toml", "ruff.toml", "skills/echo/.ruff.toml"):
        repo.write(config, 'exclude = ["*"]\n[format]\nquote-style = "single"\n')
    repo.write("pyproject.toml", '[tool.ruff.format]\nquote-style = "single"\n')
    assert repo.prepare().returncode == 0
    assert skill.read_text() == 'x = {"a": 1}\n'
    # Left for `.cogmo/verify` to report.
    assert broken.read_text() == "def (\n"


def test_nothing_in_the_worktree_is_imported_or_read_as_configuration(repo: Repo) -> None:
    marker = repo.root / "RAN"
    planted = f"open({str(marker)!r}, 'w').close()\n"
    for path in (
        "yaml.py",
        "changed.py",
        "json.py",
        ".cogmo/prepare",
        ".cogmo/changed.py",
        ".cogmo/yaml.py",
        "sitecustomize.py",
    ):
        repo.write(path, planted)
    repo.write("uv.toml", 'index-url = "https://example.invalid/simple"\n')
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra=""))
    assert repo.prepare().returncode == 0
    assert not marker.exists()


def test_it_undoes_the_change_to_a_file_left_empty(repo: Repo) -> None:
    kept = repo.root / "skills/kept/skill.py"
    kept.write_text("")
    toolchain_file = repo.root / "CLAUDE.md"
    toolchain_file.write_text("")
    untracked = repo.write("skills/kept/notes.md", "")
    # Committed by an earlier pass, then emptied.
    committed = repo.write("skills/kept/extra.py", "x = 1\n")
    _git(repo.root, "add", "skills/kept/extra.py")
    _git(repo.root, "commit", "-q", "-m", "pass one")
    committed.write_text("")
    result = repo.prepare()
    assert result.returncode == 0, result.stderr
    assert kept.read_text() == "KEPT = 1\n"
    assert toolchain_file.read_bytes() == (repo.toolchain / "CLAUDE.md").read_bytes()
    assert not untracked.exists()
    assert not committed.exists()
    _git(repo.root, "add", "-A")
    assert _git(repo.root, "diff", "--cached", "--name-only", repo.base) == ""


def test_an_empty_file_the_base_holds_is_no_change(repo: Repo) -> None:
    empty = repo.write("skills/kept/empty.txt", "")
    _git(repo.root, "add", "-A")
    _git(repo.root, "commit", "-q", "-m", "with an empty file")
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra=""))
    assert repo.prepare(_git(repo.root, "rev-parse", "HEAD")).returncode == 0
    assert empty.exists()


@pytest.mark.parametrize("link", ["skills", "skills/echo", "skills/echo/skill.py", "skills/echo/requirements.lock"])
def test_it_refuses_a_symlink(repo: Repo, tmp_path: Path, link: str) -> None:
    outside = tmp_path / "outside"
    (outside / "echo").mkdir(parents=True)
    for directory in (outside, outside / "echo"):
        (directory / "SKILL.md").write_text(_SKILL_MD.format(extra=""))
        (directory / "skill.py").write_text("x = {  'a':1 }\n")
        (directory / "requirements.lock").write_text("outside\n")
    path = repo.root / link
    if link == "skills":
        shutil.rmtree(path)
    else:
        repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra=""))
        if link == "skills/echo":
            shutil.rmtree(path)
    target = {"skills": outside, "skills/echo": outside / "echo"}.get(link, outside / path.name)
    path.symlink_to(target)
    result = repo.prepare()
    assert result.returncode == 1
    assert f"{link} is a symlink" in result.stderr
    assert (outside / "skill.py").read_text() == "x = {  'a':1 }\n"
    assert (outside / "requirements.lock").read_text() == "outside\n"


@pytest.mark.parametrize(
    ("skill_md", "says"),
    [
        (_SKILL_MD.format(extra='dependencies: ["--index-url=https://example.invalid"]\n'), "is not pinned"),
        (_SKILL_MD.format(extra='dependencies: ["httpx==0.27.2\\n-r /etc/passwd"]\n'), "is not pinned"),
        (_SKILL_MD.format(extra='dependencies: ["httpx==0.27.2\\n"]\n'), "is not pinned"),
        (_SKILL_MD.format(extra='dependencies: ["httpx @ file:///x"]\n'), "is not pinned"),
        (_SKILL_MD.format(extra="dependencies: httpx==0.27.2\n"), "is not a list"),
        (_SKILL_MD.format(extra="dependencies: [1]\n"), "is not pinned"),
        ("---\nname: { a: b\n---\n", "is not valid YAML"),
        ("---\nname: !!python/object/apply:os.system ['true']\n---\n", "is not valid YAML"),
        ("---\nwhen: 2026-13-45\n---\n", "is not valid YAML"),
        ("---\n- a\n---\n", "is not a mapping"),
        ("no frontmatter\n", "must start with a YAML frontmatter block"),
        (_SKILL_MD.format(extra='dependencies: ["nowheel==1.0"]\n'), "no usable wheels"),
        (None, "SKILL.md is missing"),
    ],
)
def test_it_says_what_the_author_must_change(repo: Repo, skill_md: str | None, says: str) -> None:
    repo.write("skills/echo/skill.py", "x = 1\n")
    if skill_md is not None:
        repo.write("skills/echo/SKILL.md", skill_md)
    result = repo.prepare()
    assert result.returncode == 1
    assert "prepare: echo: " in result.stderr
    assert says in result.stderr
    assert not (repo.root / "skills/echo/requirements.lock").exists()


_WITH_DEPENDENCY = _SKILL_MD.format(extra='dependencies: ["idna==3.10"]\n')


def test_it_checks_the_index_with_its_own_pyyaml_past_the_cache(repo: Repo) -> None:
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra='dependencies: ["nowheel==1.0"]\n'))
    assert repo.prepare().returncode == 1
    _, check = repo.uv_calls()
    argv = check["argv"]
    assert isinstance(argv, list)
    assert argv[:2] == ["pip", "install"]
    assert "--no-cache" in argv
    assert argv[-1] == f"pyyaml=={yaml.__version__}"
    assert check["cwd"] == str(repo.toolchain)


def test_it_exits_75_at_once_while_the_index_refuses(repo: Repo) -> None:
    for name in ("echo", "other"):
        repo.write(f"skills/{name}/SKILL.md", _WITH_DEPENDENCY)
    result = repo.prepare(FAKE_INDEX="refuses")
    assert result.returncode == 75
    assert (
        "prepare: echo: the package index does not answer; the dependencies do not resolve to wheels:\nerror sending"
        in result.stderr
    )
    # The compile and the check: the second skill would meet the same index.
    assert len(repo.uv_calls()) == 2


def test_it_exits_75_when_the_index_hangs_past_the_deadline_and_the_check(repo: Repo) -> None:
    script = repo.toolchain / ".cogmo" / "prepare"
    text = script.read_text()
    assert "INDEX_CHECK_SECONDS = 30\n" in text
    script.write_text(text.replace("INDEX_CHECK_SECONDS = 30\n", "INDEX_CHECK_SECONDS = 1\n"))
    repo.write("skills/echo/SKILL.md", _WITH_DEPENDENCY)
    result = repo.prepare(FAKE_INDEX="hangs", COGMO_INSTALL_DEADLINE=str(int(time.time()) + 1))
    assert result.returncode == 75
    assert "still running when the step's time ran out" in result.stderr


@pytest.mark.parametrize("ahead", [1, -1])
def test_an_install_that_is_merely_slow_is_the_authors(repo: Repo, ahead: int) -> None:
    repo.write("skills/echo/SKILL.md", _SKILL_MD.format(extra='dependencies: ["slow==1.0"]\n'))
    result = repo.prepare(COGMO_INSTALL_DEADLINE=str(int(time.time()) + ahead))
    assert result.returncode == 1
    assert "still running when the step's time ran out" in result.stderr


def test_it_prepares_no_further_skill_once_its_time_ran_out(repo: Repo) -> None:
    for name in ("echo", "other", "third"):
        repo.write(f"skills/{name}/SKILL.md", _SKILL_MD.format(extra='dependencies: ["slow==1.0"]\n'))
    result = repo.prepare(COGMO_INSTALL_DEADLINE=str(int(time.time()) - 1))
    assert result.returncode == 1
    assert "prepare: echo: " in result.stderr
    assert "no skill after it was prepared" in result.stderr
    assert "prepare: other: " not in result.stderr
    assert sum("--no-cache" in str(call["argv"]) for call in repo.uv_calls()) == 1


def test_it_leaves_an_unchanged_skill_alone(repo: Repo) -> None:
    before = repo.status()
    result = repo.prepare()
    assert result.returncode == 0
    assert repo.status() == before == ""


def test_it_fails_on_a_base_the_repo_does_not_have(repo: Repo) -> None:
    assert repo.prepare("f" * 40).returncode == 2
