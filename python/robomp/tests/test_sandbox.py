from __future__ import annotations

import os
import platform
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest

from robomp.git_ops import (
    GitCommandError,
)
from robomp.git_ops import (
    fetch_pr_head as git_fetch_pr_head,
)
from robomp.git_ops import (
    fetch_prune as git_fetch_prune,
)
from robomp.git_ops import (
    fetch_ref as git_fetch_ref,
)
from robomp.sandbox import (
    _DEFAULT_SANDBOX_SUBPROCESS_TIMEOUT,
    SandboxManager,
    Workspace,
    _chown_workspace,
    _prepare_slot_runtime_env,
    _prepare_slot_tmpdir,
    _provision_runtime_dirs,
    _reap_slot,
    _safe_directory_env,
    _share_git_metadata_with_slots,
    _slot_pids,
    _slot_subprocess_kwargs,
    _sweep_slot_tmp,
    _unregister_worktree,
    make_branch,
    rename_workspace_branch,
    workspace_key,
)


def _git(args: list[str], cwd: Path) -> None:
    subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True, text=True)


def _workspace(root: Path) -> Workspace:
    return Workspace(
        root=root,
        repo_dir=root / "repo",
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch="farm/test/topic",
        repo_full_name="octo/widget",
        issue_number=1,
    )


@pytest.fixture
def upstream_repo(tmp_path: Path) -> Path:
    """Create a local --bare-ish remote with one commit on main."""
    repo = tmp_path / "upstream.git"
    repo.mkdir()
    _git(["init", "--initial-branch=main", "--bare", str(repo)], cwd=tmp_path)
    seed = tmp_path / "seed"
    seed.mkdir()
    _git(["init", "--initial-branch=main", str(seed)], cwd=tmp_path)
    (seed / "README.md").write_text("hello\n", encoding="utf-8")
    _git(["-C", str(seed), "add", "."], cwd=tmp_path)
    env = os.environ | {
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@t",
    }
    subprocess.run(
        ["git", "commit", "-m", "init"],
        cwd=str(seed),
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    _git(["-C", str(seed), "remote", "add", "origin", str(repo)], cwd=tmp_path)
    _git(["-C", str(seed), "push", "origin", "main"], cwd=tmp_path)
    return repo


def test_workspace_key_and_branch_shape() -> None:
    assert workspace_key("oven-sh/bun", 30654) == "oven-sh__bun__30654"
    assert workspace_key("oven-sh/bun", "release") == "oven-sh__bun__release"
    branch = make_branch(issue_number=30654, title="JSON.parse crashes on BOM", seed="oven-sh/bun#30654")
    assert branch.startswith("farm/")
    parts = branch.split("/")
    assert len(parts) == 3 and len(parts[1]) == 8
    assert "json-parse-crashes" in parts[2]


def _init_worktree_repo(repo_dir: Path, branch: str) -> None:
    """Stand up a minimal local git repo with `branch` checked out."""
    repo_dir.mkdir(parents=True, exist_ok=True)
    _git(["init", f"--initial-branch={branch}", str(repo_dir)], cwd=repo_dir.parent)
    (repo_dir / "README.md").write_text("hello\n", encoding="utf-8")
    _git(["-C", str(repo_dir), "add", "."], cwd=repo_dir.parent)
    subprocess.run(
        ["git", "commit", "-m", "init"],
        cwd=str(repo_dir),
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        },
    )


def test_rename_workspace_branch_renames_local_branch(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    repo_dir = root / "repo"
    initial = "farm/abc12345/some-issue"
    _init_worktree_repo(repo_dir, initial)
    ws = Workspace(
        root=root,
        repo_dir=repo_dir,
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch=initial,
        repo_full_name="octo/widget",
        issue_number=1,
    )
    new_branch = rename_workspace_branch(ws, "fix-json-bom")
    assert new_branch == "farm/abc12345/fix-json-bom"
    assert ws.branch == "farm/abc12345/fix-json-bom"
    head = subprocess.run(
        ["git", "symbolic-ref", "HEAD"],
        cwd=str(repo_dir),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert head == "refs/heads/farm/abc12345/fix-json-bom"


def test_rename_workspace_branch_refreshes_shared_metadata(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "ws"
    repo_dir = root / "repo"
    initial = "farm/abc12345/some-issue"
    _init_worktree_repo(repo_dir, initial)
    ws = Workspace(
        root=root,
        repo_dir=repo_dir,
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch=initial,
        repo_full_name="octo/widget",
        issue_number=1,
    )
    # On Linux+root the rename runs `git branch -m` as the slot uid (2004),
    # so the worktree needs to be readable by that uid before the call.
    # On macOS dev `_slot_permissions_active` returns False and this
    # whole block is a no-op.
    if platform.system() == "Linux" and os.geteuid() == 0:
        for path in [root, repo_dir, *repo_dir.rglob("*")]:
            os.chown(path, 2004, 2004, follow_symlinks=False)
    calls: list[tuple[Path, int | None]] = []
    monkeypatch.setattr(
        "robomp.sandbox._share_git_metadata_with_slots",
        lambda repo_dir, slot_uid: calls.append((repo_dir, slot_uid)),
    )

    rename_workspace_branch(ws, "fix-json-bom", slot_uid=2004)

    assert calls == [(repo_dir, 2004)]


def test_rename_workspace_branch_runs_git_as_slot_when_permissions_active(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "ws"
    repo_dir = root / "repo"
    repo_dir.mkdir(parents=True)
    initial = "farm/abc12345/some-issue"
    ws = Workspace(
        root=root,
        repo_dir=repo_dir,
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch=initial,
        repo_full_name="octo/widget",
        issue_number=1,
    )
    captured: dict[str, object] = {}

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        captured["cmd"] = cmd
        captured["kwargs"] = kwargs
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.subprocess.run", fake_run)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", lambda _repo_dir, _slot_uid: None)

    new_branch = rename_workspace_branch(ws, "fix-json-bom", slot_uid=2004)

    assert new_branch == "farm/abc12345/fix-json-bom"
    assert captured["cmd"] == ["git", "branch", "-m", initial, "farm/abc12345/fix-json-bom"]
    kwargs = captured["kwargs"]
    assert isinstance(kwargs, dict)
    assert kwargs["cwd"] == str(repo_dir)
    assert kwargs["user"] == 2004
    assert kwargs["group"] == 2004
    assert kwargs["extra_groups"] == [2000]


def test_rename_workspace_branch_is_idempotent_when_slug_unchanged(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    repo_dir = root / "repo"
    initial = "farm/abc12345/keep-me"
    _init_worktree_repo(repo_dir, initial)
    ws = Workspace(
        root=root,
        repo_dir=repo_dir,
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch=initial,
        repo_full_name="octo/widget",
        issue_number=1,
    )
    # No git operation should run; nothing to rename. We assert that by
    # passing a non-existent repo_dir — the helper must not touch git.
    ws.repo_dir = tmp_path / "does-not-exist"
    out = rename_workspace_branch(ws, "keep-me")
    assert out == initial
    assert ws.branch == initial


@pytest.mark.parametrize(
    "bad",
    [
        "",
        "Has-Caps",
        "-leading",
        "trailing-",
        "double--hyphen",
        "has/slash",
        "has_underscore",
        "a" * 51,
        None,
        123,
    ],
)
def test_rename_workspace_branch_rejects_bad_slug(tmp_path: Path, bad: object) -> None:
    ws = _workspace(tmp_path / "ws")
    with pytest.raises(ValueError):
        rename_workspace_branch(ws, bad)  # type: ignore[arg-type]


def test_rename_workspace_branch_noop_when_pr_open(tmp_path: Path) -> None:
    """A non-None ``pr_number`` makes rename a no-op: an open PR on origin
    still tracks the current branch, and renaming would orphan it."""
    root = tmp_path / "ws"
    repo_dir = root / "repo"
    initial = "farm/abc12345/old-slug"
    _init_worktree_repo(repo_dir, initial)
    ws = Workspace(
        root=root,
        repo_dir=repo_dir,
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch=initial,
        repo_full_name="octo/widget",
        issue_number=1,
    )
    out = rename_workspace_branch(ws, "new-slug", pr_number=42)
    assert out == initial
    assert ws.branch == initial
    head = subprocess.run(
        ["git", "symbolic-ref", "HEAD"],
        cwd=str(repo_dir),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert head == f"refs/heads/{initial}"
    # An invalid slug must still be rejected even when pr_number suppresses the rename.
    with pytest.raises(ValueError):
        rename_workspace_branch(ws, "Bad Slug", pr_number=42)


def test_rename_workspace_branch_rejects_non_farm_branch(tmp_path: Path) -> None:
    ws = _workspace(tmp_path / "ws")
    ws.branch = "main"
    with pytest.raises(ValueError):
        rename_workspace_branch(ws, "ok-slug")


def test_rename_workspace_branch_surfaces_git_failure(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    repo_dir = root / "repo"
    initial = "farm/abc12345/old"
    _init_worktree_repo(repo_dir, initial)
    # Create a second branch that collides with the rename target.
    _git(["-C", str(repo_dir), "branch", "farm/abc12345/new"], cwd=repo_dir.parent)
    ws = Workspace(
        root=root,
        repo_dir=repo_dir,
        session_dir=root / ".omp-session",
        context_dir=root / "context",
        artifacts_dir=root / "artifacts",
        branch=initial,
        repo_full_name="octo/widget",
        issue_number=1,
    )
    with pytest.raises(GitCommandError):
        rename_workspace_branch(ws, "new")
    # Original branch must remain on failure.
    assert ws.branch == initial


def test_delete_bad_refs_removes_worktree_holding_the_ref(tmp_path: Path) -> None:
    """When a bad-object ref is still checked out by a worktree, the worktree's
    stale ``HEAD`` keeps fetch failing even after ``update-ref -d`` succeeds.
    The repair MUST also tear down that worktree before deleting the ref. The
    pool and the checkout are where robomp puts them: as root, the pool-git
    user cannot delete the checkout (its slot's, root's here), so robomp does."""
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "workspaces" / "_pool" / "octo__widget"
    _init_worktree_repo(pool, "main")

    # Create a worktree on `farm/badhex/bad-branch`.
    work_dir = tmp_path / "workspaces" / "octo__widget__1" / "repo"
    subprocess.run(
        ["git", "worktree", "add", "-b", "farm/badhex/bad-branch", str(work_dir), "main"],
        cwd=str(pool),
        check=True,
        capture_output=True,
        text=True,
    )
    assert (work_dir / ".git").exists()

    fetch_output = (
        "error: object directory /tmp/git-objects-aux does not exist; check .git/objects/info/alternates\n"
        "fatal: bad object refs/heads/farm/badhex/bad-branch\n"
        "error: did not send all necessary objects\n"
    )
    changed = _delete_bad_refs(pool, fetch_output)
    assert changed is True
    # Ref must be gone from the pool's refs store.
    rp = subprocess.run(
        ["git", "rev-parse", "--verify", "refs/heads/farm/badhex/bad-branch"],
        cwd=str(pool),
        capture_output=True,
        text=True,
    )
    assert rp.returncode != 0
    # And the worktree's `.git` link must be cleared so the next fetch can
    # validate connectivity without re-tripping over the dead HEAD.
    assert not (work_dir / ".git").exists()


def test_delete_bad_refs_noop_when_no_bad_ref_in_output(tmp_path: Path) -> None:
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    # Output that doesn't match the bad-object regex.
    assert _delete_bad_refs(pool, "fatal: unrelated failure\n") is False


def test_ensure_workspace_creates_worktree(tmp_path: Path, upstream_repo: Path) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=42,
        title="something is wrong",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    assert ws.repo_dir.is_dir()
    assert (ws.repo_dir / "README.md").read_text() == "hello\n"
    # Branch is checked out.
    result = subprocess.run(
        ["git", "-C", str(ws.repo_dir), "rev-parse", "--abbrev-ref", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == ws.branch
    assert ws.branch.startswith("farm/")
    # Session and context dirs exist.
    assert ws.session_dir.is_dir()
    assert ws.context_dir.is_dir()
    assert ws.repro_dir.is_dir()
    assert ws.artifacts_dir.is_dir()


def _upstream(repo_dir: Path) -> str:
    """The checked-out branch's upstream, as the slot's git reads it from the pool's config."""
    return subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def test_new_workspace_branch_tracks_the_branch_it_starts_from(tmp_path: Path, upstream_repo: Path) -> None:
    """On `main`, `git worktree add -b <branch> <dir> origin/main` set that
    upstream. Robomp's own config turns it off for its pool git, so the slot
    sets it in the pool's config; the resumed workspace keeps it."""
    mgr = SandboxManager(tmp_path / "workspaces")
    issue = {
        "repo": "octo/widget",
        "number": 42,
        "title": "t",
        "clone_url": str(upstream_repo),
        "default_branch": "main",
        "author_name": "robomp-bot",
        "author_email": "robomp-bot@example.invalid",
    }

    ws = mgr.ensure_workspace(**issue)
    assert _upstream(ws.repo_dir) == "origin/main"

    resumed = mgr.ensure_workspace(**issue)
    assert _upstream(resumed.repo_dir) == "origin/main"


def test_release_workspace_branch_tracks_the_remote_default_branch(tmp_path: Path, upstream_repo: Path) -> None:
    """The pool git's `git worktree add -B main <dir> origin/main` sets no
    upstream; the slot's `git checkout -B main origin/main` does."""
    mgr = SandboxManager(tmp_path / "workspaces")
    workspace = mgr.ensure_release_workspace(
        repo="octo/widget",
        clone_url=str(upstream_repo),
        default_branch="main",
        tag="v1.2.3",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert _upstream(workspace.repo_dir) == "origin/main"


def test_sandbox_manager_refuses_a_root_others_can_write_when_it_starts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Running as root, robomp checks its root once when it starts, so a bad
    root fails at boot, not at each git robomp runs there."""
    root = tmp_path / "workspaces"
    root.mkdir()
    root.chmod(0o757)
    monkeypatch.setattr(os, "geteuid", lambda: 0)

    with pytest.raises(RuntimeError, match="must not be writable by others"):
        SandboxManager(root)


def test_unregister_worktree_reads_git_stderr_in_the_c_locale(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`is not a working tree` is git's English message: a translated git
    under the deployment's locale must not turn "nothing to drop" into an
    error."""
    mgr = SandboxManager(tmp_path / "workspaces")
    pool = mgr.ensure_clone(repo="octo/widget", clone_url=str(upstream_repo), default_branch="main")
    checkout = mgr.workspace_root("octo/widget", 1) / "repo"
    monkeypatch.setenv("LC_ALL", "de_DE.UTF-8")
    locales: list[str | None] = []

    def git_in_its_locale(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        locale = kwargs["env"].get("LC_ALL")  # type: ignore[attr-defined]
        locales.append(locale)
        stderr = f"fatal: '{checkout}' is not a working tree\n" if locale == "C" else "fatal: kein Arbeitsverzeichnis\n"
        return subprocess.CompletedProcess(cmd, 128, "", stderr)

    monkeypatch.setattr("robomp.sandbox._safe_run", git_in_its_locale)

    assert _unregister_worktree(pool, checkout).returncode == 0
    assert locales == ["C"]


def test_release_workspace_resets_to_remote_main_and_uses_tag_session(
    tmp_path: Path,
    upstream_repo: Path,
) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    workspace = mgr.ensure_release_workspace(
        repo="octo/widget",
        clone_url=str(upstream_repo),
        default_branch="main",
        tag="v1.2.3",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    assert workspace.branch == "main"
    assert workspace.issue_number == "release"
    assert workspace.workspace_key == "octo__widget__release"
    assert workspace.session_dir.name == ".omp-session-v1.2.3"

    (workspace.repo_dir / "local.txt").write_text("discard me\n", encoding="utf-8")
    _git(["-C", str(workspace.repo_dir), "add", "local.txt"], cwd=tmp_path)
    _git(["-C", str(workspace.repo_dir), "commit", "-m", "local crash residue"], cwd=tmp_path)
    (workspace.repo_dir / "untracked.txt").write_text("discard me too\n", encoding="utf-8")

    seed = tmp_path / "seed"
    (seed / "remote.txt").write_text("new remote state\n", encoding="utf-8")
    _git(["-C", str(seed), "add", "remote.txt"], cwd=tmp_path)
    subprocess.run(
        ["git", "commit", "-m", "advance remote"],
        cwd=str(seed),
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        },
    )
    _git(["-C", str(seed), "push", "origin", "main"], cwd=tmp_path)
    remote_head = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(seed),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()

    resumed = mgr.ensure_release_workspace(
        repo="octo/widget",
        clone_url=str(upstream_repo),
        default_branch="main",
        tag="v1.2.3",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    head = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(resumed.repo_dir),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert head == remote_head
    assert not (resumed.repo_dir / "local.txt").exists()
    assert not (resumed.repo_dir / "untracked.txt").exists()
    assert (resumed.repo_dir / "remote.txt").read_text(encoding="utf-8") == "new remote state\n"

    next_release = mgr.ensure_release_workspace(
        repo="octo/widget",
        clone_url=str(upstream_repo),
        default_branch="main",
        tag="v1.2.4",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    assert next_release.repo_dir == resumed.repo_dir
    assert next_release.session_dir.name == ".omp-session-v1.2.4"


def test_ensure_workspace_pr_head_uses_detached_pr_ref(tmp_path: Path, upstream_repo: Path) -> None:
    contributor = tmp_path / "contributor"
    _git(["clone", str(upstream_repo), str(contributor)], cwd=tmp_path)
    (contributor / "README.md").write_text("hello from pr\n", encoding="utf-8")
    _git(["-C", str(contributor), "add", "README.md"], cwd=tmp_path)
    subprocess.run(
        ["git", "commit", "-m", "pr change"],
        cwd=str(contributor),
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {
            "GIT_AUTHOR_NAME": "c",
            "GIT_AUTHOR_EMAIL": "c@t",
            "GIT_COMMITTER_NAME": "c",
            "GIT_COMMITTER_EMAIL": "c@t",
        },
    )
    pr_head = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(contributor),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    _git(["-C", str(contributor), "push", "origin", "HEAD:refs/pull/9/head"], cwd=tmp_path)

    mgr = SandboxManager(tmp_path / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=9,
        title="incoming PR",
        clone_url=str(upstream_repo),
        default_branch="main",
        pr_head=9,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    head = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(ws.repo_dir),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    symbolic = subprocess.run(
        ["git", "symbolic-ref", "--quiet", "--short", "HEAD"],
        cwd=str(ws.repo_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    pushurl = subprocess.run(
        ["git", "config", "--get", "remote.origin.pushurl"],
        cwd=str(ws.repo_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    assert head == pr_head
    assert symbolic.returncode != 0
    assert ws.branch == "review/pr-9"
    assert pushurl.returncode != 0


def test_chown_workspace_noops_when_not_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[list[str], bool]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 1000)
    monkeypatch.setattr(
        "robomp.sandbox.subprocess.run",
        lambda cmd, *, check: calls.append((cmd, check)),
    )

    _chown_workspace(tmp_path, 2001)

    assert calls == []


def test_chown_workspace_noops_off_linux(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[list[str], bool]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Darwin")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr(
        "robomp.sandbox.subprocess.run",
        lambda cmd, *, check: calls.append((cmd, check)),
    )

    _chown_workspace(tmp_path, 2001)

    assert calls == []


def test_chown_workspace_runs_chown_and_chmod_as_root_on_linux(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[list[str], bool]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)

    def fake_run(cmd, *, check, timeout):
        assert timeout == _DEFAULT_SANDBOX_SUBPROCESS_TIMEOUT
        calls.append((cmd, check))

    monkeypatch.setattr("robomp.sandbox.subprocess.run", fake_run)

    _chown_workspace(tmp_path, 2001)

    # 2001 is the slot-private GID matching the slot UID, not the shared omp group.
    assert calls == [
        (["chown", "-R", "2001:2001", str(tmp_path)], True),
        (["chmod", "-R", "u=rwX,g=rwX,o=", str(tmp_path)], True),
    ]


def test_chown_workspace_makes_workspace_slot_owned(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    subdir = tmp_path / "subdir"
    subdir.mkdir()
    file_path = subdir / "file.txt"
    file_path.write_text("data\n", encoding="utf-8")
    tmp_path.chmod(0o777)
    subdir.chmod(0o777)
    file_path.chmod(0o777)
    owned: dict[Path, tuple[int, int]] = {}

    def fake_run(cmd: list[str], *, check: bool, timeout: float) -> None:
        assert check
        assert timeout == _DEFAULT_SANDBOX_SUBPROCESS_TIMEOUT
        if cmd[:2] == ["chown", "-R"]:
            uid_text, gid_text = cmd[2].split(":", 1)
            root = Path(cmd[3])
            uid = int(uid_text)
            gid = int(gid_text)
            owned[root] = (uid, gid)
            for current_root, dirs, files in os.walk(root):
                current = Path(current_root)
                owned[current] = (uid, gid)
                for dirname in dirs:
                    owned[current / dirname] = (uid, gid)
                for filename in files:
                    owned[current / filename] = (uid, gid)
        elif cmd[:3] == ["chmod", "-R", "u=rwX,g=rwX,o="]:
            root = Path(cmd[3])
            root.chmod(0o770)
            for current_root, dirs, files in os.walk(root):
                current = Path(current_root)
                current.chmod(0o770)
                for dirname in dirs:
                    (current / dirname).chmod(0o770)
                for filename in files:
                    (current / filename).chmod(0o660)
        else:
            raise AssertionError(f"unexpected command: {cmd!r}")

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.subprocess.run", fake_run)

    _chown_workspace(tmp_path, 2001)

    assert owned[tmp_path] == (2001, 2001)
    assert owned[subdir] == (2001, 2001)
    assert owned[file_path] == (2001, 2001)
    assert stat.S_IMODE(tmp_path.stat().st_mode) == 0o770
    assert stat.S_IMODE(subdir.stat().st_mode) == 0o770
    assert stat.S_IMODE(file_path.stat().st_mode) == 0o660


def test_slot_pids_reads_proc_status_and_skips_zombies(tmp_path: Path) -> None:
    nonnumeric = tmp_path / "self"
    nonnumeric.mkdir()

    live = tmp_path / "123"
    live.mkdir()
    (live / "status").write_text(
        "Name:\tomp\nState:\tS (sleeping)\nUid:\t0\t2001\t2001\t2001\n",
        encoding="utf-8",
    )

    zombie = tmp_path / "124"
    zombie.mkdir()
    (zombie / "status").write_text(
        "Name:\tomp\nState:\tZ (zombie)\nUid:\t2001\t2001\t2001\t2001\n",
        encoding="utf-8",
    )

    other = tmp_path / "125"
    other.mkdir()
    (other / "status").write_text(
        "Name:\troot\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\n",
        encoding="utf-8",
    )

    assert _slot_pids(2001, tmp_path) == (123,)


def test_reap_slot_noops_when_permissions_inactive(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[int, int]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Darwin")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.os.kill", lambda pid, sig: calls.append((pid, sig)))

    _reap_slot(2001)

    assert calls == []


def test_reap_slot_kills_slot_uid_on_linux_root(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[int, int]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox._slot_pids", lambda _uid: (111, 222))
    monkeypatch.setattr("robomp.sandbox.os.kill", lambda pid, sig: calls.append((pid, sig)))
    swept: list[int] = []
    monkeypatch.setattr("robomp.sandbox._sweep_slot_tmp", swept.append)

    _reap_slot(2001)

    assert calls == [(111, signal.SIGKILL), (222, signal.SIGKILL)]
    assert swept == [2001]


def test_sweep_slot_tmp_removes_only_owner_entries_without_following_symlinks(tmp_path: Path) -> None:
    shared_tmp = tmp_path / "tmp"
    (shared_tmp / "draft-dir").mkdir(parents=True)
    (shared_tmp / "c.md").write_text("stale draft", encoding="utf-8")
    (shared_tmp / "draft-dir" / "pr-body.md").write_text("stale body", encoding="utf-8")
    outside = tmp_path / "workspace"
    outside.mkdir()
    (outside / "keep.txt").write_text("not in /tmp", encoding="utf-8")
    (shared_tmp / "escape").symlink_to(outside, target_is_directory=True)

    _sweep_slot_tmp(os.getuid() + 1, shared_tmp)
    assert sorted(p.name for p in shared_tmp.iterdir()) == ["c.md", "draft-dir", "escape"]

    _sweep_slot_tmp(os.getuid(), shared_tmp)
    assert shared_tmp.is_dir()
    assert list(shared_tmp.iterdir()) == []
    assert (outside / "keep.txt").read_text(encoding="utf-8") == "not in /tmp"


def test_prepare_slot_tmpdir_mkdirs_without_chown(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    chowns: list[tuple[Path, int, int]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.os.chown", lambda path, uid, gid: chowns.append((Path(path), uid, gid)))

    tmpdir = _prepare_slot_tmpdir(_workspace(tmp_path), 2001)

    assert tmpdir == tmp_path / ".omp-tmp"
    assert tmpdir.is_dir()
    assert stat.S_IMODE(tmpdir.stat().st_mode) == 0o700
    assert chowns == []


def test_prepare_slot_tmpdir_replaces_symlink_without_touching_target(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.mkdir()
    tmpdir = tmp_path / ".omp-tmp"
    tmpdir.symlink_to(target, target_is_directory=True)

    prepared = _prepare_slot_tmpdir(_workspace(tmp_path), None)

    assert prepared == tmpdir
    assert prepared.is_dir()
    assert not prepared.is_symlink()
    assert target.is_dir()


def test_provision_runtime_dirs_replaces_tmpdir_symlink_and_creates_xdg_tree(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.mkdir()
    tmpdir = tmp_path / ".omp-tmp"
    tmpdir.symlink_to(target, target_is_directory=True)

    _provision_runtime_dirs(tmp_path)

    assert tmpdir.is_dir()
    assert not tmpdir.is_symlink()
    assert target.is_dir()
    assert stat.S_IMODE(tmpdir.stat().st_mode) == 0o700
    for base in (tmp_path / ".omp-xdg" / "data", tmp_path / ".omp-xdg" / "state", tmp_path / ".omp-xdg" / "cache"):
        assert base.is_dir()
        assert (base / "omp").is_dir()
    assert (tmp_path / ".omp-xdg" / "cache" / "bun-install").is_dir()


def test_safe_directory_env_scopes_single_repo_path(tmp_path: Path) -> None:
    repo_dir = tmp_path / "repo"

    assert _safe_directory_env(repo_dir) == {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "safe.directory",
        "GIT_CONFIG_VALUE_0": str(repo_dir),
    }


def test_slot_subprocess_kwargs_run_as_slot_on_linux_root(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)

    assert _slot_subprocess_kwargs(2001) == {
        "user": 2001,
        "group": 2001,
        "extra_groups": [2000],
        "umask": 0o002,
    }


def test_chown_workspace_normalizes_to_root_when_slots_disabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[list[str], bool | None]] = []

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append((cmd, kwargs.get("check") if isinstance(kwargs.get("check"), bool) else None))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.os.getegid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.subprocess.run", fake_run)

    _chown_workspace(tmp_path, None)

    assert calls == [
        (["chown", "-R", "0:0", str(tmp_path)], True),
        (["chmod", "-R", "u=rwX,g=rwX,o=", str(tmp_path)], True),
    ]


def test_prepare_slot_runtime_env_returns_workspace_private_paths_without_chown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    chowns: list[tuple[Path, int, int]] = []
    calls: list[list[str]] = []

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.os.chown", lambda path, uid, gid: chowns.append((Path(path), uid, gid)))
    monkeypatch.setattr("robomp.sandbox.subprocess.run", lambda cmd, **_kwargs: calls.append(cmd))

    ws = _workspace(tmp_path)
    bun_cache = ws.root / ".omp-xdg" / "cache" / "bun-install"

    env = _prepare_slot_runtime_env(ws, 2001)

    assert env["TMPDIR"] == str(ws.root / ".omp-tmp")
    assert env["XDG_CACHE_HOME"] == str(ws.root / ".omp-xdg" / "cache")
    assert env["BUN_INSTALL_CACHE_DIR"] == str(bun_cache)
    for base in (ws.root / ".omp-xdg" / "data", ws.root / ".omp-xdg" / "state", ws.root / ".omp-xdg" / "cache"):
        assert base.is_dir()
        assert (base / "omp").is_dir()
    assert bun_cache.is_dir()
    assert chowns == []
    assert calls == []


def test_share_git_metadata_keeps_pool_writable_for_retry_slot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo_dir = tmp_path / "workspaces" / "octo__widget__43" / "repo"
    repo_dir.mkdir(parents=True)
    common_dir = tmp_path / "workspaces" / "_pool" / "octo__widget" / ".git"
    git_dir = common_dir / "worktrees" / "repo"
    git_dir.mkdir(parents=True)
    (repo_dir / ".git").write_text(f"gitdir: {git_dir}\n", encoding="utf-8")
    (git_dir / "commondir").write_text("../..\n", encoding="utf-8")

    object_dir = common_dir / "objects" / "ab"
    object_dir.mkdir(parents=True)
    object_file = object_dir / "object"
    object_file.write_text("object\n", encoding="utf-8")
    object_file.chmod(0o600)

    ref_dir = common_dir / "refs" / "heads"
    ref_dir.mkdir(parents=True)
    ref_file = ref_dir / "farm"
    ref_file.write_text("sha\n", encoding="utf-8")
    ref_file.chmod(0o600)

    log_dir = common_dir / "logs" / "refs" / "heads"
    log_dir.mkdir(parents=True)
    log_file = log_dir / "farm"
    log_file.write_text("sha sha bot <bot@example.invalid> commit\n", encoding="utf-8")
    log_file.chmod(0o600)

    index_file = git_dir / "index"
    index_file.write_text("index\n", encoding="utf-8")
    index_file.chmod(0o600)

    chowns: list[tuple[Path, int, int]] = []
    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.os.chown", lambda path, uid, gid: chowns.append((Path(path), uid, gid)))

    _share_git_metadata_with_slots(repo_dir, 2002)

    assert object_dir.stat().st_mode & stat.S_IWGRP
    assert object_dir.stat().st_mode & stat.S_ISGID
    assert object_file.stat().st_mode & stat.S_IRGRP
    assert not object_file.stat().st_mode & stat.S_IWGRP
    assert ref_file.stat().st_mode & stat.S_IWGRP
    assert log_file.stat().st_mode & stat.S_IWGRP
    assert index_file.stat().st_mode & stat.S_IWGRP
    assert (git_dir, -1, 2000) in chowns


def test_ensure_workspace_refreshes_permissions_for_retry_slot_and_session(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    chowns: list[tuple[Path, int | None]] = []
    shared: list[tuple[Path, int | None]] = []
    real_chown = _chown_workspace
    real_share = _share_git_metadata_with_slots

    def record_chown(root: Path, slot_uid: int | None) -> None:
        chowns.append((root, slot_uid))
        # Delegate so subsequent slot-identity git ops can stat the tree.
        real_chown(root, slot_uid)

    def record_share(repo_dir: Path, slot_uid: int | None) -> None:
        shared.append((repo_dir, slot_uid))
        real_share(repo_dir, slot_uid)

    monkeypatch.setattr("robomp.sandbox._chown_workspace", record_chown)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", record_share)

    mgr = SandboxManager(tmp_path / "workspaces")
    ws1 = mgr.ensure_workspace(
        repo="octo/widget",
        number=44,
        title="retry me",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=2001,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    transcript = ws1.session_dir / "turn.jsonl"
    transcript.write_text("{}\n", encoding="utf-8")
    ws2 = mgr.ensure_workspace(
        repo="octo/widget",
        number=44,
        title="retry me",
        clone_url=str(upstream_repo),
        default_branch="main",
        existing_branch=ws1.branch,
        slot_uid=2002,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert ws2.repo_dir == ws1.repo_dir
    assert ws2.session_dir == ws1.session_dir
    assert transcript.is_file()
    assert ws2.branch == ws1.branch
    assert shared == [
        (ws1.repo_dir, 2001),
        (ws1.repo_dir, 2001),
        (ws1.repo_dir, 2002),
        (ws1.repo_dir, 2002),
    ]
    assert chowns == [(ws1.root, 2001), (ws1.root, 2002)]


def test_ensure_workspace_preserves_checked_out_branch_on_replay(tmp_path: Path, upstream_repo: Path) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws1 = mgr.ensure_workspace(
        repo="octo/widget",
        number=45,
        title="retry me",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=None,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    renamed = "farm/abc12345/renamed"
    _git(["-C", str(ws1.repo_dir), "branch", "-m", ws1.branch, renamed], cwd=ws1.repo_dir.parent)

    ws2 = mgr.ensure_workspace(
        repo="octo/widget",
        number=45,
        title="retry me",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=None,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert ws2.branch == renamed


def test_ensure_workspace_runs_existing_worktree_git_as_slot_after_chown(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws1 = mgr.ensure_workspace(
        repo="octo/widget",
        number=47,
        title="retry me",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=None,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    events: list[tuple[str, int | None]] = []
    git_calls: list[tuple[list[str], dict[str, object]]] = []

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        git_calls.append((cmd, kwargs))
        if cmd[:3] == ["git", "remote", "get-url"]:
            return subprocess.CompletedProcess(cmd, 0, f"{upstream_repo}\n", "")
        if cmd[:4] == ["git", "symbolic-ref", "--quiet", "--short"]:
            user = kwargs.get("user")
            events.append(("symbolic-ref", user if isinstance(user, int) else None))
            return subprocess.CompletedProcess(cmd, 0, f"{ws1.branch}\n", "")
        if cmd[:2] == ["git", "config"]:
            user = kwargs.get("user")
            events.append(("config", user if isinstance(user, int) else None))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    def record_chown(_ws_root: Path, slot_uid: int | None) -> None:
        events.append(("chown", slot_uid))

    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.subprocess.run", fake_run)
    monkeypatch.setattr("robomp.sandbox._chown_workspace", record_chown)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", lambda _repo_dir, _slot_uid: None)

    ws2 = mgr.ensure_workspace(
        repo="octo/widget",
        number=47,
        title="retry me",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=2002,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert ws2.branch == ws1.branch
    assert events[0] == ("chown", 2002)
    assert ("symbolic-ref", 2002) in events
    assert events.index(("chown", 2002)) < events.index(("symbolic-ref", 2002))
    assert events.count(("config", 2002)) == 2
    worktree_git = [kwargs for cmd, kwargs in git_calls if cmd[:2] in (["git", "symbolic-ref"], ["git", "config"])]
    assert worktree_git
    assert all(kwargs["user"] == 2002 and kwargs["group"] == 2002 for kwargs in worktree_git)


def test_ensure_workspace_invokes_slot_chown(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[Path, int | None]] = []
    real_chown = _chown_workspace

    def record_chown(ws_root: Path, slot_uid: int | None) -> None:
        calls.append((ws_root, slot_uid))
        # Delegate to the real chown so the subsequent `git config` as the
        # slot can stat the tree. On macOS dev (uid != 0) the real chown is
        # itself a no-op; on Linux+root in CI it hands the tree to the slot.
        real_chown(ws_root, slot_uid)

    monkeypatch.setattr("robomp.sandbox._chown_workspace", record_chown)
    mgr = SandboxManager(tmp_path / "workspaces")

    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=43,
        title="something is wrong",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=2001,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert calls == [(ws.root, 2001)]


def test_ensure_workspace_provisions_and_slot_owns_runtime_dirs(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    owned: dict[Path, tuple[int, int]] = {}
    runtime_paths: list[Path] = []
    real_chown = _chown_workspace

    def record_chown(ws_root: Path, slot_uid: int | None) -> None:
        assert slot_uid is not None
        paths = [
            ws_root / ".omp-tmp",
            ws_root / ".omp-xdg" / "data",
            ws_root / ".omp-xdg" / "data" / "omp",
            ws_root / ".omp-xdg" / "state",
            ws_root / ".omp-xdg" / "state" / "omp",
            ws_root / ".omp-xdg" / "cache",
            ws_root / ".omp-xdg" / "cache" / "omp",
            ws_root / ".omp-xdg" / "cache" / "bun-install",
        ]
        runtime_paths.extend(paths)
        for path in paths:
            assert path.is_dir()
            owned[path] = (slot_uid, slot_uid)
        # Same rationale as test_ensure_workspace_invokes_slot_chown: hand
        # the tree to the slot so the subsequent `git config` works under
        # real slot permissions in CI.
        real_chown(ws_root, slot_uid)

    monkeypatch.setattr("robomp.sandbox._chown_workspace", record_chown)
    mgr = SandboxManager(tmp_path / "workspaces")

    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=46,
        title="runtime perms",
        clone_url=str(upstream_repo),
        default_branch="main",
        slot_uid=2001,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert runtime_paths
    assert set(runtime_paths) == {
        ws.root / ".omp-tmp",
        ws.root / ".omp-xdg" / "data",
        ws.root / ".omp-xdg" / "data" / "omp",
        ws.root / ".omp-xdg" / "state",
        ws.root / ".omp-xdg" / "state" / "omp",
        ws.root / ".omp-xdg" / "cache",
        ws.root / ".omp-xdg" / "cache" / "omp",
        ws.root / ".omp-xdg" / "cache" / "bun-install",
    }
    assert set(owned.values()) == {(2001, 2001)}


def test_ensure_workspace_is_idempotent(tmp_path: Path, upstream_repo: Path) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws1 = mgr.ensure_workspace(
        repo="octo/widget",
        number=5,
        title="t",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    ws2 = mgr.ensure_workspace(
        repo="octo/widget",
        number=5,
        title="t",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    assert ws1.repo_dir == ws2.repo_dir
    assert ws1.branch == ws2.branch


def test_ensure_workspace_existing_branch_starts_from_remote_head(tmp_path: Path, upstream_repo: Path) -> None:
    branch = "farm/abc12345/existing-pr"
    seed = tmp_path / "remote-branch-seed"
    _git(["clone", str(upstream_repo), str(seed)], cwd=tmp_path)
    _git(["-C", str(seed), "checkout", "-b", branch], cwd=tmp_path)
    (seed / "README.md").write_text("from pr branch\n", encoding="utf-8")
    _git(["-C", str(seed), "add", "README.md"], cwd=tmp_path)
    subprocess.run(
        ["git", "commit", "-m", "pr branch"],
        cwd=str(seed),
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        },
    )
    _git(["-C", str(seed), "push", "origin", branch], cwd=tmp_path)

    mgr = SandboxManager(tmp_path / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=77,
        title="follow up",
        clone_url=str(upstream_repo),
        default_branch="main",
        existing_branch=branch,
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )

    assert ws.branch == branch
    assert (ws.repo_dir / "README.md").read_text(encoding="utf-8") == "from pr branch\n"
    # As `main`'s `git worktree add -b <branch> <dir> origin/<branch>` set it.
    assert _upstream(ws.repo_dir) == f"origin/{branch}"


def test_remove_workspace(tmp_path: Path, upstream_repo: Path) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=12,
        title="t",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    assert ws.repo_dir.exists()
    mgr.remove_workspace(repo="octo/widget", number=12)
    assert not ws.repo_dir.exists()
    assert not ws.root.exists()


def test_remove_workspace_unregisters_after_failed_worktree_remove(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = SandboxManager(tmp_path)
    # Create a real repo_dir on disk so `repo_dir.exists()` is True on entry.
    ws_root = mgr.workspace_root("o/r", 7)
    repo_dir = ws_root / "repo"
    repo_dir.mkdir(parents=True, exist_ok=True)
    pool = mgr.pool_path("o/r")
    pool.mkdir(parents=True, exist_ok=True)
    (pool / ".git").mkdir(exist_ok=True)  # mark as a real git pool for the cleanup gate
    unregister = ["git", "worktree", "remove", "--force", "--force", str(repo_dir)]

    calls: list[tuple[list[str], object]] = []

    def fake_safe_run(cmd, **k):
        calls.append((list(cmd), k.get("cwd")))
        # The `worktree remove` "times out" (124) and does NOT delete repo_dir,
        # so the code must fall back to rmtree + dropping the registration (0).
        if cmd[:3] == ["git", "worktree", "remove"] and cmd != unregister:
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="o/r", number=7)

    cmds = [c for c, _ in calls]
    # The dangling registration must have been dropped, in the correct pool.
    assert unregister in cmds, "remove_workspace did not drop the pool's registration after a failed worktree remove"
    unregister_idx = cmds.index(unregister)
    assert calls[unregister_idx][1] == pool, "the registration was not dropped in the repo's pool dir"
    # And the remove was attempted first (ordering: remove before dropping it).
    remove_idx = next(i for i, (c, _) in enumerate(calls) if c[:3] == ["git", "worktree", "remove"])
    assert remove_idx < unregister_idx
    # The real checkout dir was cleaned up.
    assert not repo_dir.exists()


def test_remove_workspace_unregisters_when_failed_remove_already_deleted_checkout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The reviewer's case: `git worktree remove` deletes the checkout dir but is
    # killed (124) before clearing the pool's worktree registration. `repo_dir`
    # is gone by the time we check, so a guard on `repo_dir.exists()` would skip
    # dropping it and leave dangling metadata; guarding on the return code must not.
    mgr = SandboxManager(tmp_path)
    ws_root = mgr.workspace_root("o/r", 9)
    repo_dir = ws_root / "repo"
    repo_dir.mkdir(parents=True, exist_ok=True)
    pool = mgr.pool_path("o/r")
    pool.mkdir(parents=True, exist_ok=True)
    (pool / ".git").mkdir(exist_ok=True)  # mark as a real git pool for the cleanup gate
    unregister = ["git", "worktree", "remove", "--force", "--force", str(repo_dir)]

    calls: list[tuple[list[str], object]] = []

    def fake_safe_run(cmd, **k):
        calls.append((list(cmd), k.get("cwd")))
        if cmd[:3] == ["git", "worktree", "remove"] and cmd != unregister:
            # Simulate git deleting the checkout, then dying before it could
            # unregister the worktree from the pool.
            repo_dir.rmdir()
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="o/r", number=9)

    cmds = [c for c, _ in calls]
    assert unregister in cmds, "the registration was kept after a failed remove that had already deleted the checkout"
    assert calls[cmds.index(unregister)][1] == pool, "the registration was not dropped in the repo's pool dir"


def test_redact_credentials_strips_userinfo() -> None:
    from robomp.sandbox import redact_credentials

    assert (
        redact_credentials("Cloning into 'x' from https://bot:ghp_secret@github.com/o/r.git failed")
        == "Cloning into 'x' from https://***@github.com/o/r.git failed"
    )
    # Multiple URLs in one string.
    assert (
        redact_credentials("a https://x:y@example.com b https://q:z@example.org c")
        == "a https://***@example.com b https://***@example.org c"
    )
    # No-op on strings without credentials.
    assert redact_credentials("plain message") == "plain message"
    assert redact_credentials(None) == ""


def test_git_command_error_redacts_url_in_args_and_stderr(tmp_path: Path) -> None:
    """An ENOENT-style git failure on a credentialed clone URL must not echo the token."""
    import pytest as _pytest

    from robomp.sandbox import _run

    cred_url = "https://bot:ghp_abc123secret@example.invalid/o/r.git"
    with _pytest.raises(Exception) as exc:
        _run(["git", "clone", cred_url, str(tmp_path / "out")])
    text = str(exc.value)
    assert "ghp_abc123secret" not in text
    assert "bot" not in text or "https://bot:" not in text
    assert "***" in text or "example.invalid" in text


def test_ensure_workspace_rewrites_credentialed_origin(tmp_path: Path, upstream_repo: Path) -> None:
    """A pool clone created by an older deploy with `https://user:pass@…` in
    `.git/config` must have its `origin` URL rewritten to the credential-free
    URL before the next fetch — credentials NEVER persist on disk."""
    mgr = SandboxManager(tmp_path / "workspaces")
    # Pre-seed the pool by hand, simulating an older deploy: clone, then
    # rewrite `origin` to a credentialed URL pointing at the same local bare.
    pool = mgr.pool_path("octo/widget")
    pool.parent.mkdir(parents=True, exist_ok=True)
    _git(["clone", "--filter=blob:none", str(upstream_repo), str(pool)], cwd=tmp_path)
    credentialed = "https://bot:ghp_seekrit@example.invalid/octo/widget.git"
    _git(["-C", str(pool), "remote", "set-url", "origin", credentialed], cwd=tmp_path)
    config = (pool / ".git" / "config").read_text()
    assert "ghp_seekrit" in config  # sanity: precondition

    # Now resolve through ensure_workspace using the clean URL we now own.
    # The fetch step itself will fail against the bogus example.invalid host,
    # so route through a clean local URL by setting it as the canonical
    # clone_url; the remote MUST be rewritten BEFORE fetch.
    mgr.ensure_workspace(
        repo="octo/widget",
        number=7,
        title="t",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    config_after = (pool / ".git" / "config").read_text()
    assert "ghp_seekrit" not in config_after, config_after
    assert "bot:" not in config_after, config_after
    # Origin now points at the clean URL.
    url = subprocess.run(
        ["git", "-C", str(pool), "remote", "get-url", "origin"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert url == str(upstream_repo)


def test_push_force_with_lease_succeeds_after_local_amend(tmp_path: Path, upstream_repo: Path) -> None:
    """An agent amending an already-pushed commit (e.g. `--reset-author`) must
    still be able to push: `--force-with-lease` allows the local rewrite as
    long as origin still matches what we last fetched."""
    from robomp.git_ops import push as git_push

    # Clone, make a commit, push, then amend and push again.
    work = tmp_path / "work"
    _git(["clone", str(upstream_repo), str(work)], cwd=tmp_path)
    _git(["-C", str(work), "config", "user.email", "t@t"], cwd=tmp_path)
    _git(["-C", str(work), "config", "user.name", "t"], cwd=tmp_path)
    _git(["-C", str(work), "checkout", "-b", "farm/abc/topic"], cwd=tmp_path)
    (work / "x.txt").write_text("a\n")
    _git(["-C", str(work), "add", "x.txt"], cwd=tmp_path)
    _git(["-C", str(work), "commit", "-m", "initial"], cwd=tmp_path)
    git_push(work, branch="farm/abc/topic", expected_head=None, token=None)

    # Amend (rewrites the SHA at origin/farm/abc/topic).
    (work / "x.txt").write_text("a-amended\n")
    _git(["-C", str(work), "add", "x.txt"], cwd=tmp_path)
    _git(["-C", str(work), "commit", "--amend", "--no-edit"], cwd=tmp_path)
    amended = subprocess.run(
        ["git", "-C", str(work), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    result = git_push(work, branch="farm/abc/topic", expected_head=None, token=None)
    assert result.head == amended

    # Origin's branch ref now matches the amended SHA.
    on_origin = subprocess.run(
        ["git", "-C", str(upstream_repo), "rev-parse", "refs/heads/farm/abc/topic"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert on_origin == amended


def test_push_force_with_lease_refuses_when_origin_moved(tmp_path: Path, upstream_repo: Path) -> None:
    """If origin's branch ref has been moved by some other writer between our
    last fetch and this push, the lease MUST refuse — even though we're
    force-pushing."""
    from robomp.git_ops import GitCommandError
    from robomp.git_ops import push as git_push

    work = tmp_path / "work"
    _git(["clone", str(upstream_repo), str(work)], cwd=tmp_path)
    _git(["-C", str(work), "config", "user.email", "t@t"], cwd=tmp_path)
    _git(["-C", str(work), "config", "user.name", "t"], cwd=tmp_path)
    _git(["-C", str(work), "checkout", "-b", "farm/abc/topic"], cwd=tmp_path)
    (work / "x.txt").write_text("a\n")
    _git(["-C", str(work), "add", "x.txt"], cwd=tmp_path)
    _git(["-C", str(work), "commit", "-m", "initial"], cwd=tmp_path)
    git_push(work, branch="farm/abc/topic", expected_head=None, token=None)

    # A "sneaky" second writer publishes a different SHA to the same ref on
    # origin — pushed from an independent worktree, NOT seen by `work`'s
    # remote-tracking ref.
    intruder = tmp_path / "intruder"
    _git(["clone", str(upstream_repo), str(intruder)], cwd=tmp_path)
    _git(["-C", str(intruder), "config", "user.email", "i@i"], cwd=tmp_path)
    _git(["-C", str(intruder), "config", "user.name", "i"], cwd=tmp_path)
    _git(["-C", str(intruder), "checkout", "-b", "farm/abc/topic", "origin/farm/abc/topic"], cwd=tmp_path)
    (intruder / "x.txt").write_text("from-intruder\n")
    _git(["-C", str(intruder), "add", "x.txt"], cwd=tmp_path)
    _git(["-C", str(intruder), "commit", "--amend", "--no-edit"], cwd=tmp_path)
    _git(["-C", str(intruder), "push", "--force", "origin", "farm/abc/topic"], cwd=tmp_path)

    # Now `work` tries to push another amended commit. The lease pins the
    # expected origin SHA to whatever `work`'s remote-tracking ref still
    # records — which is now stale — so origin's actual SHA differs and the
    # push must be refused.
    (work / "x.txt").write_text("from-us\n")
    _git(["-C", str(work), "add", "x.txt"], cwd=tmp_path)
    _git(["-C", str(work), "commit", "--amend", "--no-edit"], cwd=tmp_path)
    with pytest.raises(GitCommandError) as exc:
        git_push(work, branch="farm/abc/topic", expected_head=None, token=None)
    assert (
        "stale info" in (exc.value.stderr + exc.value.stdout).lower()
        or "rejected" in (exc.value.stderr + exc.value.stdout).lower()
    )


def test_run_git_injects_safe_directory_and_subprocess_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from robomp.git_ops import _run_git

    captured: dict[str, object] = {}

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        captured["cmd"] = cmd
        captured.update(kwargs)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.git_ops.subprocess.run", fake_run)

    _run_git(
        ["status"],
        cwd=tmp_path,
        token=None,
        safe_directory=Path("/x"),
        user=2001,
        group=2001,
        extra_groups=[2000],
        umask=0o002,
    )

    env = captured["env"]
    assert isinstance(env, dict)
    assert env["GIT_CONFIG_COUNT"] == "1"
    assert env["GIT_CONFIG_KEY_0"] == "safe.directory"
    assert env["GIT_CONFIG_VALUE_0"] == "/x"
    cmd = captured["cmd"]
    assert isinstance(cmd, list)
    assert "protocol.ext.allow=never" in cmd
    assert captured["user"] == 2001
    assert captured["group"] == 2001
    assert captured["extra_groups"] == [2000]
    assert captured["umask"] == 0o002


def test_run_git_scopes_token_and_scrubs_parent_auth_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from robomp.git_ops import AUTH_ENV_VAR, _run_git

    captured: dict[str, object] = {}

    def fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        captured["cmd"] = cmd
        captured.update(kwargs)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setenv("GITHUB_TOKEN", "parent-token")
    monkeypatch.setenv(AUTH_ENV_VAR, "parent-auth")
    monkeypatch.setattr("robomp.git_ops.subprocess.run", fake_run)
    auth_url = "https://github.com/octo/widget.git"

    _run_git(["ls-remote", auth_url], cwd=tmp_path, token="scoped-token", auth_url=auth_url)

    env = captured["env"]
    cmd = captured["cmd"]
    assert isinstance(env, dict)
    assert isinstance(cmd, list)
    assert env[AUTH_ENV_VAR].startswith("Authorization: Basic ")
    assert env[AUTH_ENV_VAR] != "parent-auth"
    assert "GITHUB_TOKEN" not in env
    assert env["GIT_ALLOW_PROTOCOL"] == "https"
    assert env["GIT_CONFIG_NOSYSTEM"] == "1"
    assert "--config-env" in cmd
    assert f"http.{auth_url}.extraHeader={AUTH_ENV_VAR}" in cmd
    assert "protocol.allow=never" in cmd
    assert "protocol.https.allow=always" in cmd
    assert "protocol.ext.allow=never" in cmd
    assert "core.hooksPath=/dev/null" in cmd
    assert "http.proxy=" in cmd
    assert "http.sslVerify=true" in cmd
    assert f"http.{auth_url}.proxy=" in cmd
    assert f"http.{auth_url}.sslVerify=true" in cmd
    assert f"http.{auth_url}.extraHeader=" in cmd


def test_run_git_kills_hung_child(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A `git` invocation that hangs past the timeout must be killed and
    raised as `GitCommandError(124)` rather than pinning the calling
    thread. The proxy already bounds the async caller via
    `asyncio.wait_for`, but the OS process only goes away because of this
    timeout."""
    from robomp.git_ops import GitCommandError, _run_git

    sleep = shutil.which("sleep")
    assert sleep is not None

    fakebin = tmp_path / "bin"
    fakebin.mkdir()
    fake_git = fakebin / "git"
    # Use `exec` with an absolute path so the kill from `subprocess.run`'s
    # timeout actually terminates the wait — `sh` with a non-exec `sleep`
    # would keep the parent alive on SIGTERM, and the shim must not depend on
    # PATH (we point PATH at fakebin so `git` itself resolves to our shim).
    fake_git.write_text(f"#!/bin/sh\nexec {shlex.quote(sleep)} 30\n")
    fake_git.chmod(0o755)
    monkeypatch.setenv("PATH", str(fakebin))

    with pytest.raises(GitCommandError) as exc:
        _run_git(["status"], cwd=tmp_path, token=None, timeout=0.5)
    assert exc.value.returncode == 124
    assert "timed out" in exc.value.stderr.lower()


# ---------------------------------------------------------------------------
# Partial-clone blob backfill (oh-my-pi#1818)
# ---------------------------------------------------------------------------


def _partial_clone_upstream(tmp_path: Path) -> Path:
    """Bare upstream that advertises ``uploadpack.allowFilter`` so partial
    clones over ``file://`` actually skip blobs (local-protocol clones
    otherwise ignore ``--filter``)."""
    repo = tmp_path / "partial-upstream.git"
    repo.mkdir()
    _git(["init", "--initial-branch=main", "--bare", str(repo)], cwd=tmp_path)
    _git(["-C", str(repo), "config", "uploadpack.allowFilter", "true"], cwd=tmp_path)
    _git(["-C", str(repo), "config", "uploadpack.allowAnySHA1InWant", "true"], cwd=tmp_path)
    seed = tmp_path / "partial-seed"
    seed.mkdir()
    _git(["init", "--initial-branch=main", str(seed)], cwd=tmp_path)
    (seed / "README.md").write_text("hello\n", encoding="utf-8")
    _git(["-C", str(seed), "add", "."], cwd=tmp_path)
    subprocess.run(
        ["git", "-C", str(seed), "commit", "-m", "init"],
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        },
    )
    _git(["-C", str(seed), "remote", "add", "origin", str(repo)], cwd=tmp_path)
    _git(["-C", str(seed), "push", "origin", "main"], cwd=tmp_path)
    return repo


def _commit_new_blob_upstream(upstream: Path, tmp_path: Path, *, path: str, content: str, ref: str = "main") -> str:
    """Add a fresh blob upstream and return the new commit SHA."""
    contrib = Path(tempfile.mkdtemp(dir=tmp_path, prefix=f"contrib-{path.replace('/', '_')}-"))
    _git(["clone", f"file://{upstream}", str(contrib)], cwd=tmp_path)
    (contrib / path).write_text(content, encoding="utf-8")
    _git(["-C", str(contrib), "add", path], cwd=tmp_path)
    subprocess.run(
        ["git", "-C", str(contrib), "commit", "-m", f"add {path}"],
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
        },
    )
    sha = subprocess.run(
        ["git", "-C", str(contrib), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    _git(["-C", str(contrib), "push", "origin", f"HEAD:{ref}"], cwd=tmp_path)
    return sha


def _missing_object_oids(repo: Path, rev: str, *, history: bool = False) -> list[str]:
    """OIDs of promisor-deferred objects in ``rev``'s tree (or its whole history)."""
    depth = [] if history else ["-n1"]
    proc = subprocess.run(
        ["git", "-C", str(repo), "rev-list", "--objects", "--missing=print", *depth, rev],
        check=True,
        capture_output=True,
        text=True,
    )
    return [line[1:].split()[0] for line in proc.stdout.splitlines() if line.startswith("?")]


def test_fetch_ref_backfills_missing_blobs_into_partial_clone(tmp_path: Path) -> None:
    """Regression for oh-my-pi#1818: ``fetch_ref`` is called immediately before
    ``git worktree add origin/<ref>``. On a ``--filter=blob:none`` pool whose
    periodic ``fetch --prune`` inherited that filter, the ref's blobs are
    absent and the worktree-add triggers a promisor lazy fetch that — under
    proxy transport — has no PAT and dies. ``fetch_ref`` MUST materialize
    every reachable blob so the checkout never hits the lazy path."""
    upstream = _partial_clone_upstream(tmp_path)
    pool = tmp_path / "workspaces" / "_pool" / "octo__widget"  # where robomp keeps its pools
    _git(
        [
            "clone",
            "--filter=blob:none",
            "--no-tags",
            "--branch",
            "main",
            f"file://{upstream}",
            str(pool),
        ],
        cwd=tmp_path,
    )

    # Two new upstream commits → fresh blobs not yet pulled into the pool; the
    # first one's blob is history only (the tip replaces it).
    _commit_new_blob_upstream(upstream, tmp_path, path="payload.txt", content="v1 contents here\n")
    _commit_new_blob_upstream(upstream, tmp_path, path="payload.txt", content="v2 contents here\n")
    v1_blob = subprocess.run(
        ["git", "hash-object", "--stdin"], input="v1 contents here\n", check=True, capture_output=True, text=True
    ).stdout.strip()

    # Pool refresh mirrors `SandboxManager.ensure_clone` → inherits filter.
    git_fetch_prune(pool, token=None)
    missing_before = _missing_object_oids(pool, "origin/main")
    assert missing_before, (
        "test precondition broken: partial-clone fetch should leave at least one blob promisor-deferred"
    )

    # Pool config must show the partial-clone state we're recovering from.
    cfg_before = (pool / ".git" / "config").read_text(encoding="utf-8")
    assert "partialclonefilter = blob:none" in cfg_before
    assert "promisor = true" in cfg_before

    # The fix: fetch_ref backfills the tip tree's blobs in a single call…
    git_fetch_ref(pool, "main", token=None)

    missing_after = _missing_object_oids(pool, "origin/main")
    assert missing_after == [], f"fetch_ref left missing objects: {missing_after}"
    # …and only those: re-downloading history (the old `--refetch`) cost a
    # full pack of the repo and minutes of index-pack CPU on every task.
    assert v1_blob in _missing_object_oids(pool, "origin/main", history=True)

    # And the partial-clone config is intact — `fetch_prune` stays cheap on
    # the next pool refresh; only the explicit pre-checkout fetch eagerly
    # fills blobs.
    cfg_after = (pool / ".git" / "config").read_text(encoding="utf-8")
    assert "partialclonefilter = blob:none" in cfg_after
    assert "promisor = true" in cfg_after

    # End-to-end: worktree add must succeed even if origin is unreachable —
    # the blobs are local now, no lazy fetch can fire.
    _git(["-C", str(pool), "remote", "set-url", "origin", "https://example.invalid/missing.git"], cwd=tmp_path)
    ws_dir = tmp_path / "ws"
    subprocess.run(
        ["git", "-C", str(pool), "worktree", "add", "-b", "verify-1818", str(ws_dir), "origin/main"],
        check=True,
        capture_output=True,
        text=True,
        env=os.environ | {"GIT_TERMINAL_PROMPT": "0"},
    )
    assert (ws_dir / "payload.txt").read_text(encoding="utf-8") == "v2 contents here\n"


def test_fetch_pr_head_backfills_missing_blobs_into_partial_clone(tmp_path: Path) -> None:
    """Same regression as ``test_fetch_ref_backfills…`` but on the PR-review
    path: ``fetch_pr_head`` precedes ``git worktree add --detach FETCH_HEAD``
    and so MUST eagerly fetch blobs reachable from the PR head."""
    upstream = _partial_clone_upstream(tmp_path)
    pool = tmp_path / "workspaces" / "_pool" / "octo__widget"  # where robomp keeps its pools
    _git(
        [
            "clone",
            "--filter=blob:none",
            "--no-tags",
            "--branch",
            "main",
            f"file://{upstream}",
            str(pool),
        ],
        cwd=tmp_path,
    )

    # Publish a PR head with a fresh blob.
    pr_sha = _commit_new_blob_upstream(
        upstream, tmp_path, path="pr.txt", content="pr blob payload\n", ref="refs/pull/7/head"
    )

    git_fetch_pr_head(pool, 7, token=None)
    missing_after = _missing_object_oids(pool, pr_sha)
    assert missing_after == [], f"fetch_pr_head left missing objects: {missing_after}"

    # End-to-end: a detached worktree add against the freshly-fetched PR head
    # succeeds without lazy-fetching against (now-broken) origin.
    _git(["-C", str(pool), "remote", "set-url", "origin", "https://example.invalid/missing.git"], cwd=tmp_path)
    ws_dir = tmp_path / "pr-ws"
    subprocess.run(
        ["git", "-C", str(pool), "worktree", "add", "--detach", str(ws_dir), "FETCH_HEAD"],
        check=True,
        capture_output=True,
        text=True,
        env=os.environ | {"GIT_TERMINAL_PROMPT": "0"},
    )
    assert (ws_dir / "pr.txt").read_text(encoding="utf-8") == "pr blob payload\n"


# ---------------------------------------------------------------------------
# NativesCache integration into ensure_workspace
# ---------------------------------------------------------------------------


def _seed_native_dir(repo_dir: Path) -> Path:
    native_dir = repo_dir / "packages" / "natives" / "native"
    native_dir.mkdir(parents=True, exist_ok=True)
    return native_dir


def test_ensure_workspace_without_cache_leaves_native_dir_untouched(tmp_path: Path, upstream_repo: Path) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=10,
        title="no cache",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    assert mgr.natives_cache is None
    # No `packages/natives/native/` was tracked in the upstream, and no cache
    # is configured → the directory wasn't created by populate.
    assert not (ws.repo_dir / "packages" / "natives" / "native").exists()


def test_ensure_workspace_populates_from_natives_cache(tmp_path: Path, upstream_repo: Path) -> None:
    from robomp.natives_cache import NativesCache, compute_key, target_triple

    cache = NativesCache(tmp_path / "natives-cache")
    mgr = SandboxManager(tmp_path / "workspaces", natives_cache=cache)

    # First workspace: stage built artifacts, capture under the workspace's key.
    ws1 = mgr.ensure_workspace(
        repo="octo/widget",
        number=11,
        title="producer",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    native_dir1 = _seed_native_dir(ws1.repo_dir)
    # Mirror the napi build output set. The filename must match the live
    # `target_triple()` value or the populate path won't recognize it.
    triple = target_triple()
    (native_dir1 / f"pi_natives.{triple}.node").write_bytes(b"ELFx")
    (native_dir1 / "index.d.ts").write_text("export const X: number;\n")
    (native_dir1 / "index.js").write_text("export const X = 1;\n")
    (native_dir1 / "embedded-addon.js").write_text("export const embeddedAddon = null;\n")
    key = compute_key(ws1.repo_dir)  # default target = target_triple()
    assert cache.capture("octo/widget", key, native_dir1) is not None

    # Second workspace on the same source HEAD: ensure_workspace auto-populates.
    # We force the same key by pinning TARGET_VARIANT (only relevant on x64;
    # harmless on arm64) — actually compute_key uses target_triple() at call
    # time. To make the test platform-independent, override populate to use
    # the same key explicitly.
    ws2 = mgr.ensure_workspace(
        repo="octo/widget",
        number=12,
        title="consumer",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    native_dir2 = ws2.repo_dir / "packages" / "natives" / "native"
    # The auto-populate path used the real target_triple() — which matches
    # the host that just captured. So the same key applies and files appear.
    assert native_dir2.is_dir(), "populate should have created native/ on hit"
    node_name = f"pi_natives.{triple}.node"
    assert (native_dir2 / node_name).read_bytes() == b"ELFx"
    cached_node = cache.entry_dir("octo/widget", key) / node_name
    ws2_node = native_dir2 / node_name
    ws2_node.write_bytes(b"workspace rewrite")
    assert cached_node.read_bytes() == b"ELFx"


def test_ensure_workspace_cache_miss_is_silent_noop(tmp_path: Path, upstream_repo: Path) -> None:
    from robomp.natives_cache import NativesCache

    cache = NativesCache(tmp_path / "empty-cache")
    mgr = SandboxManager(tmp_path / "workspaces", natives_cache=cache)
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=13,
        title="miss",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    # Cache is empty so the workspace ends up identical to the no-cache case.
    assert ws.repo_dir.is_dir()
    assert not (ws.repo_dir / "packages" / "natives" / "native").exists()


def test_repo_lock_is_per_repo_identity(tmp_path: Path) -> None:
    mgr = SandboxManager(tmp_path)
    assert mgr._repo_lock("o/r") is mgr._repo_lock("o/r")
    assert mgr._repo_lock("o/r") is not mgr._repo_lock("o/r2")


def test_repo_lock_serializes_same_repo(tmp_path: Path) -> None:
    # Deterministic: while one thread holds the repo lock, a probe from a
    # DIFFERENT thread must fail to acquire the SAME repo's lock non-blockingly.
    mgr = SandboxManager(tmp_path)
    held = threading.Event()
    release = threading.Event()
    probe_result: dict[str, bool] = {}

    def holder() -> None:
        with mgr._repo_lock("o/r"):
            held.set()
            assert release.wait(2.0), "probe never completed"

    def probe() -> None:
        assert held.wait(2.0), "holder never acquired the lock"
        lock = mgr._repo_lock("o/r")
        got = lock.acquire(blocking=False)
        probe_result["acquired"] = got
        if got:
            lock.release()
        release.set()

    th = threading.Thread(target=holder)
    tp = threading.Thread(target=probe)
    th.start()
    tp.start()
    th.join(3.0)
    tp.join(3.0)
    # Same repo, held cross-thread -> non-blocking acquire MUST fail.
    assert probe_result.get("acquired") is False, (
        "same-repo lock was acquirable from another thread while held (did not serialize)"
    )


def test_repo_lock_allows_distinct_repos_to_overlap(tmp_path: Path) -> None:
    # Deterministic: holding one repo's lock must NOT block acquiring a
    # DIFFERENT repo's lock from another thread.
    mgr = SandboxManager(tmp_path)
    held = threading.Event()
    release = threading.Event()
    probe_result: dict[str, bool] = {}

    def holder() -> None:
        with mgr._repo_lock("o/a"):
            held.set()
            assert release.wait(2.0), "probe never completed"

    def probe() -> None:
        assert held.wait(2.0), "holder never acquired the lock"
        lock = mgr._repo_lock("o/b")
        got = lock.acquire(blocking=False)
        probe_result["acquired"] = got
        if got:
            lock.release()
        release.set()

    th = threading.Thread(target=holder)
    tp = threading.Thread(target=probe)
    th.start()
    tp.start()
    th.join(3.0)
    tp.join(3.0)
    # Distinct repos -> the other lock is free -> non-blocking acquire succeeds.
    assert probe_result.get("acquired") is True, (
        "distinct-repo lock was NOT acquirable while an unrelated repo's lock was held"
    )


def test_ensure_workspace_acquires_repo_lock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    mgr = SandboxManager(tmp_path)
    mgr.natives_cache = None
    real = threading.RLock()
    events: list[str | tuple[str, str]] = []

    class Rec:
        def __enter__(self) -> Rec:
            events.append("acquire")
            real.acquire()
            return self

        def __exit__(self, *a: object) -> bool:
            real.release()
            events.append("release")
            return False

    def fake_lock(repo: str) -> Rec:
        events.append(("lock", repo))
        return Rec()

    monkeypatch.setattr(mgr, "_repo_lock", fake_lock)
    mgr.transport = SimpleNamespace(
        clone_pool=lambda **k: None,
        fetch_pool=lambda **k: None,
        fetch_base_ref=lambda **k: None,
        fetch_pr_head=lambda **k: None,
    )  # type: ignore
    ok = subprocess.CompletedProcess(["x"], 0, "", "")
    monkeypatch.setattr("robomp.sandbox._run", lambda *a, **k: ok)
    monkeypatch.setattr("robomp.sandbox._safe_run", lambda *a, **k: ok)
    monkeypatch.setattr("robomp.sandbox._chown_workspace", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._provision_runtime_dirs", lambda *a, **k: None)

    ws = mgr.ensure_workspace(
        repo="o/r",
        number=1,
        title="t",
        clone_url="https://x/o/r.git",
        default_branch="main",
        author_name="n",
        author_email="e@e",
        slot_uid=None,
    )
    assert ("lock", "o/r") in events
    assert events.count("acquire") == 1
    assert events.count("release") == 1
    assert ws.repo_full_name == "o/r"


def test_remove_workspace_acquires_repo_lock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    mgr = SandboxManager(tmp_path)
    events: list[str | tuple[str, str]] = []
    real = threading.RLock()

    class Rec:
        def __enter__(self) -> Rec:
            events.append("acquire")
            real.acquire()
            return self

        def __exit__(self, *a: object) -> bool:
            real.release()
            events.append("release")
            return False

    monkeypatch.setattr(mgr, "_repo_lock", lambda repo: (events.append(("lock", repo)), Rec())[1])
    # ws_root does not exist -> remove_workspace just no-ops inside the lock
    mgr.remove_workspace(repo="o/r", number=99)
    assert ("lock", "o/r") in events
    assert events.count("acquire") == 1 and events.count("release") == 1


def test_safe_run_timeout_returns_124(monkeypatch: pytest.MonkeyPatch) -> None:
    import robomp.sandbox as s

    seen: dict[str, object] = {}

    def boom(*a: object, **k: object) -> subprocess.CompletedProcess:
        seen["timeout"] = k.get("timeout")
        cmd = a[0] if a else k.get("args", ["git"])
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=1)  # type: ignore

    monkeypatch.setattr("robomp.sandbox.subprocess.run", boom)
    r = s._safe_run(["git", "status"])
    assert r.returncode == 124
    assert seen["timeout"] == s._DEFAULT_SANDBOX_SUBPROCESS_TIMEOUT


def test_run_timeout_raises_git_command_error_124(monkeypatch: pytest.MonkeyPatch) -> None:
    import robomp.sandbox as s

    seen: dict[str, object] = {}

    def boom(*a: object, **k: object) -> subprocess.CompletedProcess:
        seen["timeout"] = k.get("timeout")
        cmd = a[0] if a else k.get("args", ["git"])
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=1)  # type: ignore

    monkeypatch.setattr("robomp.sandbox.subprocess.run", boom)
    with pytest.raises(s.GitCommandError) as exc:
        s._run(["git", "status"])
    assert exc.value.returncode == 124
    assert seen["timeout"] == s._DEFAULT_SANDBOX_SUBPROCESS_TIMEOUT


def test_ensure_workspace_raises_when_local_branch_probe_times_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = SandboxManager(tmp_path)
    mgr.natives_cache = None
    mgr.transport = SimpleNamespace(
        clone_pool=lambda **k: None,
        fetch_pool=lambda **k: None,
        fetch_base_ref=lambda **k: None,
        fetch_pr_head=lambda **k: None,
    )  # type: ignore

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        if "rev-parse" in cmd and cmd[-1].startswith("refs/heads/"):
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)
    monkeypatch.setattr("robomp.sandbox._run", lambda *a, **k: subprocess.CompletedProcess(["x"], 0, "", ""))
    monkeypatch.setattr("robomp.sandbox._chown_workspace", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._provision_runtime_dirs", lambda *a, **k: None)

    with pytest.raises(GitCommandError):
        mgr.ensure_workspace(
            repo="o/r",
            number=1,
            title="t",
            clone_url="https://x/o/r.git",
            default_branch="main",
            author_name="n",
            author_email="e@e",
            existing_branch="feature/x",
            slot_uid=None,
        )


def test_ensure_workspace_raises_when_remote_branch_probe_times_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = SandboxManager(tmp_path)
    mgr.natives_cache = None
    mgr.transport = SimpleNamespace(
        clone_pool=lambda **k: None,
        fetch_pool=lambda **k: None,
        fetch_base_ref=lambda **k: None,
        fetch_pr_head=lambda **k: None,
    )  # type: ignore

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        if "rev-parse" in cmd and cmd[-1].startswith("refs/heads/"):
            return subprocess.CompletedProcess(cmd, 128, "", "")
        if "rev-parse" in cmd and cmd[-1].startswith("refs/remotes/origin/"):
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)
    monkeypatch.setattr("robomp.sandbox._run", lambda *a, **k: subprocess.CompletedProcess(["x"], 0, "", ""))
    monkeypatch.setattr("robomp.sandbox._chown_workspace", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._provision_runtime_dirs", lambda *a, **k: None)

    with pytest.raises(GitCommandError):
        mgr.ensure_workspace(
            repo="o/r",
            number=1,
            title="t",
            clone_url="https://x/o/r.git",
            default_branch="main",
            author_name="n",
            author_email="e@e",
            existing_branch="feature/x",
            slot_uid=None,
        )


def test_ensure_workspace_raises_when_symbolic_ref_probe_times_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = SandboxManager(tmp_path)
    mgr.natives_cache = None
    mgr.transport = SimpleNamespace(
        clone_pool=lambda **k: None,
        fetch_pool=lambda **k: None,
        fetch_base_ref=lambda **k: None,
        fetch_pr_head=lambda **k: None,
    )  # type: ignore

    # Force the repo_exists=True branch: the worktree already has a .git.
    repo_dir = mgr.workspace_root("o/r", 1) / "repo"
    (repo_dir / ".git").mkdir(parents=True)

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        if cmd[:2] == ["git", "symbolic-ref"]:
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)
    monkeypatch.setattr("robomp.sandbox._run", lambda *a, **k: subprocess.CompletedProcess(["x"], 0, "", ""))
    monkeypatch.setattr("robomp.sandbox._chown_workspace", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._share_git_metadata_with_slots", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._provision_runtime_dirs", lambda *a, **k: None)
    monkeypatch.setattr("robomp.sandbox._git_env_for_repo", lambda *a, **k: {})

    with pytest.raises(GitCommandError):
        mgr.ensure_workspace(
            repo="o/r",
            number=1,
            title="t",
            clone_url="https://x/o/r.git",
            default_branch="main",
            author_name="n",
            author_email="e@e",
            existing_branch="feature/x",
            slot_uid=None,
        )


def test_remove_workspace_real_unregister_clears_dangling_registration(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Integration guard: the other unregister tests fully mock `_safe_run`, so
    # the REAL `git worktree remove` of a deleted checkout never runs and the
    # stale-metadata risk this patch targets is not actually exercised. Here we
    # build a real workspace (real pool clone + real worktree registration),
    # fake ONLY the first `git worktree remove` to "time out" (124), and let the
    # real rmtree + unregister run. The dangling registration must actually be
    # gone afterward, and a fresh add at the same path must succeed — the real
    # integration risk. Another workspace's registration stays: as root, the
    # pool-git user cannot see that checkout, and a prune would drop it.
    import robomp.sandbox as s

    mgr = SandboxManager(tmp_path / "workspaces")
    ws, other = (
        mgr.ensure_workspace(
            repo="octo/widget",
            number=number,
            title="t",
            clone_url=str(upstream_repo),
            default_branch="main",
            author_name="robomp-bot",
            author_email="robomp-bot@example.invalid",
        )
        for number in (21, 22)
    )
    pool = mgr.pool_path("octo/widget")
    repo_dir = ws.repo_dir
    assert repo_dir.exists()
    listed = subprocess.run(
        ["git", "-C", str(pool), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert str(repo_dir) in listed  # sanity: registration exists

    real_safe_run = s._safe_run

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        if cmd == ["git", "worktree", "remove", "--force", str(repo_dir)]:
            # A remove that "times out" without unregistering — the source must
            # then rmtree the checkout and REALLY drop its registration.
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return real_safe_run(cmd, **k)  # type: ignore[arg-type]

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="octo/widget", number=21)

    listed_after = subprocess.run(
        ["git", "-C", str(pool), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert str(repo_dir) not in listed_after, listed_after
    assert str(other.repo_dir) in listed_after, listed_after
    # The path is genuinely reusable again — the actual failure the fix prevents.
    subprocess.run(
        ["git", "-C", str(pool), "worktree", "add", "--detach", str(repo_dir), "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert repo_dir.exists()


def test_worktree_add_cleans_partial_state_on_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # A `git worktree add` killed mid-op (124) or otherwise failing must leave no
    # partial checkout and no dangling registration, or the event retry poisons
    # itself on the same path.
    import robomp.sandbox as s

    pool = tmp_path / "pool"
    pool.mkdir()
    repo_dir = tmp_path / "ws" / "repo"
    repo_dir.mkdir(parents=True)
    (repo_dir / "leftover").write_text("partial", encoding="utf-8")

    def boom_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        raise s.GitCommandError(cmd, 124, "", "timed out")

    calls: list[list[str]] = []

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._run", boom_run)
    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    with pytest.raises(GitCommandError) as exc:
        s._worktree_add(["git", "worktree", "add", str(repo_dir), "main"], pool=pool, repo_dir=repo_dir)

    assert exc.value.returncode == 124  # the original add failure is surfaced
    assert not repo_dir.exists()  # partial checkout removed
    assert ["git", "worktree", "remove", "--force", "--force", str(repo_dir)] in calls  # registration dropped


def test_worktree_add_raises_unregister_failure_chained_from_add_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # If dropping the registration ALSO fails, that failure must be raised (a
    # dangling registration left behind is what poisons the retry) — chained
    # from the original add error so the root cause is not lost.
    import robomp.sandbox as s

    pool = tmp_path / "pool"
    pool.mkdir()
    repo_dir = tmp_path / "ws" / "repo"
    repo_dir.mkdir(parents=True)

    add_err = s.GitCommandError(["git", "worktree", "add"], 1, "", "add failed")

    def boom_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        raise add_err

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(cmd, 124, "", "remove timed out")

    monkeypatch.setattr("robomp.sandbox._run", boom_run)
    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    with pytest.raises(GitCommandError) as exc:
        s._worktree_add(["git", "worktree", "add", str(repo_dir), "main"], pool=pool, repo_dir=repo_dir)

    assert exc.value.returncode == 124  # the UNREGISTER failure (124), not the add (1)
    assert exc.value.__cause__ is add_err  # chained from the add error


def test_ensure_clone_fails_before_fetch_when_origin_probe_times_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # An older deploy may have baked `https://user:pass@…` into origin;
    # `_reset_origin_url` rewrites it before fetch so the PAT never persists. A
    # timed-out `git remote get-url origin` (124) is indeterminate — ensure_clone
    # must fail closed BEFORE fetch_pool rather than fetch against a possibly-
    # credentialed origin.
    mgr = SandboxManager(tmp_path / "workspaces")
    pool = mgr.pool_path("octo/widget")
    (pool / ".git").mkdir(parents=True)  # take the idempotent-refresh path

    fetched = {"called": False}
    mgr.transport = SimpleNamespace(
        fetch_pool=lambda **k: fetched.__setitem__("called", True),
        clone_pool=lambda **k: None,
    )  # type: ignore

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        if cmd[:4] == ["git", "remote", "get-url", "origin"]:
            return subprocess.CompletedProcess(cmd, 124, "", "timed out")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    with pytest.raises(GitCommandError):
        mgr.ensure_clone(repo="octo/widget", clone_url="https://github.com/octo/widget.git", default_branch="main")
    assert fetched["called"] is False, (
        "fetch_pool ran despite an indeterminate origin probe — a legacy credential could persist and be reused"
    )


def test_remove_workspace_raises_when_unregister_times_out(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # After a failed `git worktree remove`, dropping the registration of the
    # deleted checkout is the step that clears it. If that ITSELF fails (incl.
    # a 124 timeout), remove_workspace must raise so the cleanup event retries —
    # not record success while stale metadata still blocks the next add.
    mgr = SandboxManager(tmp_path)
    ws_root = mgr.workspace_root("o/r", 31)
    repo_dir = ws_root / "repo"
    repo_dir.mkdir(parents=True, exist_ok=True)
    pool = mgr.pool_path("o/r")
    pool.mkdir(parents=True, exist_ok=True)
    (pool / ".git").mkdir(exist_ok=True)  # mark as a real git pool for the cleanup gate
    unregister = ["git", "worktree", "remove", "--force", "--force", str(repo_dir)]

    calls: list[list[str]] = []

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        if cmd == unregister:
            return subprocess.CompletedProcess(cmd, 124, "", "remove timed out")
        if cmd[:3] == ["git", "worktree", "remove"]:
            # Distinct code (1, NOT 124) so the assertion below proves the raised
            # error came from dropping the registration, not from the remove.
            return subprocess.CompletedProcess(cmd, 1, "", "remove failed")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    with pytest.raises(GitCommandError) as exc:
        mgr.remove_workspace(repo="o/r", number=31)
    # It actually ran, and the surfaced error is its own (124) — not remove's (1).
    assert unregister in calls, "the registration was not dropped after a failed remove"
    assert exc.value.returncode == 124


def test_remove_workspace_unregisters_when_checkout_already_gone_on_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A prior remove/worktree-add killed mid-flight can leave the checkout gone
    # but the pool's worktree registration dangling. On the NEXT remove_workspace
    # the checkout is already missing on entry, yet the stale registration must
    # still be dropped — the old `if repo_dir.exists()` guard skipped it entirely.
    mgr = SandboxManager(tmp_path)
    ws_root = mgr.workspace_root("o/r", 33)
    repo_dir = ws_root / "repo"
    ws_root.mkdir(parents=True, exist_ok=True)  # ws_root present, but NO repo_dir
    pool = mgr.pool_path("o/r")
    pool.mkdir(parents=True, exist_ok=True)
    (pool / ".git").mkdir(exist_ok=True)  # mark as a real git pool for the cleanup gate
    assert not repo_dir.exists()  # precondition: checkout already gone

    calls: list[list[str]] = []

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="o/r", number=33)

    # Nothing to remove but the registration for the missing path, if any.
    assert calls == [["git", "worktree", "remove", "--force", "--force", str(repo_dir)]], (
        "the registration of a checkout already gone on entry was kept — it would persist"
    )
    assert not ws_root.exists()  # ws_root still cleaned up


def test_remove_workspace_no_git_ops_when_pool_is_not_a_real_clone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # `ensure_clone` mkdir's the pool dir BEFORE cloning, so a failed first clone
    # can leave a non-git dir at pool_path. A later remove_workspace (e.g. on
    # reopen) must NOT run git there — it would error on a
    # non-git dir and raise. It must be a clean no-op that still clears ws_root.
    mgr = SandboxManager(tmp_path)
    ws_root = mgr.workspace_root("o/r", 41)
    ws_root.mkdir(parents=True, exist_ok=True)
    pool = mgr.pool_path("o/r")
    pool.mkdir(parents=True, exist_ok=True)  # exists but is NOT a git repo (no .git/HEAD)

    calls: list[list[str]] = []

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 128, "", "not a git repository")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    # Must NOT raise despite the pool dir existing.
    mgr.remove_workspace(repo="o/r", number=41)

    assert calls == [], "ran git in a non-git pool dir — would error and raise on cleanup"
    assert not ws_root.exists()  # ws_root still cleaned up


def test_remove_workspace_runs_no_git_on_repeat_close_after_full_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A fully-cleaned workspace has no ws_root. A duplicate/repeat close (GitHub
    # can redeliver a close webhook) must NOT run a speculative `git worktree`
    # on the shared pool every time — there is no dangling registration
    # once the first cleanup succeeded. Guarded by `ws_root.exists()`.
    mgr = SandboxManager(tmp_path)
    ws_root = mgr.workspace_root("o/r", 43)
    repo_dir = ws_root / "repo"
    pool = mgr.pool_path("o/r")
    pool.mkdir(parents=True, exist_ok=True)
    (pool / ".git").mkdir(exist_ok=True)  # a REAL git pool (persists across closes)
    assert not ws_root.exists() and not repo_dir.exists()  # already fully cleaned

    calls: list[list[str]] = []

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="o/r", number=43)

    assert calls == [], "repeat close ran a spurious git worktree on an already-clean workspace"


def _seed_reclaimable_workspace(mgr: SandboxManager, repo: str, number: int) -> Path:
    """Lay out a workspace with dep caches, session state, and source files."""
    ws_root = mgr.workspace_root(repo, number)
    for rel in (
        "repo/node_modules/left-pad",
        "repo/packages/tui/node_modules/dep",
        "repo/src",
        ".omp-session",
        ".omp-xdg/cache/bun-install",
        ".omp-xdg/state/omp",
        ".omp-tmp",
        "artifacts",
    ):
        (ws_root / rel).mkdir(parents=True)
    (ws_root / "repo/node_modules/left-pad/index.js").write_text("x", encoding="utf-8")
    (ws_root / "repo/packages/tui/node_modules/dep/index.js").write_text("x", encoding="utf-8")
    (ws_root / "repo/src/keep.ts").write_text("keep", encoding="utf-8")
    (ws_root / ".omp-session/session.jsonl").write_text("{}", encoding="utf-8")
    (ws_root / ".omp-xdg/cache/bun-install/pkg.tgz").write_text("x", encoding="utf-8")
    (ws_root / ".omp-xdg/state/omp/state.json").write_text("{}", encoding="utf-8")
    (ws_root / ".omp-tmp/scratch").write_text("x", encoding="utf-8")
    (ws_root / "artifacts/run.log").write_text("x", encoding="utf-8")
    return ws_root


def test_reclaim_workspace_caches_strips_dep_caches_and_preserves_state(tmp_path: Path) -> None:
    # Contract: node_modules (root + nested) and the XDG cache/tmp go away;
    # everything a `--continue` resume needs (session, source, artifacts,
    # non-cache XDG state) survives; no `.trash-*` staging dirs are left.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_root = _seed_reclaimable_workspace(mgr, "octo/widget", 7)

    assert mgr.reclaim_workspace_caches(repo="octo/widget", number=7) is True

    assert not (ws_root / "repo/node_modules").exists()
    assert not (ws_root / "repo/packages/tui/node_modules").exists()
    assert not (ws_root / ".omp-xdg/cache").exists()
    assert not (ws_root / ".omp-tmp").exists()
    assert (ws_root / "repo/src/keep.ts").read_text(encoding="utf-8") == "keep"
    assert (ws_root / ".omp-session/session.jsonl").exists()
    assert (ws_root / ".omp-xdg/state/omp/state.json").exists()
    assert (ws_root / "artifacts/run.log").exists()
    assert not list(ws_root.glob(".trash-*"))

    # Second pass: nothing left to reclaim.
    assert mgr.reclaim_workspace_caches(repo="octo/widget", number=7) is False


def test_reclaim_workspace_caches_missing_workspace_is_noop(tmp_path: Path) -> None:
    mgr = SandboxManager(tmp_path / "workspaces")
    assert mgr.reclaim_workspace_caches(repo="octo/widget", number=404) is False


def test_reclaim_all_caches_sweeps_workspaces_not_pool(tmp_path: Path) -> None:
    # Startup sweep: every workspace dir is stripped (including `.trash-*`
    # leftovers from a reclaim that died mid-delete); the shared clone pool
    # is never touched.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_a = _seed_reclaimable_workspace(mgr, "octo/widget", 1)
    ws_b = _seed_reclaimable_workspace(mgr, "octo/gadget", 2)
    (ws_b / ".trash-dead").mkdir()
    (ws_b / ".trash-dead/junk").write_text("x", encoding="utf-8")
    pool_marker = mgr.pool / "octo__widget" / "node_modules"
    pool_marker.mkdir(parents=True)

    assert mgr.reclaim_all_caches() == 2

    for ws_root in (ws_a, ws_b):
        assert not (ws_root / "repo/node_modules").exists()
        assert (ws_root / ".omp-session/session.jsonl").exists()
        assert not list(ws_root.glob(".trash-*"))
    assert pool_marker.exists(), "sweep must never touch the shared clone pool"
    assert mgr.reclaim_all_caches() == 0


# ---------------------------------------------------------------------------
# Robomp's own git never runs what a slot configured in the shared pool
# ---------------------------------------------------------------------------

_TOKEN_FETCH_URL = "https://127.0.0.1:9/octo/widget.git"


def _pool_with_workspace(tmp_path: Path, clone_url: str) -> tuple[SandboxManager, Path, Workspace]:
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=1,
        title="t",
        clone_url=clone_url,
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )
    return mgr, mgr.pool_path("octo/widget"), ws


def _share_as_a_slot(top: Path) -> None:
    """As root, give ``top`` and everything below it to a slot that shares it
    with the `omp` group, as the slots share the pool: robomp's pool git, in
    that group, can then write through a slot's link there."""
    from robomp.git_ops import pool_git_identity

    if not pool_git_identity():
        return
    for path in (top, *top.rglob("*")):
        os.lchown(path, _SLOT_UID, 2000)
        if not path.is_symlink():
            path.chmod(stat.S_IMODE(path.stat().st_mode) | stat.S_IRWXG)


def _plant_slot_programs(pool: Path, marks: Path) -> None:
    """Set programs in the pool's shared config, as a slot can.

    Each one that git runs leaves ``<dir git ran it in>-<name>`` in ``marks``,
    whichever user git runs as.
    """
    marks.mkdir()
    marks.chmod(0o777)
    hooks = marks.parent / "slot-hooks"
    hooks.mkdir()
    for name in ("post-checkout", "reference-transaction"):
        hook = hooks / name
        hook.write_text(f'#!/bin/sh\ntouch "{marks}/$(basename "$(pwd)")-{name}"\n', encoding="utf-8")
        hook.chmod(0o755)
    config = pool / ".git" / "config"
    _git(["config", "--file", str(config), "core.hooksPath", str(hooks)], cwd=pool)
    fsmonitor = f'touch "{marks}/$(basename "$(pwd)")-fsmonitor"; false'
    _git(["config", "--file", str(config), "core.fsmonitor", fsmonitor], cwd=pool)


def _fetch_pool(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)


def _fetch_prune_with_token(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    # The gh-proxy's PAT-bearing fetch: nothing listens on the URL, so the
    # fetch fails, but only after git started.
    with pytest.raises(GitCommandError):
        git_fetch_prune(pool, token="ghp_test", remote_url=_TOKEN_FETCH_URL, auth_url=_TOKEN_FETCH_URL)


def _fetch_prune_from_url(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    # The gh-proxy's fetch, which names the origin by its URL.
    git_fetch_prune(pool, token=None, remote_url=clone_url)


def _fetch_base_ref(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    mgr.transport.fetch_base_ref(repo="octo/widget", pool_dir=pool, ref="main")


def _fetch_pr_head(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    with pytest.raises(GitCommandError):
        mgr.transport.fetch_pr_head(repo="octo/widget", pool_dir=pool, pr_number=7)


def _repair_bad_ref(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    from robomp.git_ops import _delete_bad_refs

    assert _delete_bad_refs(pool, f"fatal: bad object refs/heads/{ws.branch}\n")


def _add_workspace(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    mgr.ensure_workspace(
        repo="octo/widget",
        number=2,
        title="t",
        clone_url=clone_url,
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )


def _add_release_workspace(mgr: SandboxManager, pool: Path, ws: Workspace, clone_url: str) -> None:
    mgr.ensure_release_workspace(
        repo="octo/widget",
        clone_url=clone_url,
        default_branch="main",
        tag="v1.0.0",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )


# (robomp code path, whether only markers left in the pool count). The
# release checkout's own `git checkout`/`reset` run as its slot, and in this
# unprivileged test the slot is the same user, so for that row only what ran
# in the pool clone is robomp's.
_POOL_GIT_PATHS = {
    "fetch_pool": (_fetch_pool, False),
    "fetch_prune_with_token": (_fetch_prune_with_token, False),
    "fetch_base_ref": (_fetch_base_ref, False),
    "fetch_pr_head": (_fetch_pr_head, False),
    "repair_bad_ref": (_repair_bad_ref, False),
    "ensure_workspace": (_add_workspace, False),
    "ensure_release_workspace": (_add_release_workspace, True),
}


@pytest.mark.parametrize("path", list(_POOL_GIT_PATHS))
def test_pool_git_runs_nothing_a_slot_configured(tmp_path: Path, upstream_repo: Path, path: str) -> None:
    mgr, pool, ws = _pool_with_workspace(tmp_path, str(upstream_repo))
    marks = tmp_path / "marks"
    _plant_slot_programs(pool, marks)
    run, pool_only = _POOL_GIT_PATHS[path]

    run(mgr, pool, ws, str(upstream_repo))

    ran = sorted(p.name for p in marks.iterdir())
    if pool_only:
        ran = [name for name in ran if name.startswith(f"{pool.name}-")]
    assert ran == []


def test_natives_key_runs_nothing_a_slot_configured(tmp_path: Path) -> None:
    """`compute_key` runs git as robomp in the slot's checkout; a blob missing
    from the blob:none pool makes that git lazy-fetch."""
    from robomp.natives_cache import compute_key

    upstream = _partial_clone_upstream(tmp_path)
    old = _commit_new_blob_upstream(upstream, tmp_path, path="Cargo.toml", content='[package]\nname = "a"\n')
    _commit_new_blob_upstream(upstream, tmp_path, path="Cargo.toml", content='[package]\nname = "b"\n')
    _, pool, ws = _pool_with_workspace(tmp_path, f"file://{upstream}")
    assert _missing_object_oids(pool, old), "precondition: the older Cargo.toml blob is not in the pool"
    # The slot points its checkout at the older commit.
    _git(["-C", str(ws.repo_dir), "update-ref", "--no-deref", "HEAD", old], cwd=tmp_path)
    marks = tmp_path / "marks"
    _plant_slot_programs(pool, marks)
    # The lazy fetch runs the upload-pack command the pool's config names.
    uploadpack = f'touch "{marks}/uploadpack"; git-upload-pack'
    _git(["config", "--file", str(pool / ".git" / "config"), "remote.origin.uploadpack", uploadpack], cwd=pool)

    compute_key(ws.repo_dir)

    assert sorted(p.name for p in marks.iterdir()) == []


def test_proxy_reads_robomp_origin_not_the_slots(tmp_path: Path, upstream_repo: Path) -> None:
    from robomp.proxy import server as proxy_server

    _, pool, _ = _pool_with_workspace(tmp_path, str(upstream_repo))
    elsewhere = tmp_path / "slot-elsewhere.git"
    _git(["config", "--file", str(pool / ".git" / "config"), "remote.origin.url", str(elsewhere)], cwd=pool)

    assert proxy_server._read_remote_urls(pool) == [str(upstream_repo)]


def test_pool_git_ignores_pool_entries_a_slot_replaced_with_links(tmp_path: Path, upstream_repo: Path) -> None:
    """The slot builds its own git dir, points the pool's git dir at it with a
    `commondir` file, and swaps the pool's hooks, info and logs for links into
    it. Robomp's git reads none of its config, hooks or attributes."""
    mgr, pool, ws = _pool_with_workspace(tmp_path, str(upstream_repo))
    git_dir = pool / ".git"
    marks = tmp_path / "marks"
    marks.mkdir()
    marks.chmod(0o777)  # whichever user git runs a program as leaves its mark
    slot = tmp_path / "slot-git"
    (slot / "hooks").mkdir(parents=True)
    for name in ("post-checkout", "reference-transaction"):
        hook = slot / "hooks" / name
        hook.write_text(f'#!/bin/sh\ntouch "{marks}/{name}"\n', encoding="utf-8")
        hook.chmod(0o755)
    (slot / "info").mkdir()
    (slot / "info" / "attributes").write_text("* filter=slot\n", encoding="utf-8")
    shutil.copy(git_dir / "config", slot / "config")
    for key, value in (
        ("core.fsmonitor", f'touch "{marks}/fsmonitor"; false'),
        ("filter.slot.smudge", f'touch "{marks}/smudge"; cat'),
    ):
        _git(["config", "--file", str(slot / "config"), key, value], cwd=tmp_path)
    # The registration `git worktree add` makes names the pool's git dir in its
    # `commondir`, so the slot defines the driver in the pool's config too.
    _git(["config", "--file", str(git_dir / "config"), "filter.slot.smudge", f'touch "{marks}/smudge"; cat'], cwd=pool)
    for name in ("objects", "refs", "packed-refs", "worktrees"):
        (slot / name).symlink_to(git_dir / name)
    shutil.copytree(git_dir / "logs", slot / "logs")
    (git_dir / "commondir").write_text(f"{slot}\n", encoding="utf-8")
    for name in ("hooks", "info", "logs"):
        shutil.rmtree(git_dir / name, ignore_errors=True)
        (git_dir / name).symlink_to(slot / name)
    _share_as_a_slot(slot)

    _add_workspace(mgr, pool, ws, str(upstream_repo))

    assert sorted(p.name for p in marks.iterdir()) == []


def test_new_checkout_names_the_pool_git_dir_not_robomps_own(tmp_path: Path, upstream_repo: Path) -> None:
    """The slot's checkout must use the pool's git dir, which it can write, not robomp's own."""
    from robomp.git_ops import robomp_git_dir

    _, pool, ws = _pool_with_workspace(tmp_path, str(upstream_repo))

    gitfile = (ws.repo_dir / ".git").read_text(encoding="utf-8")
    assert gitfile == f"gitdir: {pool / '.git' / 'worktrees' / 'repo'}\n"
    assert str(robomp_git_dir(pool)) not in gitfile


# ---------------------------------------------------------------------------
# Robomp's own pool git writes only what the slots could write anyway
# ---------------------------------------------------------------------------

# The identity robomp's pool git runs as when robomp runs as root.
_POOL_GIT_UID = 1999
_POOL_GIT_GID = 1999
# A slot uid, as robomp running as root gives its tasks (`robomp.queue`).
_SLOT_UID = 2001


@pytest.fixture
def pool_git_runs(monkeypatch: pytest.MonkeyPatch) -> list[tuple[list[str], object, dict[str, str], object]]:
    """Record every git robomp runs, with the uid it asks for.

    This test does not run as root, so robomp is told it does (only for the
    identity it picks), each git then runs as the test user, and handing a
    directory to the pool-git uid or gid (`os.chown`, `os.fchown`) is skipped.
    """
    identity = {"user": _POOL_GIT_UID, "group": _POOL_GIT_GID, "extra_groups": [2000], "umask": 0o002}
    for module in ("robomp.git_ops", "robomp.sandbox", "robomp.natives_cache", "robomp.proxy.server"):
        monkeypatch.setattr(f"{module}.pool_git_identity", lambda: dict(identity), raising=False)
    runs: list[tuple[list[str], object, dict[str, str], object]] = []
    real_run = subprocess.run

    def run(cmd: list[str], *args: object, **kwargs: object) -> subprocess.CompletedProcess[str]:
        if cmd and cmd[0] == "git":
            env = kwargs.get("env")
            runs.append((list(cmd), kwargs.get("cwd"), dict(env) if isinstance(env, dict) else {}, kwargs.get("user")))
        for key in ("user", "group", "extra_groups", "umask"):
            kwargs.pop(key, None)
        return real_run(cmd, *args, **kwargs)  # type: ignore[call-overload]

    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(os, "chown", lambda *args, **kwargs: None)
    monkeypatch.setattr(os, "fchown", lambda *args, **kwargs: None)
    return runs


def _pool_git_not_as_pool_user(
    runs: list[tuple[list[str], object, dict[str, str], object]], pool: Path
) -> list[list[str]]:
    """Robomp's own git in the pool (cwd is the pool, or robomp's own git dir is set) not run as the pool-git uid."""
    ours = [
        (cmd, user)
        for cmd, cwd, env, user in runs
        if str(cwd) == str(pool) or "GIT_COMMON_DIR" in env or cmd[1:2] == ["clone"]
    ]
    return [cmd for cmd, user in ours if user != _POOL_GIT_UID]


def _push_upstream(upstream: Path, tmp_path: Path, *, content: str) -> None:
    seed = tmp_path / "seed"
    (seed / "README.md").write_text(content, encoding="utf-8")
    _git(["-C", str(seed), "add", "README.md"], cwd=tmp_path)
    subprocess.run(
        ["git", "-C", str(seed), "commit", "-m", content.strip()],
        check=True,
        capture_output=True,
        text=True,
        env=os.environ
        | {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"},
    )
    _git(["-C", str(seed), "push", "origin", "main"], cwd=tmp_path)


def _link_refs(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    origin = pool / ".git" / "refs" / "remotes" / "origin"
    shutil.rmtree(origin)
    origin.symlink_to(out)
    _push_upstream(upstream, tmp_path, content="two\n")
    return lambda: (out / "main").is_file()


def _link_logs(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    victim = out / "victim"
    victim.write_text("victim\n", encoding="utf-8")
    reflog = pool / ".git" / "logs" / "refs" / "remotes" / "origin" / "main"
    reflog.parent.mkdir(parents=True, exist_ok=True)
    reflog.unlink(missing_ok=True)
    reflog.symlink_to(victim)
    _push_upstream(upstream, tmp_path, content="two\n")
    return lambda: victim.read_text(encoding="utf-8") != "victim\n"


def _link_packed_refs(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    victim = out / "victim"
    packed = pool / ".git" / "packed-refs"
    shutil.copy(packed, victim)
    inode = victim.stat().st_ino
    packed.unlink()
    packed.symlink_to(victim)
    # Pruning a packed ref rewrites packed-refs.
    _git(["--git-dir", str(upstream), "branch", "-D", "gone"], cwd=tmp_path)
    return lambda: victim.stat().st_ino != inode


def _link_worktrees(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    git_dir = pool / ".git"
    fake = out / "fake"  # the slot's own git dir view, so git keeps what it writes there
    fake.mkdir()
    for name in ("objects", "refs"):
        (fake / name).symlink_to(git_dir / name)
    (fake / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    shutil.move(git_dir / "worktrees", fake / "worktrees")
    (git_dir / "worktrees").symlink_to(fake / "worktrees")
    return lambda: sorted(p.name for p in (fake / "worktrees").iterdir()) != ["repo"]


def _link_objects(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    pack = pool / ".git" / "objects" / "pack"
    shutil.move(pack, out / "pack")
    pack.symlink_to(out / "pack")
    before = set(os.listdir(out / "pack"))
    _push_upstream(upstream, tmp_path, content="two\n")
    return lambda: set(os.listdir(out / "pack")) != before


def _link_fetch_head(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    victim = out / "victim"
    victim.write_text("victim\n", encoding="utf-8")
    fetch_head = pool / ".git" / "FETCH_HEAD"
    fetch_head.unlink(missing_ok=True)
    fetch_head.symlink_to(victim)
    return lambda: victim.read_text(encoding="utf-8") != "victim\n"


def _link_index(pool: Path, out: Path, upstream: Path, tmp_path: Path) -> object:
    victim = out / "victim"
    index = pool / ".git" / "index"
    shutil.copy(index, victim)
    inode = victim.stat().st_ino
    index.unlink()
    index.symlink_to(victim)
    os.utime(pool / "README.md")  # a stale stat makes the checkout rewrite the index
    return lambda: victim.stat().st_ino != inode


# entry -> (plant the slot's link and return "did root write through it?", robomp path)
_LINKED_POOL_ENTRIES = {
    "refs-via-fetch_prune": (_link_refs, _fetch_pool),
    "refs-via-fetch_ref": (_link_refs, _fetch_base_ref),
    "logs": (_link_logs, _fetch_pool),
    "packed-refs": (_link_packed_refs, _fetch_pool),
    "worktrees": (_link_worktrees, _add_workspace),
    "objects": (_link_objects, _fetch_pool),
    "FETCH_HEAD": (_link_fetch_head, _fetch_pool),
    "index": (_link_index, _add_release_workspace),
}


@pytest.mark.parametrize("entry", list(_LINKED_POOL_ENTRIES))
def test_pool_git_follows_a_slot_link_only_as_the_pool_git_user(
    tmp_path: Path, upstream_repo: Path, pool_git_runs: list, entry: str
) -> None:
    """A slot replaces a pool entry (or a directory in it) with a link to a
    file or directory outside the pool. Robomp's pool git writes through it,
    so that git must run as the pool-git uid, which can write only what the
    slots can write anyway, never as root."""
    _git(["-C", str(tmp_path / "seed"), "push", "origin", "main:gone"], cwd=tmp_path)
    mgr, pool, ws = _pool_with_workspace(tmp_path, str(upstream_repo))
    out = tmp_path / "outside"
    out.mkdir()
    plant, run = _LINKED_POOL_ENTRIES[entry]
    wrote = plant(pool, out, upstream_repo, tmp_path)  # type: ignore[operator]
    pool_git_runs.clear()

    run(mgr, pool, ws, str(upstream_repo))

    assert wrote(), "precondition: the pool git wrote through the slot's link"  # type: ignore[operator]
    assert _pool_git_not_as_pool_user(pool_git_runs, pool) == []


def test_new_checkout_is_fenced_from_slots_while_the_pool_git_user_owns_it(
    tmp_path: Path, upstream_repo: Path, pool_git_runs: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The pool-git user owns a new checkout until robomp hands the workspace
    to its slot; no other slot may reach it meanwhile."""
    import robomp.sandbox as s

    chowns: list[tuple[object, ...]] = []
    monkeypatch.setattr(os, "chown", lambda path, uid, gid, **kwargs: chowns.append((path, uid, gid)))
    monkeypatch.setattr(os, "fchown", lambda fd, uid, gid: chowns.append(("<fd>", uid, gid)))
    mgr, pool, ws = _pool_with_workspace(tmp_path, str(upstream_repo))
    chowns.clear()
    ws_root = mgr.workspace_root("octo/widget", 2)
    modes: list[int] = []
    real_run = s._run

    def run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        # As root, robomp hands the workspace to the slot afterwards (`_chown_workspace`).
        if cmd[1:3] == ["worktree", "add"]:
            modes.append(stat.S_IMODE(ws_root.stat().st_mode))
        return real_run(cmd, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(s, "_run", run)

    _add_workspace(mgr, pool, ws, str(upstream_repo))

    assert modes == [0o750]
    assert ("<fd>", os.geteuid(), _POOL_GIT_GID) in chowns
    assert ("repo", _POOL_GIT_UID, _POOL_GIT_GID) in chowns


def test_alternates_pruning_does_not_follow_a_slot_link(tmp_path: Path, upstream_repo: Path) -> None:
    """Robomp itself rewrites `objects/info/alternates` when an entry is gone."""
    _, pool, _ = _pool_with_workspace(tmp_path, str(upstream_repo))
    victim = tmp_path / "victim"
    victim.write_text(f"{tmp_path / 'missing-objects'}\n{pool / '.git' / 'objects'}\n", encoding="utf-8")
    alternates = pool / ".git" / "objects" / "info" / "alternates"
    alternates.parent.mkdir(exist_ok=True)
    alternates.symlink_to(victim)

    git_fetch_prune(pool, token=None)

    assert victim.read_text(encoding="utf-8") == f"{tmp_path / 'missing-objects'}\n{pool / '.git' / 'objects'}\n"


def test_pool_git_never_writes_robomps_own_git_dir(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The pool-git user cannot write robomp's own git dir, so no robomp path
    (gc included) may make git write there. Here the test user owns that dir,
    so it is made read-only to stand in for that user."""
    from robomp.git_ops import _POOL_HANDED_OVER, pool_git_identity, robomp_git_dir

    mgr, pool, ws = _pool_with_workspace(tmp_path, str(upstream_repo))
    own = robomp_git_dir(pool)
    monkeypatch.setattr("robomp.git_ops._POOL_GC_CONFIG", _LOW_GC_CONFIG, raising=False)
    own.chmod(0o555)
    (own / "config").chmod(0o444)
    try:
        for run in (
            _fetch_pool,
            _fetch_prune_from_url,
            _fetch_base_ref,
            _fetch_pr_head,
            _add_workspace,
            _add_release_workspace,
        ):
            run(mgr, pool, ws, str(upstream_repo))
        mgr.remove_workspace(repo="octo/widget", number=2)
        _repair_bad_ref(mgr, pool, ws, str(upstream_repo))
    finally:
        own.chmod(0o755)
    assert "pool gc failed" not in caplog.text
    # As root, robomp marks there that the pool is the pool-git user's.
    handed_over = [_POOL_HANDED_OVER] if pool_git_identity() else []
    assert sorted(p.name for p in own.iterdir()) == sorted(
        [
            "config",
            "gc.log",
            "gc.pid",
            "logs",
            "objects",
            "packed-refs",
            "refs",
            "shallow",
            "worktrees",
            *handed_over,
        ]
    )


# Thresholds a test pool is past at once; `gc.autoDetach=false` so gc is done
# when `fetch_prune` returns.
_LOW_GC_CONFIG = ("gc.auto=1", "gc.autoPackLimit=1", "gc.autoDetach=false", "repack.updateServerInfo=false")


def _packs(pool: Path) -> list[Path]:
    return sorted((pool / ".git" / "objects" / "pack").glob("*.pack"))


def _loose_objects(pool: Path) -> list[Path]:
    return [p for p in (pool / ".git" / "objects").glob("??/*") if p.parent.name != "pack"]


def _grow_packs(mgr: SandboxManager, pool: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, count: int) -> None:
    """Fetch ``count`` new upstream commits one by one, each into its own pack, with gc off."""
    monkeypatch.setattr("robomp.git_ops._POOL_GC_CONFIG", ("gc.auto=0",), raising=False)
    for i in range(count):
        _push_upstream(tmp_path / "upstream.git", tmp_path, content=f"pack {i}\n")
        _fetch_pool(mgr, pool, None, "")  # type: ignore[arg-type]


def test_fetch_prune_collects_a_pool_past_the_auto_gc_threshold(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Robomp's own git no longer gcs on its own; `fetch_prune` runs `git gc --auto`."""
    mgr, pool, _ = _pool_with_workspace(tmp_path, str(upstream_repo))
    _grow_packs(mgr, pool, tmp_path, monkeypatch, 3)
    before = _packs(pool)
    assert len(before) > 1, "precondition: the pool has more packs than gc.autoPackLimit"
    assert _loose_objects(pool), "precondition: the pool has loose objects"
    monkeypatch.setattr("robomp.git_ops._POOL_GC_CONFIG", _LOW_GC_CONFIG, raising=False)

    _push_upstream(upstream_repo, tmp_path, content="one more\n")
    _fetch_pool(mgr, pool, None, "")  # type: ignore[arg-type]

    # A full repack: every earlier pack and every loose object is gone.
    after = _packs(pool)
    assert after and not set(before) & set(after), (before, after)
    assert _loose_objects(pool) == []


# ---------------------------------------------------------------------------
# As root: the pool-git user cannot write a root file through a slot's link
# ---------------------------------------------------------------------------


def _pool_git_user_works() -> bool:
    """Whether this run is root on Linux and a child can switch to uid/gid 1999 in group 2000."""
    if platform.system() != "Linux" or os.geteuid() != 0:
        return False
    try:
        proc = subprocess.run(["true"], user=_POOL_GIT_UID, group=_POOL_GIT_GID, extra_groups=[2000], check=False)
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0


_needs_pool_git_user = pytest.mark.skipif(
    not _pool_git_user_works(),
    reason="needs root on Linux and a child that can switch to uid/gid 1999 with group 2000",
)


@pytest.fixture
def root_base(monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """A directory the pool-git user can reach, with root's ``upstream.git``
    (branches ``main``, ``gone`` and ``victim``, pushed from ``seed``), which
    that user may read, and ``root-only/victim``: root's file, mode 0644, in a
    directory only root can write."""
    base = Path(tempfile.mkdtemp(prefix="robomp-pool-git-", dir="/tmp"))
    try:
        base.chmod(0o755)
        upstream, seed = base / "upstream.git", base / "seed"
        _git(["init", "--initial-branch=main", "--bare", str(upstream)], cwd=base)
        _git(["init", "--initial-branch=main", str(seed)], cwd=base)
        _git(["-C", str(seed), "remote", "add", "origin", str(upstream)], cwd=base)
        _push_upstream(upstream, base, content="hello\n")
        for branch in ("gone", "victim"):
            _git(["-C", str(seed), "push", "origin", f"main:{branch}"], cwd=base)
        # The pool-git user reads root's upstream.
        system_config = base / "git-system.conf"
        _git(["config", "--file", str(system_config), "safe.directory", str(upstream)], cwd=base)
        system_config.chmod(0o644)
        monkeypatch.setenv("GIT_CONFIG_SYSTEM", str(system_config))
        # Reflog entries then need no passwd entry for uid 1999.
        monkeypatch.setenv("GIT_COMMITTER_NAME", "robomp-test")
        monkeypatch.setenv("GIT_COMMITTER_EMAIL", "robomp-test@example.invalid")
        victim_dir = base / "root-only"
        victim_dir.mkdir(mode=0o755)
        victim = victim_dir / "victim"
        victim.write_text("victim\n", encoding="utf-8")
        victim.chmod(0o644)
        yield base
    finally:
        shutil.rmtree(base, ignore_errors=True)


@pytest.fixture
def root_pool(root_base: Path) -> tuple[SandboxManager, Path, Path]:
    """A pool robomp cloned as root in `root_base`. Returns (manager, pool, victim)."""
    mgr, pool, _ = _pool_with_workspace(root_base, str(root_base / "upstream.git"))
    return mgr, pool, root_base / "root-only" / "victim"


def _root_link_refs(pool: Path, victim: Path) -> None:
    # Upstream branch `victim` lands at `refs/remotes/origin/victim`, which the
    # link puts on the victim file. The victim holds that ref's current value,
    # so git takes it for the ref and replaces it with the new one.
    origin = pool / ".git" / "refs" / "remotes" / "origin"
    sha = subprocess.run(
        ["git", "--git-dir", str(pool / ".git"), "rev-parse", "refs/remotes/origin/victim"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    victim.write_text(sha, encoding="utf-8")
    shutil.rmtree(origin)
    origin.symlink_to(victim.parent)
    base = victim.parent.parent
    _push_upstream(base / "upstream.git", base, content="two\n")
    _git(["-C", str(base / "seed"), "push", "origin", "main:victim"], cwd=base)


def _root_link_packed_refs(pool: Path, victim: Path) -> None:
    packed = pool / ".git" / "packed-refs"
    victim.write_bytes(packed.read_bytes())
    packed.unlink()
    packed.symlink_to(victim)
    base = victim.parent.parent
    _git(["--git-dir", str(base / "upstream.git"), "branch", "-D", "gone"], cwd=base)


def _root_link_fetch_head(pool: Path, victim: Path) -> None:
    fetch_head = pool / ".git" / "FETCH_HEAD"
    fetch_head.unlink(missing_ok=True)
    fetch_head.symlink_to(victim)


def _root_link_logs(pool: Path, victim: Path) -> None:
    reflog = pool / ".git" / "logs" / "refs" / "remotes" / "origin" / "main"
    reflog.parent.mkdir(parents=True, exist_ok=True)
    reflog.unlink(missing_ok=True)
    reflog.symlink_to(victim)
    base = victim.parent.parent
    _push_upstream(base / "upstream.git", base, content="two\n")


_ROOT_LINKS = {
    "refs": _root_link_refs,
    "packed-refs": _root_link_packed_refs,
    "FETCH_HEAD": _root_link_fetch_head,
    "logs": _root_link_logs,
}


@_needs_pool_git_user
@pytest.mark.parametrize("as_pool_git_user", [True, False], ids=["pool-git-user", "root-control"])
@pytest.mark.parametrize("entry", list(_ROOT_LINKS))
def test_root_fetch_cannot_write_a_root_file_through_a_slot_link(
    root_pool: tuple[SandboxManager, Path, Path], monkeypatch: pytest.MonkeyPatch, entry: str, as_pool_git_user: bool
) -> None:
    """Robomp, as root, refreshes the pool (`fetch_prune`, its pool git as uid
    1999) after a slot put a link to a root file in place of a pool entry. The
    root-control row runs the same fetch with robomp's pool git as root, as
    `ec1c7ff5` did, and shows that the link does lead to the victim."""
    mgr, pool, victim = root_pool
    _ROOT_LINKS[entry](pool, victim)
    before = (victim.read_bytes(), victim.stat().st_ino)
    if not as_pool_git_user:
        for module in ("robomp.git_ops", "robomp.sandbox", "robomp.natives_cache", "robomp.proxy.server"):
            monkeypatch.setattr(f"{module}.pool_git_identity", dict)

    try:
        mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)
    except GitCommandError:
        pass  # the pool-git user's fetch fails where the link leads it

    after = (victim.read_bytes(), victim.stat().st_ino)
    assert (after == before) is as_pool_git_user, (before, after)


@_needs_pool_git_user
def test_root_pool_gc_runs_as_the_pool_git_user(
    root_pool: tuple[SandboxManager, Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Robomp, as root, gcs the pool only as uid 1999. The precondition also
    shows that uid 1999's fetches work: each one adds a pack."""
    mgr, pool, victim = root_pool
    base = victim.parent.parent
    _grow_packs(mgr, pool, base, monkeypatch, 3)
    before = _packs(pool)
    assert len(before) > 1, "precondition: the pool has more packs than gc.autoPackLimit"
    monkeypatch.setattr("robomp.git_ops._POOL_GC_CONFIG", _LOW_GC_CONFIG)

    _push_upstream(base / "upstream.git", base, content="one more\n")
    _fetch_pool(mgr, pool, None, "")  # type: ignore[arg-type]

    after = _packs(pool)
    assert after and not set(before) & set(after), (before, after)
    assert [p.stat().st_uid for p in after] == [_POOL_GIT_UID] * len(after)
    assert (pool / ".git" / "gc.pid").stat().st_uid == _POOL_GIT_UID


# ---------------------------------------------------------------------------
# As root: robomp gives a pool that git made as root to the pool-git user
# ---------------------------------------------------------------------------


def _rev_parse(git_dir: Path, ref: str) -> str:
    proc = subprocess.run(
        ["git", "--git-dir", str(git_dir), "rev-parse", ref], check=True, capture_output=True, text=True
    )
    return proc.stdout.strip()


def _worktree_paths(pool: Path) -> list[str]:
    proc = subprocess.run(
        ["git", "--git-dir", str(pool / ".git"), "worktree", "list", "--porcelain"],
        check=True,
        capture_output=True,
        text=True,
    )
    return [line.removeprefix("worktree ") for line in proc.stdout.splitlines() if line.startswith("worktree ")]


def _uids_under(top: Path) -> dict[Path, int]:
    """The owner of ``top`` and of each entry below it: of each link itself, not of what it names."""
    uids = {top: os.lstat(top).st_uid}
    for dirpath, dirnames, filenames in os.walk(top):
        for name in (*dirnames, *filenames):
            path = Path(dirpath, name)
            uids[path] = os.lstat(path).st_uid
    return uids


@pytest.fixture
def root_made_pool(root_base: Path) -> tuple[SandboxManager, Path]:
    """A pool in `root_base` that git made as root, as robomp did before it ran
    its pool git as uid 1999: a clone, a fetch and a checkout. Returns
    (manager, pool)."""
    root = root_base / "workspaces"
    pool = root / "_pool" / "octo__widget"
    pool.parent.mkdir(parents=True)
    # Over a transport, as from GitHub: a local clone hard-links the upstream's objects.
    upstream = f"file://{root_base / 'upstream.git'}"
    _git(["clone", "--filter=blob:none", "--no-tags", "--branch", "main", upstream, str(pool)], cwd=root_base)
    _git(["-C", str(pool), "fetch", "origin"], cwd=root_base)
    checkout = root / "octo__widget__1" / "repo"
    _git(["-C", str(pool), "worktree", "add", "-b", "farm/before/t", str(checkout), "origin/main"], cwd=root_base)
    return SandboxManager(root), pool


@_needs_pool_git_user
def test_root_fetch_hands_a_pool_root_made_to_the_pool_git_user(
    root_base: Path, root_made_pool: tuple[SandboxManager, Path]
) -> None:
    """Robomp, as root, refreshes a pool that git made as root. The pool-git
    user's fetch works there once robomp has given it the pool, and then every
    entry in the pool is that user's."""
    mgr, pool = root_made_pool
    _push_upstream(root_base / "upstream.git", root_base, content="two\n")

    mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)

    upstream_main = _rev_parse(root_base / "upstream.git", "refs/heads/main")
    assert _rev_parse(pool / ".git", "refs/remotes/origin/main") == upstream_main
    assert {path: uid for path, uid in _uids_under(pool).items() if uid != _POOL_GIT_UID} == {}


@_needs_pool_git_user
def test_root_fetch_handover_leaves_a_root_link_and_what_it_names_as_they_were(
    root_base: Path, root_made_pool: tuple[SandboxManager, Path]
) -> None:
    """In the pool are links root made, to a root file and a root directory
    outside the pool. Robomp gives the rest of the pool to the pool-git user
    and leaves each link, and what it names, as they were: that user replaces
    a link through its directory, and robomp changes nothing by name."""
    mgr, pool = root_made_pool
    victims = root_base / "root-only"
    (victims / "dir").mkdir(mode=0o755)
    (victims / "dir" / "file").write_text("victim\n", encoding="utf-8")
    links = {pool / ".git" / "file-link": victims / "victim", pool / ".git" / "dir-link": victims / "dir"}
    for link, target in links.items():
        link.symlink_to(target)

    mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)

    assert {path.name: uid for path, uid in _uids_under(victims).items() if uid != 0} == {}
    assert {path: uid for path, uid in _uids_under(pool).items() if uid != _POOL_GIT_UID} == dict.fromkeys(links, 0)


@_needs_pool_git_user
def test_root_fetch_handover_leaves_a_hardlinked_root_file_as_it_was(
    root_base: Path, root_made_pool: tuple[SandboxManager, Path], caplog: pytest.LogCaptureFixture
) -> None:
    """A slot linked a root file into the pool with a hard link. Robomp leaves
    that file as it was and logs it, and gives the pool's other files to the
    pool-git user."""
    mgr, pool = root_made_pool
    victim = root_base / "root-only" / "victim"
    os.link(victim, pool / ".git" / "slot-hardlink")
    before = os.stat(victim)

    mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)

    after = os.stat(victim)
    assert (after.st_uid, after.st_gid, after.st_mode) == (before.st_uid, before.st_gid, before.st_mode)
    assert "more than one link" in caplog.text
    assert os.lstat(pool / ".git" / "FETCH_HEAD").st_uid == _POOL_GIT_UID


@_needs_pool_git_user
def test_root_fetch_repair_deletes_a_slot_checkout_and_the_workspace_comes_back(root_base: Path) -> None:
    """The branch a slot's checkout has out points to a missing object, so the
    pool's fetch fails until the repair deletes that checkout. The slot owns
    it and its workspace root, which the pool-git user can neither delete nor
    reach: robomp deletes the checkout itself, drops only its registration,
    and takes the workspace root back to check the workspace out again."""
    upstream = root_base / "upstream.git"
    mgr = SandboxManager(root_base / "workspaces")

    def workspace(number: int) -> Workspace:
        return mgr.ensure_workspace(
            repo="octo/widget",
            number=number,
            title="t",
            clone_url=str(upstream),
            default_branch="main",
            author_name="robomp-bot",
            author_email="robomp-bot@example.invalid",
            slot_uid=_SLOT_UID,
        )

    ws, other = workspace(1), workspace(2)
    pool = mgr.pool_path("octo/widget")
    assert os.lstat(ws.root).st_uid == _SLOT_UID, "precondition: the slot owns its workspace"
    (pool / ".git" / "refs" / "heads" / ws.branch).write_text("0123456789012345678901234567890123456789\n")
    _push_upstream(upstream, root_base, content="two\n")

    mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)

    assert not ws.repo_dir.exists()
    assert _worktree_paths(pool) == [str(pool), str(other.repo_dir)]
    again = workspace(1)
    assert os.lstat(again.repo_dir).st_uid == _SLOT_UID
    assert (again.repo_dir / "README.md").read_text(encoding="utf-8") == "two\n"


@_needs_pool_git_user
def test_root_pool_gc_keeps_a_slot_workspace_the_pool_git_user_cannot_see(
    root_base: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Robomp's gc runs as uid 1999, which cannot see a checkout that its slot
    owns. Git's gc drops the registration of each checkout it cannot see once
    the registration's index is older than 3 months; robomp's gc keeps it, and
    the checkout with it."""
    from robomp import git_ops

    pool_gc = git_ops._POOL_GC_CONFIG
    mgr = SandboxManager(root_base / "workspaces")
    ws = mgr.ensure_workspace(
        repo="octo/widget",
        number=1,
        title="t",
        clone_url=str(root_base / "upstream.git"),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
        slot_uid=_SLOT_UID,
    )
    pool = mgr.pool_path("octo/widget")
    index = pool / ".git" / "worktrees" / "repo" / "index"  # git's prune goes by its mtime
    old = os.stat(index).st_mtime - 200 * 24 * 3600
    os.utime(index, (old, old))
    _grow_packs(mgr, pool, root_base, monkeypatch, 2)
    before = _packs(pool)
    assert len(before) > 1, "precondition: the pool has more packs than gc.autoPackLimit"
    # Robomp's own gc settings, past its thresholds at once.
    monkeypatch.setattr("robomp.git_ops._POOL_GC_CONFIG", (*pool_gc, *_LOW_GC_CONFIG))

    _push_upstream(root_base / "upstream.git", root_base, content="one more\n")
    _fetch_pool(mgr, pool, None, "")  # type: ignore[arg-type]

    assert not set(before) & set(_packs(pool)), "precondition: gc ran"
    assert _worktree_paths(pool) == [str(pool), str(ws.repo_dir)]
    assert (ws.repo_dir / ".git").is_file()


@_needs_pool_git_user
@pytest.mark.parametrize(("gid", "refused"), [(0, False), (2000, True)], ids=["gid-0", "omp"])
def test_root_fetch_takes_a_group_writable_robomp_root_only_from_gid_0(
    root_pool: tuple[SandboxManager, Path, Path], gid: int, refused: bool
) -> None:
    """Robomp's image makes its root `0775 root:root` (umask 0002). Robomp, as
    root, fetches there: only root is in gid 0. It refuses a root that `omp`,
    the slots' and the pool-git user's group, can write."""
    mgr, pool, _ = root_pool
    root = pool.parent.parent
    os.chown(root, 0, gid)
    root.chmod(0o775)

    if refused:
        with pytest.raises(RuntimeError, match="nor by a group other than gid 0"):
            mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)
    else:
        mgr.transport.fetch_pool(repo="octo/widget", pool_dir=pool)
