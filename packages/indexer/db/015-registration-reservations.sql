-- Older attempts lack a trusted nonce. They stay fenced until a matching
-- registration is indexed or an operator reconciles them.
ALTER TABLE fusion_app.registration_queue
  ADD COLUMN reserved_nonce bigint CHECK (reserved_nonce >= 0),
  ADD COLUMN attempt_deadline timestamptz,
  ADD CHECK ((reserved_nonce IS NULL) = (attempt_deadline IS NULL));
