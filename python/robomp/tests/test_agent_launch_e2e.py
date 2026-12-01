"""Real agent launches through `worker._run_rpc_blocking`, against a scripted model.

Runs only when `ROBOMP_TEST_OMP_COMMAND` names an omp command: an installed
`omp`, or a wrapper that runs `packages/coding-agent/src/cli.ts` with bun. A
stand-in OpenAI-compatible server answers like
`packages/coding-agent/test/rpc-wire/fake-openai-server.ts`: a user message
with `run_command <line>` gets one `bash` call running `<line>`, a tool result
gets its text back, anything else gets `pong`.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from omp_rpc import RpcError

from robomp import git_ops, worker
from robomp.config import Settings
from robomp.sandbox import _provision_runtime_dirs

_OMP_COMMAND = os.environ.get("ROBOMP_TEST_OMP_COMMAND", "")

pytestmark = pytest.mark.skipif(not _OMP_COMMAND, reason="ROBOMP_TEST_OMP_COMMAND names no omp command")

_USAGE = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "".join(str(part.get("text", "")) for part in content or () if isinstance(part, dict))


def _scripted_reply(request: dict[str, Any]) -> dict[str, Any]:
    messages = request.get("messages") or [{}]
    last = messages[-1]
    text = _text(last.get("content"))
    if last.get("role") == "tool":
        return {"role": "assistant", "content": f"tool said: {text}"}
    if last.get("role") == "user" and "run_command " in text:
        command = text.split("run_command ", 1)[1].split("\n", 1)[0]
        call = {"name": "bash", "arguments": json.dumps({"command": command})}
        tool_call = {"index": 0, "id": "call_bash", "type": "function", "function": call}
        return {"role": "assistant", "tool_calls": [tool_call]}
    return {"role": "assistant", "content": "pong"}


class _ScriptedModel(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self._send("application/json", json.dumps({"object": "list", "data": [{"id": "fake-model"}]}))

    def do_POST(self) -> None:
        request = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))))
        message = _scripted_reply(request)
        finish = "tool_calls" if "tool_calls" in message else "stop"
        base = {"id": "chatcmpl-fake", "created": 0, "model": "fake-model"}
        if not request.get("stream"):
            body = {**base, "object": "chat.completion", "usage": _USAGE}
            body["choices"] = [{"index": 0, "message": message, "finish_reason": finish}]
            self._send("application/json", json.dumps(body))
            return
        chunk = {**base, "object": "chat.completion.chunk"}
        chunks = [
            {**chunk, "choices": [{"index": 0, "delta": message, "finish_reason": None}]},
            {**chunk, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
            {**chunk, "choices": [], "usage": _USAGE},
        ]
        self._send("text/event-stream", "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n")

    def _send(self, content_type: str, body: str) -> None:
        data = body.encode()
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format: str, *args: Any) -> None:
        pass


@pytest.fixture
def robomp_env(env: dict[str, str], monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[None]:
    """robomp's env for a real launch with no agent home: the omp command, and its models.yml.

    The models file names the scripted model, and gives the `anthropic` provider a local port that is bound and not
    listening, so a connection to it is refused: a made-up key that reached the agent goes to no real provider.
    """
    server = ThreadingHTTPServer(("127.0.0.1", 0), _ScriptedModel)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    closed = socket.socket()
    closed.bind(("127.0.0.1", 0))
    (Path(os.environ["PI_CODING_AGENT_DIR"]) / "models.yml").write_text(
        "providers:\n"
        "  fake:\n"
        f"    baseUrl: http://127.0.0.1:{server.server_port}/v1\n"
        "    auth: none\n"
        "    api: openai-completions\n"
        "    models:\n"
        "      - id: fake-model\n"
        "        name: Fake Model\n"
        "        reasoning: false\n"
        "  anthropic:\n"
        f"    baseUrl: http://127.0.0.1:{closed.getsockname()[1]}\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("ROBOMP_OMP_COMMAND", _OMP_COMMAND)
    monkeypatch.setenv("ROBOMP_MODEL", "fake/fake-model")
    monkeypatch.setenv("ROBOMP_THINKING", "off")
    monkeypatch.setenv("ROBOMP_TASK_COMPLETION_MAX_REMINDERS", "0")
    monkeypatch.setenv("HOME", str(tmp_path / "operator-home"))
    monkeypatch.setattr(git_ops, "_AGENT_HOME", tmp_path / "missing-agent-home")
    monkeypatch.setattr(worker, "_AGENT_HOME_STAGE", tmp_path / "missing-agent-home-stage")
    monkeypatch.setattr(worker.host_tools, "build", lambda _bindings: ())
    monkeypatch.setattr(worker.persona, "system_append", lambda *, repo, issue, workspace, bot_login: "SYS")
    try:
        yield
    finally:
        server.shutdown()
        server.server_close()
        closed.close()


def _launch(tmp_path: Path, prompt: str) -> Path:
    """Run one triage turn of a real agent in a fresh workspace; return its session dir."""
    settings = Settings()  # type: ignore[call-arg]
    root = tmp_path / "workspace"
    workspace = SimpleNamespace(root=root, session_dir=root / "session", repo_dir=root / "repo", branch="robomp/1")
    workspace.session_dir.mkdir(parents=True)
    workspace.repo_dir.mkdir()
    _provision_runtime_dirs(root)
    repo = SimpleNamespace(full_name="acme/widgets", owner="acme", name="widgets")
    issue = SimpleNamespace(repo="acme/widgets", number=1, title="bug")
    inputs = worker.TaskInputs(
        settings=settings,
        db=SimpleNamespace(set_event_model=lambda _did, _model: None, get_issue=lambda _key: None),  # type: ignore[arg-type]
        github=SimpleNamespace(),  # type: ignore[arg-type]
        git_transport=SimpleNamespace(),  # type: ignore[arg-type]
        repo=repo,  # type: ignore[arg-type]
        issue=issue,  # type: ignore[arg-type]
        workspace=workspace,  # type: ignore[arg-type]
        delivery_id="d-e2e",
        attempts=0,
        slot_uid=None,
    )
    bindings = SimpleNamespace(workspace=workspace, repo=repo, issue=issue, issue_key="acme/widgets#1", abort=None)
    loop = asyncio.new_event_loop()
    try:
        worker._run_rpc_blocking(inputs, task_kind="triage_issue", prompt=prompt, loop=loop, bindings=bindings)  # type: ignore[arg-type]
    finally:
        loop.close()
    return workspace.session_dir


def _bash_outputs(session_dir: Path) -> list[str]:
    """The text of each `bash` tool result in the session's transcript."""
    outputs = []
    for transcript in session_dir.rglob("*.jsonl"):
        for line in transcript.read_text(encoding="utf-8").splitlines():
            message = json.loads(line).get("message") or {}
            if message.get("role") == "toolResult" and message.get("toolName") == "bash":
                outputs.append(_text(message.get("content")))
    return outputs


@pytest.mark.usefixtures("robomp_env")
def test_the_agents_bash_gets_no_variable_off_the_list(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Every command the agent runs sees the agent's env (omp gives its `bash`
    # tool every variable the agent has). A made-up secret in robomp's env, on
    # no list, must not be there; `PATH`, on the list, is the control.
    monkeypatch.setenv("SOME_OTHER_SECRET", "made-up-other-secret")
    check = 'for n in PATH SOME_OTHER_SECRET; do if printenv "$n" >/dev/null; then echo "$n set"; else echo "$n unset"; fi; done'

    session_dir = _launch(tmp_path, f"run_command {check}")

    assert _bash_outputs(session_dir) == ["PATH set\nSOME_OTHER_SECRET unset\n"]


@pytest.mark.usefixtures("robomp_env")
def test_an_unlisted_provider_key_fails_the_launch_naming_the_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A host run whose model key is in robomp's env but not in
    # `ROBOMP_AGENT_ENV` must fail loudly with omp's own error, not run the
    # task without a model. The models file sends `anthropic` to a refused
    # local port, and the proxy variables name a closed port with no proxy
    # exceptions and no inherited `ANTHROPIC_BASE_URL`, so a key that did reach
    # the agent reaches no real provider.
    monkeypatch.setenv("ANTHROPIC_API_KEY", "made-up-anthropic-key")
    monkeypatch.setenv("ROBOMP_MODEL", "anthropic/claude-sonnet-4-6")
    for name in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
        monkeypatch.setenv(name, "http://127.0.0.1:9")
    for name in ("NO_PROXY", "no_proxy", "ANTHROPIC_BASE_URL"):
        monkeypatch.delenv(name, raising=False)

    with pytest.raises(RpcError, match="No API key found for anthropic"):
        _launch(tmp_path, "say hello")
