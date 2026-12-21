DROP TRIGGER IF EXISTS queue_operator_email;

ALTER TABLE thread ADD COLUMN latest_reply_cursor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread ADD COLUMN last_customer_at INTEGER;
ALTER TABLE thread ADD COLUMN last_operator_at INTEGER;
ALTER TABLE thread ADD COLUMN last_agent_at INTEGER;

UPDATE message
SET
  customer_visible_text = coalesce(customer_visible_text, original_text),
  operator_visible_text = coalesce(operator_visible_text, original_text),
  processing_status = 'succeeded',
  customer_availability = 'available',
  failure_stage = NULL,
  failure_code = NULL,
  updated_at = max(updated_at, accepted_at)
WHERE direction = 'customer_to_operator'
  AND (
    processing_status IN ('processing', 'retrying')
    OR (processing_status = 'succeeded' AND customer_availability <> 'available')
  );

INSERT INTO message (
  id,
  workspace_id,
  inbox_id,
  thread_id,
  client_message_id,
  workflow_instance_id,
  direction,
  attachments,
  author_kind,
  author_name,
  original_text,
  original_language,
  reply_translation,
  reply_translation_request,
  customer_visible_text,
  customer_visible_language,
  operator_visible_text,
  accepted_at,
  processing_generation,
  processing_status,
  customer_availability,
  operator_projection_status,
  discord_audit_status,
  created_at,
  updated_at
)
SELECT
  r.message_id,
  r.workspace_id,
  r.inbox_id,
  r.thread_id,
  NULL,
  r.message_id,
  'operator_to_customer',
  '[]',
  'agent',
  coalesce(json_extract(r.envelope, '$.authorName'), json_extract(r.envelope, '$.agent.name')),
  coalesce(json_extract(r.request_json, '$.text'), json_extract(r.envelope, '$.originalText')),
  NULL,
  'off',
  'off',
  coalesce(json_extract(r.request_json, '$.text'), json_extract(r.envelope, '$.originalText')),
  NULL,
  coalesce(json_extract(r.request_json, '$.text'), json_extract(r.envelope, '$.originalText')),
  r.created_at,
  1,
  'succeeded',
  'available',
  'not_applicable',
  'not_applicable',
  r.created_at,
  r.created_at
FROM agent_reply r
JOIN thread t
  ON t.id = r.thread_id
 AND t.workspace_id = r.workspace_id
 AND t.inbox_id = r.inbox_id
WHERE t.status = 'open'
  AND json_valid(r.request_json)
  AND json_valid(r.envelope)
  AND coalesce(json_extract(r.request_json, '$.translate'), 'off') = 'off'
  AND coalesce(json_extract(r.envelope, '$.replyTranslation'), 'off') = 'off'
  AND coalesce(json_extract(r.envelope, '$.replyTranslationRequest'), 'off') = 'off'
  AND typeof(coalesce(json_extract(r.request_json, '$.text'), json_extract(r.envelope, '$.originalText'))) = 'text'
  AND length(coalesce(json_extract(r.request_json, '$.text'), json_extract(r.envelope, '$.originalText'))) BETWEEN 1 AND 6000
  AND length(trim(coalesce(json_extract(r.request_json, '$.text'), json_extract(r.envelope, '$.originalText')))) > 0
  AND NOT EXISTS (
    SELECT 1
    FROM message m
    WHERE m.id = r.message_id
  )
ON CONFLICT DO NOTHING;

UPDATE message
SET
  customer_visible_text = coalesce(customer_visible_text, original_text),
  operator_visible_text = coalesce(operator_visible_text, original_text),
  processing_status = 'succeeded',
  customer_availability = 'available',
  failure_stage = NULL,
  failure_code = NULL,
  updated_at = max(updated_at, accepted_at)
WHERE direction = 'operator_to_customer'
  AND processing_status IN ('processing', 'retrying')
  AND (
    (
      (reply_translation IS NULL OR reply_translation = 'off')
      AND (reply_translation_request IS NULL OR reply_translation_request = 'off')
    )
    OR (customer_availability = 'available' AND customer_visible_text IS NOT NULL)
  );

UPDATE message
SET
  processing_status = 'failed',
  customer_availability = 'not_available',
  failure_stage = 'translation',
  failure_code = 'translation_removed',
  updated_at = max(updated_at, accepted_at)
WHERE direction = 'operator_to_customer'
  AND processing_status IN ('processing', 'retrying')
  AND customer_availability <> 'available'
  AND (
    (reply_translation IS NOT NULL AND reply_translation <> 'off')
    OR (reply_translation_request IS NOT NULL AND reply_translation_request <> 'off')
  );

INSERT INTO customer_transcript_entry (
  workspace_id,
  inbox_id,
  thread_id,
  message_id,
  processing_generation,
  event_kind,
  event_at
)
SELECT
  m.workspace_id,
  m.inbox_id,
  m.thread_id,
  m.id,
  m.processing_generation,
  'available',
  m.updated_at
FROM message m
WHERE m.customer_availability = 'available'
  AND m.customer_visible_text IS NOT NULL
  AND (m.processing_status = 'succeeded' OR m.direction = 'operator_to_customer')
  AND NOT EXISTS (
    SELECT 1
    FROM customer_transcript_entry e
    WHERE e.message_id = m.id
      AND e.event_kind = 'available'
  )
ORDER BY m.accepted_at, m.row_id
ON CONFLICT DO NOTHING;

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
      AND m.customer_availability = 'available'
      AND m.author_kind IS NOT 'agent'
  ),
  last_agent_at = (
    SELECT max(m.accepted_at)
    FROM message m
    WHERE m.workspace_id = thread.workspace_id
      AND m.thread_id = thread.id
      AND m.direction = 'operator_to_customer'
      AND m.customer_availability = 'available'
      AND m.author_kind = 'agent'
  );

UPDATE thread
SET
  last_activity_at = max(
    last_activity_at,
    coalesce(last_customer_at, 0),
    coalesce(last_operator_at, 0),
    coalesce(last_agent_at, 0)
  ),
  updated_at = max(
    updated_at,
    coalesce(last_customer_at, 0),
    coalesce(last_operator_at, 0),
    coalesce(last_agent_at, 0)
  );

-- These keep the thread columns above correct no matter which Worker version writes the message.
-- That covers the gap between migrating and deploying, and a rollback.
-- The previous Worker may never mark a customer message 'available', so customers count on arrival.
CREATE TRIGGER track_customer_message AFTER INSERT ON message
WHEN NEW.direction = 'customer_to_operator'
BEGIN
  UPDATE thread
  SET
    last_customer_at = max(coalesce(last_customer_at, 0), NEW.accepted_at),
    last_activity_at = max(last_activity_at, NEW.accepted_at),
    updated_at = max(updated_at, NEW.accepted_at)
  WHERE id = NEW.thread_id;
END;

CREATE TRIGGER track_available_reply AFTER INSERT ON customer_transcript_entry
WHEN NEW.event_kind = 'available'
BEGIN
  UPDATE thread
  SET
    latest_reply_cursor = max(thread.latest_reply_cursor, NEW.row_id),
    last_operator_at = iif(
      m.author_kind IS NOT 'agent',
      max(coalesce(thread.last_operator_at, 0), m.accepted_at),
      thread.last_operator_at
    ),
    last_agent_at = iif(
      m.author_kind IS 'agent',
      max(coalesce(thread.last_agent_at, 0), m.accepted_at),
      thread.last_agent_at
    ),
    last_activity_at = max(thread.last_activity_at, m.accepted_at),
    updated_at = max(thread.updated_at, NEW.event_at)
  FROM message m
  WHERE m.id = NEW.message_id
    AND m.direction = 'operator_to_customer'
    AND thread.id = NEW.thread_id;
END;

CREATE INDEX IF NOT EXISTS attachment_message_idx ON attachment(message_id);
