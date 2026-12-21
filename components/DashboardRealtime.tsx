'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { createClient } from '../lib/supabase/client';
import {
  getReservations,
  getBlockTasks,
  getPendingReservationChanges,
  getTodayPageAssignedReservationIds,
  getSubscriptions,
  getSubscriptionShipments,
  getTodayPageAcks,
} from '../lib/queries';
import { attachResync } from '../lib/resync';
import type {
  Reservation,
  BlockTask,
  ReservationChange,
  Subscription,
  SubscriptionShipment,
} from '../lib/db-types';
import { DepositQueue } from './DepositQueue';
import { BlockWorklist } from './BlockWorklist';
import { ReservationList } from './ReservationList';
import { SubscriptionList } from './SubscriptionList';
import { ReservationChangeQueue } from './ReservationChangeQueue';
import { RoomCalendar } from './RoomCalendar';
import { WeeklyOverview } from './WeeklyOverview';
import { Statistics } from './Statistics';
import { DoubleBookingAlert } from './DoubleBookingAlert';
import { TodayPageBlockAlert } from './TodayPageBlockAlert';
import { ManualReservationForm } from './ManualReservationForm';
import {
  toggleBlockTask,
  confirmDeposit,
  createManualBlock,
  cancelManualBlock,
  cancelReservation,
  changeReservationDates,
  updateReservationNotes,
  createManualReservation,
  keepReservationChange,
  confirmReservationChange,
  confirmCancelReview,
  confirmUncancelReview,
  assignRandomRoom,
} from '../lib/actions';
import {
  confirmSubscription,
  unconfirmSubscription,
  setSubscriptionEnded,
  updateSubscription,
  saveShipmentMemo,
  createManualSubscription,
  deleteSubscription,
} from '../lib/subscription-actions';
import { ackTodayPageBlock } from '../lib/today-page-ack-actions';
import type { Channel, PaymentStatus, ReservationOption } from '../lib/types';

// 서버(page.tsx)가 초기 데이터를 fetch해 내려주고, 이 컴포넌트는 realtime 구독으로
// 4대 폰 간 즉시 반영을 담당한다(design doc 멀티유저 요구). 뮤테이션은 낙관적 업데이트 +
// 서버 액션 호출 → 곧이어 realtime이 authoritative 값(감사 필드 포함)으로 재동기화.

function upsertById<T extends { id: string }>(list: T[], row: T): T[] {
  const idx = list.findIndex((x) => x.id === row.id);
  if (idx === -1) return [row, ...list];
  const copy = [...list];
  copy[idx] = row;
  return copy;
}

export function DashboardRealtime({
  initialReservations,
  initialBlockTasks,
  initialChanges,
  initialTodayPageAssignedIds,
  initialSubscriptions,
  initialSubscriptionShipments,
  initialTodayPageAcks,
  todayISO,
}: {
  initialReservations: Reservation[];
  initialBlockTasks: BlockTask[];
  initialChanges: ReservationChange[];
  initialTodayPageAssignedIds: string[];
  initialSubscriptions: Subscription[];
  initialSubscriptionShipments: SubscriptionShipment[];
  initialTodayPageAcks: Record<string, string>;
  todayISO: string;
}) {
  const [reservations, setReservations] = useState(initialReservations);
  const [blockTasks, setBlockTasks] = useState(initialBlockTasks);
  const [changes, setChanges] = useState(initialChanges);
  const [subscriptions, setSubscriptions] = useState(initialSubscriptions);
  const [shipments, setShipments] = useState(initialSubscriptionShipments);
  const [todayPageAssignedIds, setTodayPageAssignedIds] = useState(
    () => new Set(initialTodayPageAssignedIds),
  );
  const [, startTransition] = useTransition();

  // "오늘의 페이지 수동 차단 필요" 경고의 [아임웹에서 막았음] 표시(날짜 → 예약 구성 지문).
  // DB(today_page_acks, 0033)에 저장해 직원 전원이 공유한다. 낙관적으로 먼저 숨기고,
  // 저장이 실패하면 되돌린 뒤 알린다(그냥 두면 이 화면에서만 숨겨진 채 다른 직원엔 계속 보임).
  const [todayPageAcks, setTodayPageAcks] = useState(initialTodayPageAcks);
  const handleTodayPageAck = (date: string, fingerprint: string) => {
    const prevFingerprint = todayPageAcks[date];
    setTodayPageAcks((prev) => ({ ...prev, [date]: fingerprint }));
    startTransition(() => {
      ackTodayPageBlock(date, fingerprint).then((res) => {
        if (!res.error) return;
        console.error('[오늘의 페이지] 확인 표시 저장 실패', res.error);
        setTodayPageAcks((prev) => {
          const next = { ...prev };
          if (prevFingerprint === undefined) delete next[date];
          else next[date] = prevFingerprint;
          return next;
        });
        if (typeof window !== 'undefined') window.alert('확인 표시 저장 실패: ' + res.error);
      });
    });
  };

  // realtime 핸들러가 최신 reservations 를 참조하되, 구독 useEffect 의 deps 는 [] 로 유지
  // (reservations 를 deps 에 넣으면 예약이 바뀔 때마다 재구독됨).
  const reservationsRef = useRef(reservations);
  useEffect(() => {
    reservationsRef.current = reservations;
  }, [reservations]);

  // 재조회 함수의 최신본(아래에서 정의). 구독·이벤트 useEffect 는 deps [] 라서 ref 로 참조한다.
  const syncAllRef = useRef<() => void>(() => {});

  // 폰 PWA/PC 탭이 백그라운드·절전·네트워크 단절에서 돌아오면 실시간 연결이 끊긴 채 옛 화면
  // 그대로라서(새로고침해야 맞음) 복귀·네트워크 복구 시점에 한 번 다시 불러온다.
  // 헤더의 [지금 불러오기](PollNowButton)가 메일 폴링을 끝내면 이 신호를 보낸다 → 새로 들어온
  // 예약이 realtime 을 기다리지 않고 목록·달력에 바로 반영되도록 전체 재조회.
  useEffect(() => {
    const onResyncEvent = () => syncAllRef.current();
    window.addEventListener('dashboard:resync', onResyncEvent);
    return () => window.removeEventListener('dashboard:resync', onResyncEvent);
  }, []);

  useEffect(
    () =>
      attachResync({
        doc: document,
        win: window,
        onResync: () => syncAllRef.current(),
      }),
    [],
  );

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    let dropped = false; // 구독이 끊긴 적 있는지 — 재연결 시 놓친 변경을 재조회로 메우기 위함
    let channel: ReturnType<typeof supabase.channel> | null = null;

    // 세션(JWT)이 완전히 로드되기 전에 구독하면 realtime 소켓이 익명 권한으로 붙어
    // RLS(authenticated만 허용)에 막혀 이벤트가 조용히 안 온다 — 반드시 먼저 세션을 확보.
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (cancelled) return;
      if (session) supabase.realtime.setAuth(session.access_token);

      channel = supabase
        .channel('dashboard-changes')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'reservations' },
          (payload) => {
            if (payload.eventType === 'DELETE') {
              const oldId = (payload.old as { id: string }).id;
              setReservations((prev) => prev.filter((r) => r.id !== oldId));
            } else {
              setReservations((prev) =>
                upsertById(prev, payload.new as Reservation),
              );
            }
          },
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'subscriptions' },
          (payload) => {
            if (payload.eventType === 'DELETE') {
              const oldId = (payload.old as { id: string }).id;
              setSubscriptions((prev) => prev.filter((s) => s.id !== oldId));
            } else {
              setSubscriptions((prev) => upsertById(prev, payload.new as Subscription));
            }
          },
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'subscription_shipments' },
          (payload) => {
            if (payload.eventType === 'DELETE') {
              const oldId = (payload.old as { id: string }).id;
              setShipments((prev) => prev.filter((s) => s.id !== oldId));
            } else {
              setShipments((prev) => upsertById(prev, payload.new as SubscriptionShipment));
            }
          },
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'today_page_acks' },
          (payload) => {
            if (payload.eventType === 'DELETE') {
              const oldDate = (payload.old as { date?: string }).date;
              if (!oldDate) return;
              setTodayPageAcks((prev) => {
                const next = { ...prev };
                delete next[oldDate];
                return next;
              });
            } else {
              const row = payload.new as { date: string; fingerprint: string };
              setTodayPageAcks((prev) => ({ ...prev, [row.date]: row.fingerprint }));
            }
          },
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'block_tasks' },
          (payload) => {
            if (payload.eventType === 'DELETE') {
              const oldId = (payload.old as { id: string }).id;
              setBlockTasks((prev) => prev.filter((t) => t.id !== oldId));
            } else {
              // block_tasks 원본 페이로드엔 reservations 조인 필드가 없음 — 기존 항목과 병합해 보존.
              // (직접 막기는 room_code/reason이 block_tasks 자체 컬럼이라 조인 없이도 그대로 옴)
              const incoming = payload.new as Partial<BlockTask> & { id: string };
              setBlockTasks((prev) => {
                const existing = prev.find((t) => t.id === incoming.id);
                const merged: BlockTask = existing
                  ? { ...existing, ...incoming }
                  : ({
                      reservation_room_name: null,
                      reservation_guest_name: null,
                      reservation_channel: null,
                      ...incoming,
                    } as BlockTask);
                return upsertById(prev, merged);
              });
            }
          },
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'reservation_changes' },
          (payload) => {
            if (payload.eventType === 'DELETE') {
              const oldId = (payload.old as { id: string }).id;
              setChanges((prev) => prev.filter((c) => c.id !== oldId));
              return;
            }
            const incoming = payload.new as Partial<ReservationChange> & {
              id: string;
              status: ReservationChange['status'];
              reservation_id: string;
            };
            // pending 이 아니게 되면(확정/유지/철회) 목록에서 제거.
            if (incoming.status !== 'pending') {
              setChanges((prev) => prev.filter((c) => c.id !== incoming.id));
              return;
            }
            // 원본 페이로드엔 reservations 조인이 없음 — 채널/notes 는 현재 예약 state 에서 보강.
            setChanges((prev) => {
              const res = reservationsRef.current.find(
                (r) => r.id === incoming.reservation_id,
              );
              const existing = prev.find((c) => c.id === incoming.id);
              const merged = {
                reservation_channel:
                  res?.channel ?? existing?.reservation_channel ?? 'naver',
                reservation_notes: res?.notes ?? existing?.reservation_notes ?? null,
                reservation_guest_request:
                  res?.guest_request ??
                  existing?.reservation_guest_request ??
                  null,
                kind: 'change' as const,
                cancel_reason: null,
                cancel_source: null,
                prev_options: [],
                new_options: [],
                ...existing,
                ...incoming,
              } as ReservationChange;
              const idx = prev.findIndex((c) => c.id === merged.id);
              if (idx === -1) return [merged, ...prev];
              const copy = [...prev];
              copy[idx] = merged;
              return copy;
            });
          },
        )
        // 무음 실패 방지: 구독이 실패/타임아웃해도 조용히 넘어가지 않고 콘솔에 남긴다.
        .subscribe((status, err) => {
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            console.error('[realtime] 구독 실패:', status, err);
          }
          if (
            status === 'CHANNEL_ERROR' ||
            status === 'TIMED_OUT' ||
            status === 'CLOSED'
          ) {
            dropped = true;
          } else if (status === 'SUBSCRIBED' && dropped) {
            // 끊겼다가 다시 붙은 경우: 끊긴 동안 놓친 변경을 재조회로 메운다.
            dropped = false;
            syncAllRef.current();
          }
        });
    });

    return () => {
      cancelled = true;
      if (channel) supabase.removeChannel(channel);
    };
  }, []);

  const handleToggleBlock = (taskId: string, done: boolean) => {
    setBlockTasks((prev) =>
      prev.map((t) =>
        t.id === taskId
          ? {
              ...t,
              status: done ? 'done' : 'pending',
              done_at: done ? new Date().toISOString() : null,
            }
          : t,
      ),
    );
    startTransition(() => {
      toggleBlockTask(taskId, done).then((res) => {
        if (res.error) console.error('막기 상태 변경 실패:', res.error);
      });
    });
  };

  const handleConfirmDeposit = (reservationId: string) => {
    setReservations((prev) =>
      prev.map((r) =>
        r.id === reservationId ? { ...r, status: 'confirmed' } : r,
      ),
    );
    startTransition(() => {
      confirmDeposit(reservationId).then((res) => {
        if (res.error) console.error('입금확인 실패:', res.error);
      });
    });
  };

  const handleAssignRandomRoom = (reservationId: string, roomCode: string) => {
    const prevRoomName = reservations.find((r) => r.id === reservationId)?.room_name ?? null;
    setReservations((prev) =>
      prev.map((r) => (r.id === reservationId ? { ...r, room_name: roomCode } : r)),
    );
    startTransition(() => {
      assignRandomRoom(reservationId, roomCode).then((res) => {
        if (!res.error) {
          // 성공했을 때만 추가 — 실패하면 room_assigned 이벤트가 실제로 안 남으므로
          // "재배정" 링크를 보여주면 안 된다.
          setTodayPageAssignedIds((prev) => new Set(prev).add(reservationId));
          syncAll();
          return;
        }
        console.error('객실 배정 실패:', res.error);
        setReservations((prev) =>
          prev.map((r) => (r.id === reservationId ? { ...r, room_name: prevRoomName } : r)),
        );
        if (typeof window !== 'undefined') window.alert('객실 배정 실패: ' + res.error);
      });
    });
  };

  // 취소확정/변경확정/되살리기는 예약 상태·막기 태스크를 바꾼다(예약 취소, done/block →
  // pending/unblock "다시 열기" 등). realtime 이 지연·누락되면 달력·막기 워크리스트가
  // 새로고침 전까지 안 바뀌므로, 액션 성공 직후 서버에서 다시 읽어 화면을 맞춘다.
  // 같은 재조회를 화면 복귀·네트워크 복구·실시간 재연결 때도 쓴다(위 attachResync / subscribe).
  // 일시 오류(브라우저 JWT 시계오차 PGRST303, 절전 직후 네트워크 미복구 등)는 3초 뒤 1회 재시도.
  const syncAll = () => {
    const sb = createClient();
    const run = () =>
      Promise.all([
        getReservations(sb),
        getBlockTasks(sb),
        getPendingReservationChanges(sb),
        getTodayPageAssignedReservationIds(sb),
        getSubscriptions(sb),
        getSubscriptionShipments(sb),
        getTodayPageAcks(sb),
      ]);
    run()
      .catch(
        () => new Promise((r) => setTimeout(r, 3000)).then(run),
      )
      .then(([res, blk, chg, assignedIds, subs, ships, acks]) => {
        setReservations(res);
        setBlockTasks(blk);
        setChanges(chg);
        setTodayPageAssignedIds(new Set(assignedIds));
        setSubscriptions(subs);
        setShipments(ships);
        setTodayPageAcks(acks);
      })
      .catch((e) => console.error('[대시보드] 재조회 실패', e));
  };
  useEffect(() => {
    syncAllRef.current = syncAll;
  });

  // 낙관적 제거: 이 버튼들은 카드(=조작 수단) 자체를 없애므로, 서버 액션이 실패하면
  // 되돌려 놓고 눈에 보이게 알린다(그냥 두면 새로고침 전까지 카드가 사라진 채로 남음).
  const resolveChange = (
    changeId: string,
    action: (id: string) => Promise<{ error: string | null }>,
    failMsg: string,
  ) => {
    const removed = changes.find((c) => c.id === changeId);
    setChanges((prev) => prev.filter((c) => c.id !== changeId));
    startTransition(() => {
      action(changeId).then((res) => {
        if (!res.error) {
          syncAll();
          return;
        }
        console.error(failMsg, res.error);
        if (removed) {
          setChanges((prev) =>
            prev.some((c) => c.id === changeId) ? prev : [removed, ...prev],
          );
        }
        if (typeof window !== 'undefined') window.alert(failMsg);
      });
    });
  };

  const handleKeepChange = (changeId: string) =>
    resolveChange(changeId, keepReservationChange, '기존 예약 유지 처리에 실패했습니다. 다시 시도해 주세요.');

  const handleConfirmChange = (changeId: string) =>
    resolveChange(changeId, confirmReservationChange, '변경 확정에 실패했습니다. 다시 시도해 주세요.');

  const handleCancelConfirm = (id: string) =>
    resolveChange(id, confirmCancelReview, '취소 확정에 실패했습니다. 다시 시도해 주세요.');

  const handleUncancelConfirm = (id: string) =>
    resolveChange(id, confirmUncancelReview, '예약 되살리기에 실패했습니다. 다시 시도해 주세요.');

  const handleCreateManualBlock = (
    roomCode: string,
    checkIn: string,
    checkOut: string,
    reason: string,
  ) => {
    startTransition(() => {
      createManualBlock(roomCode, checkIn, checkOut, reason).then((res) => {
        if (res.error) console.error('직접 막기 실패:', res.error);
      });
    });
  };

  const handleCancelManualBlock = (group: string) => {
    setBlockTasks((prev) =>
      prev.map((t) =>
        t.manual_block_group === group ? { ...t, status: 'skipped' } : t,
      ),
    );
    startTransition(() => {
      cancelManualBlock(group).then((res) => {
        if (res.error) console.error('직접 막기 취소 실패:', res.error);
      });
    });
  };

  const handleCancelReservation = (reservationId: string) => {
    setReservations((prev) =>
      prev.map((r) => (r.id === reservationId ? { ...r, status: 'cancelled' } : r)),
    );
    startTransition(() => {
      cancelReservation(reservationId).then((res) => {
        if (res.error) console.error('예약 취소 실패:', res.error);
      });
    });
  };

  const handleChangeDates = async (
    reservationId: string,
    newCheckIn: string,
    newCheckOut: string,
  ): Promise<{ error: string | null }> => {
    const res = await changeReservationDates(reservationId, newCheckIn, newCheckOut);
    if (res.error) console.error('날짜 변경 실패:', res.error);
    return res;
  };

  const handleUpdateNotes = (reservationId: string, notes: string) => {
    setReservations((prev) =>
      prev.map((r) => (r.id === reservationId ? { ...r, notes } : r)),
    );
    startTransition(() => {
      updateReservationNotes(reservationId, notes).then((res) => {
        if (res.error) console.error('비고 저장 실패:', res.error);
      });
    });
  };

  const handleCreateManualReservation = (params: {
    channel: Channel;
    roomName: string;
    guestName: string;
    guestPhone: string | null;
    checkIn: string;
    checkOut: string;
    amount: number | null;
    paymentStatus: PaymentStatus;
    options: ReservationOption[];
  }) => {
    startTransition(() => {
      createManualReservation(params).then((res) => {
        if (res.error) console.error('수동 예약 입력 실패:', res.error);
      });
    });
  };

  const depositCount = reservations.filter((r) => r.status === 'awaiting_deposit').length;
  const blockCount = blockTasks.filter((t) => t.status === 'pending').length;
  const changeCount = changes.filter((c) => c.status === 'pending').length;
  const pendingByKind = {
    change: new Set(
      changes
        .filter((c) => c.status === 'pending' && c.kind === 'change')
        .map((c) => c.reservation_id),
    ),
    cancel: new Set(
      changes
        .filter((c) => c.status === 'pending' && c.kind === 'cancel')
        .map((c) => c.reservation_id),
    ),
    uncancel: new Set(
      changes
        .filter((c) => c.status === 'pending' && c.kind === 'uncancel')
        .map((c) => c.reservation_id),
    ),
  };

  // 월간구독 뮤테이션: 낙관적 반영 → 서버 액션 → 성공/실패 모두 재조회로 authoritative 값에 맞춘다.
  const runSubscription = (
    apply: () => void,
    action: () => Promise<{ error: string | null }>,
    failMsg: string,
  ) => {
    apply();
    startTransition(() => {
      action().then((res) => {
        syncAll();
        if (res.error) {
          console.error(failMsg, res.error);
          if (typeof window !== 'undefined') window.alert(failMsg + '\n' + res.error);
        }
      });
    });
  };
  const patchSubscription = (id: string, patch: Partial<Subscription>) =>
    setSubscriptions((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));

  const handleConfirmSubscription = (id: string) =>
    runSubscription(
      () => patchSubscription(id, { status: 'confirmed', confirmed_at: new Date().toISOString() }),
      () => confirmSubscription(id),
      '입금확인 처리에 실패했습니다.',
    );
  const handleUnconfirmSubscription = (id: string) =>
    runSubscription(
      () => patchSubscription(id, { status: 'pending', confirmed_at: null }),
      () => unconfirmSubscription(id),
      '입금확인 취소에 실패했습니다.',
    );
  const handleSetSubscriptionEnded = (id: string, ended: boolean) =>
    runSubscription(
      () =>
        patchSubscription(id, {
          status: ended ? 'ended' : 'confirmed',
          ended_at: ended ? new Date().toISOString() : null,
        }),
      () => setSubscriptionEnded(id, ended),
      '종료 처리에 실패했습니다.',
    );
  const handleUpdateSubscription = (
    id: string,
    patch: {
      start_month?: string;
      end_month?: string;
      notes?: string | null;
      stay_discount_used?: boolean;
    },
  ) =>
    runSubscription(
      () => patchSubscription(id, patch),
      () => updateSubscription(id, patch),
      '구독 정보 저장에 실패했습니다.',
    );
  const handleSaveShipment = (subscriptionId: string, month: string, memo: string) =>
    runSubscription(
      () =>
        setShipments((prev) => {
          const i = prev.findIndex((x) => x.subscription_id === subscriptionId && x.month === month);
          if (i === -1) {
            return [
              {
                id: `tmp-${subscriptionId}-${month}`,
                subscription_id: subscriptionId,
                month,
                memo,
                updated_at: new Date().toISOString(),
              },
              ...prev,
            ];
          }
          const copy = [...prev];
          copy[i] = { ...copy[i], memo };
          return copy;
        }),
      () => saveShipmentMemo(subscriptionId, month, memo),
      '발송 메모 저장에 실패했습니다.',
    );
  const handleCreateSubscription = (input: Parameters<typeof createManualSubscription>[0]) =>
    runSubscription(() => {}, () => createManualSubscription(input), '구독자 추가에 실패했습니다.');
  const handleDeleteSubscription = (id: string) =>
    runSubscription(
      () => setSubscriptions((prev) => prev.filter((s) => s.id !== id)),
      () => deleteSubscription(id),
      '구독 삭제에 실패했습니다.',
    );
  const pendingSubscriptionCount = subscriptions.filter((s) => s.status === 'pending').length;

  return (
    <>
      <DoubleBookingAlert
        reservations={reservations}
        onCancelReservation={handleCancelReservation}
        onChangeDates={handleChangeDates}
      />
      <TodayPageBlockAlert
        reservations={reservations}
        acks={todayPageAcks}
        onAck={handleTodayPageAck}
      />
      <nav className="quick-nav">
        <a href="#changes">
          예약확인
          <span className={`n-count ${changeCount === 0 ? 'zero' : ''}`}>
            {changeCount}
          </span>
        </a>
        <a href="#deposit">
          입금확인
          <span className={`n-count ${depositCount === 0 ? 'zero' : ''}`}>
            {depositCount}
          </span>
        </a>
        <a href="#block">
          막기
          <span className={`n-count ${blockCount === 0 ? 'zero' : ''}`}>
            {blockCount}
          </span>
        </a>
        <a href="#calendar">달력</a>
        <a href="#week">일주일</a>
        <a href="#list">
          전체 예약
          <span className="n-count zero">{reservations.length}</span>
        </a>
        <a href="#subs">
          구독
          <span className={`n-count ${pendingSubscriptionCount === 0 ? 'zero' : ''}`}>
            {pendingSubscriptionCount}
          </span>
        </a>
        <a href="#stats">통계</a>
      </nav>

      <ReservationChangeQueue
        id="changes"
        changes={changes}
        onKeep={handleKeepChange}
        onConfirm={handleConfirmChange}
        onCancelConfirm={handleCancelConfirm}
        onUncancelConfirm={handleUncancelConfirm}
        todayISO={todayISO}
      />
      <DepositQueue id="deposit" reservations={reservations} onConfirm={handleConfirmDeposit} />
      <BlockWorklist id="block" tasks={blockTasks} onToggle={handleToggleBlock} />
      <RoomCalendar
        id="calendar"
        reservations={reservations}
        blockTasks={blockTasks}
        onCreateManualBlock={handleCreateManualBlock}
        onCancelManualBlock={handleCancelManualBlock}
        onCancelReservation={handleCancelReservation}
        onUpdateNotes={handleUpdateNotes}
      />
      <WeeklyOverview id="week" reservations={reservations} />
      <ManualReservationForm reservations={reservations} onSubmit={handleCreateManualReservation} />
      <ReservationList
        id="list"
        reservations={reservations}
        blockTasks={blockTasks}
        pendingByKind={pendingByKind}
        onAssignRoom={handleAssignRandomRoom}
        onCancelReservation={handleCancelReservation}
        onChangeDates={handleChangeDates}
        todayPageAssignedIds={todayPageAssignedIds}
        todayISO={todayISO}
      />
      <SubscriptionList
        id="subs"
        subscriptions={subscriptions}
        shipments={shipments}
        onConfirm={handleConfirmSubscription}
        onUnconfirm={handleUnconfirmSubscription}
        onSetEnded={handleSetSubscriptionEnded}
        onUpdate={handleUpdateSubscription}
        onSaveShipment={handleSaveShipment}
        onCreate={handleCreateSubscription}
        onDelete={handleDeleteSubscription}
      />
      <Statistics id="stats" reservations={reservations} subscriptions={subscriptions} />
    </>
  );
}
