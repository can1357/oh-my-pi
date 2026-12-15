/** Available session-tree display filters. */
export const TREE_FILTER_MODES = ["branches", "default", "no-tools", "user-only", "labeled-only", "all"] as const;
export type TreeFilterMode = (typeof TREE_FILTER_MODES)[number];
