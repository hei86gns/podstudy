-- =====================================================================
-- podstudy : Supabase のテーブル・権限・同期用の関数
--
-- 使い方：Supabase のダッシュボード → SQL Editor にこのファイルを全部貼って Run。
--   * 何度実行しても壊れないように書いてある（if not exists / or replace）。
--   * 既存のテーブル（tangocho / Workout_App の user_data など）には一切触らない。
--
-- 方針
--   * 全テーブルに user_id を持たせ、RLS で「本人の行だけ」読み書きできるようにする。
--   * updated_at … 端末で変更した時刻。衝突したら新しい方を採用（Last-Write-Wins）。
--   * synced_at  … サーバーが受け取った時刻（トリガーで自動）。差分取得の目印に使う。
--   * deleted_at … 削除の印（行そのものは消さない）。他端末・tangocho に「消えた」ことを伝える。
--   * pod_episodes.transcript は NAS の文字起こし処理だけが書く。アプリの送信では上書きしない。
--     （TED など教材を先に作った回も、NAS が後から本文を入れる。Mac の Obsidian 書き出しが読む）
-- =====================================================================

-- ---------- テーブル ----------

create table if not exists public.pod_episodes (
  user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id            text not null check (id ~ '^[a-z0-9][a-z0-9-]{2,120}$'),
  show          text,
  title         text,
  published     date,
  listened      date,
  duration_min  integer,
  theme         text,
  file_slug     text,
  links         jsonb not null default '{}'::jsonb,
  summary       jsonb not null default '{"en":[],"ja":[]}'::jsonb,
  comprehension jsonb not null default '[]'::jsonb,
  discussion    jsonb not null default '[]'::jsonb,
  transcript    jsonb,                 -- NAS が入れる。[{"t":12.3,"text":"..."}] または文字列
  transcript_updated_at timestamptz,   -- NAS が transcript を入れた時刻
  imported_at   timestamptz,           -- 教材JSONを取り込んだ時刻（null = NAS が本文だけ先に作った行）
  updated_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  deleted_at    timestamptz,
  primary key (user_id, id)
);

create table if not exists public.pod_vocab (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  episode_id  text not null,
  vocab_id    text not null,
  term        text not null,
  pos         text,
  meaning_ja  text,
  example_en  text,
  example_ja  text,
  level       text,
  sort        integer not null default 0,
  updated_at  timestamptz not null default now(),
  synced_at   timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, episode_id, vocab_id)
);

create table if not exists public.pod_progress (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  episode_id  text not null,
  vocab_id    text not null,
  status      text check (status in ('learned', 'review')),  -- 覚えた / 要復習 / null=印なし
  correct     integer not null default 0,
  wrong       integer not null default 0,
  last_seen   timestamptz,
  updated_at  timestamptz not null default now(),
  synced_at   timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, episode_id, vocab_id)
);

create table if not exists public.pod_quiz_results (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id          text not null,
  scope       jsonb not null default '{}'::jsonb,  -- {"type":"all|show|episode|review","value":...,"label":...}
  score       integer not null,
  total       integer not null,
  taken_at    timestamptz not null,
  updated_at  timestamptz not null default now(),
  synced_at   timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, id)
);

create table if not exists public.pod_inbox (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id          text not null,
  url         text not null,
  show        text,
  -- pending=未処理 / transcribed=文字起こし済み / imported=取り込み済み / needs_review=要確認
  status      text not null default 'pending'
              check (status in ('pending', 'transcribed', 'imported', 'needs_review')),
  note        text,            -- 要確認の理由など
  episode_id  text,            -- 教材のID（NAS や取り込みで決まったら入る）
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  synced_at   timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, id)
);

-- 2026-12-17 追加：本文をどの音声から作ったか
--   'clean' = 広告なし版の音声 / 'original' = 配信どおりの音声（広告が入ることがある）/ null = 未確認
alter table public.pod_episodes add column if not exists transcript_source text;

-- 2026-12-19 追加：YouTube の動画（英語学習ではなく、中身を知るため）
--   kind        'podcast'（今まで）/ 'video'（YouTube）
--   description 動画の説明欄。NAS が入れる（アプリの送信では上書きしない）。出典探しの材料
--   overview    内容（数行の日本語）。要点は summary.ja を使う
--   sources     出典・参照先 [{"label","url","note","from"}]。from = 'video'（動画で言及）/ 'description'（説明欄）
alter table public.pod_episodes add column if not exists kind text not null default 'podcast';
alter table public.pod_episodes add column if not exists description text;
alter table public.pod_episodes add column if not exists overview text;
alter table public.pod_episodes add column if not exists sources jsonb not null default '[]'::jsonb;
alter table public.pod_episodes drop constraint if exists pod_episodes_kind_check;
alter table public.pod_episodes add constraint pod_episodes_kind_check check (kind in ('podcast', 'video'));

-- 2026-12-17 追加：広告なし版の音声のリンク（BBC など）。リンクは数時間で切れるので、NAS が取り直して入れる。
-- アプリは本文を広告なし版から作った回だけ、このリンクで再生する（本文の時刻と音声がぴったり合う）
create table if not exists public.pod_audio_links (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  episode_id  text not null,
  url         text,                 -- null = この回には広告なし版がない
  expires_at  timestamptz not null, -- この時刻まで使える（ない回は、次に確かめる時刻）
  updated_at  timestamptz not null default now(),
  primary key (user_id, episode_id)
);
alter table public.pod_audio_links enable row level security;
drop policy if exists pod_audio_links_own_rows on public.pod_audio_links;
create policy pod_audio_links_own_rows on public.pod_audio_links for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.pod_audio_links from anon;
grant select, insert, update, delete on public.pod_audio_links to authenticated;

-- 差分取得（synced_at > 前回）を速くする索引
create index if not exists pod_episodes_sync_idx     on public.pod_episodes     (user_id, synced_at);
create index if not exists pod_vocab_sync_idx        on public.pod_vocab        (user_id, synced_at);
create index if not exists pod_progress_sync_idx     on public.pod_progress     (user_id, synced_at);
create index if not exists pod_quiz_results_sync_idx on public.pod_quiz_results (user_id, synced_at);
create index if not exists pod_inbox_sync_idx        on public.pod_inbox        (user_id, synced_at);

-- ---------- synced_at をサーバー側で自動で付ける ----------

create or replace function public.pod_touch_synced_at()
returns trigger language plpgsql as $$
begin
  new.synced_at := clock_timestamp();
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['pod_episodes','pod_vocab','pod_progress','pod_quiz_results','pod_inbox'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_synced_at', t);
    execute format('create trigger %I before insert or update on public.%I
                    for each row execute function public.pod_touch_synced_at()', t || '_synced_at', t);
  end loop;
end $$;

-- ---------- RLS：本人の行だけ ----------
-- 他の人のデータは読めないし書けない（tangocho から読むときも本人の行だけ）。

do $$
declare t text;
begin
  foreach t in array array['pod_episodes','pod_vocab','pod_progress','pod_quiz_results','pod_inbox'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_own_rows', t);
    execute format('create policy %I on public.%I for all to authenticated
                    using ((select auth.uid()) = user_id)
                    with check ((select auth.uid()) = user_id)', t || '_own_rows', t);
    -- 未ログイン（anon）には何も許可しない
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- ---------- 送信：pod_push ----------
-- 端末の送信待ちキューをまとめて受け取り、updated_at が新しいときだけ反映する。
-- security invoker なので RLS がそのまま効く（他人の行は書けない）。
-- user_id はクライアントの値を使わず、必ずログイン中の本人にする。
-- transcript / transcript_updated_at はここでは一切書かない（NAS の本文を守る）。

create or replace function public.pod_push(p_changes jsonb)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  ch  jsonb;
  r   jsonb;
  uid uuid := auth.uid();
  n   integer := 0;
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p_changes) <> 'array' then
    raise exception 'p_changes must be an array';
  end if;

  for ch in select * from jsonb_array_elements(p_changes) loop
    r := ch->'row';
    case ch->>'table'

    when 'pod_episodes' then
      insert into pod_episodes as t
        (user_id, id, kind, show, title, published, listened, duration_min, theme, file_slug,
         links, summary, comprehension, discussion, overview, sources, imported_at, updated_at, deleted_at)
      values
        (uid, r->>'id', coalesce(r->>'kind', 'podcast'), r->>'show', r->>'title', (r->>'published')::date, (r->>'listened')::date,
         (r->>'duration_min')::integer, r->>'theme', r->>'file_slug',
         coalesce(r->'links', '{}'::jsonb), coalesce(r->'summary', '{"en":[],"ja":[]}'::jsonb),
         coalesce(r->'comprehension', '[]'::jsonb), coalesce(r->'discussion', '[]'::jsonb),
         r->>'overview', coalesce(r->'sources', '[]'::jsonb),
         (r->>'imported_at')::timestamptz, (r->>'updated_at')::timestamptz, (r->>'deleted_at')::timestamptz)
      on conflict (user_id, id) do update set
        show = excluded.show, title = excluded.title, published = excluded.published,
        listened = excluded.listened, duration_min = excluded.duration_min, theme = excluded.theme,
        file_slug = excluded.file_slug, links = excluded.links, summary = excluded.summary,
        comprehension = excluded.comprehension, discussion = excluded.discussion,
        kind = excluded.kind, overview = excluded.overview, sources = excluded.sources,
        imported_at = excluded.imported_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      where t.updated_at < excluded.updated_at;

    when 'pod_vocab' then
      insert into pod_vocab as t
        (user_id, episode_id, vocab_id, term, pos, meaning_ja, example_en, example_ja, level, sort,
         updated_at, deleted_at)
      values
        (uid, r->>'episode_id', r->>'vocab_id', r->>'term', r->>'pos', r->>'meaning_ja',
         r->>'example_en', r->>'example_ja', r->>'level', coalesce((r->>'sort')::integer, 0),
         (r->>'updated_at')::timestamptz, (r->>'deleted_at')::timestamptz)
      on conflict (user_id, episode_id, vocab_id) do update set
        term = excluded.term, pos = excluded.pos, meaning_ja = excluded.meaning_ja,
        example_en = excluded.example_en, example_ja = excluded.example_ja, level = excluded.level,
        sort = excluded.sort, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      where t.updated_at < excluded.updated_at;

    when 'pod_progress' then
      insert into pod_progress as t
        (user_id, episode_id, vocab_id, status, correct, wrong, last_seen, updated_at, deleted_at)
      values
        (uid, r->>'episode_id', r->>'vocab_id', r->>'status',
         coalesce((r->>'correct')::integer, 0), coalesce((r->>'wrong')::integer, 0),
         (r->>'last_seen')::timestamptz, (r->>'updated_at')::timestamptz, (r->>'deleted_at')::timestamptz)
      on conflict (user_id, episode_id, vocab_id) do update set
        status = excluded.status, correct = excluded.correct, wrong = excluded.wrong,
        last_seen = excluded.last_seen, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      where t.updated_at < excluded.updated_at;

    when 'pod_quiz_results' then
      insert into pod_quiz_results as t
        (user_id, id, scope, score, total, taken_at, updated_at, deleted_at)
      values
        (uid, r->>'id', coalesce(r->'scope', '{}'::jsonb), (r->>'score')::integer, (r->>'total')::integer,
         (r->>'taken_at')::timestamptz, (r->>'updated_at')::timestamptz, (r->>'deleted_at')::timestamptz)
      on conflict (user_id, id) do update set
        scope = excluded.scope, score = excluded.score, total = excluded.total, taken_at = excluded.taken_at,
        updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      where t.updated_at < excluded.updated_at;

    when 'pod_inbox' then
      insert into pod_inbox as t
        (user_id, id, url, show, status, note, episode_id, created_at, updated_at, deleted_at)
      values
        (uid, r->>'id', r->>'url', r->>'show', coalesce(r->>'status', 'pending'), r->>'note',
         r->>'episode_id', coalesce((r->>'created_at')::timestamptz, now()),
         (r->>'updated_at')::timestamptz, (r->>'deleted_at')::timestamptz)
      on conflict (user_id, id) do update set
        url = excluded.url, show = excluded.show, status = excluded.status, note = excluded.note,
        episode_id = excluded.episode_id, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      where t.updated_at < excluded.updated_at;

    else
      raise exception 'unknown table: %', ch->>'table';
    end case;
    n := n + 1;
  end loop;
  return n;
end $$;

-- ---------- 受信：pod_pull ----------
-- p_since より後にサーバーが受け取った行（削除の印つきを含む）を返す。
-- server_time を次回の目印にする（取りこぼし防止のため、端末側は少し前から取り直す）。

create or replace function public.pod_pull(p_since timestamptz default null)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'server_time', clock_timestamp(),
    'pod_episodes',     coalesce((select jsonb_agg(to_jsonb(t) - 'user_id') from pod_episodes t
                                   where t.user_id = auth.uid() and (p_since is null or t.synced_at > p_since)), '[]'::jsonb),
    'pod_vocab',        coalesce((select jsonb_agg(to_jsonb(t) - 'user_id') from pod_vocab t
                                   where t.user_id = auth.uid() and (p_since is null or t.synced_at > p_since)), '[]'::jsonb),
    'pod_progress',     coalesce((select jsonb_agg(to_jsonb(t) - 'user_id') from pod_progress t
                                   where t.user_id = auth.uid() and (p_since is null or t.synced_at > p_since)), '[]'::jsonb),
    'pod_quiz_results', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id') from pod_quiz_results t
                                   where t.user_id = auth.uid() and (p_since is null or t.synced_at > p_since)), '[]'::jsonb),
    'pod_inbox',        coalesce((select jsonb_agg(to_jsonb(t) - 'user_id') from pod_inbox t
                                   where t.user_id = auth.uid() and (p_since is null or t.synced_at > p_since)), '[]'::jsonb)
  )
$$;

revoke all on function public.pod_push(jsonb) from public, anon;
revoke all on function public.pod_pull(timestamptz) from public, anon;
grant execute on function public.pod_push(jsonb) to authenticated;
grant execute on function public.pod_pull(timestamptz) to authenticated;

-- =====================================================================
-- 第2段階：NAS の文字起こし処理が使う関数（2026-12-05 追加）
-- NAS は本人のアカウントでログインして呼ぶ。security invoker なので RLS がそのまま効き、
-- 本人の行しか読めず・書けない（管理者の鍵は使わない）。
-- =====================================================================

-- 取り込み済みで、本文だけがまだの回か
create or replace function public.pod_nas_needs_text(t public.pod_inbox)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select t.status = 'imported' and t.episode_id is not null
     and (t.note is null or t.note like '文字起こし中%')
     and exists (select 1 from pod_episodes e
                  where e.user_id = t.user_id and e.id = t.episode_id
                    and e.deleted_at is null and e.transcript is null)
$$;

-- 文字起こしを待っているあとで箱を古い順に返す
--   * 未処理（pending）
--   * 2026-12-12 追加：教材は取り込み済み（imported）なのに本文がない回（TED など、
--     NAS の文字起こしより先に Claude で教材を作った回）。本文だけを後から入れる。
--     失敗して「本文：」のメモが付いたものは、くり返さないよう対象から外す
create or replace function public.pod_nas_list()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'url', t.url, 'show', t.show, 'note', t.note, 'episode_id', t.episode_id)
                            order by t.created_at), '[]'::jsonb)
  from pod_inbox t
  where t.user_id = auth.uid() and t.deleted_at is null
    and (t.status = 'pending' or public.pod_nas_needs_text(t))
$$;

-- 進み具合のメモ（note）と状態を書く。削除済みの行には触らない
--   * 取り込み済みの回（本文だけ後から入れる回）は状態を変えず、メモだけ書く。
--     要確認（needs_review）のときは「本文：」を付けて、次から対象外にする
create or replace function public.pod_nas_note(p_inbox_id text, p_status text, p_note text)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare n integer;
begin
  if auth.uid() is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_status not in ('pending', 'needs_review') then raise exception 'bad status: %', p_status; end if;
  update pod_inbox set status = p_status, note = p_note, updated_at = now()
   where user_id = auth.uid() and id = p_inbox_id and deleted_at is null and status in ('pending', 'needs_review');
  get diagnostics n = row_count;
  if n = 0 then
    update pod_inbox t
       set note = case when p_status = 'needs_review' then '本文：' || p_note else p_note end, updated_at = now()
     where t.user_id = auth.uid() and t.id = p_inbox_id and t.deleted_at is null and public.pod_nas_needs_text(t);
    get diagnostics n = row_count;
  end if;
  return n > 0;
end $$;

-- 文字起こしの結果を保存する（1回の処理でまとめて。途中で失敗したら何も書かない）
--   * あとで箱に結び付いたエピソードがあれば、その回に本文を入れる（Claude が付けたIDを優先）
--   * エピソードの行がなければ、本文だけの行を作る（imported_at = null → アプリの一覧には出ない）
--   * すでにあれば（教材を先に取り込んだ回など）、本文だけを入れる。要約や語彙には触らない。
--     音声のURLがない回には、NAS が見つけた音声のURLも入れる（再生できるように）
--   * 2026-12-19：YouTube の動画は kind = 'video'、説明欄（description）も入れる
--   * 未処理のあとで箱は「文字起こし済み」にする。取り込み済みのものはメモを消すだけ
create or replace function public.pod_nas_store(p_inbox_id text, p_episode jsonb, p_transcript jsonb)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  ib pod_inbox;
  ep_id text;
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if jsonb_typeof(p_transcript) <> 'array' or jsonb_array_length(p_transcript) = 0 then
    raise exception 'transcript must be a non-empty array';
  end if;
  select * into ib from pod_inbox where user_id = uid and id = p_inbox_id and deleted_at is null;
  if not found then
    return false;  -- 処理中にあとで箱から消された
  end if;
  ep_id := coalesce(
    (select e.id from pod_episodes e where e.user_id = uid and e.id = ib.episode_id and e.deleted_at is null),
    p_episode->>'id');

  insert into pod_episodes as t
    (user_id, id, kind, show, title, published, duration_min, links, description, transcript, transcript_updated_at, transcript_source, imported_at, updated_at)
  values
    (uid, ep_id, coalesce(p_episode->>'kind', 'podcast'), p_episode->>'show', p_episode->>'title', (p_episode->>'published')::date,
     (p_episode->>'duration_min')::integer, coalesce(p_episode->'links', '{}'::jsonb), p_episode->>'description',
     p_transcript, now(), p_episode->>'transcript_source', null, now())
  on conflict (user_id, id) do update set
    transcript = excluded.transcript, transcript_updated_at = excluded.transcript_updated_at,
    transcript_source = excluded.transcript_source,
    description = coalesce(excluded.description, t.description),
    links = case when coalesce(t.links->>'audio', '') = '' and coalesce(excluded.links->>'audio', '') <> ''
                 then t.links || jsonb_build_object('audio', excluded.links->'audio') else t.links end,
    updated_at = case when coalesce(t.links->>'audio', '') = '' and coalesce(excluded.links->>'audio', '') <> ''
                      then greatest(now(), t.updated_at + interval '1 millisecond') else t.updated_at end;

  if ib.status in ('pending', 'needs_review') then
    update pod_inbox set status = 'transcribed', episode_id = ep_id, note = null,
           show = coalesce(show, p_episode->>'show'), updated_at = now()
     where user_id = uid and id = p_inbox_id;
  elsif ib.note is not null then
    update pod_inbox set note = null, updated_at = now() where user_id = uid and id = p_inbox_id;
  end if;
  return true;
end $$;


revoke all on function public.pod_nas_needs_text(public.pod_inbox) from public, anon;
revoke all on function public.pod_nas_list() from public, anon;
revoke all on function public.pod_nas_note(text, text, text) from public, anon;
revoke all on function public.pod_nas_store(text, jsonb, jsonb) from public, anon;
grant execute on function public.pod_nas_needs_text(public.pod_inbox) to authenticated;
grant execute on function public.pod_nas_list() to authenticated;
grant execute on function public.pod_nas_note(text, text, text) to authenticated;
grant execute on function public.pod_nas_store(text, jsonb, jsonb) to authenticated;

-- =====================================================================
-- 2026-12-17 追加：広告なし版の音声
-- BBC などは取りに行くたびに長さの違う広告が入るため、本文の時刻と再生中の音声がずれる。
-- NAS が広告なし版で文字起こしし、広告なし版のリンクを取り直し続ける。
-- =====================================================================

-- 広告なし版のリンクを取り直す回（リンクがない・あと3時間で切れる）
create or replace function public.pod_nas_audio_targets()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'audio', e.links->>'audio') order by e.id), '[]'::jsonb)
  from pod_episodes e
  where e.user_id = auth.uid() and e.deleted_at is null and coalesce(e.links->>'audio', '') <> ''
    and not exists (select 1 from pod_audio_links a
                     where a.user_id = e.user_id and a.episode_id = e.id and a.expires_at > now() + interval '3 hours')
$$;

-- 広告なし版のリンクを保存する（p_url が null = この回にはない）
create or replace function public.pod_nas_set_audio_link(p_episode_id text, p_url text, p_expires timestamptz)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_url is not null and p_url !~ '^https://' then raise exception 'url must be https'; end if;
  insert into pod_audio_links (user_id, episode_id, url, expires_at, updated_at)
  values (auth.uid(), p_episode_id, p_url, p_expires, now())
  on conflict (user_id, episode_id) do update set url = excluded.url, expires_at = excluded.expires_at, updated_at = now();
  return true;
end $$;

-- 本文を広告なし版で作り直すか確かめる回（本文はあるが、どの音声から作ったか分からない回）
create or replace function public.pod_nas_retext_list()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'audio', e.links->>'audio', 'show', e.show, 'title', e.title,
                                               'published', e.published) order by e.updated_at desc), '[]'::jsonb)
  from pod_episodes e
  where e.user_id = auth.uid() and e.deleted_at is null and e.transcript_source is null
    and jsonb_typeof(e.transcript) = 'array' and coalesce(e.links->>'audio', '') <> ''
$$;

-- 作り直した本文を入れる。p_transcript が null なら「どの音声から作ったか」だけを記録する（作り直さない回）
create or replace function public.pod_nas_retext(p_episode_id text, p_transcript jsonb, p_source text)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare n integer;
begin
  if auth.uid() is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_source not in ('clean', 'original') then raise exception 'bad source: %', p_source; end if;
  if p_transcript is not null and (jsonb_typeof(p_transcript) <> 'array' or jsonb_array_length(p_transcript) = 0) then
    raise exception 'transcript must be a non-empty array';
  end if;
  update pod_episodes
     set transcript = coalesce(p_transcript, transcript),
         transcript_updated_at = case when p_transcript is null then transcript_updated_at else now() end,
         transcript_source = p_source
   where user_id = auth.uid() and id = p_episode_id and deleted_at is null and transcript_source is null;
  get diagnostics n = row_count;
  return n > 0;
end $$;

-- アプリが使う：今使える広告なし版のリンク（あと1時間以上もつものだけ）
create or replace function public.pod_audio_link(p_episode_id text)
returns text
language sql
stable
security invoker
set search_path = public
as $$
  select a.url from pod_audio_links a
   where a.user_id = auth.uid() and a.episode_id = p_episode_id and a.url is not null
     and a.expires_at > now() + interval '1 hour'
$$;

revoke all on function public.pod_nas_audio_targets() from public, anon;
revoke all on function public.pod_nas_set_audio_link(text, text, timestamptz) from public, anon;
revoke all on function public.pod_nas_retext_list() from public, anon;
revoke all on function public.pod_nas_retext(text, jsonb, text) from public, anon;
revoke all on function public.pod_audio_link(text) from public, anon;
grant execute on function public.pod_nas_audio_targets() to authenticated;
grant execute on function public.pod_nas_set_audio_link(text, text, timestamptz) to authenticated;
grant execute on function public.pod_nas_retext_list() to authenticated;
grant execute on function public.pod_nas_retext(text, jsonb, text) to authenticated;
grant execute on function public.pod_audio_link(text) to authenticated;
