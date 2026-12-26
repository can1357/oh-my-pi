from __future__ import annotations

# OMP prelude helpers (loaded once into the runner namespace)
if "__omp_prelude_loaded__" not in globals():
    __omp_prelude_loaded__ = True
    from pathlib import Path
    import asyncio, collections.abc, inspect, os, json, math, re, time, types, typing
    # Private aliases: cell code may rebind `asyncio`/`inspect` in the shared namespace.
    import asyncio as _omp_asyncio, inspect as _omp_inspect
    from urllib.parse import unquote


    # __omp_emit_status / __omp_emit_image are injected by runner.py before the
    # prelude executes; they write `status` / `image` frames for the current cell.
    _emit_status = __omp_emit_status  # type: ignore[name-defined]
    _emit_image = __omp_emit_image  # type: ignore[name-defined]

    def env(key: str | None = None, value: str | None = None):
        """Get/set environment variables."""
        if key is None:
            items = dict(sorted(os.environ.items()))
            _emit_status("env", count=len(items), keys=list(items.keys())[:20])
            return items
        if value is not None:
            os.environ[key] = value
            _emit_status("env", key=key, value=value, action="set")
            return value
        val = os.environ.get(key)
        _emit_status("env", key=key, value=val, action="get")
        return val

    _OMP_INTERNAL_URL_RE = re.compile(r"^([a-z][a-z0-9+.-]*)://(.*)$", re.IGNORECASE)

    def _omp_url_roots() -> dict:
        """On-disk roots for internal-URL schemes, keyed by scheme (PI_EVAL_LOCAL_ROOTS)."""
        try:
            roots = json.loads(os.environ.get("PI_EVAL_LOCAL_ROOTS") or "{}")
        except (ValueError, TypeError):
            return {}
        return roots if isinstance(roots, dict) else {}

    def _omp_pending_url_roots() -> set[str]:
        """Schemes whose root must be awaited through `__url_root__` before `read()`/`write()`."""
        raw = os.environ.get("PI_EVAL_PENDING_URL_ROOTS") or ""
        if not raw:
            return set()
        return {item.strip().lower() for item in raw.split(",") if item.strip()}

    _omp_ready_url_roots_cache: tuple[object, dict[str, str]] = (None, {})

    def _should_delegate_read(path: str | Path) -> bool:
        """Delegate `scheme://` reads to the read tool unless the scheme has an injected root."""
        if not isinstance(path, str):
            return False
        match = _OMP_INTERNAL_URL_RE.match(path)
        if match is None:
            return False
        scheme = match.group(1).lower()
        return scheme not in _omp_url_roots() and scheme not in _omp_pending_url_roots()

    def _read_line_selector(offset: int, limit: int | None) -> str | None:
        if offset <= 1 and limit is None:
            return None
        start = max(1, offset)
        if limit is None:
            return f"{start}-"
        return f"{start}-{start + limit - 1}"

    def _read_tool_text(path: str) -> str:
        result = _bridge_call("read", {"path": path})
        if isinstance(result, dict) and "text" in result:
            return result["text"]
        return result

    def _read_through_tool(path: str, offset: int, limit: int | None) -> str:
        if limit is not None and limit <= 0:
            return ""
        # `:raw` reads come back whole through the bridge: no row prefixes, pages or cut lines.
        # Web URLs keep their reader text; `:raw` there means the original HTML.
        if not re.match(r"https?://", path, re.IGNORECASE) and not re.search(r":raw(?::|$)", path, re.IGNORECASE):
            path = f"{path}:raw"
        selector = _read_line_selector(offset, limit)
        return _read_tool_text(path if selector is None else f"{path}:{selector}")

    def _resolve_omp_path(path: str | Path, op: str = "read") -> Path:
        """Map a helper path to a real filesystem Path.

        A `scheme://…` whose scheme has an injected on-disk root (via
        PI_EVAL_LOCAL_ROOTS) is rewritten under that root so it lands where
        `read scheme://…` resolves — not a literal `scheme:/` directory under
        the cwd (which `Path("scheme://x")` collapses to). Plain paths pass
        through unchanged; any other `scheme://` is rejected."""
        if not isinstance(path, str):
            return Path(path)
        match = _OMP_INTERNAL_URL_RE.match(path)
        if not match:
            return Path(path)
        scheme = match.group(1).lower()
        root: str | None = None
        if scheme in _omp_pending_url_roots() and _tool_bridge_available():
            global _omp_ready_url_roots_cache
            run_getter = globals().get("__omp_current_run_id__")
            run_id = run_getter() if callable(run_getter) else globals().get("__omp_run_id__")
            run_key = (
                os.environ.get("PI_TOOL_BRIDGE_SESSION"),
                run_id,
                os.environ.get("PI_EVAL_LOCAL_ROOTS"),
                os.environ.get("PI_EVAL_PENDING_URL_ROOTS"),
            )
            cache_key, cache = _omp_ready_url_roots_cache
            if cache_key != run_key:
                cache = {}
                _omp_ready_url_roots_cache = (run_key, cache)
            cached = cache.get(scheme)
            if cached:
                root = cached
            else:
                ready_root = _bridge_call("__url_root__", {"scheme": scheme, "op": op})
                if isinstance(ready_root, str) and ready_root:
                    cache[scheme] = ready_root
                    root = ready_root
        if not root:
            root = _omp_url_roots().get(scheme)
        if not root:
            raise ValueError(f"Protocol paths are not supported by this helper: {path}")
        relative = unquote(match.group(2).replace("\\", "/"))
        # Mirror the host `path.resolve`/`resolveLocalUrlToPath`: normalize and
        # make absolute WITHOUT realpath'ing symlinks (Path.resolve would turn
        # /tmp into /private/tmp and diverge from the read-side resolution).
        root_path = os.path.abspath(root)
        if relative == "":
            return Path(root_path)
        rel_path = Path(relative)
        if rel_path.is_absolute() or ".." in rel_path.parts:
            raise ValueError(f"Unsafe {scheme}:// path (absolute or traversal): {path}")
        resolved = os.path.abspath(os.path.join(root_path, relative))
        if resolved != root_path and not resolved.startswith(root_path + os.sep):
            raise ValueError(f"{scheme}:// path escapes its root: {path}")
        return Path(resolved)

    def read(path: str | Path, offset: int = 1, limit: int | None = None) -> str:
        """Read file or read-tool URI contents. offset/limit are 1-indexed lines."""
        if _should_delegate_read(path):
            return _read_through_tool(path, offset, limit)
        else:
            p = _resolve_omp_path(path)
            if p.is_dir():
                # The read tool renders the listing.
                return _read_through_tool(str(p), offset, limit)
        data = p.read_text(encoding="utf-8")
        lines = data.splitlines(keepends=True)
        if offset > 1 or limit is not None:
            start = max(0, offset - 1)
            end = start + limit if limit else len(lines)
            lines = lines[start:end]
            data = "".join(lines)
        preview = data[:500]
        _emit_status("read", path=str(p), chars=len(data), preview=preview)
        return data

    def write(path: str | Path, content: str) -> Path | str:
        """Write file contents (create parents). `scheme://` paths without an on-disk root go through the write tool."""
        if _should_delegate_read(path):
            result = _bridge_call("write", {"path": path, "content": content})
            # A failed write (an agent that cannot take the message, a read-only scheme) is a result, not a raise.
            if isinstance(result, dict) and result.get("isError"):
                raise RuntimeError(f"write() to {path} failed: {result.get('text', '')}")
            _emit_status("write", path=str(path), chars=len(content))
            return path
        p = _resolve_omp_path(path, "write")
        if _tool_bridge_available():
            # The host writes it (`eval/write-bridge.ts`) so the session's change journal records it.
            try:
                _bridge_call("__write__", {"path": os.path.abspath(p), "content": content})
            except RuntimeError as exc:
                # An interrupted cell's bridge rejects new calls; cleanup code (`finally:`) still writes.
                if "eval cell was interrupted" not in str(exc):
                    raise
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(content, encoding="utf-8", newline="")
        else:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content, encoding="utf-8", newline="")
        _emit_status("write", path=str(p), chars=len(content))
        return p

    class ShellError(RuntimeError):
        """An ``sh(...)`` command that exited non-zero (``exit_code``) or timed out (``exit_code`` None)."""

        def __init__(self, message: str, output: str, exit_code: int | None):
            super().__init__(message)
            self.output = output
            self.exit_code = exit_code

    def sh(command: str, timeout: float | None = None) -> str:
        """Run ``command`` on the embedded bash engine and return its output.

        The host side lives in ``eval/shell-bridge.ts``. Raises ShellError on a
        non-zero exit or timeout.
        """
        if not isinstance(command, str):
            raise TypeError(f"sh() expects a command string (got {type(command).__name__})")
        args = {"command": command}
        if timeout is not None:
            args["timeout"] = timeout
        result = _bridge_call("__shell__", args)
        output = result.get("output", "")
        exit_code = result.get("exitCode")
        if exit_code == 0:
            return output
        status = f"timed out after {timeout}s" if result.get("timedOut") else f"exited with code {exit_code}"
        detail = f"\n{output.rstrip()}" if output else ""
        raise ShellError(f"$ {command}: {status}{detail}", output, exit_code)

    def output(
        *ids: str,
        format: str = "raw",
        query: str | None = None,
        offset: int | None = None,
        limit: int | None = None,
    ) -> str | dict | list[dict]:
        """Read task/agent output by ID. Returns text or JSON depending on format.

        Args:
            *ids: Output IDs to read (e.g., 'scout_0', 'reviewer_1')
            format: 'raw' (default), 'json' (dict with metadata), 'stripped' (no ANSI)
            query: jq-like query for JSON outputs (e.g., '.endpoints[0].file')
            offset: Line number to start reading from (1-indexed)
            limit: Maximum number of lines to read

        Returns:
            Single ID: str (format='raw'/'stripped') or dict (format='json')
            Multiple IDs: list of dict with 'id' and 'content'/'data' keys

        Examples:
            output('scout_0')  # Read as raw text
            output('reviewer_0', format='json')  # Read with metadata
            output('scout_0', query='.files[0]')  # Extract JSON field
            output('scout_0', offset=10, limit=20)  # Lines 10-29
            output('scout_0', 'reviewer_1')  # Read multiple outputs
        """
        # Prefer PI_ARTIFACTS_DIR so subagents resolve through the parent's
        # shared artifacts dir; fall back to deriving from PI_SESSION_FILE
        # for legacy callers / top-level sessions where the two coincide.
        artifacts_dir = os.environ.get("PI_ARTIFACTS_DIR")
        if not artifacts_dir:
            session_file = os.environ.get("PI_SESSION_FILE")
            if not session_file:
                _emit_status("output", error="No session file available")
                raise RuntimeError("No session - output artifacts unavailable")
            artifacts_dir = session_file.rsplit(".", 1)[0]  # Strip .jsonl extension
        if not Path(artifacts_dir).exists():
            _emit_status(
                "output", error="Artifacts directory not found", path=artifacts_dir
            )
            raise RuntimeError(f"No artifacts directory found: {artifacts_dir}")

        if not ids:
            _emit_status("output", error="No IDs provided")
            raise ValueError("At least one output ID is required")

        if query and (offset is not None or limit is not None):
            _emit_status("output", error="query cannot be combined with offset/limit")
            raise ValueError("query cannot be combined with offset/limit")

        results: list[dict] = []
        not_found: list[str] = []

        for output_id in ids:
            output_path = Path(artifacts_dir) / f"{output_id}.md"
            if not output_path.exists():
                not_found.append(output_id)
                continue

            raw_content = output_path.read_text(encoding="utf-8")
            raw_lines = raw_content.splitlines()
            total_lines = len(raw_lines)

            selected_content = raw_content
            range_info: dict | None = None

            # Handle query
            if query:
                try:
                    json_value = json.loads(raw_content)
                except json.JSONDecodeError as e:
                    _emit_status("output", id=output_id, error=f"Not valid JSON: {e}")
                    raise ValueError(f"Output {output_id} is not valid JSON: {e}")

                # Apply jq-like query
                result_value = _apply_query(json_value, query)
                try:
                    selected_content = (
                        json.dumps(result_value, indent=2)
                        if result_value is not None
                        else "null"
                    )
                except (TypeError, ValueError):
                    selected_content = str(result_value)

            # Handle offset/limit
            elif offset is not None or limit is not None:
                start_line = max(1, offset or 1)
                if start_line > total_lines:
                    _emit_status(
                        "output",
                        id=output_id,
                        error=f"Offset {start_line} beyond end ({total_lines} lines)",
                    )
                    raise ValueError(
                        f"Offset {start_line} is beyond end of output ({total_lines} lines) for {output_id}"
                    )

                effective_limit = (
                    limit if limit is not None else total_lines - start_line + 1
                )
                end_line = min(total_lines, start_line + effective_limit - 1)
                selected_lines = raw_lines[start_line - 1 : end_line]
                selected_content = "\n".join(selected_lines)
                range_info = {
                    "start_line": start_line,
                    "end_line": end_line,
                    "total_lines": total_lines,
                }

            # Strip ANSI codes if requested
            if format == "stripped":
                import re

                selected_content = re.sub(r"\x1b\[[0-9;]*m", "", selected_content)

            # Build result
            if format == "json":
                result_data = {
                    "id": output_id,
                    "path": str(output_path),
                    "line_count": total_lines
                    if not query
                    else len(selected_content.splitlines()),
                    "char_count": len(raw_content)
                    if not query
                    else len(selected_content),
                    "content": selected_content,
                }
                if range_info:
                    result_data["range"] = range_info
                if query:
                    result_data["query"] = query
                results.append(result_data)
            else:
                results.append({"id": output_id, "content": selected_content})

        # Handle not found
        if not_found:
            available = sorted([f.stem for f in Path(artifacts_dir).glob("*.md")])
            error_msg = f"Output not found: {', '.join(not_found)}"
            if available:
                error_msg += f"\n\nAvailable outputs: {', '.join(available[:20])}"
                if len(available) > 20:
                    error_msg += f" (and {len(available) - 20} more)"
            _emit_status("output", not_found=not_found, available_count=len(available))
            raise FileNotFoundError(error_msg)

        # Return format
        if len(ids) == 1:
            if format == "json":
                _emit_status("output", id=ids[0], chars=results[0]["char_count"])
                return results[0]
            _emit_status("output", id=ids[0], chars=len(results[0]["content"]))
            return results[0]["content"]

        # Multiple IDs
        if format == "json":
            total_chars = sum(r["char_count"] for r in results)
            _emit_status("output", count=len(results), total_chars=total_chars)
            return results

        combined_output: list[dict] = []
        for r in results:
            combined_output.append({"id": r["id"], "content": r["content"]})
        total_chars = sum(len(r["content"]) for r in combined_output)
        _emit_status("output", count=len(combined_output), total_chars=total_chars)
        return combined_output

    def _apply_query(data: any, query: str) -> any:
        """Apply jq-like query to data. Supports .key, [index], and chaining."""
        if not query:
            return data

        query = query.strip()
        if query.startswith("."):
            query = query[1:]
        if not query:
            return data

        # Parse query into tokens
        tokens = []
        current_token = ""
        i = 0
        while i < len(query):
            ch = query[i]
            if ch == ".":
                if current_token:
                    tokens.append(("key", current_token))
                    current_token = ""
            elif ch == "[":
                if current_token:
                    tokens.append(("key", current_token))
                    current_token = ""
                # Find matching ]
                j = i + 1
                while j < len(query) and query[j] != "]":
                    j += 1
                bracket_content = query[i + 1 : j]
                if bracket_content.startswith('"') and bracket_content.endswith('"'):
                    tokens.append(("key", bracket_content[1:-1]))
                else:
                    tokens.append(("index", int(bracket_content)))
                i = j
            else:
                current_token += ch
            i += 1
        if current_token:
            tokens.append(("key", current_token))

        # Apply tokens
        current = data
        for token_type, value in tokens:
            if token_type == "index":
                if not isinstance(current, list) or value >= len(current):
                    return None
                current = current[value]
            elif token_type == "key":
                if not isinstance(current, dict) or value not in current:
                    return None
                current = current[value]

        return current

    def _tool_proxy_from_env() -> tuple[str, str, str]:
        base = os.environ.get("PI_TOOL_BRIDGE_URL")
        token = os.environ.get("PI_TOOL_BRIDGE_TOKEN")
        session = os.environ.get("PI_TOOL_BRIDGE_SESSION")
        if not base or not token or not session:
            raise RuntimeError("tool bridge is unavailable in this kernel")
        return (base.rstrip("/"), token, session)

    def _tool_bridge_available() -> bool:
        """Whether this kernel runs under a host session with an executing cell (`_bridge_call` can reach it)."""
        try:
            _tool_proxy_from_env()
        except RuntimeError:
            return False
        getter = globals().get("__omp_current_run_id__")
        return not callable(getter) or bool(getter())

    import urllib.error, urllib.request

    # urllib discovers environment and macOS SystemConfiguration proxies. This
    # host-owned loopback endpoint must always connect directly.
    _BRIDGE_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _bridge_call(name: str, args: dict):
        """POST one request to the host tool bridge and return its `value`."""
        base, token, session = _tool_proxy_from_env()
        _run_id_getter = globals().get("__omp_current_run_id__")
        _run_id = (
            _run_id_getter()
            if callable(_run_id_getter)
            else globals().get("__omp_run_id__")
        )
        # Only the runner tracks executing cells; a bare prelude (no getter) sends what it has.
        if callable(_run_id_getter) and not _run_id:
            raise RuntimeError(
                f"bridge call {name!r} ran outside an executing cell: helper and tool calls must settle"
                " inside the cell that started them (a task left running after its cell cannot call tools)"
            )
        payload = {
            "session": session,
            "run": _run_id,
            "name": name,
            "args": args,
        }
        payload = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{base}/v1/tool",
            data=payload,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
        )
        try:
            with _BRIDGE_OPENER.open(req) as resp:
                body = resp.read()
        except urllib.error.HTTPError as exc:
            body = exc.read()
        try:
            data = json.loads(body)
        except json.JSONDecodeError:
            raise RuntimeError(
                f"bridge call {name!r}: non-JSON response: {body[:200]!r}"
            ) from None
        if not isinstance(data, dict) or not data.get("ok"):
            msg = (data or {}).get("error") if isinstance(data, dict) else None
            raise RuntimeError(msg or f"bridge call {name!r} failed")
        return data.get("value")

    def _surface_bridged_tool_images(value):
        """Surface bridge metadata/images without leaking opaque payloads to cell code."""
        if not isinstance(value, dict):
            return value
        images = value.get("images")
        if not isinstance(images, list) or not images:
            return value
        shown = 0
        for image in images:
            if isinstance(image, dict) and isinstance(image.get("data"), str) and _emit_image(image):
                shown += 1
        if shown == 0:
            return value
        surfaced = {key: item for key, item in value.items() if key != "images"}
        suffix = "" if shown == 1 else "s"
        surfaced["images"] = f"({shown} image{suffix} displayed)"
        return surfaced

    async def _omp_prelude(name: str, parameters):
        """Invoke one enabled eval prelude capability through the host bridge."""
        value = await _omp_asyncio.to_thread(
            _bridge_call,
            "__prelude__",
            {"name": name, "parameters": parameters},
        )
        return _surface_bridged_tool_images(value)

    class _ToolResult(dict):
        """A bridged tool's result: a dict whose keys also read as attributes (`r.text`, `r["text"]`)."""

        __slots__ = ()

        @property
        def isError(self) -> bool:
            """The host sets the key only on a failed result."""
            return self.get("isError", False)

        def __getattr__(self, name: str):
            try:
                return self[name]
            except KeyError:
                raise AttributeError(
                    f"tool result has no {name!r}; it has: {', '.join(self)}"
                ) from None

    class _ToolCallable:
        """Invokes one host-side tool via the loopback HTTP bridge."""

        __slots__ = ("_name",)

        def __init__(self, name: str):
            self._name = name

        def __repr__(self) -> str:
            return f"<tool.{self._name}>"

        async def __call__(self, args=None, /, **kwargs):
            if isinstance(args, str) and not kwargs:
                # FREEFORM tools (e.g. `edit`) take their raw text; the host maps it to `{input}`.
                merged: dict | str = args
            elif args is None:
                merged = dict(kwargs)
            elif isinstance(args, dict):
                merged = {**args, **kwargs}
            else:
                raise TypeError(
                    f"tool.{self._name}(...) expects a dict of arguments or a FREEFORM tool's raw text (got {type(args).__name__})"
                )
            value = _surface_bridged_tool_images(
                await _omp_asyncio.to_thread(_bridge_call, self._name, merged)
            )
            return _ToolResult(value) if isinstance(value, dict) else value

    def _annotation_schema(annotation) -> dict:
        """Map supported Python annotations to JSON Schema."""
        if annotation is _omp_inspect.Parameter.empty or annotation is typing.Any:
            return {}

        origin = typing.get_origin(annotation)
        args = typing.get_args(annotation)
        if origin is typing.Annotated:
            schema = _annotation_schema(args[0])
            description = next((item for item in args[1:] if isinstance(item, str)), None)
            if description is not None:
                schema = {**schema, "description": description}
            return schema
        if origin is typing.Literal:
            return {"enum": list(args)}
        # `X | Y` unions (types.UnionType) exist from Python 3.10 only.
        if origin in (typing.Union, getattr(types, "UnionType", typing.Union)):
            non_null = [item for item in args if item is not type(None)]
            if len(non_null) == 1 and len(non_null) != len(args):
                return {
                    "anyOf": [
                        _annotation_schema(non_null[0]),
                        {"type": "null"},
                    ]
                }
            return {}

        if annotation is str:
            return {"type": "string"}
        if annotation is int:
            return {"type": "integer"}
        if annotation is float:
            return {"type": "number"}
        if annotation is bool:
            return {"type": "boolean"}

        array_origins = {
            list,
            tuple,
            set,
            collections.abc.Sequence,
        }
        if annotation in array_origins or origin in array_origins:
            schema = {"type": "array"}
            if args:
                schema["items"] = _annotation_schema(args[0])
            return schema

        object_origins = {
            dict,
            collections.abc.Mapping,
        }
        if annotation in object_origins or origin in object_origins:
            schema = {"type": "object"}
            if len(args) >= 2:
                schema["additionalProperties"] = _annotation_schema(args[1])
            return schema
        return {}

    def _tool_schema(fn) -> dict:
        """Infer one eval-defined tool's object schema from its signature."""
        signature = _omp_inspect.signature(fn)
        try:
            hints = typing.get_type_hints(fn, include_extras=True)
        except Exception:
            hints = getattr(fn, "__annotations__", {})
        properties = {}
        required = []
        for parameter in signature.parameters.values():
            if parameter.kind is _omp_inspect.Parameter.POSITIONAL_ONLY:
                raise TypeError("tool parameters must be keyword-capable")
            if parameter.kind in (
                _omp_inspect.Parameter.VAR_POSITIONAL,
                _omp_inspect.Parameter.VAR_KEYWORD,
            ):
                continue
            schema = _annotation_schema(hints.get(parameter.name, parameter.annotation))
            if parameter.default is _omp_inspect.Parameter.empty:
                required.append(parameter.name)
            else:
                try:
                    json.dumps(parameter.default)
                except (TypeError, ValueError):
                    pass
                else:
                    schema = {**schema, "default": parameter.default}
            properties[parameter.name] = schema
        return {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": False,
        }

    class _EvalTool:
        """Kernel-owned function and its model-facing tool metadata."""

        __slots__ = ("name", "fn", "description", "parameters")

        def __init__(self, name, fn, description, parameters):
            self.name = name
            self.fn = fn
            self.description = description
            self.parameters = parameters

        def describe(self) -> dict:
            return {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            }

    __omp_tools__: dict[str, _EvalTool] = {}
    globals()["__omp_tools__"] = __omp_tools__
    _TOOL_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")

    class _ToolProxy:
        """Define kernel tools or invoke host-side tools by attribute."""

        __slots__ = ()

        def __call__(self, fn=None, /, *, name=None, description=None):
            if fn is None:
                return lambda decorated: self(
                    decorated,
                    name=name,
                    description=description,
                )
            if not callable(fn):
                raise TypeError("@tool expects a function")
            resolved_name = name or getattr(fn, "__name__", "")
            if not isinstance(resolved_name, str) or _TOOL_NAME_RE.fullmatch(resolved_name) is None:
                raise ValueError(f"invalid tool name {resolved_name!r}")
            schema = _tool_schema(fn)
            resolved_description = (
                description
                if isinstance(description, str) and description
                else _omp_inspect.getdoc(fn) or f"Python tool {resolved_name}"
            )
            __omp_tools__[resolved_name] = _EvalTool(
                resolved_name,
                fn,
                resolved_description,
                schema,
            )
            _emit_status(
                "tool_define",
                name=resolved_name,
                params=list(schema["properties"]),
            )
            return fn

        def defined(self) -> list[str]:
            return list(__omp_tools__)

        def undefine(self, name) -> bool:
            return __omp_tools__.pop(name, None) is not None

        def __getattr__(self, name: str) -> _ToolCallable:
            if name.startswith("_"):
                raise AttributeError(name)
            return _ToolCallable(name)

        def __getitem__(self, name: str) -> _ToolCallable:
            return _ToolCallable(name)

        def __repr__(self) -> str:
            session = os.environ.get("PI_TOOL_BRIDGE_SESSION")
            return (
                f"<tool proxy session={session}>"
                if session
                else "<tool proxy unavailable>"
            )

    tool = _ToolProxy()
    # OpenAI models are trained on `functions.<name>(...)` calls and write them unprompted.
    functions = tool

    _HANDLE_UNSET = object()

    class _Handle:
        """Shared process-local agent/completion handle behavior."""

        __slots__ = ("id", "_schema", "_result", "_error")

        kind = ""

        def __init__(self, id, schema=None):
            self.id = id
            self._schema = schema
            self._result = _HANDLE_UNSET
            self._error = _HANDLE_UNSET

        @property
        def status(self):
            snapshot = _bridge_call(
                "__status__",
                {"item": {"kind": self.kind, "id": self.id}},
            )
            return snapshot.get("status") if isinstance(snapshot, dict) else "failed"

        def done(self):
            return self.status != "running"

        def wait(self, timeout=None):
            if self._error is not _HANDLE_UNSET:
                raise self._error
            if self._result is not _HANDLE_UNSET:
                return self._result
            return wait([self], timeout=timeout)[0]

        def cancel(self):
            result = _bridge_call(
                "__cancel__",
                {"item": {"kind": self.kind, "id": self.id}},
            )
            return bool(result.get("cancelled")) if isinstance(result, dict) else False

        def __await__(self):
            # `to_thread` copies the cell's contextvars into the worker; a bare
            # `run_in_executor` drops them, so the bridge loses its run identity.
            return _omp_asyncio.to_thread(self.wait).__await__()

    class AgentHandle(_Handle):
        """Background subagent handle returned by ``agent()``."""

        __slots__ = ("agent", "handle")
        kind = "agent"

        def __init__(self, id, agent, schema=None):
            super().__init__(id, schema)
            self.agent = agent
            self.handle = f"agent://{id}"

        def __repr__(self):
            return f"<agent {self.id} ({self.agent})>"

        def send(self, message):
            return _bridge_call(
                "write",
                {
                    "path": self.handle,
                    "content": str(message),
                    "i": "Messaging agent",
                },
            )

        def output(self, **kwargs):
            return output(self.id, **kwargs)

    class CompletionHandle(_Handle):
        """Background one-shot completion handle returned by ``completion()``."""

        __slots__ = ()
        kind = "completion"

        @property
        def attempts(self):
            snapshot = _bridge_call(
                "__status__",
                {"item": {"kind": self.kind, "id": self.id}},
            )
            return snapshot.get("attempts", []) if isinstance(snapshot, dict) else []

        def __repr__(self):
            return f"<completion {self.id}>"

    def _handle_value(handle, snapshot):
        is_dict = isinstance(snapshot, dict)
        raw_status = snapshot.get("status") if is_dict else None
        status = raw_status if raw_status is not None else "failed"
        if status == "running":
            raise TimeoutError(f"{handle.kind} handle {handle.id} is still running")
        if status in ("failed", "cancelled"):
            message = (
                snapshot.get("error")
                if is_dict
                else f"{handle.kind} handle {handle.id} failed"
            )
            error = RuntimeError(message or f"{handle.kind} handle {handle.id} failed")
            if raw_status in ("failed", "cancelled") and not snapshot.get("unresolved"):
                handle._error = error
            raise error
        if is_dict and "data" in snapshot:
            value = snapshot["data"]
        else:
            text = snapshot.get("text", "") if is_dict else ""
            if handle._schema is not None:
                try:
                    value = json.loads(text)
                except Exception as error:
                    handle._error = error
                    raise
            else:
                value = text
        handle._result = value
        return value

    def wait(handles, timeout=None, *, raise_errors=True):
        """Wait for agent/completion handles in input order."""
        if isinstance(handles, (int, float)):
            raise TypeError(
                "wait() takes agent or completion handles; it is not a sleep. "
                "Wait for page state with tab.waitFor*(…), or pause with await asyncio.sleep(seconds)."
            )
        items = [handles] if isinstance(handles, (_Handle, str)) else list(handles)
        items = [
            AgentHandle(item.removeprefix("agent://"), "task") if isinstance(item, str) and item else item
            for item in items
        ]
        for handle in items:
            if not isinstance(handle, _Handle):
                raise TypeError("wait() expects agent or completion handles")
        results = [None] * len(items)
        pending = []
        pending_indexes = []
        for index, handle in enumerate(items):
            if handle._error is not _HANDLE_UNSET:
                results[index] = handle._error
            elif handle._result is not _HANDLE_UNSET:
                results[index] = handle._result
            else:
                pending.append({"kind": handle.kind, "id": handle.id})
                pending_indexes.append(index)
        if pending:
            args = {"items": pending}
            if timeout is not None:
                args["timeoutMs"] = max(0, float(timeout) * 1000)
            if not raise_errors:
                args["raiseErrors"] = False
            response = _bridge_call("__wait__", args)
            snapshots = response.get("items", []) if isinstance(response, dict) else []
            if len(snapshots) != len(pending):
                raise RuntimeError("wait() returned an incomplete handle result")
            timeout_error = None
            for index, handle, snapshot in zip(
                pending_indexes,
                (items[index] for index in pending_indexes),
                snapshots,
            ):
                try:
                    results[index] = _handle_value(handle, snapshot)
                except TimeoutError as error:
                    if timeout_error is None:
                        timeout_error = error
                except Exception as error:
                    results[index] = error
            if timeout_error is not None:
                raise timeout_error
        if raise_errors:
            for result in results:
                if isinstance(result, Exception):
                    raise result
        return results

    # Async in the JS prelude; the runner drops a stray `await` on direct calls.
    __omp_register_sync_helpers(read, write, output, wait, sh)  # type: ignore[name-defined]

    def completion(prompt, *, model="default", system=None, schema=None):
        """Start a stateless completion and return its handle."""
        args = {"prompt": prompt, "model": model}
        if system is not None:
            args["system"] = system
        if schema is not None:
            args["schema"] = schema
        result = _bridge_call("__completion__", args)
        if not isinstance(result, dict) or not isinstance(result.get("id"), str):
            raise RuntimeError("completion() did not return a handle")
        return CompletionHandle(result["id"], schema)

    def _check_questions(questions):
        if not isinstance(questions, dict):
            raise TypeError("judge(state, questions) expects questions as a dict keyed by id")

    async def judge(state, questions, *, images=None):
        """Answer typed questions over one ``state``; returns ``{id: answer}`` (choice/bool/score/box).

        ``images`` is a list of local-path strings or embedded
        ``{"type": "image", "data": ..., "mimeType": ...}`` attachments.
        """
        _check_questions(questions)
        args = {"state": state, "questions": questions}
        if images is not None:
            args["images"] = images
        result = await _omp_asyncio.to_thread(_bridge_call, "__judge__", args)
        if not isinstance(result, dict) or not isinstance(result.get("answers"), dict):
            raise RuntimeError("judge() did not return answers")
        return result["answers"]

    class JudgmentItem:
        """One settled ``judge_batch`` item: ``answers`` on success, else ``error``."""

        __slots__ = ("key", "answers", "error", "model")

        def __init__(self, item):
            self.key = item.get("key")
            self.answers = item.get("answers")
            self.error = item.get("error")
            self.model = item.get("model")

        @property
        def ok(self):
            return self.error is None

        def __repr__(self):
            if self.error is not None:
                return f"<judgment {self.key!r} error={self.error!r}>"
            return f"<judgment {self.key!r} {self.answers!r}>"

    class JudgmentBatch:
        """Host-owned bulk judgment run. Pull settled items with ``await drain()`` across as many cells as needed."""

        __slots__ = ("id", "total", "intent")

        def __init__(self, id, total, intent):
            self.id = id
            self.total = total
            self.intent = intent

        def _call(self, op, **args):
            return _bridge_call("__judge_batch__", {"op": op, "id": self.id, **args})

        def status(self):
            """Snapshot: ``intent``, ``done``, ``total``, ``failed``, ``running``, ``model``, ``elapsedS``."""
            return self._call("status")

        async def drain(self, timeout=None):
            """Items settled since the last drain as ``[(key, JudgmentItem)]``; waits up to ``timeout`` seconds for at least one, else ``[]``."""
            args = {}
            if timeout is not None:
                args["timeoutMs"] = max(0, float(timeout) * 1000)
            result = await _omp_asyncio.to_thread(self._call, "drain", **args)
            items = result.get("items", []) if isinstance(result, dict) else []
            return [(item.get("key"), JudgmentItem(item)) for item in items]

        async def drain_iter(self, timeout=None):
            """Yield ``(key, JudgmentItem)`` as items settle until ``timeout`` seconds elapse or the run completes."""
            deadline = None if timeout is None else time.monotonic() + float(timeout)
            while True:
                remaining = None if deadline is None else max(0.0, deadline - time.monotonic())
                items = await self.drain(remaining)
                if not items:
                    return
                for entry in items:
                    yield entry

        def results(self):
            """``{key: answers}`` for every item judged so far."""
            result = self._call("results")
            return result.get("results", {}) if isinstance(result, dict) else {}

        def failed(self):
            """``{key: error}`` for every item that failed so far."""
            result = self._call("failed")
            return result.get("failed", {}) if isinstance(result, dict) else {}

        def cancel(self):
            result = self._call("cancel")
            return bool(result.get("cancelled")) if isinstance(result, dict) else False

        def close(self):
            """Cancel if running and release the host-side run."""
            self._call("close")
            return None

        def __repr__(self):
            return f"<judge_batch {self.id} total={self.total}>"

    def _judge_batch_from(result):
        if not isinstance(result, dict) or not isinstance(result.get("id"), str):
            raise RuntimeError("judge_batch() did not return a batch")
        return JudgmentBatch(
            result["id"],
            int(result.get("total") or 0),
            result.get("intent") or "Judging",
        )

    def judge_batch(
        states,
        questions,
        *,
        images=None,
        concurrency=None,
        retries=None,
        min_ok=None,
        intent=None,
    ):
        """Judge every state with the same ``questions`` on the host; returns a ``JudgmentBatch`` to drain across cells.

        ``states`` is ``{key: state}`` or a list (keys are indices). ``intent`` is an
        optional nonempty progress/job label. Item failures land in ``JudgmentItem.error``;
        only a run that dies wholesale raises from ``drain()``.

        ``images`` optionally maps state keys to lists of local-path strings or embedded
        ``{"type": "image", "data": ..., "mimeType": ...}`` attachments.
        """
        _check_questions(questions)
        if intent is not None and (
            not isinstance(intent, str) or not intent.strip()
        ):
            raise TypeError("judge_batch() intent must be a non-empty string")
        if isinstance(states, dict):
            items = [{"key": key, "state": state} for key, state in states.items()]
        elif isinstance(states, (list, tuple)):
            items = [{"key": index, "state": state} for index, state in enumerate(states)]
        else:
            raise TypeError("judge_batch(states, questions) expects states as a dict or list")
        if images is not None:
            if not isinstance(images, dict):
                raise TypeError("judge_batch() images must be a dict keyed by input key")
            item_keys = {item["key"] for item in items}
            for key in images:
                if key not in item_keys:
                    raise ValueError(f"images contains unknown input key {json.dumps(key)}")
            for item in items:
                if item["key"] in images:
                    item["images"] = images[item["key"]]
        args = {"op": "create", "items": items, "questions": questions}
        if concurrency is not None:
            args["concurrency"] = int(concurrency)
        if retries is not None:
            args["retries"] = int(retries)
        if min_ok is not None:
            args["minOk"] = int(min_ok)
        if intent is not None:
            args["intent"] = intent
        return _judge_batch_from(_bridge_call("__judge_batch__", args))

    def _attach_judge_batch(id):
        """Re-create a ``JudgmentBatch`` ref by id (after a kernel reset or from another runtime)."""
        return _judge_batch_from(_bridge_call("__judge_batch__", {"op": "attach", "id": str(id)}))

    judge_batch.attach = _attach_judge_batch

    def agent(
        prompt,
        *,
        agent=None,
        label=None,
        schema=None,
        schema_mode=None,
        isolated=None,
        apply=None,
        merge=None,
        tools=None,
        model=None,
    ):
        """Start a background subagent and return its handle."""
        args = {"prompt": prompt}
        if agent is not None:
            args["agent"] = agent
        if label is not None:
            args["label"] = label
        if schema is not None:
            args["schema"] = schema
        if schema_mode is not None:
            args["schemaMode"] = schema_mode
        if isolated is not None:
            args["isolated"] = bool(isolated)
        if apply is not None:
            args["apply"] = bool(apply)
        if merge is not None:
            args["merge"] = bool(merge)
        if tools is not None:
            args["tools"] = list(tools)
        if model is not None:
            args["model"] = model
        result = _bridge_call("__agent__", args)
        if not isinstance(result, dict) or not isinstance(result.get("id"), str):
            raise RuntimeError("agent() did not return a handle")
        return AgentHandle(result["id"], result.get("agent"), schema)

    class WorkPool:
        """Pool of keep-alive subagents fed through the host workpool bridge."""

        __slots__ = ("name", "agent", "limit")

        def __init__(self, name, agent, limit):
            self.name = name
            self.agent = agent
            self.limit = limit

        def push(self, *items):
            if not all(isinstance(item, str) for item in items):
                raise TypeError("WorkPool.push() expects string items")
            result = _bridge_call(
                "__workpool__",
                {"op": "push", "name": self.name, "items": list(items)},
            )
            return result.get("ids", []) if isinstance(result, dict) else []

        def status(self):
            return _bridge_call(
                "__workpool__",
                {"op": "status", "name": self.name},
            )

        def peek(self):
            return _bridge_call(
                "__workpool__",
                {"op": "peek", "name": self.name},
            )

        def close(self):
            return _bridge_call(
                "__workpool__",
                {"op": "close", "name": self.name},
            )

        def __repr__(self):
            return f"<workpool {self.name} ({self.agent}) {self.limit} agents>"

    def workpool(agent=None, *, name=None, context=None, tools=None, model=None, fresh_agents=None):
        """Create a pool of keep-alive subagents."""
        args = {"op": "create"}
        if agent is not None:
            args["agent"] = agent
        if name is not None:
            args["name"] = name
        if context is not None:
            args["context"] = context
        if tools is not None:
            args["tools"] = list(tools)
        if model is not None:
            args["model"] = model
        if fresh_agents is not None:
            args["freshAgents"] = fresh_agents
        result = _bridge_call("__workpool__", args)
        if not isinstance(result, dict) or not isinstance(result.get("name"), str):
            raise RuntimeError("workpool() did not return a pool")
        return WorkPool(result["name"], result.get("agent"), result.get("limit"))

    def log(message):
        """Emit a status ``log`` event for TUI rendering."""
        _emit_status("log", message=str(message))
        return None

    def phase(title):
        """Record the current readable phase and emit a status ``phase`` event."""
        globals()["__omp_current_phase__"] = str(title)
        _emit_status("phase", title=str(title))
        return None

    class _Budget:
        """Live view of the host Goal Mode token budget via the host bridge."""

        @property
        def total(self):
            snap = _bridge_call("__budget__", {})
            return (snap or {}).get("total")

        @property
        def hard(self):
            snap = _bridge_call("__budget__", {})
            return bool((snap or {}).get("hard"))

        def spent(self):
            snap = _bridge_call("__budget__", {})
            return int((snap or {}).get("spent") or 0)

        def remaining(self):
            snap = _bridge_call("__budget__", {}) or {}
            total = snap.get("total")
            if total is None:
                return math.inf
            return max(0, total - int(snap.get("spent") or 0))

        def __repr__(self):
            try:
                snap = _bridge_call("__budget__", {}) or {}
                return f"<budget total={snap.get('total')} spent={snap.get('spent')}>"
            except Exception:
                return "<budget unavailable>"

    budget = _Budget()
