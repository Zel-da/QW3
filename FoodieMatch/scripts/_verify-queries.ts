// 이번 수정에서 새로 쓴 Prisma 쿼리 형태 검증 (읽기 전용)
import { PrismaClient } from '@prisma/client';
import { SAFE_USER_SELECT } from '../server/lib/safeUserSelect';
const prisma = new PrismaClient();
const ok = (name: string, v: any) => console.log(`OK  ${name}`, v ?? '');

async function main() {
  ok('templateItem 답변있음', await prisma.templateItem.count({ where: { isActive: true, reportDetails: { some: {} } } }));
  ok('templateItem 답변없음', await prisma.templateItem.count({ where: { isActive: true, reportDetails: { none: {} } } }));
  const n = await prisma.notice.findFirst({ select: { id: true } });
  const u = await prisma.user.findFirst({ select: { id: true } });
  if (n && u) ok('noticeRead 복합키', !!(await prisma.noticeRead.findUnique({ where: { noticeId_userId: { noticeId: n.id, userId: u.id } }, select: { id: true } })));
  ok('approvalRequest→monthlyReport', (await prisma.approvalRequest.findMany({ take: 1, include: { approver: { select: { id: true } }, monthlyReport: { include: { team: { select: { name: true } } } } } })).length);
  ok('RA sectionSignatures', (await prisma.riskAssessment.findMany({ take: 1, select: { id: true, sectionSignatures: true, team: { select: { leaderId: true, approverId: true } } } })).length);
  ok('team members SAFE', Object.keys((await prisma.team.findFirst({ include: { members: { select: SAFE_USER_SELECT, take: 1 } } }))?.members?.[0] || {}).includes('password') ? 'LEAK' : 'no password');
  ok('assessment count', await prisma.assessment.count());
  ok('teamNameSnapshot 채워진 보고서', await prisma.dailyReport.count({ where: { teamNameSnapshot: { not: null } } }));
}
main().catch(e => { console.error('FAIL', e.message); process.exit(1); }).finally(() => prisma.$disconnect());
