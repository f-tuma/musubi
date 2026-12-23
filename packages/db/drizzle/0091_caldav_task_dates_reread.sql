-- Musubi once read a task's dates without a rule (RDATE) as no repetition.
-- One full read of each CalDAV calendar that holds tasks heals what was
-- imported then (upsertExternalTask); later reads stay incremental. The
-- checkpoint moves so a read in flight cannot store its older cursor.
UPDATE "external_calendars" SET "cursor" = NULL, "checkpoint_revision" = "checkpoint_revision" + 1
WHERE "provider" = 'caldav' AND "supports_tasks" AND "calendar_id" IS NOT NULL AND "cursor" IS NOT NULL;
