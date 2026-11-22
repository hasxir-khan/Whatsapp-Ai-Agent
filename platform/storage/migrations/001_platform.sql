-- PostgreSQL >= 15. Run only as platform_migrator, after DBA bootstrap.
CREATE SCHEMA platform AUTHORIZATION platform_migrator;
REVOKE ALL ON SCHEMA platform FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA platform TO platform_app;
ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator IN SCHEMA platform REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator IN SCHEMA platform REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator IN SCHEMA platform REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE platform.schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE platform.schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.schema_migrations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.schema_migrations FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.schema_migrations TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT ON TABLE platform.schema_migrations TO platform_app;

CREATE TABLE platform.db_canary(id UUID PRIMARY KEY);
ALTER TABLE platform.db_canary ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.db_canary FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.db_canary FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.db_canary TO platform_app USING (id::text = current_setting('platform.probe', true)) WITH CHECK (id::text = current_setting('platform.probe', true));
GRANT SELECT, INSERT, DELETE ON TABLE platform.db_canary TO platform_app;

CREATE TABLE platform.accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    email_norm TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    role TEXT NOT NULL DEFAULT 'owner',
    status TEXT NOT NULL DEFAULT 'active',
    email_verified INTEGER NOT NULL DEFAULT 0,
    trial_seen INTEGER NOT NULL DEFAULT 0,
    disposable_domain INTEGER NOT NULL DEFAULT 0,
    exported_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL,
    last_login_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ
  );
ALTER TABLE platform.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.accounts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.accounts FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.accounts TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.accounts TO platform_app;

CREATE TABLE platform.sessions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    ip TEXT,
    user_agent TEXT,
    revoked_at TIMESTAMPTZ
  );
ALTER TABLE platform.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.sessions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.sessions FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.sessions TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.sessions TO platform_app;

CREATE TABLE platform.otp_codes (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    account_id TEXT,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ
  );
ALTER TABLE platform.otp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.otp_codes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.otp_codes FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.otp_codes TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.otp_codes TO platform_app;

CREATE TABLE platform.consents (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    version TEXT NOT NULL,
    accepted_at TIMESTAMPTZ NOT NULL,
    ip TEXT
  );
ALTER TABLE platform.consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.consents FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.consents FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.consents TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.consents TO platform_app;

CREATE TABLE platform.plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    trial_days INTEGER NOT NULL DEFAULT 14,
    price INTEGER NOT NULL DEFAULT 0,
    limits JSONB NOT NULL,
    features JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
  );
ALTER TABLE platform.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.plans FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.plans FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.plans TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.plans TO platform_app;

CREATE TABLE platform.tenants (
    slug TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    name TEXT NOT NULL,
    number TEXT CHECK(number ~ '^n:[0-9a-f]{64}$'),
    plan_id TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    provision_step INTEGER NOT NULL DEFAULT 0,
    provision_error TEXT,
    paused_reason TEXT,
    trial_ends_at TIMESTAMPTZ,
    link_status TEXT NOT NULL DEFAULT 'unlinked',
    link_updated_at TIMESTAMPTZ,
    link_error TEXT,
    template TEXT,
    port INTEGER,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  );
ALTER TABLE platform.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.tenants FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.tenants FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.tenants TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.tenants TO platform_app;

CREATE TABLE platform.memberships (
    account_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, slug)
  );
ALTER TABLE platform.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.memberships FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.memberships FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.memberships TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.memberships TO platform_app;

CREATE TABLE platform.tenant_secrets (
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (slug, name)
  );
ALTER TABLE platform.tenant_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.tenant_secrets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.tenant_secrets FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.tenant_secrets TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.tenant_secrets TO platform_app;

CREATE TABLE platform.wizard_drafts (
    slug TEXT PRIMARY KEY,
    step INTEGER NOT NULL DEFAULT 1,
    data JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  );
ALTER TABLE platform.wizard_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.wizard_drafts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.wizard_drafts FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.wizard_drafts TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.wizard_drafts TO platform_app;

CREATE TABLE platform.usage_events (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    tenant TEXT NOT NULL,
    event_uid TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    day TEXT NOT NULL,
    month TEXT NOT NULL,
    provider TEXT,
    model TEXT,
    agent TEXT,
    kind TEXT NOT NULL,
    conversation TEXT CHECK(conversation ~ '^id-[a-p]{16}$'),
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0
  );
ALTER TABLE platform.usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.usage_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.usage_events FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.usage_events TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.usage_events TO platform_app;
CREATE UNIQUE INDEX usage_events_tenant_uid ON platform.usage_events (tenant, event_uid);
CREATE INDEX usage_events_tenant_day ON platform.usage_events (tenant, day);

CREATE TABLE platform.platform_audit (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL,
    account_id TEXT,
    tenant TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    ip TEXT,
    ok INTEGER NOT NULL DEFAULT 1
  );
ALTER TABLE platform.platform_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.platform_audit FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.platform_audit FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.platform_audit TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.platform_audit TO platform_app;

CREATE TABLE platform.platform_notifications (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL,
    account_id TEXT NOT NULL,
    tenant TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    read_at TIMESTAMPTZ
  );
ALTER TABLE platform.platform_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.platform_notifications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.platform_notifications FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.platform_notifications TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.platform_notifications TO platform_app;

CREATE TABLE platform.trial_numbers (
    number TEXT CHECK(number ~ '^n:[0-9a-f]{64}$') PRIMARY KEY,
    account_id TEXT NOT NULL UNIQUE,
    granted_at TIMESTAMPTZ NOT NULL
  );
ALTER TABLE platform.trial_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.trial_numbers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.trial_numbers FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.trial_numbers TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.trial_numbers TO platform_app;

CREATE TABLE platform.tenant_keys (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    provider TEXT NOT NULL,
    slot INTEGER NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    fingerprint TEXT NOT NULL,
    fingerprint_hash TEXT,
    secret TEXT NOT NULL CHECK(secret ~ '^v1[.]' OR (status='revoked' AND secret='')),
    status TEXT NOT NULL DEFAULT 'active',
    label TEXT,
    added_by TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    rotated_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    last_tested_at TIMESTAMPTZ,
    test_state TEXT,
    health TEXT NOT NULL DEFAULT 'unknown',
    health_at TIMESTAMPTZ
  );
ALTER TABLE platform.tenant_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.tenant_keys FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.tenant_keys FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.tenant_keys TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.tenant_keys TO platform_app;
CREATE INDEX tenant_keys_slug ON platform.tenant_keys (slug, provider, status);

CREATE TABLE platform.compatibility_runs (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,
    categories JSONB,
    scenarios INTEGER NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 0,
    consent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL,
    detail TEXT
  , insertion_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE);
ALTER TABLE platform.compatibility_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.compatibility_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.compatibility_runs FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.compatibility_runs TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.compatibility_runs TO platform_app;
CREATE INDEX compatibility_runs_slug ON platform.compatibility_runs (slug, created_at);

CREATE TABLE platform.settings_undo (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    token TEXT NOT NULL,
    before TEXT NOT NULL CHECK(before='tenant-backup'),
    changed JSONB,
    account_id TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    undone_at TIMESTAMPTZ
  , insertion_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE);
ALTER TABLE platform.settings_undo ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.settings_undo FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.settings_undo FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.settings_undo TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.settings_undo TO platform_app;
CREATE INDEX settings_undo_slug ON platform.settings_undo (slug, created_at);
ALTER TABLE platform.usage_events ADD COLUMN key_slot INTEGER;
ALTER TABLE platform.usage_events ADD COLUMN key_last4 TEXT;
ALTER TABLE platform.usage_events ADD COLUMN key_ref TEXT;
ALTER TABLE platform.usage_events ADD COLUMN error_category TEXT;
ALTER TABLE platform.tenants ADD COLUMN test_chat_at TIMESTAMPTZ;
ALTER TABLE platform.tenants ADD COLUMN key_source TEXT;
ALTER TABLE platform.tenants ADD COLUMN model TEXT;
ALTER TABLE platform.tenants ADD COLUMN model_override INTEGER NOT NULL DEFAULT 0;

CREATE TABLE platform.operator_guard(id INTEGER PRIMARY KEY,since TIMESTAMPTZ,failures INTEGER,locked_until TIMESTAMPTZ,last_step BIGINT);
ALTER TABLE platform.operator_guard ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.operator_guard FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.operator_guard FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.operator_guard TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.operator_guard TO platform_app;

CREATE TABLE platform.number_identity_salt(id INTEGER PRIMARY KEY CHECK(id=1),salt TEXT NOT NULL CHECK(salt ~ '^[0-9a-f]{64}$'));
ALTER TABLE platform.number_identity_salt ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.number_identity_salt FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.number_identity_salt FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.number_identity_salt TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.number_identity_salt TO platform_app;

CREATE TABLE platform.report_schema(version INTEGER PRIMARY KEY);
ALTER TABLE platform.report_schema ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.report_schema FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.report_schema FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.report_schema TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.report_schema TO platform_app;

CREATE TABLE platform.r_days(slug TEXT,day TEXT,at TIMESTAMPTZ,digest TEXT,events_complete INTEGER,PRIMARY KEY(slug,day));
ALTER TABLE platform.r_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_days FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_days FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_days TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.r_days TO platform_app;

CREATE TABLE platform.r_people(slug TEXT,day TEXT,who TEXT CHECK(who ~ '^id-[a-p]{16}$'),first_at TIMESTAMPTZ,owner INTEGER,bot INTEGER,bookings INTEGER,orders INTEGER,revenue DOUBLE PRECISION,response_ms DOUBLE PRECISION,outside INTEGER,source TEXT,PRIMARY KEY(slug,day,who));
ALTER TABLE platform.r_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_people FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_people FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_people TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.r_people TO platform_app;

CREATE TABLE platform.r_facts(slug TEXT,metric TEXT,day TEXT,hour INTEGER,a TEXT,b TEXT,n INTEGER,value DOUBLE PRECISION,PRIMARY KEY(slug,metric,day,hour,a,b));
ALTER TABLE platform.r_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_facts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_facts FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_facts TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.r_facts TO platform_app;

CREATE TABLE platform.r_cards(slug TEXT,kind TEXT,day TEXT,at TIMESTAMPTZ,contact TEXT CHECK(contact='' OR contact ~ '^id-[a-p]{16}$'),agent TEXT,type TEXT,outcome TEXT,order_ref INTEGER,data JSONB, insertion_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE NOT NULL);
ALTER TABLE platform.r_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_cards FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_cards FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_cards TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.r_cards TO platform_app;
CREATE INDEX r_cards_page ON platform.r_cards(slug,kind,day,at);
CREATE INDEX r_cards_contact ON platform.r_cards(slug,kind,contact,day,at);
CREATE INDEX r_cards_agent ON platform.r_cards(slug,kind,agent,day,at);
CREATE INDEX r_cards_outcome ON platform.r_cards(slug,kind,outcome,day,at);
CREATE INDEX r_cards_order ON platform.r_cards(slug,kind,order_ref,day);

CREATE TABLE platform.r_state(slug TEXT PRIMARY KEY,zone TEXT,at TIMESTAMPTZ,current JSONB);
ALTER TABLE platform.r_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_state FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_state TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.r_state TO platform_app;

CREATE TABLE platform.r_usage(slug TEXT,day TEXT,hour INTEGER,provider TEXT,model TEXT,agent TEXT,kind TEXT,slot INTEGER,version INTEGER,key_id TEXT,category TEXT,calls INTEGER,tokens BIGINT,estimated INTEGER,errors INTEGER,ms BIGINT,prompt BIGINT,completion BIGINT,last_error_at TIMESTAMPTZ,PRIMARY KEY(slug,hour,day,provider,model,agent,kind,slot,version,key_id,category));
ALTER TABLE platform.r_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_usage FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_usage FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_usage TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.r_usage TO platform_app;

CREATE TABLE platform.r_meter(slug TEXT,day TEXT,who TEXT CHECK(who ~ '^id-[a-p]{16}$'),PRIMARY KEY(slug,day,who));
ALTER TABLE platform.r_meter ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_meter FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_meter FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_meter TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.r_meter TO platform_app;

CREATE TABLE platform.r_cursor(slug TEXT PRIMARY KEY,id BIGINT,zone TEXT,at TIMESTAMPTZ,last_call TIMESTAMPTZ,last_success TIMESTAMPTZ);
ALTER TABLE platform.r_cursor ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.r_cursor FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.r_cursor FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.r_cursor TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.r_cursor TO platform_app;
CREATE INDEX r_usage_provider ON platform.r_usage(hour,day,provider);
CREATE INDEX rpt_backfill ON platform.usage_events(tenant,id);
CREATE INDEX rpt_expire ON platform.usage_events(tenant,created_at);
CREATE INDEX r_facts_expire ON platform.r_facts(slug,day);
CREATE INDEX r_cards_expire ON platform.r_cards(slug,day);
CREATE INDEX r_usage_expire ON platform.r_usage(slug,day);

CREATE TABLE platform.b_plan (version BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, plan TEXT NOT NULL, revision INTEGER NOT NULL, spec JSONB NOT NULL, at TIMESTAMPTZ NOT NULL, UNIQUE(plan,revision));
ALTER TABLE platform.b_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_plan FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_plan FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_plan TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON TABLE platform.b_plan TO platform_app;

CREATE TABLE platform.b_config (id INTEGER PRIMARY KEY, value JSONB NOT NULL);
ALTER TABLE platform.b_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_config FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_config FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_config TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.b_config TO platform_app;

CREATE TABLE platform.b_sub (sid TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, opened TIMESTAMPTZ NOT NULL, trial_end TIMESTAMPTZ NOT NULL, opening_version INTEGER NOT NULL, observed TEXT NOT NULL, paused_reply INTEGER NOT NULL DEFAULT 0,wired INTEGER DEFAULT 0);
ALTER TABLE platform.b_sub ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_sub FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_sub FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_sub TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.b_sub TO platform_app;

CREATE TABLE platform.b_event (id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,sid TEXT NOT NULL,at TIMESTAMPTZ NOT NULL,op TEXT NOT NULL, version INTEGER,units INTEGER,source TEXT UNIQUE,undo INTEGER UNIQUE,wait_days INTEGER,reason TEXT NOT NULL);
ALTER TABLE platform.b_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_event FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_event FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_event TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.b_event TO platform_app;
CREATE INDEX b_event_sid ON platform.b_event(sid,id);

CREATE TABLE platform.b_transition(id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,sid TEXT NOT NULL,at TIMESTAMPTZ NOT NULL,before_state TEXT,after_state TEXT NOT NULL,reason TEXT NOT NULL);
ALTER TABLE platform.b_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_transition FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_transition FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_transition TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.b_transition TO platform_app;

CREATE TABLE platform.b_sequence(year INTEGER,kind TEXT,last INTEGER NOT NULL,PRIMARY KEY(year,kind));
ALTER TABLE platform.b_sequence ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_sequence FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_sequence FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_sequence TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.b_sequence TO platform_app;

CREATE TABLE platform.b_invoice(id TEXT PRIMARY KEY,sid TEXT NOT NULL,version INTEGER NOT NULL,months INTEGER NOT NULL,kind TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,currency TEXT NOT NULL,subtotal BIGINT,tax_bps INTEGER NOT NULL,tax_label TEXT NOT NULL,total BIGINT,invoice_no TEXT UNIQUE,quote_no TEXT UNIQUE,at TIMESTAMPTZ NOT NULL,grant_id BIGINT UNIQUE,request_id TEXT NOT NULL,basis TEXT,methods JSONB NOT NULL,UNIQUE(sid,request_id), insertion_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE);
ALTER TABLE platform.b_invoice ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_invoice FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_invoice FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_invoice TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.b_invoice TO platform_app;
CREATE INDEX b_invoice_sid ON platform.b_invoice(sid,at);

CREATE TABLE platform.b_review(id TEXT PRIMARY KEY,invoice TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('review','more','rejected')),currency TEXT NOT NULL,reason TEXT,at TIMESTAMPTZ NOT NULL,provider TEXT NOT NULL,external TEXT,UNIQUE(provider,external), insertion_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE);
ALTER TABLE platform.b_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_review FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_review FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_review TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.b_review TO platform_app;
CREATE INDEX b_review_invoice ON platform.b_review(invoice);

CREATE TABLE platform.b_payment(id TEXT PRIMARY KEY,invoice TEXT NOT NULL,currency TEXT NOT NULL,amount BIGINT NOT NULL CHECK(amount>0),confirmed TIMESTAMPTZ NOT NULL,receipt TEXT NOT NULL UNIQUE);
ALTER TABLE platform.b_payment ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_payment FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_payment FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_payment TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.b_payment TO platform_app;
CREATE INDEX b_payment_invoice ON platform.b_payment(invoice);

CREATE TABLE platform.b_reversal(payment TEXT PRIMARY KEY,at TIMESTAMPTZ NOT NULL,reason TEXT NOT NULL);
ALTER TABLE platform.b_reversal ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_reversal FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_reversal FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_reversal TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.b_reversal TO platform_app;

CREATE TABLE platform.b_proof(id TEXT PRIMARY KEY,payment TEXT NOT NULL UNIQUE,sid TEXT NOT NULL,at TIMESTAMPTZ NOT NULL,expires TIMESTAMPTZ NOT NULL,digest TEXT NOT NULL,reference TEXT,fields JSONB NOT NULL,checks JSONB NOT NULL,risk TEXT NOT NULL,kind TEXT NOT NULL,purged INTEGER DEFAULT 0);
ALTER TABLE platform.b_proof ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_proof FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_proof FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_proof TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.b_proof TO platform_app;
CREATE INDEX b_proof_hash ON platform.b_proof(digest);
CREATE INDEX b_proof_ref ON platform.b_proof(reference);

CREATE TABLE platform.b_refund(id TEXT PRIMARY KEY,payment TEXT NOT NULL,amount BIGINT NOT NULL,currency TEXT NOT NULL,reason TEXT NOT NULL,at TIMESTAMPTZ NOT NULL);
ALTER TABLE platform.b_refund ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_refund FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_refund FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_refund TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.b_refund TO platform_app;

CREATE TABLE platform.b_delivery(id TEXT PRIMARY KEY,sid TEXT NOT NULL,kind TEXT NOT NULL,channel TEXT NOT NULL,object TEXT NOT NULL,state TEXT DEFAULT 'queued',lease TIMESTAMPTZ,at TIMESTAMPTZ NOT NULL,insertion_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE);
ALTER TABLE platform.b_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_delivery FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_delivery FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_delivery TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform.b_delivery TO platform_app;
CREATE INDEX b_delivery_state ON platform.b_delivery(state,lease);

CREATE TABLE platform.b_provider_event(provider TEXT,id TEXT,sid TEXT NOT NULL,PRIMARY KEY(provider,id));
ALTER TABLE platform.b_provider_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_provider_event FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_provider_event FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_provider_event TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON TABLE platform.b_provider_event TO platform_app;

CREATE TABLE platform.b_churn(month TEXT,state TEXT,n INTEGER NOT NULL,PRIMARY KEY(month,state));
ALTER TABLE platform.b_churn ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_churn FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_churn FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_churn TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.b_churn TO platform_app;

CREATE TABLE platform.b_anonymous(month TEXT,currency TEXT,confirmed BIGINT NOT NULL DEFAULT 0,refunded BIGINT NOT NULL DEFAULT 0,PRIMARY KEY(month,currency));
ALTER TABLE platform.b_anonymous ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.b_anonymous FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform.b_anonymous FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY app_access ON platform.b_anonymous TO platform_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE platform.b_anonymous TO platform_app;

ALTER TABLE platform.sessions ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.otp_codes ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.consents ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.tenants ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.memberships ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.trial_numbers ADD FOREIGN KEY (account_id) REFERENCES platform.accounts (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.memberships ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.tenant_keys ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.tenant_secrets ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.wizard_drafts ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.compatibility_runs ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.settings_undo ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_days ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_people ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_facts ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_cards ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_state ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_usage ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_meter ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.r_cursor ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_sub ADD FOREIGN KEY (slug) REFERENCES platform.tenants (slug) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_event ADD FOREIGN KEY (sid) REFERENCES platform.b_sub (sid) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_transition ADD FOREIGN KEY (sid) REFERENCES platform.b_sub (sid) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_invoice ADD FOREIGN KEY (sid) REFERENCES platform.b_sub (sid) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_delivery ADD FOREIGN KEY (sid) REFERENCES platform.b_sub (sid) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_provider_event ADD FOREIGN KEY (sid) REFERENCES platform.b_sub (sid) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_proof ADD FOREIGN KEY (sid) REFERENCES platform.b_sub (sid) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_event ADD FOREIGN KEY (version) REFERENCES platform.b_plan (version) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_invoice ADD FOREIGN KEY (version) REFERENCES platform.b_plan (version) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_sub ADD FOREIGN KEY (opening_version) REFERENCES platform.b_plan (version) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_invoice ADD FOREIGN KEY (grant_id) REFERENCES platform.b_event (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_event ADD FOREIGN KEY (undo) REFERENCES platform.b_event (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_review ADD FOREIGN KEY (invoice) REFERENCES platform.b_invoice (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_payment ADD FOREIGN KEY (invoice) REFERENCES platform.b_invoice (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_payment ADD FOREIGN KEY (id) REFERENCES platform.b_review (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_proof ADD FOREIGN KEY (payment) REFERENCES platform.b_review (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_reversal ADD FOREIGN KEY (payment) REFERENCES platform.b_payment (id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE platform.b_refund ADD FOREIGN KEY (payment) REFERENCES platform.b_payment (id) DEFERRABLE INITIALLY DEFERRED;

CREATE VIEW platform.b_confirmed WITH (security_invoker=true) AS SELECT p.* FROM platform.b_payment p WHERE NOT EXISTS (SELECT 1 FROM platform.b_reversal x WHERE x.payment=p.id);
REVOKE ALL ON TABLE platform.b_confirmed FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE platform.b_confirmed TO platform_app;

CREATE VIEW platform.b_card WITH (security_invoker=true) AS SELECT r.id,r.invoice,r.at,r.currency,r.provider,r.external,r.insertion_order seq,COALESCE(p.amount,0) amount,p.confirmed,p.receipt,x.at reversed,
    CASE WHEN x.payment IS NOT NULL THEN 'reversed' WHEN p.id IS NOT NULL THEN 'accepted' ELSE r.state END state,
    CASE WHEN x.payment IS NOT NULL THEN x.reason WHEN p.id IS NULL THEN r.reason END reason
    FROM platform.b_review r LEFT JOIN platform.b_payment p ON p.id=r.id LEFT JOIN platform.b_reversal x ON x.payment=p.id;
REVOKE ALL ON TABLE platform.b_card FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE platform.b_card TO platform_app;

-- A tenant can be forgotten only after unlinking its subscription, in the same transaction.
CREATE FUNCTION platform.guard_history() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, platform AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME IN ('b_event','b_transition') THEN
    IF NOT EXISTS (SELECT 1 FROM platform.b_sub WHERE sid = OLD.sid) THEN RETURN OLD; END IF;
  ELSIF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'b_payment' THEN
    IF NOT EXISTS (SELECT 1 FROM platform.b_invoice i JOIN platform.b_sub s USING(sid) WHERE i.id = OLD.invoice) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'immutable' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION platform.guard_history() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_history BEFORE UPDATE OR DELETE ON platform.b_plan FOR EACH ROW EXECUTE FUNCTION platform.guard_history();
CREATE TRIGGER guard_history BEFORE UPDATE OR DELETE ON platform.b_event FOR EACH ROW EXECUTE FUNCTION platform.guard_history();
CREATE TRIGGER guard_history BEFORE UPDATE OR DELETE ON platform.b_transition FOR EACH ROW EXECUTE FUNCTION platform.guard_history();
CREATE TRIGGER guard_history BEFORE UPDATE OR DELETE ON platform.b_payment FOR EACH ROW EXECUTE FUNCTION platform.guard_history();
REVOKE ALL ON ALL SEQUENCES IN SCHEMA platform FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA platform TO platform_app;

CREATE INDEX sessions_account ON platform.sessions(account_id);
CREATE INDEX otp_lookup ON platform.otp_codes(email, purpose, created_at DESC);
CREATE INDEX consents_account ON platform.consents(account_id, accepted_at DESC);
CREATE INDEX tenants_account ON platform.tenants(account_id);
CREATE INDEX tenants_expiry ON platform.tenants(trial_ends_at) WHERE trial_ends_at IS NOT NULL;
CREATE INDEX members_tenant ON platform.memberships(slug);
CREATE INDEX transitions_sub ON platform.b_transition(sid, id);
CREATE INDEX proof_expiry ON platform.b_proof(expires) WHERE purged=0;
CREATE INDEX delivery_sub ON platform.b_delivery(sid);
