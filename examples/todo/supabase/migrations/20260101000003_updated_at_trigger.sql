alter table public.todos add column updated_at timestamptz;

create function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now(); -- a semicolon inside the body must not split the statement
  return new;
end
$$;

create trigger todos_touch before update on public.todos
  for each row execute function public.touch_updated_at();
