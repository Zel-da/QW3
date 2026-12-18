// 결재 데이터 무결성 점검 (읽기 전용)
import { PrismaClient } from '@prisma/client';
const p = new PrismaClient();
const out = (t: string, rows: string[]) => console.log(`\n[${rows.length ? '❌' : '✅'}] ${t}: ${rows.length}건${rows.length ? '\n  ' + rows.slice(0, 15).join('\n  ') : ''}`);
(async () => {
  const ars = await p.approvalRequest.findMany({
    include: {
      approver: { select: { id: true, name: true, email: true, status: true, role: true } },
      requester: { select: { name: true } },
      monthlyReport: { include: { team: { select: { id: true, name: true, site: true, isActive: true, approverId: true, approver: { select: { name: true } } } } } },
    },
  });
  const lbl = (a: any) => `${a.monthlyReport.team.site}/${a.monthlyReport.team.name} ${a.monthlyReport.year}-${a.monthlyReport.month} [${a.status}]`;
  const expectMA: Record<string, string> = { PENDING: 'PENDING', APPROVED: 'APPROVED', REJECTED: 'DRAFT', WITHDRAWN: 'DRAFT' };
  out('월별: 결재요청 상태 ↔ 월별결재 상태 불일치', ars.filter(a => expectMA[a.status] !== a.monthlyReport.status).map(a => `${lbl(a)} MA=${a.monthlyReport.status}`));
  out('월별: 승인인데 승인일·임원서명 없음', ars.filter(a => a.status === 'APPROVED' && (!a.approvedAt || !a.executiveSignature)).map(a => `${lbl(a)} 승인일=${!!a.approvedAt} 서명=${!!a.executiveSignature}`));
  out('월별: 대기 중인데 결재자가 비활성·이메일 없음 (처리 불가/알림 불가)', ars.filter(a => a.status === 'PENDING' && (a.approver.status !== 'ACTIVE' || !a.approver.email)).map(a => `${lbl(a)} 결재자=${a.approver.name} ${a.approver.status} 메일=${!!a.approver.email}`));
  out('월별: 대기 중인데 팀 결재자가 바뀜 (이전 결재자에게 묶임)', ars.filter(a => a.status === 'PENDING' && a.monthlyReport.team.approverId && a.monthlyReport.team.approverId !== a.approverId).map(a => `${lbl(a)} 요청결재자=${a.approver.name} 현재팀결재자=${a.monthlyReport.team.approver?.name}`));
  out('월별: 대기 7일 초과', ars.filter(a => a.status === 'PENDING' && Date.now() - a.requestedAt.getTime() > 7 * 864e5).map(a => `${lbl(a)} 요청 ${a.requestedAt.toISOString().slice(0, 10)} 결재자=${a.approver.name}`));
  const mas = await p.monthlyApproval.findMany({ where: { approvalRequest: null, status: { not: 'DRAFT' } }, include: { team: { select: { name: true, site: true } } } });
  out('월별: 결재요청 없이 상태만 진행됨', mas.map(m => `${m.team.site}/${m.team.name} ${m.year}-${m.month} MA=${m.status}`));
  const teams = await p.team.findMany({ where: { isActive: true }, select: { name: true, site: true, approverId: true, leaderId: true, approver: { select: { status: true, email: true, name: true } } } });
  out('활성 팀: 결재자 미지정', teams.filter(t => !t.approverId).map(t => `${t.site}/${t.name}`));
  out('활성 팀: 결재자가 비활성·이메일 없음', teams.filter(t => t.approver && (t.approver.status !== 'ACTIVE' || !t.approver.email)).map(t => `${t.site}/${t.name} 결재자=${t.approver!.name} ${t.approver!.status} 메일=${!!t.approver!.email}`));
  out('활성 팀: 팀장 미지정', teams.filter(t => !t.leaderId).map(t => `${t.site}/${t.name}`));
  // 다중 현장 같은 팀장 — 월 불일치
  const byLeaderName: Record<string, any[]> = {};
  for (const a of ars) { const k = `${a.requesterId}|${a.monthlyReport.team.name}`; (byLeaderName[k] ||= []).push(a); }
  const mism: string[] = [];
  for (const list of Object.values(byLeaderName)) {
    const sites = new Set(list.map(a => a.monthlyReport.team.site)); if (sites.size < 2) continue;
    const months = (s: string) => new Set(list.filter(a => a.monthlyReport.team.site === s && a.status === 'APPROVED').map(a => `${a.monthlyReport.year}-${a.monthlyReport.month}`));
    const [s1, s2] = Array.from(sites); const m1 = months(s1), m2 = months(s2);
    for (const m of m1) if (!m2.has(m)) mism.push(`${list[0].monthlyReport.team.name}: ${s1} ${m} 승인, ${s2} 없음`);
    for (const m of m2) if (!m1.has(m)) mism.push(`${list[0].monthlyReport.team.name}: ${s2} ${m} 승인, ${s1} 없음`);
  }
  out('다중 현장 같은 팀: 한쪽만 승인된 월', mism);
  // 교육 결재
  const eas = await p.educationApproval.findMany({ include: { approver: { select: { name: true, status: true, email: true } } } });
  out('교육결재: 대기 중인데 결재자 비활성·메일 없음', eas.filter(e => e.status === 'PENDING' && (e.approver.status !== 'ACTIVE' || !e.approver.email)).map(e => `${e.site} ${e.year}-${e.month} 결재자=${e.approver.name}`));
  out('교육결재: 승인인데 승인일·서명 없음', eas.filter(e => e.status === 'APPROVED' && (!e.approvedAt || !(e as any).executiveSignature)).map(e => `${e.site} ${e.year}-${e.month}`));
  out('교육결재: 대기 7일 초과', eas.filter(e => e.status === 'PENDING' && Date.now() - (e as any).requestedAt.getTime() > 7 * 864e5).map(e => `${e.site} ${e.year}-${e.month} 결재자=${e.approver.name}`));
  const setting = await p.appSetting.findUnique({ where: { key: 'approval_approver' } });
  const cands = await p.user.findMany({ where: { name: setting?.value || '정상배', status: 'ACTIVE' } as any, select: { id: true } });
  out('교육결재: 설정된 결재자 이름이 활성 사용자 1명과 정확히 일치', cands.length === 1 ? [] : [`'${setting?.value}' → 활성 사용자 ${cands.length}명`]);
  // 위험성평가
  const ras = await p.riskAssessment.findMany({ include: { team: { select: { name: true, site: true, approverId: true, approver: { select: { status: true } } } } } });
  out('위험성평가: 제출됐는데 팀 결재자 없음/비활성', ras.filter(r => r.status === 'SUBMITTED' && (!r.team.approverId || r.team.approver?.status !== 'ACTIVE')).map(r => `${r.site}/${r.team.name}`));
  out('위험성평가: 승인인데 결재자 서명 없음', ras.filter(r => r.status === 'APPROVED' && !r.approverSignature).map(r => `${r.site}/${r.team.name} ${r.id.slice(0, 8)}`));
  out('위험성평가: 개선후 재결재 대기인데 승인 상태 아님', ras.filter(r => r.postImprovementStatus === 'PENDING' && r.status !== 'APPROVED').map(r => `${r.site}/${r.team.name} status=${r.status}`));
  console.log(`\n요약: 월별 결재요청 ${ars.length}건, 교육결재 ${eas.length}건, 위험성평가 ${ras.length}건 점검`);
})().catch(e => console.error('FAIL', e.message)).finally(() => p.$disconnect());
