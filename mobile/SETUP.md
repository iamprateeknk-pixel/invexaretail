# Mobile setup

Point the app at an API with:

```bash
flutter run --dart-define=INVEXA_ENV=development --dart-define=INVEXA_API_BASE=http://127.0.0.1:4000
```

See [the mobile README](README.md#run-locally) for workspace configuration and
the defines required by staging builds.

Seed/demo logins are created by the API seed (`api/prisma/seed.ts`, or the
API's in-memory seed mode when `DATABASE_URL` is unset). Their password is
whatever you set in the `SEED_PASSWORD` environment variable — see
`api/.env.example` and `DEVELOPMENT_SETUP.md`. The password is deliberately
not printed in this document.

## iOS

Needs a Mac with Xcode for local runs (`flutter run -d ios`). For signed
release builds in CI, add these repository secrets (Settings → Secrets and
variables → Actions), then run the "Build Invexa Retail iOS release" workflow:

| Secret | What it is |
|---|---|
| `IOS_CERTIFICATE_P12_BASE64` | Apple Distribution certificate exported from Keychain as `.p12`, then `base64 -i cert.p12` |
| `IOS_CERTIFICATE_PASSWORD` | the password set when exporting that `.p12` |
| `IOS_PROVISIONING_PROFILE_BASE64` | App Store provisioning profile for `com.invexaretail.invexaretailMobile`, base64 |
| `IOS_TEAM_ID` | 10-character Team ID from developer.apple.com → Membership |

Upload the signed `.ipa` artifact to TestFlight/App Store Connect with
Transporter. Manual runs require signing by default and fail if the four
secrets are absent. Pull requests always build unsigned. A `main` run with
none of the four secrets produces an explicitly unsigned artifact.

## iOS without an Apple Developer account

For an unsigned manual build, clear **Require an installable signed IPA** in
the workflow inputs. Without the four signing secrets the workflow uploads an
**unsigned** `InvexaRetail-iOS-<version>-unsigned.ipa` artifact (Actions → the
"Build Invexa Retail iOS release" run → Artifacts). iOS will not install an
unsigned app, so re-sign it with a free Apple ID:

1. Install [Sideloadly](https://sideloadly.io) (Windows or macOS) or AltStore.
2. Connect the iPhone by USB, drop the `.ipa` in, sign in with your Apple ID.
3. On the iPhone: Settings → General → VPN & Device Management → trust the
   developer profile, then open Invexa Retail.

Limits of a free Apple ID: the signature expires after **7 days** (re-sign to
keep using it) and works on at most **3 devices**. Fine for testing; for staff
use either the paid account above or the web app:

**Web app on iPhone (no account, no expiry):** open `https://invexaretail.com` in
Safari → Share → **Add to Home Screen**. It installs with its icon and runs
full-screen (it is a PWA: `web/public/manifest.webmanifest` + service worker).

## Windows

`flutter run -d windows` needs Windows 10/11 with Visual Studio 2022 and the
"Desktop development with C++" workload. The in-app workspace and Control
Panel use the Microsoft Edge WebView2 Runtime, preinstalled on Windows 11 and
current Windows 10; on a PC without it the app shows a message asking to install it. CI needs no secrets. Optional code
signing (removes the SmartScreen "Unknown publisher" warning): set
`WINDOWS_CERTIFICATE_PFX_BASE64` and `WINDOWS_CERTIFICATE_PASSWORD`. Manual
runs require signing by default. Clear **Require signed Windows packages**
for an unsigned packaging rehearsal. Pull requests always package unsigned.

A Windows staging build uses the configured staging workspace origin for
sign-in. Set `INVEXA_CONTROL_PANEL_URL` to the staging Control Panel HTTPS
origin to enable that surface in the build. It stays unavailable when that
define is omitted.

## Staging packages in GitHub Actions

Set the Actions variables `INVEXA_STAGING_API_ORIGIN` and
`INVEXA_STAGING_WEB_ORIGIN` to the staging HTTPS origins. Set
`INVEXA_STAGING_CONTROL_ORIGIN` if the staging Control Panel should be
available. Run the platform's workflow manually on the candidate branch and
choose **staging** under **API and workspace target**. The build validates the
origins before packaging. It rejects missing required origins and known
production hosts. The Actions artifact name ends in `-staging`, and its
manifest records `buildTarget` as `staging`.

Staging packages use the same platform application identifiers as production
packages. All three manual staging builds require signing credentials.
Install them on dedicated test devices and keep them in internal distribution.
Select a package with a
`production` build target for public release.

## Signed staging device acceptance

Pull-request CI launched the verified Android APK in an emulator with airplane
mode enabled and Wi-Fi disabled. CI also launched development builds on an
iPhone Simulator and a Windows runner. All three checks verified that the app
process stayed up for eight seconds. [Android emulator run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46361982313/job/141658970083) · [iPhone Simulator run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46357040786/job/141643566128) · [Windows run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46358121399/job/141646883331)

Run the same candidate on Android, iOS, and Windows using dedicated test
devices and staging accounts. Record the device model, OS version, package
hash, app build, and API release alongside each result.

1. Verify the package signature, install the app, and sign in. Check that the
   native and embedded workspace surfaces use the same staging account.
2. Create a permitted count or warehouse command while offline. Force-close
   the app, reopen it offline, and confirm the queued command and cached data
   remain available. Upgrade from the previous supported build and recheck
   the queue before reconnecting.
3. Reconnect and verify the queue drains. Compare the request ID with the
   server receipt and stock journal. Retrying the same request should recover
   the receipt without another stock movement.
4. Repeat with a stale revision and with a policy revoked after capture.
   Confirm Sync Center exposes the rejection and that stock stays unchanged.
5. On Android and iOS, test camera permission denial and recovery. On Windows,
   test manual entry with the keyboard and the workspace in WebView2.
6. On Windows, configure the USB scanner to append Enter. Open the scan
   screen and confirm the first scan submits without clicking the field.
   Print the item's label and scan
   the printed barcode back into lookup. Repeat with the printer unavailable
   and confirm the same label can be retried after reconnecting the printer.

Record each case as passed, failed, or pending in the release evidence.
Keep test credentials and customer data out of screenshots and logs.

If the offline store fails to open after an update, restart once and contact
support if the error remains. Clearing app data can remove commands that have
yet to sync. The legacy JSON upgrade keeps the original on an import failure
and resumes an interrupted replacement on the next launch.

The app encrypts the offline SQLite store on first launch using a key held in
platform secure storage. Hosted CI verified that the installed Android APK,
iPhone Simulator build, and Windows development build created encrypted
database files. [Android run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46366755936/job/141674140052) · [iPhone Simulator run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46366756117/job/141674141795) · [Windows run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46366756117/job/141674141369)

Verify the upgrade with queued work present before
rolling it out. Treat this as a forward-only app upgrade. An older build may
reset a store it cannot read, so keep the installed candidate and use a forward
fix if offline storage needs recovery after rollout.

Android schedules network-constrained sync with WorkManager. The worker uses
the saved access session and the original command IDs for eligible offline
commands. If the session has expired or the first queued item needs the
foreground workflow, open the app to continue. Android chooses when to run
scheduled work. The hosted Android emulator verified scheduler registration
after installing the APK. Verify background replay and sign-out on a signed
test build. [Android WorkManager registration](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46445897611/job/141943102378)

iOS requests an OS-managed background processing task when eligible work is
saved. It uses a device-only Keychain entry containing the access token. The
refresh token stays in foreground-only secure storage. Verify scheduling and
replay on a signed iPhone after locking the device and restoring connectivity.
iOS decides when to run the task and can defer it after an app force-quit.
Xcode 26.2 built and packaged the unsigned device IPA in hosted CI. [iOS package run](https://github.com/iamprateeknk-pixel/invexaretail/actions/runs/46449524387/job/141955895965)

# Release artifact verification

Android, iOS, and Windows artifact archives include `release-manifest.json`
and `flutter-dependencies.json`. The latter is the dependency graph Flutter
resolved from the committed lockfile, including entries marked as development
dependencies. Its hash is verified alongside the package files.
Extract the archive and pass the manifest, full commit from the chosen workflow
run, platform, signing mode, and all listed files to the verifier.

```text
node mobile/scripts/verify-release.mjs <manifest.json> <full-commit> <platform> <release-or-unsigned> [--staging] <artifact> [other-artifacts] <flutter-dependencies.json>
```

The verifier compares every file's size and SHA-256 hash and fails if an artifact
is missing or changed. Get the expected commit from GitHub Actions independently
of the downloaded archive. Use the platform's signature checks for publisher identity.

Signed builds check signatures before publishing the manifest. Android checks
the APK and app bundle against the release key. Android CI also compares the
APK and app bundle package names and versions with the build. It also checks
the app bundle archive using a pinned, checksum-verified Bundletool release.
iOS checks the device target,
bundle identifier and version in both exported packages, plus the signature
and team for signed builds. Windows checks Authenticode signatures and timestamps.
Installation and store acceptance still require device and distribution tests.
The Windows workflow checks both the ZIP and the installed files against the
Flutter build. It also runs the silent installer and uninstaller in a
temporary directory on the hosted runner.
Both the executable and installer must carry the release version and build
number in their Windows file properties.
