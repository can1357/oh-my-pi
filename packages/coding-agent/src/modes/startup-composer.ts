/**
 * The prepaint frame: the interactive UI started before the command modules
 * load, built from the preferences the last launch cached, so the first frame
 * (welcome card, composer) shows at once and typing lands in the composer.
 * Submitting waits for the interactive mode, which adopts the started frame.
 */
import { untrack } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import type { InputEvent, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { getProjectDir } from "@oh-my-pi/pi-utils/dirs";
import { exitProcess } from "@oh-my-pi/pi-utils/postmortem";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { configOverlayPaths, readConfigOverlay } from "../config/config-overlays";
import { initTheme } from "../ui/theme/service";
import { composerBorderColor } from "./interactive/border-color";
import { AppFrame } from "./interactive/frame";
import { type StartupCache, type StartupPreferences, sharedStartupCache } from "./interactive/startup-cache";
import { predictedStatusLine, type StatusPrediction } from "./interactive/status-prediction";
import { ownStartupFrame } from "./startup-frame";
import type { ComposerThemePreferences } from "./view-model/prompt/composer-cache";

/** The preferences a frame starts with when nothing is cached. */
const STARTUP_DEFAULTS: StartupPreferences = {
	quiet: false,
	composerShape: "band",
	resizeScrollback: "rebuild",
	autocompleteMaxVisible: 5,
	vim: false,
	imeSafeCursor: false,
	screen: "inline",
};

/** Inputs available at the CLI prepaint boundary before command modules load. */
export interface PrepaintComposerOptions {
	/** Driver options (test streams). */
	readonly driver?: TerminalDriverOptions;
	/** Override the host's emergency exit before interactive keybindings take over. */
	readonly exit?: (code: number) => void;
	readonly version?: string;
	readonly cwd?: string;
	readonly preferences?: Partial<StartupPreferences>;
	readonly theme?: ComposerThemePreferences;
	/** The background to paint for until the terminal reports it; the last report by default. */
	readonly appearance?: "dark" | "light";
	/** The status bar to draw; the cached prediction by default. */
	readonly status?: StatusPrediction;
	readonly cache?: boolean;
}

/** Start the frame with the cached preferences. */
export function beginStartupComposer(options: PrepaintComposerOptions = {}): void {
	ownStartupFrame(() => startFrame(options));
}

/**
 * Whether the config overlays (`PI_CONFIG_FILES`, then the `--config` `files`) leave the cached first
 * frame valid: none sets a setting declared `prepaint`, nor a scalar at a group holding one (legacy
 * `theme: <name>` migrates into `theme.dark`). An unreadable overlay fails the launch, so nothing
 * paints before its error.
 */
export async function overlaysKeepPrepaint(files: readonly string[]): Promise<boolean> {
	const paths = configOverlayPaths(getProjectDir(), files);
	if (paths.length === 0) return true;
	// Latency boundary: only a launch with overlays loads the declarations that mark prepaint settings.
	const [{ all }] = await Promise.all([import("../config/registry"), import("./settings")]);
	const ids = all().flatMap(setting => (setting.definition.prepaint ? [setting.id] : []));
	try {
		for (const file of paths) {
			if (configuresAny(await readConfigOverlay(file), ids)) return false;
		}
	} catch {
		return false;
	}
	return true;
}

/** Whether `layer` (nested under `prefix`) sets one of `ids` or a scalar at a group holding one. */
function configuresAny(layer: Record<string, unknown>, ids: readonly string[], prefix = ""): boolean {
	for (const key in layer) {
		const value = layer[key];
		const id = prefix ? `${prefix}.${key}` : key;
		if (ids.includes(id)) return true;
		if (!ids.some(target => target.startsWith(`${id}.`))) continue;
		if (!isRecord(value) || configuresAny(value, ids, id)) return true;
	}
	return false;
}

function startFrame(options: PrepaintComposerOptions) {
	// The project dir the session will report (macOS `/private/tmp` → `/tmp`): the cache key the
	// live bar writes under, and the path the predicted bar shows.
	const cwd = options.cwd ?? getProjectDir();
	const cache = options.cache === false ? undefined : sharedStartupCache();
	const cached = cache?.read(cwd) ?? {};
	const theme = { ...cached.theme, ...options.theme };
	initTheme({
		symbolPreset: theme.symbolPreset,
		colorBlindMode: theme.colorBlindMode,
		dark: theme.darkTheme,
		light: theme.lightTheme,
		appearance: options.appearance ?? cached.appearance,
	});
	const preferences = { ...STARTUP_DEFAULTS, ...cached.preferences, ...options.preferences };
	const frame = new AppFrame({
		version: options.version ?? "",
		shape: preferences.composerShape,
		quiet: preferences.quiet,
		intro: true,
		vim: preferences.vim,
		autocompleteMaxVisible: preferences.autocompleteMaxVisible,
		imeSafeCursor: preferences.imeSafeCursor,
	});
	frame.screen.set(preferences.screen);
	// Nothing would submit yet: the interactive mode lifts this once its pipeline exists.
	frame.composer.setDisableSubmit(true);
	// The bar and border a fresh session here will show; the interactive mode swaps in the live ones.
	const status = options.status ?? cached.status;
	if (status) frame.setStatusLine(predictedStatusLine(status, cwd), null);
	frame.composer.setBorderColor(
		composerBorderColor({
			inputMode: undefined,
			vimMode: untrack(() => frame.composer.vimMode()),
			sessionName: undefined,
			thinkingLevel: status?.facts.thinkingLevel ?? "off",
		}),
	);
	// The keyboard belongs to the host even while a tool factory has guarded process.exit.
	const exit = options.exit ?? ((code: number) => exitProcess(code, { emitExitEvent: true }));
	// Until the interactive mode's keys exist: Ctrl+C clears a draft, then exits (130); Ctrl+D
	// forward-deletes in a draft and exits (0) on an empty one, so a raw-mode user can always abort.
	// Ahead of the focused composer, which takes both keys for its own editing.
	const deferred: InputEvent[] = [];
	// The emergency exits cover only the prepaint: once the interactive mode's own key handlers
	// exist (`retireEmergencyKeys`), Ctrl+C / Ctrl+D pass through to them, or a key meant for a
	// dialog a `session_start` hook opened would kill the process instead.
	let emergencyKeys = true;
	// Whether input right now is bound for the composer: a focused dialog (a `session_start` ask)
	// keeps its keys and pastes while init is still pending, so it stays answerable.
	const composerHoldsFocus = (): boolean => untrack(() => frame.shell.focused()) === frame.composer.field;
	const removeStartupKeys = frame.shell.interceptInput(event => {
		// Never let an uninspected paste (or keys after it) into the prepaint document.
		if (event.type === "paste") {
			if (!emergencyKeys && !composerHoldsFocus()) return false;
			deferred.push(event);
			return true;
		}
		if (event.type !== "key") return false;
		if (emergencyKeys) {
			const draft = deferred.length > 0 || untrack(frame.composer.text) !== "";
			if (event.key.kind !== "release") {
				if (event.key.id === "ctrl+c") {
					if (draft) {
						deferred.length = 0;
						frame.composer.setText("");
					} else exit(130);
					return true;
				}
				if (event.key.id === "ctrl+d" && !draft) {
					exit(0);
					return true;
				}
			}
		}
		if (deferred.length === 0) return false;
		// Keys after a held paste belong to its queued submission: they wait only while the composer
		// keeps focus, so a dialog opened during init receives its own keys.
		if (!emergencyKeys && !composerHoldsFocus()) return false;
		deferred.push(event);
		return true;
	});
	const retireEmergencyKeys = () => {
		emergencyKeys = false;
	};
	const releaseKeys = (replay?: boolean) => {
		removeStartupKeys();
		retireEmergencyKeys();
		if (replay) for (const event of deferred) frame.shell.input(event);
		deferred.length = 0;
	};
	const started = frame.start({
		clearHistory: true,
		resizeScrollback: preferences.resizeScrollback,
		...(options.driver ? { driver: options.driver } : {}),
	});
	// Remember the background the terminal reports (OSC 11), so the next launch paints for it.
	if (cache) void started.then(() => rememberAppearance(frame, cache, cwd));
	return { frame, started, cwd, cache, releaseKeys, retireEmergencyKeys };
}

/** Cache each appearance the terminal reports for the frame's lifetime (its driver's). */
function rememberAppearance(frame: AppFrame, cache: StartupCache, cwd: string): void {
	const driver = frame.shell.host?.driver;
	if (!driver) return;
	const record = (capabilities: TerminalCapabilities): void => {
		// Only a reported background: the driver's own default is no better than the cached guess.
		if (capabilities.background) cache.writeAppearance(cwd, capabilities.dark ? "dark" : "light");
	};
	record(driver.capabilities);
	driver.onCapabilities(record);
}
