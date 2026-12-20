import { readFileSync } from "node:fs";

const appJson = JSON.parse(readFileSync(new URL("./app.json", import.meta.url), "utf-8"));
const easJson = JSON.parse(readFileSync(new URL("./eas.json", import.meta.url), "utf-8"));

const errors = [];
if (!appJson?.expo?.slug || appJson.expo.slug !== "investai") {
  errors.push("app.json: expo.slug must be 'investai'");
}
if (!appJson?.expo?.android?.package) {
  errors.push("app.json: expo.android.package is required");
}
if (!easJson?.build?.preview?.android || easJson.build.preview.android.buildType !== "apk") {
  errors.push("eas.json: preview profile must build an APK (buildType: apk)");
}
if (!easJson?.build?.preview?.env?.EXPO_PUBLIC_API_URL) {
  errors.push("eas.json: preview profile must define EXPO_PUBLIC_API_URL");
}

if (errors.length > 0) {
  console.error("Expo config check failed:\n- " + errors.join("\n- "));
  process.exit(1);
}
console.log("Expo config check passed: app.json and eas.json are valid.");
