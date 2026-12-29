import type { CustomToolContext } from "../extensibility/custom-tools/types";

/** The part of a session media requests read. */
export type MediaContext = Pick<CustomToolContext, "sessionManager" | "modelRegistry" | "model" | "settings" | "fetch">;
