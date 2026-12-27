create table people (
  id text primary key,
  key text not null,
  entitlements jsonb not null
);
create table payees (name text primary key, account text not null);

create table grants (
  id text primary key,
  parent text references grants(id),
  root text not null,
  person text not null references people(id),
  holder text not null,
  path text[] not null,            -- root first, this grant last
  depth int not null,
  limits jsonb not null,
  exp timestamptz not null,
  signed jsonb not null,           -- the message its parent signed: evidence, checked again by the auditor
  revoked_at timestamptz,
  calls_used bigint not null default 0,
  amount_used bigint not null default 0
);
create index grants_path on grants using gin (path);

-- A revoke can arrive before the grant itself does. It must still win.
create table revoked_early (id text not null, by_key text not null, primary key (id, by_key));

create table actions (
  id uuid primary key default gen_random_uuid(),
  task text not null references grants(id),
  grant_id text not null references grants(id),
  person text not null references people(id),
  tool text not null,
  args jsonb not null,
  digest text not null,
  fingerprint text not null,
  occurrence int not null check (occurrence > 0),
  amount bigint not null,
  state text not null check (state in ('needs_approval','refused','sent','unknown','held','done','failed','stopped')),
  reason text,
  result jsonb,
  approval jsonb,
  generation int not null default 1,  -- a new one starts only after the last was proven not to have happened
  attempt int not null default 0,
  epoch int not null default 0,       -- who may record a guess; proof is accepted from anyone
  lease_until timestamptz,
  first_sent_at timestamptz,
  last_sent_at timestamptz,
  recheck_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  unique (task, fingerprint, occurrence)
);
create index actions_open on actions (lease_until) where state in ('sent','unknown');
create index actions_recheck on actions (recheck_at) where recheck_at is not null;
create index actions_grant on actions (grant_id);

create table nonces (key text, nonce text, at timestamptz not null default now(), primary key (key, nonce));
create index nonces_at on nonces (at);

create table events (
  id bigserial primary key,
  kind text not null,
  action uuid,
  grant_id text,
  body jsonb not null,
  seq bigint unique,
  hash text
);
create index events_unsealed on events (id) where seq is null;
create index events_action on events (action);
create table seal_head (one boolean primary key default true check (one), seq bigint not null, hash text not null);
insert into seal_head values (true, 0, 'start');

-- Changes to people and payees are part of the history too, whoever makes them.
create function log_directory() returns trigger language plpgsql as $$
begin
  insert into events (kind, body) values (tg_argv[0], to_jsonb(new) || jsonb_build_object('at', floor(extract(epoch from clock_timestamp()) * 1000)));
  return new;
end $$;
create trigger people_logged after insert or update on people for each row execute function log_directory('person');
create trigger payees_logged after insert or update on payees for each row execute function log_directory('payee');
