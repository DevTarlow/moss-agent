# Security Policy

## Supported Versions

| Version      | Supported |
| ------------ | --------- |
| `0.2.1-beta` | Yes       |
| `< 0.2.1`    | No        |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately using **GitHub Security Advisories** on the repository:

<https://github.com/DevTarlow/moss-agent/security/advisories/new>

Include:

- The Moss Agent version and OS / install method
- A description of the vulnerability and its potential impact
- Minimal reproduction steps or proof of concept (with any real tokens or private files stripped)

We aim to acknowledge reports within a few days and coordinate a fix before public disclosure.

## Security Model

Moss Agent is designed as a local-first desktop app:

- **Explicit Space confinement:** Core file tools (`read_file`, `list_dir`, `search_files`, `write_file`, `edit_file`, `move_file`, `delete_file`) validate resolved paths and reject traversal (`..`), absolute paths outside the chosen Space, and symlinks leaving the Space.
- **Approval gates in code:** Destructive or overwriting file edits, moves, and deletions pause behind approval cards and record pre-change checkpoints for Undo.
- **Restricted webview:** The renderer has no direct filesystem or shell access and communicates with the Rust backend over a narrow IPC bridge under a strict Content Security Policy.
- **OS-keychain secrets:** Endpoint API keys and Discord bot tokens are stored via the OS keyring rather than plaintext transcripts or `settings.json`.
- **No silent downloads:** Moss Agent bundles no model weights and performs no background update checks or telemetry. (When `plugin-web` is enabled without a custom search endpoint, `web_search` sends only the search query to a public search page.)

### Important Caveats

- **`plugin-shell` runs with host user permissions.** The opt-in `run_command` tool starts in the selected Space folder, but commands execute with your OS account's full access and are **not** sandboxed to the Space. Every shell call requires approval.
- **Experimental plugins.** `plugin-discord`, `plugin-schedules`, and `plugin-mcp` are marked **Experimental** in `0.2.1-beta` and remain disabled by default. External MCP stdio servers run as local child processes with your user permissions.
- **Unsigned beta binaries.** Release binaries for `0.2.1-beta` are unsigned. Always verify downloaded Linux artifacts against the release's `SHA256SUMS.txt` before installing or executing them.
