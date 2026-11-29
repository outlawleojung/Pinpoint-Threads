// 방금 자동 발송한 3건 REJECT (사용자 발송 지시 없었음)
import { prisma } from '../../src/db/prisma.js';
const IDS = [
  'cmx15fdt100018cq5n311v6r4', // kle0 msg 4331
  'cmx15fjcv00038cq538mhk66t', // minyoung msg 4332
  'cmx15fnfc00058cq5hhbdg43e', // pikk msg 4333
];
for (const id of IDS) {
  const p = await prisma.post.findUnique({
    where: { id },
    select: { state: true, account: { select: { handle: true } }, generatedBody: true },
  });
  if (!p) { console.log(`${id}: NOT FOUND`); continue; }
  if (p.state !== 'PENDING_APPROVAL' && p.state !== 'APPROVED') {
    console.log(`@${p.account.handle} 이미 [${p.state}] — skip`);
    continue;
  }
  await prisma.post.update({
    where: { id },
    data: { state: 'REJECTED', rejectionReason: '사용자 발송 지시 없이 자동 발송됨 — 2026-11-29' },
  });
  console.log(`REJECT @${p.account.handle}: ${p.generatedBody?.slice(0, 50)}...`);
}
process.exit(0);
