// Preload shim for the Termux `omp` launcher.
// The wrapper launches Bun from ~/.omp/.dev-cwd so unrelated bunfig.toml files
// in the caller's project directory cannot inject preloads; this restores the
// caller's original working directory immediately before cli.js executes.
if (process.env.OMP_LAUNCH_CWD) {
  try {
    process.chdir(process.env.OMP_LAUNCH_CWD);
  } catch {}
  delete process.env.OMP_LAUNCH_CWD;
}
