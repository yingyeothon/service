# 잉여톤 — yyt console companion app (`life.yyt.console`)

Android app with three tabs: **앱** lists catalog apps and installs their APKs
directly from the public CDN (the original installer role), **프로젝트** lists
the member's teams and projects, **둘러보기** lists the catalog listings the
caller may read (`GET /catalog/listings?platform=android`). A project opens with three tabs: **이슈**
(read, file, comment on, close and reopen issues), **사이트** and **채널**
(view, create, edit and delete the project's static sites and channels, and
extend a channel by 7 days) — the console's project page on a phone. It talks
only to the console API.

- Sign in: **QR, or the web → app handoff**. The console SPA's _App login_ page mints an API token
  and renders `{"type":"yyt_api_key","apiKey":"yyt_…","server":"<origin>"}`;
  the app scans it, probes the key with `GET /me` (pending members are
  refused) and saves it as a **profile** (server + key + login) in secure
  storage. Several profiles (dev/prod, several accounts) can coexist; the
  app-bar avatar switches, adds (scan another QR) or removes them. The app
  ships no server address at all — the QR carries it. A 401 drops the
  active profile (the token was revoked).
- Handoff (2026-09-29, `todo/49`): the SPA's **Open app** button (Home
  installer card, App login) launches this package through a Chrome
  `intent://` URL whose target is `yytconsole://<console>/app-open?code=hoff_…`
  (`android/app/src/main/AndroidManifest.xml`; since 1.6.1 a custom scheme,
  because Android 12+ hands an `https` target to the browser unless the App
  Link is verified, and a phone that installed the app before the console
  served `/.well-known/assetlinks.json` never re-verifies — the `https`
  `autoVerify` filter remains for plain links). `lib/auth/app_handoff.dart`
  re-validates the URL (allowlisted hosts only — the activity is exported),
  `main.dart` asks before continuing (the host is named), then
  `POST /auth/app-handoff/exchange` turns the 120 s single-use code into a
  `yyt_` token and `AuthState.addProfile` takes it from there. Needs Flutter ≥ 3.44 / Dart ≥ 3.12 (`app_links`). On-device
  checks: Chrome and Samsung Internet, cold and warm start, one task in
  Recents, the Installer fallback with the app uninstalled,
  `adb shell pm get-app-links life.yyt.console` once the fingerprint is in SSM.
- Handoff on iOS (2026-10-20, `todo/76`, decisions _Console app and push on
  iOS_ #9): a Universal Link `https://link{-dev}.yyt.life/app-open?code=hoff_…`
  (`ios/Runner/Runner.entitlements` associated domains: the two link hosts
  only). `AppHandoffLink.tryParse` accepts a link host under `https` only and
  maps it to its console host (`link-dev` → `console-dev`, `link` →
  `console`), so the exchange and the saved profile use the console host.
  iOS has no `yytconsole` URL type (another app could claim the scheme).
  `app_links` delivers the launch link on `uriLinkStream` like a warm one;
  `Info.plist` sets `FlutterDeepLinkingEnabled` to `false`, otherwise Flutter
  would also route the URL, fail (the app has no named routes) and hand a
  Universal Link back to Safari, which loads `/app-open` and burns the code.
  On-device checks are `todo/79`.
- Share links (2026-10-27, `todo/80`, decisions _Catalog share links and
  install bridge_ #7): the app detail hero's **공유** button (team apps only)
  opens a sheet with the public link when the listing is public
  (`GET /catalog/apps/{app}/share-links` → `publicUrl`) and, for a member who
  may publish, **새 링크 만들기** (1/7/30 days, optional team-only label,
  `POST …/share-links`) whose URL is shown once and handed to the system share
  sheet (`share_plus`; no messenger SDK) or copied. Incoming (Android only: intent filters, no iOS Universal
  Link for `/i/`)
  `https|yytconsole://console{-dev}.yyt.life/i/<ref>` links
  (`ShareLink.tryParse` in `lib/auth/app_handoff.dart`; `ref` is an app id or
  `shr_<32 hex>`) open `SharedAppScreen` above whatever is showing, signed in
  or not: it reads `GET /catalog/share/{ref}` without credentials and installs
  the newest `.apk` (Android) or ad-hoc build (iOS) through the normal install
  flow, without subscribing to the app's update notices; a 404 reads "링크를 사용할 수 없습니다". Listing rows get no share action.
- Limits (2026-09-29, `todo/54`, 1.6.2): a **한도** card on the channel detail
  screen and in each team's accordion (`lib/projects/limits_section.dart`,
  `GET /limits?scope=channel:<id>` / `team:<id>`): usage, the effective value
  and the ceiling per key, the grant chip, the pending requests with cancel
  for the requester or an owner, and a request dialog for a seated member
  (`POST /limit-requests`; a stepped key such as `team.projects` is fixed to
  `next`, a lifetime to "no expiry", sizes take `256MiB`/`3GiB`). The
  registry stays on the server — every row carries its unit and values.
  Against a console without `/limits` the card shows a hint, never an error.
- Apps: one request, `GET /catalog/apps?artifacts=summary&platform=android`
  (2026-09-27): every app of every team the caller is seated in, each with
  its newest Android artifact and `applicationIds`, plus `teams` — the
  caller's seat per team, which the detail screen's issues button needs.
  It used to be `GET /teams` and then one request per team in parallel, and
  on Lambda every concurrent request needs a container of its own: a 4-team
  launch waited on two waves of cold containers (7.4 s on dev). One request
  also means one failure answers for all teams — a 5xx shows the retry card
  instead of a partial list. Against an older console that ignores the
  query (no `teams`) the app lists per team, as builds up to 1.5.3 do. Requests time
  out after 20 s. The detail screen still lists artifacts by app id.
  Permission is team membership only, so the app has no permission screen.
- Times: the API sends UTC unix seconds; every screen formats them in the
  device time zone through `lib/format_time.dart`.
- The app detail hero has a `team › project 이슈` button that opens the
  app's project on its issues tab (team/project come from the app view's
  breadcrumb fields; the button is hidden when they are absent).
- Apps tab layout: a grid of small cards (name, description, version, state,
  install button) — 2 columns, 4 on near-square screens at least 600dp wide
  (`appGridColumns`). The detail hero is titled `description (name)`.
- Install verification (`lib/download_install_launch.dart`): after the system
  installer hands control back (`resumed` following a `paused`/`inactive`),
  the package may change for `returnGrace` (30 s) more; then the attempt ends
  as "not completed" instead of staying in progress when the user cancelled,
  missed the prompt, denied the unknown-sources permission or the installer
  failed. Waiting for the installer to return at all is capped at 10 min.
- Projects tab: one accordion per team. Inside: the team discussions (`GET|POST
  /teams/{id}/discussions`, `GET …/{did}` with comments, `POST …/{did}/comments`;
  latest 3 inline, the rest behind "전체 보기"), the team's 5 most recently
  touched issues across every project (`GET /teams/{id}/issues?limit=5`;
  `updatedAt` moves on edit, status change and new comment; "더보기" opens the
  full team list with an open/closed filter), then the plain project list.
  The first team (by name) starts open, the rest closed; toggles are kept in
  secure storage (`projects_expanded_teams`) and restored on the next launch.
- Project screen (`lib/projects/project_screen.dart`): tabs 이슈 / 사이트 /
  채널, opened from a project row (or the app detail's issues button) on the
  issues tab. The screen owns one `ProjectsApi` — server and token captured
  together when it opens — and hands it to every tab and every screen pushed
  from them. Tabs are kept alive (each loads once; pull to refresh), each has
  its own create button, and a banner says when the caller is read-only.
- Permissions: writes need a seat (`owner`/`member`, `Team.canWrite`). An
  unseated platform admin (team role `admin`) reads everything and may also
  extend or delete a channel, as the server allows
  (`Team.canManageChannelLifecycle`); nothing else.
- Issues: `GET /teams/{id}/projects`, `GET|POST /projects/{id}/issues`,
  `GET /projects/{id}/issues/{n}` (with comments), `POST …/{n}/close|reopen`,
  `POST …/{n}/comments`.
- Sites: `GET|POST /projects/{id}/sites`, `GET|PATCH|DELETE /sites/{id}`. A
  row shows the name, the primary link (`domain != null ? (hostUrl ??
  publicUrl) : publicUrl`, docs/decisions.md _Site domains_ §10) and a state
  (배포 중 / 이동 중 / 라이브 / 비어 있음). The create form shows the
  shared-origin warning (`siteSharedOriginWarning`, byte-identical to the
  console's); the detail shows the server's `warning` verbatim, both
  addresses with copy, the name, the current deploy and the last 20 deploys
  (a move deploy reads "이름 이동 → name"). While the site is `busy` it
  re-reads `GET /sites/{id}` every 3 s until it settles (a failed read keeps
  trying), stops on a 404 (the site is gone) and when the screen closes.
  Uploads stay in the web console and `yyt site deploy`; the app never
  uploads.
- Site names (docs/decisions.md _Site domains_): the edit form has a name
  field, sent as `domain` only when changed (blank = `null`, back to a random
  slug), trimmed and lower-cased, with the grammar checked locally as a hint
  (3–32, `[a-z0-9-]`, no leading/trailing or doubled `-`). With a name host
  (`hostSuffix`) the field shows `.{hostSuffix}`; without one it shows the
  path it will take (`g.yyt.life/<name>/`). `PATCH` 200 = saved, 202 = a move
  was queued (the detail then polls). While the site is busy the field is
  locked and `domain` never sent: a busy site's 409 comes after the team's
  one-per-second name slot is spent. The help says a `/{slug}/` build must be
  rebuilt after a rename (`./` works on both hosts, `/` only on the site's
  own). A 409 with `details.reason` `domain_taken`, `domain_cap` (listing
  the team's counted `details.names`) or `domain_cleaning` and a 400 on
  `domain` are shown under the field; a busy-site 409 and a 429 are a
  SnackBar. A server
  without these fields (`domain`, `hostUrl`, `hostSuffix`, `movingTo`, a
  deploy's `moveTo`) reads them as null.
- Channels: `GET|POST /projects/{id}/channels` (`?kind=auth` for the auth
  channel picker), `GET|PATCH|DELETE /channels/{id}`,
  `POST /channels/{id}/extend`. The form (`channel_config_form.dart`, pure
  Dart) is a port of the SPA's `channelForm.ts`: same fields, defaults and
  checks, and the config is always rebuilt from the form because the server
  schemas are strict. An edit sends `name` only when it changed and `config`
  only when a config field changed; an auth provider left on with a blank
  client secret sends `{clientId}` so the stored secret is kept, a provider
  switched off sends `null`. A non-auth kind cannot be created until the
  project has an auth channel. Rotate-secret, the q Redis account and the auth
  doc key stay in the web console.
- One-time credentials: a create that returns one (auth `secret`, topic/match
  `apiKey`; lobby/q have none and open the detail directly) shows it on
  `SecretOnceScreen`. It awaits `FLAG_SECURE` (MethodChannel
  `life.yyt.console/window` in `MainActivity.kt`) before the first frame that
  renders the value and clears it on dispose — the flag covers the whole
  single-activity app. The value is plain text; copy marks the clip sensitive
  and `MainActivity` clears it after 60 s if the primary clip still carries
  that copy's unique label (a timer on the main looper: from Android 10 a
  backgrounded app cannot read the clip's text, so a Dart timer comparing
  it never cleared anything; without the channel the Dart fallback does
  exactly that); leaving asks
  first and replaces the screen with the channel detail, so the value leaves
  the navigation stack. It is never stored or logged: `CreatedChannel` redacts
  its `toString`, and the diagnostics logger redacts 64-hex strings and the
  values of `secret`/`apiKey`/`clientSecret`.
- Listings (docs/decisions.md _Catalog listings_, 1.5.6): the detail screen
  of an app the caller's team owns (`home != null`, not `shared`) carries a
  **게시** panel (`lib/listing/`): `GET /catalog/apps/{id}/listing` (404 =
  not published), `PUT` (publish 201 / edit 200 — the body replaces title,
  summary, tags and audience whole), `DELETE` (unpublish; the viewers go with
  it), `GET|POST …/listing/viewers`, `DELETE …/viewers/{login}`. The form
  checks the server's grammar first (title 1–100 without control characters,
  summary ≤ 2000, tags `[a-z0-9-]{1,32}` × 10, typed as free text split on
  commas/spaces) and puts a 400 under its field; a takedown's 409
  `taken_down` and a 429 (one recorded write per member per 500 ms) are a
  SnackBar. Writes need `Team.canWrite`; a reader sees the panel without
  controls. A shared app (read through someone else's listing) has no panel.
- Errors: the console's `{error:{code,message,details}}` becomes an
  `ApiException` with `details`, `reason` (`details.reason`) and
  `fieldErrors` (a 400's `[{path,message}]`); the Korean message is chosen by
  reason, then code, then status.
- Update notices (`todo/56` P3, 1.6.3, docs/push.md _Console app_): see
  _Update notices_ below.
- Pre-release builds (`life.yyt.catalog`, the legacy vendor id before it) are
  abandoned; install this package fresh. The launcher icon is
  `assets/icon.png` (`dart run flutter_launcher_icons`).

## Release ("배포")

1. Bump the patch version in `pubspec.yaml` (`version: x.y.z+build`, both
   numbers).
2. `flutter analyze && flutter test`, then build with the Firebase defines
   (`android/key.properties` must be present — the release keystore lives with
   the operator, outside the repo; the define file is what switches update
   notices on, see _Build_). The same APK goes to both catalogs.

   ```sh
   flutter build apk --release \
     --dart-define-from-file=../../local/console-app/firebase.prod.json
   ```

   Then check the APK, before any upload. A build without the define file
   compiles, signs and runs with notices off, so a forgotten flag is silent.
   The sender id is read from the gitignored file into a variable and only
   counted — never echo it or paste it anywhere tracked:

   ```sh
   apk=build/app/outputs/flutter-apk/app-release.apk
   sender=$(jq -r '.FIREBASE_SENDER_ID // empty' ../../local/console-app/firebase.prod.json)
   # Built with the config: a count above 0 (0 = built without the file).
   [ -n "$sender" ] && unzip -p "$apk" lib/arm64-v8a/libapp.so | strings | grep -cF -- "$sender"
   # Signed with the release key, not the debug fallback: CN=yyt.life.
   "$ANDROID_HOME"/build-tools/*/apksigner verify --print-certs "$apk" | grep 'certificate DN'
   # The version of step 1.
   "$ANDROID_HOME"/build-tools/*/aapt dump badging "$apk" | grep -o "version[A-Za-z]*='[^']*'"
   ```

   (With several build-tools versions installed, name one instead of `*`.)
   Do not rebuild without the flag afterwards: the APK that passed is the one
   to upload. On a device, the profile menu's last line says the same thing:
   `알림: 켜짐`, or `알림: 꺼짐(빌드에 설정 없음)` for a build without the file.

3. Upload with the repo-built CLI, to dev then prod:

   ```sh
   (cd ../../cli && go build -o yyt ./cmd/yyt)
   ../../cli/yyt --profile dev --team platform --project console catalog artifact upload console \
     build/app/outputs/flutter-apk/app-release.apk --platform android \
     --version <pubspec version> --tag build_type=release \
     --tag application_id=life.yyt.console --tag title=잉여톤
   ../../cli/yyt --profile prod --team platform --project console catalog artifact upload console \
     build/app/outputs/flutter-apk/app-release.apk --platform android \
     --version <pubspec version> --tag build_type=release \
     --tag application_id=life.yyt.console --tag title=잉여톤
   ```

4. Confirm `GET /catalog/installer/downloads` (newest build per platform)
   shows the new version in its platform's row on both stages; devices
   running the previous build show the update banner. Upload only the release
   APK and the ad-hoc IPA to this app: a later `.debug` APK or AAB would
   become the Android row and hide the update.

### iOS (ad-hoc, built on a Mac)

The iOS target (`ios/`, bundle id `life.yyt.console`, iOS 15.5+) is
distributed ad hoc through the catalog: the app and the web open the IPA's
`itms-services` install link (docs/decisions.md _Console app and push on iOS_).
This Linux host cannot build it; build on the Mac with Xcode and Flutter.

**Through Builda (the usual way).** The operator's Builda runs the `ios-build`
job on the Mac agent. Project `yyt-service/apps/console-app` (a clone of this
repo under the agent workspace, with the two gitignored inputs of step 1 in its
`local/console-app/`), action `ad-hoc`. The catalog option's
`upload_profiles: dev prod` reaches `tools/build_ios.sh` as
`BUILDA_PARAM_PROJECT_UPLOAD_PROFILES`, so one run uploads the same IPA to both
catalogs, tagged `build=builda-ios-<run id>`. The job fast-forwards the clone,
refuses a dirty worktree, and commits and pushes whatever the build changed
(a `Podfile.lock`, say) as "Build on macOS". The clone therefore keeps this
repo's git hooks (`core.hooksPath scripts/git-hooks`, `gitleaks`,
`local/identifiers.txt`). Push the version bump before queueing the run, so the
IPA carries the APK's version. The manual steps below are the same build by
hand.

1. On the Mac: a clone of this repo at the commit to ship, plus the gitignored
   inputs copied next to it — `local/console-app/firebase.prod.json` (push
   defines, as for Android) and `local/console-app/ios.env` with
   `IOS_TEAM_ID=<team>`. The team id is an identifier: it never enters the
   repo, `ios/build.env` or the export plists; the build script injects it
   (`FLUTTER_XCODE_DEVELOPMENT_TEAM`, a temporary export plist).
2. Compile check without signing (no Apple portal needed):

   ```sh
   flutter build ios --release --no-codesign \
     --dart-define-from-file=../../local/console-app/firebase.prod.json
   ```

3. Signed ad-hoc IPA (needs the App ID, the test devices and an ad-hoc
   profile on the Mac): `make ios-ipa` (= `tools/build_ios.sh ad-hoc`). The IPA
   lands in `build/ios/ipa/`. The archive step signs automatically and needs
   an Apple account in Xcode > Settings > Accounts; without one it picks the
   wildcard team profile, which lacks Push and Associated Domains. A
   `FLUTTER_XCODE_*` manual-signing override does not help (it reaches the
   Pods/SPM targets too); a temporary manual-signing block in
   `ios/Flutter/Release.xcconfig` (Runner only) does. A device added to the
   ad-hoc profile needs a rebuild: the IPA embeds the profile's device list.
   Check it before any upload:

   ```sh
   unzip -oq build/ios/ipa/*.ipa -d /tmp/ipa
   codesign -d --entitlements :- /tmp/ipa/Payload/Runner.app
   security cms -D -i /tmp/ipa/Payload/Runner.app/embedded.mobileprovision \
     | plutil -extract ProvisionedDevices raw -o - - | head
   ```

4. Upload (same version as the APK of the release):

   ```sh
   yyt --profile <dev|prod> --team platform --project console \
     catalog artifact upload ios console build/ios/ipa/<name>.ipa \
     --version <x.y.z+build> --bundle-id life.yyt.console --build-number <build> \
     --distribution-method ad-hoc --minimum-os-version 15.5 --tag title=잉여톤
   ```

   `YYT_PROFILE=<dev|prod> tools/build_ios.sh upload-ad-hoc` runs the same
   upload from the recorded build manifest (`YYT_PROFILES="dev prod"` uploads
   to both, in order).

On iOS the app cannot see what is installed: an install opens the system
installer through the manifest link, and the app keeps a device-local ledger
of what it asked to install ("설치 요청됨(확인 불가)"). The catalog list
defaults to this device's platform and has an iOS / Android / 전체 switch.

## Build

```sh
flutter pub get
flutter test
flutter build apk --release
```

Release signing reads `android/key.properties` (gitignored); the release
keystore and that file live outside the repo with the operator. Without it the
release build falls back to the debug key for local checks.

Update notices need the Firebase project's values at build time: project id
and sender id, plus each platform's own app id and API key
(`FIREBASE_APP_ID`/`FIREBASE_API_KEY` for Android,
`FIREBASE_IOS_APP_ID`/`FIREBASE_IOS_API_KEY` for iOS — the `GOOGLE_APP_ID`
and `API_KEY` of the iOS app's `GoogleService-Info.plist`). They are not in
the repo — no `google-services.json`, no `GoogleService-Info.plist`, no
Google Services Gradle plugin:

```sh
# keys: firebase.example.json; the real file is gitignored (repo local/)
flutter build apk --release \
  --dart-define-from-file=../../local/console-app/firebase.prod.json
```

Without the flag (CI, a contributor, `flutter test`) the build is the same app
with push switched off: Firebase is never initialised, nothing is asked of the
user and nothing is stored. A partial file counts as none, per platform: a
file without the two iOS values builds an iOS app with push off.

## Update notices

New builds of a catalog app installed on this device arrive as one
notification per burst of uploads, naming the app, the version and the builds
(the server composes it; docs/push.md _Console app_). **Prod only**: the app is
registered in one Firebase project, the prod pool's first; signed in to dev it
receives nothing.

- `lib/push/push_service.dart` is the whole feature behind one class;
  `PushMessaging` is its transport interface (Firebase in
  `firebase_push_messaging.dart`, a fake in tests), `PushConfig` reads the
  defines.
- Topics: every app view carries the server's `topic`. After a list loads
  (the app tab, and the browse tab once visited), the app follows the topic
  of each app that is **installed** and drops the ones no list reports
  installed any more. The followed set is kept in secure storage
  (`push_topics`), so a launch sends only the difference. Removing or
  switching the profile unsubscribes everything. Only names shaped
  `yyt.catalog.<stage>.<appId>` are followed; anything else a server names
  is ignored.
- Unconfirmed operations: the FCM SDK keeps a failed or timed-out (15 s)
  request queued and may complete it later. So every topic is recorded as
  _pending_ before its call and stays known until the transport confirms a
  subscribe (it becomes followed) or an unsubscribe (it is forgotten);
  sign-out, a profile switch and an uninstall unsubscribe followed and
  pending topics alike, and whatever is left is retried by the next load or
  launch.
- Browse tab: when an earlier launch followed an app through it, the launch
  reads the listings once after the app list (before the self-update check,
  so still one request at a time) — an app removed in Android settings stops
  being followed without a visit to the tab. A launch that follows nothing
  there sends no such request.
- Self-heal: on an FCM token refresh, and once every 7 days, nothing counts
  as confirmed and the wanted topics are subscribed again (a no-op when they
  still are), so a restored or reset installation converges.
- Permission (Android 13+, iOS — alert, badge, sound): asked once, the first time a loaded list has an
  installed app to follow — never at launch, on the sign-in screen, or
  against a console that names no topic. The flag (`push_permission_asked`)
  is written when the prompt returns, so an answer is not asked again while
  a prompt the app was killed under is; topics are followed either way, so
  an open app still shows notices.
- Build state: the profile menu ends with `알림: 켜짐` or
  `알림: 꺼짐(빌드에 설정 없음)` (`PushConfig.fromBuild.isCompleteOnThisDevice`:
  this platform's app id and API key are both in the build).
- iOS: the same Firebase project holds an iOS app (`life.yyt.console`)
  registered by the owner, who also uploads the APNs key there. A topic
  operation waits for iOS to hand Firebase the APNs token (ten reads a second
  apart, one wait shared by the operations of a sync); without one it fails
  and stays pending for the next sync.
  The followed apps are those of the install ledger (each entry keeps the
  server's topic), whatever the list's platform filter — iOS cannot report
  what is installed. The ledger is device-wide: every profile follows its
  entries. A foreground message is the SnackBar only, as on Android. `ios/Runner/Runner.entitlements`
  carries `aps-environment` (`development` in the file; the ad-hoc export's
  profile decides the signed value) and `Info.plist` the
  `remote-notification` background mode.
- Background / closed: Android shows the notification (channel _앱 업데이트_,
  created in `MainActivity`). The title is the app's name for a publicly
  listed app and `앱 업데이트` otherwise; the body is the version. A tap opens
  that app's detail screen — after the first list load on a cold start
  (`getInitialMessage`), reading the lists again when the loaded one does not
  show the announced version yet.
- Foreground: a SnackBar (`<name> 새 버전 <version>` and, since 1.6.4+30,
  the burst's builds from `data.builds` on the next line — `<name> 업데이트`
  over one line per version when the burst has several; text in
  `foregroundNoticeText`, action _보기_) and a reload of the app tab; no
  local-notification plugin.
- Dropped silently: a message whose `data.kind` is not `catalog`, or whose
  topic is not one the active profile's server named for that app (another
  stage, another profile, an app not followed).

## Self-update

Once the first list load has ended (loaded or failed; at most 30 s after
launch) the signed-in app asks `GET /catalog/installer/downloads` for the
highest-versioned Android build whose `applicationId` is the running package
(a `.debug` build is never offered the release APK; rows without the id, from
an older console, are accepted) and, when that is newer than
`package_info_plus` reports (`lib/self_update_check.dart`, build suffix aware,
unparseable versions hidden), shows a banner above both tabs with an *업데이트*
button that runs the normal install flow (`lib/self_update_banner.dart`). Any
failure of the route (no installer configured, team not admin-locked, pending
seat, offline) just hides the banner; dismiss lasts until the next launch.
The check waits for the list so a launch sends one request at a time (a
concurrent one would need a second, cold, Lambda container), and it shares
the list's HTTP client, so it rides the same connection. The banner keeps
one widget tree whether it shows or not: swapping the tab body for a
`Column` rebuilt the app list, and with it the list load.

## Distribute

The installer is distributed through the catalog itself:

```sh
yyt --profile dev --team platform --project console catalog artifact upload console \
  build/app/outputs/flutter-apk/app-release.apk \
  --platform android --version <pubspec version> \
  --tag build_type=release --tag application_id=life.yyt.console --tag title=잉여톤
```
