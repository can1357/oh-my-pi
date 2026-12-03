/**
 * Unattended `omp browser-relay install` into real Chrome profiles: build the install record Chrome would write for
 * "Load unpacked", write it with authenticators, and restart the browser it was taken from.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type ChromiumBrowser,
	installedChromiumBrowsers,
	lastUsedProfile,
	startBrowser,
	stopBrowser,
} from "../chromium-profiles";
import { unpackedExtensionId } from "../extension-files";
import type { JsonValue } from "./canonical-json";
import { registerUnpackedExtension } from "./secure-store";

/** Browser and profile whose preferences an unattended install can update. */
export interface ChromeInstallTarget {
	browser: ChromiumBrowser;
	profileDir: string;
}

/** Chrome's `creation_flags` for a manual unpacked load: symlinks, file access, modern manifest. */
const UNPACKED_CREATION_FLAGS = (1 << 5) | (1 << 2) | (1 << 1);

function manifestList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string");
}

async function buildRecord(dir: string): Promise<{ id: string; record: Record<string, JsonValue> }> {
	const manifest: unknown = await Bun.file(path.join(dir, "manifest.json")).json();
	if (!isRecord(manifest)) throw new Error(`No extension manifest at ${dir}`);
	const id = await unpackedExtensionId(dir);
	if (!id) throw new Error(`Extension directory is missing: ${dir}`);
	const version = typeof manifest.version === "string" ? manifest.version : "0";
	const permissions = manifestList(manifest.permissions);
	const hosts = manifestList(manifest.host_permissions);
	const commands: Record<string, JsonValue> = {};
	if (isRecord(manifest.commands)) {
		for (const name in manifest.commands) {
			const command = manifest.commands[name];
			if (!isRecord(command)) continue;
			const suggested = command.suggested_key;
			commands[name] = {
				suggested_key: typeof suggested === "string" ? suggested : (suggested as JsonValue),
				was_assigned: true,
			};
		}
	}
	const permissionSet = (): JsonValue => ({
		api: permissions,
		explicit_host: hosts,
		manifest_permissions: [],
		scriptable_host: [],
	});
	const now = String((Date.now() + 11_644_473_600_000) * 1000);
	return {
		id,
		record: {
			account_extension_type: 0,
			active_permissions: permissionSet(),
			commands,
			content_settings: [],
			creation_flags: UNPACKED_CREATION_FLAGS,
			disable_reasons: [],
			first_install_time: now,
			from_webstore: false,
			granted_permissions: permissionSet(),
			incognito_content_settings: [],
			incognito_preferences: {},
			install_time_for_action_metric: now,
			last_update_time: now,
			location: 4,
			newAllowFileAccess: true,
			open_side_panel_on_icon_click: "side_panel" in manifest,
			path: dir,
			preferences: {},
			regular_only_preferences: {},
			service_worker_registration_info: { version },
			was_installed_by_default: false,
			was_installed_by_oem: false,
			was_pinned_by_default: true,
			withholding_permissions: false,
		},
	};
}

/** Select Google Chrome (or the first installed browser) and resolve its requested or last-used profile. */
export async function resolveChromeInstallTarget(profile?: string): Promise<ChromeInstallTarget | undefined> {
	const browsers = await installedChromiumBrowsers();
	const browser = browsers.find(browser => browser.name === "Google Chrome") ?? browsers[0];
	if (!browser) return undefined;
	return { browser, profileDir: path.join(browser.dir, profile ?? (await lastUsedProfile(browser.dir))) };
}

/**
 * Registers the already-staged extension in the selected profile and reports whether Chrome was restarted.
 * Chrome overwrites preference files from memory, so a running browser is stopped around the write.
 */
export async function installRelayInChrome(
	dir: string,
	{ browser, profileDir }: ChromeInstallTarget,
): Promise<boolean> {
	if (!(await Bun.file(path.join(profileDir, "Preferences")).exists())) {
		throw new Error(`Chrome profile not found: ${profileDir}`);
	}
	const { id, record } = await buildRecord(dir);
	const restarted = await stopBrowser(browser);
	try {
		await registerUnpackedExtension(browser, profileDir, id, record);
		return restarted;
	} finally {
		if (restarted) await startBrowser(browser);
	}
}
