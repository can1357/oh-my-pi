from __future__ import annotations

import logging
import os
import platform
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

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


def test_delete_bad_refs_drops_the_registration_of_the_worktree_holding_the_ref(tmp_path: Path) -> None:
    """When a bad-object ref is still checked out by a worktree, the worktree's
    stale ``HEAD`` keeps fetch failing even after the ref itself is deleted.
    The repair MUST also drop that worktree's registration before deleting
    the ref. It leaves the checkout: with slot isolation on, any slot can put
    any registration's ``HEAD`` on a ref it planted as a bad object."""
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")

    # Create a worktree on `farm/badhex/bad-branch`.
    work_dir = tmp_path / "worktree"
    subprocess.run(
        ["git", "worktree", "add", "-b", "farm/badhex/bad-branch", str(work_dir), "main"],
        cwd=str(pool),
        check=True,
        capture_output=True,
        text=True,
    )
    (work_dir / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")
    # A `git` wrapper on PATH may lock every `git worktree add`, and the repair
    # keeps every registration of a locked worktree: set the state here.
    _set_worktree_lock(pool, work_dir, locked=False)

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
    # And the worktree's registration must be gone so the next fetch can
    # validate connectivity without re-tripping over the dead HEAD; its
    # checkout stays as it was.
    assert _worktree_entry(pool, work_dir) is None
    assert (work_dir / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"


def test_delete_bad_refs_noop_when_no_bad_ref_in_output(tmp_path: Path) -> None:
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    # Output that doesn't match the bad-object regex.
    assert _delete_bad_refs(pool, "fatal: unrelated failure\n") is False


_BAD_REF = "refs/heads/farm/badhex/bad-branch"
_BAD_REF_FETCH_OUTPUT = f"fatal: bad object {_BAD_REF}\nerror: did not send all necessary objects\n"


def _pool_with_worktree_on_bad_ref(tmp_path: Path) -> tuple[Path, Path]:
    """A pool with a worktree, unlocked, checked out on the branch a fetch reports as a bad object."""
    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    work_dir = tmp_path / "worktree"
    _git(["-C", str(pool), "worktree", "add", "-b", _BAD_REF.removeprefix("refs/heads/"), str(work_dir), "main"], pool)
    _set_worktree_lock(pool, work_dir, locked=False)
    return pool, work_dir


def _git_runs(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """Record every git command `git_ops._run_git` runs from now on, and let it run."""
    import robomp.git_ops as g

    runs: list[list[str]] = []
    real_run_git = g._run_git

    def spy(args: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        runs.append(list(args))
        return real_run_git(args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr("robomp.git_ops._run_git", spy)
    return runs


def _other_worktree_with_work(pool: Path, tmp_path: Path) -> Path:
    """Another worktree of ``pool``, unlocked, with an uncommitted file."""
    other = tmp_path / "other" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--detach", str(other), "main"], pool)
    _set_worktree_lock(pool, other, locked=False)
    (other / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")
    return other


def test_delete_bad_refs_drops_the_registration_of_a_checkout_already_gone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # An earlier removal deleted the checkout and was killed before it
    # unregistered it. The registration still holds the ref, so the next fetch
    # fails the same way: the repair must drop it, without a pool-wide `git
    # worktree prune`, which a git wrapper on PATH may refuse.
    import robomp.git_ops as g

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    shutil.rmtree(work_dir)
    runs = _git_runs(monkeypatch)

    assert g._delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT) is True

    assert [run for run in runs if run[0] == "worktree"] == []
    assert _worktree_entry(pool, work_dir) is None
    assert g._worktrees_holding_refs(pool, (_BAD_REF,)) == {}


def test_delete_bad_refs_leaves_a_link_at_the_registered_path(tmp_path: Path) -> None:
    # The checkout is the agent's to change: a link left at the registered path
    # names another worktree, uncommitted work included. The repair leaves the
    # link, as it leaves every checkout, and drops only the holding
    # registration; the other worktree is untouched.
    import robomp.git_ops as g

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    other = _other_worktree_with_work(pool, tmp_path)
    shutil.rmtree(work_dir)
    work_dir.symlink_to(other)

    g._delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT)

    assert (other / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert _worktree_state(pool, other) == "unlocked"
    assert work_dir.is_symlink()
    assert g._worktrees_holding_refs(pool, (_BAD_REF,)) == {}


def test_delete_bad_refs_leaves_what_a_link_swapped_in_above_the_checkout_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The directory above a checkout on the bad ref is the agent's to change:
    # when the repair starts its first delete, that directory becomes a link to
    # one outside the workspace, which holds a directory of the checkout's
    # name. Whatever the repair deletes, that directory must stay.
    import robomp.git_ops as g

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    work_dir = tmp_path / "ws" / "parent" / "repo"
    work_dir.parent.mkdir(parents=True)
    _git(["-C", str(pool), "worktree", "add", "-b", _BAD_REF.removeprefix("refs/heads/"), str(work_dir), "main"], pool)
    _set_worktree_lock(pool, work_dir, locked=False)
    outside = tmp_path / "outside" / "repo"
    outside.mkdir(parents=True)
    (outside / "important.txt").write_text("not a worktree\n", encoding="utf-8")
    real_rmtree = shutil.rmtree
    swapped: list[bool] = []

    def rmtree(path: Any, *args: Any, **kwargs: Any) -> None:
        if not swapped:
            swapped.append(True)
            work_dir.parent.rename(tmp_path / "ws" / "parked")
            work_dir.parent.symlink_to(outside.parent)
        real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr("robomp.safe_fs.shutil.rmtree", rmtree)

    g._delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT)

    assert swapped, "the repair deleted nothing"
    assert (outside / "important.txt").read_text(encoding="utf-8") == "not a worktree\n"


_FORGED_REF = "refs/heads/farm/bad"


def _forgeable_pool(tmp_path: Path) -> SimpleNamespace:
    """robomp's pool layout, the state a forged registration is planted in.

    `<tmp>/ws/_pool/o__r` is cloned from an upstream that is then one commit
    ahead, so the next fetch brings objects and git checks every worktree's
    HEAD. Workspace A (`o__r__1/repo`, on `farm/a`) is the agent's; B
    (`o__r__2/repo`, detached, with an uncommitted file) is another one. Both
    are unlocked, whatever a `git` wrapper on PATH did. Beside them: a
    directory and a file robomp must not delete, a link to that directory, and
    a directory reached through a link in A's workspace root.
    """
    up = tmp_path / "up"
    _init_worktree_repo(up, "main")
    root = tmp_path / "ws"
    pool = root / "_pool" / "o__r"
    pool.parent.mkdir(parents=True)
    _git(["clone", "-q", str(up), str(pool)], cwd=tmp_path)
    (up / "second.txt").write_text("2\n", encoding="utf-8")
    _git(["-C", str(up), "add", "second.txt"], cwd=up)
    _git(["-C", str(up), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "2"], cwd=up)
    a = root / "o__r__1" / "repo"
    a.parent.mkdir()
    _git(["-C", str(pool), "worktree", "add", "-q", "-b", "farm/a", str(a), "HEAD"], cwd=pool)
    b = root / "o__r__2" / "repo"
    b.parent.mkdir()
    _git(["-C", str(pool), "worktree", "add", "-q", "--detach", str(b), "HEAD"], cwd=pool)
    (b / "uncommitted.txt").write_text("B's work\n", encoding="utf-8")
    for checkout in (a, b):
        _set_worktree_lock(pool, checkout, locked=False)
    victim_dir = tmp_path / "victim-dir"
    victim_dir.mkdir()
    (victim_dir / "important.txt").write_text("not a worktree\n", encoding="utf-8")
    victim_file = tmp_path / "victim-file.txt"
    victim_file.write_text("a file robomp must not delete\n", encoding="utf-8")
    victim_link = tmp_path / "victim-link"
    victim_link.symlink_to(victim_dir)
    behind_link = tmp_path / "victim-parent" / "important-dir"
    behind_link.mkdir(parents=True)
    (behind_link / "important.txt").write_text("not a worktree\n", encoding="utf-8")
    (a.parent / "L").symlink_to(behind_link.parent)
    return SimpleNamespace(
        root=root,
        pool=pool,
        a=a,
        b=b,
        victim_dir=victim_dir,
        victim_file=victim_file,
        victim_link=victim_link,
        behind_link=behind_link,
    )


def _plant_bad_ref(pool: Path) -> None:
    """`_FORGED_REF` naming an object that does not exist, as a slot can write it."""
    bad = pool / ".git" / _FORGED_REF
    bad.parent.mkdir(parents=True, exist_ok=True)
    bad.write_text("1" * 40 + "\n", encoding="utf-8")


def _forge_registration(state: SimpleNamespace, named: Path | str) -> Path:
    """A `worktrees/evil` entry a slot writes: its `gitdir` names ``named``, its HEAD is on the bad ref."""
    evil = state.pool / ".git" / "worktrees" / "evil"
    shutil.copytree(_admin(state.a), evil)
    (evil / "locked").unlink(missing_ok=True)
    (evil / "gitdir").write_text(f"{named}/.git\n", encoding="utf-8")
    (evil / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
    return evil


def _intact(state: SimpleNamespace) -> dict[str, bool]:
    return {
        "victim-dir": (state.victim_dir / "important.txt").is_file(),
        "victim-file": state.victim_file.is_file(),
        "victim-link": state.victim_link.is_symlink(),
        "behind-link": (state.behind_link / "important.txt").is_file(),
        "pool": (state.pool / ".git" / "HEAD").is_file(),
        "B": (state.b / "uncommitted.txt").is_file(),
    }


@pytest.mark.parametrize(
    "named", ["victim-dir", "victim-file", "victim-link", "behind-link", "pool", "B"], ids=lambda name: f"names-{name}"
)
def test_fetch_prune_leaves_what_a_forged_registration_names(tmp_path: Path, named: str) -> None:
    # Any slot can write a registration naming any path, put its HEAD on a ref,
    # and write that ref with an object that does not exist. robomp's next
    # fetch then fails and its repair runs as root. It must delete no
    # checkout, nor anything else a registration names: here it drops the
    # forged registration, the fetch recovers, and the path it names is left
    # as it was.
    from robomp.git_ops import fetch_prune

    state = _forgeable_pool(tmp_path)
    target = {
        "victim-dir": state.victim_dir,
        "victim-file": state.victim_file,
        "victim-link": state.victim_link,
        "behind-link": f"{state.a.parent}/L/important-dir",
        "pool": state.pool,
        "B": state.b,
    }[named]
    evil = _forge_registration(state, target)
    _plant_bad_ref(state.pool)

    fetch_prune(state.pool, token=None)

    assert _intact(state) == dict.fromkeys(_intact(state), True)
    assert not evil.exists()
    fetch_prune(state.pool, token=None)


@pytest.mark.parametrize("where", ["own-checkout", "another-workspace", "outside-the-workspaces"])
def test_fetch_prune_keeps_a_real_worktree_on_the_bad_ref_and_drops_its_registration(
    tmp_path: Path, where: str
) -> None:
    # A real worktree whose own HEAD is on the bad ref, the agent's checkout,
    # another workspace's or one outside the workspace root, loses its
    # registration and the fetch recovers. Its checkout stays, uncommitted
    # work included: with slot isolation on, any slot can write any
    # registration's HEAD, so the agent in A can put B's on a ref it planted
    # as a bad object, as the `another-workspace` case does.
    from robomp.git_ops import fetch_prune

    state = _forgeable_pool(tmp_path)
    if where == "outside-the-workspaces":
        checkout = tmp_path / "outside" / "repo"
        checkout.parent.mkdir()
        _git(["-C", str(state.pool), "worktree", "add", "-q", "--detach", str(checkout), "HEAD"], cwd=state.pool)
        _set_worktree_lock(state.pool, checkout, locked=False)
    else:
        checkout = state.a if where == "own-checkout" else state.b
    (checkout / "work.txt").write_text("work in progress\n", encoding="utf-8")
    (_admin(checkout) / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
    _plant_bad_ref(state.pool)

    fetch_prune(state.pool, token=None)

    assert (checkout / "work.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert _worktree_entry(state.pool, checkout) is None
    assert _intact(state) == dict.fromkeys(_intact(state), True)
    fetch_prune(state.pool, token=None)


def test_fetch_prune_keeps_a_locked_forged_registration_of_what_is_no_checkout(tmp_path: Path) -> None:
    # A locked holding registration whose path is no checkout is kept, not
    # dropped: the path it names is left alone, and the fetch recovers anyway,
    # because the repair deletes the bad ref.
    from robomp.git_ops import fetch_prune

    state = _forgeable_pool(tmp_path)
    evil = _forge_registration(state, state.victim_dir)
    (evil / "locked").write_text("forged\n", encoding="utf-8")
    _plant_bad_ref(state.pool)

    fetch_prune(state.pool, token=None)

    assert (evil / "locked").is_file(), "a locked holding registration was dropped"
    assert _intact(state) == dict.fromkeys(_intact(state), True)
    fetch_prune(state.pool, token=None)


def test_fetch_prune_keeps_both_registrations_of_a_checkout_one_of_them_locked(tmp_path: Path) -> None:
    # A present checkout on the bad ref has two registrations, its own and a
    # locked copy. A registration of the path is locked, so the repair drops
    # neither, and the checkout stays.
    from robomp.git_ops import _delete_bad_refs

    state = _forgeable_pool(tmp_path)
    own = _admin(state.a)
    (own / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
    duplicate = own.parent / "duplicate"
    shutil.copytree(own, duplicate)
    (duplicate / "locked").write_text("a copy someone locked\n", encoding="utf-8")
    _plant_bad_ref(state.pool)

    _delete_bad_refs(state.pool, f"fatal: bad object {_FORGED_REF}\n")

    assert (state.a / ".git").is_file(), "the locked checkout was removed"
    assert own.is_dir(), "the checkout's own registration was dropped"
    assert (duplicate / "locked").is_file(), "the locked duplicate registration was dropped"


def test_fetch_prune_leaves_another_worktree_a_listing_line_names(tmp_path: Path) -> None:
    # A slot can add a worktree at a path holding `\x1cworktree <B>`, which
    # `str.splitlines` reads as a listing line naming B's checkout, and put its
    # HEAD on a bad ref. The repair must drop that worktree's registration and
    # leave B's.
    from robomp.git_ops import fetch_prune

    state = _forgeable_pool(tmp_path)
    injected = Path(f"{tmp_path / 'inj'}\x1cworktree {state.b}")
    _git(["-C", str(state.pool), "worktree", "add", "-q", "--detach", str(injected), "HEAD"], cwd=state.pool)
    (_admin(injected) / "locked").unlink(missing_ok=True)
    (_admin(injected) / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
    _plant_bad_ref(state.pool)

    fetch_prune(state.pool, token=None)

    assert _intact(state) == dict.fromkeys(_intact(state), True)
    assert os.path.isdir(injected)
    assert _registrations_of(state.pool, injected) == []
    assert _worktree_state(state.pool, state.b) == "unlocked"
    fetch_prune(state.pool, token=None)


def test_delete_bad_refs_leaves_the_pools_own_checkout_on_the_bad_ref(tmp_path: Path) -> None:
    # The pool's main worktree is no linked worktree: whatever its HEAD is on,
    # the repair must not remove it.
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, _BAD_REF.removeprefix("refs/heads/"))
    (pool / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")

    _delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT)

    assert (pool / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert (pool / ".git").is_dir()


def test_delete_bad_refs_drops_a_locked_registration_whose_checkout_is_gone(tmp_path: Path) -> None:
    # A locked worktree (the lock can come from a wrapper on PATH) whose
    # checkout is gone still holds the ref, and a prune keeps it. Its lock
    # protects nothing once the checkout is gone: the repair must drop exactly
    # that one registration and leave another dead one alone.
    from robomp.git_ops import _delete_bad_refs, _worktrees_holding_refs

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    _set_worktree_lock(pool, work_dir, locked=True)
    shutil.rmtree(work_dir)
    bystander = tmp_path / "bystander" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--detach", str(bystander), "main"], pool)
    _set_worktree_lock(pool, bystander, locked=False)
    shutil.rmtree(bystander)

    assert _delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT) is True

    assert _worktree_entry(pool, work_dir) is None
    assert _worktrees_holding_refs(pool, (_BAD_REF,)) == {}
    assert _worktree_state(pool, bystander) == "unlocked"


def test_delete_bad_refs_logs_a_registration_it_cannot_drop_and_still_deletes_every_bad_ref(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    # A registration that cannot be deleted is left, and logged as a failed
    # drop, not as a `git worktree remove` that never ran. Its ref is deleted
    # all the same, and so is a later bad ref: the fetch fails on a ref that
    # names a missing object, not on a registration whose `HEAD` names a
    # deleted branch.
    import robomp.git_ops as g

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    _set_worktree_lock(pool, work_dir, locked=True)
    own = _admin(work_dir)
    shutil.rmtree(work_dir)
    later = pool / ".git" / "refs" / "heads" / "farm" / "later"
    later.write_text("1" * 40 + "\n", encoding="utf-8")
    monkeypatch.setattr("robomp.safe_fs.shutil.rmtree", _failing_rmtree_under(pool / ".git" / "worktrees"))

    with caplog.at_level(logging.WARNING, logger="robomp.git_ops"):
        assert g._delete_bad_refs(pool, f"{_BAD_REF_FETCH_OUTPUT}fatal: bad object refs/heads/farm/later\n") is True

    assert own.exists(), "the registration that could not be deleted is gone"
    assert not (pool / ".git" / _BAD_REF).exists(), "the ref the registration holds was not deleted"
    assert not later.exists(), "the later bad ref was not deleted"
    drops = [
        r
        for r in caplog.records
        if r.getMessage() == "failed to drop the registration of a worktree on the bad ref during fetch repair"
    ]
    assert len(drops) == 1
    assert str(own) in drops[0].error and "could not drop the registration" in drops[0].error


def test_delete_bad_refs_drops_a_registration_whose_gitdir_is_relative(tmp_path: Path) -> None:
    # git 2.48's `worktree.useRelativePaths` writes `gitdir` relative to the
    # registration's own directory, and `git worktree list` reads it so. The
    # repair must find such a registration on the bad ref, drop it, and keep
    # the checkout.
    from robomp.git_ops import _delete_bad_refs

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    own = _admin(work_dir)
    (own / "gitdir").write_text(f"{os.path.relpath(work_dir / '.git', own)}\n", encoding="utf-8")
    (work_dir / "work.txt").write_text("work in progress\n", encoding="utf-8")

    assert _delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT) is True

    assert not own.exists(), "the registration with a relative gitdir was left"
    assert (work_dir / "work.txt").read_text(encoding="utf-8") == "work in progress\n"


def test_delete_bad_refs_lists_no_registrations_when_worktrees_cannot_be_opened(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    # When `git worktree list` failed, the repair dropped nothing and went on.
    # An error opening `worktrees` other than a link is the same: it is
    # logged, no registration is dropped, and the bad ref is deleted.
    import robomp.safe_fs as fs
    from robomp.git_ops import _delete_bad_refs

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    own = _admin(work_dir)
    real_open = fs.open_dir_without_links

    def no_worktrees(top: Path, path: Path) -> int:
        if path.name == "worktrees":
            raise PermissionError(13, "Permission denied", str(path))
        return real_open(top, path)

    monkeypatch.setattr(fs, "open_dir_without_links", no_worktrees)

    with caplog.at_level(logging.WARNING, logger="robomp.safe_fs"):
        assert _delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT) is True

    assert own.exists()
    assert not (pool / ".git" / _BAD_REF).exists()
    assert any(r.getMessage() == "could not list the worktree registrations" for r in caplog.records)


def test_fetch_repair_drops_a_registration_whose_head_is_detached_at_a_missing_object(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # Git checks every worktree's `HEAD` when it fetches, and one detached at
    # a missing object fails every fetch of the pool ("bad object
    # worktrees/<id>/HEAD"); it is on no ref, so deleting a ref does not
    # clear it. The repair must drop that registration and keep its checkout,
    # and the fetch must succeed; the next resume of that workspace moves the
    # checkout aside and adds a new one.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    _set_worktree_lock(pool, ws.repo_dir, locked=False)
    own = _admin(ws.repo_dir)
    (ws.repo_dir / "work.txt").write_text("work in progress\n", encoding="utf-8")
    (own / "HEAD").write_text("1" * 40 + "\n", encoding="utf-8")
    failing = subprocess.run(["git", "-C", str(pool), "fetch", "--prune", "origin"], capture_output=True, text=True)
    assert f"bad object worktrees/{own.name}/HEAD" in failing.stderr, f"precondition: {failing.stderr}"

    git_fetch_prune(pool, token=None)

    assert not own.exists(), "the registration detached at a missing object was left"
    assert (ws.repo_dir / "work.txt").read_text(encoding="utf-8") == "work in progress\n"
    again = _ensure_test_workspace(mgr, 1, upstream_repo)
    assert (ws.root / "repo.stranded" / "work.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert (_admin(again.repo_dir) / "HEAD").read_text(encoding="utf-8") == f"ref: refs/heads/{ws.branch}\n"


def test_delete_bad_refs_leaves_a_locked_present_worktree_on_the_bad_ref(tmp_path: Path) -> None:
    # A locked worktree whose checkout is there is someone's to keep, its
    # uncommitted work included: the repair leaves both the checkout and its
    # registration, as `git worktree remove --force` (one `--force`) did.
    from robomp.git_ops import _delete_bad_refs

    pool, work_dir = _pool_with_worktree_on_bad_ref(tmp_path)
    _set_worktree_lock(pool, work_dir, locked=True)
    (work_dir / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")

    _delete_bad_refs(pool, _BAD_REF_FETCH_OUTPUT)

    assert (work_dir / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert _worktree_state(pool, work_dir) == _TEST_LOCKED


def test_fetch_prune_leaves_another_pools_worktree_a_link_at_worktrees_names(tmp_path: Path) -> None:
    # With slot isolation on, the agent can write its pool's git directory: it
    # replaces `worktrees` with a link to another pool's, and plants a bad
    # object at the branch a worktree of that pool is on. The repair must not
    # remove that worktree, its uncommitted work or its registration.
    from robomp.git_ops import fetch_prune

    state = _forgeable_pool(tmp_path)
    other_pool = state.root / "_pool" / "o__s"
    _git(["clone", "-q", str(tmp_path / "up"), str(other_pool)], cwd=tmp_path)
    other = state.root / "o__s__1" / "repo"
    other.parent.mkdir()
    _git(["-C", str(other_pool), "worktree", "add", "-q", "-b", "farm/s", str(other), "HEAD"], cwd=other_pool)
    _set_worktree_lock(other_pool, other, locked=False)
    (other / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")
    worktrees = state.pool / ".git" / "worktrees"
    worktrees.rename(worktrees.with_name("worktrees-parked"))
    worktrees.symlink_to(other_pool / ".git" / "worktrees")
    bad = state.pool / ".git" / "refs" / "heads" / "farm" / "s"
    bad.write_text("1" * 40 + "\n", encoding="utf-8")

    fetch_prune(state.pool, token=None)

    assert (other / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert _worktree_state(other_pool, other) == "unlocked"


@pytest.mark.parametrize("dead", ["one-of-two", "all"])
def test_prune_missing_alternates_leaves_what_a_link_swapped_in_for_objects_info_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dead: str
) -> None:
    # With slot isolation on, the agent can write the pool's `objects/`: once
    # the repair has read `alternates`, `objects/info` becomes a link to a
    # directory outside the pool holding a file of that name. The repair must
    # neither rewrite nor delete that file; the pool's own `alternates` is
    # still pruned.
    import robomp.git_ops as g

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    live = tmp_path / "live-objects"
    live.mkdir()
    lines = [str(tmp_path / "gone-objects"), *([str(live)] if dead == "one-of-two" else [])]
    info = pool / ".git" / "objects" / "info"
    info.mkdir(exist_ok=True)
    (info / "alternates").write_text("\n".join(lines) + "\n", encoding="utf-8")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "alternates").write_text("not the pool's\n", encoding="utf-8")
    parked = info.with_name("info-parked")
    real_resolve = g._resolve_alternate_path
    swapped: list[bool] = []

    def resolve(objects_dir: Path, raw: str) -> Path:
        if not swapped:
            swapped.append(True)
            info.rename(parked)
            info.symlink_to(outside)
        return real_resolve(objects_dir, raw)

    monkeypatch.setattr("robomp.git_ops._resolve_alternate_path", resolve)

    assert g._prune_missing_alternates(pool) is True

    assert swapped, "the swap never ran"
    assert (outside / "alternates").read_text(encoding="utf-8") == "not the pool's\n"
    if dead == "all":
        assert not (parked / "alternates").exists()
    else:
        assert (parked / "alternates").read_text(encoding="utf-8") == f"{live}\n"


def _finishes_within(seconds: float, call: Callable[[], object], fifos: list[Path]) -> bool:
    """Run ``call`` in a thread, and return whether it returned within ``seconds``.

    A call still blocked on one of ``fifos`` is then released, so the test ends
    either way: each FIFO is opened for writing and closed again, which lets a
    reader blocked in its open go on and read end-of-file. An exception
    ``call`` raised in time is raised here.
    """
    done = threading.Event()
    raised: list[BaseException] = []

    def run() -> None:
        try:
            call()
        except BaseException as exc:
            raised.append(exc)
        finally:
            done.set()

    threading.Thread(target=run, daemon=True).start()
    finished = done.wait(seconds)
    for _ in range(200):
        if done.is_set():
            break
        for fifo in fifos:
            try:
                os.close(os.open(fifo, os.O_WRONLY | os.O_NONBLOCK))
            except OSError:
                pass
        done.wait(0.05)
    if finished and raised:
        raise raised[0]
    return finished


@pytest.mark.parametrize(
    ("fifo_at", "op"),
    [("HEAD", "fetch-repair"), ("gitdir", "fetch-repair"), ("gitdir", "remove-workspace")],
    ids=["HEAD-fetch-repair", "gitdir-fetch-repair", "gitdir-remove-workspace"],
)
def test_worktree_cleanup_reads_no_fifo_a_slot_leaves_in_a_registration(tmp_path: Path, fifo_at: str, op: str) -> None:
    # With slot isolation on, a slot can write every `worktrees/<id>` entry and
    # leave a FIFO at its `HEAD` or `gitdir`. Opening or reading a FIFO that no
    # one writes blocks, so root's fetch repair or workspace cleanup would hang
    # there. Each must finish, do its own work, and leave that entry alone.
    from robomp.git_ops import _delete_bad_refs

    state = _forgeable_pool(tmp_path)
    own = _admin(state.a)
    fifo = (_admin(state.b) if fifo_at == "HEAD" else _forge_registration(state, state.victim_dir)) / fifo_at
    fifo.unlink()
    os.mkfifo(fifo)
    if op == "fetch-repair":
        (own / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
        _plant_bad_ref(state.pool)

        def call() -> object:
            return _delete_bad_refs(state.pool, f"fatal: bad object {_FORGED_REF}\n")

    else:

        def call() -> object:
            return SandboxManager(state.root).remove_workspace(repo="o/r", number=1)

    assert _finishes_within(15, call, [fifo]), f"root blocked on the FIFO at {fifo_at}"

    assert not own.exists(), "the workspace's own registration was left"
    assert stat.S_ISFIFO(fifo.lstat().st_mode), "the entry with the FIFO was deleted"
    assert _intact(state) == dict.fromkeys(_intact(state), True)


def test_fetch_repair_reads_no_head_through_a_link_a_slot_leaves(tmp_path: Path) -> None:
    # With slot isolation on, a slot can replace the `HEAD` of B's registration
    # with a link to a file outside the pool that reads as on the bad ref. Root
    # must not read through that link: B's registration stays, and so do the
    # link and the file it names.
    from robomp.git_ops import _delete_bad_refs

    state = _forgeable_pool(tmp_path)
    outside = tmp_path / "outside-head"
    outside.write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
    head = _admin(state.b) / "HEAD"
    head.unlink()
    head.symlink_to(outside)
    _plant_bad_ref(state.pool)

    _delete_bad_refs(state.pool, f"fatal: bad object {_FORGED_REF}\n")

    assert head.is_symlink(), "B's registration was dropped"
    assert outside.read_text(encoding="utf-8") == f"ref: {_FORGED_REF}\n"
    assert _intact(state) == dict.fromkeys(_intact(state), True)


def test_fetch_repair_deletes_no_ref_through_a_link_at_a_ref_directory(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    # With slot isolation on, a slot can write the pool's `refs`: it links
    # `refs/heads/x` to another pool's `refs/heads/farm`, so the fetch reports
    # `refs/heads/x/issue-9`, that pool's `farm/issue-9`, as a bad object. The
    # repair must refuse the link, delete nothing through it, and log the
    # failure.
    from robomp.git_ops import _delete_bad_refs

    state = _forgeable_pool(tmp_path)
    other = state.root / "_pool" / "o__s"
    _git(["clone", "-q", str(tmp_path / "up"), str(other)], cwd=tmp_path)
    _git(["-C", str(other), "branch", "farm/issue-9"], cwd=other)
    link = state.pool / ".git" / "refs" / "heads" / "x"
    link.symlink_to(other / ".git" / "refs" / "heads" / "farm")

    with caplog.at_level(logging.WARNING, logger="robomp.git_ops"):
        changed = _delete_bad_refs(state.pool, "fatal: bad object refs/heads/x/issue-9\n")

    kept = subprocess.run(
        ["git", "-C", str(other), "rev-parse", "--verify", "-q", "refs/heads/farm/issue-9"], capture_output=True
    )
    assert kept.returncode == 0, "the repair deleted the other pool's branch through the link"
    assert link.is_symlink()
    assert changed is False
    assert any(r.getMessage() == "failed to delete invalid git ref during fetch repair" for r in caplog.records), (
        "the refused link at the ref's directory was not logged"
    )


def test_fetch_repair_drops_a_packed_bad_ref_and_keeps_the_other_packed_refs(tmp_path: Path) -> None:
    # A bad ref can be packed. The repair drops its line, and the peeled line
    # after it, from `packed-refs`, keeps every other ref line and peeled
    # line, and the fetch recovers. Git's own `update-ref -d` does the same.
    from robomp.git_ops import fetch_prune

    state = _forgeable_pool(tmp_path)
    packed = state.pool / ".git" / "packed-refs"
    head = subprocess.run(
        ["git", "-C", str(state.pool), "rev-parse", "HEAD"], capture_output=True, text=True, check=True
    ).stdout.strip()
    body = b"".join(line for line in packed.read_bytes().splitlines(keepends=True) if not line.startswith(b"#"))
    kept = b"# pack-refs with: peeled fully-peeled \n" + body + f"{head} refs/heads/packed-keep\n^{head}\n".encode()
    packed.write_bytes(kept + f"{'1' * 40} {_FORGED_REF}\n^{'2' * 40}\n".encode())

    fetch_prune(state.pool, token=None)

    after = packed.read_bytes().splitlines(keepends=True)
    assert [line for line in kept.splitlines(keepends=True)[1:] if line not in after] == []
    assert [line for line in after if _FORGED_REF.encode() in line or line == f"^{'2' * 40}\n".encode()] == []
    _git(["-C", str(state.pool), "rev-parse", "--verify", "-q", "refs/heads/packed-keep"], cwd=state.pool)
    gone = subprocess.run(
        ["git", "-C", str(state.pool), "rev-parse", "--verify", "-q", _FORGED_REF], capture_output=True
    )
    assert gone.returncode != 0


@pytest.mark.parametrize("blocked", ["held-lock", "linked-packed-refs", "linked-ref-directory"])
def test_fetch_repair_deletes_nothing_of_a_ref_it_cannot_drop_from_packed_refs(
    tmp_path: Path, blocked: str, caplog: pytest.LogCaptureFixture
) -> None:
    # A bad ref that is both packed and loose is gone only once its packed
    # entry is gone too: with the loose ref alone unlinked, it reads as its
    # older packed commit. When another git holds `packed-refs.lock`, or
    # `packed-refs` or the ref's directory is a link a slot left, the repair
    # must delete nothing: the loose ref, the packed entry, the reflog, and
    # the lock or the link stay, and the failure is logged.
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    git_dir = pool / ".git"
    _git(["-C", str(pool), "branch", "farm/p"], cwd=pool)
    _git(["-C", str(pool), "pack-refs", "--all"], cwd=pool)
    loose = git_dir / "refs" / "heads" / "farm" / "p"
    loose.parent.mkdir(parents=True, exist_ok=True)
    loose.write_text("1" * 40 + "\n", encoding="utf-8")
    reflog = git_dir / "logs" / "refs" / "heads" / "farm" / "p"
    packed = git_dir / "packed-refs"
    assert reflog.is_file() and b" refs/heads/farm/p\n" in packed.read_bytes(), "precondition: packed, with a reflog"
    lock = git_dir / "packed-refs.lock"
    if blocked == "held-lock":
        lock.write_text("", encoding="utf-8")
    elif blocked == "linked-packed-refs":
        outside = tmp_path / "outside-packed-refs"
        packed.rename(outside)
        packed.symlink_to(outside)
    else:
        outside_refs = tmp_path / "outside-refs"
        loose.parent.rename(outside_refs)
        loose.parent.symlink_to(outside_refs)
    before = {path: path.read_bytes() for path in (loose, reflog, packed)}

    with caplog.at_level(logging.WARNING, logger="robomp.git_ops"):
        assert _delete_bad_refs(pool, "fatal: bad object refs/heads/farm/p\n") is False

    after = {path: path.read_bytes() if path.exists() else None for path in (loose, reflog, packed)}
    assert after == before, "the repair deleted part of a ref it could not drop from packed-refs"
    assert lock.exists() == (blocked == "held-lock"), "the lock was not left as it was found"
    assert packed.is_symlink() == (blocked == "linked-packed-refs")
    assert loose.parent.is_symlink() == (blocked == "linked-ref-directory")
    assert any(r.getMessage() == "failed to delete invalid git ref during fetch repair" for r in caplog.records), (
        f"the refusal ({blocked}) was not logged"
    )


def test_fetch_repair_leaves_a_reflog_behind_a_link_with_a_warning(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    # A link at the reflog's directory is refused after the ref itself is
    # deleted: the ref goes, the link and the file it names stay, and a
    # warning is logged.
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    git_dir = pool / ".git"
    loose = git_dir / "refs" / "heads" / "farm" / "p"
    loose.parent.mkdir(parents=True, exist_ok=True)
    loose.write_text("1" * 40 + "\n", encoding="utf-8")
    logs_dir = git_dir / "logs" / "refs" / "heads" / "farm"
    logs_dir.parent.mkdir(parents=True, exist_ok=True)
    outside_logs = tmp_path / "outside-logs"
    outside_logs.mkdir()
    outside_reflog = outside_logs / "p"
    outside_reflog.write_text("outside reflog\n", encoding="utf-8")
    logs_dir.symlink_to(outside_logs)

    with caplog.at_level(logging.WARNING, logger="robomp.git_ops"):
        assert _delete_bad_refs(pool, "fatal: bad object refs/heads/farm/p\n") is True

    assert not loose.exists(), "the bad loose ref was not deleted"
    assert logs_dir.is_symlink()
    assert outside_reflog.read_text(encoding="utf-8") == "outside reflog\n"
    assert any(r.getMessage() == "left the reflog of a deleted git ref during fetch repair" for r in caplog.records), (
        "the refused link at the reflog's directory was not logged"
    )


def test_fetch_repair_deletes_nothing_when_a_link_is_swapped_in_at_a_ref_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    # Even if a slot swaps a link in at the ref's directory between `lstat`
    # and `open`, the repair refuses it rather than reading Linux's `ENOTDIR`
    # as "no loose ref" and dropping the packed entry alone.
    from robomp.git_ops import _delete_bad_refs

    pool = tmp_path / "pool"
    _init_worktree_repo(pool, "main")
    git_dir = pool / ".git"
    _git(["-C", str(pool), "branch", "farm/p"], cwd=pool)
    _git(["-C", str(pool), "pack-refs", "--all"], cwd=pool)
    loose = git_dir / "refs" / "heads" / "farm" / "p"
    loose.parent.mkdir(parents=True, exist_ok=True)
    loose.write_text("1" * 40 + "\n", encoding="utf-8")
    reflog = git_dir / "logs" / "refs" / "heads" / "farm" / "p"
    packed = git_dir / "packed-refs"
    outside = tmp_path / "outside-refs"
    outside.mkdir()
    (outside / "p").write_text("2" * 40 + "\n", encoding="utf-8")
    parked = tmp_path / "parked-refs"
    before_packed = packed.read_bytes()
    before_reflog = reflog.read_bytes()
    real_stat = os.stat
    swapped: list[bool] = []

    def swap_after_lstat(path: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        res = real_stat(path, *args, **kwargs)
        if not swapped and path == "farm" and kwargs.get("follow_symlinks") is False:
            swapped.append(True)
            loose.parent.rename(parked)
            loose.parent.symlink_to(outside)
        return res

    monkeypatch.setattr(os, "stat", swap_after_lstat)

    with caplog.at_level(logging.WARNING, logger="robomp.git_ops"):
        assert _delete_bad_refs(pool, "fatal: bad object refs/heads/farm/p\n") is False

    assert swapped, "the swap never ran"
    assert packed.read_bytes() == before_packed, "the repair dropped the packed entry after the swap"
    assert reflog.read_bytes() == before_reflog
    assert (parked / "p").read_text(encoding="utf-8") == "1" * 40 + "\n"
    assert (outside / "p").read_text(encoding="utf-8") == "2" * 40 + "\n"
    assert any(r.getMessage() == "failed to delete invalid git ref during fetch repair" for r in caplog.records), (
        "the swapped link at the ref's directory was not logged"
    )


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


def _fake_registration(pool: Path, name: str, worktree: Path | str) -> Path:
    """A `worktrees/<name>` entry in ``pool`` (a dir holding `.git/`) whose `gitdir` names ``worktree``, as git writes it."""
    admin = pool / ".git" / "worktrees" / name
    admin.mkdir(parents=True)
    (admin / "gitdir").write_bytes(os.fsencode(worktree) + b"/.git\n")
    return admin


def _fake_pool_workspace(mgr: SandboxManager, number: int) -> tuple[Path, Path, Path]:
    """A workspace root, its checkout path and a pool marked as a real clone, without git."""
    ws_root = mgr.workspace_root("o/r", number)
    ws_root.mkdir(parents=True)
    pool = mgr.pool_path("o/r")
    (pool / ".git").mkdir(parents=True, exist_ok=True)  # mark as a real git pool for the cleanup gate
    return ws_root, ws_root / "repo", pool


def _no_git(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
    pytest.fail(f"remove_workspace ran git: {cmd}")


def test_remove_workspace_removes_a_present_checkout_without_git(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A present checkout goes with the workspace root, and its registration with
    # the sweep under that root. git never runs: it would check the path and
    # then open it again, following a link the agent swaps in between.
    mgr = SandboxManager(tmp_path)
    ws_root, repo_dir, pool = _fake_pool_workspace(mgr, 7)
    repo_dir.mkdir()  # the checkout is present on entry
    own = _fake_registration(pool, "repo", repo_dir)
    elsewhere = _fake_registration(pool, "elsewhere", tmp_path / "elsewhere" / "repo")  # dead, not this workspace's
    live = tmp_path / "live" / "repo"
    live.mkdir(parents=True)
    live_admin = _fake_registration(pool, "live", live)
    monkeypatch.setattr("robomp.sandbox._safe_run", _no_git)

    mgr.remove_workspace(repo="o/r", number=7)

    assert not repo_dir.exists() and not ws_root.exists()
    assert not own.exists(), "the checkout's registration was left"
    assert elsewhere.exists() and live_admin.exists(), "another workspace's registration was dropped"


def test_remove_workspace_drops_nothing_when_no_registration_is_left(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # With no registration left for this checkout, the cleanup runs no git,
    # deletes no other entry and does not fail.
    mgr = SandboxManager(tmp_path)
    ws_root, _repo_dir, pool = _fake_pool_workspace(mgr, 11)  # checkout gone, workspace root left
    elsewhere = _fake_registration(pool, "elsewhere", tmp_path / "elsewhere" / "repo")

    calls: list[list[str]] = []

    def fake_safe_run(cmd, **k):
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 128, "", "fatal: not a working tree")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="o/r", number=11)

    assert calls == []
    assert elsewhere.exists()
    assert not ws_root.exists()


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
    pool = tmp_path / "pool"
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
    pool = tmp_path / "pool"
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


def _worktree_entry(pool: Path, path: Path) -> list[str] | None:
    """The `git worktree list --porcelain` lines of ``path``'s registration in ``pool``, or None."""
    listed = subprocess.run(
        ["git", "-C", str(pool), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    for block in listed.split("\n\n"):
        lines = block.splitlines()
        if lines and lines[0] == f"worktree {path}":
            return lines
    return None


_TEST_LOCK_REASON = "test lock"
_TEST_LOCKED = f"locked {_TEST_LOCK_REASON}"


def _worktree_state(pool: Path, path: Path) -> str:
    """`absent`, `unlocked`, or the `locked <reason>` line of ``path``'s registration in ``pool``."""
    entry = _worktree_entry(pool, path)
    if entry is None:
        return "absent"
    return next((line for line in entry if line.startswith("locked")), "unlocked")


def _set_worktree_lock(pool: Path, path: Path, *, locked: bool) -> None:
    """Leave ``path``'s registration locked by this test, or unlocked, whatever the `git` that added it did.

    The lock carries the test's own reason, so a `git` wrapper that treats its
    own lock specially leaves it to git.
    """
    state = _worktree_state(pool, path)
    assert state != "absent", f"{path} is not registered in {pool}"
    if state != "unlocked":
        _git(["-C", str(pool), "worktree", "unlock", str(path)], cwd=pool)
    if locked:
        _git(["-C", str(pool), "worktree", "lock", "--reason", _TEST_LOCK_REASON, str(path)], cwd=pool)
    assert _worktree_state(pool, path) == (_TEST_LOCKED if locked else "unlocked")


def _ensure_test_workspace(mgr: SandboxManager, number: int, upstream_repo: Path) -> Workspace:
    return mgr.ensure_workspace(
        repo="octo/widget",
        number=number,
        title="t",
        clone_url=str(upstream_repo),
        default_branch="main",
        author_name="robomp-bot",
        author_email="robomp-bot@example.invalid",
    )


@pytest.mark.parametrize("locked", [False, True], ids=["unlocked", "locked"])
def test_remove_workspace_real_git_clears_dangling_registration(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch, locked: bool
) -> None:
    # Integration guard: the other cleanup tests use fake admin entries, so
    # REAL git never reads what the drop leaves. Here we build a real workspace
    # (real pool clone + real worktree registration) and run remove_workspace.
    # The registration must actually be gone afterward, and a fresh add at the
    # same path must succeed — the real integration risk. A `git` wrapper on
    # PATH may lock every `git worktree add`, so the test sets the lock state
    # itself: both states must end with the path reusable. Another dead
    # registration in the pool is not this workspace's to drop.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 21, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    repo_dir = ws.repo_dir
    assert repo_dir.exists()
    _set_worktree_lock(pool, repo_dir, locked=locked)
    bystander = tmp_path / "bystander" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--detach", str(bystander), "HEAD"], cwd=pool)
    shutil.rmtree(bystander)
    monkeypatch.setattr("robomp.sandbox._safe_run", _no_git)

    mgr.remove_workspace(repo="octo/widget", number=21)

    assert _worktree_entry(pool, repo_dir) is None
    assert _worktree_state(pool, bystander) != "absent"
    # The path is genuinely reusable again — the actual failure the fix prevents.
    _git(["-C", str(pool), "worktree", "add", "--detach", str(repo_dir), "HEAD"], cwd=pool)
    assert repo_dir.exists()


def test_worktree_add_failure_clears_locked_registration(tmp_path: Path, upstream_repo: Path) -> None:
    # A killed `git worktree add --lock` (the lock can come from a wrapper on
    # PATH) leaves a locked registration; the failed retry then deletes its
    # checkout. The cleanup must still drop that registration, or every later
    # retry fails on the same path, and must leave every other one alone.
    import robomp.sandbox as s

    pool = tmp_path / "pool"
    _git(["clone", str(upstream_repo), str(pool)], cwd=tmp_path)
    repo_dir = tmp_path / "ws" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--lock", "--detach", str(repo_dir), "HEAD"], cwd=tmp_path)
    _set_worktree_lock(pool, repo_dir, locked=True)
    bystander = tmp_path / "bystander" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--detach", str(bystander), "HEAD"], cwd=tmp_path)
    shutil.rmtree(bystander)

    with pytest.raises(GitCommandError):
        s._worktree_add(["git", "worktree", "add", "--detach", str(repo_dir), "HEAD"], pool=pool, repo_dir=repo_dir)

    assert not repo_dir.exists()
    assert _worktree_entry(pool, repo_dir) is None
    assert _worktree_state(pool, bystander) != "absent"
    _git(["-C", str(pool), "worktree", "add", "--detach", str(repo_dir), "HEAD"], cwd=pool)
    assert repo_dir.exists()


def test_drop_worktree_registration_leaves_the_target_of_a_symlink_alone(tmp_path: Path, upstream_repo: Path) -> None:
    # A link left where a checkout was names, to git, the worktree it points at;
    # the cleanup must not drop, unlock or delete that worktree.
    from robomp.safe_fs import drop_worktree_registration

    pool = tmp_path / "pool"
    _git(["clone", str(upstream_repo), str(pool)], cwd=tmp_path)
    other = tmp_path / "other" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--detach", str(other), "HEAD"], cwd=tmp_path)
    _set_worktree_lock(pool, other, locked=True)
    link = tmp_path / "ws" / "repo"
    link.parent.mkdir()
    link.symlink_to(other)

    drop_worktree_registration(link, pool)

    assert _worktree_state(pool, other) == _TEST_LOCKED
    assert (other / "README.md").is_file()


def test_drop_worktree_registration_reads_a_relative_path_from_the_process_cwd(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # git runs with the pool as its cwd, where a relative path names another,
    # live worktree; the cleanup must leave that one alone.
    from robomp.safe_fs import drop_worktree_registration

    pool = tmp_path / "pool"
    _git(["clone", str(upstream_repo), str(pool)], cwd=tmp_path)
    inside_pool = pool / "ws" / "repo"
    _git(["-C", str(pool), "worktree", "add", "--detach", "ws/repo", "HEAD"], cwd=tmp_path)
    _set_worktree_lock(pool, inside_pool, locked=True)
    (tmp_path / "proc").mkdir()
    monkeypatch.chdir(tmp_path / "proc")

    drop_worktree_registration(Path("ws/repo"), pool)

    assert _worktree_state(pool, inside_pool) == _TEST_LOCKED
    assert (inside_pool / "README.md").is_file()


@pytest.mark.parametrize("locked", [False, True], ids=["target-unlocked", "target-locked"])
def test_remove_workspace_leaves_the_target_of_a_symlinked_checkout_alone(
    tmp_path: Path, upstream_repo: Path, locked: bool
) -> None:
    # The workspace is the agent's to change: it can replace its checkout with a
    # link to another workspace's. Removing the first workspace must not delete,
    # unlock or unregister the second.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_a = _ensure_test_workspace(mgr, 21, upstream_repo)
    ws_b = _ensure_test_workspace(mgr, 22, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    (ws_b.repo_dir / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")
    _set_worktree_lock(pool, ws_b.repo_dir, locked=locked)
    # A's checkout and registration are gone, and a link to B's checkout is in its place.
    _git(["-C", str(pool), "worktree", "remove", "--force", "--force", str(ws_a.repo_dir)], cwd=pool)
    ws_a.repo_dir.symlink_to(ws_b.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=21)

    assert (ws_b.repo_dir / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert _worktree_state(pool, ws_b.repo_dir) == (_TEST_LOCKED if locked else "unlocked")
    assert not os.path.lexists(ws_a.root)


def test_sandbox_manager_with_a_relative_root_keeps_worktrees_out_of_the_pool(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Every worktree is added with the pool as git's cwd; a relative root would
    # make git put it inside the pool.
    monkeypatch.chdir(tmp_path)
    mgr = SandboxManager(Path("workspaces"))

    ws = _ensure_test_workspace(mgr, 21, upstream_repo)

    expected = Path.cwd() / "workspaces" / workspace_key("octo/widget", 21) / "repo"
    pool = Path.cwd() / "workspaces" / "_pool" / "octo__widget"
    assert ws.repo_dir == expected
    assert (expected / "README.md").is_file()
    assert _worktree_state(pool, expected) != "absent"
    assert not (pool / "workspaces").exists()


def _admin(checkout: Path) -> Path:
    """The pool's `worktrees/<id>` entry a checkout's `.git` file names."""
    return Path((checkout / ".git").read_text(encoding="utf-8").split("gitdir:", 1)[1].strip())


def _registrations_of(pool: Path, checkout: Path) -> list[Path]:
    """Every `worktrees/<id>` entry of ``pool`` whose `gitdir` names ``checkout``, read as bytes.

    Git removes `worktrees/` itself with its last entry: then there are none.
    """
    worktrees = pool / ".git" / "worktrees"
    if not worktrees.is_dir():
        return []
    want = os.fsencode(checkout) + b"/.git"
    return [entry for entry in worktrees.iterdir() if (entry / "gitdir").read_bytes().rstrip(b"\r\n") == want]


def test_remove_workspace_leaves_another_workspace_a_dotdot_registration_names(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # The agent in workspace A owns A's root and can write the pool's admin
    # entries: it links `A/L` to B's checkout and points B's registration at
    # `<A>/L/../repo`, which the kernel and git resolve to B's checkout and
    # `os.path.abspath` reads as `<A>/repo`. Removing A must not delete B's
    # checkout or its uncommitted work, locked or not.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_a = _ensure_test_workspace(mgr, 1, upstream_repo)
    ws_b = _ensure_test_workspace(mgr, 2, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    (ws_b.repo_dir / "uncommitted.txt").write_text("work in progress\n", encoding="utf-8")
    _set_worktree_lock(pool, ws_b.repo_dir, locked=True)
    a_admin, b_admin = _admin(ws_a.repo_dir), _admin(ws_b.repo_dir)
    (ws_a.root / "L").symlink_to(ws_b.repo_dir)
    (b_admin / "gitdir").write_text(f"{ws_a.root}/L/../repo/.git\n", encoding="utf-8")
    shutil.rmtree(a_admin)
    shutil.rmtree(ws_a.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert (ws_b.repo_dir / "uncommitted.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert (ws_b.repo_dir / "README.md").is_file()
    assert not os.path.lexists(ws_a.root)


@pytest.mark.parametrize("bad_lock", ["directory", "dangling-link"])
def test_remove_workspace_is_not_stopped_by_another_entry_with_an_unreadable_lock(
    tmp_path: Path, upstream_repo: Path, bad_lock: str
) -> None:
    # Any agent can corrupt its own admin entry in the shared pool; `git
    # worktree list` then fails for the whole pool. Another workspace's cleanup
    # must still drop its own registration and finish.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_a = _ensure_test_workspace(mgr, 1, upstream_repo)
    ws_c = _ensure_test_workspace(mgr, 3, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    _set_worktree_lock(pool, ws_a.repo_dir, locked=False)
    lock = _admin(ws_a.repo_dir) / "locked"
    if bad_lock == "directory":
        lock.mkdir()
    else:
        lock.symlink_to(tmp_path / "nowhere")
    c_admin = _admin(ws_c.repo_dir)
    shutil.rmtree(ws_c.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=3)

    assert not c_admin.exists()
    assert not ws_c.root.exists()


def test_remove_workspace_is_not_stopped_by_a_worktree_path_that_is_not_utf8(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # A path is bytes to git and the kernel; one that is not UTF-8 in the pool
    # must not stop another workspace's cleanup.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_a = _ensure_test_workspace(mgr, 1, upstream_repo)
    ws_c = _ensure_test_workspace(mgr, 3, upstream_repo)
    odd = os.fsencode(tmp_path / "extra-") + b"\xff"
    subprocess.run(
        [b"git", b"-C", os.fsencode(ws_a.repo_dir), b"worktree", b"add", b"-q", b"--detach", odd, b"HEAD"],
        check=True,
        capture_output=True,
    )
    c_admin = _admin(ws_c.repo_dir)
    shutil.rmtree(ws_c.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=3)

    assert not c_admin.exists()
    assert os.path.isdir(odd), "the live worktree with the odd path was touched"


def test_remove_workspace_is_not_stopped_by_a_path_that_reads_as_a_listing_line(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # `str.splitlines` splits at `\x1c`, so a path holding `\x1cworktree <A>/repo`
    # reads as a registration of A's checkout in `git worktree list`. A's
    # cleanup must not act on it, and must finish.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_a = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    injected = Path(f"{tmp_path / 'inj'}\x1cworktree {ws_a.repo_dir}")
    _git(["-C", str(ws_a.repo_dir), "worktree", "add", "-q", "--detach", str(injected), "HEAD"], cwd=pool)
    shutil.rmtree(_admin(ws_a.repo_dir))
    shutil.rmtree(ws_a.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert not ws_a.root.exists()
    assert (injected / "README.md").is_file(), "the live injected worktree was touched"


def test_remove_workspace_drops_registrations_of_worktrees_inside_the_workspace(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # A worktree the agent added inside its own workspace goes with the
    # workspace root; its registration, still holding the issue branch, must go
    # too, or every later add of that branch fails.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    _git(["-C", str(ws.repo_dir), "switch", "-q", "--detach"], cwd=pool)
    _git(["-C", str(ws.repo_dir), "worktree", "add", "-q", str(ws.root / ".omp-tmp" / "sub"), ws.branch], cwd=pool)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert _ensure_test_workspace(mgr, 1, upstream_repo).repo_dir.is_dir()


@pytest.mark.parametrize("root_kind", ["dotdot", "symlink"])
def test_remove_workspace_drops_its_registration_under_a_root_reached_through_a_link(
    tmp_path: Path, upstream_repo: Path, root_kind: str
) -> None:
    # git registers the resolved path; the cleanup must find it whatever links
    # the configured root goes through, `<link>/..` included.
    (tmp_path / "deep" / "sub").mkdir(parents=True)
    (tmp_path / "link").symlink_to(tmp_path / "deep" / "sub")
    (tmp_path / "real").mkdir()
    (tmp_path / "symroot").symlink_to(tmp_path / "real")
    root = {"dotdot": tmp_path / "link" / ".." / "ws", "symlink": tmp_path / "symroot" / "ws"}[root_kind]
    mgr = SandboxManager(root)
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    resolved = Path(os.path.realpath(ws.repo_dir))
    assert _registrations_of(pool, resolved), "precondition: git registered the resolved path"
    shutil.rmtree(ws.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert _registrations_of(pool, resolved) == []
    assert _ensure_test_workspace(mgr, 1, upstream_repo).repo_dir.is_dir()


def test_remove_workspace_drops_its_registration_whatever_decoys_link_to_its_root(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # Dead registrations whose parent is a link to A's root resolve to A's
    # checkout too. A's own registration must go with them, and the next add
    # at A's path must succeed.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    for k in range(8):
        decoy = tmp_path / f"decoy{k}"
        decoy.mkdir()
        _git(["-C", str(ws.repo_dir), "worktree", "add", "-q", "--detach", str(decoy / "repo"), "HEAD"], cwd=pool)
        shutil.rmtree(decoy)
        decoy.symlink_to(ws.root)
    own = _admin(ws.repo_dir)
    shutil.rmtree(ws.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert not own.exists()
    assert _ensure_test_workspace(mgr, 1, upstream_repo).repo_dir.is_dir()


def test_remove_workspace_drops_every_registration_of_its_checkout(tmp_path: Path, upstream_repo: Path) -> None:
    # A copied admin entry gives one path two registrations; both must go, or
    # the next add at that path fails.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    own = _admin(ws.repo_dir)
    copy = own.parent / "copy-of-own"
    shutil.copytree(own, copy)
    shutil.rmtree(ws.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert not own.exists() and not copy.exists()
    assert _ensure_test_workspace(mgr, 1, upstream_repo).repo_dir.is_dir()


def test_remove_workspace_deletes_nothing_a_link_at_worktrees_names(tmp_path: Path, upstream_repo: Path) -> None:
    # With slot isolation on, the agent can write the pool's git directory and
    # replace `worktrees` with a link to any directory. Removing its workspace
    # must delete nothing there.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    worktrees = mgr.pool_path("octo/widget") / ".git" / "worktrees"
    outside = tmp_path / "outside"
    (outside / "important-dir").mkdir(parents=True)
    (outside / "important-dir" / "important.txt").write_text("not a registration\n", encoding="utf-8")
    worktrees.rename(worktrees.with_name("worktrees-parked"))
    worktrees.symlink_to(outside)
    shutil.rmtree(ws.repo_dir)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert (outside / "important-dir" / "important.txt").read_text(encoding="utf-8") == "not a registration\n"
    assert not ws.root.exists()


def test_remove_workspace_deletes_nothing_a_link_swapped_in_for_worktrees_names(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Same agent, later: when the cleanup starts to delete its dead
    # registration, `worktrees` becomes a link to a directory outside the pool
    # holding a directory of that entry's name. That directory must stay.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    own = _admin(ws.repo_dir)
    worktrees = own.parent
    outside = tmp_path / "outside"
    (outside / own.name).mkdir(parents=True)
    (outside / own.name / "important.txt").write_text("not a registration\n", encoding="utf-8")
    real_rmtree = shutil.rmtree
    swapped: list[bool] = []

    def rmtree(path: Any, *args: Any, **kwargs: Any) -> None:
        if not swapped and os.path.basename(os.fspath(path)) == own.name:
            swapped.append(True)
            worktrees.rename(worktrees.with_name("worktrees-parked"))
            worktrees.symlink_to(outside)
        real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr("robomp.safe_fs.shutil.rmtree", rmtree)

    mgr.remove_workspace(repo="octo/widget", number=1)

    assert swapped, "the cleanup deleted no registration"
    assert (outside / own.name / "important.txt").read_text(encoding="utf-8") == "not a registration\n"


def test_ensure_workspace_moves_aside_a_checkout_the_fetch_repair_dropped_and_adds_a_new_one(
    tmp_path: Path, upstream_repo: Path, caplog: pytest.LogCaptureFixture
) -> None:
    # The fetch repair drops the registration of a worktree on a bad ref and
    # keeps its checkout, where git cannot run any more. The next resume must
    # not stall the issue: it moves that checkout, with its files, to
    # `repo.stranded`, logs both paths, and adds a new checkout on the
    # workspace's branch.
    from robomp.git_ops import _delete_bad_refs

    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    _set_worktree_lock(pool, ws.repo_dir, locked=False)
    (ws.repo_dir / "work.txt").write_text("work in progress\n", encoding="utf-8")
    assert _delete_bad_refs(pool, f"fatal: bad object refs/heads/{ws.branch}\n") is True

    with caplog.at_level(logging.WARNING, logger="robomp.sandbox"):
        again = _ensure_test_workspace(mgr, 1, upstream_repo)

    kept = ws.root / "repo.stranded"
    assert (kept / "work.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert (again.repo_dir, again.branch) == (ws.repo_dir, ws.branch)
    head = subprocess.run(
        ["git", "-C", str(again.repo_dir), "symbolic-ref", "--short", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert head.stdout.strip() == ws.branch
    assert not (again.repo_dir / "work.txt").exists()
    moved = [r for r in caplog.records if r.getMessage() == "moved aside a checkout with no registration of its own"]
    assert len(moved) == 1
    assert moved[0].checkout == str(ws.repo_dir) and os.path.samefile(moved[0].kept_at, kept)


@pytest.mark.parametrize("dropped", ["issue-workspace", "release-workspace"])
def test_ensure_workspace_moves_aside_a_checkout_whose_registration_id_another_checkout_took(
    tmp_path: Path, upstream_repo: Path, dropped: str
) -> None:
    # Every checkout is named `repo`, and `git worktree add` takes the first
    # free registration id. Once the fetch repair drops B's registration, the
    # next workspace C takes B's id, and B's `.git` then names C's
    # registration. B's next run must move B's checkout aside and add a new
    # one, and leave C as it was.
    from robomp.git_ops import _delete_bad_refs

    mgr = SandboxManager(tmp_path / "workspaces")
    pool = mgr.pool_path("octo/widget")
    release = {
        "repo": "octo/widget",
        "clone_url": str(upstream_repo),
        "default_branch": "main",
        "tag": "v1",
        "author_name": "robomp-bot",
        "author_email": "robomp-bot@example.invalid",
    }
    if dropped == "issue-workspace":
        b = _ensure_test_workspace(mgr, 1, upstream_repo)
    else:
        b = mgr.ensure_release_workspace(**release)  # type: ignore[arg-type]
    _set_worktree_lock(pool, b.repo_dir, locked=False)
    b_id = _admin(b.repo_dir).name
    (b.repo_dir / "work.txt").write_text("B's work\n", encoding="utf-8")
    assert _delete_bad_refs(pool, f"fatal: bad object refs/heads/{b.branch}\n") is True
    c = _ensure_test_workspace(mgr, 2, upstream_repo)
    assert _admin(c.repo_dir).name == b_id, "precondition: C took B's freed registration id"
    (c.repo_dir / "work.txt").write_text("C's work\n", encoding="utf-8")

    if dropped == "issue-workspace":
        again = _ensure_test_workspace(mgr, 1, upstream_repo)
    else:
        again = mgr.ensure_release_workspace(**release)  # type: ignore[arg-type]

    assert (_admin(c.repo_dir) / "HEAD").read_text(encoding="utf-8") == f"ref: refs/heads/{c.branch}\n"
    assert (c.repo_dir / "work.txt").read_text(encoding="utf-8") == "C's work\n"
    assert (b.root / "repo.stranded" / "work.txt").read_text(encoding="utf-8") == "B's work\n"
    assert _admin(again.repo_dir) != _admin(c.repo_dir)
    assert (_admin(again.repo_dir) / "HEAD").read_text(encoding="utf-8") == f"ref: refs/heads/{again.branch}\n"


def test_ensure_workspace_moves_a_link_at_repo_aside_and_leaves_what_it_names(
    tmp_path: Path, upstream_repo: Path
) -> None:
    # The workspace is the agent's to change: it can replace `repo` with a
    # link to another workspace's checkout. The resume must move the link
    # itself aside, leave the checkout it names as it was, and add a new
    # checkout of its own.
    mgr = SandboxManager(tmp_path / "workspaces")
    a = _ensure_test_workspace(mgr, 1, upstream_repo)
    b = _ensure_test_workspace(mgr, 2, upstream_repo)
    (b.repo_dir / "work.txt").write_text("B's work\n", encoding="utf-8")
    b_admin = _admin(b.repo_dir)
    b_head = (b_admin / "HEAD").read_bytes()
    shutil.rmtree(a.repo_dir)
    a.repo_dir.symlink_to(b.repo_dir)

    again = _ensure_test_workspace(mgr, 1, upstream_repo)

    kept = a.root / "repo.stranded"
    assert kept.is_symlink() and os.readlink(kept) == str(b.repo_dir)
    assert (b.repo_dir / "work.txt").read_text(encoding="utf-8") == "B's work\n"
    assert (b_admin / "HEAD").read_bytes() == b_head
    assert (b.repo_dir / ".git").is_file() and not (b.repo_dir / ".git.stranded").exists(), "B's .git was renamed"
    assert not again.repo_dir.is_symlink() and again.repo_dir.is_dir()
    assert _admin(again.repo_dir) != b_admin
    assert (_admin(again.repo_dir) / "HEAD").read_text(encoding="utf-8") == f"ref: refs/heads/{again.branch}\n"


def test_ensure_workspace_leaves_no_git_pointer_in_a_stranded_checkout(tmp_path: Path, upstream_repo: Path) -> None:
    # B's moved checkout keeps the `.git` file that names `worktrees/<id>`,
    # an id C has since taken: git run there would work on C's branch and
    # index. The move renames that `.git` to `.git.stranded`, so git finds no
    # repository there, and the old pointer is kept.
    from robomp.git_ops import _delete_bad_refs

    mgr = SandboxManager(tmp_path / "workspaces")
    pool = mgr.pool_path("octo/widget")
    b = _ensure_test_workspace(mgr, 1, upstream_repo)
    _set_worktree_lock(pool, b.repo_dir, locked=False)
    pointer = (b.repo_dir / ".git").read_bytes()
    assert _delete_bad_refs(pool, f"fatal: bad object refs/heads/{b.branch}\n") is True
    c = _ensure_test_workspace(mgr, 2, upstream_repo)
    assert f"gitdir: {_admin(c.repo_dir)}".encode() in pointer, "precondition: C took B's freed registration id"
    (c.repo_dir / "work.txt").write_text("C's work\n", encoding="utf-8")

    _ensure_test_workspace(mgr, 1, upstream_repo)

    kept = b.root / "repo.stranded"
    run = subprocess.run(
        ["git", "-C", str(kept), "status", "--porcelain", "--branch"],
        capture_output=True,
        text=True,
        env=os.environ | {"GIT_CEILING_DIRECTORIES": os.path.realpath(b.root)},
    )
    assert c.branch not in run.stdout, f"git in the stranded checkout works on C's branch: {run.stdout}"
    assert run.returncode != 0 and "not a git repository" in run.stderr, run.stdout + run.stderr
    assert (kept / ".git.stranded").read_bytes() == pointer
    assert not os.path.lexists(kept / ".git")


def test_reclaim_caches_leaves_a_stranded_checkout_and_takes_an_older_one(tmp_path: Path, upstream_repo: Path) -> None:
    # A checkout moved aside keeps its files until the workspace is removed:
    # the cache reclaim must not delete them, its `node_modules` included.
    # One is kept: when a second checkout is moved aside, the older one goes
    # to the reclaim's trash.
    from robomp.git_ops import _delete_bad_refs

    mgr = SandboxManager(tmp_path / "workspaces")
    pool = mgr.pool_path("octo/widget")
    for work in ("first", "second"):
        ws = _ensure_test_workspace(mgr, 1, upstream_repo)
        _set_worktree_lock(pool, ws.repo_dir, locked=False)
        (ws.repo_dir / "work.txt").write_text(f"{work} work\n", encoding="utf-8")
        (ws.repo_dir / "node_modules" / "dep").mkdir(parents=True)
        assert _delete_bad_refs(pool, f"fatal: bad object refs/heads/{ws.branch}\n") is True
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    kept = ws.root / "repo.stranded"

    mgr.reclaim_workspace_caches(repo="octo/widget", number=1)

    assert (kept / "work.txt").read_text(encoding="utf-8") == "second work\n"
    assert (kept / "node_modules" / "dep").is_dir()
    assert [path.read_text(encoding="utf-8") for path in ws.root.rglob("work.txt")] == ["second work\n"]
    assert [path.name for path in ws.root.iterdir() if path.name.startswith(".trash-")] == []


def test_ensure_workspace_names_the_cause_when_it_cannot_move_the_checkout_aside(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The error is left for what the move cannot fix: here the rename fails.
    # The resume must say why and how to recover, and leave the checkout and
    # its files where they are.
    from robomp.git_ops import _delete_bad_refs

    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    _set_worktree_lock(pool, ws.repo_dir, locked=False)
    (ws.repo_dir / "work.txt").write_text("work in progress\n", encoding="utf-8")
    assert _delete_bad_refs(pool, f"fatal: bad object refs/heads/{ws.branch}\n") is True
    real_rename = os.rename

    def rename(src: Any, dst: Any, *args: Any, **kwargs: Any) -> None:
        if (src, dst) == ("repo", "repo.stranded"):
            raise PermissionError(13, "Permission denied", src)
        real_rename(src, dst, *args, **kwargs)

    monkeypatch.setattr(os, "rename", rename)

    with pytest.raises(RuntimeError, match=r"a registration that is gone, and it cannot be moved aside .*Remove the"):
        _ensure_test_workspace(mgr, 1, upstream_repo)
    assert (ws.repo_dir / "work.txt").read_text(encoding="utf-8") == "work in progress\n"
    assert not (ws.root / "repo.stranded").exists()


def test_worktree_cleanup_runs_no_git_once_the_checkout_is_gone(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Git's own `worktree remove --force --force <path>` checks for the path
    # twice, and a link made between the checks is followed into another
    # worktree. Once a checkout is gone the cleanup must run no git at all:
    # neither `remove_workspace` nor a failed add's cleanup.
    import robomp.sandbox as s

    mgr = SandboxManager(tmp_path / "workspaces")
    ws = _ensure_test_workspace(mgr, 1, upstream_repo)
    pool = mgr.pool_path("octo/widget")
    shutil.rmtree(ws.repo_dir)
    argv: list[list[str]] = []
    real_run = subprocess.run

    def spy(cmd: Any, *args: object, **kwargs: object) -> subprocess.CompletedProcess[Any]:
        argv.append([os.fsdecode(part) for part in cmd])
        return real_run(cmd, *args, **kwargs)  # type: ignore[call-overload]

    monkeypatch.setattr(subprocess, "run", spy)

    mgr.remove_workspace(repo="octo/widget", number=1)
    assert argv == []

    repo_dir = tmp_path / "ws" / "repo"
    real_run(["git", "-C", str(pool), "worktree", "add", "--lock", "--detach", str(repo_dir), "HEAD"], check=True)
    with pytest.raises(GitCommandError):
        s._worktree_add(["git", "worktree", "add", "--detach", str(repo_dir), "HEAD"], pool=pool, repo_dir=repo_dir)
    assert argv == [["git", "worktree", "add", "--detach", str(repo_dir), "HEAD"]]
    assert _worktree_entry(pool, repo_dir) is None


def test_worktree_add_cleans_partial_state_on_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # A `git worktree add` killed mid-op (124) or otherwise failing must leave no
    # partial checkout and no dangling registration, or the event retry poisons
    # itself on the same path.
    import robomp.sandbox as s

    pool = tmp_path / "pool"
    (pool / ".git").mkdir(parents=True)
    repo_dir = tmp_path / "ws" / "repo"
    repo_dir.mkdir(parents=True)
    (repo_dir / "leftover").write_text("partial", encoding="utf-8")
    own = _fake_registration(pool, "repo", repo_dir)

    def boom_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        raise s.GitCommandError(cmd, 124, "", "timed out")

    monkeypatch.setattr("robomp.sandbox._run", boom_run)

    with pytest.raises(GitCommandError) as exc:
        s._worktree_add(["git", "worktree", "add", str(repo_dir), "main"], pool=pool, repo_dir=repo_dir)

    assert exc.value.returncode == 124  # the original add failure is surfaced
    assert not repo_dir.exists()  # partial checkout removed
    assert not own.exists()  # its registration dropped


def _failing_rmtree_under(root: Path) -> Callable[..., None]:
    """`shutil.rmtree` that fails for every path under ``root`` and works elsewhere.

    A name in a descriptor (``dir_fd``) is under ``root`` when the descriptor
    is for ``root`` itself.
    """
    real_rmtree = shutil.rmtree

    def rmtree(path: str | os.PathLike[str], *args: Any, dir_fd: int | None = None, **kwargs: Any) -> None:
        if dir_fd is None:
            under = Path(path).is_relative_to(root)
        else:
            under = os.path.samestat(os.fstat(dir_fd), root.stat())
        if under:
            raise PermissionError(13, "Permission denied", str(path))
        real_rmtree(path, *args, dir_fd=dir_fd, **kwargs)

    return rmtree


def test_worktree_add_raises_drop_failure_chained_from_add_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # If dropping the registration ALSO fails, that failure must be raised (a
    # dangling registration left behind is what poisons the retry) — chained
    # from the original add error so the root cause is not lost.
    import robomp.sandbox as s

    pool = tmp_path / "pool"
    (pool / ".git").mkdir(parents=True)
    repo_dir = tmp_path / "ws" / "repo"
    repo_dir.mkdir(parents=True)
    own = _fake_registration(pool, "repo", repo_dir)

    add_err = s.GitCommandError(["git", "worktree", "add"], 1, "", "add failed")

    def boom_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        raise add_err

    monkeypatch.setattr("robomp.sandbox._run", boom_run)
    monkeypatch.setattr("robomp.safe_fs.shutil.rmtree", _failing_rmtree_under(pool / ".git" / "worktrees"))

    with pytest.raises(s.RegistrationDropError) as exc:
        s._worktree_add(["git", "worktree", "add", str(repo_dir), "main"], pool=pool, repo_dir=repo_dir)

    assert str(exc.value).startswith(f"could not drop the registration of {repo_dir}: ")  # the DROP failure
    assert str(own) in str(exc.value)
    assert exc.value.__cause__ is add_err  # chained from the add error


@pytest.mark.parametrize("entry", ["no-gitdir", "relative-gitdir-of-a-live-worktree", "not-dot-git"])
def test_worktree_add_failure_keeps_registrations_it_cannot_resolve(
    tmp_path: Path, upstream_repo: Path, monkeypatch: pytest.MonkeyPatch, entry: str
) -> None:
    # A failed add's cleanup drops only the registration of its own path, and
    # keeps every other: one whose `gitdir` is missing or not a `.git` path,
    # which robomp cannot resolve without guessing, and one whose `gitdir` is
    # relative (git 2.48's `worktree.useRelativePaths`), which resolves from
    # its own directory to a live worktree. A pool-wide `git worktree prune`
    # deletes them, a live worktree's included.
    import robomp.sandbox as s

    pool = tmp_path / "pool"
    _git(["clone", str(upstream_repo), str(pool)], cwd=tmp_path)
    repo_dir = tmp_path / "ws" / "repo"
    repo_dir.mkdir(parents=True)
    own = _fake_registration(pool, "repo", repo_dir)
    if entry == "relative-gitdir-of-a-live-worktree":
        live = tmp_path / "live" / "repo"
        _git(["-C", str(pool), "worktree", "add", "-q", "--detach", str(live), "HEAD"], cwd=pool)
        kept = _admin(live)
        (kept / "gitdir").write_text(f"{os.path.relpath(live / '.git', kept)}\n", encoding="utf-8")
    else:
        kept = pool / ".git" / "worktrees" / entry
        kept.mkdir()
        if entry == "not-dot-git":
            (kept / "gitdir").write_text(f"{repo_dir}/elsewhere\n", encoding="utf-8")

    def boom_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        raise s.GitCommandError(cmd, 1, "", "add failed")

    monkeypatch.setattr("robomp.sandbox._run", boom_run)

    with pytest.raises(GitCommandError):
        s._worktree_add(["git", "worktree", "add", str(repo_dir), "main"], pool=pool, repo_dir=repo_dir)

    assert not own.exists()
    assert kept.is_dir(), f"the {entry} entry was deleted"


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


def test_remove_workspace_raises_when_dropping_the_registration_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Dropping the registration is the step that clears it. If that ITSELF
    # fails, remove_workspace must raise so the cleanup event retries — not
    # record success while stale metadata still blocks the next add. The
    # workspace root is removed first all the same.
    from robomp.safe_fs import RegistrationDropError

    mgr = SandboxManager(tmp_path)
    ws_root, repo_dir, pool = _fake_pool_workspace(mgr, 31)
    repo_dir.mkdir()
    own = _fake_registration(pool, "repo", repo_dir)
    monkeypatch.setattr("robomp.sandbox._safe_run", _no_git)
    monkeypatch.setattr("robomp.safe_fs.shutil.rmtree", _failing_rmtree_under(pool / ".git" / "worktrees"))

    with pytest.raises(RegistrationDropError) as exc:
        mgr.remove_workspace(repo="o/r", number=31)
    assert str(own) in str(exc.value)
    assert own.exists()
    assert not ws_root.exists()


def test_remove_workspace_keeps_registrations_it_cannot_resolve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # An entry whose `gitdir` is missing, relative (git 2.48's
    # `worktree.useRelativePaths`) or not a `.git` path cannot be resolved
    # without guessing; it is kept, and the workspace's own entry still goes.
    mgr = SandboxManager(tmp_path)
    ws_root, repo_dir, pool = _fake_pool_workspace(mgr, 32)
    own = _fake_registration(pool, "repo", repo_dir)
    worktrees = pool / ".git" / "worktrees"
    no_gitdir = worktrees / "no-gitdir"
    no_gitdir.mkdir()
    relative = worktrees / "relative"
    relative.mkdir()
    (relative / "gitdir").write_text(f"../../{ws_root.name}/repo/.git\n", encoding="utf-8")
    not_dot_git = worktrees / "not-dot-git"
    not_dot_git.mkdir()
    (not_dot_git / "gitdir").write_text(f"{repo_dir}/elsewhere\n", encoding="utf-8")
    monkeypatch.setattr("robomp.sandbox._safe_run", lambda cmd, **k: pytest.fail(f"ran git: {cmd}"))

    mgr.remove_workspace(repo="o/r", number=32)

    assert not own.exists()
    assert no_gitdir.exists() and relative.exists() and not_dot_git.exists()
    assert not ws_root.exists()


def test_remove_workspace_drops_registration_when_checkout_already_gone_on_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A prior remove/worktree-add killed mid-flight can leave the checkout gone
    # but the pool's worktree registration dangling. On the NEXT remove_workspace
    # the checkout is already missing on entry, yet the stale registration must
    # still be dropped — the old `if repo_dir.exists()` guard skipped it entirely.
    mgr = SandboxManager(tmp_path)
    ws_root, repo_dir, pool = _fake_pool_workspace(mgr, 33)  # ws_root present, but NO repo_dir
    own = _fake_registration(pool, "repo", repo_dir)
    assert not repo_dir.exists()  # precondition: checkout already gone

    calls: list[list[str]] = []

    def fake_safe_run(cmd: list[str], **k: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("robomp.sandbox._safe_run", fake_safe_run)

    mgr.remove_workspace(repo="o/r", number=33)

    # Nothing to remove with git, but the dangling registration must go.
    assert not own.exists(), "the registration of a checkout already gone on entry was left"
    assert calls == []
    assert not ws_root.exists()  # ws_root still cleaned up


def test_remove_workspace_no_git_ops_when_pool_is_not_a_real_clone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # `ensure_clone` mkdir's the pool dir BEFORE cloning, so a failed first clone
    # can leave a non-git dir at pool_path. A later remove_workspace (e.g. on
    # reopen) must NOT run git there — it would error on a non-git dir and
    # raise. It must be a clean no-op that still clears ws_root.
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
    # can redeliver a close webhook) must NOT run git on the shared pool every
    # time — there is no dangling registration once the first cleanup
    # succeeded. remove_workspace runs no git at all.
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

    assert calls == [], "repeat close ran git on an already-clean workspace"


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


@pytest.mark.parametrize("sweep", ["one-workspace", "startup-sweep"])
@pytest.mark.parametrize("link", ["repo", ".omp-xdg"])
def test_reclaim_caches_leaves_what_a_link_in_the_workspace_names(tmp_path: Path, link: str, sweep: str) -> None:
    # The workspace is the agent's to change: it can replace `repo` or
    # `.omp-xdg` with a link to any directory, another workspace's included.
    # The root-run reclaim renames the caches it finds into its trash and
    # deletes them, so it must not reach through that link; the workspace's
    # own caches still go.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_root = _seed_reclaimable_workspace(mgr, "octo/widget", 7)
    elsewhere = _seed_reclaimable_workspace(SandboxManager(tmp_path / "elsewhere"), "octo/widget", 7) / link
    before = sorted(elsewhere.rglob("*"))
    shutil.rmtree(ws_root / link)
    (ws_root / link).symlink_to(elsewhere)

    if sweep == "one-workspace":
        mgr.reclaim_workspace_caches(repo="octo/widget", number=7)
    else:
        mgr.reclaim_all_caches()

    assert sorted(elsewhere.rglob("*")) == before
    assert (ws_root / link).is_symlink()
    assert not (ws_root / ".omp-tmp").exists()


def test_reclaim_caches_renames_nothing_into_what_a_link_swapped_in_for_the_trash_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The workspace is the agent's to change: once the reclaim has made its
    # `.trash-*` staging dir, the agent can swap it for a link to any
    # directory. The root-run reclaim must not rename a cache into it.
    mgr = SandboxManager(tmp_path / "workspaces")
    ws_root = _seed_reclaimable_workspace(mgr, "octo/widget", 7)
    outside = tmp_path / "outside"
    outside.mkdir()
    real_rename = os.rename
    swapped: list[bool] = []

    def rename(src: Any, dst: Any, *args: Any, **kwargs: Any) -> None:
        if not swapped:
            swapped.append(True)
            (trash,) = [path for path in ws_root.iterdir() if path.name.startswith(".trash-")]
            trash.rename(ws_root / "parked")
            trash.symlink_to(outside)
        real_rename(src, dst, *args, **kwargs)

    monkeypatch.setattr(os, "rename", rename)

    mgr.reclaim_workspace_caches(repo="octo/widget", number=7)

    assert swapped, "the reclaim renamed nothing"
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize("op", ["fetch-repair", "trash-staging"])
def test_pins_work_under_a_parent_without_read_permission_and_still_refuse_a_link(tmp_path: Path, op: str) -> None:
    # robomp's root can sit under a directory robomp may search but not read
    # (mode 0o311). The fetch repair and the trash staging open only robomp's
    # own directories by path, so they still do their work, and they still
    # refuse a link below those directories. Run as root, the mode stops
    # nothing and the row checks only the second half.
    from robomp.git_ops import fetch_prune

    base = tmp_path / "search-only"
    base.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    if op == "fetch-repair":
        state = _forgeable_pool(base)
        (_admin(state.a) / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
        alternates = state.pool / ".git" / "objects" / "info" / "alternates"
        alternates.parent.mkdir(exist_ok=True)
        alternates.write_text(f"{base / 'gone-objects'}\n", encoding="utf-8")
        _plant_bad_ref(state.pool)
        forged = outside / "evil"
        forged.mkdir()
        (forged / "gitdir").write_text(f"{base / 'gone' / 'repo'}/.git\n", encoding="utf-8")
        (forged / "HEAD").write_text(f"ref: {_FORGED_REF}\n", encoding="utf-8")
        up = base / "up"
        base.chmod(0o311)
        try:
            fetch_prune(state.pool, token=None)
            dropped = _registrations_of(state.pool, state.a) == []
            pruned = not alternates.exists()
            # Then a link below the pool: `worktrees` names a directory outside
            # it that holds a dead registration on the bad ref.
            (up / "third.txt").write_text("3\n", encoding="utf-8")
            _git(["-C", str(up), "add", "third.txt"], cwd=up)
            _git(["-C", str(up), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "3"], cwd=up)
            worktrees = state.pool / ".git" / "worktrees"
            worktrees.rename(worktrees.with_name("worktrees-parked"))
            worktrees.symlink_to(outside)
            _plant_bad_ref(state.pool)
            fetch_prune(state.pool, token=None)
            repaired_again = not (state.pool / ".git" / _FORGED_REF).exists()
        finally:
            base.chmod(0o755)
        assert dropped, "the repair left the holding registration"
        assert pruned, "the repair left the dead alternate"
        assert (state.a / ".git").is_file()
        assert repaired_again, "the second fetch ran no repair"
        assert sorted(path.name for path in forged.iterdir()) == ["HEAD", "gitdir"]
    else:
        mgr = SandboxManager(base / "workspaces")
        ws_root = _seed_reclaimable_workspace(mgr, "octo/widget", 7)
        elsewhere = _seed_reclaimable_workspace(SandboxManager(outside), "octo/widget", 7) / "repo"
        before = sorted(elsewhere.rglob("*"))
        base.chmod(0o311)
        try:
            reclaimed = mgr.reclaim_workspace_caches(repo="octo/widget", number=7)
            gone = not (ws_root / "repo" / "node_modules").exists()
            shutil.rmtree(ws_root / "repo")
            (ws_root / "repo").symlink_to(elsewhere)
            mgr.reclaim_workspace_caches(repo="octo/widget", number=7)
        finally:
            base.chmod(0o755)
        assert reclaimed and gone, "the reclaim left the workspace's caches"
        assert sorted(elsewhere.rglob("*")) == before
