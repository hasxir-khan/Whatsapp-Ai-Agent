-- Existing queued deliveries start with zero attempts; no replay or regrant.
ALTER TABLE platform.b_delivery ADD COLUMN attempts integer NOT NULL DEFAULT 0;
