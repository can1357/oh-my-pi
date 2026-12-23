import { ToolError } from "../../tool-errors";
import {
	CloudApiError,
	type CloudBrowserProvider,
	type CloudSessionRequest,
	cloudRequest,
	optionalString,
	releaseOnFailure,
	requireString,
} from "./common";

const KERNEL_PROFILE_NAME = /^[a-zA-Z0-9._-]{1,255}$/;

/**
 * Create the named profile unless it exists. Kernel answers 409 both for a taken name and, with code
 * `profile_storage_unavailable`, for a profile it could not store; only a profile `GET /profiles/{name}` finds counts.
 */
async function ensureProfile(request: CloudSessionRequest, profile: string, headers: Record<string, string>) {
	try {
		await cloudRequest(request, "Kernel", "POST", "/profiles", { headers, body: { name: profile } });
	} catch (err) {
		if (!(err instanceof CloudApiError && err.status === 409) || err.code === "profile_storage_unavailable")
			throw err;
		const existing = await cloudRequest(request, "Kernel", "GET", `/profiles/${encodeURIComponent(profile)}`, {
			headers,
		}).catch(() => undefined);
		if (optionalString(existing, "name") !== profile) throw err;
	}
}

/**
 * Kernel (https://www.kernel.sh/docs/api-reference/browsers/create-a-browser-session): `POST /browsers` returns
 * `cdp_ws_url` and `browser_live_view_url` (each carries a token for that browser), `DELETE /browsers/{session_id}`
 * ends it. Profiles are named, must exist before a browser loads them (`POST /profiles`), and `save_changes` writes the
 * browser's state back when it ends.
 */
export const kernelProvider: CloudBrowserProvider = {
	id: "kernel",
	label: "Kernel",
	apiKeyEnv: "KERNEL_API_KEY",
	baseUrlEnv: "KERNEL_BASE_URL",
	defaultBaseUrl: "https://api.onkernel.com",
	async create(request) {
		const headers = { authorization: `Bearer ${request.apiKey}` };
		const body: Record<string, unknown> = {};
		const { profile } = request;
		if (profile) {
			if (!KERNEL_PROFILE_NAME.test(profile)) {
				throw new ToolError(
					`Kernel profile names use 1-255 letters, digits, dots, underscores or hyphens; browser.cloud.profile is ${JSON.stringify(profile)}.`,
				);
			}
			await ensureProfile(request, profile, headers);
			body.profile = { name: profile, save_changes: true };
		}
		request.beginCreate();
		const browser = await cloudRequest(request, "Kernel", "POST", "/browsers", { headers, body });
		const id = requireString(browser, "session_id", "Kernel", "browser");
		const release = request.track(id, async () => {
			await cloudRequest(request, "Kernel", "DELETE", `/browsers/${encodeURIComponent(id)}`, {
				headers,
				timeoutMs: 10_000,
				session: id,
			});
		});
		return await releaseOnFailure(release, async () => {
			const cdpUrl = requireString(browser, "cdp_ws_url", "Kernel", "browser");
			const liveViewUrl = optionalString(browser, "browser_live_view_url");
			return { id, cdpUrl, liveView: async () => liveViewUrl, release };
		});
	},
};
