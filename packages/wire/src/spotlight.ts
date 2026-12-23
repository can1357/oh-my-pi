/**
 * Wire constants of Stencil Spotlight, the ranking service behind output shaping and `find`: omp calls it
 * directly, and the auth gateway's `POST /v1/spotlight` forwards to it.
 */

/** Maximum size of Spotlight's JSON, both on the wire (identity, gzip or zstd) and after decoding. */
export const MAX_SPOTLIGHT_BODY_BYTES = 32 * 1024 * 1024;
