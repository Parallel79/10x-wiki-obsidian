# 10x Wiki Sync for Obsidian
- Releases: bump the version in package.json, package-lock.json, manifest.json and versions.json together; the tag must equal the manifest version.
- Push the tag, then check the draft release's main.js, manifest.json and styles.css match the local build. Leave publishing the draft to the user.
- Before a trial on a real vault, rehearse it: `REHEARSE_DIR=<vault> npx vitest run test/rehearse.test.ts --silent=false --reporter=verbose` (`REHEARSE_EXCLUDE` takes comma-separated patterns).
