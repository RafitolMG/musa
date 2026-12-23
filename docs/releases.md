# Releases

The code lives here, in RafitolMG/musa, which is private. The installers are
published in [RafitolMG/musa-releases](https://github.com/RafitolMG/musa-releases),
which is public: the apps and the site download from it, and its Actions minutes
are free, while in a private repo macOS counts tenfold (a desktop and a phone
build came to ~350 minutes of the 2000 a month).

So the builds run there, from this code:

- `.github/workflows/desktop.yml` and `mobile.yml` here only ask musa-releases
  for a build (`repository_dispatch`) with the commit, the branch or tag, and
  the tag to publish when there is one.
- Its workflows of the same name check this repo out at that commit with a
  read-only deploy key, build, and for a tag publish the release there.

Every push that touches `desktop/` or the native mobile projects gets a check
build; only tags get published.

## Putting out a version

1. Bump the version in its own commit: `desktop/Cargo.toml` and
   `desktop/Cargo.lock` for the desktop app, `frontend/package.json` and
   `frontend/package-lock.json` for the phones.
2. Merge to main as usual.
3. Tag that commit `desktop-vX.Y.Z` or `mobile-vX.Y.Z` and push the tag. The
   build checks that the tag matches the version.
4. Follow it with `gh run list -R RafitolMG/musa-releases`. When GitHub has no
   Apple Silicon Mac for the iOS or macOS job it cancels it after ~15 minutes,
   and the same build runs again on an Intel Mac (`build · ios (intel)`,
   `build · macos (intel)`, about twice as slow). The release goes out all the
   same, but the run shows as cancelled: check `gh release list` rather than
   its colour. Only if the Intel one is cancelled too:
   `gh run rerun <id> --failed -R RafitolMG/musa-releases`.

Desktop releases are marked Latest (the site links to `latest/download/`), phone
releases are not. Before a new tag, let the previous release finish: the last
one published as Latest stays Latest.

A build can also be started by hand, from any branch, tag or commit:

```sh
gh workflow run desktop.yml -R RafitolMG/musa-releases -f ref=develop
gh workflow run mobile.yml -R RafitolMG/musa-releases -f ref=mobile-v1.0.4 -f release=true
```

## Secrets

| Repo | Secret | What |
|---|---|---|
| musa | `RELEASES_DISPATCH_TOKEN` | Fine-grained token with access to musa-releases only, Contents: read and write (what `repository_dispatch` asks for). |
| musa-releases | `SOURCE_DEPLOY_KEY` | Private half of the read-only deploy key "musa-releases builds" of this repo. |
| musa-releases | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | The APK signing key (docs/android-release.md). |

## Things to keep in mind

- The build logs in musa-releases are public. They show file names and compiler
  messages, and a compiler warning quotes the line it's about, but not the code.
- The desktop app uses Slint under its royalty-free license, whose condition is
  the "Made with Slint" badge on the public page the binaries are downloaded
  from: the README of musa-releases. It has to stay there.
- Installs older than desktop 1.0.9 and mobile 1.0.3 only download from
  RafitolMG/ytDownloader, the old name of this repo, which now leads to a private
  repo. They can't update themselves anymore: reinstall them from /app.
