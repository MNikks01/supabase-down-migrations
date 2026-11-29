-- Down migration for 20260101000002_add_priority, drafted by supabase-rollback generate.
-- Review it, then prove it with `supabase-rollback verify`. Statements run in reverse order of the up migration.

DROP INDEX IF EXISTS public.todos_user_due_idx;
ALTER TABLE public.todos DROP COLUMN IF EXISTS due_at;
ALTER TABLE public.todos DROP COLUMN IF EXISTS priority;
DROP TYPE IF EXISTS public.priority;
