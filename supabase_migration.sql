-- ========================================================================
-- PRODUCTION-READY SUPABASE DATABASE INITIALIZATION MIGRATION
-- Last-Minute Life Saver SaaS - Database Schema & RLS Policies
-- ========================================================================

-- Enable extensions if not already present
create extension if not exists "uuid-ossp";

-- ========================================================================
-- STEP 3: CREATE POSTGRESQL TABLES
-- ========================================================================

-- 1. PROFILES Table (referenced by all other tables)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  email text,
  avatar_url text,
  phone text,
  bio text,
  premium_plan text default 'Free',
  joined_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now())
);

-- 2. TASKS Table
create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  description text,
  priority text default 'Medium'::text not null,
  status text default 'Pending'::text not null,
  category text default 'Personal'::text not null,
  due_date timestamp with time zone,
  completed boolean default false not null,
  ai_urgency_score integer,
  ai_reason text,
  estimated_effort text,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now())
);

-- 3. HABITS Table
create table if not exists public.habits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  habit_name text not null,
  goal text,
  streak integer default 0 not null,
  completed_today boolean default false not null,
  completed_days text[] default '{}'::text[],
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 4. CALENDAR EVENTS Table
create table if not exists public.calendar_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  description text,
  start_time timestamp with time zone not null,
  end_time timestamp with time zone not null,
  location text,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 5. REMINDERS Table
create table if not exists public.reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  message text,
  reminder_time timestamp with time zone not null,
  repeat_type text default 'None'::text not null,
  status text default 'Active'::text not null
);

-- 6. FOCUS SESSIONS Table
create table if not exists public.focus_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  duration integer not null, -- duration in minutes or seconds
  completed boolean default false not null,
  started_at timestamp with time zone not null,
  ended_at timestamp with time zone
);

-- 7. NOTIFICATIONS Table
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  message text not null,
  read boolean default false not null,
  type text default 'alert'::text not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 8. AI CONVERSATIONS Table
create table if not exists public.ai_conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  question text not null,
  answer text not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 9. PRODUCTIVITY STATS Table
create table if not exists public.productivity_stats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  tasks_completed integer default 0 not null,
  focus_minutes integer default 0 not null,
  habit_completion integer default 0 not null,
  productivity_score integer default 0 not null,
  date date default current_date not null,
  unique (user_id, date)
);

-- 10. USER SETTINGS Table
create table if not exists public.user_settings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade unique,
  theme text default 'light'::text not null,
  language text default 'en'::text not null,
  voice_enabled boolean default true not null,
  notifications_enabled boolean default true not null,
  timezone text default 'UTC'::text not null
);

-- 11. SUBSCRIPTIONS Table
create table if not exists public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  plan text not null,
  status text not null,
  start_date timestamp with time zone not null,
  expiry_date timestamp with time zone,
  payment_provider text
);

-- 12. ACHIEVEMENTS Table
create table if not exists public.achievements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  description text not null,
  badge text not null,
  earned_at timestamp with time zone default timezone('utc'::text, now()) not null
);


-- ========================================================================
-- STEP 2: PROFILE AUTO-CREATION ON SIGN UP (TRIGGER)
-- ========================================================================

-- Trigger function that executes on user sign up in public schema
create or replace function public.handle_new_user()
returns trigger as $$
begin
  insert into public.profiles (id, full_name, email, avatar_url, premium_plan)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email, '@', 1)),
    new.email,
    coalesce(new.raw_user_meta_data->>'avatar_url', new.raw_user_meta_data->>'photoURL', 'https://api.dicebear.com/7.x/adventurer/svg?seed=' || encode(hmac(new.email, 'key', 'sha256'), 'hex')),
    'Free'
  );

  -- Seed initial settings
  insert into public.user_settings (user_id, theme, language, voice_enabled, notifications_enabled, timezone)
  values (new.id, 'light', 'en', true, true, 'UTC');

  -- Seed initial statistics
  insert into public.productivity_stats (user_id, tasks_completed, focus_minutes, habit_completion, productivity_score, date)
  values (new.id, 0, 0, 0, 70, current_date);

  return new;
end;
$$ language plpgsql security definer;

-- Trigger definition
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();


-- ========================================================================
-- STEP 4: ROW LEVEL SECURITY (RLS) POLICIES
-- ========================================================================

-- Enable Row Level Security (RLS) on every single table
alter table public.profiles enable row level security;
alter table public.tasks enable row level security;
alter table public.habits enable row level security;
alter table public.calendar_events enable row level security;
alter table public.reminders enable row level security;
alter table public.focus_sessions enable row level security;
alter table public.notifications enable row level security;
alter table public.ai_conversations enable row level security;
alter table public.productivity_stats enable row level security;
alter table public.user_settings enable row level security;
alter table public.subscriptions enable row level security;
alter table public.achievements enable row level security;

-- Profiles Policies
create policy "Users can read their own profiles"
  on public.profiles for select
  using (auth.uid() = id);

create policy "Users can update their own profiles"
  on public.profiles for update
  using (auth.uid() = id);

-- Tasks Policies
create policy "Users can operate on their own tasks"
  on public.tasks for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Habits Policies
create policy "Users can operate on their own habits"
  on public.habits for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Calendar Events Policies
create policy "Users can operate on their own calendar events"
  on public.calendar_events for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Reminders Policies
create policy "Users can operate on their own reminders"
  on public.reminders for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Focus Sessions Policies
create policy "Users can operate on their own focus sessions"
  on public.focus_sessions for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Notifications Policies
create policy "Users can operate on their own notifications"
  on public.notifications for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- AI Conversations Policies
create policy "Users can operate on their own AI conversations"
  on public.ai_conversations for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Productivity Stats Policies
create policy "Users can operate on their own productivity stats"
  on public.productivity_stats for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- User Settings Policies
create policy "Users can operate on their own settings"
  on public.user_settings for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Subscriptions Policies
create policy "Users can view their own subscriptions"
  on public.subscriptions for select
  using (auth.uid() = user_id);

-- Achievements Policies
create policy "Users can view their own achievements"
  on public.achievements for select
  using (auth.uid() = user_id);


-- ========================================================================
-- STEP 5: STORAGE BUCKETS SETUP
-- ========================================================================

-- These statements configure policies in storage schema for avatars, documents, and attachments
-- Note: Create the buckets 'avatars', 'documents', 'attachments' in Supabase dashboard first

-- 1. Avatars Bucket Policies
create policy "Allow public read access to avatars"
  on storage.objects for select
  using (bucket_id = 'avatars');

create policy "Allow authenticated users to upload their own avatars"
  on storage.objects for insert
  with check (bucket_id = 'avatars' and auth.role() = 'authenticated');

create policy "Allow owners to update or delete their avatars"
  on storage.objects for update
  using (bucket_id = 'avatars' and auth.uid()::text = (storage.foldername(name))[1]);

-- 2. Documents Bucket Policies
create policy "Allow user access to their own documents"
  on storage.objects for all
  using (bucket_id = 'documents' and auth.uid()::text = (storage.foldername(name))[1])
  with check (bucket_id = 'documents' and auth.uid()::text = (storage.foldername(name))[1]);

-- 3. Attachments Bucket Policies
create policy "Allow user access to their own attachments"
  on storage.objects for all
  using (bucket_id = 'attachments' and auth.uid()::text = (storage.foldername(name))[1])
  with check (bucket_id = 'attachments' and auth.uid()::text = (storage.foldername(name))[1]);
