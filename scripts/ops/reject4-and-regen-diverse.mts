// 현재 4건 REJECT + 유형 할당 다양화로 재생성
import { prisma } from '../../src/db/prisma.js';
import { runSharingPipeline } from '../../src/modules/pipeline-b/sharing-publisher/orchestrator.js';

const active = await prisma.post.findMany({
  where: { kind: 'SHARING', state: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
  select: { id: true, account: { select: { handle: true } }, generatedBody: true },
});
console.log(`REJECT ${active.length}건:`);
for (const p of active) {
  await prisma.post.update({ where: { id: p.id }, data: { state: 'REJECTED', rejectionReason: '계정 간 공식 중복 — 유형 할당 다양화 재생성' } });
  console.log(`  @${p.account.handle}: ${p.generatedBody?.slice(0, 50)}...`);
}

const HANDLES = ['hanseoa.pick', 'kle0_lee', 'minyoung.jung', 'pikkseetem'];
for (let i = 0; i < HANDLES.length; i++) {
  const handle = HANDLES[i]!;
  const acc = await prisma.account.findFirstOrThrow({ where: { handle } });
  const r = await runSharingPipeline({ accountId: acc.id, variantCount: 2, hookOffset: i });
  console.log(`\n═══ @${handle} (유형 시작=${i}) [${r.status}] ═══`);
  if (r.reason) console.log(`reason: ${r.reason}`);
  if (r.postId) {
    const fresh = await prisma.post.findUnique({
      where: { id: r.postId },
      select: { generatedBody: true, telegramMessageId: true, scheduledAt: true, sourceBrief: true },
    });
    console.log(`postId: ${r.postId}, tg: ${fresh?.telegramMessageId}`);
    if (fresh?.scheduledAt) console.log(`예약: ${fresh.scheduledAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`);
    console.log(`① ${fresh?.generatedBody}`);
    const alts = (fresh?.sourceBrief as { altBodies?: string[] } | null)?.altBodies;
    if (alts?.[1]) console.log(`② ${alts[1]}`);
  }
}
process.exit(0);
