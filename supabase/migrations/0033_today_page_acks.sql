-- "오늘의 페이지 수동 차단 필요" 경고의 [아임웹에서 막았음] 표시를 직원 전원이 공유하도록 DB 에 저장.
-- 아임웹엔 API 가 없어 대시보드가 수동 차단 여부를 알 수 없다 → 사람이 누른 사실을 기록한다.
-- fingerprint = 그 날짜를 채우고 있는 예약 id 들(정렬·중복 제거, ','로 연결). 앱이 현재 지문과 비교해서
-- 같을 때만 경고를 숨긴다 → 예약이 바뀌면(취소·추가) 경고가 다시 뜬다.

create table today_page_acks (
  date        date primary key,
  fingerprint text not null,
  acked_by    uuid references auth.users(id) on delete set null,
  acked_at    timestamptz not null default now()
);

alter table today_page_acks enable row level security;
create policy "authed full today_page_acks"
  on today_page_acks for all to authenticated using (true) with check (true);

alter publication supabase_realtime add table today_page_acks;
