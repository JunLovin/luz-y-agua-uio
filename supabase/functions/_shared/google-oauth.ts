export type ServiceAccount = { client_email: string; private_key: string };

const TOKEN_URL = "https://oauth2.googleapis.com/token";

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const encodeJson = (value: unknown) =>
  base64url(new TextEncoder().encode(JSON.stringify(value)));

const TOKEN_TTL_MS = 50 * 60_000;

/** An OAuth access token for a Google service account, signed here with WebCrypto. */
async function accessToken(
  account: ServiceAccount,
  scope: string,
): Promise<string> {
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${encodeJson({ alg: "RS256", typ: "JWT" })}.${encodeJson({
    iss: account.client_email,
    scope,
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600,
  })}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(unsigned),
    ),
  );
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${base64url(signature)}`,
    }),
  });
  if (!response.ok) throw new Error(`Google OAuth answered ${response.status}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

/**
 * A cached access token for long-lived function instances: renewed before Google's one-hour
 * expiry, and requested again after a failure instead of failing every later call.
 */
export function googleAccessToken(
  account: ServiceAccount,
  scope: string,
): () => Promise<string> {
  let cached: { token: Promise<string>; until: number } | null = null;
  return () => {
    if (!cached || Date.now() > cached.until) {
      const token = accessToken(account, scope);
      const entry = { token, until: Date.now() + TOKEN_TTL_MS };
      cached = entry;
      token.catch(() => {
        if (cached === entry) cached = null;
      });
    }
    return cached.token;
  };
}
