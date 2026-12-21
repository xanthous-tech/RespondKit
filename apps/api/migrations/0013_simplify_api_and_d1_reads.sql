DROP TRIGGER IF EXISTS queue_operator_email;

ALTER TABLE thread ADD COLUMN latest_reply_cursor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread ADD COLUMN last_customer_at INTEGER;
ALTER TABLE thread ADD COLUMN last_operator_at INTEGER;
ALTER TABLE thread ADD COLUMN last_agent_at INTEGER;

UPDATE thread
SET
  latest_reply_cursor = coalesce((
    SELECT max(e.row_id)
    FROM customer_transcript_entry e
    JOIN message m
      ON m.id = e.message_id
     AND m.workspace_id = e.workspace_id
     AND m.inbox_id = e.inbox_id
     AND m.thread_id = e.thread_id
    WHERE e.workspace_id = thread.workspace_id
      AND e.inbox_id = thread.inbox_id
      AND e.thread_id = thread.id
      AND e.event_kind = 'available'
      AND m.direction = 'operator_to_customer'
      AND m.customer_availability = 'available'
  ), 0),
  last_customer_at = (
    SELECT max(m.accepted_at)
    FROM message m
    WHERE m.workspace_id = thread.workspace_id
      AND m.thread_id = thread.id
      AND m.direction = 'customer_to_operator'
  ),
  last_operator_at = (
    SELECT max(m.accepted_at)
    FROM message m
    WHERE m.workspace_id = thread.workspace_id
      AND m.thread_id = thread.id
      AND m.direction = 'operator_to_customer'
      AND (m.author_kind IS NULL OR m.author_kind <> 'agent')
  ),
  last_agent_at = (
    SELECT max(m.accepted_at)
    FROM message m
    WHERE m.workspace_id = thread.workspace_id
      AND m.thread_id = thread.id
      AND m.direction = 'operator_to_customer'
      AND m.author_kind = 'agent'
  );

CREATE INDEX IF NOT EXISTS attachment_message_idx ON attachment(message_id);
