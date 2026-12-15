# Firebase setup

You can run the guest experience with a static file server. Google sign-in and cloud storage require a Firebase project that you control.

## Prepare the project

1. You create a project in the [Firebase console](https://console.firebase.google.com/), then register a Web app.
2. You enable the Google provider in Authentication and select the support email requested by the console.
3. You create the default Firestore Standard edition database in production mode. You should choose its region before confirming creation because that database location cannot be changed directly afterward.
4. You check that your project's default `web.app` and `firebaseapp.com` domains are authorized for Google sign-in.

The app currently uses Google sign-in through a popup. Your browser must allow that popup. A real mobile sign-in flow still needs testing for your deployment.

## Configure the public project ID

You set your own project ID in `dist/site-config.js`.

Browser source files live in `web`. After changing those files, run `npm run build:web` before deployment. The build preserves an existing `dist/site-config.js` project binding.

```js
export const FIREBASE_PROJECT_ID = 'your-firebase-project-id';
```

You can create the CLI alias file from the provided example, then replace its placeholder with the same project ID.

```sh
cp .firebaserc.example .firebaserc
```

The project ID is public metadata. The connector checks the exact Hosting origin and verifies that the runtime Web configuration belongs to that project. It will not connect to another project's backend.

The browser loads Web configuration from `/__/firebase/init.json` on Firebase Hosting. You do not need to copy an API key into the source or create a service-account key for this client app.

## Deploy

You complete Firebase CLI authentication in your own terminal and browser.

You install the Web application's pinned npm dependency and verify its release build before publishing Hosting changes.

```sh
npm --prefix web ci --ignore-scripts
npm run build:web
npm run check:web:release
```

For a frontend-only update, you can deploy with `npx firebase-tools deploy --only hosting`. You deploy Firestore rules separately when those rules change. The Hosting build records its core package version and integrity in `dist/core-release.json`.

```sh
npx firebase-tools login
npx firebase-tools deploy --only firestore,hosting
```

The included files already specify the static output directory and Firestore rules. You do not need to generate another application scaffold.

The default production URL is `https://<your-project-id>.web.app`. This source release does not include a hosted service or an author-operated database.

## Optional: deploy DailyKarte Hosting from GitHub Actions

The `ViGeng/daily-karte` workflow can deploy the existing `dailykarte` Firebase Hosting site after both CI jobs pass on a push to `main`. Pull requests never deploy, and the checked public build remains in guest mode. Only the staged deploy copy gets the public Firebase project ID. The workflow does not modify Firestore, Firebase Auth, the published npm package, or Raycast.

This is **off by default**. A GitHub repository admin and a Google Cloud project administrator must configure it once. Use [Google Cloud's deployment-pipeline federation guide](https://cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines) and [GitHub's GCP OIDC setup guide](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-google-cloud-platform). Do not use a downloadable service account key or a `FIREBASE_TOKEN`.

1. In GitHub **Settings → Environments**, create `firebase-production`. Under **Deployment branches and tags**, allow only the `main` branch (no tag rule). Consider a required reviewer if you want a manual approval before each live deployment. Keep changes to the deployment workflow on `main` review-protected.
2. In Google Cloud, create a dedicated service account and a dedicated workload identity pool/provider in the `dailykarte` project, as shown below. The [Firebase Hosting CLI role requirements](https://firebase.google.com/docs/projects/iam/roles-predefined-product#firebase-hosting-roles) call for `roles/firebasehosting.admin` and `roles/serviceusage.apiKeysViewer`. Do not grant Owner/Editor, Firestore, or Firebase Auth roles to this account. The provider accepts only the current repository and owner IDs, the `main` branch, a `push` event, the `firebase-production` environment, and this one workflow file. Use the default provider audience.
3. In the GitHub `firebase-production` environment, add **environment variables** `FIREBASE_WIF_PROVIDER` and `FIREBASE_DEPLOY_SERVICE_ACCOUNT` with the respective values printed below. These IDs are not secrets. Only after that setup is ready, add the **repository variable** `FIREBASE_HOSTING_ENABLED=true` under **Settings → Secrets and variables → Actions → Variables**. Setting the switch does not deploy by itself: it enables the next eligible push to `main`.

Run the following once with an authorized Google Cloud CLI account. The existing Hosting site must already be set up. If the named resources already exist, inspect their roles and trust conditions rather than reusing a pool that trusts other workloads.

```sh
PROJECT_ID=dailykarte
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
POOL_ID=daily-karte-actions
PROVIDER_ID=github-main
SERVICE_ACCOUNT_ID=daily-karte-hosting-ci
SERVICE_ACCOUNT="$SERVICE_ACCOUNT_ID@$PROJECT_ID.iam.gserviceaccount.com"

gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com firebasehosting.googleapis.com \
  --project="$PROJECT_ID"
gcloud iam service-accounts create "$SERVICE_ACCOUNT_ID" --project="$PROJECT_ID"
for role in roles/firebasehosting.admin roles/serviceusage.apiKeysViewer; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:$SERVICE_ACCOUNT" --role="$role"
done

gcloud iam workload-identity-pools create "$POOL_ID" \
  --project="$PROJECT_ID" --location=global --display-name='DailyKarte GitHub Actions'

GITHUB_MAPPINGS='google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.repository_owner_id=assertion.repository_owner_id,attribute.ref=assertion.ref,attribute.event_name=assertion.event_name,attribute.environment=assertion.environment,attribute.workflow_ref=assertion.workflow_ref'
GITHUB_CONDITION="attribute.repository_id == '1448434788' && attribute.repository_owner_id == '31836829' && attribute.ref == 'refs/heads/main' && attribute.event_name == 'push' && attribute.environment == 'firebase-production' && attribute.workflow_ref == 'ViGeng/daily-karte/.github/workflows/ci.yml@refs/heads/main'"
gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" \
  --project="$PROJECT_ID" --location=global --workload-identity-pool="$POOL_ID" \
  --display-name='DailyKarte main deployment' --issuer-uri='https://token.actions.githubusercontent.com' \
  --attribute-mapping="$GITHUB_MAPPINGS" --attribute-condition="$GITHUB_CONDITION"

POOL_PATH="projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL_ID"
gcloud iam service-accounts add-iam-policy-binding "$SERVICE_ACCOUNT" \
  --project="$PROJECT_ID" --role='roles/iam.workloadIdentityUser' \
  --member="principalSet://iam.googleapis.com/$POOL_PATH/attribute.repository_id/1448434788"

printf 'FIREBASE_WIF_PROVIDER=%s/providers/%s\n' "$POOL_PATH" "$PROVIDER_ID"
printf 'FIREBASE_DEPLOY_SERVICE_ACCOUNT=%s\n' "$SERVICE_ACCOUNT"
```

After the first eligible push, confirm **Deploy production Hosting** passed in GitHub and check the new release and Google sign-in at [dailykarte.web.app](https://dailykarte.web.app). An already-installed PWA may need its **Update app** prompt. Unset `FIREBASE_HOSTING_ENABLED` to stop deployments on future pushes. Production jobs run one at a time without cutting off an active deployment, and skip commits already superseded on `main`. To roll back a live release, pause auto-deploy and select the earlier release in Firebase Hosting's release history, or revert the change on `main`.

## Verify access before storing personal data

- You confirm that a new or explicitly signed-out device shows Google sign-in and the separate guest option.
- You confirm that a signed-out client cannot read or write account documents.
- You confirm that one account cannot read or write another account's documents.
- You confirm that signed-in records synchronize between two devices using the same account.
- You confirm that leaving guest mode does not import its sample records.
- You review browser cache retention, provider quotas, and your own backup policy.

The database rules restrict users to `users/{uid}/cards/{id}` and `users/{uid}/entries/{id}`. They also validate document fields and time consistency. They do not provide a registration allowlist, per-user storage limits, or request rate limits.

The current connector supports the default Hosting domains only. Custom domains and Firebase Hosting preview-channel domains require deliberate connector and authentication configuration changes.

## Backups and local copies

The app can export its current state as JSON, but cannot import that backup yet. Cloud sync is not a substitute for backup retention. You must choose and verify the backup facilities available in your Firebase plan.

Browser caches contain activity data in plain text and survive sign-out. Guest records are temporary. A different browser origin cannot automatically read the previous origin's local records.

## References

- [Firebase Web setup](https://firebase.google.com/docs/web/setup) describes project and Web app registration.
- [Google sign-in](https://firebase.google.com/docs/auth/web/google-signin) describes the authentication flow.
- [Firebase Hosting](https://firebase.google.com/docs/hosting/quickstart) describes deployment.
- [Hosting reserved URLs](https://firebase.google.com/docs/hosting/reserved-urls) describes runtime configuration.
- [Firestore rule tests](https://firebase.google.com/docs/rules/unit-tests) describes emulator-based authorization tests.
