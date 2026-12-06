import { describe, it, expect, vi, beforeEach } from 'vitest';

let upsertResult: { error: { message: string } | null } = { error: null };
const upsert = vi.fn(() => Promise.resolve(upsertResult));
const mockClient = {
  from: vi.fn((table: string) => {
    expect(table).toBe('ingest_log');
    return { upsert };
  }),
};
vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn(() => mockClient) }));

const { markIgnored } = await import('./ingest-ignore');

describe('markIgnored', () => {
  beforeEach(() => {
    upsert.mockClear();
    upsertResult = { error: null };
  });

  it('★ (source, external_id) 로 upsert 해서 기존 parse_failed 행도 ignored 로 바꾼다', async () => {
    await markIgnored('imweb_email', '<id-1>', '회원 가입 알림');

    expect(upsert).toHaveBeenCalledWith(
      { source: 'imweb_email', external_id: '<id-1>', status: 'ignored', error: '회원 가입 알림' },
      { onConflict: 'source,external_id' },
    );
  });

  it('★ 원문(raw)은 쓰지 않는다 — 불필요한 회원 개인정보를 새로 쌓지 않고, 기존 행의 raw 는 보존', async () => {
    await markIgnored('imweb_email', '<id-2>', 'x');
    const payload = (upsert.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect('raw' in payload).toBe(false);
  });

  it('DB 오류는 던진다(폴러가 읽음 처리를 건너뛰어 다음 폴링에서 재시도)', async () => {
    upsertResult = { error: { message: 'boom' } };
    await expect(markIgnored('imweb_email', '<id-3>', 'x')).rejects.toThrow('boom');
  });
});
