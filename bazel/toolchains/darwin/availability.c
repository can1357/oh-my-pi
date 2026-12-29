// The compiler-rt builtin clang lowers `@available(...)` and
// `__builtin_available(...)` to when the checked version is above the
// deployment target. Xcode's clang links it from libclang_rt.osx.a; the pruned
// LLVM release in @llvm_darwin_tools ships no darwin compiler-rt, so cc.bzl
// archives this file into libavailability.a, which its bin/ld wrapper appends
// to every link.
//
// Same result as compiler-rt's os_version_check.c, minus its SystemVersion.plist
// fallback for systems predating _availability_version_check (all older than
// the toolchain's 12.0 deployment floor).

typedef struct {
	unsigned int platform;
	unsigned int version;
} dyld_build_version_t;

extern _Bool _availability_version_check(unsigned int count, dyld_build_version_t versions[]);

__attribute__((visibility("hidden"))) int
__isPlatformVersionAtLeast(unsigned int platform, unsigned int major, unsigned int minor, unsigned int subminor) {
	dyld_build_version_t version = {platform, (major & 0xffff) << 16 | (minor & 0xff) << 8 | (subminor & 0xff)};
	return _availability_version_check(1, &version);
}
