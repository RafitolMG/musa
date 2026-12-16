# Android release & signing

How the release APK is built and signed, and how to set up + **back up** the
signing key. `applicationId` is `com.rafitol.ytdownloader`.

> ⚠️ **Losing the keystore = you can never update the app again.** A new keystore
> produces a different signature, which Android (and any store) rejects as a
> different app. Back it up the moment you create it (see below).

## 1. Releasing

1. Set the new `version` in `frontend/package.json` (`X.Y.Z`, `Y` and `Z` under
   100). `app/build.gradle` takes `versionName` from there and makes
   `versionCode` `X*10000 + Y*100 + Z`; there's nothing to edit in Gradle.
2. Commit, tag `mobile-vX.Y.Z` and push the tag to this repo (RafitolMG/musa).

The build doesn't run here: the tag starts the mobile workflow in
[RafitolMG/musa-releases](https://github.com/RafitolMG/musa-releases), the
public repo the releases are published in. It checks out this repo at the tag,
checks that the tag matches `package.json`, builds the web assets with
`npm run build:mobile`, runs `cap sync`, builds the release APK signed with the
key in musa-releases' secrets, checks it with `apksigner verify` and publishes
it as `YTDL-android.apk` in the musa-releases release (see
`docs/app-updates.md`). The installed apps find it on their own.

Pushes that touch the native project get a build there too, just to check that
it builds; only tags get published. How the two repos fit together is in
`docs/releases.md`.

## 2. The signing key

There is no release keystore yet. The APKs installed so far are signed with the
debug key in `~/.config/.android/debug.keystore` (cert SHA-256
`FE:B5:23:7D:72:A9:F4:01:…`, `C=US, O=Android, CN=Android Debug`, alias
`androiddebugkey`, passwords `android`; not `~/.android/debug.keystore`, which is
a different key). Android only installs an update signed with the same key as the
installed app, so either that debug key goes into the secrets and the installed
apps keep updating themselves, or a new keystore is created (below) and each
installed app has to be uninstalled once and installed again from `/app`.

### Create a keystore

```sh
keytool -genkey -v \
  -keystore ytdownloader-release.jks \
  -alias ytdownloader \
  -keyalg RSA -keysize 2048 -validity 10000
```

Store it **outside** the repo (`*.jks` / `*.keystore` / `keystore.properties` are
gitignored under `frontend/android/`, but don't rely on that — keep the file
elsewhere). Immediately copy it to at least two durable locations (password
manager attachment, encrypted backup, etc.) and record the store/key passwords
and the alias next to it.

### Put it in the musa-releases secrets

The signing secrets live in RafitolMG/musa-releases, where the APK is built,
not in this repo:

```sh
base64 -w0 ytdownloader-release.jks | gh secret set ANDROID_KEYSTORE_BASE64 -R RafitolMG/musa-releases
gh secret set ANDROID_KEYSTORE_PASSWORD -R RafitolMG/musa-releases   # prompts for the value
gh secret set ANDROID_KEY_ALIAS -R RafitolMG/musa-releases
gh secret set ANDROID_KEY_PASSWORD -R RafitolMG/musa-releases
```

The workflow decodes the keystore into the runner's temp dir and writes
`keystore.properties` there for Gradle. A `mobile-v*` tag without these four
secrets fails instead of publishing an unsigned APK.

## 3. Building locally

```sh
cd frontend
npm run cap:sync   # = build:mobile (mode capacitor, loads VITE_API_BASE) + cap sync
cd android
./gradlew assembleRelease   # JDK 21
```

Always use the capacitor mode — a plain `npm run build` ships a config that
breaks login (HTML-as-JSON error) on device.

With `frontend/android/keystore.properties` (gitignored) the APK comes out signed
as `app/build/outputs/apk/release/app-release.apk`; without it, unsigned as
`app-release-unsigned.apk`. A relative `storeFile` is relative to
`frontend/android/`.

```properties
storeFile=/absolute/path/to/ytdownloader-release.jks
storePassword=…
keyAlias=ytdownloader
keyPassword=…
```

`-PappVersion=1.2.3` builds as another version without touching `package.json`,
e.g. to test an update.

## 4. Updates on the phone

The app downloads the new APK into its cache and installs it with
PackageInstaller (`AppUpdaterPlugin.java`). The first time, the user has to allow
MUSA to install apps; the plugin opens that settings screen. From then on,
Android 12+ updates it without asking as long as the new APK targets a recent
enough SDK (34+ on Android 16) and it isn't the second update in 30 seconds;
otherwise the system shows its usual "Do you want to update this app?". On phones
with Google Play Protect, a new APK Google hasn't seen may get Play Protect's "App
scan recommended" first ("More details" → "Install without scanning").

To test it, debug builds also download over plain http, so an emulator can fetch
the APK from the host at `10.0.2.2`.

## Notes

- Release builds run R8 (`minifyEnabled` + `shrinkResources`): the APK drops
  from ~4.0 MB to ~1.8 MB. Capacitor finds plugins by reflection, so
  `app/proguard-rules.pro` keeps every plugin class; a new native plugin from a
  package outside `com.rafitol.ytdownloader`, `com.getcapacitor`,
  `com.capacitorjs`, `io.ionic` or `io.github.jofr` needs its own `-keep` line
  there, or it fails at runtime only in release builds.
- Offline audio (`files/offline/`) is excluded from Android backup and device
  transfer (`res/xml/backup_rules.xml`, `data_extraction_rules.xml`).
- Each permission in the manifest says why it's there — keep it minimal.
- `androidScheme: 'https'` means no cleartext traffic; the backend must be HTTPS.
