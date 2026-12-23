# Online saving

RobShape can keep every document online, so any computer you sign in on sees the same library. **It is off unless the app is built with `npm run build:online`.** `npm run dev` and `npm run build` save in the browser only and never contact a server.

## How it behaves when it is on

- Everything is written to the browser first, then sent about two seconds later. With no connection you keep working, and the changes go up when it returns. The chip in the top bar says where things stand.
- Everyone who can sign in shares one library: documents, folders, versions, trash and imported parts.
- One person edits a document at a time. Others open it view-only and can edit once it is free. Your own lock moves to the computer you are at with **Edit here**. A page left alone for 15 minutes, or closed, gives its lock up.
- Nobody's work is overwritten. If a document changed elsewhere while you were offline, your changes are kept as a new document named "... (my changes, Dec 23)".
- Folder backups and `.robshape` files work as before, and backups cover every online document, not only the ones opened in that browser.

## What it costs

Nothing, on Cloudflare's Workers Free plan. It has no overage billing: at a limit, requests fail until the next day (or until something is deleted), and the app keeps the changes in the browser meanwhile. Limits checked on 2026-12-23:

| | Free plan | What RobShape uses |
| --- | --- | --- |
| Storage ([limits](https://developers.cloudflare.com/durable-objects/platform/limits/)) | 5 GB in total | Shown in the chip's menu |
| Requests ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)) | 100,000 a day | About 2 a minute per open page, plus saves |
| Largest app file ([limits](https://developers.cloudflare.com/workers/platform/limits/)) | 25 MiB | 21.9 MiB (the geometry kernel) |
| Sign-in (Zero Trust Free) | 50 people | 2 |

Two things to know:

- **A payment card is asked for** when choosing the Zero Trust Free plan. [Cloudflare's setup page](https://developers.cloudflare.com/cloudflare-one/setup/) says the step is needed but you will not be charged.
- R2, Cloudflare's file storage, is deliberately not used. It needs its own subscription and bills past its free allowance. Storage here is SQLite-backed Durable Objects, which the free plan includes.

Stay on Workers **Free**. The paid plan does bill for use past its allowances.

## Turning it on

1. **Back up first.** On each computer with documents, open RobShape where you use it now, click the backup chip, choose a folder if there isn't one, then **Back up all documents now**. Documents in the trash are not included.
2. In the Cloudflare account that holds robshape.app (Workers Free plan), set up Zero Trust with the **Free** plan and note the team domain (`https://<team>.cloudflareaccess.com`).
3. **Protect the address before anything is on it.** Zero Trust > Access controls > Applications > add a self-hosted application for `robshape.app`, whole site (no path), and allow only the email addresses that should get in. Copy its Audience (AUD) tag.
4. Put it online:
   ```bash
   cd server
   npm install
   npx wrangler login
   npm run deploy        # https://robshape.app
   ```
   The address is set in `server/wrangler.jsonc`. The free `workers.dev` and preview addresses are turned off there, because the sign-in would not cover them.
5. Tell the server which sign-in to trust. These are kept by Cloudflare, not in this public repository. Until they are set the server refuses every request for documents:
   ```bash
   npx wrangler secret put TEAM_DOMAIN    # https://<team>.cloudflareaccess.com
   npx wrangler secret put POLICY_AUD     # the AUD tag
   ```
6. Check the lock: in a private window, `https://robshape.app` must show the Cloudflare sign-in page, not RobShape.
7. Open the address and sign in. On each computer: **Create > Bring in a backup folder** and pick the folder from step 1. Folders, versions and imported parts come along. Running it twice does not make duplicates.

Later updates are `npm run deploy` again. A browser keeps each web address's documents apart, which is why documents made at `localhost` come over through the backup folder. If online saving is switched on at an address that already has documents, the documents page offers **Move online** instead.

To go back, take a folder backup, then open those files in any RobShape.

## Trying it on one computer

```bash
cd server && npm install
echo 'DEV_USER=me@example.com' > .dev.vars     # stands in for signing in; only works on localhost
npm run dev                                    # http://localhost:8787, storage in server/.wrangler
npm test                                       # API tests: sign-in, locks, revisions, files, clean-up
```

## How it is built

| Where | What |
| --- | --- |
| `server/src/worker.ts`, `auth.ts` | Front door: checks the Cloudflare Access token on every call, then passes it on. |
| `server/src/library.ts` | One SQLite database with the library, document contents, versions and locks. The API is listed at the top. |
| `server/src/files.ts` | One store per imported file. Files never change, so each is sent once, in 1 MB parts. |
| `src/model/hooks.ts` | The switch (`ONLINE`), and where the model code tells online saving that something changed. |
| `src/cloud/sync.ts` | What still has to be sent, sending, fetching, conflicts. |
| `src/cloud/editing.ts` | The edit lock, view-only, idle release. |
| `src/cloud/bringIn.ts`, `ui.tsx` | Backup folder import; chip, banners and badges. |

Each document has a revision number. A save names the revision it started from, and the server refuses it if the document has moved on (409), is locked by someone else (423) or was deleted (410).
