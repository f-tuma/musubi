-- Musubi once read a task's dates without a rule (RDATE) as no repetition.
-- One full read of each CalDAV calendar that holds tasks heals what was
-- imported then (upsertExternalTask); later reads stay incremental. The
-- checkpoint moves so a read in flight cannot store its older cursor.
UPDATE "external_calendars" SET "cursor" = NULL, "checkpoint_revision" = "checkpoint_revision" + 1
WHERE "provider" = 'caldav' AND "supports_tasks" AND "calendar_id" IS NOT NULL AND "cursor" IS NOT NULL;
--> statement-breakpoint
-- Musubi 0.2.24 stored a task write that landed as a conflict that may have
-- written (uncertain) when a pull read another version before its
-- acknowledgement; such a row has no discard, retry or resend. It becomes
-- unconfirmed once, so the next delivery reads the calendar again.
UPDATE "task_outbox" SET "status" = 'unconfirmed', "updated_at" = now()
WHERE "status" = 'conflict' AND "uncertain" AND "error_code" = 'task-provider-conflict';
