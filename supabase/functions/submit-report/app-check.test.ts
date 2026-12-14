import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { appCheckVerifier } from "./app-check.ts";

const PROJECT = "123456789";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }],
});

const token = (
  claims: { iss?: string; aud?: readonly string[]; exp?: string } = {},
) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: "k1" })
    .setSubject("1:123456789:android:abc")
    .setIssuer(
      claims.iss ?? `https://firebaseappcheck.googleapis.com/${PROJECT}`,
    )
    .setAudience([
      ...(claims.aud ?? [`projects/${PROJECT}`, "projects/luz-y-agua"]),
    ])
    .setExpirationTime(claims.exp ?? "1h")
    .sign(privateKey);

function verifier(answer: () => Response | Promise<Response>) {
  const calls: { url: string; body: unknown }[] = [];
  const verify = appCheckVerifier({
    projectNumber: PROJECT,
    accessToken: async () => "google-token",
    keys,
    fetchFn: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return answer();
    },
  });
  return { verify, calls };
}

const consumed = (alreadyConsumed: boolean) => () =>
  Response.json({ alreadyConsumed });

function assertEquals<T>(actual: T, expected: T) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}

Deno.test("a fresh token of our project is attested and consumed", async () => {
  const { verify, calls } = verifier(consumed(false));
  const jwt = await token();
  assertEquals(await verify(jwt), true);
  assertEquals(calls, [
    {
      url: `https://firebaseappcheck.googleapis.com/v1beta/projects/${PROJECT}:verifyAppCheckToken`,
      body: { app_check_token: jwt },
    },
  ]);
});

Deno.test(
  "a replayed token is refused without asking Google again",
  async () => {
    const { verify, calls } = verifier(consumed(false));
    const jwt = await token();
    assertEquals(await verify(jwt), true);
    assertEquals(await verify(jwt), false);
    assertEquals(calls.length, 1);
  },
);

Deno.test("a token another instance consumed is not attested", async () => {
  const { verify } = verifier(consumed(true));
  assertEquals(await verify(await token()), false);
});

for (const [name, claims] of [
  ["another project's audience", { aud: ["projects/999"] }],
  ["another issuer", { iss: "https://example.com/123456789" }],
  ["an expired token", { exp: "-1m" }],
] as const) {
  Deno.test(`${name} is rejected without calling Google`, async () => {
    const { verify, calls } = verifier(consumed(false));
    assertEquals(await verify(await token(claims)), false);
    assertEquals(calls.length, 0);
  });
}

Deno.test("garbage and foreign signatures are not attested", async () => {
  const { verify } = verifier(consumed(false));
  const other = await generateKeyPair("RS256");
  const forged = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: "k1" })
    .setIssuer(`https://firebaseappcheck.googleapis.com/${PROJECT}`)
    .setAudience(`projects/${PROJECT}`)
    .setExpirationTime("1h")
    .sign(other.privateKey);
  assertEquals(await verify("not-a-jwt"), false);
  assertEquals(await verify(forged), false);
});

Deno.test("when Google fails, the report counts as unattested", async () => {
  assertEquals(
    await verifier(() => new Response("", { status: 500 })).verify(
      await token(),
    ),
    false,
  );
  assertEquals(
    await verifier(() => Promise.reject(new TypeError("offline"))).verify(
      await token(),
    ),
    false,
  );
});
