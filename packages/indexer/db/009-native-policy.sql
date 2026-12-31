-- Existing deployments retain policy 1. Policy is part of each route job's
-- unique key and the manifest binding, so a new executor requires fresh proof.
ALTER TABLE fusion_app.resolve_route
  DROP CONSTRAINT resolve_route_policy_version_check,
  ADD CONSTRAINT resolve_route_policy_version_check CHECK (policy_version IN (1,2));
ALTER TABLE fusion_app.review_request
  DROP CONSTRAINT review_request_policy_version_check,
  ADD CONSTRAINT review_request_policy_version_check CHECK (policy_version IN (1,2));
ALTER TABLE chain_ops.review_result
  DROP CONSTRAINT review_result_policy_version_check,
  ADD CONSTRAINT review_result_policy_version_check CHECK (policy_version IN (1,2));
