# 10x Wiki Sync for Obsidian

Keep Obsidian; give your AI and your team access. This plugin keeps a folder of your Obsidian notes in two-way sync with a vault in your own 10x Wiki, so every AI you connect to it, and every teammate in that vault, works from the same notes.

**Status: stage O1 of the build plan.** It signs in to your 10x Wiki and shows the connection in the status bar. Notes don't sync yet; that comes in the next stages.

## What it needs

- Obsidian 1.11.4 or later, on desktop or mobile.
- A 10x Wiki install, and a membership in it.

## Signing in

1. Settings → 10x Wiki Sync → enter your 10x Wiki's address, for example `https://10x-wiki.example.workers.dev`.
2. Optionally name this device. Your 10x Wiki lists it as "Obsidian on <name>" under **Connected apps**.
3. Press **Sign in**. Your browser opens your 10x Wiki's sign-in page; sign in with your email there and choose what this device may reach. The browser then hands you back to Obsidian.

You never type a password or a key into Obsidian.

To stop it: **Sign out** in the plugin's settings, or **Disconnect** under **Connected apps** in the web app. Either ends the device's access on its next request.

## Network use

The plugin connects only to the 10x Wiki address you enter, over HTTPS. It sends nothing anywhere else: no telemetry, no analytics, no third-party services. While signed in, it checks the connection when Obsidian starts and every five minutes.

## Where your sign-in is kept

The device's sign-in (an access token and a refresh token) is kept in Obsidian's secret storage on this device, not in your vault's files. Tools that copy your vault or its `.obsidian/` folder (Obsidian Sync, iCloud, git) don't copy it, so each device signs in on its own.

The plugin's settings file (`.obsidian/plugins/10x-wiki-sync/data.json`) holds your 10x Wiki's address, the device name and, for up to ten minutes while you sign in, the one-time values of that sign-in. It never holds a token.

## Building

```sh
npm ci
npm test
npm run build   # writes main.js
```

Copy `main.js`, `manifest.json` and `styles.css` into `<your vault>/.obsidian/plugins/10x-wiki-sync/`, then turn the plugin on under Settings → Community plugins.

## Licence

Copyright (c) 2026 1617289 B.C. Ltd. Licensed under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`); see `LICENSE`. The AGPL covers the code; it grants no right to the 10x Wiki name or logo, which are trademarks of 1617289 B.C. Ltd. Full licence notices come with the first release (stage O6).
