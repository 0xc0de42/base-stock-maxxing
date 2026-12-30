-- Deleting a request cancels it. The API cannot alter a pending action,
-- inspect historical results, or publish evidence. Both owners purge expired
-- rows independently to cover crashes and lost connections.
CREATE TABLE fusion_app.review_request (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  request_id uuid NOT NULL,
  runtime_generation text NOT NULL CHECK (runtime_generation ~ '^[0-9a-f]{64}$'),
  manifest_hash fusion_app.hash NOT NULL,
  deployment_hash fusion_app.hash NOT NULL,
  block_number bigint NOT NULL CHECK (block_number>0),
  block_hash fusion_app.hash NOT NULL,
  policy_version int NOT NULL CHECK (policy_version=1),
  action_digest fusion_app.hash NOT NULL,
  sender text CHECK (sender ~ '^0x[0-9a-f]{40}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text)<=65536),
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  deadline timestamptz NOT NULL,
  CHECK (deadline > requested_at AND deadline <= requested_at+interval '35 seconds'),
  CHECK (CASE payload->>'kind'
    WHEN 'basket' THEN sender IS NOT NULL AND sender=lower(payload->'action'->>'sender')
      AND block_hash=payload->'action'->>'blockHash' AND payload ? 'action'
    WHEN 'child' THEN sender IS NULL AND payload ? 'draftDigest' AND payload ? 'candidates'
    ELSE false END IS TRUE),
  PRIMARY KEY (scope_id,generation_id,request_id)
);
CREATE INDEX review_deadline ON fusion_app.review_request(deadline);
GRANT SELECT, INSERT, DELETE ON fusion_app.review_request TO fusion;

CREATE TABLE chain_ops.review_result (
  scope_id text NOT NULL,
  generation_id text NOT NULL,
  request_id uuid NOT NULL,
  runtime_generation text NOT NULL CHECK (runtime_generation ~ '^[0-9a-f]{64}$'),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^0x[0-9a-f]{64}$'),
  deployment_hash text NOT NULL CHECK (deployment_hash ~ '^0x[0-9a-f]{64}$'),
  block_number bigint NOT NULL CHECK (block_number>0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  policy_version int NOT NULL CHECK (policy_version=1),
  action_digest text NOT NULL CHECK (action_digest ~ '^0x[0-9a-f]{64}$'),
  sender text CHECK (sender ~ '^0x[0-9a-f]{40}$'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=1048576),
  verified_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > verified_at AND expires_at <= verified_at+interval '10 seconds'),
  PRIMARY KEY (scope_id,generation_id,request_id)
);
CREATE INDEX review_expiry ON chain_ops.review_result(expires_at);
GRANT SELECT, INSERT, DELETE ON chain_ops.review_result TO chain_reader;
