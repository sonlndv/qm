CREATE INDEX CONCURRENTLY IF NOT EXISTS items_recent_replies ON items (tenant_id, session_id, seq DESC) WHERE kind = 'AgentMessage';
