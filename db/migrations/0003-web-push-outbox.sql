CREATE TABLE web_push_outbox (
  tenant_id uuid NOT NULL DEFAULT qm_bound_tenant(),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  endpoint text NOT NULL,
  person text NOT NULL,
  session_id text NOT NULL,
  seq bigint NOT NULL,
  title text,
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, endpoint) REFERENCES web_push_subscriptions ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, seq) REFERENCES items ON DELETE CASCADE
);

CREATE INDEX web_push_outbox_due ON web_push_outbox (due_at, tenant_id);
ALTER TABLE web_push_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_push_outbox
  USING (tenant_id = qm_bound_tenant()) WITH CHECK (tenant_id = qm_bound_tenant());

CREATE FUNCTION due_web_push_tenants() RETURNS TABLE(tenant_id uuid, id text)
LANGUAGE sql SECURITY DEFINER SET search_path TO public, pg_temp
AS $$ SELECT DISTINCT p.tenant_id, ''::text FROM web_push_outbox p
       WHERE p.due_at <= now() AND p.tenant_id IN (SELECT qm_serving_tenants()) $$;
