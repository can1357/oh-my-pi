def _make_computer():
    import collections.abc
    import re

    def _encode_arg(value):
        if isinstance(value, re.Pattern):
            if not isinstance(value.pattern, str):
                raise TypeError("computer helpers require regular expressions with string patterns")
            flags = ""
            if value.flags & re.IGNORECASE:
                flags += "i"
            if value.flags & re.MULTILINE:
                flags += "m"
            if value.flags & re.DOTALL:
                flags += "s"
            return {"__omp_re": {"source": value.pattern, "flags": flags}}
        if isinstance(value, dict):
            encoded = {key: _encode_arg(item) for key, item in value.items()}
            # A dict already shaped like a marker (screen or page data can be) is sent as a literal, never run.
            if len(encoded) == 1 and next(iter(encoded)) in ("__omp_fn", "__omp_re", "__omp_lit"):
                return {"__omp_lit": encoded}
            return encoded
        if isinstance(value, (list, tuple)):
            return [_encode_arg(item) for item in value]
        return value

    def _arguments(args, kwargs):
        values = list(args)
        while values and values[-1] is None:
            values.pop()
        values = [_encode_arg(value) for value in values]
        options = {
            key: _encode_arg(value)
            for key, value in kwargs.items()
            if value is not None
        }
        if options:
            values.append(options)
        return values

    async def _invoke(action, options):
        response = await _omp_prelude(
            "computer",
            {
                **{
                    key: value
                    for key, value in options.items()
                    if value is not None
                },
                "action": action,
            },
        )
        if isinstance(response, str):
            return {}
        if not isinstance(response, dict):
            raise RuntimeError("computer returned an invalid response")
        details = response.get("details")
        error = details.get("error") if isinstance(details, dict) else None
        if not isinstance(error, dict):
            error = {}
        text = response.get("text")
        if isinstance(text, str) and text:
            # The result ends with the failure's `name: message` line for direct calls; the raise below carries it here.
            failure_line = f"{error.get('name')}: {error.get('message')}" if response.get("hasError") and error else None
            if failure_line and text.endswith(failure_line):
                text = text[: -len(failure_line)]
            if text:
                print(text)
        if response.get("hasError"):
            raise RuntimeError(error.get("message", text))
        return details if isinstance(details, dict) else {}

    async def _call(chain):
        details = await _invoke("call", {"chain": chain})
        return details.get("value")

    def _step(method, args, kwargs):
        return {"method": method, "args": _arguments(args, kwargs)}

    class _Observation(dict):
        """A non-silent observe() result; its printed text leaves out the `ax` tree observe() already printed."""

        __slots__ = ()

        def _shown(self):
            return {key: value for key, value in self.items() if key != "ax"}

        def __repr__(self):
            return repr(self._shown())

        def __reduce__(self):
            # Pickle and copy as the plain dict, `ax` included: this class is local to the prelude.
            return (dict, (dict(self),))

    class _ElementMethods:
        __slots__ = ()

        async def _method(self, method, args, kwargs):
            return await _call([_step("ref", (self.ref,), {}), _step(method, args, kwargs)])

        async def value(self, *args, **kwargs):
            return await self._method("value", args, kwargs)

        async def setValue(self, *args, **kwargs):
            return await self._method("setValue", args, kwargs)

        async def selectText(self, *args, **kwargs):
            return await self._method("selectText", args, kwargs)

        async def bounds(self, *args, **kwargs):
            return await self._method("bounds", args, kwargs)

        async def attributes(self, *args, **kwargs):
            return await self._method("attributes", args, kwargs)

        async def actions(self, *args, **kwargs):
            return await self._method("actions", args, kwargs)

        async def perform(self, *args, **kwargs):
            return await self._method("perform", args, kwargs)

        async def press(self, *args, **kwargs):
            return await self._method("press", args, kwargs)

        async def type(self, *args, **kwargs):
            return await self._method("type", args, kwargs)

        async def click(self, *args, **kwargs):
            return await self._method("click", args, kwargs)

        async def doubleClick(self, *args, **kwargs):
            return await self._method("doubleClick", args, kwargs)

        async def focus(self, *args, **kwargs):
            return await self._method("focus", args, kwargs)

        async def parent(self):
            snapshot = await self._method("parent", (), {})
            return _Element(snapshot) if isinstance(snapshot, dict) else None

        async def children(self):
            return [_Element(snapshot) for snapshot in await self._method("children", (), {})]

    class _Element(_ElementMethods):
        __slots__ = ("ref", "role", "nativeRole", "title", "description", "enabled", "focused", "childCount")

        def __init__(self, snapshot):
            for field in self.__slots__:
                setattr(self, field, snapshot.get(field))

        def __repr__(self):
            return f"<computer.Element ref={self.ref!r} role={self.role!r}>"

    class _FoundElements(list):
        """`find()`'s list answers element attributes with how to pick one, instead of a bare AttributeError."""

        __slots__ = ()

        def __getattr__(self, name):
            if hasattr(_Element, name) and not name.startswith("_"):
                raise AttributeError(
                    f"find() returns a list (length {len(self)}), not one element, so it has no {name}; "
                    "pick one first: el = (await win.find(query))[0]"
                )
            raise AttributeError(f"'list' object has no attribute {name!r}")

        def __reduce__(self):
            # Pickle and copy as the plain list: this class is local to the prelude.
            return (list, (list(self),))

    class _ElementRef(_ElementMethods, collections.abc.Coroutine):
        """`await ref("e5")` resolves the element; `await ref("e5").click()` calls it directly.

        It is also a coroutine, so `asyncio.create_task(ref("e5"))` still works; the
        lookup coroutine is created only when the handle itself is awaited or run.
        """

        __slots__ = ("ref", "_lookup")

        def __init__(self, ref):
            self.ref = ref
            self._lookup = None

        def __repr__(self):
            return f"<computer.ElementRef ref={self.ref!r}>"

        def _coroutine(self):
            if self._lookup is None:
                self._lookup = self._resolve()
            return self._lookup

        async def _resolve(self):
            snapshot = await _call([_step("ref", (self.ref,), {})])
            return _Element(snapshot) if isinstance(snapshot, dict) else None

        def __await__(self):
            return self._coroutine().__await__()

        def send(self, value):
            return self._coroutine().send(value)

        def throw(self, *args):
            return self._coroutine().throw(*args)

        def close(self):
            if self._lookup is not None:
                self._lookup.close()

    class _Namespace:
        __slots__ = ("_root", "_namespace")

        def __init__(self, root, namespace):
            self._root = root
            self._namespace = namespace

        async def _method(self, method, args, kwargs):
            return await self._root._method(f"{self._namespace}.{method}", args, kwargs)

    def _menu_path(method, segments, path):
        if path is not None:
            if segments:
                raise TypeError(f"menu.{method}() takes the path positionally or as path=, not both")
            return (path,)
        # Send separate titles as one list so a trailing None reaches the worker instead of being trimmed.
        return (list(segments),) if len(segments) > 1 else segments

    class _Menu(_Namespace):
        async def items(self, *segments, path=None):
            return await self._method("items", _menu_path("items", segments, path), {})

        async def select(self, *segments, path=None):
            return await self._method("select", _menu_path("select", segments, path), {})

    class _Apps(_Namespace):
        async def list(self, options=None, **kwargs):
            return await self._method("list", (options,), kwargs)

        async def open(self, id_or_name_or_path, options=None, **kwargs):
            app = await self._method("open", (id_or_name_or_path, options), kwargs)
            if isinstance(app, dict) and isinstance(app.get("window"), dict):
                app["window"] = _Window(app["window"])
            return app

    class _Control(_Namespace):
        async def acquire(self, options=None, **kwargs):
            return await self._method("acquire", (options,), kwargs)

        async def release(self):
            return await self._method("release", (), {})

        async def state(self):
            return await self._method("state", (), {})

    class _InputTarget:
        __slots__ = ()

        async def screenshot(self, *args, **kwargs):
            return await self._method("screenshot", args, kwargs)

        async def zoom(self, region, *args, **kwargs):
            return await self._method("zoom", (region, *args), kwargs)

        async def click(self, *args, **kwargs):
            return await self._method("click", args, kwargs)

        async def doubleClick(self, *args, **kwargs):
            return await self._method("doubleClick", args, kwargs)

        async def move(self, *args, **kwargs):
            return await self._method("move", args, kwargs)

        async def drag(self, *args, **kwargs):
            return await self._method("drag", args, kwargs)

        async def scroll(self, *args, **kwargs):
            return await self._method("scroll", args, kwargs)

        async def type(self, *args, **kwargs):
            return await self._method("type", args, kwargs)

        async def press(self, *args, **kwargs):
            return await self._method("press", args, kwargs)

        async def holdKeys(self, keys, options=None, **kwargs):
            return await self._method("holdKeys", (keys, options), kwargs)

        async def holdMouse(self, x, y, options=None, **kwargs):
            return await self._method("holdMouse", (x, y, options), kwargs)

    class _SystemAudio(_Namespace):
        async def backend(self):
            return await self._method("backend", (), {})

        async def record(self, options=None, **kwargs):
            return await self._method("record", (options,) if options is not None else (), kwargs)

        async def stop(self):
            return await self._method("stop", (), {})

    class _ObservedTarget(_InputTarget):
        __slots__ = ()

        async def observe(self, options=None, **kwargs):
            sent = options if options is not None else {k: v for k, v in kwargs.items() if v is not None}
            silent = isinstance(sent, dict) and bool(sent.get("silent"))
            observation = await self._method("observe", (options,), kwargs)
            return observation if silent or not isinstance(observation, dict) else _Observation(observation)

        async def captureScoped(self, *args, **kwargs):
            return await self._method("captureScoped", args, kwargs)

        async def frames(self, observation_id, *args, **kwargs):
            return await self._method("frames", (observation_id, *args), kwargs)

        async def canvas(self, observation_id, command):
            return await self._method("canvas", (observation_id, command), {})

        async def canvases(self, observation_id):
            return await self._method("canvases", (observation_id,), {})

        async def renderCanvas(self, observation_id, canvas, *args, **kwargs):
            return await self._method("renderCanvas", (observation_id, canvas, *args), kwargs)

        async def presentCanvas(self, observation_id, canvas, *args, **kwargs):
            return await self._method("presentCanvas", (observation_id, canvas, *args), kwargs)

    class _Display(_ObservedTarget):
        __slots__ = ("id",)

        def __init__(self, snapshot):
            self.id = snapshot["id"]

        async def _method(self, method, args, kwargs):
            return await _call([_step("display", (self.id,), {}), _step(method, args, kwargs)])

    class _Window(_ObservedTarget):
        __slots__ = ("id", "app", "title", "pid", "bounds", "focused", "menu")

        def __init__(self, snapshot):
            for field in ("id", "app", "title", "pid", "bounds", "focused"):
                setattr(self, field, snapshot.get(field))
            self.menu = _Menu(self, "menu")

        async def canvasBasis(self):
            owner = {"windowId": self.id, "pid": self.pid, "app": self.app, "title": self.title}
            return await self._method("canvasBasis", (owner,), {})

        async def ax_delta(self, baseline=None, options=None, **kwargs):
            settings = options if options is not None else kwargs
            return await self._method("axDelta", (baseline, settings), {})

        async def gesture(self, observation_id, *args, **kwargs):
            return await self._method("gesture", (observation_id, *args), kwargs)

        async def startGesture(self, observation_id, *args, **kwargs):
            return await self._method("startGesture", (observation_id, *args), kwargs)

        async def advanceGesture(self, handle):
            return await self._method("advanceGesture", (handle,), {})

        async def refreshGesture(self, handle, *args, **kwargs):
            return await self._method("refreshGesture", (handle, *args), kwargs)

        async def finishGesture(self, handle):
            return await self._method("finishGesture", (handle,), {})

        async def paste(self, observation_id, *args, **kwargs):
            return await self._method("paste", (observation_id, *args), kwargs)

        async def viewerScreenshot(self, observation_id, *args, **kwargs):
            return await self._method("viewerScreenshot", (observation_id, *args), kwargs)

        async def bringToCurrentSpace(self):
            return await self._method("bringToCurrentSpace", (), {})

        def __repr__(self):
            return f"<computer.Window id={self.id!r} app={self.app!r}>"

        async def _method(self, method, args, kwargs):
            return await _call([_step("window", (self.id,), {}), _step(method, args, kwargs)])

        async def raise_(self, *args, **kwargs):
            return await self._method("raise", args, kwargs)

        async def ax(self, *args, **kwargs):
            return await self._method("ax", args, kwargs)

        async def find(self, *args, **kwargs):
            return _FoundElements(_Element(snapshot) for snapshot in await self._method("find", args, kwargs))

        def ref(self, ref):
            """Live accessibility element by its `[ref=eN]` tag: await it, or call element methods on it."""
            return _ElementRef(ref)

        async def act(self, intent, *, type=None, setValue=None, threshold=None, dryRun=None):
            """Pick the element `intent` describes with the judge, then press it, type into it or set its value."""
            if not isinstance(intent, str) or not intent.strip():
                raise TypeError("win.act() expects a non-empty intent string")
            details = await _invoke(
                "act",
                {
                    "window": self.id,
                    "intent": intent,
                    "type": type,
                    "setValue": setValue,
                    "threshold": threshold,
                    "dry_run": dryRun,
                },
            )
            return details.get("value")

        async def expect(self, condition, *, threshold=None):
            """Judge whether the window shows `condition`; returns True or False."""
            if not isinstance(condition, str) or not condition.strip():
                raise TypeError("win.expect() expects a non-empty condition string")
            details = await _invoke("expect", {"window": self.id, "condition": condition, "threshold": threshold})
            return details.get("value")

    class _Clipboard:
        __slots__ = ()

        async def read(self):
            return await _call([_step("clipboard.read", (), {})])

        async def write(self, text):
            return await _call([_step("clipboard.write", (text,), {})])

    class _Computer(_InputTarget):
        __slots__ = ("clipboard", "apps", "control", "systemAudio")

        def __init__(self):
            self.clipboard = _Clipboard()
            self.apps = _Apps(self, "apps")
            self.control = _Control(self, "control")
            self.systemAudio = _SystemAudio(self, "systemAudio")

        async def features(self):
            return await self._method("features", (), {})

        async def dismissCanvas(self):
            return await self._method("dismissCanvas", (), {})

        async def display(self, selector):
            return _Display(await self._method("display", (selector,), {}))

        def __repr__(self):
            return "<computer>"

        async def _method(self, method, args, kwargs):
            return await _call([_step(method, args, kwargs)])

        async def displays(self, *args, **kwargs):
            return await self._method("displays", args, kwargs)

        async def windows(self, *args, **kwargs):
            return await self._method("windows", args, kwargs)

        async def window(self, *args, **kwargs):
            """Resolve one window by id ("74" or 74) or by `app`/`title` filter keywords."""
            snapshot = await self._method("window", args, kwargs)
            return _Window(snapshot) if isinstance(snapshot, dict) else None

        async def focusedWindow(self):
            snapshot = await self._method("focusedWindow", (), {})
            return _Window(snapshot) if isinstance(snapshot, dict) else None

        async def elementAt(self, x, y):
            snapshot = await self._method("elementAt", (x, y), {})
            return _Element(snapshot) if isinstance(snapshot, dict) else None

        async def focusedElement(self):
            snapshot = await self._method("focusedElement", (), {})
            return _Element(snapshot) if isinstance(snapshot, dict) else None

        def ref(self, ref):
            """Live accessibility element by its `[ref=eN]` tag: await it, or call element methods on it."""
            return _ElementRef(ref)

        async def run(self, code, *, read_only=None, timeout=None):
            """Run a JavaScript code string in the persistent desktop session and return its value."""
            if not isinstance(code, str):
                raise TypeError("computer.run() expects a JavaScript code string")
            details = await _invoke(
                "run",
                {"code": code, "read_only": read_only, "timeout": timeout},
            )
            return details.get("value")

        async def capabilities(self):
            """Return native backend capabilities and permission state, or None when unavailable."""
            details = await _invoke("capabilities", {})
            return details if "backend" in details else None

        async def close(self):
            """End the desktop session: handles, frames and refs reset; the next call opens a new one."""
            await _invoke("close", {})

    return _Computer()


computer = _make_computer()
del _make_computer
