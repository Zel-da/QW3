// 2026-12-18 08:00 결재 지연 독촉 3건 재발송 (링크가 접속 불가 도메인이었음 → 결재 상세 링크로)
import { PrismaClient } from '@prisma/client';
import { sendEmailByType } from '../server/simpleEmailService';
import { appLink } from '../server/lib/appUrl';
const p = new PrismaClient();
const apply = process.argv.includes('--apply');
const IDS = ['de7cc7a1', '4f542a8d', '0b2a0c73'];
(async () => {
  process.env.NODE_ENV = 'production';
  const all = await p.approvalRequest.findMany({
    where: { status: 'PENDING' },
    include: {
      approver: { select: { id: true, name: true, username: true, email: true } },
      requester: { select: { name: true, username: true } },
      monthlyReport: { include: { team: { select: { name: true } } } },
    },
  });
  const targets = all.filter(a => IDS.some(id => a.id.startsWith(id)));
  if (targets.length !== IDS.length) throw new Error(`대상 ${targets.length}건 — 예상 3건과 다름 (이미 처리된 건이 있을 수 있음)`);
  for (const a of targets) {
    const days = Math.floor((Date.now() - a.requestedAt.getTime()) / 86400000);
    const vars = {
      LINK_URL: appLink(`/approval/${a.id}`),
      teamName: a.monthlyReport.teamNameSnapshot || a.monthlyReport.team.name,
      leaderName: a.approver.name || a.approver.username,
      requesterName: a.requester?.name || a.requester?.username || '',
      year: String(a.monthlyReport.year),
      month: String(a.monthlyReport.month),
      daysSinceDeadline: String(days),
    };
    console.log(`${vars.teamName} ${vars.year}-${vars.month} → ${a.approver.email?.replace(/(.{2}).*(@.*)/, '$1***$2')} | ${vars.LINK_URL}`);
    if (apply && a.approver.email) {
      const r: any = await sendEmailByType('APPROVAL_REMINDER', a.approver.email, a.approver.id, vars);
      console.log('   결과:', r?.success ? '발송 성공' : `실패 ${r?.error}`);
    }
  }
})().catch(e => { console.error('중단:', e.message); process.exit(1); }).finally(() => p.$disconnect());
