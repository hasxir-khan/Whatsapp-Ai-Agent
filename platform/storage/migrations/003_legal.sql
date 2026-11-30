-- The three tables contain public copy, operator public facts, and private
-- acceptance evidence, respectively. The runtime cannot edit published history.
CREATE TABLE platform.legal_config(id INTEGER PRIMARY KEY CHECK(id=1),facts JSONB NOT NULL);
ALTER TABLE platform.legal_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.legal_config FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.legal_config FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.legal_config TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.legal_config TO platform_app;

CREATE TABLE platform.legal_releases(revision INTEGER PRIMARY KEY,version TEXT UNIQUE NOT NULL,effective_on TEXT NOT NULL,published_at TIMESTAMPTZ NOT NULL,changelog TEXT NOT NULL,material_version TEXT NOT NULL,documents JSONB NOT NULL,claims JSONB NOT NULL);
ALTER TABLE platform.legal_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.legal_releases FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.legal_releases FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.legal_releases TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.legal_releases TO platform_app;
CREATE TRIGGER guard_history BEFORE UPDATE OR DELETE ON platform.legal_releases FOR EACH ROW EXECUTE FUNCTION platform.guard_history();

CREATE TABLE platform.legal_acceptances(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,slug TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('terms','privacy','dpa')),version TEXT NOT NULL,material_version TEXT NOT NULL,accepted_at TIMESTAMPTZ NOT NULL,fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),CHECK((kind='dpa' AND length(slug)>0) OR (kind<>'dpa' AND slug='')),UNIQUE(account_id,slug,kind,version));
ALTER TABLE platform.legal_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.legal_acceptances FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.legal_acceptances FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.legal_acceptances TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.legal_acceptances TO platform_app;
ALTER TABLE platform.legal_acceptances ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
-- Legacy evidence is included in export/erasure; the app does not need UPDATE.
GRANT SELECT, INSERT, DELETE ON TABLE platform.consents TO platform_app;
UPDATE platform.consents SET ip=NULL WHERE ip IS NOT NULL;
UPDATE platform.sessions SET ip=NULL WHERE ip IS NOT NULL;
UPDATE platform.platform_audit SET ip=NULL WHERE ip IS NOT NULL;
