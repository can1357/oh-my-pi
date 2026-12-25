{
  addDriverRunpath,
  alsa-lib,
  bun,
  config,
  cudaPackages_13 ? null,
  fetchurl,
  glib,
  lib,
  libpulseaudio,
  libsecret,
  makeWrapper,
  patchelf,
  pipewire,
  stdenv,
  stdenvNoCC,
  # Mirror nix/package.nix runtime overrides: opt-in CUDA 13 libraries for
  # onnxruntime-node inference workers and libpipewire for Wayland screencast.
  cudaSupport ? config.cudaSupport,
  withWaylandScreencast ? false,
}:
let
  platform = stdenv.hostPlatform;
  release = lib.importJSON ./release.json;
  asset = "omp-${platform.parsed.kernel.name}-${if platform.isAarch64 then "arm64" else "x64"}";
  baseRuntimeLibraries = lib.optionals platform.isLinux (
    [ stdenv.cc.cc.lib ] ++ lib.optional (stdenv.cc.cc ? libgcc) stdenv.cc.cc.libgcc
  );
  cudaRuntimeLibraries =
    let
      driver = addDriverRunpath.driverLink;
      libDirs = lib.concatMap (p: [ (lib.getLib p) ]) [
        cudaPackages_13.libcublas
        cudaPackages_13.libcurand
        cudaPackages_13.cuda_cudart
      ];
    in
    lib.optionals (cudaSupport && platform.isLinux && cudaPackages_13 != null) (
      [ driver ] ++ libDirs
    );
  runtimeLibraries = baseRuntimeLibraries ++ cudaRuntimeLibraries;
  rpathLibraries =
    baseRuntimeLibraries
    ++ [
      libpulseaudio
      alsa-lib
      # Bun.secrets dlopens both from the executable for the credential vault.
      libsecret
      glib
    ]
    ++ lib.optional withWaylandScreencast pipewire;
in
stdenvNoCC.mkDerivation {
  pname = "omp";
  version = lib.removePrefix "v" release.tag;

  src = fetchurl {
    url = "https://github.com/can1357/oh-my-pi/releases/download/${release.tag}/${asset}";
    sha256 = release.hashes.${asset};
  };

  dontUnpack = true;
  # Preserve Bun's embedded payload and the macOS Developer ID code signature.
  dontFixup = true;

  nativeBuildInputs = lib.optionals platform.isLinux [
    patchelf
    makeWrapper
  ];

  disallowedReferences = lib.optionals platform.isLinux [ bun ];

  installPhase = ''
    install -Dm755 "$src" "$out/bin/omp"
  ''
  + lib.optionalString platform.isLinux ''
    # The embedded addon dlopens audio/Wayland libraries and C++ addons at runtime.
    # DT_RPATH (--force-rpath) lets dlopen calls from the extracted addon resolve
    # these libraries when the addon itself carries no DT_RUNPATH.
    patchelf --set-interpreter "${stdenv.cc.bintools.dynamicLinker}" \
      --add-needed libstdc++.so.6 --force-rpath \
      --set-rpath "${lib.makeLibraryPath rpathLibraries}" \
      "$out/bin/omp"
    # Repair DT_VERDEF after patchelf grows .dynamic, as in nix/package.nix (#9881).
    ${bun}/bin/bun ${../scripts/fix-dt-verdef.ts} "$out/bin/omp"
    wrapProgram "$out/bin/omp" \
      --set-default OMP_NATIVE_LIBRARY_PATH "${lib.makeLibraryPath runtimeLibraries}"
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    smokeOutput="$(HOME="$TMPDIR" "$out/bin/omp" --smoke-test)"
    grep -F 'smoke-test: ok' <<<"$smokeOutput"
    ${lib.optionalString platform.isLinux ''
      # Prove OMP_NATIVE_LIBRARY_PATH actually resolves the dlopen'd C++ runtime
      # libraries on NixOS (matches nix/package.nix).
      env -u LD_LIBRARY_PATH BUN_BE_BUN=1 "$out/bin/omp" -e \
        'const {dlopen}=require("bun:ffi");const dirs=(process.env.OMP_NATIVE_LIBRARY_PATH||"").split(":").filter(Boolean);const need={"libstdc++.so.6":{__cxa_demangle:{args:["ptr","ptr","ptr","ptr"],returns:"ptr"}},"libgcc_s.so.1":{_Unwind_Backtrace:{args:["ptr","ptr"],returns:"i32"}}};for(const lib of Object.keys(need)){let ok=false;for(const d of dirs){try{dlopen(d+"/"+lib,need[lib]);ok=true;break}catch(e){}}if(!ok){console.error("unresolved: "+lib);process.exit(1)}}'
      # Bun.secrets dlopens libsecret and glib by soname to reach the credential
      # vault. With no socket at the D-Bus address, only libsecret itself fails to
      # connect, so any other outcome means that the lookup did not get that far.
      env -u LD_LIBRARY_PATH DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent BUN_BE_BUN=1 "$out/bin/omp" -e \
        'let failure="resolved";try{await Bun.secrets.get({service:"omp-install-check",name:"none"})}catch(e){failure=e.message}if(!failure.startsWith("Could not connect")){console.error("credential vault lookup: "+failure);process.exit(1)}'
      # The libstdc++ preload must survive wrapping; wrapProgram moves the real
      # ELF to .omp-wrapped.
      patchelf --print-needed "$out/bin/.omp-wrapped" | grep -q '^libstdc++\.so\.6$'
    ''}${
      lib.optionalString (cudaSupport && platform.isLinux && cudaPackages_13 != null) ''
        env -u LD_LIBRARY_PATH BUN_BE_BUN=1 "$out/bin/omp" -e \
          'const {dlopen}=require("bun:ffi");const dirs=(process.env.OMP_NATIVE_LIBRARY_PATH||"").split(":").filter(Boolean);const need={"libcublasLt.so.13":{cublasLtGetVersion:{args:[],returns:"ptr"}},"libcublas.so.13":{cublasGetVersion:{args:[],returns:"ptr"}},"libcurand.so.10":{curandGetVersion:{args:["ptr"],returns:"i32"}},"libcudart.so.13":{cudaRuntimeGetVersion:{args:["ptr"],returns:"i32"}}};for(const lib of Object.keys(need)){let ok=false;for(const d of dirs){try{dlopen(d+"/"+lib,need[lib]);ok=true;break}catch(e){}}if(!ok){console.error("unresolved: "+lib);process.exit(1)}}'
      ''
    }
  '';

  meta = {
    description = "Terminal-based coding agent with multi-model support";
    homepage = "https://omp.sh";
    changelog = "https://github.com/can1357/oh-my-pi/releases/tag/${release.tag}";
    license = lib.licenses.mit;
    mainProgram = "omp";
    platforms = [
      "aarch64-darwin"
      "aarch64-linux"
      "x86_64-darwin"
      "x86_64-linux"
    ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
