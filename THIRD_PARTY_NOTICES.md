# Third-party notices

The PolyForm Noncommercial license applies to the daily-karte shared core, MCP server and Web application. The Raycast platform code uses MIT under `raycast/LICENSE`. Its shared dependency retains PolyForm Noncommercial, as recorded in `raycast/THIRD_PARTY_NOTICES.md`. Other components and trademarks retain their own terms.

## Server dependencies

The MCP service installs its own dependencies from [the server lockfile](server/package-lock.json). Each dependency retains its upstream license and notices. This source release does not distribute a container image or a copy of the installed modules.

## Firebase JavaScript SDK

The browser optionally loads Firebase JavaScript SDK 13.2.0 from Google's CDN when cloud mode is configured. This repository does not include a copy of those SDK files.

The Firebase JavaScript SDK is maintained by Google and its contributors under the [Apache License 2.0](https://github.com/firebase/firebase-js-sdk/blob/main/LICENSE).

## ESLint and development dependencies

ESLint and its dependencies are installed through npm for local and CI checks. They are not included in the static website output. Their license information remains in their npm packages and upstream repositories.

You can inspect the exact dependency versions in `package-lock.json` and the [ESLint license](https://github.com/eslint/eslint/blob/main/LICENSE).

## Google sign-in branding

Google, Firebase, and the Google sign-in logo are owned by their respective rights holders. The Google mark identifies the sign-in provider and is not relicensed by this project. Deployers should follow the [Google sign-in branding guidance](https://developers.google.com/identity/branding-guidelines).

## PolyForm license text

The license text comes from the [PolyForm Project](https://polyformproject.org/licenses/noncommercial/1.0.0). Its original wording is preserved. The project copyright notice identifies the software licensor.
