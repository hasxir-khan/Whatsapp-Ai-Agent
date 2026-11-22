// Additive SQLite upgrade, executed inside the existing boot transaction. The
// v2 file/identity format is unchanged; the old stores need no invented receipts.
export const legalSchema = [
  `CREATE TABLE IF NOT EXISTS legal_config(id INTEGER PRIMARY KEY CHECK(id=1),facts TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS legal_releases(revision INTEGER PRIMARY KEY,version TEXT UNIQUE NOT NULL,effective_on TEXT NOT NULL,published_at TEXT NOT NULL,changelog TEXT NOT NULL,material_version TEXT NOT NULL,documents TEXT NOT NULL,claims TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS legal_acceptances(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),slug TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('terms','privacy','dpa')),version TEXT NOT NULL,material_version TEXT NOT NULL,accepted_at TEXT NOT NULL,fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^a-f0-9]*'),CHECK((kind='dpa' AND length(slug)>0) OR (kind<>'dpa' AND slug='')),UNIQUE(account_id,slug,kind,version))`,
  `CREATE TRIGGER IF NOT EXISTS legal_history_replace BEFORE INSERT ON legal_releases WHEN EXISTS (SELECT 1 FROM legal_releases WHERE revision=NEW.revision OR version=NEW.version) BEGIN SELECT RAISE(ABORT,'immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS legal_receipt_immutable BEFORE UPDATE ON legal_acceptances BEGIN SELECT RAISE(ABORT,'immutable'); END`,
  ...['UPDATE', 'DELETE'].map(
    (op) =>
      `CREATE TRIGGER IF NOT EXISTS legal_history_${op} BEFORE ${op} ON legal_releases BEGIN SELECT RAISE(ABORT,'immutable'); END`,
  ),
];
