import { config } from "./config.ts";
import type { Service } from "./topics.ts";

export type ReportStatus = "out" | "restored";

/** §7: everything a report carries. No location, no device id: the nonce changes every day. */
export type ReportInput = {
  barrioId: string;
  service: Service;
  status: ReportStatus;
  nonce: string;
};

/** A report as it reaches submit-report: the four fields plus the phone's App Check token, if any. */
export type ReportBody = ReportInput & { attestation: string | null };

const BARRIO_ID = /^[a-z0-9_]{1,80}$/;
const MAX_ATTESTATION_LENGTH = 4096;
const NONCE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Validates a submit-report body and drops unknown fields. A malformed `attestation` only
 * makes the report unattested: the phone may fail to get a token and must still be heard.
 */
export function parseReport(body: unknown): ReportBody | null {
  if (typeof body !== "object" || body === null) return null;
  const { barrioId, service, status, nonce, attestation } = body as Record<
    string,
    unknown
  >;
  if (
    typeof barrioId !== "string" ||
    !BARRIO_ID.test(barrioId) ||
    (service !== "luz" && service !== "agua") ||
    (status !== "out" && status !== "restored") ||
    typeof nonce !== "string" ||
    !NONCE.test(nonce)
  ) {
    return null;
  }
  return {
    barrioId,
    service,
    status,
    nonce,
    attestation:
      typeof attestation === "string" &&
      attestation.length > 0 &&
      attestation.length <= MAX_ATTESTATION_LENGTH
        ? attestation
        : null,
  };
}

/**
 * The address the rate limit uses. Clients can prepend anything to X-Forwarded-For, so only
 * headers set by our proxies count: Cloudflare's, then the gateway's, then the last hop.
 */
export function clientIp(header: (name: string) => string | null): string {
  const forwarded = header("x-forwarded-for")?.split(",").at(-1)?.trim();
  return (
    header("cf-connecting-ip")?.trim() ||
    header("x-real-ip")?.trim() ||
    forwarded ||
    "unknown"
  );
}

const quitoDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: config.notifications.quietHours.timeZone,
});

/** "2026-10-21": the day in Quito. The phone's nonce and the server's salt both change with it. */
export function quitoDay(now: Date): string {
  return quitoDate.format(now);
}
