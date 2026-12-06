import { isSubscriptionSubject } from './subscription-email';

// 아임웹이 예약 알림과 같은 발신자(사장님 네이버 릴레이)로 보내는 "예약이 아닌" 알림을 가려낸다.
// 이런 메일은 예약 파서가 영원히 못 읽어 parse_failed 로 남고, 재시도 대상이라 폴링할 때마다
// 다시 내려받는다(2026-12 실측: 폴링 ~9초 중 상당 부분). 파싱 시도 없이 "무시"로 표시해 건너뛴다.
//
// 대상(2026-08~12 실제 제목):
//   · 회원 알림   — "새로운 회원이 가입했습니다." / "가입승인 대기중인 새 회원이 있습니다."
//   · 입력폼 문의 — "<폼이름>에 새 응답이 접수되었습니다."  (예약문의·대관문의·브랜딩 문의 등)
//
// ★ 안전: 이 함수가 진짜 예약을 삼키면 예약이 유실된다. 그래서
//   · 월간구독 신청 메일은 같은 "새 응답이 접수되었습니다" 꼴이지만 전용 수집 경로(구독)가 있으므로
//     항상 제외한다 — 호출 순서에 기대지 않고 이 함수 안에서 막는다.
//   · 예약 관련 제목(예약 접수/취소/취소요청/결제완료)에는 해당 문구가 없다(테스트로 고정).
//   · 제목이 없거나 애매하면 false → 기존 경로(예약 파서)로 간다.
// 새 입력폼을 예약/주문 경로로 연결하게 되면(구독처럼) 이 무시 규칙보다 먼저 분기해야 한다.

const MEMBER_NOTICE_RE = /(새로운 회원이 가입했습니다|가입승인 대기중인 새 회원)/;
const FORM_RESPONSE_RE = /에 새 응답이 접수되었습니다/;

export function isIgnorableImwebNotice(subject?: string | null): boolean {
  if (!subject) return false;
  if (isSubscriptionSubject(subject)) return false; // 구독 신청 — 전용 경로
  return MEMBER_NOTICE_RE.test(subject) || FORM_RESPONSE_RE.test(subject);
}
