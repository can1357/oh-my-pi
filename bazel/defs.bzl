"""Rules for producing release-grade, canonically named pi_natives addons.

`native_addon` transitions //crates/natives:pi_natives onto a shipping
platform with the release codegen profile (opt, thin LTO, cgu=16, stripped —
mirrors the cargo `ci` profile) and renames the produced shared library to the
loader's canonical `pi_natives.<platform>-<arch>[-<variant>].node` filename.

Encoding the profile in the transition means `bazel build //:natives-<t>` is
always release-grade regardless of -c, and every addon shares one cache entry
per (platform, source) pair.
"""

_ADDON_RUSTC_FLAGS = ["-Ccodegen-units=16"]

# Darwin strips at link time (-x: non-global symbols, -S: debug info) because
# rustc's rust-objcopy strip corrupts minos >= 12.0 dylibs; see .bazelrc.
# -Cstrip=none also overrides the opt-mode toolchain `strip=debuginfo`.
_DARWIN_STRIP_FLAGS = ["-Cstrip=none", "-Clink-arg=-Wl,-x,-S"]
_STRIP_FLAGS = ["-Cstrip=symbols"]

def _addon_transition_impl(settings, attr):
    # Statically link the MSVC CRT for the shipped win32 addon: rustc gets
    # +crt-static via the crate's rustc_flags select, and the C dependencies
    # (opus/cmake, tree-sitter, blake3, ring) must move to /MT in lock-step so
    # the final .node imports no VCRUNTIME140.dll from the Visual C++
    # Redistributable (absent on a clean Windows install -> dlopen error 126).
    # The static_link_msvcrt cc feature flips the toolchain compile flags that
    # rules_rust forwards to cc-rs/cmake as CFLAGS/CXXFLAGS; it is inert for the
    # zig/darwin toolchains, so scoping it to win32 is belt-and-suspenders.
    features = list(settings["//command_line_option:features"])
    if "win32" in str(attr.platform):
        features = features + ["static_link_msvcrt"]
    return {
        "//command_line_option:platforms": str(attr.platform),
        "//command_line_option:compilation_mode": "opt",
        "//command_line_option:features": features,
        "@rules_rust//rust/settings:lto": "thin",
        "@rules_rust//rust/settings:extra_rustc_flags": _ADDON_RUSTC_FLAGS + (
            _DARWIN_STRIP_FLAGS if "darwin" in str(attr.platform) else _STRIP_FLAGS
        ),
    }

_addon_transition = transition(
    implementation = _addon_transition_impl,
    inputs = ["//command_line_option:features"],
    outputs = [
        "//command_line_option:platforms",
        "//command_line_option:compilation_mode",
        "//command_line_option:features",
        "@rules_rust//rust/settings:lto",
        "@rules_rust//rust/settings:extra_rustc_flags",
    ],
)

_SHARED_LIB_EXTENSIONS = ("so", "dylib", "dll")

def _native_addon_impl(ctx):
    libs = [
        f
        for f in ctx.attr.lib[0][DefaultInfo].files.to_list()
        if f.extension in _SHARED_LIB_EXTENSIONS
    ]
    if len(libs) != 1:
        fail("expected exactly one shared library from {}, got: {}".format(
            ctx.attr.lib[0].label,
            [f.short_path for f in libs],
        ))
    # Scope under the rule name: gnu and musl addons share canonical filenames
    # (the loader never sees both), so bare package-level outputs would collide.
    out = ctx.actions.declare_file(ctx.label.name + "/" + ctx.attr.out)
    ctx.actions.symlink(output = out, target_file = libs[0])
    return [DefaultInfo(files = depset([out]))]

native_addon = rule(
    implementation = _native_addon_impl,
    doc = "Release build of the pi_natives cdylib for one shipping platform, " +
          "renamed to the loader's canonical .node filename.",
    attrs = {
        "lib": attr.label(
            cfg = _addon_transition,
            mandatory = True,
            doc = "The rust_shared_library target (//crates/natives:pi_natives).",
        ),
        "platform": attr.label(
            mandatory = True,
            doc = "//bazel/platforms platform to build for.",
        ),
        "out": attr.string(
            mandatory = True,
            doc = "Canonical addon filename, e.g. pi_natives.linux-x64.node.",
        ),
        "_allowlist_function_transition": attr.label(
            default = "@bazel_tools//tools/allowlists/function_transition_allowlist",
        ),
    },
)

# The desktop helper is a plain executable, not a NAPI addon, but it ships
# through the same kind of transition as native_addon: the Windows release
# platform plus release codegen, and the Cargo features the helper build turns
# on (`desktop-helper` on omp-natives, which Cargo also turns into `noop` on
# napi). Features are per-crate in Cargo while a Bazel dependency target has
# one fixed feature set, so the transition carries them as rustc cfgs for the
# whole helper subgraph.
_HELPER_RUSTC_FLAGS = [
    "--cfg",
    "feature=\"desktop-helper\"",
    "--cfg",
    "feature=\"noop\"",
    "-Ccodegen-units=16",
    "-Cstrip=symbols",
]

def _release_executable_transition_impl(settings, attr):
    features = list(settings["//command_line_option:features"])
    if "win32" in str(attr.platform):
        features = features + ["static_link_msvcrt"]
    return {
        "//command_line_option:platforms": str(attr.platform),
        "//command_line_option:compilation_mode": "opt",
        "//command_line_option:features": features,
        "@rules_rust//rust/settings:lto": "thin",
        "@rules_rust//rust/settings:extra_rustc_flags": attr.rustc_flags,
    }

_release_executable_transition = transition(
    implementation = _release_executable_transition_impl,
    inputs = ["//command_line_option:features"],
    outputs = [
        "//command_line_option:platforms",
        "//command_line_option:compilation_mode",
        "//command_line_option:features",
        "@rules_rust//rust/settings:lto",
        "@rules_rust//rust/settings:extra_rustc_flags",
    ],
)

def _release_executable_impl(ctx):
    executables = [
        f
        for f in ctx.attr.binary[0][DefaultInfo].files.to_list()
        if f.extension == "exe"
    ]
    if len(executables) != 1:
        fail("expected exactly one .exe from {}, got: {}".format(
            ctx.attr.binary[0].label,
            [f.short_path for f in executables],
        ))
    out = ctx.actions.declare_file(ctx.label.name + "/" + ctx.attr.out)
    ctx.actions.symlink(output = out, target_file = executables[0])
    return [DefaultInfo(files = depset([out]))]

release_executable = rule(
    implementation = _release_executable_impl,
    doc = "Release build of a Rust executable for one shipping platform, " +
          "renamed to its canonical release-asset filename.",
    attrs = {
        "binary": attr.label(
            cfg = _release_executable_transition,
            mandatory = True,
            doc = "The rust_binary target to build.",
        ),
        "platform": attr.label(
            mandatory = True,
            doc = "//bazel/platforms platform to build for.",
        ),
        "out": attr.string(
            mandatory = True,
            doc = "Canonical release-asset filename, e.g. omp-desktop-helper-win32-x64.exe.",
        ),
        "rustc_flags": attr.string_list(
            default = _HELPER_RUSTC_FLAGS,
            doc = "Extra rustc flags for every crate in the transitioned subgraph.",
        ),
        "_allowlist_function_transition": attr.label(
            default = "@bazel_tools//tools/allowlists/function_transition_allowlist",
        ),
    },
)
