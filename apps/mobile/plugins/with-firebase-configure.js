const fs = require("node:fs");
const path = require("node:path");
const { withAppDelegate, withDangerousMod } = require("expo/config-plugins");

// @react-native-firebase/app cannot find its anchor in the scene-based Swift AppDelegate of
// Expo SDK 58 and skips FirebaseApp.configure(); the app-check plugin then adds a second one.
// This plugin owns both calls instead. Drop it once the upstream plugins handle SDK 58.
const APP_CHECK_IMPORT = '#import "RNFBAppCheckModule.h"';

const withConfigure = (config) =>
  withAppDelegate(config, (mod) => {
    let src = mod.modResults.contents;
    if (!src.includes("FirebaseApp.configure()")) {
      const anchor = "let delegate = ReactNativeDelegate()";
      if (!src.includes(anchor))
        throw new Error(
          "with-firebase-configure: AppDelegate anchor not found",
        );
      if (!/^import FirebaseCore$/m.test(src))
        src = src.replace(
          /^import React$/m,
          "import FirebaseCore\nimport React",
        );
      src = src.replace(anchor, `FirebaseApp.configure()\n    ${anchor}`);
    }
    // App Check's provider factory must be registered before Firebase is configured.
    if (!src.includes("RNFBAppCheckModule.sharedInstance()"))
      src = src.replace(
        "FirebaseApp.configure()",
        "RNFBAppCheckModule.sharedInstance()\n    FirebaseApp.configure()",
      );
    mod.modResults.contents = src;
    return mod;
  });

// RNFBAppCheck is an Objective-C pod without a Swift module: Swift sees it through the bridging header.
const withAppCheckHeader = (config) =>
  withDangerousMod(config, [
    "ios",
    (mod) => {
      const { platformProjectRoot, projectName } = mod.modRequest;
      const header = path.join(
        platformProjectRoot,
        projectName,
        `${projectName}-Bridging-Header.h`,
      );
      const src = fs.readFileSync(header, "utf8");
      if (!src.includes(APP_CHECK_IMPORT))
        fs.writeFileSync(header, `${src.trimEnd()}\n${APP_CHECK_IMPORT}\n`);
      return mod;
    },
  ]);

module.exports = (config) => withAppCheckHeader(withConfigure(config));
