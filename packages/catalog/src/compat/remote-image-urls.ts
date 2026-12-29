import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Whether {@link model}'s provider is known to reject remote image URLs and
 * accept only inline base64 data URLs (`remote-image-urls #false`).
 */
export function rejectsRemoteImageUrls(model: Model): boolean {
	return resolveCatalogPolicy(model).remoteImageUrls === false;
}
