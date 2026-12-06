'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { pollMailNow } from '../lib/poll-actions';

// 네이버·스테이폴리오·아임웹 "마지막 동기화" 칩 옆의 [지금 불러오기] 버튼.
// 30분 크론을 기다리지 않고 메일함을 즉시 한 번 확인해 새 예약을 가져온다.
// 끝나면 (1) 서버 렌더 칩을 갱신하고 (2) DashboardRealtime 에 재조회 신호를 보내 목록·달력도 맞춘다.

type State =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'done'; newCount: number }
  | { kind: 'fail'; message: string };

export function PollNowButton() {
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: 'idle' });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [elapsed, setElapsed] = useState(0);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  // 메일함 3곳을 훑느라 십수 초 걸릴 수 있다 — 멈춘 게 아니란 걸 보이도록 경과 초를 센다.
  useEffect(() => {
    if (state.kind !== 'loading') return;
    setElapsed(0);
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [state.kind]);

  const onClick = async () => {
    if (state.kind === 'loading') return;
    if (timerRef.current) clearTimeout(timerRef.current);
    setState({ kind: 'loading' });
    try {
      const res = await pollMailNow();
      router.refresh();
      window.dispatchEvent(new Event('dashboard:resync'));
      if (res.ok) {
        setState({ kind: 'done', newCount: res.newCount });
        timerRef.current = setTimeout(() => setState({ kind: 'idle' }), 4000);
      } else {
        setState({ kind: 'fail', message: res.errors.join(' / ') });
      }
    } catch (e) {
      setState({ kind: 'fail', message: e instanceof Error ? e.message : String(e) });
    }
  };

  const label =
    state.kind === 'loading' ? (
      <>
        <span className="spin" aria-hidden="true">↻</span> 불러오는 중… {elapsed}초
      </>
    ) : state.kind === 'done' ? (
      <>✓ {state.newCount > 0 ? `새 메일 ${state.newCount}건 반영` : '새 메일 없음'}</>
    ) : state.kind === 'fail' ? (
      <>⚠ 실패 · 다시 시도</>
    ) : (
      <>
        <span aria-hidden="true">↻</span> 지금 불러오기
      </>
    );

  return (
    <button
      type="button"
      className={`poll-now-btn ${state.kind}`}
      onClick={onClick}
      disabled={state.kind === 'loading'}
      aria-busy={state.kind === 'loading'}
      title={
        state.kind === 'fail'
          ? state.message
          : '30분 크론을 기다리지 않고 메일함을 지금 확인합니다'
      }
    >
      {label}
    </button>
  );
}
