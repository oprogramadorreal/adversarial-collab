Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change anything. It says what each file does, how to test and how to release.

- A new `version` in `orca-plugin.json` is published as soon as it's on `main` and passes the tests. Only raise it when you're asked to release.
- Keep it simple: no build step, no packages, and plain words in everything that people or agents read.
- It has to work on Windows, macOS and Linux with Node.js 22.
- Approving the plugin in Orca is up to the user. Never do it for them.
