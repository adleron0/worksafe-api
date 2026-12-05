-- Segredo do cliente OAuth do MCP: fica só o hash (clientSecretHash).
-- Os registros antigos guardavam o segredo em texto dentro do metadata.
UPDATE "Mcp_Client" SET "metadata" = "metadata" - 'client_secret' WHERE "metadata" ? 'client_secret';
