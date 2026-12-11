/** Arktype-style string DSL, object literal, or `[def, "[]"]` array tuple. */
export type Def = string | { [key: string]: Def } | readonly Def[];
