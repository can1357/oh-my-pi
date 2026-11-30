import { useSyncExternalStore } from "react";

export type SystemTheme = "light" | "dark";
export type ThemePreference = "system" | "light" | "dark";

/** Theme preference store: one writer (the toggle) and any number of readers. */
export interface ThemeStore {
	/** Reader for the active resolved theme. Reflects system default and overrides. */
	useSystemTheme(): SystemTheme;
	/** Reader + writer for the theme preference (powers the toggle). */
	useThemePreference(): {
		preference: ThemePreference;
		resolved: SystemTheme;
		setPreference: (next: ThemePreference) => void;
	};
	/** Persists `next`, applies the resolved theme to the document, and notifies readers. */
	setThemePreference(next: ThemePreference): void;
}

const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

function getSystemTheme(): SystemTheme {
	if (typeof window === "undefined") return "dark";
	return window.matchMedia(DARK_SCHEME_QUERY).matches ? "dark" : "light";
}

function readStoredPreference(storageKey: string): ThemePreference {
	try {
		const stored = globalThis.localStorage.getItem(storageKey);
		return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
	} catch {
		// Missing, private-mode or blocked storage: fall back to following the system.
		return "system";
	}
}

/**
 * Creates a module-level theme store persisted under `storageKey` so an explicit
 * override and the system default resolve through one source. Applies the
 * resolved theme to the document immediately and tracks OS theme changes;
 * create exactly one per app.
 */
export function createThemeStore(storageKey: string): ThemeStore {
	let preference = readStoredPreference(storageKey);
	let resolved: SystemTheme = preference === "system" ? getSystemTheme() : preference;
	const listeners = new Set<() => void>();

	function emit(): void {
		for (const listener of listeners) listener();
	}

	function applyResolvedTheme(): void {
		resolved = preference === "system" ? getSystemTheme() : preference;
		if (typeof document !== "undefined") {
			document.documentElement.dataset.theme = resolved;
			document.documentElement.style.colorScheme = resolved;
		}
	}

	if (typeof window !== "undefined") {
		applyResolvedTheme();
		window.matchMedia(DARK_SCHEME_QUERY).addEventListener("change", () => {
			// System changes only move the needle while following the system.
			if (preference === "system") {
				applyResolvedTheme();
				emit();
			}
		});
	}

	function setThemePreference(next: ThemePreference): void {
		preference = next;
		try {
			globalThis.localStorage.setItem(storageKey, next);
		} catch {
			// Persistence is best-effort; still apply/emit the in-memory preference.
		}
		applyResolvedTheme();
		emit();
	}

	function subscribe(callback: () => void): () => void {
		listeners.add(callback);
		return () => listeners.delete(callback);
	}

	const getResolved = (): SystemTheme => resolved;
	const getServerResolved = (): SystemTheme => "dark";

	return {
		useSystemTheme() {
			return useSyncExternalStore(subscribe, getResolved, getServerResolved);
		},
		useThemePreference() {
			const pref = useSyncExternalStore(
				subscribe,
				() => preference,
				(): ThemePreference => "system",
			);
			const res = useSyncExternalStore(subscribe, getResolved, getServerResolved);
			return { preference: pref, resolved: res, setPreference: setThemePreference };
		},
		setThemePreference,
	};
}
