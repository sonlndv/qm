SET LOCAL lock_timeout = '5s';

DROP FUNCTION due_web_push_tenants();
DROP TABLE web_push_outbox;

ALTER TABLE web_push_subscriptions
  ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid(),
  DROP CONSTRAINT web_push_subscriptions_pkey,
  ADD PRIMARY KEY (tenant_id, id),
  ADD UNIQUE (tenant_id, endpoint);
