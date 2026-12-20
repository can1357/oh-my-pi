import { register } from "../config/registry";

// The editor preserves invalid entries until the user removes them.
const EMPTY_PANEL_SETTINGS: Readonly<Record<string, unknown>> = { roles: {}, personas: {} };

export const cfgPanel = register({ id: "panel", type: "record", default: EMPTY_PANEL_SETTINGS });
