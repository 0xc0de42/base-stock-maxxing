// Published with the same scoped, read-only view switch as the event ledger.
export const projectionColumns = {
  route_registration:
    "event_id, executor, factory, verifier, route_policy_version, asset, issuer, route_digest, position_id, attestation_position_id, route, evidence, binding_block, binding_hash",
  clanker_market: "event_id, executor, asset, pool_id, tick_spacing, registration_event_id",
  vault_binding:
    "vault, source_id, version, settlement_token, binding_block, binding_hash, creation_event_id, implementation, assets, metadata_uri, deposit_rate, withdrawal_rate, accumulation_bps",
  vault_state: "vault, supply, closed, cash_balance, last_event_id",
  vault_asset: "vault, asset_index, asset, child_vault, collateral, last_event_id",
  position: "vault, holder, balance, last_event_id",
  share_transfer: "event_id, vault, sender, recipient, shares",
  fee_charge: "event_id, vault, holder, is_deposit, gross, total_fee, protocol_fee, creator_fee, accumulation_fee",
  fee_escrow:
    "escrow, vault, source_id, version, settlement_token, binding_block, binding_hash, creation_event_id, protocol_recipient, initial_creator_recipient, creator_recipient",
  fee_credit: "event_id, escrow, recipient, currency, amount",
  fee_claim: "event_id, escrow, recipient, currency, destination, amount",
  recipient_change: "event_id, escrow, previous_recipient, next_recipient",
  fee_balance: "escrow, recipient, currency, credited, claimed, outstanding, last_event_id",
};
