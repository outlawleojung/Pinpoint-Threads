// kle0(여기서 찾아도 될까) + pikk(반하리 안 오면) 만 재생성
import { prisma } from '../../src/db/prisma.js';
import { runSharingPipeline } from '../../src/modules/pipeline-b/sharing-publisher/orchestrator.js';

const TARGETS = [
  { handle: 'kle0_lee', id: 'cmx1587rj00038c157tb3pooc', reason: '메타 자문 "여기서 찾아도 될까"' },
  { handle: 'pikkseetem', id: 'cmx158fno00078c152hbej89l', reason: '개념 오류 "반하리 안 오면"' },
];

for (const { handle, id, reason } of TARGETS) {
  await prisma.post.update({ where: { id }, data: { state: 'REJECTED', rejectionReason: reason } });
  console.log(`REJECT @${handle}: ${reason}`);
}

for (let i = 0; i < TARGETS.length; i++) {
  const { handle } = TARGETS[i]!;
  const acc = await prisma.account.findFirstOrThrow({ where: { handle } });
  // 다른 유형 고르게 hookOffset을 1,4로 (쓰친감성·블루오션 쪽)
  const offset = handle === 'kle0_lee' ? 1 : 4;
  const r = await runSharingPipeline({ accountId: acc.id, variantCount: 2, hookOffset: offset });
  console.log(`\n═══ @${handle} (offset=${offset}) [${r.status}] ═══`);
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
