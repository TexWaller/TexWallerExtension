(() => {
  // After the extension is reloaded or updated, the copy injected earlier stays in the
  // page with an invalidated context: replace it instead of skipping this injection.
  const previousInstance = globalThis.__texWallerAiConnectorContent;
  if (previousInstance?.isAlive()) {
    return;
  }
  previousInstance?.dispose();

  const APP_SOURCE = "texwaller";
  const EXTENSION_SOURCE = "texwaller-chatgpt-extension";
  const PING_TYPE = "TEXWALLER_CHATGPT_EXTENSION_PING";
  const PONG_TYPE = "TEXWALLER_CHATGPT_EXTENSION_PONG";
  const OAUTH_START_TYPE = "TEXWALLER_CHATGPT_OAUTH_START";
  const OAUTH_COMPLETE_TYPE = "TEXWALLER_CHATGPT_OAUTH_COMPLETE";
  const RESPONSE_TYPE = "TEXWALLER_EXTENSION_RESPONSE";
  const OVERLEAF_LOGIN_COMPLETE_TYPE = "TEXWALLER_OVERLEAF_LOGIN_COMPLETE";
  const RELAYED_REQUEST_TYPES = new Set([
    "TEXWALLER_OVERLEAF_LIST_PROJECTS",
    "TEXWALLER_OVERLEAF_DOWNLOAD_START",
    "TEXWALLER_OVERLEAF_DOWNLOAD_CHUNK",
    "TEXWALLER_OVERLEAF_DOWNLOAD_RELEASE",
    "TEXWALLER_OVERLEAF_REQUEST_PERMISSION",
    "TEXWALLER_OVERLEAF_START_LOGIN",
  ]);
  const CAPABILITIES = ["chatgpt-oauth", "overleaf-import"];
  const extensionApi = globalThis.browser ?? globalThis.chrome;

  const PRODUCTION_ORIGINS = new Set(["https://texwaller.com", "https://www.texwaller.com", "https://dev.texwaller.com"]);
  const LOCALHOST_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

  globalThis.__texWallerAiConnectorContent = { isAlive: isExtensionContextAlive, dispose };

  window.addEventListener("message", handleWindowMessage);

  function handleWindowMessage(event) {
    if (event.source !== window || !isAllowedOrigin(event.origin)) {
      return;
    }

    // An orphaned copy must stay silent, or its errors would answer before the live copy does.
    if (!isExtensionContextAlive()) {
      dispose();
      return;
    }

    const data = event.data;
    if (!data || typeof data !== "object" || data.source !== APP_SOURCE) {
      return;
    }

    if (data.type === PING_TYPE) {
      window.postMessage(
        {
          source: EXTENSION_SOURCE,
          type: PONG_TYPE,
          version: extensionApi.runtime.getManifest().version,
          capabilities: CAPABILITIES,
          // Several installations (e.g. a store build and an unpacked one) can share a
          // profile; the app picks one and addresses its requests to this id.
          extensionId: extensionApi.runtime.id,
        },
        event.origin,
      );
      return;
    }

    if (RELAYED_REQUEST_TYPES.has(data.type)) {
      if (typeof data.requestId !== "string") {
        return;
      }

      // A request meant for another installation must not be answered here: a second
      // answer for the same requestId (e.g. "unknown download") would reach the app too.
      if (typeof data.targetExtensionId === "string" && data.targetExtensionId !== extensionApi.runtime.id) {
        return;
      }

      relayRequest(data, event.origin);
      return;
    }

    if (data.type === OAUTH_START_TYPE) {
      if (typeof data.loginUrl !== "string") {
        return;
      }

      extensionApi.runtime
        .sendMessage({
          type: OAUTH_START_TYPE,
          source: APP_SOURCE,
          loginUrl: data.loginUrl,
          appOrigin: event.origin,
        })
        .catch(() => {});
    }
  }

  extensionApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === OVERLEAF_LOGIN_COMPLETE_TYPE) {
      window.postMessage({ source: EXTENSION_SOURCE, type: OVERLEAF_LOGIN_COMPLETE_TYPE }, window.location.origin);
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type !== OAUTH_COMPLETE_TYPE || typeof message.redirectUrl !== "string") {
      return false;
    }

    window.postMessage(
      {
        source: EXTENSION_SOURCE,
        type: OAUTH_COMPLETE_TYPE,
        redirectUrl: message.redirectUrl,
      },
      window.location.origin,
    );
    sendResponse({ ok: true });
    return false;
  });

  async function relayRequest(data, origin) {
    let response;
    try {
      response = await extensionApi.runtime.sendMessage({
        type: data.type,
        source: APP_SOURCE,
        payload: data.payload ?? null,
      });
    } catch (error) {
      if (!isExtensionContextAlive()) {
        // The extension was reloaded meanwhile; the freshly injected copy answers instead.
        dispose();
        return;
      }
      response = { ok: false, error: error.message, code: "extension_unavailable" };
    }

    window.postMessage(
      {
        source: EXTENSION_SOURCE,
        type: RESPONSE_TYPE,
        requestId: data.requestId,
        extensionId: extensionApi.runtime.id,
        ok: Boolean(response?.ok),
        result: response?.result ?? null,
        error: response?.error ?? null,
        code: response?.code ?? null,
      },
      origin,
    );
  }

  function isExtensionContextAlive() {
    try {
      return Boolean(extensionApi.runtime?.id);
    } catch {
      return false;
    }
  }

  function dispose() {
    window.removeEventListener("message", handleWindowMessage);
  }

  function isAllowedOrigin(origin) {
    return PRODUCTION_ORIGINS.has(origin) || LOCALHOST_ORIGIN_PATTERN.test(origin);
  }
})();
