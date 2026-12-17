# iPhone app with SideStore

There's no App Store build: Apple doesn't take apps that download from
YouTube. The mobile workflow in
[RafitolMG/musa-releases](https://github.com/RafitolMG/musa-releases) builds an
unsigned `YTDL-ios.ipa` from the same Capacitor project as the APK and
publishes it in the release there, and [SideStore](https://sidestore.io) signs
it on the phone with the user's own Apple ID. A free Apple ID is enough.

## Installing

1. Install SideStore following [its guide](https://docs.sidestore.io). It
   needs a computer once, to make the pairing file; after that everything
   happens on the phone.
2. Open https://ytdl.rafitolmg.dev/app on the iPhone and tap «Add to SideStore»
   (`sidestore://source?url=…/api/app/sidestore.json`), or add that URL by hand
   under Sources.
3. Install MUSA **from the source's page in SideStore**. SideStore only links
   an installed app to a source when it was installed from that source; an
   app opened from a file or an install link counts as sideloaded and never
   shows updates. If that happened, installing it once from the source keeps
   its data and fixes it.

## Updates

SideStore reads the source on its own (background refresh) and notifies when
there's a new version, which then shows under My Apps with an Update button.
It never installs by itself. The app also says so when it starts and sends
the user to SideStore from the notice or from Settings.

What has to hold for SideStore to take a release:

- The source's `version` equals the app's `CFBundleShortVersionString`. The
  workflow builds with `MARKETING_VERSION` from the tag, so it always does.
- The `.ipa`'s sha256 matches the one in the source (taken from the GitHub
  asset digest).
- Versions are strictly X.Y.Z: a new build of the same version isn't an
  update.

## Limits of a free Apple ID

- The signature lasts 7 days. SideStore renews it in the background with its
  local VPN on; if it lapses the app won't open until SideStore refreshes it,
  and nothing is lost.
- 3 apps signed at once, SideStore included.
- 10 App IDs a week. MUSA has no extensions, so it uses one.
