// Safari does not grant the manifest's host permissions when the extension is installed:
// the user allows each website. This page (the toolbar popup, also opened once after the
// installation) asks for all of them with a single click.
import { setLocale, t } from "./i18n/index.js";

const extensionApi = globalThis.browser ?? globalThis.chrome;
const requiredOrigins = extensionApi.runtime.getManifest().host_permissions ?? [];

const allowButton = document.getElementById("allow");
const status = document.getElementById("status");

setLocale(new URLSearchParams(window.location.search).get("locale"));
for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = t(element.dataset.i18n);
}

const hosts = new Set(requiredOrigins.map((pattern) => pattern.replace(/^[a-z*]+:\/\//, "").replace(/\/.*$/, "")));
for (const host of hosts) {
  const item = document.createElement("li");
  item.textContent = host;
  document.getElementById("origins").append(item);
}

allowButton.addEventListener("click", async () => {
  try {
    // Must run directly in the click handler: browsers require a user gesture here.
    await extensionApi.permissions.request({ origins: requiredOrigins });
  } catch {
    // Read the outcome back below.
  }

  // Safari can grant only some of the websites, so read the result back.
  await showState("siteAccess.denied");
});

showState();

async function showState(missingMessageKey = "siteAccess.missing") {
  const granted = await hasSiteAccess();
  allowButton.hidden = granted;
  status.textContent = t(granted ? "siteAccess.granted" : missingMessageKey);
}

async function hasSiteAccess() {
  try {
    return await extensionApi.permissions.contains({ origins: requiredOrigins });
  } catch {
    return false;
  }
}
