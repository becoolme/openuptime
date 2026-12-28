/** What each capability a probe advertises lets it check, in words an operator uses. Unknown ids are shown as they are. */
export const CAPABILITY_LABEL: Record<string, string> = {
  "api-flow-v1": "Multi-step API checks",
  "body-changes-v1": "Whole-response changes",
  "field-changes-v1": "Field changes",
  "http-request-body-v1": "Request bodies and methods",
  "icmp-ping-v1": "Ping",
  "json-assert-v1": "JSON assertions",
  "json-assert-v2": "Typed JSON assertions",
  "keyword-regex-v1": "Keyword patterns",
  "mcp-monitor-v2": "MCP servers",
  "outbound-probe-v1": "Outbound connection",
  "status-spec-v1": "Status lists and ranges",
};

/** The command that starts an enrolled probe, ready to paste. Same flags as the multi-region guide. */
export const probeCommand = (origin: string, token: string) =>
  `docker run -d --restart unless-stopped \\\n  -e OPENUPTIME_URL=${origin} \\\n  -e PROBE_TOKEN=${token} \\\n  -e ALLOW_PRIVATE_TARGETS=true \\\n  openuptime-probe`;
