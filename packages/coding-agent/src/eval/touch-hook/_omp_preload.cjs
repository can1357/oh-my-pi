"use strict";
// The omp host preloads this into every Node or Bun process it launches (`NODE_OPTIONS=--require`,
// `BUN_OPTIONS=--preload`): report what the process is about to change to the daemon endpoint
// `PI_TOUCH_SOCK` names, using the current `PI_TOUCH_ID`. A process starting without the endpoint
// skips loading the tracker. Tracking must never stop the program from running.
if (process.env.PI_TOUCH_SOCK) {
	try {
		require("./_omp_touch.cjs").install();
	} catch {}
}
