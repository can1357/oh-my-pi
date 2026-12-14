"""Hermetic repository rule fetching pinned rusty_v8 v158.1.0 prebuilt archives.

`v8`'s build script checks `RUSTY_V8_ARCHIVE` (when pointing at a directory)
for `librusty_v8_release_<target>.a.gz` / `rusty_v8_release_<target>.lib.gz`
and `src_binding_release_<target>.rs` without hitting the network.
"""

_RELEASE_TAG = "v158.1.0"

# Target triple -> (archive sha256, binding sha256).
_TARGETS = {
    "x86_64-unknown-linux-gnu": (
        "c5182b69b5530da17d086a99deb595509af439cc26cc3612713087ebd75b7894",
        "b983a214c4ae807bb3cf733ac77f252c2c21f00ec32fd145036dc429db21021f",
    ),
    "aarch64-unknown-linux-gnu": (
        "cba08428385cbcd7f62e0ebd47646a65656372d6e762356f7212cb0d5dfafbe7",
        "b983a214c4ae807bb3cf733ac77f252c2c21f00ec32fd145036dc429db21021f",
    ),
    "x86_64-apple-darwin": (
        "7df8397d1e516232b0d773368c346f9d1e242bc6819a1304391d3e565708e603",
        "9dc8fb82f9bc3b815396f4a0a59755aa3600192df0602167de801cad2c007506",
    ),
    "aarch64-apple-darwin": (
        "f122dc10a7007ed2f7473c3f99abef18d728f78b12bbc110ebf3254bd5d21985",
        "9dc8fb82f9bc3b815396f4a0a59755aa3600192df0602167de801cad2c007506",
    ),
    "x86_64-pc-windows-msvc": (
        "6eda664328789d105601de0388a136ab603c291a1ae2b77e6be99faae0b71745",
        "ec958ad68647b06165accd18020b589042d79deebd35a729d5f3410ef6b2d320",
    ),
    "aarch64-pc-windows-msvc": (
        "3a16e7a71e5dc109ed8717370cb75b5d4867664892fae5ed04dfd09da76c98eb",
        "ec958ad68647b06165accd18020b589042d79deebd35a729d5f3410ef6b2d320",
    ),
}

def _target_files(triple):
    archive = (
        "rusty_v8_release_" + triple + ".lib.gz"
        if triple.endswith("-windows-msvc")
        else "librusty_v8_release_" + triple + ".a.gz"
    )
    return (archive, "src_binding_release_" + triple + ".rs")

def _build_prebuilts():
    prebuilts = {}
    for triple, (archive_sha, binding_sha) in _TARGETS.items():
        archive, binding = _target_files(triple)
        prebuilts[archive] = archive_sha
        prebuilts[binding] = binding_sha
    return prebuilts

_PREBUILTS = _build_prebuilts()

_SELECT_ARM = """\
        "@@//bazel/triples:{triple}": [
            "{archive}",
            "{binding}",
        ],"""

_BUILD_TEMPLATE = """\
package(default_visibility = ["//visibility:public"])

exports_files(glob(["*"]))

filegroup(
    name = "all",
    srcs = glob(["*.a.gz", "*.lib.gz", "*.rs"]),
)

filegroup(
    name = "target",
    srcs = select({{
{arms}
        "//conditions:default": [],
    }}),
)
"""

def _build_file():
    arms = []
    for triple in _TARGETS:
        archive, binding = _target_files(triple)
        arms.append(_SELECT_ARM.format(triple = triple, archive = archive, binding = binding))
    return _BUILD_TEMPLATE.format(arms = "\n".join(arms))

_BUILD = _build_file()

def _rusty_v8_prebuilt_impl(rctx):
    base_url = "https://github.com/denoland/rusty_v8/releases/download/" + _RELEASE_TAG + "/"
    for filename, sha256 in _PREBUILTS.items():
        rctx.download(
            url = base_url + filename,
            output = filename,
            sha256 = sha256,
        )
    rctx.file("BUILD.bazel", _BUILD)
    return rctx.repo_metadata(reproducible = True)

rusty_v8_prebuilt_repository = repository_rule(
    implementation = _rusty_v8_prebuilt_impl,
    doc = "Pinned rusty_v8 v158.1.0 prebuilt archives and bindings for hermetic v8 builds.",
)
