# Getting Help

Need help with Swift Sim? Start with the fastest path for your situation.

## 1. Ask your coding agent first

Most setup, pairing, build, and hot-reload issues can be diagnosed directly by your agent on your Mac:

- Paste what happened — or tap **Details → Copy details** on an error in **Swift Sim Companion** and paste the redacted report into chat.
- Your agent can run read-only diagnostics (`swift-sim doctor`, `swift-sim delivery-status`, `swift-sim live-status`) without disturbing your project.

## 2. Check common fixes

Browse [Troubleshooting](TROUBLESHOOTING.md) for symptom-based recovery steps covering pairing, hot reload, signing, linker compatibility, disk space, App Testing, and Simulator previews.

## 3. Open a GitHub issue

If you found a bug or reproducible failure, open an issue at [github.com/Miguelosaurus/Swift-Sim/issues](https://github.com/Miguelosaurus/Swift-Sim/issues) and include:

- Swift Sim version (`swift-sim --version`), macOS version, Xcode version, and iOS version
- Your coding agent host (Codex, Cursor, Claude Code, or OpenCode)
- Exact steps to reproduce and the observed error code or message

### Never paste secrets into public issues

Before posting logs or screenshots, make sure you remove:

- Pairing links, QR codes, session links, and install links
- Bearer tokens, APNs `.p8` keys, and managed-delivery enrollment files
- Real Apple Team IDs, signing identities, physical device UDIDs, private Tailscale hostnames, and absolute home-directory paths

For suspected security vulnerabilities, report privately via [SECURITY.md](../SECURITY.md) rather than a public issue.
