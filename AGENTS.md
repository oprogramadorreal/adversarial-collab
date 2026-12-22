Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change anything. It says what each file does, how to test and how to release.

- Raise `version` in `orca-plugin.json` with every change that people who use the plugin would notice, in the same pull request: the last number for a fix, the middle one for something new. If it's already higher than the latest release, leave it. Changes to only the docs or the tests don't need it.
- A new `version` is published as soon as it's on `main` and passes the tests. Tell the user that they have to review the plugin again in Orca, because this file changed.
- Keep it simple: no build step, no packages, and plain words in everything that people or agents read.
- It has to work on Windows, macOS and Linux with Node.js 22.
- Approving the plugin in Orca is up to the user. Never do it for them.
