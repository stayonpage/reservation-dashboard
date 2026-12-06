import { describe, it, expect, vi, beforeEach } from 'vitest';

// Supabase 는 목 — 실제 접속 없이 조회 조건(parsed 만)·청크 분할·fail-safe 만 검증한다.

type Resp = { data: { external_id: string }[] | null; error: { message: string } | null };
let responder: (ids: string[]) => Resp = () => ({ data: [], error: null });

const calls: { source?: unknown; statuses?: string[]; ids?: string[] }[] = [];

const mockClient = {
  from: vi.fn((table: string) => {
    expect(table).toBe('ingest_log');
    const call: { source?: unknown; statuses?: string[]; ids?: string[] } = {};
    calls.push(call);
    // status 필터(.in('status', …))는 체인을 이어가고, 마지막 .in('external_id', …)이 결과를 돌려준다.
    const builder = {
      select: vi.fn(() => builder),
      eq: vi.fn((col: string, val: unknown) => {
        if (col === 'source') call.source = val;
        return builder;
      }),
      in: vi.fn((col: string, vals: string[]) => {
        if (col === 'status') {
          call.statuses = vals;
          return builder;
        }
        call.ids = vals;
        return Promise.resolve(responder(vals));
      }),
    };
    return builder;
  }),
};

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn(() => mockClient) }));

const { findHandledExternalIds: findParsedExternalIds } = await import('./known-ingest-ids');

describe('findHandledExternalIds', () => {
  beforeEach(() => {
    calls.length = 0;
    responder = () => ({ data: [], error: null });
  });

  it('빈 입력이면 DB 를 부르지 않는다', async () => {
    const r = await findParsedExternalIds('stayfolio_email', []);
    expect(r.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('★ 해당 소스 + status ∈ {parsed, ignored} 로만 조회한다(received/parse_failed 는 재시도 대상이라 제외)', async () => {
    responder = () => ({ data: [{ external_id: '<a>' }], error: null });
    const r = await findParsedExternalIds('imweb_email', ['<a>', '<b>']);

    expect(calls[0].source).toBe('imweb_email');
    expect(calls[0].statuses).toEqual(['parsed', 'ignored']);
    expect(calls[0].statuses).not.toContain('parse_failed');
    expect(calls[0].statuses).not.toContain('received');
    expect([...r]).toEqual(['<a>']);
  });

  it('30개씩 나눠 조회하고 결과를 합친다', async () => {
    const ids = Array.from({ length: 65 }, (_, i) => `<m${i}>`);
    responder = (chunk) => ({ data: chunk.filter((_, i) => i % 2 === 0).map((external_id) => ({ external_id })), error: null });

    const r = await findParsedExternalIds('stayfolio_email', ids);

    expect(calls.map((c) => c.ids?.length)).toEqual([30, 30, 5]);
    expect(r.size).toBe(15 + 15 + 3);
    expect(r.has('<m0>')).toBe(true);
    expect(r.has('<m1>')).toBe(false);
  });

  it('★ fail-safe: 조회 오류가 하나라도 있으면 빈 집합(= 폴러가 예전처럼 전부 내려받음)', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `<m${i}>`);
    responder = (chunk) =>
      chunk[0] === '<m30>'
        ? { data: null, error: { message: 'boom' } }
        : { data: chunk.map((external_id) => ({ external_id })), error: null };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const r = await findParsedExternalIds('stayfolio_email', ids);

    expect(r.size).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
