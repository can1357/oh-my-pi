import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type CloudBrowserProvider,
	type CloudSessionRequest,
	cloudRequest,
	liveStoredId,
	optionalString,
	profileKey,
	releaseOnFailure,
	requireString,
} from "./common";

/**
 * The profile for `browser.cloud.profile`: the id omp recorded while it still exists, else the profile of that exact
 * name (the list searches names), else a new profile with that name.
 */
async function profileId(request: CloudSessionRequest, profile: string, headers: Record<string, string>) {
	const key = profileKey("browser-use", request, profile);
	const known = await liveStoredId(request, "Browser Use", key, id => `/profiles/${id}`, headers);
	if (known) return known;
	const listed = await cloudRequest(request, "Browser Use", "GET", `/profiles?query=${encodeURIComponent(profile)}`, {
		headers,
	});
	const items = isRecord(listed) && Array.isArray(listed.items) ? listed.items : [];
	const match = items.find(item => isRecord(item) && item.name === profile);
	const id =
		optionalString(match, "id") ??
		requireString(
			await cloudRequest(request, "Browser Use", "POST", "/profiles", { headers, body: { name: profile } }),
			"id",
			"Browser Use",
			"profile",
		);
	await request.profiles.set(key, id);
	return id;
}

/**
 * Browser Use cloud browsers (https://docs.browser-use.com/cloud/browser/playwright-puppeteer-selenium): API v4
 * `POST /browsers` returns `cdpUrl` and `liveUrl`; closing CDP does not stop the browser, `PATCH /browsers/{id}` with
 * `action: "stop"` does. A `profileId` loads and keeps the profile's cookies and storage.
 */
export const browserUseProvider: CloudBrowserProvider = {
	id: "browser-use",
	label: "Browser Use",
	apiKeyEnv: "BROWSER_USE_API_KEY",
	baseUrlEnv: "BROWSER_USE_BASE_URL",
	defaultBaseUrl: "https://api.browser-use.com/api/v4",
	async create(request) {
		const headers = { "X-Browser-Use-API-Key": request.apiKey };
		const body = request.profile ? { profileId: await profileId(request, request.profile, headers) } : {};
		const browser = await cloudRequest(request, "Browser Use", "POST", "/browsers", { headers, body });
		const id = requireString(browser, "id", "Browser Use", "browser");
		const release = async () => {
			await cloudRequest(request, "Browser Use", "PATCH", `/browsers/${encodeURIComponent(id)}`, {
				headers,
				body: { action: "stop" },
				timeoutMs: 10_000,
			});
		};
		return await releaseOnFailure("Browser Use", release, async () => ({
			id,
			cdpUrl: requireString(browser, "cdpUrl", "Browser Use", "browser"),
			liveViewUrl: optionalString(browser, "liveUrl"),
			release,
		}));
	},
};
