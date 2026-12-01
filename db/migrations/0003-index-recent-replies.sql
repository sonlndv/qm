CREATE INDEX CONCURRENTLY IF NOT EXISTS items_recent_replies ON items (tenant_id, created_at) WHERE kind = 'AgentMessage';
