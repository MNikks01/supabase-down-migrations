-- Down migration for 20260101000001_create_todos, drafted by supabase-rollback generate.
-- Review it, then prove it with `supabase-rollback verify`. Statements run in reverse order of the up migration.

DROP POLICY IF EXISTS "own todos" ON public.todos;
ALTER TABLE public.todos DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS public.todos;
