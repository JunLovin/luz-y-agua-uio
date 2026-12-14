import type { Notification } from "@luz-y-agua/shared";
import { accessToken, type ServiceAccount } from "../_shared/google-oauth.ts";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

/** FCM HTTP v1, addressed by topic condition only: we never hold device tokens (PRINCIPIOS.md rule 3). */
export function fcmSender(projectId: string, account: ServiceAccount) {
  let token: Promise<string> | null = null;
  return async (notification: Notification) => {
    token ??= accessToken(account, SCOPE);
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            condition: notification.condition,
            notification: {
              title: notification.title,
              body: notification.body,
            },
            data: notification.data,
            android: { priority: "high" },
          },
        }),
      },
    );
    if (!response.ok) throw new Error(`FCM answered ${response.status}`);
  };
}
