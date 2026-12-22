# Devices (MUSA Connect)

Choose where the music plays, and control it from any other device of the same
account: the web app, the Android and iOS apps and the desktop app.

The model is Spotify Connect's, with a different transport. Spotify pushes the
whole account state to every device on each change and rebuilds the
destination's queue on transfer, so the destination starts cold. Here:

- there is one socket per device, used both ways;
- small events carry the state, and position is an anchor on a shared clock;
- the destination loads before the source stops.

The backend is a single process, so the hub lives in memory (`src/connect.py`).
Nothing is written to SQLite in this version.

Scope of this version:

1. **Core:**
   - the device list;
   - remote control: play, pause, next, prev, seek, volume, shuffle, repeat, play a list, add to the queue;
   - seeing what plays elsewhere.
2. **Transfer:** queue, position and the listen in progress move to another device, with preloading.

Left for later: the remote queue view and editing (reorder, remove, jump), and
"continue listening" (keeping the last state of a device that went away).

## Terms

- **Device**: one app install.
  - **Web**: one per browser, not per tab. Its id lives in `localStorage` (`musa.device`), shared by every tab.
  - **Android and iOS apps**: they keep their id the same way, since the WebView has its own storage.
  - **Desktop**: keeps its id in its settings file.
- The "most recent connection" of a device is the one whose `hello` came last.
  - The id is a random UUID, created once. Ids are scoped by user on the server, so they never collide across accounts.
- **Connection** (`conn`): one socket.
  - **Web**: a tab is one connection; its id is the tab id kept in `sessionStorage`, so a reload keeps it.
  - **Other devices**: one connection, with an id that is random per app run.
  - A device may have several connections (several tabs). It is listed while it has at least one.
- **Active device**: the one whose player owns playback for the account, playing or paused. There is at most one per user.
  - Its **primary connection** is the one that took it: the tab that plays.
  - `epoch` counts changes of active device. It starts at 0 and only goes up while the server runs.
- **Controller**: any connection that is not the active device's primary one.

## Connection

`GET /ws/connect` (WebSocket).

**Authentication.** As `/ws/progress`, the server accepts either credential:
- the `ytdl_session` cookie (web, desktop);
- a stream-scoped media token in `?mt=` (Android and iOS apps, through `wsUrl()`).

**Origin.** A cookie-authenticated socket with an `Origin` header must come from:
- the same host as the request, or
- `FRONTEND_ORIGIN`.

Anything else closes with **4403**. A connection without `Origin` (desktop) and
an `mt` connection are not checked, since the token itself is the proof. With
`DEV_AUTH_BYPASS` (local dev, the e2e stacks) nothing is checked.

**Session.** The server looks up the session again every 5 minutes; if it is gone, it
closes with **4401**. A client closed with 4401 or 4403 does not reconnect until
the user signs in again.

Refused sockets are accepted first and closed right away, so the client gets
the code: a browser sees only 1006 for a refused handshake.

**Close codes:**

| Code | Meaning | Client |
|---|---|---|
| 4401 | not signed in / session gone | stop; reconnect after a new sign-in |
| 4403 | origin refused | stop |
| 4400 | protocol error (no `hello` in 10 s, bad message) | reconnect with backoff |
| 4408 | idle: nothing received for 50 s | reconnect with backoff |
| 4409 | the same `conn` opened another socket | stop (that other one is it) |
| 1013 | the sign-in service is down; the session may be fine | reconnect with backoff |
| 1012 | the hub was reset (only the e2e backend does it) | reconnect with backoff |

Any other code, or a dropped connection, means reconnect with backoff.

**Reconnecting.** Clients reconnect with backoff of 1, 2, 4, 8, 16 and then 30
seconds, plus up to 20% of random jitter, and reset it after a `welcome`.

**4409.** When a `hello` brings a `conn` that already has a socket open, the
older socket is closed with 4409 and the new one takes its place: the same
position in its device, and the primary role if it had it, with the same epoch.
Commands and transfers addressed to that `conn` go on with the new socket.

**Messages.** All messages are JSON text frames with a `type`. Unknown types,
and unknown fields, are ignored, which keeps the protocol open to additions.
`proto` is 1.

A bad message closes with 4400: a binary frame, anything that isn't a JSON
object with a string `type`, a first message other than a valid `hello`, and a
`cmd` or `transfer` without a string `id` (there is nothing to answer). A `cmd`
or `transfer` with an `id` but a bad `to`, `action` or `play` is answered with
`bad_arg` instead. Ids (`conn`, `device.id`, `cmd` and `transfer` ids) are
1 to 64 characters.

**Size limits** (in UTF-8 bytes):
- 2 MiB for a frame that carries a snapshot (`handoff`, a `cmd` with `load`);
- 32 KiB for any other frame.

Larger frames close the socket with 4400.

### hello → welcome

The client's first message, within 10 s:

```json
{"type": "hello", "proto": 1, "conn": "c1f…",
 "device": {"id": "8b2…", "name": "Firefox · Linux", "kind": "web"},
 "caps": {"volume": true, "transfer": true}}
```

**`kind`:** one of `web`, `android`, `ios` or `desktop`.

**`name`:** chosen by the client.
- Web: browser · OS.
- Android: "Android", or the model when the app knows it (from the WebView's user agent).
- iOS: "iPhone" or "iPad".
- Desktop: the hostname.

If a device id comes with a different name or kind, the newest one wins. The
server keeps the first 64 characters of the name. A second `hello` on the same
socket is ignored.

**`caps`:** what the device can do.
- `volume: false` for a device whose volume can't be set from the app (iOS: the system owns it).
- `transfer: false` for a client that can't receive transfers.

A missing `caps`, or a missing key in it, counts as `true`.

The server answers:

```json
{"type": "welcome", "proto": 1, "now": 1797600000123,
 "devices": [ … see "devices" … ],
 "active": {"device": "8b2…", "conn": "c1f…", "epoch": 7},
 "state": { … the active device's last state, see "state" … }}
```

When nothing plays, `active.device` and `active.conn` are null and `state` is null.

### Clock

All times on the wire are **server epoch milliseconds**.

**Offset.**
- Every 20 s the client sends `{"type": "ping", "t": <client ms>}` and the server answers `{"type": "pong", "t": <same t>, "now": <server ms>}`.
- On each pong, rtt = `client_now - t` and the sample offset = `now - (t + rtt / 2)`.
- Of the last 8 samples, the client keeps the one with the lowest rtt.
- Right after `welcome` it sends 3 pings 300 ms apart, for a first estimate.

**Presence.** The ping is also the heartbeat. The server closes a socket with
4408 after 50 s without any message.

## Devices

The server sends this to every connection of the user whenever a device joins,
leaves or changes:

```json
{"type": "devices",
 "devices": [{"id": "8b2…", "name": "Firefox · Linux", "kind": "web",
              "caps": {"volume": true, "transfer": true}}],
 "active": {"device": "8b2…", "conn": "c1f…", "epoch": 7}}
```

The connection that just joined is not sent it: its `welcome` has the list.

**Order.** The list is in order of arrival. Clients put their own device first
and call it "This browser" (web) or "This device".

## Active device

### claim
Whenever playback starts on a device **because of something done on it**, the
device sends `{"type": "claim"}`. That covers pressing play, playing a list or
playing next, and also a command executed there.

The server then:
- makes that connection's device active, with that connection as primary;
- bumps `epoch`;
- sends `active` to every connection of the user:

```json
{"type": "active", "device": "8b2…", "conn": "c1f…", "epoch": 8}
```

A claim always wins: the last device touched plays.

A connection that receives `active` naming another device, or its own device
with another `conn`, and that is playing, pauses at once. The pause makes it
lose the active role, so it ends its listen as it does today when another tab
takes over (an interrupted listen, not a transfer). Tabs of one browser already
do this among themselves over `BroadcastChannel('musa-player')`; the message
from the server is what makes it work across devices.

### release
`{"type": "release"}` means the active device's player has nothing loaded any
more: it stopped, its queue was cleared, or the user signed out. The server
sets `active` to null, bumps `epoch` and broadcasts `active`. A release from
any connection other than the primary is ignored.

Pausing is not releasing: a paused device stays active, as in Spotify.

### Primary disconnect
If the active device's primary connection closes, the server waits 10 s. The
device stays listed meanwhile, even with no socket open, so `active` never
names a device missing from the list. Commands to it answer `offline`, and so
does a transfer away from it, since there is no one to ask for the snapshot.

- If a socket with the same `conn` sends `hello` within that time (a reload, a network blip), it is primary again: the epoch is unchanged and it is told so in its `welcome`. If it is playing, it sends `state` again.
- Otherwise `active` becomes null: the epoch is bumped, `active` is broadcast and the last state is dropped. If the device has no other connection, `devices` follows without it.
- A `claim` from another connection meanwhile ends the wait: that connection becomes active, and the device leaves the list if it has no other connection.

A connection that reconnects and finds in `welcome` another device active pauses if it is playing. On Android, unless it started playing for something done on it whose claim the server never confirmed (sent with the socket down, or on a socket that had died while the app was frozen in the background): that claim is owed, and it sends it now.

## State

Only the active device's primary connection sends state. The server drops state
from any other connection.

State is sent whole and small (well under 1 KiB), **on every change only**:
- track change;
- play, pause, or buffering start or end;
- seek;
- volume or mute;
- shuffle or repeat;
- the queue's length or order around the current track (`can_prev`, `can_next`);
- reconnecting as primary.

**Never on a timer**: controllers extrapolate the position.

```json
{"type": "state", "seq": 41,
 "track": {"video_id": "dQw4w9WgXcQ", "codec": "mp3", "bitrate": "320",
           "title": "…", "artist": "…", "album": "…", "duration_sec": 213,
           "thumbnail_url": "…"},
 "playing": true, "buffering": false,
 "position": 83.25, "at": 1797600001234,
 "volume": 0.8, "muted": false,
 "shuffle": false, "repeat": "off",
 "can_prev": true, "can_next": true}
```

- `track` follows the client's track shape (the library item fields above). A preview has `codec: "preview"`. `track` is null when nothing is loaded.
- A preview that is never kept (a plain YouTube video from Search › Videos) carries `no_keep: true`, wherever a track goes: players don't ask the server to keep it nor count its play. Other tracks leave the field out.
- `seq` goes up by one with every state a connection sends. Receivers drop a state whose `seq` is not above the last one from that same `device` and `conn`.
  - The server drops a state whose `seq` is not above the last one on that socket, then **replaces `seq` with its own counter for the account** before keeping and relaying it. A reloaded tab keeps its `conn` but counts from 1 again; with the server's number, receivers still see it go up.
  - A receiver starts over from the `state` in each `welcome` (null after a server restart).
- `position` is in seconds, read at server time `at`.
- **Controllers** show `position + (server_now - at) / 1000` while `playing && !buffering`, capped at `duration_sec`. Otherwise they show `position`.
- **Server.** It stamps `device` and `conn` and keeps the message as the last state, which goes in later `welcome` messages. It relays it to every other connection of the user. The last state is dropped whenever the active device or primary changes: a claim by another connection, a release, a switch or the end of a grace.

## Commands

From any connection, addressed to a device:

```json
{"type": "cmd", "id": "5f0…", "to": "8b2…", "action": "seek", "arg": {"position": 120}}
```

| action | arg | effect on the device |
|---|---|---|
| `play` | – | resume (no-op if already playing) |
| `pause` | – | pause (no-op if already paused) |
| `next` / `prev` | – | as the local buttons (prev rewinds past 3 s, as today) |
| `seek` | `{"position": s}` | seek to that second |
| `volume` | `{"volume": 0..1}` and/or `{"muted": bool}` | set it (only if `caps.volume`) |
| `shuffle` | `{"on": bool}` | set shuffle |
| `repeat` | `{"mode": "off" \| "all" \| "one"}` | set repeat |
| `load` | `{"queue": [track, …], "start": i, "label": "…", "context": {…}}` | replace the queue and play it from `start`, as `play(queue, startAt)`: the device applies its own shuffle and repeat. `label` and `context` as in the snapshot |
| `play_next` / `enqueue` | `{"track": track}` | as the local actions |

There is no remote `toggle`. Controllers send `play` or `pause` from the state
they show, so a command that is late or repeated does not flip twice.

**Server.**
- If the target device is offline, it answers at once with `{"type": "ack", "id": …, "ok": false, "error": "offline"}`.
- Otherwise it sends `{"type": "cmd", "id", "from": <device>, "action", "arg"}` to the target's primary connection, or to the most recent connection when the device is not active. `arg` is always there, null when the sender gave none.
- It relays the target's `ack` to the sender, as `{"type": "ack", "id", "ok"}` plus `error` when not ok (`unsupported` if the device gave none).
- If no ack comes within 5 s, it answers `error: "timeout"`. If the connection it went to closes first, it answers `offline` at once.
- A `cmd` whose `id` is still waiting for its ack is a resend: it is dropped, and the first one's ack answers it.

**Device.**
- It runs the command, answers `{"type": "ack", "id": "5f0…", "ok": true}`, or `ok: false` with an `error`, and then sends its new `state`.
- A command that starts playback on a device that wasn't active (`load`, `play` with something loaded) also makes it `claim`.

Errors are short machine codes:
- `offline`
- `timeout`
- `bad_arg`
- `nothing_loaded`
- `unsupported`
- `busy` (a transfer to or from it is under way)

## Transfer

Any connection may ask to move playback to a device, including that device's
own ("play here"):

```json
{"type": "transfer", "id": "9a1…", "to": "<target device>", "play": null}
```

`play`: `true` to start playing there, `false` to arrive paused, and `null` to keep what the source was doing.

The server runs it as follows.

1. **Checks**, in this order:
   - no active device: ack `error: "nothing_playing"`;
   - the target is the active device: ack `ok`, nothing else;
   - target offline: `"offline"`;
   - target with `caps.transfer: false`: `"unsupported"`;
   - a transfer already under way for this user: `"busy"`;
   - the active device's primary is in its grace, with no socket: `"offline"`.
2. **Snapshot.** The server sends the source (the active device's primary connection) `{"type": "handoff_req", "xfer": "9a1…"}`. The source answers within 3 s with `{"type": "handoff", "xfer", "snapshot": {…}}` **and keeps playing**. With no answer, the transfer fails with `timeout`. A source that can't give one may answer `{"type": "handoff", "xfer", "ok": false, "error": …}`, which fails it with that error.
3. **Prepare.** The server sends the target's most recent connection `{"type": "prepare", "xfer", "from": <source device>, "snapshot": {…}, "play": <true|false>}`, where `play` is resolved from the request and the snapshot. The target:
   - loads the queue, so its player now holds that queue;
   - buffers the current track at `snapshot.position + (server_now - snapshot.at) / 1000 + 0.5` if the source plays, or at `snapshot.position` if not, without being heard;
   - answers `{"type": "ready", "xfer"}`.

   If it can't, it answers `{"type": "ready", "xfer", "ok": false, "error": …}`, and the requester gets that error. With no answer in 8 s, the server sends it `{"type": "abort", "xfer"}`, and it drops what it prepared and goes back to how it was; the requester gets `timeout`.
4. **Switch.** The server picks `at = now + 250 ms`:
   - it makes the target active, with the connection that prepared as primary;
   - it bumps `epoch`;
   - it sends `{"type": "switch", "xfer", "at", "epoch"}` to the source and the target, then `active` to all;
   - it acks the requester.

   At `at`, by their clock offsets:
   - **Source:** pauses, and **does not end the listen**: no listen report, since the listen moved. Its queue stays loaded but its listen is dropped; a later local play starts a fresh one.
   - **Target:** seeks to `snapshot.position + (at - snapshot.at) / 1000` if the source was playing, or to `snapshot.position` if not. It plays if `play`, carries the listen over (below), and sends `state`.
5. **If the source goes away after its handoff**, the transfer still completes.

   **If the source goes away before its handoff**, it fails with `offline`.

   **If the target goes away before `ready`**, it fails with `offline`: the connection that got `prepare`, or the whole device while the handoff is awaited.

   **During a transfer**, commands to the source or the target answer `busy`. A `claim` from any other device cancels it: the target gets `abort` (if it was sent `prepare`), and the requester gets `error: "cancelled"`. A claim from the source or the target device does not cancel it; the switch still makes the target active.

### Snapshot

The format of `handoff` and `prepare`:

```json
{"queue": [track, …],
 "order": [0, 1, 2, …],
 "pos": 3,
 "position": 83.25, "at": 1797600001234, "playing": true,
 "shuffle": false, "repeat": "off",
 "label": "Daily Mix 1",
 "context": {"kind": "mix", "to": "/mixes/cluster-3"},
 "listen": {"sec": 81.9, "played": true,
            "session": {"id": "4e9…", "history": [{"video_id": "…", "skipped": false}]}}}
```

- **`queue`** is in its original order, with full track objects: the library item fields, previews included.
- **`order`** is the play order, a permutation of queue indices, as in both players.
- **`pos`** is the index into `order` of the current track.

  Receivers validate `queue`, `order` and `pos`: `order` must be a permutation of the queue indices, and `pos` must be in range. If not, they ack `bad_arg`.
- **`label`** is what the queue is, if the client has it. It is shown, never parsed.
- **`context`** is where the queue came from, if the client knows. Every field is optional, and so is `context` itself: without it the queue has only its label, as with clients from before it.
  - **`kind`:** what started it: `playlist`, `playlist-recs`, `liked`, `album`, `artist`, `mix`, `radio`, `stats`, or another word the receiver doesn't need to know. The receiver treats an unknown kind as none.
  - **`id`:** what that kind needs to go on: the artist's YouTube Music channel for `artist`, and the playlist for `playlist-recs`. The radio after the queue keeps to that artist, or goes on with more of that playlist's recommendations. For `artist` without an `id`, the label names the artist.
  - **`to`:** the web app's path for the page it came from, such as `/playlists/<id>` or `/artists/<name>?id=<channel>`. "Playing from" links to it, and that page's play button shows the queue as its own. Receivers keep it only if it starts with a single `/`. The desktop maps it to its own page, and leaves it out for a page it doesn't have.
- **`listen`** belongs to the current track, and is null if nothing of it was heard yet. It carries:
  - **`sec`:** seconds actually heard so far;
  - **`played`:** whether the 20 s play has already been recorded;
  - **`session`:** the listening session (its id and recent history, as `ListeningSession`), which the engine continues from.

  The target adopts all of it. The song ends as a **single listen** with the seconds heard on both devices: one play, no skip. The radio continuation goes on from the same session.
- **Volume does not travel.** Each device keeps its own, as in Spotify.

## Clients

**Web, Android and iOS** (one codebase, `frontend/`):
- Every player action goes through the `actions` proxy of `AudioPlayerProvider`: today some take other paths.
- **Remote mode:** another *device* is active, meaning `active.device` is set and differs from this device's id. Another tab of the same browser does not count: that stays local, and playing there claims, as tabs do today.
- **In remote mode, the proxy turns actions into commands** for that device: play, pause, next, prev, seek, volume, shuffle, repeat, play a list (`load`), play next and enqueue.
  - Queue editing (remove, jump) is not remote yet. The queue panel says the queue is on that device.
  - **Android Auto always plays on the phone**: the car is plugged into it. Its actions stay local and claim. So do the device's own media session (lock screen, notification, headphone and media keys), since it shows this device's player.
  - Without a live socket (offline, server down), everything stays local. On Android a claim made meanwhile goes out once the socket is back.
  - While the active device is in its grace, commands to it answer `offline`. A `load` that comes back `offline` plays here instead, and claims.
- **Player bar and the mobile now-playing view:**
  - they show the remote state;
  - a device button opens the picker, where choosing a device sends `transfer`. With no device active and a paused queue here, the client claims first (paused), so that queue is the one that moves, and arrives paused;
  - while another device is active, a line says where it plays.
- **State:** `track.duration_sec` is the element's real length once it's known, so a controller's bar matches what plays.
- **Transfer, in the web client:**
  - the source holds back its 20 s play while it waits for the switch; the target records it if it comes due there, and the source does if the transfer fails;
  - the source plays on between its handoff and `at`, so the target adds `(at - snapshot.at) / 1000` to `listen.sec` when the source was playing, as it does to the position;
  - a target that can't load the song answers `ready` with `unsupported`; one still buffering after 6 s answers `ready` all the same;
  - a source with nothing loaded answers `handoff` with `ok: false` and `nothing_loaded`.
- **Connection id on the web:** taken out of `sessionStorage` while the tab is open and written back on `pagehide`, so a reload keeps it but a duplicated tab, which copies `sessionStorage`, makes its own.
- **A queue sent elsewhere:** after a `load` it sent is acked, or a transfer of its own queue, a client keeps that queue's context for the device it went to. While that device plays, the page the queue came from shows it as playing.

**Desktop** (`desktop/`):
- The same behaviour, in Slint, and the web client's choices above: what the OS media controls (MPRIS, media keys) do stays local, a `load` answered `offline` plays here, and transfers hold back the 20 s play, carry the source's last seconds, and answer `ready` by 6 s.
- Every action goes through one `PlayerCmd` dispatcher, which forwards it in remote mode.
- It sends the session cookie on the socket, as `/ws/progress` does. Its device id is a UUID kept in its settings; `conn` is new on every run.
- A server without Connect (404 on the handshake) leaves it local, with no retries, until the next sign-in.
- As a target it loads the song paused 1 s before where it will be at the switch, not 0.5 s after: its stream downloads again from the start on a seek back past where the download began, so the seek at the switch has to go forward. Still loading at the switch, it goes on loading and starts from the switch position.

**Background on mobile:**
- **Android:** reachable while it plays (the foreground service keeps the WebView alive), and for a few minutes after a pause.
- **iOS:** suspends the app soon after it stops playing, so it drops off the list. That is expected: Spotify does the same.

## Tests

- **Backend** (`backend/tests/test_connect.py`): several sockets with `TestClient`. It covers:
  - presence and the idle close;
  - claim and epoch;
  - command routing, the ack and its timeout;
  - the transfer sequence and its failure paths;
  - the primary's 10 s grace;
  - the origin check;
  - session revalidation.
- **End to end** (`e2e/tests/connect.spec.ts`): two browser contexts signed in as the same user, so two devices. It covers:
  - device listing;
  - remote pause, resume and seek;
  - playing a list from the other device (`load`);
  - a transfer: the position carries over within a second, and the song counts as one play;
  - play here;
  - a device that closes disappears.
