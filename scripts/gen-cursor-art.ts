#!/usr/bin/env bun
/**
 * Writes the agent cursor art the native addon exports (`agentCursorArt`) to the renderers that cannot run it: the
 * Chrome relay's page overlay, its trail test fixture, and the host's palette stops for theme matching. Rebuild the
 * addon (`bun --cwd packages/natives run build`) after changing the Rust art, then run this; the natives Rust tests
 * fail until the files match.
 */
import * as path from "node:path";
import { agentCursorArt } from "@oh-my-pi/pi-natives";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const art = agentCursorArt();
for (const [file, json] of [
	["packages/browser-relay/extension/overlay/cursor-art.generated.json", art.relay],
	["packages/browser-relay/test/fixtures/cursor-trail.generated.json", art.trail],
	["packages/coding-agent/src/tools/cursor-palettes.generated.json", art.palettes],
] as const) {
	await Bun.write(path.join(REPO_ROOT, file), `${json}\n`);
	console.log(`wrote ${file}`);
}
