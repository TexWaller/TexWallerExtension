import { CONFIG } from "./config.js";

const extensionApi = globalThis.browser ?? globalThis.chrome;
const OVERLEAF_PROJECT_ID_PATTERN = /^[a-f0-9]{24}$/;
const LOGIN_STORAGE_KEY = "pendingOverleafLogins";
const loginStorage = extensionApi.storage.session ?? extensionApi.storage.local;
const transfers = new Map();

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
  await extensionApi.windows.create({ url: url.href, type: "popup", width: 440, height: 380 });

  return { granted: false };
}

export async function startOverleafLogin(appTabId) {
  const loginUrl = new URL("/login", CONFIG.overleafOrigin);
  loginUrl.searchParams.set("redir", "/project");
  const loginTab = await extensionApi.tabs.create({ url: loginUrl.href, openerTabId: appTabId, active: true });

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
  try {
    response = await fetch(`${CONFIG.overleafOrigin}${path}`, {
      credentials: "include",
      ...init,
    });
  } catch (error) {
    throw new OverleafError("overleaf_unreachable", error.message);
  }

  const finalUrl = parseUrl(response.url);
  if (response.status === 401 || response.status === 403 || finalUrl?.pathname.startsWith("/login")) {
    throw new OverleafError("overleaf_not_authenticated", "not signed in to Overleaf");
  }

  if (!response.ok) {
    throw new OverleafError("overleaf_request_failed", `Overleaf responded with ${response.status}`);
  }

  return response;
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
  } catch (error) {
    if (error.code === "overleaf_not_authenticated") {
      throw error;
    }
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
