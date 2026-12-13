import { CONFIG } from "./config.js";

const extensionApi = globalThis.browser ?? globalThis.chrome;
const OVERLEAF_PROJECT_ID_PATTERN = /^[a-f0-9]{24}$/;
const LOGIN_STORAGE_KEY = "pendingOverleafLogins";
const loginStorage = extensionApi.storage.session ?? extensionApi.storage.local;
const transfers = new Map();

// Safari does not send Overleaf's session cookie with requests made by the extension's
// background, so there the requests are made from inside an Overleaf tab instead.
const usesPageFetch = extensionApi.runtime.getURL("").startsWith("safari-web-extension:");
const PAGE_TAB_STORAGE_KEY = "overleafPageTabId";
const PAGE_TAB_ALARM = "closeOverleafPageTab";
const PAGE_TAB_IDLE_MINUTES = 1;
const PAGE_TAB_LOAD_TIMEOUT_MS = 30 * 1000;
const PAGE_BODY_CHUNK_BYTES = 2 * 1024 * 1024;
let pageTabPromise = null;

extensionApi.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === PAGE_TAB_ALARM) {
    closeOverleafPageTab();
  }
});

export class OverleafError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function listOverleafProjects() {
  await ensureOverleafPermission();

  const response = await fetchOverleaf("/project");
  const html = await response.text();
  const meta = readMetaTags(html);

  const csrfToken = meta.get("ol-csrfToken") ?? "";
  const prefetched = parseJson(meta.get("ol-prefetchedProjectsBlob"));
  let projects = Array.isArray(prefetched?.projects) ? prefetched.projects : null;

  // The dashboard only prefetches the first page, so ask for the rest through the dashboard API.
  if (!projects || prefetched.totalSize > projects.length) {
    projects = (await fetchAllProjects(csrfToken, prefetched?.totalSize)) ?? projects;
  }

  if (!projects) {
    throw new OverleafError("overleaf_unexpected_response", "Overleaf project list not found");
  }

  const tags = parseJson(meta.get("ol-tags")) ?? (await fetchTags());

  return {
    projects: projects.map((project) => normalizeProject(project, tags ?? [])),
  };
}

export async function startOverleafDownload(projectId) {
  if (typeof projectId !== "string" || !OVERLEAF_PROJECT_ID_PATTERN.test(projectId)) {
    throw new OverleafError("invalid_request", "invalid Overleaf project id");
  }

  await ensureOverleafPermission();
  pruneTransfers();

  const response = await fetchOverleaf(`/project/${projectId}/download/zip`);
  if (response.headers.get("content-type")?.includes("text/html")) {
    throw new OverleafError("overleaf_not_authenticated", "Overleaf returned a page instead of the zip");
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  const transferId = crypto.randomUUID();
  transfers.set(transferId, { bytes, createdAt: Date.now() });

  return {
    transferId,
    size: bytes.byteLength,
    chunkCount: Math.max(1, Math.ceil(bytes.byteLength / CONFIG.overleafChunkBytes)),
    fileName: readFileName(response.headers.get("content-disposition")),
  };
}

export function readOverleafDownloadChunk(transferId, index) {
  const transfer = transfers.get(transferId);
  if (!transfer || !Number.isInteger(index) || index < 0) {
    throw new OverleafError("invalid_request", "unknown Overleaf download");
  }

  const start = index * CONFIG.overleafChunkBytes;
  const chunk = transfer.bytes.subarray(start, start + CONFIG.overleafChunkBytes);
  const isLast = start + chunk.byteLength >= transfer.bytes.byteLength;
  if (isLast) {
    transfers.delete(transferId);
  }

  return { data: encodeBase64(chunk), isLast };
}

export async function requestOverleafPermission(appTabId, locale) {
  if (await hasOverleafPermission()) {
    return { granted: true };
  }

  // Browsers only show the permission prompt after a click inside an extension page,
  // so open a small page whose button asks for it.
  const url = new URL(extensionApi.runtime.getURL("src/overleaf-permission.html"));
  url.searchParams.set("appTabId", String(appTabId));
  // Show the page in the language TexWaller is using, which the extension cannot read itself.
  if (typeof locale === "string" && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?$/i.test(locale)) {
    url.searchParams.set("locale", locale);
  }
  try {
    await extensionApi.windows.create({ url: url.href, type: "popup", width: 440, height: 380 });
  } catch {
    // Not every browser opens popup windows for extensions (Safari on some versions).
    await extensionApi.tabs.create({ url: url.href, active: true });
  }

  return { granted: false };
}

export async function startOverleafLogin(appTabId) {
  const loginUrl = new URL("/login", CONFIG.overleafOrigin);
  loginUrl.searchParams.set("redir", "/project");
  let loginTab;
  try {
    loginTab = await extensionApi.tabs.create({ url: loginUrl.href, openerTabId: appTabId, active: true });
  } catch {
    // Safari does not know openerTabId.
    loginTab = await extensionApi.tabs.create({ url: loginUrl.href, active: true });
  }

  const now = Date.now();
  const logins = (await readFreshLogins(now)).filter((login) => login.appTabId !== appTabId);
  await writeLogins(logins.concat({ loginTabId: loginTab.id, appTabId, createdAt: now }));

  return {};
}

/**
 * Overleaf sends the user to the project dashboard once they are signed in. When that
 * happens in a login tab TexWaller opened, returns the TexWaller tab to go back to.
 */
export async function takeCompletedOverleafLogin(tabId, url) {
  const parsedUrl = parseUrl(url);
  if (parsedUrl?.origin !== CONFIG.overleafOrigin || !parsedUrl.pathname.startsWith("/project")) {
    return null;
  }

  const logins = await readFreshLogins();
  const login = logins.find((item) => item.loginTabId === tabId);
  if (!login) {
    return null;
  }

  await writeLogins(logins.filter((item) => item !== login));
  return login.appTabId;
}

export async function forgetOverleafLoginsForTab(tabId) {
  const logins = await readLogins();
  const nextLogins = logins.filter((login) => login.loginTabId !== tabId && login.appTabId !== tabId);
  if (nextLogins.length !== logins.length) {
    await writeLogins(nextLogins);
  }
}

export function releaseOverleafDownload(transferId) {
  transfers.delete(transferId);
  return {};
}

async function ensureOverleafPermission() {
  // Overleaf access is an optional permission the user grants on first use.
  if (!(await hasOverleafPermission())) {
    throw new OverleafError("overleaf_permission_missing", "the extension cannot access overleaf.com");
  }
}

async function hasOverleafPermission() {
  try {
    return await extensionApi.permissions.contains({ origins: [`${CONFIG.overleafOrigin}/*`] });
  } catch {
    return false;
  }
}

async function fetchOverleaf(path, init = {}) {
  let response;
  let finalUrl;
  try {
    if (usesPageFetch) {
      ({ response, finalUrl } = await fetchOverleafFromPage(path, init));
    } else {
      response = await fetch(`${CONFIG.overleafOrigin}${path}`, {
        credentials: "include",
        ...init,
      });
      finalUrl = parseUrl(response.url);
    }
  } catch (error) {
    throw new OverleafError("overleaf_unreachable", error.message);
  }

  // Overleaf sends signed-out users to /login, or to /register in a few flows.
  const isSignInPage = ["/login", "/register"].some((page) => finalUrl?.pathname.startsWith(page));
  if (response.status === 401 || response.status === 403 || isSignInPage) {
    if (usesPageFetch) {
      // Do not leave a sign-in page open in the background.
      await closeOverleafPageTab();
    }
    throw new OverleafError("overleaf_not_authenticated", "not signed in to Overleaf");
  }

  if (response.status === 429) {
    // Overleaf allows 10 zip downloads per project and 30 dashboard loads per minute.
    throw new OverleafError("overleaf_rate_limited", "Overleaf asked to slow down");
  }

  if (!response.ok) {
    throw new OverleafError("overleaf_request_failed", `Overleaf responded with ${response.status}`);
  }

  return response;
}

async function fetchOverleafFromPage(path, init) {
  const tabId = await getOverleafPageTab();
  schedulePageTabClose();

  const bodyId = crypto.randomUUID();
  const meta = await runInPage(tabId, pageStartFetch, [`${CONFIG.overleafOrigin}${path}`, init, bodyId]);
  if (!meta || meta.error) {
    throw new Error(meta?.error ?? "the Overleaf tab did not answer");
  }

  const bytes = new Uint8Array(meta.size);
  for (let start = 0; start < meta.size; start += PAGE_BODY_CHUNK_BYTES) {
    const chunk = await runInPage(tabId, pageReadBody, [bodyId, start, PAGE_BODY_CHUNK_BYTES]);
    if (typeof chunk !== "string") {
      throw new Error("the Overleaf tab lost the response");
    }
    bytes.set(decodeBase64(chunk), start);
  }
  schedulePageTabClose();

  const headers = {};
  if (meta.contentType) headers["content-type"] = meta.contentType;
  if (meta.contentDisposition) headers["content-disposition"] = meta.contentDisposition;
  // A Response cannot carry a body with these statuses.
  const body = [204, 205, 304].includes(meta.status) ? null : bytes;

  return { response: new Response(body, { status: meta.status, headers }), finalUrl: parseUrl(meta.url) };
}

// Runs inside the Overleaf tab: keep it self-contained.
async function pageStartFetch(url, init, bodyId) {
  try {
    const response = await fetch(url, { credentials: "include", ...init });
    const bytes = new Uint8Array(await response.arrayBuffer());
    (globalThis.__texWallerOverleafBodies ??= {})[bodyId] = bytes;
    return {
      status: response.status,
      url: response.url,
      contentType: response.headers.get("content-type"),
      contentDisposition: response.headers.get("content-disposition"),
      size: bytes.byteLength,
    };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

// Runs inside the Overleaf tab: keep it self-contained.
function pageReadBody(bodyId, start, length) {
  const bodies = globalThis.__texWallerOverleafBodies ?? {};
  const bytes = bodies[bodyId];
  if (!bytes) {
    return null;
  }

  const chunk = bytes.subarray(start, start + length);
  if (start + length >= bytes.byteLength) {
    delete bodies[bodyId];
  }

  let binary = "";
  for (let offset = 0; offset < chunk.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...chunk.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function runInPage(tabId, func, args) {
  const [injection] = await extensionApi.scripting.executeScript({ target: { tabId }, func, args });
  return injection?.result;
}

function getOverleafPageTab() {
  // Requests that start together must share one tab.
  pageTabPromise ??= findOrOpenOverleafPageTab().finally(() => {
    pageTabPromise = null;
  });
  return pageTabPromise;
}

async function findOrOpenOverleafPageTab() {
  const stored = await loginStorage.get(PAGE_TAB_STORAGE_KEY);
  const storedTabId = stored[PAGE_TAB_STORAGE_KEY];
  if (Number.isInteger(storedTabId)) {
    const tab = await getTab(storedTabId);
    if (tab?.status === "complete" && parseUrl(tab.url)?.origin === CONFIG.overleafOrigin) {
      return storedTabId;
    }
    // Closed, or taken elsewhere by the user: leave it alone and open another.
  }

  const tab = await extensionApi.tabs.create({ url: `${CONFIG.overleafOrigin}/project`, active: false });
  await loginStorage.set({ [PAGE_TAB_STORAGE_KEY]: tab.id });

  const deadline = Date.now() + PAGE_TAB_LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const current = await getTab(tab.id);
    if (!current) {
      break;
    }
    if (current.status === "complete" && parseUrl(current.url)?.origin === CONFIG.overleafOrigin) {
      return tab.id;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  await closeOverleafPageTab();
  throw new Error("the Overleaf tab did not load");
}

function schedulePageTabClose() {
  if (extensionApi.alarms) {
    // Creating the alarm again restarts its countdown.
    extensionApi.alarms.create(PAGE_TAB_ALARM, { delayInMinutes: PAGE_TAB_IDLE_MINUTES });
  }
}

async function closeOverleafPageTab() {
  const stored = await loginStorage.get(PAGE_TAB_STORAGE_KEY);
  const tabId = stored[PAGE_TAB_STORAGE_KEY];
  if (!Number.isInteger(tabId)) {
    return;
  }

  await loginStorage.remove(PAGE_TAB_STORAGE_KEY);
  const tab = await getTab(tabId);
  // Only close it while it is still on Overleaf: the user may have reused the tab.
  if (parseUrl(tab?.url)?.origin === CONFIG.overleafOrigin) {
    try {
      await extensionApi.tabs.remove(tabId);
    } catch {
      // Already closed.
    }
  }
}

async function getTab(tabId) {
  try {
    return await extensionApi.tabs.get(tabId);
  } catch {
    return null;
  }
}

function decodeBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function fetchAllProjects(csrfToken, totalSize) {
  try {
    const response = await fetchOverleaf("/api/project", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Csrf-Token": csrfToken,
      },
      body: JSON.stringify({
        filters: {},
        page: { size: Math.max(totalSize ?? 0, 1000) },
        sort: { by: "lastUpdated", order: "desc" },
      }),
    });
    const data = await response.json();
    return Array.isArray(data?.projects) ? data.projects : null;
  } catch {
    // The dashboard already loaded, so the user is signed in: a refusal here (e.g. a
    // CSRF check) should fall back to the prefetched list, not report a sign-out.
    return null;
  }
}

async function fetchTags() {
  try {
    const response = await fetchOverleaf("/tag", { headers: { Accept: "application/json" } });
    const data = await response.json();
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function normalizeProject(project, tags) {
  const id = String(project.id ?? project._id ?? "");
  const owner = project.owner ?? {};

  return {
    id,
    name: String(project.name ?? ""),
    lastUpdated: project.lastUpdated ?? null,
    accessLevel: project.accessLevel ?? null,
    archived: Boolean(project.archived),
    trashed: Boolean(project.trashed),
    ownerName: [owner.firstName, owner.lastName].filter(Boolean).join(" ") || owner.email || null,
    tags: tags
      .filter((tag) => Array.isArray(tag.project_ids) && tag.project_ids.includes(id))
      .map((tag) => ({ id: String(tag._id ?? tag.id), name: String(tag.name ?? ""), color: tag.color ?? null })),
  };
}

function readMetaTags(html) {
  // Service workers have no DOMParser, so read the <meta name content> pairs directly.
  const meta = new Map();
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const name = readAttribute(match[0], "name");
    const content = readAttribute(match[0], "content");
    if (name && content !== null) {
      meta.set(name, decodeHtmlEntities(content));
    }
  }
  return meta;
}

function readAttribute(tag, attribute) {
  const match = tag.match(new RegExp(`\\s${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return match ? (match[1] ?? match[2]) : null;
}

function decodeHtmlEntities(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code) => {
    if (code[0] === "#") {
      const point = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) ? String.fromCodePoint(point) : entity;
    }
    return named[code.toLowerCase()] ?? entity;
  });
}

function readFileName(contentDisposition) {
  if (!contentDisposition) {
    return null;
  }

  const encoded = contentDisposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // Fall back to the plain filename parameter.
    }
  }

  return contentDisposition.match(/filename\s*=\s*"?([^";]+)"?/i)?.[1] ?? null;
}

function encodeBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function readFreshLogins(now = Date.now()) {
  return (await readLogins()).filter((login) => now - login.createdAt <= CONFIG.overleafLoginTtlMs);
}

async function readLogins() {
  const stored = await loginStorage.get(LOGIN_STORAGE_KEY);
  return Array.isArray(stored[LOGIN_STORAGE_KEY]) ? stored[LOGIN_STORAGE_KEY] : [];
}

async function writeLogins(logins) {
  await loginStorage.set({ [LOGIN_STORAGE_KEY]: logins });
}

function pruneTransfers(now = Date.now()) {
  for (const [transferId, transfer] of transfers) {
    if (now - transfer.createdAt > CONFIG.overleafTransferTtlMs) {
      transfers.delete(transferId);
    }
  }
}

function parseJson(value) {
  if (typeof value !== "string") {
    return null;
  }

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
