export const CONFIG = Object.freeze({
    // Exact production origins and local development origins allowed to start flows.
    appOrigins: ["https://texwaller.com", "https://www.texwaller.com", "https://dev.texwaller.com", "http://localhost:5173"],

    // Tab URL patterns where the content script must be present.
    appContentScriptMatches: [
        "https://texwaller.com/*",
        "https://www.texwaller.com/*",
        "https://dev.texwaller.com/*",
        "http://localhost/*",
        "https://localhost/*",
        "http://127.0.0.1/*",
        "https://127.0.0.1/*",
    ],

    // Replace or narrow these if your OpenAI OAuth authorize endpoint differs.
    authOrigins: ["https://auth.openai.com"],

    // Only redirects to these local hosts over HTTP are eligible for capture.
    redirectHosts: ["localhost", "127.0.0.1"],

    // Reject stale redirects even if a matching state value appears later.
    flowTtlMs: 10 * 60 * 1000,

    // Overleaf instance used by "Import from Overleaf" with the user's existing session.
    overleafOrigin: "https://www.overleaf.com",

    // Downloaded project zips are handed to the app in chunks of this size (Chrome caps messages at 64MB).
    overleafChunkBytes: 4 * 1024 * 1024,

    // Forget an Overleaf login tab opened by TexWaller if it is still open after this long.
    overleafLoginTtlMs: 15 * 60 * 1000,

    // Drop downloaded zips the app never finished reading.
    overleafTransferTtlMs: 5 * 60 * 1000,
});
