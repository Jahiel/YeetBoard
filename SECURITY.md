# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub: **Security** tab → **Report a vulnerability**
(<https://github.com/Jahiel/YeetBoard/security/advisories/new>).

Include what you can: affected version or commit, steps to reproduce, and the impact you expect.
You should get an answer within a week. Once a fix is released, the report can be published with credit to you
if you wish.

## Supported versions

Only the latest commit on `main` is supported.

## Scope

In scope: the bot itself (slash commands, uploads, `sounds/` handling, the recognizer workers).
Out of scope: Discord, Vosk, ffmpeg and other dependencies (report those upstream), and issues that require access
to the host or to the bot token.

If your bot token leaks, reset it right away in the Discord Developer Portal (**Bot** → **Reset Token**).
