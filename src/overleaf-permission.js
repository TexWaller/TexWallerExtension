import { CONFIG } from "./config.js";
import { setLocale, t } from "./i18n/index.js";

const extensionApi = globalThis.browser ?? globalThis.chrome;

const searchParams = new URLSearchParams(window.location.search);
const appTabId = Number(searchParams.get("appTabId"));
setLocale(searchParams.get("locale"));
for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = t(element.dataset.i18n);
}

document.getElementById("allow").addEventListener("click", async () => {
  let granted = false;
  try {
    // Must run directly in the click handler: browsers require a user gesture here.
    granted = await extensionApi.permissions.request({ origins: [`${CONFIG.overleafOrigin}/*`] });
  } catch {
    granted = false;
  }

  if (!granted) {
    document.getElementById("status").textContent = t("overleafPermission.denied");
    return;
  }

  await returnToApp();
});

document.getElementById("cancel").addEventListener("click", () => {
  returnToApp();
});

async function returnToApp() {
  // TexWaller retries when its tab gets focus again.
  try {
    if (Number.isInteger(appTabId)) {
      const tab = await extensionApi.tabs.update(appTabId, { active: true });
      if (tab?.windowId !== undefined) {
        await extensionApi.windows.update(tab.windowId, { focused: true });
      }
    }
  } catch {
    // The TexWaller tab may have been closed meanwhile.
  }

  window.close();
}
