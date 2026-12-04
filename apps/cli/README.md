# demoman

Ship demos as fast as you ship code. Record demos with agents. Keep them
current in CI.

Ask your coding agent for a demo of a flow — "make a demo of the new
checkout" — and Demoman drives the app in a browser of its own, out of your
way, records it,
and saves the video to `~/Downloads`.

## Install

macOS or x86_64 Linux, Node 20.12 or later, and Claude Code, Codex, Cursor or
OpenCode:

    npx demoman setup

Setup asks which agents to connect, the export quality and whether pull
requests get a demo, then downloads Chromium (about 190 MB) and connects
Demoman, pre-approving its tools so they run without asking. Restart the
agent, then in your app's repo ask for a demo — for example, "make a demo of
the feature we just built". On Linux, Chromium also needs system libraries:
setup names the one `sudo` command that installs them; run it, then setup
again.

Another MCP client is expected to work, not yet run: give it this stdio
server.

    {"command": "npx", "args": ["--prefix", "~/", "-y", "demoman@latest", "mcp"]}

## Documentation

Full documentation: https://demoman.io/docs

- [Agents](https://demoman.io/docs/get-started/connect)
- [Authentication](https://demoman.io/docs/get-started/sign-in)
- [Data](https://demoman.io/docs/security/data)

## License

FSL-1.1-ALv2 (`LICENSE`); bundled third-party code and its licenses are in
`THIRD_PARTY_NOTICES`. https://demoman.io
