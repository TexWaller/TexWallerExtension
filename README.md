# TexWaller AI Connector

Estensione MV3 che aiuta TexWaller a completare un flusso OAuth con provider AI esterni.

L'estensione intercetta solo redirect OAuth locali validi, verifica che appartengano a un flusso iniziato da TexWaller e invia l'URL finale alla tab TexWaller originale.

## Funzionamento

1. L'utente avvia il login da TexWaller.
2. TexWaller comunica all'estensione l'URL OAuth tramite `TEXWALLER_CHATGPT_OAUTH_START`.
3. Il provider OAuth si apre in una nuova tab.
4. Dopo il login, il provider redirige verso `localhost` o `127.0.0.1`.
5. L'estensione verifica origine, tab e parametro OAuth `state`.
6. Se il redirect è valido, invia l'URL completo a TexWaller con `TEXWALLER_CHATGPT_OAUTH_COMPLETE`.
7. La tab del redirect viene chiusa e TexWaller torna in primo piano.

L'estensione non scambia token, non salva credenziali e non usa la clipboard. Per l'import da Overleaf vedi la sezione dedicata.

## Sicurezza

L'estensione accetta un redirect solo se:

1. il flusso è stato iniziato da una pagina TexWaller autorizzata;
2. l'URL OAuth proviene da un'origine autorizzata;
3. l'URL OAuth contiene un parametro `state`;
4. il redirect locale contiene lo stesso `state`;
5. il flusso non è scaduto.

I flow in corso sono salvati temporaneamente in `storage.session` quando disponibile, con fallback su `storage.local`. I dati vecchi vengono ignorati dopo `flowTtlMs`.

## Messaggi

TexWaller può rilevare l'estensione con:

```js
window.postMessage({
  source: "texwaller",
  type: "TEXWALLER_CHATGPT_EXTENSION_PING",
});
```

L'estensione risponde con:

```js
{
  source: "texwaller-chatgpt-extension",
  type: "TEXWALLER_CHATGPT_EXTENSION_PONG",
  version: "<extension-version>"
}
```

Prima di aprire il provider OAuth, TexWaller deve inviare:

```js
window.postMessage({
  source: "texwaller",
  type: "TEXWALLER_CHATGPT_OAUTH_START",
  loginUrl,
});
```

Quando il redirect locale è valido, TexWaller riceve:

```js
{
  source: "texwaller-chatgpt-extension",
  type: "TEXWALLER_CHATGPT_OAUTH_COMPLETE",
  redirectUrl: "http://localhost:..."
}
```

## Importa da Overleaf

TexWaller può leggere i progetti Overleaf dell'utente usando la sessione già aperta su `www.overleaf.com` nel browser. L'estensione non legge i cookie: le richieste partono dal background con `credentials: "include"` grazie al permesso host su Overleaf.

Il permesso su `https://www.overleaf.com/*` è in `optional_host_permissions`, quindi l'aggiornamento non disattiva l'estensione in Chrome e il permesso viene chiesto solo al primo import:

1. finché il permesso manca, ogni richiesta Overleaf risponde con `code: "overleaf_permission_missing"`;
2. TexWaller mostra "Consenti accesso a Overleaf" e invia `TEXWALLER_OVERLEAF_REQUEST_PERMISSION`;
3. il background apre `src/overleaf-permission.html` in una piccola finestra popup: il browser mostra la richiesta di permesso solo dopo un click in una pagina dell'estensione;
4. dopo la scelta la finestra si chiude, la tab TexWaller torna in primo piano e l'app riprova da sola.

Il permesso si può revocare in qualsiasi momento dalle impostazioni delle estensioni del browser.

## Traduzioni

Le stringhe delle pagine dell'estensione seguono lo stesso sistema di TexWallerApp (`src/i18n`):

- `src/i18n/locales/en.js` definisce tutte le chiavi, piatte e con il punto (`"overleafPermission.title"`); `it.js` e le altre lingue possono essere parziali;
- `t(key, values)` interpola i segnaposto `{nome}` e ricade sull'inglese, poi sulla chiave;
- nelle pagine HTML gli elementi hanno `data-i18n="<chiave>"` e lo script li riempie con `t()`;
- la lingua è quella scelta in TexWaller, passata come `locale` in `TEXWALLER_OVERLEAF_REQUEST_PERMISSION` (l'estensione non può leggere il localStorage dell'app); se manca o non è supportata si usano le lingue del browser, poi l'inglese.

Per aggiungere una lingua crea `src/i18n/locales/<codice>.js` e registrala in `languageFiles` in `src/i18n/index.js`.

Se l'utente non ha una sessione Overleaf (`code: "overleaf_not_authenticated"`), TexWaller invia `TEXWALLER_OVERLEAF_START_LOGIN`:

1. il background apre `https://www.overleaf.com/login?redir=/project` in una nuova tab e ricorda la coppia tab di login / tab TexWaller in `storage.session`;
2. quando quella tab arriva sulla dashboard (`/project…`, anche dopo un login SSO), la chiude e riporta in primo piano la tab TexWaller;
3. la tab TexWaller riceve `{ source: "texwaller-chatgpt-extension", type: "TEXWALLER_OVERLEAF_LOGIN_COMPLETE" }` e ricarica l'elenco dei progetti.

Le tab di login non completate vengono dimenticate dopo `overleafLoginTtlMs` o quando una delle due tab viene chiusa.

Il PONG contiene `capabilities: ["chatgpt-oauth", "overleaf-import"]`, così l'app sa se l'estensione installata supporta l'import, e `extensionId` (l'id dell'installazione).

Nello stesso profilo possono esserci più installazioni (ad esempio quella dello store e una caricata da `dist/` durante lo sviluppo): ognuna risponde al PING. L'app ne sceglie una e mette il suo id in `targetExtensionId` di ogni richiesta; le altre installazioni la ignorano. Senza questo, la stessa richiesta riceve più risposte e, ad esempio, un `_DOWNLOAD_CHUNK` può tornare "unknown Overleaf download" dall'installazione che non ha scaricato lo zip. Le richieste senza `targetExtensionId` (app precedenti) vengono ancora servite da tutte.

Le richieste passano dal content script con un `requestId`:

```js
window.postMessage({
  source: "texwaller",
  type: "TEXWALLER_OVERLEAF_LIST_PROJECTS", // oppure _DOWNLOAD_START, _DOWNLOAD_CHUNK, _DOWNLOAD_RELEASE, _REQUEST_PERMISSION, _START_LOGIN
  requestId,
  targetExtensionId, // l'extensionId ricevuto nel PONG
  payload, // { projectId } | { transferId, index } | { transferId }
});
```

e la risposta arriva come:

```js
{
  source: "texwaller-chatgpt-extension",
  type: "TEXWALLER_EXTENSION_RESPONSE",
  requestId,
  extensionId,
  ok,
  result,
  error,
  code, // es. "overleaf_not_authenticated", "overleaf_permission_missing", "overleaf_rate_limited"
}
```

- `TEXWALLER_OVERLEAF_LIST_PROJECTS` legge la dashboard `/project` (meta `ol-prefetchedProjectsBlob` e `ol-tags`) e, se la lista è paginata, `POST /api/project`. Restituisce `{ projects: [{ id, name, lastUpdated, accessLevel, archived, trashed, ownerName, tags: [{ id, name, color }] }] }`.
- `TEXWALLER_OVERLEAF_DOWNLOAD_START` scarica `/project/<id>/download/zip` e restituisce `{ transferId, size, chunkCount, fileName }`.
- `TEXWALLER_OVERLEAF_DOWNLOAD_CHUNK` restituisce `{ data (base64), isLast }`. Chrome limita i messaggi a 64MB, quindi lo zip viene passato a pezzi da `overleafChunkBytes`.
- Gli zip restano solo in memoria nel background e scadono dopo `overleafTransferTtlMs`.

## Configurazione

La configurazione principale è in `src/config.js`:

```js
export const CONFIG = Object.freeze({
  appOrigins: ["https://texwaller.com", "https://www.texwaller.com", "https://dev.texwaller.com", "http://localhost:5173"],
  authOrigins: ["https://auth.openai.com"],
  redirectHosts: ["localhost", "127.0.0.1"],
  flowTtlMs: 10 * 60 * 1000,
});
```

`appOrigins` deve contenere origini esatte, senza `/*`.

## Compatibilità

Il codice usa `browser` quando disponibile e `chrome` come fallback, così non è legato a un singolo namespace.

Il repository contiene manifest separati per evitare incompatibilità tra loader desktop:

1. `manifest.json` per Chrome, Edge, Brave, Opera e altri browser Chromium moderni.
2. `manifest.firefox.json` per Firefox 142 o superiore.
3. `manifest.safari.json` per Safari 16.4 o superiore su macOS.

Non usa `chrome.offscreen` né permessi clipboard, quindi il flusso è più semplice e più adatto a una futura distribuzione multi-browser.

Browser desktop previsti:

1. Chrome, Edge, Brave, Opera e altri Chromium moderni.
2. Firefox 142 o superiore.
3. Safari 16.4 o superiore su macOS, come Safari Web Extension dentro un'app macOS (vedi la sezione Safari).

Il manifest Chromium usa `background.service_worker`. I manifest Firefox e Safari usano `background.scripts`, perché Firefox non supporta ancora i background service worker delle estensioni come Chrome e in Safari la pagina di background non persistente è più affidabile.

## Safari

Il codice è lo stesso di Chrome e Firefox; cambiano solo il manifest e il modo in cui l'utente concede l'accesso ai siti.

- Safari non concede i permessi host all'installazione: l'utente sceglie i siti. Per questo `manifest.safari.json` aggiunge un pulsante nella barra degli strumenti (`action`) che apre `src/site-access.html`: un click su "Consenti" chiede l'accesso a tutti i siti di `host_permissions` (TexWaller, `auth.openai.com`, `localhost`). La stessa pagina si apre da sola dopo l'installazione se l'accesso manca. Finché l'accesso non è concesso, TexWaller non riceve il PONG e il redirect OAuth non viene catturato.
- Appena l'accesso viene concesso (`permissions.onAdded`) il content script viene iniettato nelle tab TexWaller già aperte.
- Safari non ha `webNavigation.onCreatedNavigationTarget` né `tab.openerTabId`: il flusso OAuth viene riconosciuto solo tramite `TEXWALLER_CHATGPT_OAUTH_START`, che TexWaller invia sempre.
- L'accesso a Overleaf resta facoltativo e viene chiesto al primo import, come negli altri browser.
- Safari non invia il cookie di sessione di Overleaf alle richieste fatte dal background dell'estensione. Per questo in Safari le richieste a Overleaf partono da una scheda `www.overleaf.com/project` aperta in secondo piano (`scripting.executeScript`), che l'estensione riusa e chiude dopo un minuto di inattività (permesso `alarms`, presente solo nel manifest Safari).

Prova locale senza Xcode (Safari 18 o superiore):

1. Esegui `scripts/package-release.sh`.
2. In Safari apri Impostazioni > Avanzate e attiva "Mostra funzionalità per sviluppatori web".
3. In Impostazioni > Sviluppatore scegli "Aggiungi estensione temporanea…" e seleziona `dist/build/safari`.

App per la distribuzione (richiede Xcode completo):

```bash
scripts/build-safari-app.sh
```

La prima volta lo script crea il progetto Xcode in `safari/` con `safari-web-extension-converter` (bundle id `com.texwaller.ai-connector`, modificabile con `SAFARI_BUNDLE_ID`); le volte successive aggiorna i file dell'estensione dentro il progetto. In Xcode scegli il team in Signing & Capabilities, poi Product > Run per provarla o Product > Archive per inviarla all'App Store.

## Installazione Locale

Per Chrome/Edge/Chromium:

1. Apri la pagina delle estensioni del browser.
2. Abilita la modalità sviluppatore.
3. Seleziona Load unpacked o equivalente.
4. Scegli questa cartella.

Per Firefox:

1. Copia `manifest.firefox.json` come `manifest.json` in una cartella di build temporanea insieme a `src/` e `icons/`.
2. Apri `about:debugging#/runtime/this-firefox`.
3. Seleziona Carica componente aggiuntivo temporaneo.
4. Scegli il `manifest.json` della cartella temporanea.

Per Safari vedi la sezione Safari.

## Packaging Release

Genera i pacchetti puliti per gli store con:

```bash
scripts/package-release.sh
```

Lo script crea:

1. `dist/texwaller-ai-connector-chrome-v<version>.zip` con il manifest Chromium.
2. `dist/texwaller-ai-connector-firefox-v<version>.zip` con `manifest.firefox.json` copiato come `manifest.json`.
3. `dist/build/safari/` con `manifest.safari.json` copiato come `manifest.json` (per Safari non c'è uno zip: vedi la sezione Safari).

Prima dell'invio agli store, verifica che la privacy policy pubblicata descriva gli stessi permessi e domini dichiarati nei manifest.

## Test Manuali

1. Verifica che TexWaller riceva `TEXWALLER_CHATGPT_EXTENSION_PONG` dopo il ping.
2. Avvia il login e verifica che TexWaller invii `TEXWALLER_CHATGPT_OAUTH_START`.
3. Completa OAuth e verifica che TexWaller riceva `TEXWALLER_CHATGPT_OAUTH_COMPLETE` con `code` e `state`.
4. Verifica che la tab locale venga chiusa e che TexWaller torni in primo piano.
