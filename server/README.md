# Daily Karte MCP pilot

The [owner journal](#use-the-owner-journal) supports one configured Google account. The [ChatGPT sample](#connect-chatgpt-to-one-sample-card) serves one synthetic card. The local demo uses a disposable journal and terminal approvals. No tool exposes individual history entries. [Issue #12](https://github.com/ViGeng/daily-karte/issues/12) tracks the design and rollout.

The demo binds only to the loopback interface and uses disposable data. It has no login, so any process on the computer that can reach the demo can access its sample journal. Never send it personal records or expose it through a tunnel. The default entry point in `src/main.ts` exits before opening a socket. A [separate staging program](#isolated-staging-modes) serves only read-only samples.

## Use the journal from another client

An authenticated host can create a [journal application](../docs/architecture.md#add-a-journal-client) without starting HTTP or installing a new endpoint. The [adapter tests](test/application.test.ts) exercise the same operations directly and through an in-memory MCP connection. They use synthetic accounts and a fixed clock.

## Run the local checks

Use Node.js 24.2 or newer and npm. Run these commands from the repository root.

```sh
npm --prefix server ci --ignore-scripts
npm --prefix server run verify
npm --prefix server run timing
npm --prefix server run memory
```

The verification command runs the type checker, ESLint and the tests. The client tests create short-lived loopback servers and shut them down. The timing command reports local process readiness, connection time and six card lookups. Its measurements include the client and use an in-memory journal.

The [memory probe](OPERATIONS.md#measure-process-memory) measures the server in a separate process. The Firestore tests skip when no local emulator address is set. Use a disposable emulator with the project ID `demo-daily-karte`. The [Firebase setup guide](https://firebase.google.com/docs/emulator-suite/connect_firestore) describes the runtime requirements. With a compatible Firebase CLI and Java runtime, this command starts and stops the emulator for one test run.

```sh
firebase emulators:exec --only firestore --project demo-daily-karte 'npm --prefix server run verify'
```

For an existing disposable emulator, set `FIRESTORE_EMULATOR_HOST` to its loopback host and port without a URL scheme. The tests reject remote hosts and never substitute a production project. The emulator tests use a server SDK. They exercise transactions and account separation in application code. They do not establish production IAM or client Security Rules.

For interactive testing, run `npm --prefix server run review` in a terminal and connect a local Streamable HTTP client to `http://127.0.0.1:8787/mcp`. The terminal must be under the operator's control. The command refuses redirected input and output. Stop it with Control-C. The journal disappears on shutdown. The separate `npm --prefix server run demo` command has no approver and always returns `APPROVAL_REQUIRED` for sensitive actions.

## Run the linked account pilot

The [two-account test](test/linked.test.ts) connects the MCP SDK to a read-only journal and runs a separate owner API. Both listeners use random ports on `127.0.0.1`. The test closes them and removes its own documents on completion. It requires the Firestore emulator at `127.0.0.1:PORT` and the fixed project `demo-daily-karte`. The focused command fails if the emulator is absent.

```sh
firebase emulators:exec --only firestore --project demo-daily-karte 'npm --prefix server run test:linked'
```

With that emulator already running and `FIRESTORE_EMULATOR_HOST` set, run `npm --prefix server run test:linked` directly. The [entry point](src/linked.ts) requires explicit local verifiers. It never falls back to a hosted database or remote signing endpoint. The Docker build excludes the loopback pilot and test issuer. The hosted service reuses the owner API.

1. The [local issuer](test/local-issuer.ts) simulates OAuth discovery and authorization in memory. The SDK completes an authorization code exchange with S256 PKCE for card access. It then requests both summary scopes in a fresh exchange. The resource verifies short-lived ES256 signatures. The test never opens a real identity provider.
2. The trusted test host links each verified issuer, subject and client ID to one synthetic journal. The server stores the binding under `mcpAccountLinks` and checks it on every request. The host can revoke a binding. Repeating setup cannot overwrite an existing owner or reactivate a revoked link. No MCP tool or owner route manages these links.
3. The linked client can call `list_cards` and request today's `get_summary` with the appropriate scopes. The Berlin date determines today. Older and future dates return `DENIED` before the daily query. This prevents a caller from assembling a month through repeated daily requests. The client cannot record or merge activities.
4. A call to `get_period_summary` with `reports:read` holds the original request open. The server fixes the calendar range and creates one pending review per account in `mcpReportReviews`. A second simultaneous request for that account cannot replace the original. Other accounts can proceed independently.
5. Approval releases only the original request. The server rechecks the OAuth grant and binding before querying and again before returning the result. Unlinking while a report is being computed prevents delivery. Denial, disconnection and expiry release no report. A later request for the same dates needs a new review.

### Owner approval API

The owner listener authenticates each request separately using the host's `verifyIdToken(value, true)` interface. The linked test supplies simulated owner sessions. The identity test uses the [Firebase Admin verifier](https://firebase.google.com/docs/auth/admin/verify-id-tokens) with revocation checks against the Auth emulator. The listener checks the project and subject and rejects anonymous sign-ins. An assistant's MCP grant cannot approve its own request. The loopback listener has no confirmation page. The hosted service adds its own [review page](#use-the-owner-journal).

| Request | Contract |
| --- | --- |
| `GET /review/pending` | The response contains a `pending` array with zero or one review for the authenticated owner. |
| `POST /review/decision` | The caller sends only the pending UUID as `id` and either `allow` or `deny` as `decision`. The body must be JSON and at most 1 KiB. |

In this local pilot each review identifies the client and the requested week or month. The inclusive `from` and `through` dates use Berlin time. The `expiresAt` field uses Unix milliseconds. The server returns no journal contents or owner ID. The default lifetime is 60 seconds. A caller with a shorter timeout can disconnect first. The server removes the matching record on completion. If a process stops unexpectedly, an expired record cannot authorize a query or block the next prompt.

An accepted decision returns HTTP 204. That response acknowledges the decision only. A stale, repeated or foreign ID returns 409. Invalid owner sessions return 401 and foreign browser origins return 403. The owner API rejects extra fields such as `uid` and never accepts a replacement date range. The local MCP listener exposes neither route.

## Verify Firebase login and OAuth

Use a disposable project and bind both emulators to `127.0.0.1`. The [identity pilot](src/identity.ts) fails closed if either host is absent or points elsewhere. The focused command requires both emulators.

```sh
firebase emulators:exec --only auth,firestore --project demo-daily-karte 'npm --prefix server run test:identity'
```

The test client maps fixed example HTTPS origins to loopback listeners. It discovers the OAuth endpoints over HTTP, follows the browser redirects and exchanges a one-time code with S256 PKCE. The resource server retrieves the signing key from the local issuer. Firebase Admin checks the simulated Google session and revocation status for each owner action. The service derives the account binding only after explicit consent. Two clients verify card isolation, today's totals and one-time report approval. The test removes its own accounts and records.

## Use the owner journal

The [journal service](src/hosted.ts) has its own Cloud Run origin and a single configured Firebase UID. The [deployment checks](OPERATIONS.md#owner-journal-deployment-checks) verified the deployed image and public authorization metadata. The [hosted tests](test/hosted.test.ts) exercise simulated accounts on loopback. A live client must still display the confirmation and renew its own connection.

If you connected before the chat preview update, reconnect once to obtain a renewable grant. Refresh the tools in the plugin settings. The old recording schema cannot save an activity on the updated service.

1. Add the journal as a separate custom MCP server in your personal ChatGPT workspace. Enter the journal origin followed by `/mcp`. Choose OAuth with ChatGPT's client ID metadata document (CIMD). Check the requested scopes before granting access.
2. Choose the Google account linked to the journal. The server requires a verified email, the configured UID and a Google sign-in within five minutes.
3. In Dot or ChatGPT, choose **Allow read-only tools** or **Always ask** to keep write confirmations enabled. A client configured to approve writes automatically can save without asking. Daily Karte verifies that the submission matches the preview. It has no independent proof that you clicked Allow.

| Tool | Required scope | What the journal allows |
| --- | --- | --- |
| `list_cards` | `cards:read` | The client can retrieve card IDs, names and default durations. |
| `get_summary` | `summary:read` | The client can read today's count and total minutes in Berlin. An empty object selects today. The service rejects any other date. |
| `get_period_summary` | `reports:read` | The client can read the current Berlin calendar week without a separate owner decision. The service rejects earlier and later weeks. Each calendar month requires a fresh decision on the exact date range. |
| `preview_activity` | `activities:write` | The client can preview one activity ending today in Berlin. This read-only tool creates no journal entry. |
| `record_activity` | `activities:write` | The client can submit the unchanged preview to append one entry. Disabling recording removes both activity tools and their shared scope. |

### Record an activity in chat

Ask ChatGPT to preview an activity, for example “I just read for 25 minutes.” The assistant resolves the card with `list_cards` and sends a unique operation ID and the activity details to `preview_activity`. Check the card name, Berlin end time and duration in the chat. The preview also shows the full note in the conversation. Reject the save if anything is wrong and request a corrected preview. Recording does not use the monthly review page.

The client passes the complete `preview` object unchanged to `record_activity`, including the preview ID and time offset. The latest draft for an account lasts up to three minutes in memory. Replacement, a restart or crossing midnight in Berlin requires another preview. The journal checks the active account link and recomputes the entry before committing it. It rejects changes to the draft, merges, edits and deletes.

The server stores back-to-back activities as separate entries and leaves any gap unrecorded. It checks for overlapping intervals on the same card during preview and again inside the commit transaction. These checks cover the Berlin ending day. An `ACTIVITY_OVERLAP` response means the user should check the times before retrying. The client must never adjust times automatically. An identical retry with the original operation ID can still recover the saved receipt.

Only a `saved` result confirms a committed entry. If the outcome is uncertain, repeat the original preview request with the same operation ID and arguments. An existing receipt returns the saved result without adding another entry. A different operation ID represents a new activity.

### Approve a monthly report

**Open `/review` on the journal origin first** and sign in with the same Google account. Keep the page open while you ask ChatGPT for one calendar month. The [review page](src/access/review-page.ts) checks for a request every three seconds for about 90 seconds. Select **Check for a new request** to resume. Check the client, account and inclusive dates. Choose **Allow once** or **Deny** within 55 seconds of the request.

The page signs in independently and sends only the pending ID and decision to `/review/decision`. The MCP client cannot approve a month. Only one monthly request per account can await review. Expiry, disconnection during review or a restart discards the pending request. A later request for the same month needs a new review. The separate owner session still requires a recent Google sign-in even if OAuth access renews.

### Renew or revoke journal access

An access token lasts up to five minutes. A compatible client can renew access for up to **30 days from the original Google sign-in**. Each renewal rotates the refresh token without extending that deadline. Reconnect if the client does not refresh automatically or the grant expires. Firestore retains issued grants across instance restarts. An unfinished sign-in may need to start again.

Disconnect the app to stop using this connection. The [journal issuer](src/access/authorization.ts) supports authenticated revocation. An authorized operator can also disable the account link. See the [deployment guide](OPERATIONS.md#renewal-and-revocation) for server-side checks.

## Connect ChatGPT to one sample card

The [ChatGPT sample](src/chatgpt.ts) uses the [published ChatGPT client metadata](https://chatgpt.com/oauth/client.json) and [OAuth callback contract](https://developers.openai.com/plugins/build/auth). It pins the client ID, its public verification endpoint and the callback. It never follows client-supplied metadata URLs.

The server requires both a signed client assertion and [Proof Key for Code Exchange (PKCE)](https://www.rfc-editor.org/rfc/rfc7636.html). The assertion authenticates ChatGPT. PKCE ties the authorization code to the client that started this sign-in. The client sends the SHA-256 digest of a random value at the start and presents the original value when redeeming the code. Someone who obtains only the code cannot redeem it. This check is automatic and does not grant permission to read a journal.

1. The operator deploys the separate [sample service](OPERATIONS.md#deploy-the-chatgpt-sample) and adds only its canonical hostname to Firebase Authentication's authorized domains.
2. The user adds a custom MCP server in their personal ChatGPT workspace. They choose OAuth and enter the service's HTTPS origin followed by `/mcp`.
3. In the [verified web configuration](OPERATIONS.md#chatgpt-sample-verification), ChatGPT automatically selected the client ID metadata document (CIMD) and `cards:read`. The optional OpenID Connect setting for email identification was off. The user chooses a Google account and confirms sample access on the service page.
4. The user asks ChatGPT to list sample cards. The only tool is `list_cards`. It returns **Sample reading** with a default duration of **25 minutes**. There is no history, approval or write endpoint in this service.

The sign-in must come from Google within five minutes and have a verified email. Firebase Admin verifies the signed identity without an administrative account lookup. The sample has no database permissions and does not check for a later account suspension. The authorization expires after five minutes, and a process restart invalidates it sooner. The service issues no refresh grant. The OAuth provider keeps its sessions and signing material in memory. Users may need to reconnect after an idle period. This test grants no access to real journals. A persistent service would need shared authorization state, key rotation and revocation checks.

## Try one capture

Suppose a user says “I just read for 25 minutes.” The assistant interprets the input. The server receives structured fields and never needs the audio or a receipt image. The sampled card ID below belongs to the built-in demo. A real client must resolve the owner's actual card first.

1. The client calls `list_cards` with `{}` and finds the Reading card.
2. The client calls `record_activity` with the following arguments.

```json
{
  "operationId": "demo-read-001",
  "cardId": "reading",
  "durationMinutes": 25
}
```

3. The server returns an entry ID and a merge flag. Repeating the same request returns the same receipt. Changing the duration with the same operation ID produces `CONFLICT`.
4. The client calls `get_summary` with the activity's local ending date, for example `{"date":"2026-12-21"}`. A fresh demo with this single record on that date returns `{"count":1,"totalMinutes":25}`.
5. The client calls `get_period_summary` with `{"period":"week"}`. The terminal shows the account, client and exact calendar range before any daily query starts. Type the command shown in the prompt, such as `allow 1`, within 30 seconds. The client receives seven daily totals and a weekly total.
6. The client repeats the same query. Type `deny 2` at the second prompt. The request returns `DENIED` without reading the journal. An incorrect number, concurrent prompt, timeout or closed connection also prevents approval.

A user can legitimately repeat the same activity. Assign a new operation ID for each distinct capture. Keep the ID and arguments stable across transport retries. The server cannot deduplicate a second request with a new ID by guessing the user's intent.

## Architecture and ownership

```mermaid
flowchart TB
  Client[Compatible assistant] --> HTTP[Streamable HTTP]
  HTTP --> Identity[Verified account binding]
  Identity --> Tools[Enabled MCP tools]
  Tools --> Policy[Scope and consent decision]
  Policy --> Actions[Journal operations]
  Actions --> Core[Published Daily Karte core]
  Actions --> Store[Account-scoped journal]
  Store --> Memory[Synthetic in-memory journal]
  Store --> Emulator[Firestore emulator]
  Store --> Journal[Owner Firestore journal]
  Host[Trusted approval host] --> Policy
```

The standalone demo injects a fixed synthetic identity. The linked pilot tests two OAuth identities and separate owner decisions through the emulator. The owner journal shares the sample’s sign-in code. It adds renewable access, chat previews and independent monthly approval.

| File | Ownership |
| --- | --- |
| `src/contracts.ts` | This module defines the data exchanged by the adapters. |
| `src/http.ts` and `src/mcp.ts` | The transport checks the configured host and origin and builds a fresh MCP context for each caller. |
| `src/staging.ts` | The staging entry point limits both test modes to three read-only tools and synthetic data. |
| `src/chatgpt.ts` and `src/access/signin.ts` | The separate ChatGPT sample pairs Google sign-in with one synthetic card. |
| `src/hosted.ts` and `src/access/review-page.ts` | The journal entry point restricts access to the configured owner and serves the monthly review UI. |
| `src/policy/drafts.ts` and `src/policy/captures.ts` | The hosted service keeps chat drafts and pending monthly decisions in memory. |
| `src/access/grants.ts` and `src/policy/quota.ts` | Firestore stores renewable grant records and per-minute quota receipts. |
| `src/identity.ts` and `src/access/authorization.ts` | The local pilot exercises the same OAuth issuer with two emulated identities. |
| `src/linked.ts` and `src/owner.ts` | The local pilot separates the MCP listener from the owner approval listener. |
| `src/policy/reports.ts` | Local Firestore transactions bind each report decision to the exact pending request and enforce one-time use. |
| `src/access/` | The identity adapter checks a resource-specific grant and looks up a trusted account link on every request. |
| `src/policy/` and `src/review.ts` | Policy checks apply before access. Only the local demo accepts decisions through the terminal. |
| `src/application.ts` and `src/domain/` | The operations validate inputs and call the published core for snapshots, date grouping, merging and totals. |
| `src/store/` | Each journal reads only the verified account and stores operation receipts separately from entries. |

The journal operations have no dependency on microphone APIs, prompt templates or a particular model. Another client can call the same application boundary after identity verification. Keep application-specific rules here until a second application demonstrates which transport and policy code is worth extracting.

## Tool and approval contract

The table describes the local demo. The [owner journal](#use-the-owner-journal) has stricter write rules and a separate calendar policy.

| Tool | Required scope | Effect and result |
| --- | --- | --- |
| `list_cards` | `cards:read` | The service returns card IDs, names and default minutes. |
| `record_activity` | `activities:write` | The service returns only the saved ID and whether it merged records. |
| `get_summary` | `summary:read` | The service returns one day's count and total estimated minutes. Linked accounts can request only today. |
| `get_period_summary` | `reports:read` | The service returns a weekly or monthly total and one row per day. Each report requires a separate approval by default. |

A merge additionally requires `activities:merge` and an exact approval. A daily grant alone cannot authorize a report. If the owner restricts daily totals, the same restriction also applies to reports. Missing scopes always block access. A client approval label alone cannot establish consent for the service.

The MCP transport has no approval endpoint or approval tool. The reviewer resolves only the pending call. Neither a note nor a tool argument can authorize access. For a merge, the first transaction computes a preview and exits without writing. The terminal shows how many records will be replaced and the resulting duration. It omits note text. After approval, a new transaction uses the original end time and checks the card and affected records against the preview. If they changed, the service returns `CONFLICT`. A successful retry with the same operation ID returns the saved receipt.

The local HTTP boundary accepts JSON POSTs at `/mcp`, rejects bodies larger than 32 KiB and exposes an empty `GET /health` response. Private requests cannot set the account, database path or approval status. Tool errors return short codes. A client should correct invalid arguments, request consent through a trusted host when available, and retry transient failures with the original operation ID. It must not repeatedly submit a denied request.

### Request a weekly or monthly report

The local demo requires a `date` for `get_summary`. The owner journal accepts `{}` for today and rejects any weekly range outside this Berlin week. For a longer report, call `get_period_summary` with a required `period` of `week` or `month`. The optional `date` can be any date in the requested period. Omitting it selects the period containing today's date in Berlin. The server fixes the range before review, even if midnight passes while the owner decides.

| Request | Calendar range |
| --- | --- |
| `{"period":"week"}` | The report covers the current Monday through Sunday. |
| `{"period":"month"}` | The report covers the entire current calendar month. |
| `{"period":"week","date":"2027-01-01"}` | The report covers December 28, 2026 through January 3, 2027. |
| `{"period":"month","date":"2024-02-15"}` | The report covers all 29 days of February 2024. |

For example, a single 25-minute activity on December 21, 2026 produces this structured result for its week.

```json
{
  "period": "week",
  "from": "2026-12-21",
  "through": "2026-12-27",
  "count": 1,
  "totalMinutes": 25,
  "days": [
    { "date": "2026-12-21", "count": 1, "totalMinutes": 25 },
    { "date": "2026-12-22", "count": 0, "totalMinutes": 0 },
    { "date": "2026-12-23", "count": 0, "totalMinutes": 0 },
    { "date": "2026-12-24", "count": 0, "totalMinutes": 0 },
    { "date": "2026-12-25", "count": 0, "totalMinutes": 0 },
    { "date": "2026-12-26", "count": 0, "totalMinutes": 0 },
    { "date": "2026-12-27", "count": 0, "totalMinutes": 0 }
  ]
}
```

The server queries up to two daily summaries at a time. Each date has its own row. Days without activities show zero counts and zero minutes. A failed daily query or cancellation prevents the service from returning a partial report. Reports contain no entry IDs, timestamps or notes. The former `get_activities` tool is unavailable. The report schema rejects custom ranges, pagination parameters and requests for individual entries.

### Isolated staging modes

The default command and container image still run `src/main.ts`, which exits with status 1. The separate `src/staging.ts` entry point checks the Cloud Run service name, HTTPS origin and port. It requires the Europe/Berlin time zone. Its in-memory samples contain activities on December 21, 2026. Both modes expose only `list_cards`, `get_summary` and `get_period_summary`. Their policy explicitly allows reports on the synthetic data without a terminal prompt. Neither mode connects to Firestore or accepts writes.

| Mode | Access and sample data |
| --- | --- |
| `private-iam-fixture` | Cloud Run IAM must restrict invocation to authorized callers. The application always selects the same 25-minute reading sample. It has no application login or OAuth discovery endpoint. A caller cannot select a different journal. |
| `isolated-staging` | The application checks OAuth grants for a configured client and maps two distinct verified subjects to separate samples. One sample contains 25 minutes of reading and the other contains 10 minutes of walking. A report still requires `reports:read`. |

The [staging tests](test/staging.test.ts) exercise both modes on loopback. The IAM fixture depends on the platform to authenticate callers and must stay private. The [deployment guide](OPERATIONS.md#deploy-only-the-iam-fixture) explains how to pin the additional hostname that the Google CLI proxy can use. The browser origin stays fixed. The OAuth fixture accepts only the original host.

### Connect the OAuth adapter locally

The [SDK integration test](test/oauth.test.ts) connects `createHttpServer({ resource, journal })` to a simulated authorization server. The SDK performs discovery and an authorization code exchange with S256 PKCE. The test routes the protected resource to loopback and intercepts the issuer requests in memory. It never uses live accounts. The [MCP authorization specification](https://modelcontextprotocol.io/specification/latest/basic/authorization) describes the responsibilities of the resource server and the separate issuer.

1. The host calls `createResource` with the canonical HTTPS resource URL, the trusted issuer and its fixed HTTPS signing endpoint. It provides a lookup from the verified issuer and subject to an existing account. The application never trusts a caller-supplied account ID.
2. The initial HTTP 401 advertises `/.well-known/oauth-protected-resource/mcp` for a resource ending in `/mcp`. It requests only `cards:read`. Each tool advertises its scope under `_meta.securitySchemes`. A missing permission produces a tool error with `_meta["mcp/www_authenticate"]` for clients that support [tool-level OAuth](https://developers.openai.com/plugins/build/auth). An owner refusing a review never triggers that challenge.
3. The default verifier checks signed JWT access tokens with the `at+jwt` type, the expected issuer and resource audience, and the required claims. The optional trusted `readPolicy(uid, clientId)` callback can require additional reviews or block operations. A failed preference lookup blocks access. After a positive review the HTTP adapter verifies the identity and current permissions again before proceeding.
4. The standalone OAuth test simulates verified claims. The linked test verifies signatures from its own in-memory issuer. Provider registration and remote signing key rotation still need a separately authorized integration test. The owner API uses simulated sessions until a real sign-in verifier is configured.

## Calendar and storage rules

- The demo and test scripts select Europe/Berlin at process start. The hosted entry point requires this same zone. The service never changes the zone for an individual request. Reject a mismatched offset or a future end time. Use an explicit offset to disambiguate a repeated hour.
- Omitted end times use the server clock. Omitted durations use the card default. An explicit null duration creates a point event. The core accepts 1 to 1,440 whole minutes and notes of up to 500 characters.
- A calendar day runs from one local midnight to the next. The ending date owns the full duration, even across midnight. An overlap between different activities can add both durations to the total.
- Firestore calculates daily totals through a bounded [count and sum query](https://firebase.google.com/docs/firestore/query-data/aggregation-queries). A day with more than 400 entries blocks its daily total and any report that includes it. The limit applies per day, so a month can contain more than 400 entries in total. A write that would create a 401st entry also fails.
- The core merges eligible consecutive intervals separated by at most five minutes for clients that support merging. The linked journal bypasses that merge and preserves existing entries.

The persistent adapter uses `users/{uid}/cards`, `users/{uid}/entries` and `users/{uid}/mcpReceipts`. A hosted transaction checks the active account link and looks for a receipt before reading the card and bounded ending day. It creates the previewed entry and receipt atomically. Only the local implementation permits approved replacements. The receipt contains a request digest, entry ID and merge flag. A matching receipt survives an adapter restart. It records the original outcome even if a later edit changes the journal.

## Delivery plan and evidence

| Issue | Verified behavior | Remaining work |
| --- | --- | --- |
| [#13](https://github.com/ViGeng/daily-karte/issues/13) | Domain tests cover card defaults, DST and merge boundaries. | A multi-zone deployment would need calendar-aware core operations. |
| [#14](https://github.com/ViGeng/daily-karte/issues/14) | Tests cover the hosted review page, expiry and account isolation. | The operator confirmed the Dot recording flow. A live monthly review still needs separate verification. |
| [#15](https://github.com/ViGeng/daily-karte/issues/15) | An emulator checks atomic writes, retries, collisions and receipt replay. | Verify production permissions, receipt retention and denial of direct client access to control data. |
| [#16](https://github.com/ViGeng/daily-karte/issues/16) | ChatGPT web returned the sample card through `list_cards`. The [journal deployment checks](OPERATIONS.md#owner-journal-deployment-checks) confirmed discovery of four separate journal scopes. | Refresh the tool list after changing a schema. The connected client discovered all five hosted tools. |
| [#17](https://github.com/ViGeng/daily-karte/issues/17) | Two local SDK clients complete PKCE with isolated grants. The deployed sample accepted a ChatGPT connection through CIMD and Google sign-in. | Live discovery succeeded after renewal. Restart and revocation checks used emulators. |
| [#18](https://github.com/ViGeng/daily-karte/issues/18) | The private Cloud Run trial measured startup and sampled memory at 256 MiB. The [results](OPERATIONS.md#cloud-run-staging-results) cover synthetic reads. | Measure a first request after scale-to-zero and repeat with production-like identity and storage in isolation. |
| [#19](https://github.com/ViGeng/daily-karte/issues/19) | A personal ChatGPT web connection returned the correct synthetic card and distinguished its default duration from recorded activity. Separate emulator tests check account isolation after reconnecting. | Dot recording was confirmed by the operator. Signed-in cross-client visibility and the iPhone app remain separate checks. |

No live deployment follows from these local tests. The [operations guide](OPERATIONS.md) covers the release gates, cost controls and rollback.
