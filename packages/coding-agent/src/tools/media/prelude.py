# The host appends the call that binds this session's methods to `media`.
def _make_media(groups):
    import os
    import re
    from types import SimpleNamespace

    def _paths(value):
        if isinstance(value, os.PathLike):
            return os.fspath(value)
        if isinstance(value, (list, tuple)):
            return [_paths(item) for item in value]
        if isinstance(value, dict):
            return {key: _paths(item) for key, item in value.items()}
        return value

    def _method(group, method, name):
        async def call(*args, **kwargs):
            response = await _omp_prelude("media", {
                "op": f"{group}.{method}", "args": _paths(args), "kwargs": _paths(kwargs),
            })
            if response.get("isError"):
                raise RuntimeError(response["text"])
            if response.get("text"):
                print(response["text"])
            return response["details"]

        call.__name__ = name
        call.__qualname__ = f"media.{group}.{name}"
        return call

    media = SimpleNamespace()
    for group, methods in groups.items():
        namespace = SimpleNamespace()
        for method in methods:
            name = re.sub(r"([A-Z])", r"_\1", method).lower()
            setattr(namespace, name, _method(group, method, name))
        setattr(media, group, namespace)
    return media
