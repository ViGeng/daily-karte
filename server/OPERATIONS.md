# Daily Karte MCP operations

The default image runs `src/main.ts` and exits with status 1 before opening a socket. Only the [owner journal](#deploy-the-owner-journal) uses `src/hosted.ts` to access a configured journal. The private staging fixture and [ChatGPT sample](#deploy-the-chatgpt-sample) remain separate services with synthetic data. Keep the loopback programs local.

The packaging tests inspect the source inventory. Operators must separately check the built container, IAM policy and live responses. Confirm that the project owner approved the target, billing implications and deployment scope before making changes.

## Check the package locally

Use Node.js 24 or later and npm from a clean checkout. Run these commands from `server/`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test test/package.test.ts
npm run timing
```

Label each run **local synthetic** and record the Node version and any failures. The client and server share a process and use an in-memory journal over loopback. Report each phase in milliseconds with its sample count. These times cannot establish Cloud Run or Firestore latency.

- `processToListeningMs` measures startup until the listener is ready once per run.
- `connectMs` measures one MCP connection and initialization.
- `firstCallMs` measures the first `list_cards` call after initialization.
- `warmCallsMs` reports the next five sequential calls individually.

## Measure process memory

Run the probe from `server/` under Node 24. Without an emulator it uses disposable in-memory data. To include the Firestore client, point `FIRESTORE_EMULATOR_HOST` at a running local emulator in the form `127.0.0.1:PORT`. The probe rejects other hosts and uses only the project `demo-daily-karte`. It creates random disposable accounts and deletes those accounts after the run.

```sh
npm run memory
npm run memory -- --concurrency=2
npm run memory -- --writes
npm run memory -- --writes --concurrency=2
npm run memory -- --writes --concurrency=1
```

The controller prepares synthetic activities with 500-character notes. An independent Node process runs the MCP service. The probe samples its resident set every 5 ms and reports the operating system's peak RSS. The client, fixture setup and Java emulator run outside that process. The probe uses synthetic identities and fixed approval decisions. It excludes live OAuth requests and hosted container overhead.

- The read probe makes 72 calls against one account with 400 activities. Each of three rounds runs eight card lookups, eight daily totals and eight weekly reports.
- The write probe adds a point event to each of eight separate accounts that already have 399 activities. It records the peak before checking that every account has 400 activities and 399 minutes. The concurrency setting changes the group size while keeping the work constant.

The following local samples used Node 24.22.3 on macOS arm64 with the Firestore emulator. Each row represents one fresh server process. The peak covers the whole process, including startup. The first row measures the current report implementation. The remaining rows preserve earlier measurements for comparison.

| Workload | Concurrent calls | Baseline RSS | Peak RSS |
| --- | ---: | ---: | ---: |
| The client reads cards, daily totals and weekly reports. | 2 | 128.4 MiB | 186.6 MiB |
| The former client read cards, daily totals and pages. | 8 | 129.3 MiB | 175.6 MiB |
| Eight accounts each add one activity. | 8 | 128.8 MiB | 219.1 MiB |
| Eight accounts each add one activity. | 2 | 128.7 MiB | 201.9 MiB |
| Eight accounts each add one activity. | 1 | 129.7 MiB | 196.5 MiB |

An earlier page-based read run peaked at 264.7 MiB when daily totals loaded full entries. The first equivalent run using Firestore aggregation peaked at 175.2 MiB. The same page workload on the in-memory journal peaked at 127.1 MiB. Workloads and concurrency differ between the two read rows. These short samples do not establish a safe production limit or steady-state memory under prolonged traffic.

For an authorized staging trial, start with 256 MiB on the first generation at concurrency 2. That leaves about 54 MiB above the observed write peak for that setting. Compare the same workload in the Linux container and include retries, reviewed merges and real identity verification before accepting the limit. Check memory utilization and instance restarts. If the headroom is inadequate, repeat at 512 MiB. The [Cloud Run memory rules](https://docs.cloud.google.com/run/docs/configuring/services/memory-limits) require at least 512 MiB on the second generation. No cloud setting changed during these measurements.

## Check the container locally

The following optional checks require Docker with Linux AMD64 support. Use only `server/` as the build context. The build downloads the pinned base and locked packages. It does not publish an image.

```sh
docker build --platform linux/amd64 --tag daily-karte-mcp:check .
docker image inspect daily-karte-mcp:check --format '{{.Config.User}} {{json .Config.Cmd}}'
docker run --rm --platform linux/amd64 --network none --entrypoint node daily-karte-mcp:check \
  -e 'console.log(process.version, process.getuid(), require("node:fs").readdirSync("src", {recursive:true}).sort())'
docker run --rm --platform linux/amd64 --network none --entrypoint timeout daily-karte-mcp:check 5s node src/main.ts
```

Check that Node 24 runs as `node` with a nonzero UID. Compare the source listing with the inventory and the default command with `["node","src/main.ts"]`. The last check must print the hosted-mode refusal and exit 1. A timeout, import error or listening server fails the check.

### Image inventory

The [Node 24 Debian slim image](https://github.com/docker-library/repo-info/blob/master/repos/node/remote/24-bookworm-slim.md) is pinned by digest. Review new digests for security updates. Docker reads the build instructions and ignore rules as control files. The context allowlist admits only the inputs in this table.

| Inputs | How the image uses them |
| --- | --- |
| `package.json`, `package-lock.json` | The dependency stage runs `npm ci --omit=dev --ignore-scripts`. Only `package.json` and the resulting `node_modules/` enter the runtime stage. |
| `src/main.ts`, `src/staging.ts`, `src/chatgpt.ts` | These entry points refuse startup by default or serve isolated synthetic fixtures. The ChatGPT module also provides shared OAuth routing. |
| `src/hosted.ts`, `src/owner.ts`, `src/access/review-page.ts` | The journal service connects the approved owner to Firestore and serves the independent monthly review flow. |
| `src/access/authorization.ts`, `src/access/signin.ts`, `src/access/grants.ts` | These modules handle OAuth consent and revocable grant storage. |
| `src/application.ts`, `src/mcp.ts`, `src/contracts.ts` | These modules implement the operations, MCP tools and contracts. |
| `src/http.ts`, `src/access/index.ts`, `src/access/resource.ts` | These modules handle transport, verification and discovery. |
| `src/access/links.ts`, `src/domain/index.ts`, `src/store/index.ts` | These modules handle account links, journal rules and persistence. |
| `src/policy/index.ts`, `src/policy/reports.ts` | These modules provide access decisions and calendar range validation. |
| `src/policy/captures.ts`, `src/policy/drafts.ts`, `src/policy/quota.ts` | The journal keeps monthly decisions and chat drafts in memory. Firestore holds quota receipts. |

The default exclusion keeps the demo and its terminal reviewer out of the context. It also excludes tests and local development files. Host dependencies and deployment inputs stay outside the image. When a runtime import changes, update both allowlists and the inventory test together.

## Release gates

Review the journal build and its effective permissions before routing owner traffic. The sample checks below cover a different service.

1. The hosted process refuses demo mode and rejects missing verification settings before listening. It checks the expected issuer, audience and signature, then resolves the verified subject through a trusted account binding. It validates the deployed host and allowed origins. Keep all deployment inputs outside Git and the build context.
2. Node listens on `0.0.0.0:$PORT` using the port supplied by Cloud Run. On `SIGTERM` it stops accepting requests, drains work and closes clients within the [ten-second grace period](https://docs.cloud.google.com/run/docs/container-contract#shutdown). Test a nondefault port and termination before enabling traffic.
3. The service uses a [dedicated runtime identity](https://docs.cloud.google.com/run/docs/configuring/services/service-identity) distinct from the deployer. Grant only the [Firestore permissions](https://docs.cloud.google.com/firestore/native/docs/security/iam) required by the approved operations in the target database. Use the attached identity without a key file. Verify that staging cannot access production.
4. The service limits requests per verified account across clients and instances before journal access. Record the approved limit and window outside the repository. Excess requests return HTTP 429. Keep durable receipts and any shared enforcement state outside the instance. Losing local state must never grant access or duplicate a write.
5. The service emits redacted events with an opaque request ID, a tool name and an outcome. Record elapsed time and Firestore duration in milliseconds, including retries. Exclude identities, headers and request or response content. Never log journal fields, raw exceptions or database paths.
6. Operators can deny new writes independently of stored journal data. Verify the stop and recovery procedures below before allowing any production access.
7. Verify the native write prompt and separate monthly review with the intended owner and client. A rejected or expired monthly request must release no report. Verify discovery, account unlinking and signature rotation with the chosen authorization server. Check daily aggregation against staging indexes. A calendar report runs up to 31 daily queries, with at most two in flight per report. The local emulator cannot establish hosted index availability or query cost.

## Deploy the owner journal

This procedure targets a separate journal service. It describes the intended configuration and acceptance checks. A successful sample query proves only that the sample connection works.

### Prepare the runtime identity

Use the approved Firebase project and its default Firestore database. Attach a dedicated runtime service account with a custom role limited to the following [Firestore permissions](https://docs.cloud.google.com/firestore/native/docs/security/iam) and [Firebase Authentication permission](https://firebase.google.com/docs/projects/iam/permissions).

| Permission | Why the service needs it |
| --- | --- |
| `datastore.databases.get` | Firestore uses it to start or roll back transactions. |
| `datastore.entities.get` | The server reads individual documents and checks bindings. |
| `datastore.entities.list` | The server queries cards, daily activity and quota slots. |
| `datastore.entities.create` | The server creates journal and OAuth records, including revocation markers. |
| `firebaseauth.users.get` | Firebase Admin checks the linked account and its revocation state. |

Check inherited roles. The runtime needs no document update or delete permission. The [server client uses IAM](https://docs.cloud.google.com/firestore/native/docs/security/iam) and can reach more than one user's documents at the database level. The application enforces the single UID and active binding. Confirm that client Security Rules protect `mcpOAuth` and `mcpAccountLinks`. Also restrict the per-user `mcpUsage` and `mcpReceipts` collections. Never grant the sample runtime the journal role.

### Configure Cloud Run

Supply `PROJECT` and its numeric `PROJECT_NUMBER` through the operator environment. Use the reviewed image digest in `IMAGE` and the journal runtime identity in `RUNTIME_ACCOUNT`. Set `OWNER_UID` privately to the intended Firebase UID. Keep these deployment values out of the repository and logs. Verify the exact canonical journal hostname before adding that hostname to Firebase Authentication's authorized domains. Preserve all existing domains.

The [deployment command](https://docs.cloud.google.com/sdk/gcloud/reference/run/deploy) opens a public HTTPS listener so ChatGPT can reach OAuth discovery. The application checks OAuth on MCP calls and separately checks Firebase identity on owner API requests. In this build, `MCP_RECORDING=review` enables `preview_activity` and `record_activity`. The client controls the write prompt. The server requires the exact preview and cannot verify that a person confirmed it. Set `MCP_RECORDING=disabled` to remove both tools and their shared scope.

```sh
SERVICE=daily-karte-mcp-journal
REGION=europe-west3
ORIGIN="https://${SERVICE}-${PROJECT_NUMBER:?}.${REGION}.run.app"
gcloud run deploy "$SERVICE" --project="${PROJECT:?}" --region="$REGION" \
  --image="${IMAGE:?}" --service-account="${RUNTIME_ACCOUNT:?}" \
  --execution-environment=gen1 --cpu=1 --memory=256Mi --cpu-throttling \
  --concurrency=2 --min=0 --max=1 --no-cpu-boost --timeout=90s --port=8080 \
  --no-invoker-iam-check --command=node --args=src/hosted.ts \
  --set-env-vars="MCP_MODE=owner-journal,TZ=Europe/Berlin,MCP_ORIGIN=$ORIGIN,MCP_FIREBASE_PROJECT=$PROJECT,MCP_OWNER_UID=${OWNER_UID:?},MCP_RECORDING=review,MCP_REQUESTS_PER_MINUTE=30"
```

The service rejects a mismatched host, emulator settings and incomplete configuration. Keep a single serving revision with a maximum of one instance. A pending monthly call can occupy one concurrency slot while the other handles owner review. Chat previews and pending monthly decisions are process-local. A restart discards both and interrupts unfinished sign-ins. Already issued journal grants persist in Firestore.

### Check the journal connection

1. Verify the serving image digest, runtime identity and traffic assignment. Check that unauthenticated `GET /health` returns 204 and a JSON POST to `/mcp` returns 401. Confirm that unauthenticated `GET /review/pending` returns 401. The page at `/review` should present a Google sign-in button without disclosing any pending request.
2. Follow the [owner connection steps](README.md#use-the-owner-journal) using the journal origin. Confirm that only the configured UID can sign in. The service requires Google sign-in within five minutes and a verified email. Its OAuth scopes must match the enabled tools and exclude merging.
3. With authorization for the account, check cards, today's total and this Monday through Sunday in Berlin. Any other day requested individually and any earlier or later week must be denied. Reports return daily counts and minutes only.
4. With recording enabled, verify that the client discovers five tools across four scopes. Both activity tools use `activities:write`. Only `record_activity` is marked as a write. In Dot or ChatGPT choose **Allow read-only tools** or **Always ask**. Automatic approval can skip confirmation. Test with disposable data unless the owner explicitly requests a real entry.
5. Ask for an activity preview. Verify the resolved card and Berlin end time. Check the duration and full note. Confirm that `preview_activity` creates no journal entry or operation receipt. Check that the client shows the write prompt before submitting the unchanged preview. A rejection must stop the client from calling `record_activity`. The server cannot observe a rejected native prompt. The latest preview remains usable until replacement, expiry after three minutes, Berlin midnight or process loss.
6. Open `/review` on the journal origin and sign in independently **before requesting a calendar month**. Confirm that denial or expiry after 55 seconds prevents the report. An approval covers only the exact pending request. The service rechecks the account link before returning the result. The page has no activity recording controls.

### Renewal and revocation

The journal’s opaque access tokens last up to five minutes. A signed client can rotate its refresh token until a fixed deadline 30 days after the original Google sign-in. Rotation does not extend the deadline. The [grant adapter](src/access/grants.ts) checks account status and the active link. A disabled owner, an invalidated sign-in or a revoked grant prevents further use. A client that cannot renew needs a new interactive connection.

- The [renewal test](test/renewal.test.ts) exercises restart recovery, rotation and revocation against the emulator. The [grant tests](test/grants.test.ts) cover the expiry boundary and concurrent rotation. Verify live client renewal separately after the first five minutes. A successful initial connection does not establish automatic renewal.
- To disconnect, remove the connection in the client. A signed client can revoke a grant through the advertised `/token/revocation` endpoint. Verify the server-side result before treating a local disconnect as revocation. An authorized administrator can [disable the binding](#stop-writes-and-roll-back) to stop all journal access for that link.
- The service stores grant metadata and replay markers in `mcpOAuth` under derived document IDs. The adapter omits raw bearer values. Treat these records as private. The application enforces expiry even if expired documents remain in Firestore. The runtime cannot remove them. Plan any separate retention policy around the recorded `expiresAt` times.

### Owner journal deployment checks

The operator confirmed the updated recording flow in Dot after the final rollout. The linked journal now creates a separate entry for an adjacent interval and reports `ACTIVITY_OVERLAP` for conflicting timed intervals on the same card and ending day. An offline test in the built image preserved an existing activity, saved a consecutive interval once and blocked an overlapping request. The tool schemas and permissions remained unchanged. The production digest matched the verified registry manifest. The health, discovery, anonymous access and owner review checks passed.

#### Chat preview rollout

A single revision received all journal traffic during the preview rollout. The update changed only the image. The uploaded 27-file archive matched the reviewed digest. Node 24.24.0 loaded the journal and preview modules as a non-root user without networking. The exported configuration and all 13 layers matched the registry manifest. The serving image matched the verified digest. The service retained its dedicated runtime identity and concurrency of two.

The health endpoint returned 204. Both discovery documents listed the same four scopes. The issuer advertised refresh grants and revocation. An unsigned revocation request failed. The journal rejected anonymous MCP requests with 401 and foreign origins with 403. The independent review page served only monthly reports. These checks used no journal records. The existing personal connection required fresh authentication. After reconnecting, refresh the tools and verify the native prompt and client renewal separately.

After reconnection, the personal plugin initially retained the old four-tool schema. Refreshing the tools exposed all five definitions, including the read-only preview and the updated write operation. The plugin setting allowed reads and required confirmation for changes. A second refresh succeeded after the prior five-minute access window without interactive login. The issuer returned 200, followed by two successful MCP requests. An offline run of the production image with an in-memory fixture verified that preview created no entry and repeating a confirmed submission created only one. This check did not submit any live activity.

#### Initial deployment

The initial rollout routed all journal traffic to one revision. The 25-file archive matched the reviewed SHA-256. A non-root check loaded the production module under Node 24.24.0 with networking disabled. The exported configuration and all 13 image layers matched the registry manifest. The serving revision used the verified digest, the dedicated runtime identity, 256 MiB of memory, concurrency two and a 90-second timeout.

The runtime account used the five permissions listed above. Firebase Authentication retained the existing authorized domains when the journal hostname was added. The deployment left the sample and private fixture in place.

| Check | Result |
| --- | --- |
| Health and review page | The health endpoint returned 204. The review page returned 200 and Chrome enabled Google sign-in. |
| OAuth discovery | Both metadata requests returned 200. ChatGPT recognized CIMD and exactly the four journal scopes. |
| Anonymous access | The MCP endpoint, pending queue and decision endpoint each returned 401. |
| Origin validation | The MCP endpoint returned 403 for a foreign browser origin. |

These checks did not query a journal or submit an activity. An owner must complete sign-in and consent before the client can discover the authenticated tools.

### Verify the summary index

The journal orders each daily range by `end` and sums `duration` in the same bounded aggregation. Firestore requires a collection-scoped composite index for `entries` with both fields ascending in that order. The [index definition](../firestore.indexes.json) is separate from the Cloud Run image. The hosting workflow does not apply it. The [Firestore emulator](https://firebase.google.com/docs/emulator-suite/connect_firestore#how_the_cloud_firestore_emulator_differs_from_production) accepts queries that need an additional index in production.

1. Compare the database index with the checked-in definition. Provision only the missing index in the intended database. Wait until Firestore reports `READY`.
2. Verify the same range, sort and limit with both count and sum against a new, empty test path outside the application's valid account IDs. A zero count and zero minutes establish that the database can serve the query without reading a real journal. Counting alone cannot establish this.
3. If activity recording still requests web approval, refresh tools in the existing personal plugin settings. Verify the description of `record_activity` and the presence of `preview_activity` in the app details. Changing the plugin description or reconnecting alone may leave the old schema in place. Discard old pending write prompts and start a fresh conversation if necessary.

On December 22, 2026, counts alone worked on an empty test path but the combined query failed with Firestore status 9 and a missing-index diagnostic. The database had no matching composite index. The operator created only the index shown above. The first attempts after `READY` still failed. Once the index became usable, all seven daily counts and sums passed. Three fresh processes then ran the deployed image's application code for today and the current week against empty paths in the production database. All returned the expected zero totals. These checks used Cloud Shell's deployment context and did not query the owner's journal through Dot.

### Account for quota and storage

The configured limit admits 30 authenticated MCP POSTs per UID per fixed minute. Initialization and discovery calls made through `/mcp` also consume slots. Once the limit is reached, the next authenticated request receives HTTP 429 with `Retry-After`. The limit excludes public discovery and owner routes. A failed quota lookup blocks the request. The quota does not cap total cloud costs.

Each admitted request creates an immutable document in `users/{uid}/mcpUsage`. Firestore resolves competing attempts with create-only writes. A saved activity creates a separate idempotency receipt in `users/{uid}/mcpReceipts` atomically with the entry. Account links remain in `mcpAccountLinks`. Disabling recording still permits account links, quota receipts and OAuth records. The runtime has no cleanup permissions. Monitor document growth and plan retention separately. Never delete an operation receipt while its request could still be retried.

Application events contain a random request ID, the tool and the outcome alongside total and storage timings. The storage measurement wraps journal methods only. Investigate platform request logs separately and keep personal information and authorization parameters out of exported evidence.

## Deploy the ChatGPT sample

Use a separate service named `daily-karte-mcp-chatgpt` in `europe-west3`. Verify that the runtime identity has no project roles. Use the reviewed image digest. Keep the existing IAM fixture private. The public HTTPS listener needs no Cloud Run invoker credential because the application checks OAuth on each MCP request. This deployment requires the project owner's approval.

```sh
SERVICE=daily-karte-mcp-chatgpt
REGION=europe-west3
ORIGIN="https://${SERVICE}-${PROJECT_NUMBER:?}.${REGION}.run.app"
gcloud run deploy "$SERVICE" --project="${PROJECT:?}" --region="$REGION" \
  --image="${IMAGE:?}" --service-account="${RUNTIME_ACCOUNT:?}" \
  --execution-environment=gen1 --cpu=1 --memory=256Mi --cpu-throttling \
  --concurrency=2 --min=0 --max=1 --no-cpu-boost --timeout=30s --port=8080 \
  --no-invoker-iam-check --command=node --args=src/chatgpt.ts \
  --set-env-vars="MCP_MODE=chatgpt-sample,TZ=Europe/Berlin,MCP_ORIGIN=$ORIGIN,MCP_FIREBASE_PROJECT=$PROJECT"
```

Check the exact deployment hostname before adding it to the Firebase Authentication authorized domains. Never allow a wildcard. The browser receives Firebase Hosting's public Web initialization document through the same origin. The test requires no service account file or OAuth client secret. The host rejects emulator settings and alternate hostnames.

Verify that the public discovery documents describe only `cards:read` and point to this issuer. An unauthenticated JSON POST to `/mcp` must return 401 with a resource metadata challenge. The owner API must return 404. After connecting through ChatGPT, confirm the expected sample card and duration. If the test must be disabled, restore the Invoker IAM check on this service, verify that it has no public IAM grant and remove just this hostname from the Firebase authorized domains. Leave the private fixture untouched.

### ChatGPT sample verification

On December 22, 2026, the Frankfurt sample received all traffic for its own service. The revision ran `src/chatgpt.ts` with 1 vCPU and 256 MiB of memory. The deployment requested zero minimum instances, a maximum of one instance and two concurrent requests. The private fixture continued to reject anonymous health checks with HTTP 403.

The uploaded archive matched the reviewed 18-file bundle. The Docker ID described an OCI image index. To verify the exported Linux AMD64 image, we compared the configuration digest and all 13 layer digests in order with the registry manifest. They matched. Cloud Run reported the same manifest digest for the serving revision.

| Anonymous check | Observed result |
| --- | --- |
| Health | The sample returned HTTP 204. |
| MCP | A JSON POST without authorization returned HTTP 401 with the resource metadata URL and `cards:read`. A request with an untrusted browser origin returned HTTP 403. |
| Discovery | Both protected resource URLs returned HTTP 200. The OAuth and OpenID documents agreed on S256, the client assertion method and the issuer. |
| Restricted routes | The review endpoints and dynamic client registration returned HTTP 404. |
| Login | Chrome loaded the sample sign-in page and enabled the Google button before account selection. |

The signed-in check passed in a personal ChatGPT web workspace on December 22, 2026. ChatGPT discovered the client ID metadata document (CIMD) and selected only `cards:read`. We disabled optional OpenID Connect email identification for this connection. The user completed Google sign-in and granted sample access.

When asked about today's activity, ChatGPT returned one **Sample reading** card. It labeled **25 minutes** as the default duration and explained that `list_cards` could not retrieve today's activity log. This check covered the synthetic card only. It did not test journal access, report approval or an iPhone client.

Do not record browser session values, callback parameters or authorization headers in deployment notes.

## Verify the Cloud Run pilot

The IAM fixture uses a dedicated service and a runtime identity with no project roles. It never opens Firestore. The project owner can choose an existing project for this synthetic test. Check inherited grants before deploying. Linking billing affects the whole project. Keep the approved image digest and any previous known-good revision in the external release record.

| Setting | What the operator must verify |
| --- | --- |
| Billing and CPU | Use [request-based billing](https://docs.cloud.google.com/run/docs/configuring/billing-settings) with `--cpu-throttling` and `--cpu=1`. |
| Memory | Test `--execution-environment=gen1` with `--memory=256Mi`. Use at least `--memory=512Mi` for the second generation. |
| Scaling | Use [automatic scaling](https://docs.cloud.google.com/run/docs/about-instance-autoscaling) with service-level `--min=0` and `--max=1`. Leave revision minimums unset and remove conflicting overrides. |
| Concurrency | Start the [concurrency trial](https://docs.cloud.google.com/run/docs/about-concurrency) with `--concurrency=2`. This setting does not enforce account quotas. |
| Startup | Use `--no-cpu-boost` for the initial baseline. Record the effective value for every run. |
| Access | Require Cloud Run IAM authentication. Grant invocation only to approved test callers. Check inherited grants and remove public access before testing. |

### Deploy only the IAM fixture

Use an authorized operator session. Verify the approved `PROJECT`, numeric `PROJECT_NUMBER` and `REGION` before running the [deployment command](https://docs.cloud.google.com/sdk/gcloud/reference/run/deploy). Set `IMAGE` to the reviewed private image by digest and `RUNTIME_ACCOUNT` to the dedicated identity. Confirm that the service name is unused or already belongs to this pilot. The [deterministic URL](https://docs.cloud.google.com/run/docs/triggering/https-request) must match the configured host exactly.

```sh
SERVICE=daily-karte-mcp-staging
ORIGIN="https://${SERVICE}-${PROJECT_NUMBER:?}.${REGION:?}.run.app"
gcloud run deploy "$SERVICE" --project="${PROJECT:?}" --region="$REGION" \
  --image="${IMAGE:?}" --service-account="${RUNTIME_ACCOUNT:?}" \
  --execution-environment=gen1 --cpu=1 --memory=256Mi --cpu-throttling \
  --concurrency=2 --min=0 --max=1 --no-cpu-boost --timeout=30s --port=8080 \
  --no-allow-unauthenticated --invoker-iam-check --command=node --args=src/staging.ts \
  --set-env-vars="MCP_MODE=private-iam-fixture,TZ=Europe/Berlin,MCP_ORIGIN=$ORIGIN"
```

Cloud Run can assign a second, hash-based URL. The Google CLI proxy may use it even when the console displays the deterministic URL. For this fixture only, compare `status.url` with the service's reported URLs and verify that the hostname belongs to this exact service. If the proxy uses the second name, set `MCP_IAM_PROXY_HOST` to that hostname without a scheme, port or path. Do not derive it from a request. The following update creates a revision. Include the same setting in subsequent deployments that replace all environment variables.

```sh
gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
  --format='value(status.url,metadata.annotations."run.googleapis.com/urls")'
gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" \
  --update-env-vars="MCP_IAM_PROXY_HOST=${VERIFIED_PROXY_HOST:?}"
```

The additional host is optional. Only the original `MCP_ORIGIN` is valid for an explicit browser Origin header. The OAuth fixture rejects the proxy setting. Inspect the effective service and project policies for public or unexpected invokers. Read only the fields needed for verification.

```sh
gcloud run services describe "${SERVICE:?}" --project="${PROJECT:?}" --region="${REGION:?}" \
  --format='yaml(status.traffic,status.latestReadyRevisionName,spec.template.spec.containerConcurrency,spec.template.spec.serviceAccountName,spec.template.spec.containers[0].resources.limits,spec.template.spec.containers[0].image)'
gcloud run revisions list --service="$SERVICE" --project="$PROJECT" --region="$REGION" \
  --format='table(metadata.name,metadata.creationTimestamp,status.imageDigest)'
```

Check the actual revision receiving traffic against the approved digest. The latest template may differ from the serving revision. In the Cloud Run console, check service scaling and permissions, then open the serving revision to check billing, CPU boost and resource settings against the table. Confirm that no traffic tag bypasses the intended route. Do not export the full service configuration.

### Verify the synthetic sample

1. Confirm that an anonymous request to `$ORIGIN/health` fails at Cloud Run. Verify that the Invoker IAM check is enabled and no public grant exists. A rejection by application host validation alone cannot prove this.
2. Use the [authenticated Cloud Run proxy](https://docs.cloud.google.com/sdk/gcloud/reference/run/services/proxy) on a free loopback port for the approved test caller. Confirm that `GET /health` returns 204. Stop the proxy after the check.
3. Initialize an MCP client at `/mcp`. Confirm that it lists only `list_cards`, `get_summary` and `get_period_summary`. Both `record_activity` and `get_activities` must be unavailable.
4. Request the week and month containing `2026-12-21`. Expect seven and 31 daily rows respectively. Both reports must show one 25-minute activity on December 21 and zero on every other date. Confirm that no entry identifier, timestamp or note appears.

The IAM fixture maps every approved invoker to the same fixed sample. It cannot verify OAuth account separation, remote approval or persistence. The separate `isolated-staging` mode uses two OAuth subjects and distinct read-only samples. Neither mode supports the write checks below.

For a quick check, run the proxy in a dedicated terminal. Keep it on loopback and stop it with Ctrl+C as soon as the test finishes. Other local processes can use the operator's access while the proxy runs.

```sh
gcloud run services proxy "${SERVICE:?}" --project="${PROJECT:?}" --region="${REGION:?}" --port=18786
```

In another terminal, run the following from `server/` after installing the locked development dependencies. The client should print exactly three tool names and a seven-day report.

```sh
node --input-type=module <<'JS'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
const client = new Client({ name: 'daily-karte-check', version: '1' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:18786/mcp')));
  console.log((await client.listTools()).tools.map(tool => tool.name));
  const result = await client.callTool({
    name: 'get_period_summary', arguments: { period: 'week', date: '2026-12-21' },
  });
  console.log(result.structuredContent);
} finally {
  await client.close();
}
JS
```

### Cloud Run staging results

The private IAM fixture passed an end-to-end check in Frankfurt (`europe-west3`) on December 21, 2026 from 23:38 to 23:41 UTC. The second revision served all traffic. It used the first-generation execution environment with one vCPU, request-based billing and 256 MiB of memory. Concurrency was two. The configured minimum was zero instances and the maximum was one. Startup CPU boost was disabled. The fixture returned the same synthetic reading activity for every request.

The first revision rejected the authenticated proxy because it used the service's other hostname. The second revision pinned that exact alias. The SDK client (2.6.0) then listed only the three read-only tools and retrieved both reports. A separate HTTP check compared every date and total, including the empty days. Both clients confirmed that the write and detail tools were absent. Anonymous requests to both hostnames returned 403. The authenticated health check returned 204 and an unrelated browser origin returned 403.

The following wall times include the Cloud Shell client and the authenticated proxy. All timed calls completed successfully. The client checked health before MCP initialization.

| Phase | Completed calls | Wall time in milliseconds |
| --- | ---: | --- |
| The client initialized MCP. | 1 | 89 |
| The client listed tools. | 1 | 26 |
| The client read the sample card sequentially. | 6 | 27, 25, 22, 22, 23, 22 |
| The client requested daily, weekly and monthly totals in order. | 3 | 26, 27, 23 |
| Two workers requested monthly totals. | 12 | 124, 120, 27, 56, 35, 23, 21, 23, 24, 19, 22, 23 |

Cloud Monitoring recorded one deployment startup at 1,742.747 ms. The [memory utilization metric](https://docs.cloud.google.com/monitoring/api/metrics_gcp_p_z#run) reported 43.402%, 43.765% and 44.306% in three consecutive minute samples. The separate container memory usage metric reported 108,007,424 bytes at 23:40 UTC. These samples cannot establish peak memory or the delay experienced by a first caller after scale-to-zero. The test excluded live OAuth, Firestore and remote owner approvals. Keep the 256 MiB limit provisional for those workloads.

### Check a future persistent staging build

Perform the following checks only with a separately approved isolated database and a build that supports the production release gates. Place that service near the test database. Keep the runtime identity isolated from production data.

1. Seed two disposable staging accounts with distinct synthetic cards, `stage-card-a` and `stage-card-b`. Use an approved MCP client with the private service URL ending in `/mcp`. The client supplies [Cloud Run IAM identity](https://docs.cloud.google.com/run/docs/authenticating/service-to-service) in `X-Serverless-Authorization` and application identity in `Authorization`. Keep both out of shell history and logs.
2. Wait for an observed zero instance count. Time the first MCP initialization separately from the first `list_cards` call with `{}`. Run five more sequential calls on the same connection if available. Set a 30-second client timeout and disable automatic retries. Mark a request cold only when startup evidence supports it. Initialization may have already warmed the container.
3. Check that each account sees only its own card. A request without application identity must fail before journal access. A read-only caller must fail to invoke `record_activity`. Inspect the redacted events for unexpected data and stop on any leak.
4. With approval for synthetic writes, read `get_summary` for the current journal day using `{"date":"YYYY-MM-DD"}` with the actual date. On a fresh journal fixture, call `preview_activity` with `{"operationId":"stage-001","cardId":"stage-card-a","durationMinutes":5}` as account A. After confirmation, pass the exact returned `preview` object to `record_activity`. Retry that submission unchanged. Verify that both calls return the same receipt and the summary count increases by one. Avoid crossing midnight in the journal time zone.
5. For a bounded quota check, use a fresh window and a small approved staging limit. For example, with three requests per minute, send four `list_cards` requests within a minute across two connected clients of account A. Verify that the fourth returns 429 and that account B can still read. Stop after the check.

### Record staging measurements

Label the report **Cloud Run staging**. Record revision, region and UTC window. Include the effective settings, tool and client location. For each phase report the number attempted, completed and failed. Keep the raw timing samples for small runs. A single call cannot establish a production percentile.

| Measurement | How to collect it |
| --- | --- |
| Client wall time | Use a monotonic clock from request start through the complete response. Include transport overhead. |
| Container startup | In [Cloud Monitoring](https://docs.cloud.google.com/monitoring/api/metrics_gcp_p_z#run), filter `run.googleapis.com/container/startup_latencies` by revision and window. Report the number of starts separately. |
| Pending time | Inspect `run.googleapis.com/request_latency/pending` over the same window. It already includes waiting for startup or a free slot. Do not add startup time to it. |
| Firestore time | Time the awaited Firestore calls inside the adapter and report only durations. Keep retry time and indicate when a request made no database call. |
| HTTP 429 responses | Count client responses and check [Cloud Run request logs](https://docs.cloud.google.com/run/docs/troubleshooting) with `resource.type="cloud_run_revision"` and `httpRequest.status=429`. Filter to the service and window. Separate application quota events from platform rejections. Requests rejected before the container can be absent from `request_count`. |

Allow time for metrics to appear. The platform distributions aggregate samples and cannot establish a per-request breakdown. Mark missing observations as unavailable.

## Stop writes and roll back

For the owner journal, set `MCP_RECORDING=disabled` on a new revision. The service always rejects merges, edits and deletes. Verify that only the new revision receives traffic, that older revisions have no reachable traffic tags and that previously started calls have drained. Reconnect and verify that discovery omits `activities:write` and the tool list omits both `preview_activity` and `record_activity`. Confirm that a permitted read still works.

```sh
gcloud run services update daily-karte-mcp-journal --project="${PROJECT:?}" --region=europe-west3 \
  --update-env-vars=MCP_RECORDING=disabled
```

To revoke the entire link, a separately authorized administrator can mark the matching account binding inactive. The runtime cannot change an existing link. Reconnection cannot reactivate it. If denial cannot be confirmed, [disable the entire service](https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling#disable). This also stops reads.

After separate authorization, record the current traffic split and tags. Clear all direct tag routes because tag-only revisions can remain reachable when scaling is zero. Stop if either command fails.

```sh
gcloud run services update-traffic "${SERVICE:?}" --project="${PROJECT:?}" --region="${REGION:?}" --clear-tags
gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" --scaling=0
```

Wait for in-flight requests to finish. Confirm that the service URL refuses new requests and no tagged routes remain. Leave journal entries and operation receipts intact. A traffic change cannot undo committed writes.

For an authorized [rollback](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration#rollback), set `GOOD_REVISION` to a previously verified revision of this service. Check its digest, compatibility with existing data and write restrictions. If no safe revision exists, leave the service disabled.

```sh
gcloud run services update-traffic "${SERVICE:?}" --project="${PROJECT:?}" --region="${REGION:?}" \
  --clear-tags --to-revisions="${GOOD_REVISION:?}=100"
```

If the service was disabled, obtain authorization to resume and run `gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" --scaling=auto`. Verify that the selected revision receives 100% of traffic and the pilot limits still apply. Repeat the isolated read and denial checks. Keep writes blocked until explicitly approved.

## Control cost and tune from evidence

- Request-based [Cloud Run pricing](https://cloud.google.com/run/pricing) includes processing, startup and shutdown. [Startup CPU boost](https://docs.cloud.google.com/run/docs/configuring/services/cpu#startup-boost) raises one vCPU to two during startup and for ten seconds afterward. The extra CPU is billable.
- Budget for internet egress and cross-region transfer. Track Firestore operations and log volume separately. Store images near the service and dry-run an [Artifact Registry cleanup policy](https://docs.cloud.google.com/artifact-registry/docs/repositories/cleanup-policy) that preserves the active and rollback digests.
- Configure [budget alerts](https://docs.cloud.google.com/billing/docs/how-to/budgets) for actual and forecast spend with an owner who can stop the service. An alert cannot cap charges. An instance limit is not a spending cap either.
- For a synthetic fixture, consider a service maximum of two only for observed saturation, such as sustained queueing or platform 429s with busy instances. Check database capacity and account limits first. Consider a minimum of one only for measured startup delay after idle periods. It incurs idle charges. Change one setting at a time with approval and repeat the same staging sample.
