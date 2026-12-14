import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

const API = "https://firebaseappcheck.googleapis.com";
const TIMEOUT_MS = 5_000;
const MAX_SEEN_TOKENS = 5_000;

export type AppCheckOptions = {
  projectNumber: string;
  accessToken: () => Promise<string>;
  keys?: JWTVerifyGetKey;
  fetchFn?: typeof fetch;
};

/**
 * §7: true only for an unexpired App Check token of our Firebase project that nobody used
 * before. The phone asks for a limited-use token, and consuming it here stops a token taken
 * from a genuine phone from vouching for a script. Any failure means "not attested".
 */
export function appCheckVerifier({
  projectNumber,
  accessToken,
  keys = createRemoteJWKSet(new URL(`${API}/v1/jwks`)),
  fetchFn = fetch,
}: AppCheckOptions): (token: string) => Promise<boolean> {
  // A replayed token is refused here without asking Google again, so replays cannot burn
  // the verification quota. Entries leave when the token expires.
  const seen = new Map<string, number>();
  function firstUse(token: string, expiresAtMs: number): boolean {
    const now = Date.now();
    for (const [key, until] of seen) if (until <= now) seen.delete(key);
    if (seen.has(token)) return false;
    if (seen.size >= MAX_SEEN_TOKENS) seen.delete(seen.keys().next().value!);
    seen.set(token, expiresAtMs);
    return true;
  }

  async function consume(token: string, signal: AbortSignal) {
    try {
      const response = await fetchFn(
        `${API}/v1beta/projects/${projectNumber}:verifyAppCheckToken`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${await accessToken()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ app_check_token: token }),
          signal,
        },
      );
      if (!response.ok) {
        console.error("app-check: Google answered", response.status);
        return false;
      }
      const body = (await response.json()) as { alreadyConsumed?: boolean };
      return body.alreadyConsumed !== true;
    } catch (error) {
      console.error(
        "app-check: verification failed:",
        error instanceof Error ? error.name : "unknown",
      );
      return false;
    }
  }

  async function verify(token: string, signal: AbortSignal) {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      typ: "JWT",
      issuer: `${API}/${projectNumber}`,
      audience: `projects/${projectNumber}`,
    }).catch(() => ({ payload: null }));
    if (!payload?.exp || !firstUse(token, payload.exp * 1000)) return false;
    return consume(token, signal);
  }

  return async (token) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        console.error("app-check: Google took longer than", TIMEOUT_MS, "ms");
        controller.abort();
        resolve(false);
      }, TIMEOUT_MS);
    });
    try {
      return await Promise.race([verify(token, controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
