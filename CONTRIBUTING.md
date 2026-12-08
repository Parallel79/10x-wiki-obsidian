# Contributing

Thank you for considering a contribution to 10x Wiki Sync.

## Licence

This plugin is open source, licensed AGPL-3.0-only. See [LICENSE](LICENSE).

## Contributor Licence Agreement

Contributions need the same Contributor Licence Agreement as the 10x Wiki repository: [CLA.md](CLA.md), an identical copy. It is a draft until a lawyer has reviewed it. To sign, comment on your pull request with the statement in its section 7, including the full git commit of `CLA.md` you read. A `Signed-off-by` line is not a substitute.

## Agent provenance

When an agent wrote or edited part of a commit, add a trailer naming it, for example `Assisted-By: <name of the agent>` or `Co-Authored-By: <agent>`. The trailer records how the commit was produced. It is not a copyright assignment and it does not replace the CLA.

## Before a pull request

```sh
npm ci
npm test         # unit tests, and the plugin against a mock Obsidian
npm run check    # types, licence files, and that the bundle holds only this repository's code
```

The bundle may depend on nothing but Obsidian's own API: no npm packages at run time. That keeps the plugin small, reviewable, and working on mobile, and `npm run check` enforces it.

## Trademark

See [TRADEMARKS.md](TRADEMARKS.md).

## Reports

Security reports go through [SECURITY.md](SECURITY.md), not through a public issue.
