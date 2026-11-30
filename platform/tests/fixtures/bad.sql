CREATE TABLE platform.fixture(id integer);
-- ALTER TABLE platform.fixture FORCE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE platform.fixture TO authenticated;
