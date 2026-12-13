import { useState } from "react";
import type { McpPanelSnapshot, McpToolView } from "@contract/mcp";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";

export function McpExposureNotice({ tool }: { tool: McpToolView }) {
  const { t } = useI18n();
  if (tool.exposureReason !== "invalid-parameter-name") return null;
  return (
    <p role="status" style={{ fontSize: 12, lineHeight: 1.5, gridColumn: "1 / -1", margin: 0 }}>
      {t(
        "mcpSchemaFallback",
        "{tool} has a parameter name that model APIs reject. Only Codemode can call it. Your direct setting and permissions are unchanged.",
      ).replace("{tool}", tool.originalName)}
      {tool.codemodeDisabled && " " + t("mcpCodemodeUnavailable", "Codemode is disabled in this session.")}
    </p>
  );
}

export function McpToolsPanel({
  sessionId,
  panel,
  onChanged,
  server,
}: {
  sessionId: string;
  panel?: McpPanelSnapshot;
  onChanged(): void | Promise<void>;
  server?: string;
}) {
  const { t } = useI18n(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string>();
  const toggle = async (name: string, enabled: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      const names = new Set((panel?.tools ?? []).filter((tool) => tool.executionAllowed).map((tool) => tool.name));
      if (enabled) names.add(name);
      else names.delete(name);
      if (names.size) for (const entry of panel?.entryTools ?? []) names.add(entry);
      await call("mcp.grants", { sessionId, toolNames: [...names] });
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const servers = [
    ...new Set(panel?.tools.filter((tool) => !server || tool.server === server).map((tool) => tool.server) ?? []),
  ];
  return (
    <section className="mcp-tools">
      <h4>{t("mcpSessionTools", "Session MCP tool permissions")}</h4>
      <p>
        {t(
          "mcpPermissionHelp",
          "MCP tools ask for permission on first use. Access applies to this session. Turn a tool off below to revoke it.",
        )}
      </p>
      <details>
        <summary>{t("mcpEntryPoints", "Model entry points")}</summary>
        {panel?.entryTools?.map((name) => (
          <label key={name}>
            <input
              type="checkbox"
              checked={panel.declaredEntries?.includes(name) ?? false}
              disabled={busy || panel.emptyTools}
              onChange={(event) => {
                const declarations = new Set([
                  ...(panel.declaredEntries ?? []),
                  ...panel.tools.filter((tool) => tool.active).map((tool) => tool.name),
                ]);
                if (event.target.checked) declarations.add(name);
                else declarations.delete(name);
                setBusy(true);
                void call("mcp.declarations", { sessionId, toolNames: [...declarations] })
                  .then(onChanged)
                  .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setBusy(false));
              }}
            />
            {name}
          </label>
        ))}
      </details>
      {error && (
        <p role="alert" className="mcp-error">
          {error}
        </p>
      )}
      {servers.map((server) => (
        <details key={server}>
          <summary>{server}</summary>
          {panel?.tools
            .filter((tool) => tool.server === server)
            .map((tool) => (
              <div key={tool.name} className="mcp-tool-row">
                <label>
                  <input
                    type="checkbox"
                    checked={tool.executionAllowed}
                    disabled={busy || !tool.callable || panel?.emptyTools}
                    onChange={(event) => void toggle(tool.name, event.target.checked)}
                  />
                  {tool.resource ? t("mcpReadResource", "Read resource") : tool.originalName}
                </label>
                <span>
                  {tool.exposure} · {tool.active ? t("mcpDeclared", "Declared") : t("mcpNotDeclared", "Not declared")} ·{" "}
                  {tool.callable ? t("mcpCallable", "Available for lookup") : t("mcpNotCallable", "Unavailable")}
                </span>
                <McpExposureNotice tool={tool} />
                <details>
                  <summary>{t("mcpToolDetails", "Tool schema and hints")}</summary>
                  <p>{tool.description}</p>
                  <pre>{JSON.stringify({ parameters: tool.inputSchema, annotations: tool.annotations }, null, 2)}</pre>
                </details>
              </div>
            ))}
        </details>
      ))}
      {!servers.length && <p>{t("mcpNoTools", "No connected MCP tools in this session.")}</p>}
      {panel?.emptyTools && <p>{t("mcpEmptyTools", "Enable a session tool preset to grant MCP tools.")}</p>}
    </section>
  );
}
