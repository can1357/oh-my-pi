/**
 * Where a live call's microphone and speaker run: on this host (its devices) or on a remote Tern
 * viewer (`remote-audio.ts`). Microphone and speaker always move together, so the viewer that
 * hosts one hosts both.
 */
import type { AudioDevice } from "@oh-my-pi/pi-natives";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import type { RemoteAudioState } from "./remote-audio";

/** The host's audio devices. */
export interface HostAudioDevices {
	readonly inputs: readonly AudioDevice[];
	readonly outputs: readonly AudioDevice[];
}

/** The host devices `live.inputDevice` / `live.outputDevice` name; unset is the system default. */
export interface HostDeviceChoice {
	readonly inputDevice?: string;
	readonly outputDevice?: string;
}

/** A live call's media route. */
export type LiveRoute =
	| ({ readonly kind: "host" } & HostDeviceChoice)
	| { readonly kind: "remote"; readonly endpoint: string; readonly label: string };

/** Microphone or speaker: the picker a live-bar button opens. */
export type LiveDeviceKind = "input" | "output";

const HOST_PICK = "host:";
const REMOTE_PICK = "remote:";

/**
 * The route a call starts on: the remote viewer whose user last typed into the pane, else the host,
 * else (the host has no microphone) the only remote viewer there is.
 */
export function defaultLiveRoute(
	remote: RemoteAudioState,
	host: HostAudioDevices,
	choice: HostDeviceChoice,
): LiveRoute {
	const active = remote.active === undefined ? undefined : remote.endpoints.find(entry => entry.id === remote.active);
	if (active) return { kind: "remote", endpoint: active.id, label: active.label };
	const only = remote.endpoints.length === 1 ? remote.endpoints[0] : undefined;
	if (host.inputs.length === 0 && only) return { kind: "remote", endpoint: only.id, label: only.label };
	return { kind: "host", ...choice };
}

/** A one-line description of `route` for logs, the session record and the live bar. */
export function describeLiveRoute(route: LiveRoute): string {
	return route.kind === "remote" ? `remote ${route.label}` : "host";
}

/** A device picker's rows: the host's devices of `kind` (the one in use marked), then each remote viewer. */
export function liveDevicePickerItems(
	kind: LiveDeviceKind,
	host: HostAudioDevices,
	remote: RemoteAudioState,
	route: LiveRoute | undefined,
): { items: TspPickerItem[]; current: string[] } {
	const devices = kind === "input" ? host.inputs : host.outputs;
	const items: TspPickerItem[] = devices.map(device => ({
		id: `${HOST_PICK}${device.id}`,
		label: device.name,
		...(device.isDefault ? { detail: "System default" } : {}),
	}));
	for (const endpoint of remote.endpoints) {
		items.push({ id: `${REMOTE_PICK}${endpoint.id}`, label: `Remote: ${endpoint.label}` });
	}
	let current: string | undefined;
	if (route?.kind === "remote") current = `${REMOTE_PICK}${route.endpoint}`;
	else if (route?.kind === "host") {
		const chosen = kind === "input" ? route.inputDevice : route.outputDevice;
		const inUse = devices.find(device => device.id === chosen) ?? devices.find(device => device.isDefault);
		if (inUse) current = `${HOST_PICK}${inUse.id}`;
	}
	return { items, current: current === undefined ? [] : [current] };
}

/** The device id `id` opens: itself, or (unset) the current system default's. */
function effectiveDevice(id: string | undefined, devices: readonly AudioDevice[]): string | undefined {
	return id ?? devices.find(device => device.isDefault)?.id;
}

/**
 * What a device pick changes, or undefined when it picks what is already in effect. A remote viewer
 * takes both microphone and speaker; a host device brings both back to the host with that device,
 * the other kind keeping its host setting (`choice`). `route` is set when the call must reconnect
 * there; `device` is the host device to store in the setting of `kind`, absent when the setting
 * already resolves to it (an unset setting picking the system default stays unset).
 */
export function liveRouteChange(
	kind: LiveDeviceKind,
	pick: string,
	current: LiveRoute | undefined,
	remote: RemoteAudioState,
	host: HostAudioDevices,
	choice: HostDeviceChoice,
): { route?: LiveRoute; device?: string } | undefined {
	if (pick.startsWith(REMOTE_PICK)) {
		const id = pick.slice(REMOTE_PICK.length);
		const endpoint = remote.endpoints.find(entry => entry.id === id);
		if (!endpoint || (current?.kind === "remote" && current.endpoint === endpoint.id)) return undefined;
		return { route: { kind: "remote", endpoint: endpoint.id, label: endpoint.label } };
	}
	if (!pick.startsWith(HOST_PICK)) return undefined;
	const picked = pick.slice(HOST_PICK.length);
	const devices = kind === "input" ? host.inputs : host.outputs;
	const setting = kind === "input" ? choice.inputDevice : choice.outputDevice;
	const device = effectiveDevice(setting, devices) === picked ? undefined : picked;
	const next: HostDeviceChoice =
		kind === "input" ? { ...choice, inputDevice: device ?? setting } : { ...choice, outputDevice: device ?? setting };
	const unchanged =
		current?.kind === "host" &&
		effectiveDevice(current.inputDevice, host.inputs) === effectiveDevice(next.inputDevice, host.inputs) &&
		effectiveDevice(current.outputDevice, host.outputs) === effectiveDevice(next.outputDevice, host.outputs);
	if (unchanged && device === undefined) return undefined;
	return {
		...(unchanged ? {} : { route: { kind: "host", ...next } }),
		...(device === undefined ? {} : { device }),
	};
}
