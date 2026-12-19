"""Resume-aware behavior of `worker._run_rpc_blocking`.

These tests swap `robomp.worker.RpcClient` for a recording fake so we can
observe the `extra_args` and `set_todos` decisions the driver takes based on
whether the workspace's omp session directory already holds a JSONL transcript.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from collections.abc import Callable, Mapping
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import pytest

from robomp import git_ops, host_tools, worker
from robomp.config import Settings
from robomp.git_ops import DirtyState
from robomp.sandbox import _provision_runtime_dirs

if TYPE_CHECKING:
    from tests.conftest import GitConfigSeries


class _FakeRpcClient:
    """Recording stand-in for `RpcClient`, installed as `worker.RpcClient`.

    Listeners the driver registers are kept per instance so a prompt hook can
    replay tool events; inject the hook with `_install_prompt_hook`.
    """

    instances: list[_FakeRpcClient] = []

    def __init__(self, *, on_prompt: Callable[[_FakeRpcClient, str], None] | None = None, **kwargs):
        self.kwargs = kwargs
        self.on_prompt = on_prompt
        self.prompts: list[str] = []
        self.tool_end_listeners: list[Callable[[Any], None]] = []
        self.tool_start_listeners: list[Callable[[Any], None]] = []
        self.host_tool_completed_listeners: list[Callable[[Any], None]] = []
        self.set_todos_calls: list[list[dict]] = []
        self.get_todos_calls = 0
        self.stop_calls = 0
        self.mark_closed_calls: list[BaseException] = []
        _FakeRpcClient.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def install_headless_ui(self) -> None:
        pass

    def on_tool_execution_start(self, cb) -> None:
        self.tool_start_listeners.append(cb)

    def on_tool_execution_end(self, cb) -> None:
        self.tool_end_listeners.append(cb)

    def on_host_tool_completed(self, cb) -> None:
        self.host_tool_completed_listeners.append(cb)

    def on_message_update(self, _cb) -> None:
        pass

    def stop(self) -> None:
        self.stop_calls += 1

    def _mark_closed(self, error: BaseException) -> None:
        self.mark_closed_calls.append(error)

    def set_todos(self, phases):
        self.set_todos_calls.append(phases)

    def get_todos(self):
        self.get_todos_calls += 1
        return ()

    def emit_tool_start(self, tool_name: str, *, args: Any, tool_call_id: str = "call-1") -> None:
        event = SimpleNamespace(tool_name=tool_name, tool_call_id=tool_call_id, args=args)
        for cb in self.tool_start_listeners:
            cb(event)

    def emit_tool_end(
        self, tool_name: str, *, result: Any = None, is_error: bool | None = None, tool_call_id: str = "call-1"
    ) -> None:
        event = SimpleNamespace(
            tool_name=tool_name,
            tool_call_id=tool_call_id,
            result={} if result is None else result,
            is_error=is_error,
        )
        for cb in self.tool_end_listeners:
            cb(event)

    def emit_host_tool_completed(self, tool_name: str) -> None:
        event = SimpleNamespace(tool_name=tool_name, tool_call_id=f"js-{tool_name}-1")
        for cb in self.host_tool_completed_listeners:
            cb(event)

    def prompt_and_wait(self, prompt, timeout):
        self.prompts.append(prompt)
        if self.on_prompt is not None:
            self.on_prompt(self, prompt)

        class _Turn:
            messages: list = []
            events: list = []
            assistant_text: str = "ok"
            assistant_message: dict | None = None

        return _Turn()


def _install_prompt_hook(monkeypatch: pytest.MonkeyPatch, on_prompt: Callable[[_FakeRpcClient, str], None]) -> None:
    """Make the driver's next `RpcClient` a fake that runs `on_prompt` after each prompt."""
    monkeypatch.setattr("robomp.worker.RpcClient", partial(_FakeRpcClient, on_prompt=on_prompt))


_SEEDED_PHASES = [
    {
        "id": "p1",
        "name": "Reproduce",
        "tasks": [
            {
                "id": "t1",
                "content": "do it",
                "status": "pending",
                "notes": "",
                "details": "",
            }
        ],
    }
]


def _make_inputs(
    tmp_path: Path, settings: Settings, *, session_has_jsonl: bool, slot_uid: int | None = None
) -> tuple[worker.TaskInputs, SimpleNamespace]:
    root = tmp_path / "workspace"
    root.mkdir()
    session_dir = root / "session"
    session_dir.mkdir()
    if session_has_jsonl:
        (session_dir / "foo.jsonl").write_text("{}\n", encoding="utf-8")
    repo_dir = root / "repo"
    repo_dir.mkdir()

    workspace = SimpleNamespace(
        root=root,
        session_dir=session_dir,
        repo_dir=repo_dir,
        branch="robomp/issue-1",
    )
    repo = SimpleNamespace(full_name="acme/widgets", owner="acme", name="widgets")
    issue = SimpleNamespace(repo="acme/widgets", number=1, title="bug")

    db = SimpleNamespace(set_event_model=lambda _did, _model: None, get_issue=lambda _key: None)
    github = SimpleNamespace()

    inputs = worker.TaskInputs(
        settings=settings,
        db=db,  # type: ignore[arg-type]
        github=github,  # type: ignore[arg-type]
        git_transport=SimpleNamespace(),  # type: ignore[arg-type]
        repo=repo,  # type: ignore[arg-type]
        issue=issue,  # type: ignore[arg-type]
        workspace=workspace,  # type: ignore[arg-type]
        delivery_id="d-test",
        attempts=0,
        slot_uid=slot_uid,
    )
    bindings = SimpleNamespace(
        workspace=workspace,
        repo=repo,
        issue=issue,
        issue_key=f"{repo.full_name}#{issue.number}",
        abort=None,
        entered_tool_calls=set(),
    )
    return inputs, bindings


@pytest.fixture(autouse=True)
def _reset_fake() -> None:
    _FakeRpcClient.instances.clear()


@pytest.fixture(autouse=True)
def _patch_worker(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr("robomp.worker.RpcClient", _FakeRpcClient)
    monkeypatch.setattr("robomp.worker._AGENT_HOME_STAGE", tmp_path / "missing-agent-home-stage")
    monkeypatch.setattr("robomp.worker.host_tools.build", lambda _b: ())
    monkeypatch.setattr(
        "robomp.worker.persona.system_append",
        lambda *, repo, issue, workspace, bot_login: "SYS",
    )
    monkeypatch.setattr(
        "robomp.worker.persona.seed_phases",
        lambda _kind: [dict(p) for p in _SEEDED_PHASES],
    )


@pytest.mark.asyncio
async def test_run_task_sets_impl_authorized_from_directive(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    inputs, _bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    captured: dict[str, bool] = {}

    monkeypatch.setattr(worker, "_build_prompt", lambda *args, **kwargs: "prompt")

    def fake_run_rpc_blocking(
        _inputs: worker.TaskInputs,
        *,
        task_kind: str,
        prompt: str,
        loop: asyncio.AbstractEventLoop,
        bindings: worker.ToolBindings,
        directive: worker.DirectiveInfo | None = None,
    ) -> str:
        del task_kind, prompt, loop, directive
        captured["impl_authorized"] = bindings.impl_authorized
        return "ok"

    monkeypatch.setattr(worker, "_run_rpc_blocking", fake_run_rpc_blocking)

    result = await worker.run_task(
        task_kind="triage_issue",
        inputs=inputs,
        directive=worker.DirectiveInfo(body="go ahead", author="can1357", authorizes_impl=True),
    )

    assert result == "ok"
    assert captured == {"impl_authorized": True}


@pytest.mark.asyncio
async def test_run_task_preserves_impl_authorized_when_resuming(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    inputs, _bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    captured: dict[str, bool] = {}

    monkeypatch.setattr(worker, "_build_prompt", lambda *args, **kwargs: "prompt")

    def capture_build(bindings: worker.ToolBindings) -> tuple:
        captured["impl_authorized"] = bindings.impl_authorized
        return ()

    monkeypatch.setattr(worker.host_tools, "build", capture_build)

    result = await worker.run_task(
        task_kind="handle_comment",
        inputs=inputs,
        directive=worker.DirectiveInfo(body="go ahead", author="can1357", authorizes_impl=True),
    )

    assert result == "ok"
    assert captured == {"impl_authorized": True}
    assert _FakeRpcClient.instances[0].kwargs["extra_args"] == ("--continue",)


@pytest.mark.asyncio
async def test_run_rpc_passes_continue_when_session_jsonl_present(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeRpcClient.instances[0].kwargs["extra_args"] == ("--continue",)


@pytest.mark.asyncio
async def test_run_rpc_omits_continue_when_session_empty(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    agent_home = tmp_path / "agent-home"
    agent_home.mkdir()
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeRpcClient.instances[0].kwargs["extra_args"] == ()
    client_kwargs = _FakeRpcClient.instances[0].kwargs
    assert client_kwargs["max_event_history"] == settings.max_event_history
    assert client_kwargs["env"]["HOME"] == str(agent_home)
    assert client_kwargs["env"]["GITHUB_TOKEN"] is None
    assert client_kwargs["env"]["GITHUB_WEBHOOK_SECRET"] is None
    assert client_kwargs["env"]["ROBOMP_REPLAY_TOKEN"] is None
    assert client_kwargs["env"]["ROBOMP_GH_PROXY_HMAC_KEY"] is None
    assert client_kwargs["user"] is None
    assert client_kwargs["group"] is None
    assert client_kwargs["extra_groups"] is None


def test_build_extra_env_stages_agent_home(tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch) -> None:
    stage_home = tmp_path / "agent-home-stage"
    agent_home = tmp_path / "agent-home"
    monkeypatch.setattr(worker, "_AGENT_HOME_STAGE", stage_home)
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    agent_dir = stage_home / ".agent"
    agent_rules_dir = agent_dir / "rules"
    omp_agent_dir = stage_home / ".omp" / "agent"
    agent_rules_dir.mkdir(parents=True)
    omp_agent_dir.mkdir(parents=True)
    (agent_dir / "AGENTS.md").write_text("agent instructions\n", encoding="utf-8")
    (agent_rules_dir / "rule.md").write_text("rule\n", encoding="utf-8")
    (omp_agent_dir / "models.yml").write_text("models: []\n", encoding="utf-8")

    worker._build_extra_env(settings)

    assert git_ops._agent_home() == agent_home
    assert (agent_home / ".agent" / "AGENTS.md").is_file()
    assert (agent_home / ".agent" / "rules" / "rule.md").is_file()
    assert (agent_home / ".omp" / "agent" / "models.yml").is_file()
    assert (agent_home / ".agent").stat().st_mode & 0o777 == 0o755
    assert (agent_home / ".agent" / "AGENTS.md").stat().st_mode & 0o777 == 0o644
    assert (agent_home / ".agent" / "rules").stat().st_mode & 0o777 == 0o755
    assert (agent_home / ".agent" / "rules" / "rule.md").stat().st_mode & 0o777 == 0o644
    assert (agent_home / ".omp" / "agent").stat().st_mode & 0o777 == 0o755
    assert (agent_home / ".omp" / "agent" / "models.yml").stat().st_mode & 0o777 == 0o644


def _omp_paths(env: Mapping[str, str]) -> tuple[Path, Path, Path]:
    """omp's HOME, config root and agent dir under ``env``, as packages/utils/src/dirs.ts resolves them."""
    home = Path(env["HOME"])
    root = home / os.path.normpath((env.get("PI_CONFIG_DIR") or ".omp").lstrip("/"))
    profile = (env["OMP_PROFILE"] if "OMP_PROFILE" in env else env.get("PI_PROFILE", "")).strip()
    if profile and profile != "default":
        root = root / "profiles" / profile
        return home, root, root / "agent"
    return home, root, Path(os.path.abspath(env.get("PI_CODING_AGENT_DIR") or root / "agent"))


def _omp_startup_env(env: Mapping[str, str], cwd: Path) -> dict[str, str]:
    """``env`` as omp's startup leaves it (packages/utils/src/env.ts:289-392).

    The `.env` files of the project, the agent dir, the config root and HOME,
    in that order, each fill a variable that is still unset or blank.
    """
    home, root, agent_dir = _omp_paths(env)
    result = dict(env)
    for path in (cwd / ".env", agent_dir / ".env", root / ".env", home / ".env"):
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (FileNotFoundError, NotADirectoryError):
            continue
        for line in lines:
            key, sep, value = line.partition("=")
            if sep and not result.get(key):
                result[key] = value
    return result


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("has_agent_home", "robomp_agent_dir"),
    [(False, None), (False, "operator-home/.omp/profiles/x/agent"), (True, "operator-home/.omp/profiles/x/agent")],
    ids=["no-agent-home", "no-agent-home-PI_CODING_AGENT_DIR", "agent-home-PI_CODING_AGENT_DIR"],
)
async def test_run_rpc_gives_the_agent_a_home_of_its_own(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    operator_omp: Path,
    has_agent_home: bool,
    robomp_agent_dir: str | None,
) -> None:
    # robomp's HOME is its operator's, with their `.netrc`, ssh keys or gh
    # tokens. Without an agent home the agent gets its own under the
    # workspace, holding only copies of the model configuration files of
    # robomp's omp agent dir (a relative `PI_CODING_AGENT_DIR` too) in its
    # `~/.omp/agent`; with one, that home. Either way it gets no
    # `PI_CODING_AGENT_DIR`, so omp keeps its data in the workspace.
    monkeypatch.chdir(tmp_path)
    source = operator_omp / ".omp" / "agent"
    if robomp_agent_dir is not None:
        monkeypatch.setenv("PI_CODING_AGENT_DIR", robomp_agent_dir)
        source = tmp_path / robomp_agent_dir
    agent_home = tmp_path / "agent-home"
    if has_agent_home:
        agent_home.mkdir()
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    agent_env, inputs = _agent_env(tmp_path, settings, before_launch=_provision_runtime_dirs)

    assert agent_env.get("PI_CODING_AGENT_DIR", "") == ""
    workspace_home = inputs.workspace.root / ".omp-home" / "agent"
    if has_agent_home:
        assert agent_env["HOME"] == str(agent_home)
        assert not workspace_home.exists()
    else:
        assert agent_env["HOME"] == str(workspace_home)
        _, _, agent_dir = _omp_paths(agent_env)
        assert agent_dir == workspace_home / ".omp" / "agent"
        assert os.listdir(workspace_home) == [".omp"]
        assert os.listdir(workspace_home / ".omp") == ["agent"]
        assert sorted(os.listdir(agent_dir)) == sorted(path.name for path in source.glob("models.*"))
        for name in os.listdir(agent_dir):
            assert (agent_dir / name).read_bytes() == (source / name).read_bytes()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "value", "source"),
    [
        ("OMP_PROFILE", "x", ".omp/profiles/x/agent"),
        ("PI_PROFILE", "x", ".omp/profiles/x/agent"),
        ("PI_CONFIG_DIR", ".foo", ".foo/agent"),
    ],
    ids=["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR"],
)
async def test_run_rpc_gives_the_agent_the_models_config_of_robomps_profile(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    operator_omp: Path,
    key: str,
    value: str,
    source: str,
) -> None:
    # robomp's env can select another omp config root or profile. The agent
    # gets that one's model configuration in its own `~/.omp/agent` and no
    # selector, so omp reads it there.
    monkeypatch.setenv(key, value)
    monkeypatch.setattr(git_ops, "_AGENT_HOME", tmp_path / "missing-agent-home")

    agent_env, inputs = _agent_env(tmp_path, settings, before_launch=_provision_runtime_dirs)

    assert key not in agent_env
    _, _, agent_dir = _omp_paths(agent_env)
    assert agent_dir == inputs.workspace.root / ".omp-home" / "agent" / ".omp" / "agent"
    assert os.listdir(agent_dir) == ["models.yml"]
    assert (agent_dir / "models.yml").read_bytes() == (operator_omp / source / "models.yml").read_bytes()


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", [None, "x"], ids=["default-profile", "OMP_PROFILE"])
async def test_run_rpc_keeps_gh_token_out_through_omps_env_files(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, operator_omp: Path, profile: str | None
) -> None:
    # At startup omp fills an unset or blank variable from the `.env` files of
    # its agent dir, config root and HOME (and the project's). The operator's,
    # in the default profile and in `profiles/x`, each set a made-up
    # `GH_TOKEN`; none is in the agent's home, so the token robomp kept out
    # stays unset.
    monkeypatch.setenv("GH_TOKEN", "probe-robomp-token")
    if profile is not None:
        monkeypatch.setenv("OMP_PROFILE", profile)
    monkeypatch.setattr(git_ops, "_AGENT_HOME", tmp_path / "missing-agent-home")

    agent_env, inputs = _agent_env(tmp_path, settings, before_launch=_provision_runtime_dirs)

    assert "GH_TOKEN" not in agent_env
    assert _omp_startup_env(agent_env, inputs.workspace.repo_dir).get("GH_TOKEN", "") == ""


def _repo_bindings(inputs: worker.TaskInputs) -> SimpleNamespace:
    """The bindings a repo command of ``inputs``' task runs with, as `tasks` builds them."""
    settings = inputs.settings
    return SimpleNamespace(
        workspace=inputs.workspace,
        slot_uid=inputs.slot_uid,
        author_name=settings.resolved_author_name,
        author_email=settings.git_author_email,
    )


@pytest.mark.asyncio
async def test_provisioning_and_both_launches_follow_the_one_agent_home(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, agent_home: Path
) -> None:
    # Whether a workspace gets a home of its own and which HOME the agent and
    # the repo commands start with are one decision (`git_ops._agent_home`):
    # set in that one place, no launch gets a HOME that provisioning did not
    # make or skipped.
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    agent_env, inputs = _agent_env(tmp_path, settings, before_launch=_provision_runtime_dirs)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    workspace_home = inputs.workspace.root / ".omp-home" / "agent"
    expected_home = agent_home if agent_home.is_dir() else workspace_home
    assert workspace_home.is_dir() is not agent_home.is_dir()
    assert agent_env["HOME"] == str(expected_home)
    assert repo_env["HOME"] == str(expected_home)


@pytest.mark.asyncio
@pytest.mark.parametrize("slot_change", ["omp-home-link", "config-root-link", "omp-home-deleted"])
async def test_run_rpc_creates_nothing_in_the_workspace_homes(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, slot_change: str
) -> None:
    # Once `_chown_workspace` has run, the slot owns the workspace: it can put a
    # link at `.omp-home` or in it, or delete it. The agent launch only names
    # its home, so robomp makes nothing where such a link points, and does not
    # make `.omp-home` again.
    monkeypatch.setenv("HOME", str(tmp_path / "operator-home"))
    for name in ("PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(git_ops, "_AGENT_HOME", tmp_path / "missing-agent-home")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()

    def provision_then_slot_change(ws_root: Path) -> None:
        _provision_runtime_dirs(ws_root)
        changed = {
            "omp-home-link": ws_root / ".omp-home",
            "config-root-link": ws_root / ".omp-home" / "agent" / ".omp",
            "omp-home-deleted": ws_root / ".omp-home",
        }[slot_change]
        shutil.rmtree(changed)
        if slot_change != "omp-home-deleted":
            changed.symlink_to(elsewhere, target_is_directory=True)

    agent_env, inputs = _agent_env(tmp_path, settings, before_launch=provision_then_slot_change)

    assert os.listdir(elsewhere) == []
    assert agent_env["HOME"] == str(inputs.workspace.root / ".omp-home" / "agent")
    if slot_change == "omp-home-deleted":
        assert not os.path.lexists(inputs.workspace.root / ".omp-home")


@pytest.mark.asyncio
async def test_run_rpc_uses_workspace_xdg_dirs_without_slot(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=None)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    env = _FakeRpcClient.instances[0].kwargs["env"]
    xdg_root = inputs.workspace.root / ".omp-xdg"
    for key in ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        path = Path(env[key])
        assert path.is_relative_to(xdg_root)
        assert (path / "omp").is_dir()
    tmpdir = inputs.workspace.root / ".omp-tmp"
    assert env["TMPDIR"] == str(tmpdir)
    assert env["TMP"] == str(tmpdir)
    assert env["TEMP"] == str(tmpdir)
    assert env["GIT_CONFIG_COUNT"] == "1"
    assert env["GIT_CONFIG_KEY_0"] == "safe.directory"
    assert env["GIT_CONFIG_VALUE_0"] == str(inputs.workspace.repo_dir)
    assert env["GIT_AUTHOR_NAME"] == settings.resolved_author_name
    assert env["GIT_AUTHOR_EMAIL"] == settings.git_author_email
    assert env["GIT_COMMITTER_NAME"] == settings.resolved_author_name
    assert env["GIT_COMMITTER_EMAIL"] == settings.git_author_email
    assert tmpdir.is_dir()
    assert stat.S_IMODE(tmpdir.stat().st_mode) == 0o700


def _agent_env(
    tmp_path: Path, settings: Settings, *, before_launch: Callable[[Path], None] | None = None
) -> tuple[dict[str, str], worker.TaskInputs]:
    """Run a triage turn against the fake client; return the env the agent starts with.

    ``before_launch`` gets the workspace root first, as `ensure_workspace` and
    the slot do in it before an agent launch.
    """
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=None)
    if before_launch is not None:
        before_launch(inputs.workspace.root)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    # omp_rpc starts the agent with `{**os.environ, **env}`, less the variables
    # `env` maps to None.
    merged = {**os.environ, **_FakeRpcClient.instances[0].kwargs["env"]}
    return {name: value for name, value in merged.items() if value is not None}, inputs


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "inherited_git_config", [(3, ()), (1, (1, 4))], ids=["inherited-3", "inherited-1-stale-1-4"], indirect=True
)
async def test_run_rpc_replaces_inherited_git_config_with_safe_directory(
    tmp_path: Path,
    settings: Settings,
    git_config: GitConfigSeries,
    inherited_git_config: list[tuple[str, str]],
) -> None:
    # The agent runs code from the checkout: robomp's own series never reaches
    # it, and no slot is left past the count.
    agent_env, inputs = _agent_env(tmp_path, settings)

    assert git_config.entries(agent_env) == [("safe.directory", str(inputs.workspace.repo_dir))]
    assert git_config.past_count(agent_env) == {}


@pytest.mark.asyncio
async def test_run_rpc_keeps_the_operator_credential_config_from_the_agent(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    git_config: GitConfigSeries,
    operator_config_channel: str,
    agent_home: Path,
) -> None:
    # The agent runs code from the checkout. robomp's env names a credential
    # helper and an Authorization header through each of six channels; git,
    # run in the agent's env, must see neither, with or without an agent home.
    # With one it reads that home's own config.
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    agent_env, inputs = _agent_env(tmp_path, settings)

    assert git_config.credentials(os.environ, tmp_path) != [], "control: git reads the operator's config"
    assert git_config.credentials(agent_env, tmp_path) == []
    assert git_config.entries(agent_env) == [("safe.directory", str(inputs.workspace.repo_dir))]
    expected_user = git_config.AGENT_HOME_USER if agent_home.is_dir() else None
    assert git_config.get(agent_env, tmp_path, "user.name") == expected_user


@pytest.mark.asyncio
async def test_run_rpc_gives_the_agent_its_own_xdg_config_home(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    git_config: GitConfigSeries,
    operator_git_ignore: Path,
    agent_home: Path,
) -> None:
    # `GIT_CONFIG_GLOBAL` does not keep git from reading the operator's
    # per-user ignore file, and gh's token lives under `$XDG_CONFIG_HOME` too.
    # The agent's `XDG_CONFIG_HOME` is the agent home's `.config`, else the
    # workspace's own empty dir, so git in the agent's env still shows the file
    # the operator's ignore file hides.
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    agent_env, inputs = _agent_env(tmp_path, settings)

    assert git_config.untracked(os.environ, operator_git_ignore) == [], "control: git reads the operator's ignore"
    assert git_config.untracked(agent_env, operator_git_ignore) == ["untracked.txt"]
    expected = agent_home / ".config" if agent_home.is_dir() else inputs.workspace.root / ".omp-xdg" / "config"
    assert agent_env["XDG_CONFIG_HOME"] == str(expected)


# Made-up values for credential variables robomp's env can carry, but the four
# `test_run_rpc_omits_continue_when_session_empty` checks and those that select
# a file (`_FILE_SELECTOR_ENV_KEYS`) or omp's config (the home tests above).
_CREDENTIAL_ENV = {
    "GH_TOKEN": "probe-gh-token",
    "GH_ENTERPRISE_TOKEN": "probe-gh-enterprise-token",
    "GITHUB_ENTERPRISE_TOKEN": "probe-github-enterprise-token",
    "ROBOMP_GIT_HTTP_AUTH": "Authorization: Basic cHJvYmU6cHJvYmU=",
    "GIT_ASKPASS": "/probe/askpass",
    "SSH_ASKPASS": "/probe/ssh-askpass",
    "SSH_AUTH_SOCK": "/probe/agent.sock",
    "GH_CONFIG_DIR": "/probe/gh-config",
}


@pytest.mark.asyncio
@pytest.mark.parametrize(("key", "value"), list(_CREDENTIAL_ENV.items()), ids=list(_CREDENTIAL_ENV))
async def test_run_rpc_keeps_credential_variables_from_the_agent(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, key: str, value: str
) -> None:
    # A token, robomp's git auth header, a credential prompt program, the
    # operator's ssh agent socket or gh's config dir (where gh keeps its
    # tokens) in robomp's env would let code from the checkout authenticate as
    # robomp or its operator.
    monkeypatch.setenv(key, value)

    agent_env, _ = _agent_env(tmp_path, settings)

    assert key not in agent_env


# Made-up values for the variables that name a git config file or a program git
# runs, and the value the agent gets for each; None is the agent's own
# `~/.gitconfig`.
_GIT_FILE_AND_PROGRAM_ENV = {
    "GIT_CONFIG_SYSTEM": ("/probe/system.gitconfig", ""),
    "GIT_CONFIG": ("/probe/operator.gitconfig", None),
    "GIT_SSH_COMMAND": ("/probe/ssh-wrapper -i /probe/id_ed25519", "ssh"),
    "GIT_SSH": ("/probe/ssh-wrapper", "ssh"),
    "GIT_PROXY_COMMAND": ("/probe/git-proxy", ""),
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "value", "neutral"),
    [(key, value, neutral) for key, (value, neutral) in _GIT_FILE_AND_PROGRAM_ENV.items()],
    ids=list(_GIT_FILE_AND_PROGRAM_ENV),
)
async def test_run_rpc_gives_git_file_and_program_variables_a_neutral_value(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, key: str, value: str, neutral: str | None
) -> None:
    # An operator's git config file, ssh wrapper or proxy program can hold or
    # fetch a credential. An overlay cannot remove the key, and a blank
    # `GIT_CONFIG`, `GIT_SSH_COMMAND` or `GIT_SSH` makes git fail, so the agent
    # gets a value that names nothing of the operator's.
    monkeypatch.setenv(key, value)

    agent_env, _ = _agent_env(tmp_path, settings)

    own_gitconfig = str(Path(agent_env["HOME"]) / ".gitconfig")
    assert agent_env[key] == (own_gitconfig if neutral is None else neutral)
    assert agent_env["GIT_CONFIG_GLOBAL"] == own_gitconfig


# Variables that name a credential file or dir robomp's operator has (a TLS
# client certificate or key, git's helper programs, a netrc file, omp config
# files) or make git ask for a certificate's passphrase.
_FILE_SELECTOR_ENV_KEYS = (
    "GIT_SSL_CERT",
    "GIT_SSL_KEY",
    "GIT_SSL_CERT_PASSWORD_PROTECTED",
    "GIT_PROXY_SSL_CERT",
    "GIT_PROXY_SSL_KEY",
    "GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED",
    "GIT_EXEC_PATH",
    "NETRC",
    "PI_CONFIG_FILES",
)


def _dummy_selector(tmp_path: Path, key: str) -> str:
    """A value for ``key`` that names a made-up file of the operator's (`true` for a passphrase flag)."""
    if key.endswith("_PASSWORD_PROTECTED"):
        return "true"
    path = tmp_path / f"operator-{key.lower()}"
    if key == "GIT_EXEC_PATH":
        path.mkdir()
        path = path / "git-remote-https"
    path.write_text(f"made-up {key}\n", encoding="utf-8")
    return str(path.parent if key == "GIT_EXEC_PATH" else path)


@pytest.mark.asyncio
@pytest.mark.parametrize("key", _FILE_SELECTOR_ENV_KEYS)
async def test_run_rpc_keeps_credential_file_selectors_from_the_agent(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, key: str
) -> None:
    # Named in robomp's env, each would hand the agent a credential file of
    # the operator's, or a program git runs in place of its own.
    monkeypatch.setenv(key, _dummy_selector(tmp_path, key))

    agent_env, _ = _agent_env(tmp_path, settings)

    assert agent_env.get(key, "") == ""


@pytest.mark.asyncio
async def test_run_rpc_turns_system_git_config_off_for_the_agent(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    # With no `GIT_CONFIG_SYSTEM` in robomp's env, git would read the machine's
    # `/etc/gitconfig`, which can name a credential helper.
    monkeypatch.delenv("GIT_CONFIG_SYSTEM")
    monkeypatch.delenv("GIT_CONFIG_NOSYSTEM")

    agent_env, _ = _agent_env(tmp_path, settings)

    assert agent_env.get("GIT_CONFIG_NOSYSTEM") == "1"
    assert agent_env.get("GIT_CONFIG_SYSTEM") is None


# Made-up values for variables of robomp's env: GitHub tokens and robomp's
# secrets, a credential selector, git's config files and programs, robomp's
# own git config, omp's selectors, model credentials, a secret of any other
# name, and settings the repo's own tools read.
_ROBOMP_ENV = {
    **_CREDENTIAL_ENV,
    "GITHUB_TOKEN": "probe-github-token",
    "ROBOMP_GH_PROXY_HMAC_KEY": "probe-hmac-key",
    "NETRC": "/probe/netrc",
    **{key: value for key, (value, _) in _GIT_FILE_AND_PROGRAM_ENV.items()},
    "GIT_SSL_CERT": "/probe/client.pem",
    "GIT_CONFIG_PARAMETERS": "'credential.helper'='!probe-helper'",
    "GIT_CONFIG_COUNT": "2",
    "GIT_CONFIG_KEY_0": "include.path",
    "GIT_CONFIG_VALUE_0": "/probe/operator.gitconfig",
    "GIT_CONFIG_KEY_1": "credential.helper",
    "GIT_CONFIG_VALUE_1": "!probe-helper",
    "XDG_CONFIG_HOME": "/probe/xdg-config",
    "OMP_PROFILE": "x",
    "PI_CODING_AGENT_DIR": "/probe/omp-agent",
    "OMP_AUTH_BROKER_TOKEN": "probe-broker-token",
    "ANTHROPIC_API_KEY": "probe-anthropic-key",
    "SOME_OTHER_SECRET": "probe-other-secret",
    "TZ": "Pacific/Chatham",
    "RUSTFLAGS": "-C probe",
}


@pytest.mark.asyncio
async def test_repo_commands_get_the_agents_env_but_its_model_credentials(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, agent_home: Path
) -> None:
    # The agent runs the repo's gates (`bun check`, `bun run test`) in its
    # `bash`, whose env is the agent's; robomp runs the same gates itself before
    # it pushes or opens a PR. Both start from one allowlisted env, with or
    # without an agent home, so a gate the agent saw pass runs the same
    # host-side. They differ in the model credentials `ROBOMP_AGENT_ENV` names
    # (here its default, the broker's), the agent's usage label and the repo
    # commands' `GIT_TERMINAL_PROMPT`.
    for key, value in _ROBOMP_ENV.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(git_ops, "_AGENT_HOME", agent_home)

    agent_env, inputs = _agent_env(tmp_path, settings)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    assert repo_env["TZ"] == "Pacific/Chatham"
    credentials = {"OMP_APP_NAME": "robomp", "OMP_AUTH_BROKER_TOKEN": "probe-broker-token"}
    assert {**agent_env, "GIT_TERMINAL_PROMPT": "0"} == {**repo_env, **credentials}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("NPM_TOKEN", "probe-npm-token"),
        ("AWS_SECRET_ACCESS_KEY", "probe-aws-secret"),
        ("SOME_OTHER_SECRET", "probe-other-secret"),
    ],
)
async def test_neither_launch_gets_a_variable_off_the_list(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, key: str, value: str
) -> None:
    # A registry token, a cloud key or a secret of any other name in robomp's
    # env is on neither list, so code from the checkout reads it neither in the
    # agent's `bash` nor in a repo command.
    monkeypatch.setenv(key, value)

    agent_env, inputs = _agent_env(tmp_path, settings)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    assert key not in agent_env
    assert key not in repo_env


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "agent_env_setting"),
    [
        ("ANTHROPIC_API_KEY", "OMP_AUTH_BROKER_URL,OMP_AUTH_BROKER_TOKEN,ANTHROPIC_API_KEY"),
        ("OMP_AUTH_BROKER_TOKEN", None),
    ],
    ids=["listed", "default"],
)
async def test_only_the_agent_gets_the_variables_robomp_agent_env_names(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    key: str,
    agent_env_setting: str | None,
) -> None:
    # The agent reaches its model with the provider key a host run lists in
    # `ROBOMP_AGENT_ENV`, or the broker token its default names. A repo command
    # runs code from the checkout, which needs no model key: it gets neither.
    monkeypatch.setenv(key, "probe-model-credential")
    if agent_env_setting is not None:
        monkeypatch.setattr(settings, "agent_env_raw", agent_env_setting)

    agent_env, inputs = _agent_env(tmp_path, settings)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    assert agent_env[key] == "probe-model-credential"
    assert key not in repo_env


@pytest.mark.asyncio
async def test_the_agent_keeps_robomps_usage_label_over_an_ambient_one(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The gateway attributes the agent's model calls by `OMP_APP_NAME`. One in
    # robomp's own env is off the list, and its removal must not take the
    # agent's `robomp` label with it.
    monkeypatch.setenv("OMP_APP_NAME", "probe-operator-label")

    agent_env, inputs = _agent_env(tmp_path, settings)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    assert agent_env["OMP_APP_NAME"] == "robomp"
    assert "OMP_APP_NAME" not in repo_env


@pytest.mark.asyncio
async def test_both_launches_keep_where_git_stops_looking_for_a_repository(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    # `GIT_CEILING_DIRECTORIES` keeps git from finding a repository above the
    # one it works in, whose config would then apply; it names no file or
    # program, so both launches get robomp's value.
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", "/probe/ceiling")

    agent_env, inputs = _agent_env(tmp_path, settings)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    assert agent_env["GIT_CEILING_DIRECTORIES"] == "/probe/ceiling"
    assert repo_env["GIT_CEILING_DIRECTORIES"] == "/probe/ceiling"


# Made-up values for the operator's git programs, trace targets and repository
# selectors, and what both launches get for each: git's own off value, or None
# for no such variable.
_GIT_OFF_ENV = {
    "GIT_PAGER": ("/probe/pager", ""),
    "GIT_EDITOR": ("/probe/editor", ":"),
    "GIT_SEQUENCE_EDITOR": ("/probe/sequence-editor", ":"),
    "GIT_EXTERNAL_DIFF": ("/probe/external-diff", None),
    "GIT_TEMPLATE_DIR": ("/probe/templates", None),
    "GIT_SSL_NO_VERIFY": ("", None),
    **dict.fromkeys(
        (
            "GIT_TRACE",
            "GIT_TRACE_FSMONITOR",
            "GIT_TRACE_PACK_ACCESS",
            "GIT_TRACE_PACKET",
            "GIT_TRACE_PACKFILE",
            "GIT_TRACE_PERFORMANCE",
            "GIT_TRACE_REFS",
            "GIT_TRACE_SETUP",
            "GIT_TRACE_SHALLOW",
            "GIT_TRACE_CURL",
            "GIT_TRACE2",
            "GIT_TRACE2_EVENT",
            "GIT_TRACE2_PERF",
        ),
        ("/probe/trace", None),
    ),
    "GIT_TRACE_CURL_NO_DATA": ("0", None),
    "GIT_TRACE_REDACT": ("0", None),
    "GIT_DIR": ("/probe/operator-repo/.git", None),
    "GIT_COMMON_DIR": ("/probe/operator-repo/.git", None),
    "GIT_WORK_TREE": ("/probe/operator-repo", None),
    "GIT_INDEX_FILE": ("/probe/operator-repo/.git/index", None),
    "GIT_OBJECT_DIRECTORY": ("/probe/operator-repo/.git/objects", None),
    "GIT_ALTERNATE_OBJECT_DIRECTORIES": ("/probe/operator-repo/.git/objects", None),
    "GIT_NAMESPACE": ("probe", None),
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "value", "off"), [(key, value, off) for key, (value, off) in _GIT_OFF_ENV.items()], ids=list(_GIT_OFF_ENV)
)
async def test_both_launches_turn_off_the_operators_git_programs_and_repository_selectors(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch, key: str, value: str, off: str | None
) -> None:
    # Set in robomp's env, each makes git run a program of the operator's, skip
    # certificate checks, write a trace of its traffic (a curl trace holds the
    # request headers) where the operator chose, or work on another repository
    # than the checkout. Off the launch list, a name is removed anyway; listed
    # in `ROBOMP_AGENT_ENV`, as here, it would reach the agent but for robomp's
    # git overlay, which still gives both git's own off value or no such variable.
    monkeypatch.setenv(key, value)
    monkeypatch.setattr(settings, "agent_env_raw", f"{settings.agent_env_raw},{key}")

    agent_env, inputs = _agent_env(tmp_path, settings)
    repo_env = host_tools._repo_command_env(_repo_bindings(inputs))  # type: ignore[arg-type]

    assert agent_env.get(key) == off
    assert repo_env.get(key) == off


@pytest.mark.asyncio
async def test_run_rpc_uses_workspace_xdg_dirs_for_slot_without_chown(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    chown_calls: list[tuple[Path, int, int]] = []
    monkeypatch.setattr("robomp.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("robomp.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("robomp.sandbox.os.chown", lambda path, uid, gid: chown_calls.append((Path(path), uid, gid)))

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=2001)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    env = _FakeRpcClient.instances[0].kwargs["env"]
    for key in ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        base = Path(env[key])
        assert base.is_dir()
        assert (base / "omp").is_dir()
    assert Path(env["BUN_INSTALL_CACHE_DIR"]).is_dir()
    assert chown_calls == []


@pytest.mark.asyncio
async def test_run_rpc_skips_set_todos_on_resumed_triage(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeRpcClient.instances[0].set_todos_calls == []


@pytest.mark.asyncio
async def test_run_rpc_seeds_todos_on_fresh_triage(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    calls = _FakeRpcClient.instances[0].set_todos_calls
    assert len(calls) == 1
    assert calls[0] == _SEEDED_PHASES


@pytest.mark.asyncio
async def test_run_rpc_merges_todos_on_followup_with_resume(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    client = _FakeRpcClient.instances[0]
    assert client.get_todos_calls == 1
    assert len(client.set_todos_calls) == 1
    assert len(client.set_todos_calls[0]) == len(_SEEDED_PHASES)


@pytest.mark.asyncio
async def test_run_rpc_passes_slot_uid_user_slot_group_and_omp_extra_group(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=2001)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    client_kwargs = _FakeRpcClient.instances[0].kwargs
    assert client_kwargs["user"] == 2001
    assert client_kwargs["group"] == 2001
    assert client_kwargs["extra_groups"] == ["omp"]


@pytest.mark.asyncio
async def test_run_rpc_arms_hard_timeout_timer(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    timers = []

    class FakeTimer:
        def __init__(self, interval, function):
            self.interval = interval
            self.function = function
            self.daemon = False
            self.started = False
            self.cancelled = False
            timers.append(self)

        def start(self) -> None:
            self.started = True

        def cancel(self) -> None:
            self.cancelled = True

    monkeypatch.setattr("robomp.worker.threading.Timer", FakeTimer)
    settings.task_timeout_seconds = 3.0
    settings.task_timeout_hard_grace_seconds = 7.0
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    assert len(timers) == 1
    timer = timers[0]
    assert timer.interval == 10.0
    assert timer.daemon is True
    assert timer.started is True
    assert timer.cancelled is True


@pytest.mark.asyncio
async def test_run_rpc_hard_timeout_stops_client_and_fails(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    class FiringTimer:
        def __init__(self, interval, function):
            self.interval = interval
            self.function = function
            self.daemon = False
            self.cancelled = False

        def start(self) -> None:
            self.function()

        def cancel(self) -> None:
            self.cancelled = True

    monkeypatch.setattr("robomp.worker.threading.Timer", FiringTimer)
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        with pytest.raises(TimeoutError, match="hard timeout"):
            worker._run_rpc_blocking(
                inputs,
                task_kind="triage_issue",
                prompt="x",
                loop=loop,
                bindings=bindings,  # type: ignore[arg-type]
            )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    assert fake.stop_calls == 1
    # `_cancel_hook` (used by both manual cancel and hard timeout) MUST also call
    # `_mark_closed` to unblock `_wait_for_agent_end` — `stop()` alone leaves
    # `_closed_error` unset (omp_rpc bug), so the worker would hang otherwise.
    assert len(fake.mark_closed_calls) == 1
    from omp_rpc import RpcProcessExitError

    assert isinstance(fake.mark_closed_calls[0], RpcProcessExitError)


@pytest.mark.asyncio
async def test_run_rpc_cancel_hook_stops_and_marks_closed(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The cancel hook registered with `register_cancel_hook` must call both
    `client.stop()` AND `client._mark_closed()`. The latter is the workaround for
    an upstream omp_rpc bug where `stop()` does not set `_closed_error`, leaving
    `_wait_for_agent_end` blocked until timeout."""
    captured: list = []
    monkeypatch.setattr("robomp.worker.register_cancel_hook", lambda hook: captured.append(hook))
    monkeypatch.setattr("robomp.worker.unregister_cancel_hook", lambda: None)

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    assert len(captured) == 1
    hook = captured[0]
    fake = _FakeRpcClient.instances[0]
    pre_stop = fake.stop_calls
    hook()  # Simulate the API/worker firing the cancel
    assert fake.stop_calls == pre_stop + 1
    assert len(fake.mark_closed_calls) == 1
    from omp_rpc import RpcProcessExitError

    assert isinstance(fake.mark_closed_calls[0], RpcProcessExitError)
    assert "cancelled by operator" in str(fake.mark_closed_calls[0])


class _ClassifiedRow:
    """Stand-in for `db.IssueRow` carrying just `.classification`."""

    def __init__(self, classification: str | None) -> None:
        self.classification = classification


def _make_inputs_with_classification(
    tmp_path: Path,
    settings: Settings,
    *,
    classification: str | None,
) -> tuple[worker.TaskInputs, SimpleNamespace]:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    row = _ClassifiedRow(classification) if classification else None
    inputs.db.get_issue = lambda _key: row  # type: ignore[attr-defined]
    bindings.db = inputs.db  # tools_called check uses inputs.db.get_issue
    return inputs, bindings


@pytest.mark.asyncio
async def test_run_rpc_sends_reminder_when_pr_class_quits_early(tmp_path: Path, settings: Settings) -> None:
    """`bug` classified turn that never calls a terminal tool gets a reminder."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification="bug")
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeRpcClient.instances[0]
    # kickoff + 2 reminders (default ROBOMP_TASK_COMPLETION_MAX_REMINDERS=2)
    assert len(fake.prompts) == 1 + settings.task_completion_max_reminders
    assert fake.prompts[0] == "kickoff"
    terminal_tools = {"gh_open_pr", "mark_unable_to_reproduce", "abort_task"}
    assert all(terminal_tools <= set(prompt.split("`")) for prompt in fake.prompts[1:])


@pytest.mark.asyncio
async def test_run_rpc_stops_reminding_after_terminal_tool(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A reminder turn that fires `gh_open_pr` halts the loop."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification="bug")

    # The first turn ends without a terminal tool; the agent calls
    # `gh_open_pr` during the first reminder turn.
    def _on_prompt(client: _FakeRpcClient, _prompt: str) -> None:
        if len(client.prompts) == 2:
            client.emit_tool_end("gh_open_pr")

    _install_prompt_hook(monkeypatch, _on_prompt)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    # kickoff + 1 reminder; second reminder NOT sent because gh_open_pr fired.
    assert len(fake.prompts) == 2, fake.prompts


@pytest.mark.asyncio
async def test_run_rpc_skips_reminder_for_non_pr_classification(tmp_path: Path, settings: Settings) -> None:
    """`question` classified turns are not enforced — no reminder."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification="question")
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeRpcClient.instances[0]
    assert len(fake.prompts) == 1


@pytest.mark.asyncio
async def test_run_rpc_skips_reminder_when_unclassified(tmp_path: Path, settings: Settings) -> None:
    """No classification (agent quit before classify_issue) → no reminder."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification=None)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeRpcClient.instances[0]
    assert len(fake.prompts) == 1


@pytest.mark.asyncio
async def test_run_rpc_review_pr_reminds_until_submit_pr_review(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="review_pr",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeRpcClient.instances[0]
    assert len(fake.prompts) == 1 + settings.task_completion_max_reminders
    assert fake.prompts[0] == "kickoff"
    assert all("submit_pr_review" in p for p in fake.prompts[1:])
    assert all("gh_open_pr" not in p for p in fake.prompts[1:])


@pytest.mark.asyncio
async def test_run_rpc_review_pr_stops_after_submit_without_dirty_probe(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)

    def _probe(_workspace, _slot_uid):  # type: ignore[no-untyped-def]
        raise AssertionError("review_pr must not run dirty-state probes")

    monkeypatch.setattr(worker, "_probe_workspace_dirty", _probe)
    _install_prompt_hook(monkeypatch, lambda client, _prompt: client.emit_tool_end("submit_pr_review"))
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="review_pr",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    assert fake.prompts == ["kickoff"]


@pytest.mark.asyncio
async def test_run_rpc_review_pr_still_reminds_when_submit_fails(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An errored terminal-tool end event does not count as the terminal action.

    omp_rpc normalizes tool commands run inside a `bash` call to the host-tool
    name, so a rejected `submit_pr_review` surfaces as an end event with
    `is_error=True` under its real name. Counting it would end the review task
    silently with no review submitted — the completion reminder must still
    fire.
    """
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)

    def _on_prompt(client: _FakeRpcClient, _prompt: str) -> None:
        client.emit_tool_end(
            "submit_pr_review",
            result={"content": [{"type": "text", "text": "GitHub rejected PR review: 422"}]},
            is_error=True,
        )

    _install_prompt_hook(monkeypatch, _on_prompt)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="review_pr",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    assert len(fake.prompts) == 1 + settings.task_completion_max_reminders
    assert all("submit_pr_review" in p for p in fake.prompts[1:])


@pytest.mark.asyncio
async def test_run_rpc_review_pr_stops_after_eval_bridged_submit(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A `submit_pr_review` reached through the eval bridge ends the review task.

    The only transport end event is the enclosing `eval`; the host-tool
    completion signal must still satisfy the terminal-action gate, otherwise
    the completion reminders make the agent submit the review again (#13583).
    """
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)

    def _on_prompt(client: _FakeRpcClient, _prompt: str) -> None:
        client.emit_host_tool_completed("submit_pr_review")
        client.emit_tool_end("eval")

    _install_prompt_hook(monkeypatch, _on_prompt)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="review_pr",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    assert fake.prompts == ["kickoff"]


class _LedgerDb:
    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []

    def log_tool_call(self, **row: Any) -> int:
        self.rows.append(row)
        return len(self.rows)


def _run_review_with_ledger(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    on_prompt: Callable[[_FakeRpcClient, SimpleNamespace], None],
) -> tuple[_LedgerDb, SimpleNamespace]:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    ledger = _LedgerDb()
    bindings.db = ledger
    monkeypatch.setattr("robomp.worker.host_tools.build", lambda _b: (SimpleNamespace(name="submit_pr_review"),))
    _install_prompt_hook(monkeypatch, lambda client, _prompt: on_prompt(client, bindings))
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="review_pr",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    return ledger, bindings


_REJECTION = {"content": [{"type": "text", "text": "Validation failed for tool submit_pr_review: event"}]}


@pytest.mark.asyncio
async def test_run_rpc_audits_host_tool_rejected_before_execute(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A host-tool call rejected before `execute()` still lands in the audit ledger (#17358)."""

    def _on_prompt(client: _FakeRpcClient, _bindings: SimpleNamespace) -> None:
        client.emit_tool_start("submit_pr_review", args={"body": "x", "event": "BOGUS"})
        client.emit_tool_end("submit_pr_review", result=_REJECTION, is_error=True)

    ledger, bindings = _run_review_with_ledger(tmp_path, settings, monkeypatch, _on_prompt)

    first = ledger.rows[0]
    assert first == {
        "issue_key": bindings.issue_key,
        "tool": "submit_pr_review",
        "args": {"body": "x", "event": "BOGUS"},
        "error": "Validation failed for tool submit_pr_review: event",
    }


@pytest.mark.asyncio
async def test_run_rpc_does_not_reaudit_errors_raised_inside_execute(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`execute()` audits its own failures; the end event must not add a second row."""

    def _on_prompt(client: _FakeRpcClient, bindings: SimpleNamespace) -> None:
        client.emit_tool_start("submit_pr_review", args={"body": "x"})
        bindings.entered_tool_calls.add("call-1")
        client.emit_tool_end("submit_pr_review", result=_REJECTION, is_error=True)

    ledger, bindings = _run_review_with_ledger(tmp_path, settings, monkeypatch, _on_prompt)

    assert ledger.rows == []
    assert bindings.entered_tool_calls == set()


# ---------------------------------------------------------------------------
# Dirty-state watchdog
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_rpc_sends_dirty_state_reminder_when_worktree_has_unpushed_work(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Agent ended its turn with unpushed commits → reminder fires; clean → loop exits."""
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    dirty = DirtyState(uncommitted=2, unpushed=1, summary="Unpushed commits (1):\nabc1234 wip")
    clean = DirtyState(uncommitted=0, unpushed=0, summary="")
    states = iter([dirty, clean])
    monkeypatch.setattr(worker, "_probe_workspace_dirty", lambda _ws, _slot: next(states, clean))

    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    assert len(fake.prompts) == 2, fake.prompts
    reminder = fake.prompts[1]
    assert "Unpushed commits" in reminder
    assert "abc1234" in reminder
    assert "{{" not in reminder, "template placeholder leaked"


@pytest.mark.asyncio
async def test_run_rpc_skips_dirty_state_reminder_when_worktree_is_clean(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Clean worktree at end of turn → no extra prompts."""
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    monkeypatch.setattr(
        worker,
        "_probe_workspace_dirty",
        lambda _ws, _slot: DirtyState(uncommitted=0, unpushed=0, summary=""),
    )

    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    assert len(fake.prompts) == 1


@pytest.mark.asyncio
async def test_run_rpc_caps_dirty_state_reminders_at_budget(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Persistently dirty workspace must not loop past the reminder budget."""
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    dirty = DirtyState(uncommitted=1, unpushed=0, summary="Uncommitted changes (1):\n?? oops.txt")
    monkeypatch.setattr(worker, "_probe_workspace_dirty", lambda _ws, _slot: dirty)

    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeRpcClient.instances[0]
    # kickoff + N reminders, capped at the configured budget (default 2).
    assert len(fake.prompts) == 1 + settings.task_completion_max_reminders


# ---------------------------------------------------------------------------
# Natives-cache capture-on-success
# ---------------------------------------------------------------------------


class _RecordingNativesCache:
    """Test double for `NativesCache`: records `capture` calls, optionally
    raises so we can verify exception swallowing."""

    def __init__(self, *, raise_on_capture: bool = False) -> None:
        self.capture_calls: list[tuple[str, str, Path]] = []
        self.raise_on_capture = raise_on_capture

    def capture(self, repo: str, key: str, native_dir: Path, **_kwargs) -> Path | None:
        self.capture_calls.append((repo, key, native_dir))
        if self.raise_on_capture:
            raise RuntimeError("simulated cache failure")
        return native_dir


def _make_capture_inputs(
    tmp_path: Path,
    settings: Settings,
    *,
    cache: _RecordingNativesCache | None,
    with_native_artifacts: bool,
) -> worker.TaskInputs:
    """Build a `TaskInputs` whose workspace optionally has built natives."""
    inputs, _ = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    # Replace the SimpleNamespace workspace with one carrying the fields
    # `_capture_natives_cache` needs (workspace_key + repo_full_name).
    ws = SimpleNamespace(
        root=inputs.workspace.root,
        session_dir=inputs.workspace.session_dir,
        repo_dir=inputs.workspace.repo_dir,
        branch=inputs.workspace.branch,
        workspace_key="acme__widgets__1",
        repo_full_name="acme/widgets",
    )
    if with_native_artifacts:
        native_dir = ws.repo_dir / "packages" / "natives" / "native"
        native_dir.mkdir(parents=True)
        (native_dir / "pi_natives.linux-arm64.node").write_bytes(b"ELFx")
        (native_dir / "index.d.ts").write_text("")
        (native_dir / "index.js").write_text("")
        (native_dir / "embedded-addon.js").write_text("")
    return worker.TaskInputs(
        settings=settings,
        db=inputs.db,
        github=inputs.github,
        git_transport=inputs.git_transport,
        repo=inputs.repo,
        issue=inputs.issue,
        workspace=ws,  # type: ignore[arg-type]
        delivery_id=inputs.delivery_id,
        attempts=inputs.attempts,
        slot_uid=inputs.slot_uid,
        natives_cache=cache,  # type: ignore[arg-type]
    )


def test_capture_natives_cache_no_op_without_cache(tmp_path: Path, settings: Settings) -> None:
    inputs = _make_capture_inputs(tmp_path, settings, cache=None, with_native_artifacts=True)
    # Just must not raise.
    worker._capture_natives_cache(inputs)


def test_capture_natives_cache_skips_without_artifacts(tmp_path: Path, settings: Settings) -> None:
    cache = _RecordingNativesCache()
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=False)
    worker._capture_natives_cache(inputs)
    # No artifacts → no key compute, no capture.
    assert cache.capture_calls == []


def test_capture_natives_cache_swallows_key_compute_failure(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = _RecordingNativesCache()
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=True)
    # Repo dir is not a git repo → natives_compute_key raises.
    # Already true for the SimpleNamespace workspace (repo_dir is plain tmp dir).
    worker._capture_natives_cache(inputs)
    assert cache.capture_calls == []


def test_capture_natives_cache_swallows_capture_exception(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = _RecordingNativesCache(raise_on_capture=True)
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=True)
    # Bypass git: stub the key compute so capture is reached.
    monkeypatch.setattr(worker, "natives_compute_key", lambda _repo_dir: "deadbeef")
    # Must not propagate the RuntimeError.
    worker._capture_natives_cache(inputs)
    assert len(cache.capture_calls) == 1


def test_capture_natives_cache_records_on_success(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = _RecordingNativesCache()
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=True)
    monkeypatch.setattr(worker, "natives_compute_key", lambda _repo_dir: "cafef00d")
    worker._capture_natives_cache(inputs)
    assert len(cache.capture_calls) == 1
    repo, key, native_dir = cache.capture_calls[0]
    assert repo == "acme/widgets"
    assert key == "cafef00d"
    assert native_dir == inputs.workspace.repo_dir / "packages" / "natives" / "native"


def _release_inputs(
    tmp_path: Path,
    settings: Settings,
    *,
    session_has_jsonl: bool,
) -> tuple[worker.TaskInputs, SimpleNamespace]:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=session_has_jsonl)
    inputs.issue = None
    inputs.release = worker.ReleaseTaskContext(
        tag="v17.2.8",
        version="17.2.8",
        round=2,
        max_rounds=5,
        head_sha="abc",
        default_branch="main",
        failures_text="tests failed",
        run_urls=("https://example/run",),
    )
    bindings.issue = None
    bindings.issue_key = "acme/widgets#v17.2.8"
    return inputs, bindings


def test_release_prompt_routes_fresh_and_resumed_sessions(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    inputs, _bindings = _release_inputs(tmp_path, settings, session_has_jsonl=False)
    monkeypatch.setattr(worker.persona, "kickoff_release", lambda **_kwargs: "fresh", raising=False)
    monkeypatch.setattr(worker.persona, "followup_release", lambda **_kwargs: "resumed", raising=False)
    kwargs = {
        "comment": None,
        "pr_number": None,
        "review_payload": None,
    }
    assert worker._build_prompt("handle_release_ci", inputs, resuming=False, **kwargs) == "fresh"
    assert worker._build_prompt("handle_release_ci", inputs, resuming=True, **kwargs) == "resumed"


@pytest.mark.asyncio
async def test_release_task_reminds_until_terminal_tool_runs(
    tmp_path: Path,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    inputs, bindings = _release_inputs(tmp_path, settings, session_has_jsonl=False)
    monkeypatch.setattr(worker.persona, "system_append_release", lambda **_kwargs: "SYS RELEASE", raising=False)
    monkeypatch.setattr(worker.persona, "followup_release", lambda **_kwargs: "retag or abort", raising=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(
            inputs,
            task_kind="handle_release_ci",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeRpcClient.instances[0]
    assert fake.kwargs["append_system_prompt"] == "SYS RELEASE"
    assert fake.kwargs["model"] in settings.release_model_pool
    assert fake.prompts == ["kickoff", *(["retag or abort"] * settings.task_completion_max_reminders)]
