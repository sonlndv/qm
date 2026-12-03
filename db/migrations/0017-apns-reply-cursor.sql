SET LOCAL lock_timeout = '5s';
ALTER TABLE public.participants ADD COLUMN apns_notified_at bigint;
