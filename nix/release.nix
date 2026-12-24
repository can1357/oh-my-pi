{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  bun,
  makeWrapper,
  patchelf,
  libpulseaudio,
  alsa-lib,
}:
let
  platform = stdenv.hostPlatform;
  release = lib.importJSON ./release.json;
  asset = "omp-${platform.parsed.kernel.name}-${if platform.isAarch64 then "arm64" else "x64"}";
  runtimeLibraries = [ stdenv.cc.cc.lib ] ++ lib.optional (stdenv.cc.cc ? libgcc) stdenv.cc.cc.libgcc;
in
stdenvNoCC.mkDerivation {
  pname = "omp";
  version = lib.removePrefix "v" release.tag;
  src = fetchurl {
    url = "https://github.com/can1357/oh-my-pi/releases/download/${release.tag}/${asset}";
    sha256 = release.hashes.${asset};
  };
  dontUnpack = true;
  # Preserve Bun's embedded payload and the macOS code signature.
  dontFixup = true;
  nativeBuildInputs = lib.optionals platform.isLinux [
    patchelf
    makeWrapper
  ];
  installPhase = ''
    install -Dm755 "$src" "$out/bin/omp"
  ''
  + lib.optionalString platform.isLinux ''
    # The embedded addon loads audio libraries and C++ addons at runtime.
    patchelf --set-interpreter "${stdenv.cc.bintools.dynamicLinker}" \
      --add-needed libstdc++.so.6 --force-rpath \
      --set-rpath "${
        lib.makeLibraryPath (
          runtimeLibraries
          ++ [
            libpulseaudio
            alsa-lib
          ]
        )
      }" "$out/bin/omp"
    # Repair the Bun ELF after growing .dynamic, as in the source package (#9881).
    ${bun}/bin/bun ${../scripts/fix-dt-verdef.ts} "$out/bin/omp"
    wrapProgram "$out/bin/omp" \
      --set-default OMP_NATIVE_LIBRARY_PATH "${lib.makeLibraryPath runtimeLibraries}"
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    smokeOutput="$(HOME="$TMPDIR" "$out/bin/omp" --smoke-test)"
    grep -F 'smoke-test: ok' <<<"$smokeOutput"
  '';
  meta = {
    description = "Terminal-based coding agent with multi-model support";
    homepage = "https://omp.sh";
    license = lib.licenses.mit;
    mainProgram = "omp";
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
