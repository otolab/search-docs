---
"@search-docs/server": patch
"@search-docs/mcp-server": patch
"@search-docs/cli": patch
---

Separate non-Docker server, MCP, and CLI logs by process, record startup metadata, and bound rotated log history. Docker MCP logs go to the container logging driver instead of project log files (#179).
