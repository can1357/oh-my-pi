"use strict";
// The omp host preloads this into every Node or Bun process it launches (`NODE_OPTIONS=--require`,
// `BUN_OPTIONS=--preload`): report what the process is about to change to the touch channel
// `PI_TOUCH_SOCK` names (a Unix socket, or a named pipe on Windows). The host sets it before launch,
// so a process starting without it (tracking off) skips loading the tracker at all. It must never
// stop the program from running.
if (process.env.PI_TOUCH_SOCK) {
	try {
		require("./_omp_touch.cjs").install(() => process.env.PI_TOUCH_SOCK || undefined);
	} catch {}
}
