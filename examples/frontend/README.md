# OGI terminal frontend

A small Bun client that uses the same public SDK as the desktop renderer.
It shows your library, connection state and, on hosts with download support,
live progress. The host launches games on its own machine.

From the repository root, install dependencies and build the workspace packages
once with `bun install` and `bun run build`. Start the Bun host in one terminal,
or keep the desktop app running.

```sh
bun run host /path/to/games
```

In another terminal, start the client. On Linux it finds the host's
`client.json` in `~/.local/share/OpenGameInstaller`, the default profile.

```sh
bun examples/frontend
```

For a host on another profile, or on Windows and macOS, set `OGI_DIRECTORY`
to the directory containing its `client.json`. For example, `ogi dev` uses
`$HOME/.ogi/dev`. Keep this file private. The client waits for it and
reconnects when the host restarts.

| Command | Action |
| --- | --- |
| `find portal` | Filter the library by name |
| `find` | Clear the filter |
| `launch 7` | Launch the game with app ID 7 |
| `quit` or Ctrl+C | Stop the watches and close the client |

The three subscriptions in [index.ts](./index.ts) are independent of the
terminal. Replace `render()` with your view update and keep one client for
the lifetime of the frontend. Use the desktop UI for addon input prompts.
