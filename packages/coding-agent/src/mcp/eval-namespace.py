# Installs one MCP eval namespace; `eval-namespaces.ts` appends the call binding its global.
# Each method runs its session tool through the `__mcp__` bridge op, which applies the tool's own
# approval, maps its content to a value, and raises on a tool error. Groups nest as `<ns>.<group>.<method>`.
def _omp_mcp_namespace(name, methods, groups):
    _bridge = _bridge_call
    _to_thread = _omp_asyncio.to_thread

    def _method(tool, label, method):
        async def _call(args=None, /, **kwargs):
            if args is None:
                merged = dict(kwargs)
            elif isinstance(args, dict):
                merged = {**args, **kwargs}
            else:
                raise TypeError(f"{label}(...) expects keyword arguments or one dict (got {type(args).__name__})")
            return await _to_thread(_bridge, "__mcp__", {"tool": tool, "label": label, "args": merged})

        _call.__name__ = method
        _call.__qualname__ = label
        return _call

    class _Group:
        __slots__ = ("_scope", "_methods")

        def __init__(self, scope, members):
            object.__setattr__(self, "_scope", scope)
            object.__setattr__(self, "_methods", members)

        def __repr__(self):
            return f"<mcp namespace {self._scope}: {', '.join(sorted(self._methods))}>"

        def __dir__(self):
            return sorted(self._methods)

        def __getattr__(self, method):
            tool = self._methods.get(method)
            if tool is None:
                raise AttributeError(f"{self._scope} has no method {method!r}; read help://eval/{self._scope}")
            return _method(tool, f"{self._scope}.{method}", method)

    _groups = {}

    class _Namespace:
        __slots__ = ()

        def __repr__(self):
            return f"<mcp namespace {name}: {', '.join(sorted([*methods, *groups]))}>"

        def __dir__(self):
            return sorted([*methods, *groups])

        def __getattr__(self, attr):
            tool = methods.get(attr)
            if tool is not None:
                return _method(tool, f"{name}.{attr}", attr)
            members = groups.get(attr)
            if members is not None:
                group = _groups.get(attr)
                if group is None:
                    group = _groups[attr] = _Group(f"{name}.{attr}", members)
                return group
            raise AttributeError(f"{name} has no method {attr!r}; read help://eval/{name}")

    return _Namespace()
