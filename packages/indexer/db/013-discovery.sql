ALTER TABLE chain_ops.historical_launch DROP CONSTRAINT historical_launch_check, ADD CHECK(block_number>0 AND block_number<=pin_number AND (block_number<pin_number OR block_hash=pin_hash));
CREATE TABLE chain_ops.trending_proof (
 scope_id text NOT NULL,generation_id text NOT NULL,pin_hash text NOT NULL,
 token text NOT NULL, transaction_hash text, checked_at timestamptz NOT NULL DEFAULT now(),
 outcome text NOT NULL CHECK (outcome IN ('MISSING_HINT','POST_PIN','INVALID_HISTORICAL_LAUNCH',
 'UNSUPPORTED_FACTORY','UPSTREAM_FAILURE','VERIFIED')),
 PRIMARY KEY(scope_id,generation_id,pin_hash,token)
);
GRANT SELECT,INSERT,UPDATE ON chain_ops.trending_proof TO chain_reader;
GRANT SELECT ON chain_ops.trending_proof TO fusion;

-- Only the operator can authorize a batch or an off-ranking digest.
CREATE TABLE fusion_app.registration_control (
 scope_id text NOT NULL,generation_id text NOT NULL,instance_id text NOT NULL,
 deployment_hash text NOT NULL,executor text NOT NULL,policy_version int NOT NULL CHECK(policy_version=2),
 batch bigint NOT NULL DEFAULT 1, max_submissions integer NOT NULL DEFAULT 0 CHECK(max_submissions BETWEEN 0 AND 100),
 PRIMARY KEY(scope_id,generation_id,instance_id,deployment_hash,executor,policy_version)
);
CREATE TABLE fusion_app.registration_request (
 scope_id text NOT NULL,generation_id text NOT NULL,instance_id text NOT NULL,deployment_hash text NOT NULL,
 executor text NOT NULL,policy_version int NOT NULL CHECK(policy_version=2),token text NOT NULL,route_digest text NOT NULL,
 PRIMARY KEY(scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,token,route_digest)
);
CREATE TABLE fusion_app.registration_queue (
 scope_id text NOT NULL,generation_id text NOT NULL,instance_id text NOT NULL,deployment_hash text NOT NULL,
 executor text NOT NULL,policy_version int NOT NULL CHECK(policy_version=2),token text NOT NULL,route_digest text NOT NULL,
 origin text NOT NULL CHECK(origin IN ('operator','ranking')),
 evidence_hash text NOT NULL, batch bigint,updated_at timestamptz NOT NULL DEFAULT now(),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','submitted','confirming','ready','rejected')),
 PRIMARY KEY(scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,token,route_digest)
);
GRANT SELECT ON fusion_app.registration_control,fusion_app.registration_request TO fusion;
GRANT SELECT,INSERT,UPDATE ON fusion_app.registration_queue TO fusion;
CREATE UNIQUE INDEX registration_in_flight ON fusion_app.registration_queue(scope_id,generation_id,instance_id)
 WHERE state IN ('submitted','confirming');
