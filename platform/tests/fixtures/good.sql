CREATE TABLE platform.fixture(id integer PRIMARY KEY);
ALTER TABLE platform.fixture ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.fixture FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.fixture FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.fixture TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT ON TABLE platform.fixture TO platform_app;
