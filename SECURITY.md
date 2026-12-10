# Security & Privacy Policy

## Supported Versions

Security fixes are provided for the latest minor release line:

| Version | Supported |
| :--- | :--- |
| `0.4.x` | Yes |
| `< 0.4.0` | No |

## Privacy & Security Guarantees

**agycraft-mcp** is designed as a privacy-first, local-only tool (`100%` auditable):

- **Zero User Data Upload**: Token analysis, rollup aggregation, transcript scanning, and `doctor` / `audit_environment` checks run strictly locally.
- **Strict Metadata Whitelist (`src/privacy.ts`)**: Local telemetry (`~/.config/agycraft/usage.jsonl`) stores only numeric/enum metadata and salted SHA-256 hashes (`session_hash`, `project_hash`). Prompts, model responses, source code, raw file paths, and emails are never logged or persisted.
- **Zero Credential Inspection**: Credential files (e.g. `oauth_creds.json`, `application_default_credentials.json`) are checked via `existsSync` only — never read, parsed, or logged.
- **Read-Only Public Snapshots**: Network access is limited to parameterless `GET` requests for public static JSON snapshots from `YuchengWang/modelcraft-data` (configurable via `AGYCRAFT_DATA_URL`, with offline fallbacks in `snapshots/`).
- **No Child Processes in Static Audits**: `mcp-audit` and `rules-hygiene` inspect configuration files statically without spawning external MCP servers or shell commands.

## Reporting a Vulnerability

If you discover a security vulnerability, privacy boundary bypass, or unintended credential/path exposure:

1. **Do not** open a public GitHub Issue, Pull Request, or Discussion with exploit details or sensitive local logs.
2. Report it privately via **[GitHub Security Advisories](https://github.com/YuchengWang/agycraft-mcp/security/advisories/new)**.

Please include:
- A clear description of the issue and affected component (e.g. collector, CLI subcommand, MCP tool, or privacy sanitizer)
- Minimal, sanitized reproduction steps (redacting any local paths, tokens, or account identifiers)
- Your Node.js version, OS, and `agycraft-mcp` version (`agycraft-mcp --version`)

We will acknowledge receipt and work on a fix promptly. For non-security bugs or usage questions, please use [GitHub Issues](https://github.com/YuchengWang/agycraft-mcp/issues) or [GitHub Discussions](https://github.com/YuchengWang/agycraft-mcp/discussions).
