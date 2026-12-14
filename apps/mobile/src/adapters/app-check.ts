import { getApp } from "@react-native-firebase/app";
import {
  getLimitedUseToken,
  initializeAppCheck,
  ReactNativeFirebaseAppCheckProvider,
  type AppCheck,
} from "@react-native-firebase/app-check";

const TIMEOUT_MS = 10_000;

function start(): AppCheck | null {
  try {
    // Debug tokens only exist in development builds; store builds never carry one.
    const debug = __DEV__
      ? {
          provider: "debug" as const,
          debugToken:
            process.env.EXPO_PUBLIC_APP_CHECK_DEBUG_TOKEN || undefined,
        }
      : null;
    return initializeAppCheck(getApp(), {
      provider: new ReactNativeFirebaseAppCheckProvider({
        android: debug ?? { provider: "playIntegrity" },
        apple: debug ?? { provider: "appAttest" },
      }),
      isTokenAutoRefreshEnabled: false,
    });
  } catch {
    return null;
  }
}

const appCheck = start();

/**
 * §7: a single-use token that vouches for one report. Null when Google or Apple cannot vouch
 * (an emulator, a modified app, no network): the report still goes, and counts as unattested.
 */
export async function attestationToken(): Promise<string | null> {
  if (!appCheck) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getLimitedUseToken(appCheck).then(({ token }) => token),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
