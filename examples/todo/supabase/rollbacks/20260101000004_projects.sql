-- Down migration for 20260101000004_projects, drafted by supabase-rollback generate.
-- Review it, then prove it with `supabase-rollback verify`. Statements run in reverse order of the up migration.

REVOKE select ON public.todo_counts FROM authenticated;
DROP VIEW IF EXISTS public.todo_counts;
ALTER TABLE public.todos DROP COLUMN IF EXISTS project_id;
DROP TABLE IF EXISTS public.projects;
