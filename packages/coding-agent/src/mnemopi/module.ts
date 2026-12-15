/**
 * Lazy loaders for `@oh-my-pi/pi-mnemopi`, shared by the main thread and the
 * store worker. The package pulls the embeddings stack, so it stays off the CLI
 * startup module graph and loads at the async boundaries that need it.
 */
import type * as MnemopiNs from "@oh-my-pi/pi-mnemopi";
import type * as MnemopiCoreNs from "@oh-my-pi/pi-mnemopi/core";
import type { LocalModelInitializer } from "@oh-my-pi/pi-mnemopi/core";
import { mnemopiEmbedClient } from "./embed-client";

let mnemopiMod: typeof MnemopiNs | undefined;
let mnemopiCoreMod: typeof MnemopiCoreNs | undefined;

// `setLocalModelInitializer` writes a single module-level slot shared by
// both the root and `/core` re-exports, so install at most once across both
// loaders. Either entry point is enough to wire up the override.
let localModelInitializerInstalled = false;

function installLocalModelInitializer(setInitializer: (initializer: LocalModelInitializer) => void): void {
	if (localModelInitializerInstalled) return;
	localModelInitializerInstalled = true;
	setInitializer(({ model, cacheDir }) =>
		mnemopiEmbedClient.initialize(model, cacheDir).then(handle => {
			if (handle) return handle;
			throw new Error("mnemopi embedding server unavailable");
		}),
	);
}

/**
 * Lazily load `@oh-my-pi/pi-mnemopi` (memoized) and route fastembed loads
 * through the machine-shared embedding server. The override is installed once
 * per thread — before any consumer gets the chance to call `embed()` — so
 * `onnxruntime-node`'s NAPI constructor + finalizer never run inside the
 * agent's address space (issue #3031). Test seams that swap the initializer
 * with `setLocalModelInitializerForTests` still win because both go through
 * the same module-level slot.
 */
export async function loadMnemopi(): Promise<typeof MnemopiNs> {
	if (!mnemopiMod) {
		mnemopiMod = await import("@oh-my-pi/pi-mnemopi");
		installLocalModelInitializer(mnemopiMod.setLocalModelInitializer);
	}
	return mnemopiMod;
}

/** Lazily load `@oh-my-pi/pi-mnemopi/core` (memoized). */
export async function loadMnemopiCore(): Promise<typeof MnemopiCoreNs> {
	if (!mnemopiCoreMod) {
		mnemopiCoreMod = await import("@oh-my-pi/pi-mnemopi/core");
		installLocalModelInitializer(mnemopiCoreMod.setLocalModelInitializer);
	}
	return mnemopiCoreMod;
}

/** Sync access for code below an async boundary that already awaited {@link loadMnemopi}. */
export function requireMnemopi(): typeof MnemopiNs {
	if (!mnemopiMod) throw new Error("Mnemopi module not loaded; await loadMnemopi() first.");
	return mnemopiMod;
}

/** Sync access for code below an async boundary that already awaited {@link loadMnemopiCore}. */
export function requireMnemopiCore(): typeof MnemopiCoreNs {
	if (!mnemopiCoreMod) throw new Error("Mnemopi core module not loaded; await loadMnemopiCore() first.");
	return mnemopiCoreMod;
}
