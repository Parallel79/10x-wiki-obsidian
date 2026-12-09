# 10x Wiki Sync for Obsidian

Keep Obsidian; give your AI and your team access. This plugin keeps a folder of your Obsidian notes in two-way sync with a vault in your own 10x Wiki, so every AI you connect to it, and every teammate in that vault, works from the same notes.

**Pilot.** Install it with BRAT (below). It is not in Obsidian's community plugin directory yet.

## What it needs

- Obsidian 1.11.4 or later, on desktop, iPhone, iPad or Android.
- A 10x Wiki install, and a membership in it.

## Installing

With [BRAT](https://github.com/TfTHacker/obsidian42-brat) (the beta plugin installer):

1. Install BRAT from Settings → Community plugins, and turn it on.
2. In BRAT's settings, choose **Add beta plugin** and enter `Parallel79/10x-wiki-obsidian`.
3. Turn on **10x Wiki Sync** under Settings → Community plugins.

By hand: download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/Parallel79/10x-wiki-obsidian/releases/latest) into `<your vault>/.obsidian/plugins/10x-wiki-sync/`, then turn the plugin on.

## Signing in

1. Settings → 10x Wiki Sync → enter your 10x Wiki's address, for example `https://10x-wiki.example.workers.dev`.
2. Optionally name this device. Your 10x Wiki lists it as "Obsidian on <name>" under **Connected apps**.
3. Press **Sign in**. Your browser opens your 10x Wiki's sign-in page. Sign in with your email there; the browser then hands you back to Obsidian.

You never type a password or a key into Obsidian.

## Pairing a folder with a vault

1. Under **Pair with a 10x Wiki vault**, choose the vault. The list shows what you can do in each: read, edit, or admin.
2. Choose the folder in Obsidian to sync, or leave it empty for the whole vault.
3. Optionally list what not to sync, one pattern per line: `Journal/**` skips a folder, `*.excalidraw.md` skips by name.
4. Press **Preview**. It shows what would download, upload, stay as it is, and conflict, and what doesn't sync. Nothing changes yet.
5. Press **Start sync**. With more than 500 notes to move either way, it asks once more.

Notes that are the same on both sides are left alone. A note that differs is kept twice: 10x Wiki's version at its name, and yours beside it as a conflict copy.

## Every day

Edit as usual. Your changes upload about five seconds after you make them. Changes made in 10x Wiki, by you in the web app, a teammate, or an AI, arrive within a minute while Obsidian is in front, and as soon as you come back to it.

The status bar says where things stand: **synced**, **syncing**, **offline (n queued)**, **n conflicts**, **waiting for you**, or **error**. Click it for the sync log: the last 200 events, with the note and what happened.

Commands (Ctrl/Cmd+P):

- **10x Wiki Sync: Sync now**
- **10x Wiki Sync: Open in 10x Wiki** opens the current note in the web app.
- **10x Wiki Sync: Show conflicts**
- **10x Wiki Sync: Show sync log**

### Conflicts

If a note changes here and in 10x Wiki before they sync, nothing is overwritten. The note keeps 10x Wiki's version, and yours is saved beside it as `<name> (conflict YYYY-MM-DD HHmm).md`. The copy syncs too, so a teammate can see it. Keep what you want in the note, then delete the copy: the conflict ends.

### Deleting

Deleting a note here deletes it in 10x Wiki too; the vault's history in the web app can bring it back. A note deleted in 10x Wiki goes to Obsidian's trash (the vault's `.trash` folder), never away for good.

If more than 10 notes are deleted within a minute, on either side, sync pauses and asks before deleting them on the other side.

The plugin never deletes a file it hasn't synced.

### Renaming and moving

Renaming or moving a note within the paired folder renames it in 10x Wiki as one change, so one undo in the web app reverses it. Links inside notes aren't rewritten in 10x Wiki; Obsidian's own link updating still works here, and those edits sync as usual.

### What doesn't sync

- Obsidian's settings folder (`.obsidian/`) and its trash (`.trash/`).
- Attachments and anything that isn't a Markdown note: images, PDFs, Canvas files. They stay where they are and are never deleted.
- `index.md` and `log.md` at the top of the folder: 10x Wiki writes its own.
- Anything on your list of patterns.
- Notes larger than 256 KB, notes that aren't UTF-8 text, and names 10x Wiki doesn't accept (for example ones with invisible characters). Each is listed once in the log, and syncs once it is fixed.

### If you can only read the vault

Notes download as usual. Changes you make here stay on this device, and the log says so once per note. A note you delete here comes back on the next sync.

## Stopping

- **Sign out** ends this device's access to your 10x Wiki and stops sync. You can also **Disconnect** the device under **Connected apps** in the web app. Your notes stay.
- **Unpair** stops sync and forgets what was synced. Your notes stay, here and in 10x Wiki. Pairing again starts with a preview.

## Network use

The plugin connects only to the 10x Wiki address you enter, over HTTPS. It sends nothing anywhere else: no telemetry, no analytics, no third-party services. It sends the notes in the paired folder (except those it doesn't sync, above), and asks your 10x Wiki for changes about once a minute while Obsidian is in front.

## What is kept where

- **The device's sign-in** (an access token and a refresh token) is kept in Obsidian's secret storage on this device, not in your vault's files. Tools that copy your vault or its `.obsidian/` folder (Obsidian Sync, iCloud, git) don't copy it, so each device signs in on its own.
- **Settings** (`.obsidian/plugins/10x-wiki-sync/data.json`): your 10x Wiki's address, the device name, each device's pairing, and, for up to ten minutes while you sign in, the one-time values of that sign-in. Never a token.
- **What was synced** (`.obsidian/plugins/10x-wiki-sync/sync-<device>.json`, with the previous copy beside it): each note's revision and a fingerprint of its content when it last synced, and the log. One file per device, so devices that share `.obsidian/` don't mix them up. If it is lost or damaged, the plugin compares your notes with 10x Wiki again: nothing is deleted, and notes that differ are kept as conflict copies.

## Building

```sh
npm ci
npm test        # unit tests, and the plugin against a mock Obsidian
npm run check   # builds main.js, then checks the bundle and the licence files
```

`main.js` is built only from `src/`. It uses no npm packages at run time, only Obsidian's API, so it works on mobile; `npm run check` fails if that changes.

Releases: set the version in `package.json`, `manifest.json` and `versions.json`, then push a tag with that version (for example `0.1.0`). The release workflow tests, checks and builds it, and makes a draft release with `main.js`, `manifest.json` and `styles.css`. Publish the draft to make it available to BRAT.

## Licence

Copyright (c) 2026 1617289 B.C. Ltd. Licensed under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`); see [LICENSE](LICENSE) and [NOTICE](NOTICE). Contributions need the CLA; see [CONTRIBUTING.md](CONTRIBUTING.md). The AGPL covers the code; it grants no right to the 10x Wiki name or logo, which are trademarks of 1617289 B.C. Ltd. See [TRADEMARKS.md](TRADEMARKS.md).
