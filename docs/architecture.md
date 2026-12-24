# Maintain shared behavior and platform code

Daily Karte has one shared core and separate platform adapters. The Web application is deployed, and the Raycast extension implements Record Activity, Today, and This Week. Wei has tested the native commands and confirmed that account data still loads after the official OAuth migration. Automated adapter tests use substitutes and do not replace live cross-client checks.

## Choose the owning source

| A change affects this behavior. | Its owning source lives here. |
| --- | --- |
| Activity records need different validation, merging, or summaries. | `packages/core/src` owns the shared behavior. |
| A change affects pending writes or account reconciliation. | `packages/core/src` owns that behavior. |
| A change affects the browser interface or Firebase Hosting setup. | `web` owns the browser code. |
| A change affects installation, offline caching, or browser assets. | `web` owns those platform features. |
| A change affects Raycast views, preferences, or Google OAuth prompts. | `raycast/src` owns those platform features. |
| A change configures a particular deployment. | `dist/site-config.js` retains the local public project binding. |

`packages/core/tests` tests the core model and synchronization calculations directly against its built modules. `tests` checks browser integration and the existing validation and account boundaries. The package release gate also installs the actual tarball into an independent JavaScript and TypeScript consumer.

## Add a journal client

Each application owns its operations and data. A client supplies input and presents the result. It does not choose the account, decide which permission is sufficient or construct database paths. A new interface can use the existing journal without copying the server or moving the journal to another database.

For a server-side client, the trusted host verifies the identity and creates one [application](../server/src/application.ts) per request. It injects an implementation of [Journal](../server/src/contracts.ts) and the account policy. The following example illustrates how a read-only host can expose only today's totals. The host must configure the Berlin time zone and provide the verified caller and the revalidation callback.

```ts
const app = createJournalApplication({
  journal,
  tools: ['get_summary'],
  beforeReadResponse: revalidateCaller,
}, { ...verifiedCaller, summaryTodayOnly: true })
const totals = await app.execute('get_summary', {})
```

The application exposes schemas and operation names through `app.operations`. It validates each request even if a caller skips discovery. The host's enabled operations limit what is available. The caller's scopes and policy still apply to every invocation. The host checks the account again after a review and before returning protected data. The [MCP adapter](../server/src/mcp.ts) formats descriptions, challenges and results. The HTTP handler owns request limits and identity verification.

The recording host shares its draft manager across requests and enables recording only for a linked owner with the review policy. A preview never writes a record. The client presents the exact fields for confirmation. Submission rechecks the draft, and the storage adapter commits the append and receipt together. A retried submission returns the same receipt. A monthly decision applies only to its approved period. A new transport must preserve these restrictions.

The [in-memory and Firestore adapters](../server/src/store/index.ts) implement the same contract. The [application tests](../server/test/application.test.ts) compare direct calls with MCP, including revoked access. The dependency check prevents these journal use cases from importing a transport, database or login implementation. No new public API is required.

## Verify a recording across clients

The package exports `parseDurationInput` for text fields and `prepareEntry` for all three clients. The browser passes 60 seconds of clock tolerance. The extension and the journal use zero. Each adapter chooses its recording mode. A form edit preserves the original record identity. The chat service uses `planActivity` in append mode and checks saved receipts before retrying. It never lets a request select the merge mode. The service and direct clients still write through their own storage adapters.

The [browser planner](../web/recording.js) reads an account snapshot and returns a proposed change. The view applies that change only after validation. The planner retains historical names and creation times during edits. The [Raycast form adapter](../raycast/src/lib/forms.ts) binds its candidate to the original account and project. A retry of the same input retains its ID and the original write attempt. Both adapters delegate activity creation to the published package. The browser uses its local snapshot for merging. Raycast checks storage versions when committing a merge.

The hosted journal uses the same activity model, but its owner policy permits appends only. An assistant cannot implicitly replace a nearby record. An overlapping timed entry on the same card and ending day requires a correction. The host chooses the policy before a client submits input.

To test after installing each consumer's locked dependencies, run the following commands with Node.js 24.2 or newer.

```sh
npm ci --ignore-scripts
npm --prefix web ci --ignore-scripts
npm --prefix raycast ci --ignore-scripts
npm --prefix server ci --ignore-scripts
npm run build:web
npm run check:clients
```

The check compares fields and day totals for a timed activity and an event with no duration on a Berlin clock-change day. It exercises the journal preview, repeat submission and overlap protection against an in-memory store. It calls the Raycast form and presentation functions directly. It does not sign in, send a request to Firestore or launch a native application.

## Build the Web application

```sh
npm --prefix web ci --ignore-scripts
npm run build:web
npm run check:web:release
```

The release build copies the exact npm package installed under `web/node_modules` and the Web platform sources into `dist`. The independent Web lockfile records the registry URL and package integrity. `dist/core-release.json` records the source and version used in the build. The release check compares the output against that installed dependency.

The build does not read or overwrite an existing `dist/site-config.js`. On a fresh build with no configuration, it creates an unconfigured file from `web/site-config.example.js`. The build does not delete unrelated output files.

Maintainers edit `web` and `packages/core/src`. They do not edit generated application files in `dist`. The local project binding is the explicit exception. `npm start` and `npm test` build the Web output first. A direct Python preview serves the existing output, so maintainers must build first after changing source files.

When developing an unpublished core change, maintainers use `npm run build:web:local`. The test command uses this local build so it can exercise new core behavior before npm publication. Before deployment, maintainers run `npm run build:web` again to restore the pinned npm release and then run `npm run check:web:release`.

The shared module copies in `dist` are deployment artifacts. They do not have a separate implementation or maintenance history. The Web application uses local files so that its static hosting and offline shell do not depend on an npm CDN.

The current Web source enables the core's optional remembered-account startup. The core restores a validated local account cache before the browser connects Firebase. It distinguishes that local identity from authenticated cloud access, preserves local edits through session restoration, and keeps each outbox tied to its account. The browser displays sign-in recovery without hiding the workspace. The shared package has included this behavior since version 0.1.1.

## Develop the Raycast extension

The extension declares an exact dependency on the public `daily-karte` package. Its independent `package-lock.json` resolves that dependency from npm. Its shared activity types also come from the package. The extension must use the package's public exports rather than importing repository internals or creating another core copy.

```sh
npm --prefix raycast ci --ignore-scripts
npm --prefix raycast run check
```

These commands install dependencies and type-check the extension. Its native commands call the shared package for validation, merging, and summaries. Raycast-specific REST code maps Firestore documents and saves merges with atomic commits. New entries require a previously unused ID, and deletions use the exact updateTime read from each original record. Conflicts trigger a fresh query before retrying. Newly inserted activities that arrive after the query can remain separate, but the commit does not overwrite modified merge neighbors. These checks do not establish live sign-in or native interaction behavior.

`record-activity.tsx` owns the searchable activity gallery, which uses Raycast's native Grid component. `today.tsx` owns the Timeline and By Activity views. Its native dropdown persists the selected view and defaults to Timeline. `this-week.tsx` loads the current week and displays its calendar in a standalone Detail view without a list or metadata panel. `entry-item.tsx` supplies timeline details and the edit action. The native forms in `card-form.tsx` and `entry-form.tsx` call the same shared validators and record rules as the Web client. Presentation helpers add view-specific formatting to the shared summaries. They do not implement another aggregation or merge model.

The weekly calendar uses the package's `summarizeWeek` and `weekBlockLayout` exports. Its SVG renderer draws the returned geometry at a compact height so that a full week remains visible. A weekly REST query includes up to 24 hours after the week's end, covering the maximum duration of a record that can overlap Sunday. Shared summary rules count totals by ending date while clipping visual blocks to the week. Calendar images are generated in memory, and the extension does not persist activity data or rendered account images.

Editors fetch the current record and its updateTime before opening a form. Updates require that version, so a stale editor cannot overwrite a later change from another client. Card saves write only the card document. Record edits retain their identity, creation time, and historical activity details. Moving an entry to another date queries the target day and applies the shared neighbor merge rule there.

An unchanged recording form retains its exact attempted result across client instances. After an ambiguous response, the adapter confirms that result before recomputing a merge. This state remains in memory and resets when the form changes. Google OAuth uses Raycast's official service and authenticated command wrapper, while the platform adapter continues to exchange the authorized Google assertion for a Firebase session.

## Change the core version deliberately

The Web build, Raycast and the journal service pin `daily-karte@0.1.2`. A separate local Web build supports unpublished core development.

After a core behavior change, maintainers must complete the release and client update together.

- They change the owning core source and its tests.
- They select a new package version and update all three consumer manifests to match it.
- They build the Web output and run the repository and package checks.
- They publish the new core version using the release guide.
- They reinstall each consumer's dependencies and commit the updated registry lockfiles before distribution.

The version check detects mismatched client manifests. It cannot make an older, already installed client update automatically. Each distributed client keeps the behavior of its installed package version until it is upgraded. An unpublished local core change is not yet shared with that client.

## Verify the boundaries

```sh
npm run lint
npm run check:generated
npm test
npm run check:package
```

The generated-file check compares both core and Web output with their owners. The dependency check rejects platform imports in the core and repository-internal core imports in Raycast. It also compares the core version with Raycast's declared dependency. CI runs these checks before validating the package consumer.

`docs/npm-release.md` documents publication. The build and dependency checks do not deploy the Web application, publish npm versions, or submit the Raycast extension.

## Keep the license scopes separate

The Web application and shared npm core retain PolyForm Noncommercial 1.0.0. The Raycast platform code uses MIT under `raycast/LICENSE`. The extension's dependency keeps the core's original license and notices, recorded in `raycast/THIRD_PARTY_NOTICES.md`. Changing an extension license declaration does not change the npm package's license.

The official Raycast application identifiers are maintained in `raycast/src/service.ts`. The extension does not request them as user preferences. `raycast/DEVELOPMENT.md` describes the one-time maintainer setup. This platform configuration does not belong to the shared npm core.
