def _make_commit():
    import os
    async def _call(action, params):
        response = await _omp_prelude(
            "commit",
            {
                **{key: value for key, value in params.items() if value is not None},
                "action": action,
            },
        )
        # The bridge returns bare text when a call has no details.
        if isinstance(response, str):
            return response, None
        if not isinstance(response, dict):
            raise RuntimeError("commit returned an invalid response")
        return response.get("text") or "", response.get("details")

    def _flat(values):
        """`values` with list and tuple arguments spread, as JS `only(["a", "b"])` does."""
        return [
            item
            for value in values
            for item in (value if isinstance(value, (list, tuple)) else [value])
        ]

    def _units(units):
        return [str(unit) for unit in _flat(units)] or None

    def _quiet(value):
        """`value`, left out of the cell's trailing-expression echo: each method prints its own output
        unless silent. `print(d)` and later cells still show it."""
        return __omp_skip_echo__(value)

    class _Draft:
        __slots__ = ("id", "_details", "_summary")

        def __init__(self, details, summary):
            self.id = details["id"]
            self._details = details
            self._summary = summary

        def __repr__(self):
            return self._summary

        def details(self):
            return self._details

        async def _run(self, action, params, silent):
            text, details = await _call(action, {**params, "draft": self.id})
            if not silent and text:
                print(text)
            return text, details

        async def show(self, path=None, *, silent=False):
            text, _ = await self._run("show", {"path": path}, silent)
            return _quiet(text)

        async def take(self, path=None, *units, grep=None, silent=False):
            _, details = await self._run(
                "take", {"path": path, "units": _units(units), "grep": grep}, silent
            )
            self._summary = details["summary"]
            return _quiet(self)

        async def drop(self, path=None, *units, grep=None, silent=False):
            _, details = await self._run(
                "drop", {"path": path, "units": _units(units), "grep": grep}, silent
            )
            self._summary = details["summary"]
            return _quiet(self)

        async def only(self, *globs, silent=False):
            _, details = await self._run("only", {"globs": _flat(globs)}, silent)
            self._summary = details["summary"]
            return _quiet(self)

        async def diff(self, *, silent=False):
            text, details = await self._run("diff", {}, silent)
            # What printed may show long edited lines as word rows; the patch is returned as it is.
            return _quiet(details["patch"] if details else text)

        async def commit(
            self,
            subject,
            body=None,
            *,
            fixes=None,
            amend=False,
            no_verify=False,
            allow_empty=False,
            allow_review=False,
            silent=False,
        ):
            if isinstance(fixes, (int, str)):
                fixes = [fixes]
            _, details = await self._run(
                "commit",
                {
                    "subject": subject,
                    "body": body,
                    "fixes": fixes,
                    "amend": amend or None,
                    "noVerify": no_verify or None,
                    "allowEmpty": allow_empty or None,
                    "allowReview": allow_review or None,
                },
                silent,
            )
            # The committed draft is gone; continue with what remains.
            receipt = details["receipt"]
            self.id = receipt["remaining"]["id"]
            self._details = receipt["remaining"]
            self._summary = details["summary"]
            return _quiet(receipt)

    class _Commit:
        __slots__ = ()

        def __repr__(self):
            return "commit"

        async def draft(self, agents=None, *, repo=None, silent=False):
            try:
                process_cwd = os.getcwd()
            except OSError:
                process_cwd = None  # Deleted: no repository there.
            text, details = await _call("draft", {"agents": agents, "repo": repo, "processCwd": process_cwd})
            if not silent and text:
                print(text)
            return _quiet(_Draft(details, text))

    return _Commit()


commit = _make_commit()
del _make_commit
