/** Session capabilities shared by the media kernels, help topics and host dispatch. */
import type { Model } from "@oh-my-pi/pi-ai";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { imageEditRole } from "../../config/media-roles";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { MediaKind } from "../../stencil/media-roster";
import { imageAvailability } from "../media-image";
import { speechAvailability } from "../media-speech";
import { extensionJobKinds } from "./extension-client";
import { sttAvailability } from "./speech";
import type { MediaAvailability } from "./types";
import { openrouterVideoAvailable } from "./video";

/** Resolve credentials and role candidates without contacting a model provider. */
export function mediaAvailability(
	settings: Settings,
	registry: ModelRegistry,
	model: Model | undefined,
	kinds: readonly MediaKind[],
): MediaAvailability {
	const extensionJobs = extensionJobKinds(settings, registry, model);
	const editRole = imageEditRole(settings, registry);
	return {
		image: imageAvailability(settings, registry, model),
		...(editRole === "imageEdit" && { imageEdit: imageAvailability(settings, registry, model, editRole) }),
		speechTts: speechAvailability(settings, registry, model),
		speechStt: sttAvailability(settings, registry, model),
		openrouterVideo: openrouterVideoAvailable(settings, registry, model),
		kinds: cfgOffline.get(settings) && model?.provider !== STENCIL_PROVIDER ? [] : kinds,
		...(extensionJobs.length > 0 && { extensionJobs }),
	};
}
