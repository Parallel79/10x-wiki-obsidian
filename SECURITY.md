# Security

## Reporting a vulnerability

Report a vulnerability through GitHub private vulnerability reporting on this repository (Security, then Report a vulnerability).

Do not open a public issue for a vulnerability, and do not describe it in a public pull request. A public report can put pilot users at risk before they have a fix.

We will acknowledge a report within 7 days.

## Supported versions

The latest release. Fixes land on `main` and ship in the next release.

## What this covers

This policy covers the 10x Wiki Sync plugin in this repository. A vulnerability in the 10x Wiki server goes to the 10x Wiki repository's own security process. Neither covers Obsidian itself, a customer's Cloudflare account or a third-party AI client.

## What the plugin is built to do

- It sends requests only to the 10x Wiki address you enter, over HTTPS (plain HTTP only for `localhost`). No telemetry and no third-party services.
- Its sign-in is kept in Obsidian's secret storage on the device, never in the vault's files, and is never shown or logged.
- Note content is treated as untrusted: shown as text, never as HTML, never run.
- The server decides what each account may do; the plugin never does.
- It never deletes a file it did not sync, and a note deleted in 10x Wiki goes to Obsidian's trash, not away for good.
