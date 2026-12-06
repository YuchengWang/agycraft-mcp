# MCP Stdio E2E Verification Cases (`v0.4.1`)

## Case 1: `listTools` & `audit_environment` End-to-End Execution
- **Transport**: `StdioClientTransport` spawning `node dist/index.js` with `AGYCRAFT_READONLY=1`
- **Arguments**:
  ```json
  {
    "cwd": "/home/ycwang/work/marketsightai/code/MarketSightAI",
    "lang": "en",
    "include_details": false
  }
  ```
- **Observed Outcome (`PASS`)**:
  - `listTools` (`88 ms` connect + list) returned all `6` tools: `analyze_token_usage`, `get_saving_recommendations`, `diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`, `audit_environment`.
  - `audit_environment` (`54 ms`) returned structured JSON with:
    - `mcp_summary`: `configured_servers: 10`, `active_servers: 9`, `total_tools: 160`, `per_turn_manifest_tokens: 653`, `estimated_lazy_savings_pct: 99`, `dead_entrypoints: []`.
    - `rules_hygiene`: `total_rules_count: 9`, `total_skills_count: 21`, `always_loaded_tokens: 10401`, `skill_frontmatter_tokens: 2004`, `total_resident_tokens: 12405`.
    - `mcp_checks` (`3` items) and `doctor_issues` (`8` non-ok items), excluding full server lists when `include_details: false`.
