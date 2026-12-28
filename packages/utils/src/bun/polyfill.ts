/**
 * Single entry-point polyfill: importing this module installs a Bun-compatible `globalThis.Bun` outside real Bun.
 * On Bun the install is a zero-cost no-op that leaves the native global untouched.
 */
import { installBunPolyfill } from "./polyfill-install";

export { installBunPolyfill };
export type { BunPolyfillOptions } from "./types";

installBunPolyfill();
