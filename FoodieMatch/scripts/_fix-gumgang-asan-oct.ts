// 아산 총무지원팀: 10월분이 11월로 잘못 저장된 결재 → 10월로 이동 (2026-12-18)
// 근거: 화성 10월과 같은 분(2026-11-02 22:43 UTC)에 요청, 같은 분에 승인됨
import { PrismaClient } from '@prisma/client';
const p = new PrismaClient();
const apply = process.argv.includes('--apply');
(async () => {
  const ma = await p.monthlyApproval.findUnique({ where: { teamId_year_month: { teamId: 71, year: 2026, month: 11 } }, include: { approvalRequest: true, team: { select: { name: true, site: true } } } });
  const oct = await p.monthlyApproval.findUnique({ where: { teamId_year_month: { teamId: 71, year: 2026, month: 10 } } });
  if (!ma || ma.team.name !== '총무지원팀' || ma.team.site !== '아산') throw new Error('대상 기록이 예상과 다름');
  if (oct) throw new Error('아산 10월 기록이 이미 있음 — 중단');
  const req = ma.approvalRequest?.requestedAt?.toISOString().slice(0, 16);
  if (req !== '2026-11-02T22:43') throw new Error(`요청 시각이 예상과 다름: ${req}`);
  console.log(`대상: ${ma.team.site}/${ma.team.name} 2026-11 (${ma.status}/${ma.approvalRequest?.status}) 요청 ${req} → 2026-10 으로 이동`);
  if (apply) {
    await p.monthlyApproval.update({ where: { id: ma.id }, data: { month: 10 } });
    console.log('적용 완료');
  }
})().catch(e => { console.error('중단:', e.message); process.exit(1); }).finally(() => p.$disconnect());
