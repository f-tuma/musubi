CREATE INDEX "event_outbox_finished_idx" ON "event_outbox" USING btree ("updated_at") WHERE "event_outbox"."status" in ('completed', 'not-needed', 'cancelled');--> statement-breakpoint
CREATE INDEX "event_scope_operations_created_at_idx" ON "event_scope_operations" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "task_mutations_created_at_idx" ON "task_mutations" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "task_outbox_finished_idx" ON "task_outbox" USING btree ("updated_at") WHERE "task_outbox"."status" in ('completed', 'not-needed', 'cancelled');