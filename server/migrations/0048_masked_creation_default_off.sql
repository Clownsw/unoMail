-- Masked addresses are opt-in per mailbox: max_masks=0 means the feature is off.
-- Existing mailboxes are switched off, and their live masks are disabled so neither
-- delivery nor sending can use them until an administrator opts the mailbox back in.
-- New mailboxes get max_masks=0 from the trigger below; mail and reservations are kept.
INSERT OR IGNORE INTO masked_account_policy(account_id, max_masks)
  SELECT id, 0 FROM accounts;
UPDATE masked_account_policy SET max_masks = 0;
INSERT INTO masked_changes(account_id, kind, item_id, change)
  SELECT account_id, 'masked', id, 'updated' FROM masked_addresses WHERE enabled = 1;
UPDATE masked_addresses SET enabled = 0, updated_at = CAST(strftime('%s', 'now') AS INTEGER) WHERE enabled = 1;
CREATE TRIGGER mask_opt_in_required AFTER INSERT ON accounts BEGIN
  INSERT INTO masked_account_policy(account_id, max_masks) VALUES(NEW.id, 0);
END;
