/**
 * OAuth 2.0 resource-server authorization for remote MCP deployments.
 *
 * This server is not an authorization server: it never issues tokens,
 * runs a login flow, or talks to an identity provider. The embedder
 * injects a synchronous `validateToken` callback (local JWT
 * verification against pinned keys, or a cached introspection result)
 * and this layer owns everything around it that must not drift:
 *
 * - RFC 9728 protected-resource metadata (`resource`,
 *   `authorization_servers`, `scopes_supported`,
 *   `bearer_methods_supported`), with malformed configuration refused
 *   at construction instead of advertised broken.
 * - RFC 6750 bearer parsing and `WWW-Authenticate` challenges: a
 *   request with no token gets a 401 challenge pointing at the
 *   metadata document, an invalid/expired/wrong-audience token gets
 *   a named 401, and a valid token missing a required scope gets a
 *   named 403 `insufficient_scope` — the three cases a client must
 *   handle differently (discover, re-authenticate, ask for more
 *   scope) are never collapsed into one opaque failure.
 * - Claim checks the callback cannot skip: audience must name this
 *   resource exactly, expiry is enforced against the injected clock
 *   (a token expiring exactly now is expired), an issuer claim, when
 *   present, must be one of the configured authorization servers,
 *   and granted scopes are parsed fail-closed.
 *
 * Token values are never stored, logged, or echoed: decisions carry
 * the principal and scope verdict only.
 */

/** One OAuth scope token, e.g. `task:write`. No spaces or quotes. */
export const OAUTH_SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~:/-]*$/;

/** Claims a `validateToken` callback returns for a genuine token. */
export interface OAuthTokenClaims {
  /** Stable principal identifier (`sub`). `subject` is accepted as an alias. */
  principal?: string;
  subject?: string;
  /** Audience claim: must contain the configured resource identifier exactly. */
  audience: string | string[];
  /** Expiry as epoch milliseconds. At or before now means expired. */
  expiresAtMs: number;
  /** Optional not-before, epoch milliseconds. */
  notBeforeMs?: number;
  /** Granted scopes, as a list or one space-delimited string. */
  scopes: string[] | string;
  /** Issuer claim; when present it must be a configured authorization server. */
  issuer?: string;
}

export interface OAuthResourceServerOptions {
  /**
   * Canonical resource identifier (the MCP endpoint URL), used as the
   * required token audience. HTTPS, or HTTP on localhost for dev.
   */
  resource: string;
  /** Issuer identifiers of the authorization servers clients should use. */
  authorizationServers: string[];
  /** Every scope this resource understands; tools may only require these. */
  scopesSupported: string[];
  /**
   * Verify a presented bearer token and return its claims, or `null`
   * when the token is not genuine. Synchronous by design (local JWT
   * verification / cached introspection); throwing is treated as an
   * invalid token, never propagated.
   */
  validateToken: (token: string) => OAuthTokenClaims | null;
  /**
   * Where the protected-resource metadata document is served.
   * Defaults to the RFC 9728 well-known location derived from
   * `resource`.
   */
  resourceMetadataUrl?: string;
  /** Human-readable resource name for the metadata document. */
  resourceName?: string;
  /** Millisecond clock for expiry checks. Defaults to `Date.now`. */
  now?: () => number;
}

/** RFC 9728 protected-resource metadata document. */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: ["header"];
  resource_name?: string;
}

export type OAuthErrorCode =
  | "MISSING_TOKEN"
  | "INVALID_TOKEN"
  | "TOKEN_EXPIRED"
  | "TOKEN_NOT_YET_VALID"
  | "AUDIENCE_MISMATCH"
  | "ISSUER_MISMATCH"
  | "INSUFFICIENT_SCOPE";

export type OAuthDecision =
  | {
      authorized: true;
      status: 200;
      principal: string;
      scopes: string[];
      requiredScopes: string[];
      missingScopes: [];
      expiresAtMs: number;
    }
  | {
      authorized: false;
      status: 401 | 403;
      code: OAuthErrorCode;
      message: string;
      requiredScopes: string[];
      missingScopes: string[];
      /** Present when the token was genuine but under-scoped. */
      principal?: string;
      scopes?: string[];
      wwwAuthenticate: string;
      headers: { "WWW-Authenticate": string };
    };

export class OAuthConfigError extends Error {
  readonly code = "OAUTH_CONFIG_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "OAuthConfigError";
  }
}

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function parseResourceUrl(value: unknown, label: string): URL {
  if (typeof value !== "string" || value === "") {
    throw new OAuthConfigError(`${label} must be a non-empty absolute URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthConfigError(`${label} is not a valid absolute URL: ${value}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost(url.hostname))) {
    throw new OAuthConfigError(`${label} must use https (http only on localhost): ${value}`);
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new OAuthConfigError(`${label} must not carry credentials or a fragment: ${value}`);
  }
  return url;
}

/**
 * Validate a scope list fail-closed and return a deduplicated copy.
 * Used for `scopesSupported` and for per-tool `requiredScopes`, so a
 * malformed scope can never be advertised or silently unenforced.
 */
export function validateScopes(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new OAuthConfigError(`${label} must be a non-empty array of scope strings`);
  }
  const seen = new Set<string>();
  for (const scope of value) {
    if (typeof scope !== "string" || !OAUTH_SCOPE_PATTERN.test(scope)) {
      throw new OAuthConfigError(`${label} contains a malformed scope: ${String(scope)}`);
    }
    if (seen.has(scope)) {
      throw new OAuthConfigError(`${label} declares scope ${scope} twice`);
    }
    seen.add(scope);
  }
  return [...seen];
}

function parseGrantedScopes(value: unknown): string[] | null {
  const list =
    typeof value === "string" ? value.split(" ").filter((s) => s !== "") : value;
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  for (const scope of list) {
    if (typeof scope !== "string" || !OAUTH_SCOPE_PATTERN.test(scope)) return null;
    seen.add(scope);
  }
  return [...seen];
}

export class OAuthResourceServer {
  readonly resource: string;
  readonly authorizationServers: string[];
  readonly scopesSupported: string[];
  readonly resourceMetadataUrl: string;
  private readonly resourceName: string | undefined;
  private readonly validateToken: OAuthResourceServerOptions["validateToken"];
  private readonly now: () => number;

  constructor(options: OAuthResourceServerOptions) {
    if (typeof options !== "object" || options === null) {
      throw new OAuthConfigError("oauth options must be an object");
    }
    const resourceUrl = parseResourceUrl(options.resource, "oauth.resource");
    this.resource = options.resource;
    if (!Array.isArray(options.authorizationServers) || options.authorizationServers.length === 0) {
      throw new OAuthConfigError("oauth.authorizationServers must be a non-empty array");
    }
    const servers = new Set<string>();
    for (const server of options.authorizationServers) {
      parseResourceUrl(server, "oauth.authorizationServers entry");
      if (servers.has(server)) {
        throw new OAuthConfigError(`oauth.authorizationServers declares ${server} twice`);
      }
      servers.add(server);
    }
    this.authorizationServers = [...servers];
    this.scopesSupported = validateScopes(options.scopesSupported, "oauth.scopesSupported");
    if (typeof options.validateToken !== "function") {
      throw new OAuthConfigError("oauth.validateToken must be a function");
    }
    this.validateToken = options.validateToken;
    if (options.resourceMetadataUrl !== undefined) {
      parseResourceUrl(options.resourceMetadataUrl, "oauth.resourceMetadataUrl");
      this.resourceMetadataUrl = options.resourceMetadataUrl;
    } else {
      // RFC 9728: the well-known suffix is inserted before the
      // resource path, e.g. https://example.com/mcp is described by
      // https://example.com/.well-known/oauth-protected-resource/mcp
      const path = resourceUrl.pathname === "/" ? "" : resourceUrl.pathname;
      this.resourceMetadataUrl = `${resourceUrl.origin}/.well-known/oauth-protected-resource${path}`;
    }
    if (options.resourceName !== undefined) {
      if (typeof options.resourceName !== "string" || options.resourceName === "") {
        throw new OAuthConfigError("oauth.resourceName must be a non-empty string");
      }
      this.resourceName = options.resourceName;
    }
    this.now = options.now ?? (() => Date.now());
  }

  /** The metadata document an HTTP layer serves at `resourceMetadataUrl`. */
  protectedResourceMetadata(): ProtectedResourceMetadata {
    return {
      resource: this.resource,
      authorization_servers: [...this.authorizationServers],
      scopes_supported: [...this.scopesSupported],
      bearer_methods_supported: ["header"],
      ...(this.resourceName !== undefined ? { resource_name: this.resourceName } : {}),
    };
  }

  /** True when every required scope is in the granted set. */
  static hasScopes(granted: readonly string[], required: readonly string[]): boolean {
    return required.every((scope) => granted.includes(scope));
  }

  private challenge(
    error: "invalid_token" | "insufficient_scope" | undefined,
    requiredScopes: string[],
  ): string {
    const parts = [`Bearer resource_metadata="${this.resourceMetadataUrl}"`];
    if (requiredScopes.length > 0) parts.push(`scope="${requiredScopes.join(" ")}"`);
    if (error !== undefined) parts.push(`error="${error}"`);
    return parts.join(", ");
  }

  private deny(
    status: 401 | 403,
    code: OAuthErrorCode,
    message: string,
    requiredScopes: string[],
    missingScopes: string[],
    extra: { principal?: string; scopes?: string[] } = {},
  ): OAuthDecision {
    const wwwAuthenticate = this.challenge(
      code === "MISSING_TOKEN"
        ? undefined
        : code === "INSUFFICIENT_SCOPE"
          ? "insufficient_scope"
          : "invalid_token",
      requiredScopes,
    );
    return {
      authorized: false,
      status,
      code,
      message,
      requiredScopes: [...requiredScopes],
      missingScopes,
      ...extra,
      wwwAuthenticate,
      headers: { "WWW-Authenticate": wwwAuthenticate },
    };
  }

  /**
   * Authorize one HTTP request from its `Authorization` header value
   * against the scopes the target operation requires. Never throws
   * for a bad token and never echoes the token back.
   */
  authorize(
    authorizationHeader: string | undefined | null,
    requiredScopes: readonly string[] = [],
  ): OAuthDecision {
    const required = [...requiredScopes];
    if (authorizationHeader === undefined || authorizationHeader === null || authorizationHeader.trim() === "") {
      return this.deny(401, "MISSING_TOKEN", "missing bearer token", required, [...required]);
    }
    const match = /^Bearer[ \t]+([^ \t]+)$/i.exec(authorizationHeader.trim());
    if (match === null) {
      return this.deny(
        401,
        "INVALID_TOKEN",
        "Authorization header must be a single Bearer token",
        required,
        [...required],
      );
    }
    let claims: OAuthTokenClaims | null;
    try {
      claims = this.validateToken(match[1] as string);
    } catch {
      claims = null;
    }
    if (typeof claims !== "object" || claims === null) {
      return this.deny(401, "INVALID_TOKEN", "bearer token is not valid", required, [...required]);
    }
    const principal = claims.principal ?? claims.subject;
    const audiences =
      typeof claims.audience === "string" ? [claims.audience] : claims.audience;
    const scopes = parseGrantedScopes(claims.scopes);
    if (
      typeof principal !== "string" ||
      principal === "" ||
      !Array.isArray(audiences) ||
      audiences.some((a) => typeof a !== "string" || a === "") ||
      typeof claims.expiresAtMs !== "number" ||
      !Number.isFinite(claims.expiresAtMs) ||
      scopes === null ||
      (claims.notBeforeMs !== undefined &&
        (typeof claims.notBeforeMs !== "number" || !Number.isFinite(claims.notBeforeMs))) ||
      (claims.issuer !== undefined && typeof claims.issuer !== "string")
    ) {
      return this.deny(
        401,
        "INVALID_TOKEN",
        "bearer token claims are malformed",
        required,
        [...required],
      );
    }
    if (claims.issuer !== undefined && !this.authorizationServers.includes(claims.issuer)) {
      return this.deny(
        401,
        "ISSUER_MISMATCH",
        "bearer token issuer is not a configured authorization server",
        required,
        [...required],
      );
    }
    if (!audiences.includes(this.resource)) {
      return this.deny(
        401,
        "AUDIENCE_MISMATCH",
        "bearer token audience does not name this resource",
        required,
        [...required],
      );
    }
    const nowMs = this.now();
    if (claims.expiresAtMs <= nowMs) {
      return this.deny(401, "TOKEN_EXPIRED", "bearer token has expired", required, [...required]);
    }
    if (claims.notBeforeMs !== undefined && claims.notBeforeMs > nowMs) {
      return this.deny(
        401,
        "TOKEN_NOT_YET_VALID",
        "bearer token is not yet valid",
        required,
        [...required],
      );
    }
    const missing = required.filter((scope) => !scopes.includes(scope));
    if (missing.length > 0) {
      return this.deny(
        403,
        "INSUFFICIENT_SCOPE",
        `bearer token is missing required scope: ${missing.join(" ")}`,
        required,
        missing,
        { principal, scopes },
      );
    }
    return {
      authorized: true,
      status: 200,
      principal,
      scopes,
      requiredScopes: required,
      missingScopes: [],
      expiresAtMs: claims.expiresAtMs,
    };
  }
}
