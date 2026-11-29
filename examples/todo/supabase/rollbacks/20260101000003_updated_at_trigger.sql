-- Down migration for 20260101000003_updated_at_trigger, drafted by supabase-rollback generate.
-- Review it, then prove it with `supabase-rollback verify`. Statements run in reverse order of the up migration.

DROP TRIGGER IF EXISTS todos_touch ON public.todos;
DROP FUNCTION IF EXISTS public.touch_updated_at();
ALTER TABLE public.todos DROP COLUMN IF EXISTS updated_at;
