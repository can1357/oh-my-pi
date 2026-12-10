"""Select the %pip interpreter and maintain its import overlay in the kernel."""

from __future__ import annotations

import errno
import hashlib
import importlib.util
import json
import os
import shutil
import site
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Protocol


class _Installer(Protocol):
    def __call__(
        self,
        cmd: list[str],
        on_text: Callable[[str], None] | None = None,
        env: dict[str, str] | None = None,
    ) -> int: ...


def _managed_env_dir() -> Path | None:
    root = os.environ.get("PI_PYTHON_PIP_ENVS")
    if not root or sys.prefix != sys.base_prefix:
        return None
    import platform
    import sysconfig

    if not (Path(sysconfig.get_path("stdlib")) / "EXTERNALLY-MANAGED").is_file():
        return None
    # Separate installations and incompatible builds without relying on the minor version alone.
    identity = (
        os.path.realpath(sys.base_prefix),
        os.path.realpath(sys.executable),
        sys.implementation.cache_tag,
        getattr(sys, "abiflags", ""),
        sysconfig.get_config_var("SOABI"),
        sysconfig.get_config_var("EXT_SUFFIX"),
        sysconfig.get_platform(),
        platform.machine(),
    )
    key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()[:16]
    return Path(root).absolute() / f"py{sys.version_info.major}.{sys.version_info.minor}-{key}"


@contextmanager
def _lock_env(env_dir: Path):
    # Keep the lock file in place: deleting it can split waiters across inodes.
    env_dir.parent.mkdir(parents=True, exist_ok=True)
    with env_dir.with_name(f"{env_dir.name}.lock").open("ab") as lock:
        if os.name == "nt":
            import msvcrt

            while True:
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as exc:
                    if exc.errno != errno.EACCES:
                        raise
                    time.sleep(0.1)
            try:
                yield
            finally:
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            yield


def _has_kernel_pip() -> bool:
    importlib.invalidate_caches()
    try:
        return importlib.util.find_spec("pip") is not None
    except (ImportError, ValueError):
        return False


def _bootstrap_pip(python: str, run: _Installer) -> int:
    # uv venv omits pip; some distro Pythons omit ensurepip or disable it.
    code = run([python, "-m", "ensurepip"])
    if code != 0 and (uv := shutil.which("uv")) is not None:
        code = run([uv, "pip", "install", "pip"], env={**os.environ, "UV_PYTHON": python})
    if code != 0:
        sys.stderr.write(
            f"%pip: {python} has no pip and it could not be bootstrapped"
            " (ensurepip failed and `uv` is not on PATH). Install `uv`, or your distribution's"
            " python3-pip/python3-venv package, then retry.\n"
        )
    return code


# Discover pip in the interpreter that will run it, without a second normal
# startup that would run its .pth hooks again. 69 (EX_UNAVAILABLE) is not a pip exit code.
_PIP_UNAVAILABLE = 69
_RUN_TARGET_PIP = f"""\
import importlib.util, runpy, sys
if importlib.util.find_spec('pip') is None:
    sys.exit({_PIP_UNAVAILABLE})
runpy.run_module('pip', run_name='__main__', alter_sys=True)
"""

# -S leaves startup hooks alone. Pass the known venv prefix explicitly since
# Python <3.14 reports the base prefix under -S, but knows the correct layout.
_SITE_DIRS = "import json, site, sys; print(json.dumps(site.getsitepackages([sys.argv[1]])))"


class PipTarget:
    def __init__(self) -> None:
        self._env_dir = _managed_env_dir()
        self._site_dirs: list[str] | None = None
        self._seen_pth: dict[Path, bytes] = {}

    def activate_existing(self) -> None:
        """Expose packages installed by earlier kernels without creating a venv."""
        if self._env_dir is not None:
            python = self._venv_python(self._env_dir)
            if python.is_file():
                self._refresh_sites(self._inspect_sites(python, self._env_dir))

    def run(self, argv: list[str], run: _Installer, on_text: Callable[[str], None]) -> int:
        env_dir = self._env_dir
        if env_dir is None:
            python = sys.executable
            if not _has_kernel_pip():
                code = _bootstrap_pip(python, run)
                if code != 0:
                    return code
            return run([python, "-m", "pip", *argv], on_text)
        with _lock_env(env_dir):
            python = self._venv_python(env_dir)
            if not python.is_file():
                code = self._create_venv(env_dir, run)
                if code != 0:
                    sys.stderr.write(
                        f"%pip: {sys.executable} is externally managed (PEP 668) and the venv for"
                        f" installs could not be created at {env_dir}. Install `uv`, or your"
                        " distribution's python3-venv package, then retry.\n"
                    )
                    return code
                self._site_dirs = None
            paths = self._inspect_sites(python, env_dir)
            code = run([str(python), "-c", _RUN_TARGET_PIP, *argv], on_text)
            if code == _PIP_UNAVAILABLE:
                code = _bootstrap_pip(str(python), run)
                if code == 0:
                    code = run([str(python), "-m", "pip", *argv], on_text)
            self._refresh_sites(paths)
            return code

    @staticmethod
    def _venv_python(env_dir: Path) -> Path:
        if os.name == "nt":
            return env_dir / "Scripts" / "python.exe"
        return env_dir / "bin" / "python"

    @staticmethod
    def _create_venv(env_dir: Path, run: _Installer) -> int:
        # Only publish a complete venv. The temporary parent is cleaned up even
        # if cancelling the cell interrupts an installer.
        with tempfile.TemporaryDirectory(prefix=f".{env_dir.name}-", dir=env_dir.parent) as tmp:
            staging = Path(tmp) / "venv"
            code = run([sys.executable, "-m", "venv", "--system-site-packages", "--without-pip", str(staging)])
            if code != 0 and (uv := shutil.which("uv")) is not None:
                # Debian without python3-venv may not have the stdlib module.
                if staging.exists():
                    shutil.rmtree(staging)
                code = run([uv, "venv", "--quiet", "--system-site-packages", "--python", sys.executable, str(staging)])
            if code == 0:
                staging.rename(env_dir)
            return code

    def _inspect_sites(self, python: Path, env_dir: Path) -> list[str]:
        if self._site_dirs is None:
            output = subprocess.check_output(
                [str(python), "-S", "-c", _SITE_DIRS, str(env_dir)],
                stdin=subprocess.DEVNULL,
            )
            self._site_dirs = json.loads(output)
        return self._site_dirs

    def _refresh_sites(self, paths: list[str]) -> None:
        previous = set(sys.path)
        known = site._init_pathinfo()
        seen: dict[Path, bytes] = {}
        for path in paths:
            if not os.path.isdir(path):
                continue
            directory, key = site.makepath(path)
            if key not in known:
                sys.path.append(directory)
                known.add(key)
            for pth in sorted(Path(directory).glob("*.pth")):
                if pth.name.startswith("."):
                    continue
                try:
                    digest = hashlib.sha256(pth.read_bytes()).digest()
                except OSError:
                    continue
                seen[pth] = digest
                if self._seen_pth.get(pth) != digest:
                    site.addpackage(directory, pth.name, known)
        if seen != self._seen_pth:
            importlib.invalidate_caches()
        self._seen_pth = seen

        # Like --system-site-packages, prefer overlay entries over the user and
        # system sites. Preserve paths that executable .pth lines inserted earlier.
        system = set(site.getsitepackages())
        if site.ENABLE_USER_SITE:
            system.add(site.getusersitepackages())
        at = next((i for i, entry in enumerate(sys.path) if entry in system), len(sys.path))
        tail = sys.path[at:]
        added = [entry for entry in tail if entry not in previous]
        if added:
            sys.path[at:] = added + [entry for entry in tail if entry in previous]
