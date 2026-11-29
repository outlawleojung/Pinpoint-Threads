import { prisma } from '../../../db/prisma.js';
import { logger } from '../../../config/logger.js';
import { generateSharingCopy } from '../sharing-copywriter/index.js';
import { sendApprovalRequest } from '../../shared/approval-gate/service.js';
import { PostKind, PostState } from '@prisma/client';

/**
 * Pipeline B 스하리 발행 오케스트레이터.
 *
 * 계정 하나에 대해:
 *   1) 스하리 카피 생성 (계정 페르소나 무관, SHARING 벤치마크 각색)
 *   2) 중복 방지 (24h 내 같은 계정 SHARING Post 있으면 skip)
 *   3) Post 저장 (kind=SHARING, sourceItemId=null, state=PENDING_APPROVAL)
 *   4) 텔레그램 승인 카드 전송
 *   5) 사용자 승인 → 기존 스케줄러가 발행
 */

export interface SharingRunInput {
  accountId: string;
  variantCount?: number; // 여러 후보 중 첫 번째 사용, 나머지는 로그
  hookOffset?: number;   // 계정 간 훅 다양화 (배치 실행 시 순서대로 rotation)
}

export interface SharingRunResult {
  status: 'sent_for_approval' | 'skipped_recent' | 'failed';
  postId?: string;
  body?: string;
  reason?: string;
}

/**
 * 스하리 DEDUP 윈도우 (시간).
 * 2026-11-26 사용자 결정: 전 계정 격일 (과거 팔로워 부스팅 매일 예외 제거).
 */
const DEDUP_WINDOW_DEFAULT = 44;
const DEDUP_WINDOW_DAILY = 20;
const DAILY_SHARING_HANDLES = new Set<string>();

export async function runSharingPipeline(input: SharingRunInput): Promise<SharingRunResult> {
  const acc = await prisma.account.findUniqueOrThrow({
    where: { id: input.accountId },
    select: { id: true, handle: true, isActive: true },
  });
  if (!acc.isActive) {
    return { status: 'skipped_recent', reason: 'account inactive' };
  }

  const dedupHours = DAILY_SHARING_HANDLES.has(acc.handle) ? DEDUP_WINDOW_DAILY : DEDUP_WINDOW_DEFAULT;
  const since = new Date(Date.now() - dedupHours * 60 * 60 * 1000);
  const recent = await prisma.post.findFirst({
    where: {
      accountId: acc.id,
      kind: PostKind.SHARING,
      createdAt: { gte: since },
      state: { notIn: [PostState.REJECTED, PostState.FAILED] },
    },
    select: { id: true, state: true, createdAt: true },
  });
  if (recent) {
    return {
      status: 'skipped_recent',
      reason: `최근 ${dedupHours}h 내 SHARING post 있음 (postId=${recent.id}, state=${recent.state})`,
    };
  }

  // 스하리 연속 금지: 직전 글(예약 포함)이 스하리면 이번엔 건너뜀 (2026-10-04)
  // 스하리는 다음 아침 창(08:00~09:30)에 나감 → 그 예약 시각 직전 글이 스하리면 X (2026-10-12)
  const { consecutiveSharingBlock, computeManualPublishSchedule } = await import('../../shared/publisher/scheduler.js');
  const slot = await computeManualPublishSchedule(acc.id, 'SHARING');
  const consecutive = await consecutiveSharingBlock(acc.id, { includeQueued: true, at: slot.targetTime });
  if (consecutive) return { status: 'skipped_recent', reason: consecutive };

  // 첨부는 있으면 붙임(이목↑) · 없어도 텍스트로 발행 (2026-10-21 사용자 "사진 없어도 스하리는 나간다").
  // 한 출처 묶음만 (서로 다른 영상 섞지 않음 · 2026-10-14)
  const { pickSharingAssetGroup } = await import('../sharing-repost.js');
  const media = await pickSharingAssetGroup();
  if (media.length === 0) logger.info({ accountId: acc.id }, '스하리 첨부 보관함 비어 있음 → 텍스트만');

  // 카피 생성 — 후보 2개(카드에서 ①/② 골라 승인)
  // publishAt = 실제 발행 예정 시각 (요일/평일주말 정합 체크용)
  const copy = await generateSharingCopy({
    accountId: acc.id,
    variantCount: input.variantCount ?? 2,
    hookOffset: input.hookOffset ?? 0,
    publishAt: slot.targetTime,
  });
  const bodies = copy.variants.map((v) => v.body).filter(Boolean);
  const body = bodies[0];
  if (!body) {
    return { status: 'failed', reason: 'sharing copywriter returned no body' };
  }

  // Post 생성 (직접 PENDING_APPROVAL 로 삽입 · 스하리는 라우팅·매칭 단계 없음)
  const post = await prisma.post.create({
    data: {
      accountId: acc.id,
      kind: PostKind.SHARING,
      state: PostState.PENDING_APPROVAL,
      generatedBody: body,
      generatedReply: null, // 스하리 = 고정 댓글 없음
      mediaUrls: media,
      sourceMediaUrls: [],
      ...(bodies.length > 1 ? { sourceBrief: { altBodies: bodies } as never } : {}),
    },
  });

  // 승인 카드 전송
  try {
    await sendApprovalRequest(post.id);
  } catch (err) {
    logger.error({ err, postId: post.id }, 'sharing approval request failed');
    await prisma.post.update({
      where: { id: post.id },
      data: { state: PostState.FAILED, rejectionReason: `approval-gate: ${(err as Error).message}` },
    });
    return { status: 'failed', postId: post.id, reason: (err as Error).message };
  }

  logger.info(
    { postId: post.id, accountId: acc.id, handle: acc.handle, bodyLen: body.length },
    'sharing post sent for approval',
  );
  return { status: 'sent_for_approval', postId: post.id, body };
}

/**
 * 활성 계정 전체에 대해 스하리 파이프라인 실행 (하루 1회 크론).
 */
export interface SharingBatchSummary {
  total: number;
  sent: number;
  skipped: number;
  failed: number;
  perAccount: Array<{ handle: string; status: string; reason?: string }>;
}

/**
 * 하루 1건 로테이션 — 전 계정 통틀어 하루 스하리 1건만 (2026-10-30 사용자 결정).
 * 계정은 날짜 기반 라운드 로빈으로 돌아가며, 연속 스하리·dedup 등으로 해당 계정이
 * 불가능하면 다음 계정으로 폴백.
 */
export async function runSharingForAllAccounts(): Promise<SharingBatchSummary> {
  const accounts = await prisma.account.findMany({
    where: { isActive: true },
    select: { id: true, handle: true },
    orderBy: { handle: 'asc' },
  });

  const summary: SharingBatchSummary = {
    total: accounts.length,
    sent: 0,
    skipped: 0,
    failed: 0,
    perAccount: [],
  };

  if (accounts.length === 0) return summary;

  // 전 계정 개별 처리 (2026-11-05): DEDUP_WINDOW_HOURS=44 로 계정당 격일 보장.
  //   eligible 계정은 카드 생성, 44h 내 스하리 있는 계정은 skip.
  const dayOfYearBase = Math.floor(Date.now() / 86_400_000);

  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i]!;
    try {
      const result = await runSharingPipeline({
        accountId: acc.id,
        hookOffset: dayOfYearBase + i,
      });
      summary.perAccount.push({ handle: acc.handle, status: result.status, reason: result.reason });
      if (result.status === 'sent_for_approval') {
        summary.sent += 1;
        logger.info({ handle: acc.handle }, '스하리 카드 생성');
      } else {
        summary.skipped += 1;
      }
    } catch (err) {
      logger.error({ err, accountId: acc.id }, 'sharing pipeline crashed');
      summary.perAccount.push({ handle: acc.handle, status: 'failed', reason: (err as Error).message });
      summary.failed += 1;
    }
  }

  if (summary.sent === 0) {
    logger.warn({ summary }, '오늘 스하리 발행 가능한 계정 없음 (전원 DEDUP 또는 실패)');
  }

  logger.info({ summary }, 'sharing batch done');
  return summary;
}
