# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # http://localhost:7100
npm run build
npm run typecheck
npm test           # pure logic only: due dates, fuel, units, CSV, laps, push rules
docker build -t rayderc/nitrolog:latest .
node scripts/e2e-core.mjs http://localhost:7100      # full API checks; each needs a new database
node scripts/e2e-features.mjs http://localhost:7100
```

Set `DATABASE_PATH` to a scratch file when running locally so you don't touch real data.

## Product rules

- The home screen answers "what's due?" across all vehicles. Everything else is one step away.
- Fuel is optional and stays inside the vehicle page. The owner doesn't track gas, so don't add it to the home screen or make anything depend on it.
- No gamification.
- Parts inventory belongs to one user, even when a part is earmarked for a shared vehicle. Editors can only draw from their own shelf.
- Admins manage accounts and never get access to other people's vehicles.

## Architecture

Next.js App Router, one Docker container, SQLite. All UI is `"use client"` and fetches from `app/api/**/route.ts`. It runs on the public internet through a Cloudflare Tunnel, so treat every route as exposed.

- **Auth**: `proxy.ts` redirects signed-out page requests to `/login`. API routes are excluded from it and check auth through `route()`. Sessions carry `token_version`, and bumping it (`setPassword`) signs out that user's other sessions.
- **API**: every handler except login, logout and setup uses `route()` from `lib/api.ts`, which handles auth, the CSRF origin check, JSON parsing, errors and `{ admin: true }`. Throw `bad()`, `notFound()` or `HttpError` to return an error.
- **Access**: `requireVehicle(userId, vehicleId, need)` in `lib/repo/vehicles.ts` is the only way in to a vehicle's data. No access returns 404; too little access returns 403. Every child record (service, schedule, spec, fuel, reading) finds its vehicle and calls this before reading or writing. Admins get no bypass: admin manages accounts, not vehicles.
- **Client IP**: use `clientIp()`. It prefers `CF-Connecting-IP`. Don't trust the leftmost `X-Forwarded-For`, which clients control.
- **Database**: `lib/db.ts` opens the DB on first use, never on import, because `next build` imports every route in parallel workers. Don't query at module level. Schema changes go in as a new entry in its `MIGRATIONS` array, never by editing `SCHEMA_V1`.
- **Client vs server code**: anything importing `lib/db.ts` is server-only, so pages can't import `lib/repo/*`. Shared shapes live in `lib/types.ts`. `lib/due.ts`, `lib/fuel.ts`, `lib/units.ts`, `lib/lap.ts`, `lib/csv.ts`, `lib/pushLogic.ts` and `lib/templates.ts` are safe on both sides. Tested ones have no path-alias imports so `node --test` can run them directly.
- **Uploads**: `lib/files.ts` decides a file's type from its first bytes, never from its name or the browser's claim. Only images and PDFs are allowed, because SVG and HTML can run script. Stored names are random. Files are private and served through `/api/attachments/[id]/file`, never `public/`. The database cascade can't delete files, so call `storedNamesForVehicles` before deleting vehicles.
- **Links**: anything rendered as an `href` must be limited to `http:` and `https:`, as `link()` in `lib/repo/builds.ts` does, or a `javascript:` URL runs as whoever clicks it.
- **Part suggestions**: `partsHistory()` in `lib/repo/partsHistory.ts` builds the service form's suggestions from `service_items` on vehicles the user can see, plus their own shelf. Prices come from the newest record. It only reads what `listVehicles` already allows.
- **Store links**: `lib/productLink.ts` takes a link to any store. Unknown stores are fetched with `getPublicPage()` in `lib/safeFetch.ts`, which only allows http/https on ports 80/443 and checks every resolved address at connect time so a link can't reach the server's own network; keep all user-supplied fetches going through it. `lib/pageReader.ts` reads schema.org JSON-LD, microdata and Open Graph product data, and treats bot-check pages as blocked. eBay links go through eBay's Browse API (`ebayItem()` in `lib/ebay.ts`), since eBay refuses page reads. AutoZone and O'Reilly links are read from the URL alone (both refuse apps). For Amazon it fetches the one pasted page with an honest `NitroLog/1.0` User-Agent; Amazon serves that the full product page, and `readAmazonPage()` takes the title, buy-box price, brand, manufacturer part number and pack count from it, falling back to the URL words when Amazon doesn't serve it. Never pose as a browser, scrape search results or retry around a block. A price typed beside the link wins over the page's. Redirects are followed by hand and must stay on Amazon. Titles are parsed by `lib/partText.ts`.
- **Saved part links**: `service_items.url` and `inventory_items.url` (migration 6) keep where a part was bought. They're checked by `webLink()` in `lib/api.ts` (http and https only, since they render as hrefs) and shown with `rel="noopener noreferrer"`.
- **Send to NitroLog**: `app/components/SendButtonSetup.tsx` builds a bookmarklet that runs in the person's own browser on the store page and opens `/service/new?part=<json>`. `rowFromSent()` in `ServiceForm.tsx` only fills form fields from it, then clears the address so a reload doesn't add the part twice.
- **Gemini link fallback**: when `partFromLink()` can't get a page's details or price itself, it asks `readLinkWithAi()` (Gemini's URL context tool, so Google's own fetcher opens the page) and merges the answer. `cleanLinkRead()` throws the answer away unless Google reports `URL_RETRIEVAL_STATUS_SUCCESS`, so nothing is guessed from the address. It has its own rate limit in the from-link route.
- **Recalls**: `lib/recalls.ts` asks `api.nhtsa.gov` by year/make/model about weekly from the hourly job (10 vehicles per pass). The first check of a vehicle stores recalls with `notified = 1`, so only recalls that appear later alert, once, to members with `users.recall_alerts`, which defaults to off (migration 8 turned it off for everyone). "Check now" never alerts. The user found recalls annoying: keep `RecallsCard` a collapsed line at the bottom of the vehicle page, never a banner or anything near the top.
- **Friends' cars**: `vehicles.friend_name` (migration 11) is set on a car the user worked on but doesn't own. `dueAcross()` (so push too) and the hourly recall check skip them, the Reports page leaves them out of its totals, and the vehicle page hides the Schedule, Track and Fuel tabs. Any new cross-vehicle total or reminder should skip them too. Transferring one keeps the name; its new owner can switch it to Mine.
- **Price watches**: `lib/priceWatch.ts` re-reads watched links daily with `partFromLink()` (no Gemini), only for users with `users.price_alerts`. `isAlertWorthy()` needs a 5% and $1 drop below both the start price and the last alerted price; one push per user per pass.
- **Upgrade records and the build log**: `syncBuildLog()` in `lib/repo/service.ts` keeps one `build_log` row per Upgrade record (`build_log.service_id`), with optional power before/after. A request without a `build` field leaves it alone, so old clients don't delete entries.
- **Admin**: admins can rename users, transfer or delete any vehicle (`/api/admin/vehicles`) and must choose a destination for each unshared vehicle when deleting a user. They still can't open other people's vehicles; `requireVehicle` has no admin case on purpose.
- **Screenshots and receipts**: `POST /api/parts/from-image` sends one picture (sniffed as JPEG, PNG, WebP or HEIC, 12 MB cap) to Gemini via `lib/gemini.ts` with a JSON schema, and `cleanImageRead()` checks every field before it reaches the form. Pictures aren't stored. The key is `GEMINI_API_KEY` or the `gemini_api_key` setting from the Admin page.
- **eBay prices**: `lib/ebay.ts` calls only `api.ebay.com` with an app token from `EBAY_CLIENT_ID`/`EBAY_CLIENT_SECRET`, caches results for 30 minutes and is rate limited per user. Listing links are kept only if they point at ebay.com. Images aren't shown, since the CSP only allows our own.
- **Push**: `lib/push.ts` only stores endpoints on known browser push services. The server sends requests to stored endpoints, so without that allowlist any user could make it call your home network. `instrumentation.ts` starts the hourly check. `decidePush` in `lib/pushLogic.ts` makes repeat runs safe.

## Derived values

These are worked out when read rather than stored, so editing or deleting a record corrects them without any sync code. Don't add columns that cache them.

- **Current reading**: `currentReading()` is the highest reading across `odometer_readings`, `service_records` and `fuel_logs`. A typo is fixed by editing or deleting its source, which is why a lower manual reading is rejected with an explanation.
- **Last done**: a schedule item's last date and reading are the latest of its `base_*` values and any service record linked through `service_tasks`. `base_*` is the starting point the user gave.
- **Due status**: `computeDue()` in `lib/due.ts`. Either limit passing makes it overdue. "Soon" means the last 10% of the reading interval or the last 30 days.
- **Fuel economy**: `computeEconomy()` in `lib/fuel.ts`, fill-to-fill. Partial fills add to the next full tank.
- **Parts page**: `usedParts()` in `lib/repo/partsHistory.ts` (`GET /api/parts/used`) groups `service_items` by kind, name, part number and brand across the user's vehicles; shelf stock matches either kind since shelf items have none. The **Used before** tab is the default; the old inventory page is `ShelfTab`. Watch price is a checkbox (`WatchButton`), and ticking it turns `price_alerts` on.
- **Backups**: `lib/backupCore.ts` and `lib/updateCore.ts` are copied unchanged into every app (NitroLog, AstroFit, ComicOrbit, SkyBit, Amethyst); fix them in all five. `lib/backup.ts` is NitroLog's config. Nightly copies run from the hourly job. Restore validates, makes a `before-restore` copy, closes the database (`closeDb`), swaps the file, and the next query reopens and migrates. Copy names are stamped to the millisecond; restoring a saved copy works on a temp copy of it.
- **Update notice**: the Dockerfile writes `/app/.build-time`; the Admin page compares it with Docker Hub's `tag_last_pushed` (12 hours of slack). No file means running from source, and the check is off.
- **Sign-ins**: `sign_ins` (schema V9) keeps 50 per user, failed tries too. Sign out everywhere bumps `token_version`.
- **Parts on hand**: `stock_in` minus what `service_items` used, so editing or deleting a record restores stock. Setting on-hand in the parts form adds past use back into `stock_in`.
- **Build invested**: bought wishlist parts plus service records in the `upgrade` category. A part logged in both counts twice, and the Build tab says so.

## Units and time

This is the rule most likely to cause data bugs:

- **Stored**: readings are meters on distance vehicles and hours on hour-metered ones, fuel is liters, money is whole cents, tire pressure is kPa, lap times are milliseconds. Timestamps are ISO-8601 UTC with a `Z`.
- **Displayed**: convert only at display and input time with `lib/units.ts`. Units are per-user. Currency is per-vehicle with no conversion, because people sharing a vehicle must see the same amounts.
- **`meter_type` is fixed at creation**: changing it would change what every stored reading means.
- **Days**: dates like `service_records.date` are bare `YYYY-MM-DD`. Pass `?today=` from `localDay()` on anything that depends on "today", and format with `fmtDate`, which avoids showing the previous day west of UTC.

## Design system

Cyberpunk dark theme in `app/globals.css`, consistent with AstroFit, Amethyst, ComicOrbit and SkyBit: purple/cyan/magenta, grid and scanline backdrop, circuit background. Add new styles to the "NitroLog additions" section at the end. The file still contains unused rules from AstroFit's base, which are safe to remove when working nearby.

Body text uses system fonts. `var(--font-mono)` (JetBrains Mono) is only for labels, badges, stat values and form labels. Branding is text-only.

Mobile breakpoints: 900px (sidebar becomes a drawer, bottom tab bar appears) and 640px (inputs get `font-size: 16px` to prevent iOS zoom, modals become bottom sheets). There is no top bar on phones: the tab bar's More opens the menu. The app draws under the status bar, so anything at the top needs `env(safe-area-inset-top)`.

## PWA

`public/sw.js` is network-first and never caches `/api`. It's only registered in production builds. Bump `CACHE` when changing what it precaches. Icons in `public/icons/` are committed PNGs from `scripts/make-icons.mjs`.

## Docker

- `.dockerignore` must exclude `node_modules`, or Windows binaries overwrite the Linux SQLite build.
- `.gitattributes` forces LF on `*.sh` and `Dockerfile`.
- `docker-entrypoint.sh` starts as root only to chown `/config`, because bind mounts are usually root-owned, then re-runs itself as the `node` user with `setpriv`. Don't add a `USER` line to the Dockerfile, or bind mounts fail with "Permission denied".
- `docker-entrypoint.sh` generates `SESSION_SECRET` into `/config/.session_secret` when it isn't set.
- Publish like the owner's other apps: `docker build -t rayderc/nitrolog:latest .` then `docker push rayderc/nitrolog:latest`. The image is `linux/amd64` only.
