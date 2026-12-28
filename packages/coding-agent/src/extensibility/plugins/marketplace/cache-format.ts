/** A published cache generation's suffix: `@` and six letters or digits. */
export const GENERATION_SUFFIX_RE = /@[a-zA-Z0-9]{6}$/;
/** A cache key's basename: `<marketplace>___<plugin>___<version>`. */
export const CACHE_BASENAME_RE = /^([a-zA-Z0-9.-]+)___([a-zA-Z0-9.-]+)___(.+)$/;
