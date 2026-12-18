-- PixelPedal: training plans in the account.
-- The original workout files (.fit, .zwo, .erg, .mrc) go to a private Storage bucket, one folder per user:
--   plans/<user id>/<file name>
-- The app downloads them and parses them through the local server.py, like files in the plans/ folder.

insert into storage.buckets (id, name, public, file_size_limit)
values ('plans', 'plans', false, 5242880)          -- 5 MB a file; workout files are a few KB
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

-- each user reads and writes only their own folder
drop policy if exists "plans: read own" on storage.objects;
create policy "plans: read own" on storage.objects
  for select to authenticated
  using (bucket_id = 'plans' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "plans: add own" on storage.objects;
create policy "plans: add own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'plans' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "plans: replace own" on storage.objects;
create policy "plans: replace own" on storage.objects
  for update to authenticated
  using (bucket_id = 'plans' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'plans' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "plans: delete own" on storage.objects;
create policy "plans: delete own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'plans' and (storage.foldername(name))[1] = (select auth.uid())::text);
