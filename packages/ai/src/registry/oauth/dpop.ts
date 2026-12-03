/** Public half of a DPoP key as sent in the proof's `jwk` header: exactly `kty`, `crv`, `x` and `y`. */
export interface DpopPublicJwk {
	kty: "EC";
	crv: "P-256";
	x: string;
	y: string;
}

/** The private JWK members a stored key needs; WebCrypto's `ext` and `key_ops` are dropped. */
export interface DpopPrivateJwk extends DpopPublicJwk {
	d: string;
}
