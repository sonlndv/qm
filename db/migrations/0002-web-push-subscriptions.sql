CREATE TABLE web_push_subscriptions (
  tenant_id uuid NOT NULL DEFAULT qm_bound_tenant() REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  endpoint text NOT NULL,
  person text NOT NULL,
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, endpoint)
);

CREATE INDEX web_push_subscriptions_person ON web_push_subscriptions (tenant_id, person);
ALTER TABLE web_push_subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_push_subscriptions
  USING (tenant_id = qm_bound_tenant()) WITH CHECK (tenant_id = qm_bound_tenant());
