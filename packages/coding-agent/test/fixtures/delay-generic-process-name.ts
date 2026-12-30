import * as path from "node:path";
import { plugin } from "bun";

const delayed = path.join(import.meta.dir, "delayed-process-name.ts");
const cli = path.resolve(import.meta.dir, "../../src/cli.ts");

// A helper may import the same subpath to set the name that releases this wait.
plugin({
	name: "delay-generic-process-name",
	setup(build) {
		build.onResolve({ filter: /^@oh-my-pi\/pi-utils\/process-name$/ }, args => {
			if (args.importer === cli) return { path: delayed };
		});
	},
});
