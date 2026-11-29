create type public.priority as enum ('low', 'normal', 'high');

alter table public.todos
  add column priority public.priority not null default 'normal',
  add column due_at timestamptz;

create index todos_user_due_idx on public.todos (user_id, due_at);
