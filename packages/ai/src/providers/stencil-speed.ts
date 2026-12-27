import { STENCIL_SPEED_HEADER } from "@oh-my-pi/pi-wire";
import { getPremiumServiceTierRequests, type Model, parseServiceTier, type ServiceTier, type Usage } from "../types";

/** Apply only to a freshly merged request header map, never to the model or the tunnel upgrade. */
export function applyStencilSpeedHeader(
	headers: Record<string, string>,
	model: Pick<Model, "serviceTiers">,
	tier: ServiceTier | undefined,
): void {
	// Model, environment and caller headers cannot override an off switch or grant a model a tier.
	for (const name in headers) {
		if (name.toLowerCase() === STENCIL_SPEED_HEADER) delete headers[name];
	}
	if ((tier === "priority" || tier === "ultrafast") && model.serviceTiers?.includes(tier)) {
		headers[STENCIL_SPEED_HEADER] = tier === "priority" ? "fast" : tier;
	}
}

/** Cloud, not a payload hook or the native provider's body, chooses the upstream speed controls. */
export function stripStencilBodySpeed(body: object): void {
	if ("service_tier" in body) delete body.service_tier;
	if ("speed" in body) delete body.speed;
}

/** Only speeds Cloud recognizes for metering constitute evidence of the served lane. */
function parseStencilServedTier(echo: unknown): ServiceTier | undefined {
	const tier = echo === "standard" ? "default" : parseServiceTier(echo);
	return tier === "default" || tier === "priority" || tier === "ultrafast" ? tier : undefined;
}

/** Cloud pricing is external. Count a premium turn only when the forwarded provider echo confirms it. */
export function recordStencilServedTier(
	model: Pick<Model, "provider" | "api" | "identity">,
	usage: Usage,
	echo: unknown,
	previous?: ServiceTier,
): ServiceTier | undefined {
	const tier = parseStencilServedTier(echo) ?? previous;
	if (tier !== undefined) usage.premiumRequests = getPremiumServiceTierRequests(tier, model, { served: true });
	return tier;
}
