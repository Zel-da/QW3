import * as cron from 'node-cron';
import { prisma } from './db';
import { sendEmailByType } from './simpleEmailService';
import { appLink } from './lib/appUrl';
import { executeAllConditions } from './conditionExecutor';
import { isHoliday } from './utils/holidayUtils';

// Store active cron jobs for management
const activeCronJobs = new Map<string, cron.ScheduledTask>();

// Track running status to prevent duplicate executions
const runningJobs = new Set<string>();

/**
 * Wrapper function to prevent duplicate cron job executions
 * @param jobName - Unique identifier for the job
 * @param handler - The actual job handler function
 */
async function runWithDuplicateProtection(jobName: string, handler: () => Promise<void>) {
  if (runningJobs.has(jobName)) {
    console.log(`⚠️ ${jobName} is already running, skipping duplicate execution`);
    return;
  }

  runningJobs.add(jobName);
  try {
    await handler();
  } catch (error) {
    console.error(`❌ Error in ${jobName}:`, error);
  } finally {
    runningJobs.delete(jobName);
  }
}

/**
 * 매일 오전 7시: 교육 미이수자에게 알림 전송
 */
export function scheduleEducationReminders() {
  // 매일 오전 7시에 실행
  cron.schedule('0 7 * * *', async () => {
    await runWithDuplicateProtection('EducationReminders', async () => {
      console.log('📧 교육 미이수자 알림 전송 시작...');

      try {
        const today = new Date();
        const sevenDaysLater = new Date(today);
        sevenDaysLater.setDate(today.getDate() + 7);

        // [최적화] 활성 과정과 완료된 진행률을 한 번에 조회
        const activeCourses = await prisma.course.findMany({
          where: { isActive: true },
          select: { id: true, title: true }
        });

        if (activeCourses.length === 0) {
          console.log('✅ 활성 교육 과정이 없습니다.');
          return;
        }

        // [최적화] 완료된 사용자-과정 조합을 한 번에 조회
        const completedProgress = await prisma.userProgress.findMany({
          where: {
            courseId: { in: activeCourses.map(c => c.id) },
            completed: true // 완료 상태 (currentStep===3 또는 progress>=100도 completed=true로 자동 세팅됨)
          },
          select: { userId: true, courseId: true }
        });

        // 완료된 조합을 Set으로 변환 (빠른 조회용)
        const completedSet = new Set(
          completedProgress.map(p => `${p.userId}-${p.courseId}`)
        );

        // [최적화] 이메일이 있는 모든 활성 사용자를 한 번에 조회 (SUSPENDED 제외)
        const usersWithEmail = await prisma.user.findMany({
          where: { email: { not: null }, status: { not: 'SUSPENDED' } } as any,
          select: { id: true, username: true, email: true }
        });

        // 과정별로 미완료 사용자에게 알림 전송
        for (const course of activeCourses) {
          const incompleteUsers = usersWithEmail.filter(
            user => !completedSet.has(`${user.id}-${course.id}`)
          );

          for (const user of incompleteUsers) {
            if (!user.email) continue;

            await sendEmailByType(
              'EDUCATION_REMINDER',
              user.email,
              user.id,
              {
                userName: user.username,
                courseName: course.title,
                dueDate: sevenDaysLater.toLocaleDateString('ko-KR')
              }
            );
          }

          console.log(`✅ ${course.title} - ${incompleteUsers.length}명에게 알림 전송`);
        }
      } catch (error) {
        console.error('❌ 교육 알림 전송 실패:', error);
      }
    });
  });

  console.log('⏰ 교육 미이수자 알림 스케줄러 시작 (매일 오전 7시)');
}

/**
 * 매일 오전 6시: TBM 작성 독려 알림 전송
 */
export function scheduleTBMReminders() {
  // 매일 오전 6시에 실행
  cron.schedule('0 6 * * 1-5', async () => { // 월-금요일만
    console.log('📧 TBM 작성 독려 알림 전송 시작...');

    try {
      const today = new Date();
      const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());

      // [최적화] 오늘 TBM 작성한 팀 ID를 한 번에 조회
      const todayTBMs = await prisma.dailyReport.findMany({
        where: {
          createdAt: { gte: startOfToday }
        },
        select: { teamId: true }
      });
      const submittedTeamIds = new Set(todayTBMs.map(t => t.teamId));

      // 모든 팀 + 팀장 정보 조회
      const teams = await prisma.team.findMany({
        include: {
          members: {
            where: {
              role: 'TEAM_LEADER',
              email: { not: null }
            }
          }
        }
      });

      // [최적화] 이미 작성한 팀 제외 (N+1 쿼리 제거)
      const teamsWithoutTBM = teams.filter(t => !submittedTeamIds.has(t.id));

      for (const team of teamsWithoutTBM) {
        for (const user of team.members) {
          if (!user.email) continue;

          await sendEmailByType(
            'TBM_REMINDER',
            user.email,
            user.id,
            {
              managerName: user.username,
              teamName: team.name,
              date: today.toLocaleDateString('ko-KR')
            }
          );
        }

        console.log(`✅ ${team.name} - ${team.members.length}명에게 알림 전송`);
      }

      console.log(`📊 TBM 미작성 팀: ${teamsWithoutTBM.length}개 / 전체: ${teams.length}개`);
    } catch (error) {
      console.error('❌ TBM 알림 전송 실패:', error);
    }
  });

  console.log('⏰ TBM 작성 독려 알림 스케줄러 시작 (평일 오전 6시)');
}

/**
 * 매월 4일 오전 9시: 안전점검 알림 전송
 */
export function scheduleSafetyInspectionReminders() {
  // 매월 4일 오전 9시에 실행
  cron.schedule('0 9 4 * *', async () => {
    console.log('📧 안전점검 알림 전송 시작...');

    try {
      const now = new Date();
      const month = `${now.getFullYear()}년 ${now.getMonth() + 1}월`;

      // 모든 팀 리더 및 관리자에게 전송 (SUSPENDED 제외)
      const managers = await prisma.user.findMany({
        where: {
          OR: [
            { role: 'TEAM_LEADER' },
            { role: 'ADMIN' }
          ],
          email: { not: null },
          status: { not: 'SUSPENDED' },
        } as any
      });

      for (const manager of managers) {
        if (!manager.email) continue;

        // Use template from database
        await sendEmailByType(
          'INSPECTION_REMINDER',
          manager.email,
          manager.id,
          {
            managerName: manager.username,
            month
          }
        );
      }

      console.log(`✅ ${managers.length}명에게 안전점검 알림 전송`);
    } catch (error) {
      console.error('❌ 안전점검 알림 전송 실패:', error);
    }
  });

  console.log('⏰ 안전점검 알림 스케줄러 시작 (매월 4일 오전 9시)');
}

export function scheduleApprovalReminders() {
  // 매일 오전 8시 — 결재 요청 후 3일 이상 미승인 시 결재자(임원)에게 독촉
  cron.schedule('0 8 * * *', async () => {
    await runWithDuplicateProtection('approval-reminder', async () => {
      const now = new Date();
      const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);

      console.log(`📧 결재 독촉 체크 (3일 초과 미승인 건)...`);

      try {
        // 3일 이상 PENDING 상태인 결재 요청 조회
        const pendingRequests = await prisma.approvalRequest.findMany({
          where: {
            status: 'PENDING',
            requestedAt: { lte: threeDaysAgo },
          },
          include: {
            approver: { select: { id: true, name: true, username: true, email: true } },
            requester: { select: { id: true, name: true, username: true } },
            // 관계명은 monthlyReport (이전 monthlyApproval은 존재하지 않는 관계라 매 실행 Prisma 오류로 리마인더 미발송)
            monthlyReport: {
              include: { team: { select: { name: true } } }
            },
          },
        });

        if (pendingRequests.length === 0) {
          console.log('📧 3일 초과 미승인 건 없음 — 스킵');
          return;
        }

        // 결재자별로 묶어 1통 — 대기 건이 여러 개면 모두 알림 (이전엔 첫 건만 알리고 나머지 누락)
        const byApprover = new Map<string, typeof pendingRequests>();
        for (const req of pendingRequests) {
          if (!req.approver?.email) continue;
          if (!byApprover.has(req.approver.email)) byApprover.set(req.approver.email, []);
          byApprover.get(req.approver.email)!.push(req);
        }
        let sentCount = 0;

        for (const list of Array.from(byApprover.values())) {
          list.sort((a, b) => new Date(a.requestedAt).getTime() - new Date(b.requestedAt).getTime());
          const req = list[0];  // 가장 오래된 건 기준
          const nameOf = (r: any) => (r.monthlyReport?.teamNameSnapshot || r.monthlyReport?.team?.name) || '알 수 없음';
          const teamName = list.length === 1
            ? nameOf(req)
            : `${nameOf(req)} 외 ${list.length - 1}건 (${list.map(r => `${nameOf(r)} ${r.monthlyReport?.month}월`).join(', ')})`;
          const daysSince = Math.floor((now.getTime() - new Date(req.requestedAt).getTime()) / (24 * 60 * 60 * 1000));

          await sendEmailByType(
            'APPROVAL_REMINDER',
            req.approver.email!,
            req.approver.id,
            {
              // 1건이면 그 결재 상세, 여러 건이면 받은 결재함
              LINK_URL: list.length === 1 ? appLink(`/approval/${req.id}`) : appLink('/approval-history?tab=received'),
              teamName,
              leaderName: req.approver.name || req.approver.username,
              requesterName: req.requester?.name || req.requester?.username || '',
              year: String(req.monthlyReport?.year || now.getFullYear()),
              month: String(req.monthlyReport?.month || now.getMonth() + 1),
              daysSinceDeadline: String(daysSince),
            }
          );
          sentCount++;
        }

        if (sentCount > 0) {
          console.log(`✅ ${sentCount}명 결재자에게 독촉 알림 전송`);
        }
      } catch (error) {
        console.error('❌ 결재 독촉 알림 전송 실패:', error);
      }
    });
  });

  console.log('⏰ 결재 독촉 알림 스케줄러 시작 (매일 오전 8시, PENDING 3일 초과 시 결재자에게)');
}

/**
 * 데이터베이스에서 이메일 스케줄을 로드하고 cron 작업 생성
 * (SimpleEmailConfig 모델 사용)
 */
export async function loadEmailSchedulesFromDB() {
  try {
    console.log('📧 데이터베이스에서 이메일 설정 로드 중...');

    const configs = await prisma.simpleEmailConfig.findMany({
      where: { enabled: true }
    });

    for (const config of configs) {
      try {
        // sendTiming에 따라 cron 표현식 생성
        let cronExpression: string | null = null;

        switch (config.sendTiming) {
          case 'SCHEDULED_TIME':
            // 매일 특정 시간에 실행 (예: "09:00" -> "0 9 * * *")
            if (config.scheduledTime) {
              const [hour, minute] = config.scheduledTime.split(':');
              cronExpression = `${minute} ${hour} * * *`;
            }
            break;
          case 'MONTHLY_DAY':
            // 매월 특정 일에 실행 (예: 4일 오전 9시 -> "0 9 4 * *")
            if (config.monthlyDay) {
              cronExpression = `0 9 ${config.monthlyDay} * *`;
            }
            break;
          case 'AFTER_N_DAYS':
            // "N일 경과" 조건형 알림은 매일 조건을 확인해야 발송됨 (이전엔 등록 안 돼 한 번도 발송되지 않았음)
            //  - TBM: 평일 09:00 매일 확인 (N영업일 미작성 팀)
            //  - 교육: 매주 월요일 09:00 (미이수자에게 주 1회 묶음 발송 — 매일 발송은 과다)
            if (config.emailType === 'TBM_REMINDER') cronExpression = '0 9 * * 1-5';
            else if (config.emailType === 'EDUCATION_REMINDER') cronExpression = '0 9 * * 1';
            break;
          // IMMEDIATE는 이벤트 기반이므로 cron 스케줄 불필요
        }

        if (cronExpression) {
          const task = cron.schedule(cronExpression, async () => {
            console.log(`📧 스케줄 실행: ${config.emailType}`);

            try {
              // 이메일 타입에 따라 실행
              await executeSimpleEmailConfig(config);
            } catch (error) {
              console.error(`❌ 스케줄 실행 실패 (${config.emailType}):`, error);
            }
          });

          activeCronJobs.set(config.id, task);
          console.log(`✅ 스케줄 등록: ${config.emailType} (${cronExpression})`);
        } else {
          console.log(`ℹ️ ${config.emailType}: 이벤트 기반 발송 (cron 스케줄 없음)`);
        }
      } catch (error) {
        console.error(`❌ 스케줄 로드 실패 (${config.emailType}):`, error);
      }
    }

    console.log(`✅ 총 ${configs.length}개의 이메일 설정 로드 완료`);
  } catch (error) {
    console.error('❌ 스케줄 로드 중 오류:', error);
  }
}

/**
 * SimpleEmailConfig에 따라 이메일 전송 실행
 */
async function executeSimpleEmailConfig(config: any) {
  switch (config.emailType) {
    case 'EDUCATION_REMINDER':
      await sendEducationReminders();
      break;
    case 'TBM_REMINDER':
      await sendTBMReminders(config.daysAfter || 3);
      break;
    case 'INSPECTION_REMINDER':
      await sendSafetyInspectionReminders();
      break;
    default:
      console.log(`ℹ️ ${config.emailType}은 스케줄 발송을 지원하지 않습니다.`);
  }
}

/**
 * 스케줄에 따라 이메일 전송 실행
 */
async function executeScheduledEmail(schedule: any) {
  const templateType = schedule.template.type;

  // Template type에 따라 수신자와 변수를 동적으로 결정
  switch (templateType) {
    case 'EDUCATION_REMINDER':
      await sendEducationReminders();
      break;

    case 'TBM_REMINDER':
      await sendTBMReminders();
      break;

    case 'INSPECTION_REMINDER':
      await sendSafetyInspectionReminders();
      break;

    case 'NOTICE_PUBLISHED':
      // 공지사항은 실시간 트리거로만 발송 (스케줄 X)
      console.log('공지사항 알림은 스케줄 발송을 지원하지 않습니다.');
      break;

    default:
      console.log(`알 수 없는 템플릿 타입: ${templateType}`);
  }
}

/**
 * 교육 미이수자 알림 전송
 */
// 독촉 발송 제외 기준 (관리자 요청 2026-12-23)
const TBM_REMINDER_MAX_DAYS = 20;          // 마지막 TBM이 20일 넘게 지난 팀은 TBM 독촉 제외
const EDUCATION_REMINDER_MAX_PENDING = 50; // 미이수 과정이 50개 넘는 사람은 교육 독촉 제외
// 기준과 별개로 TBM 독촉을 보내지 않을 팀 (팀 id) — 관리자 지정
const TBM_REMINDER_EXCLUDED_TEAM_IDS = new Set<number>([
  80, // 아산 CR개발팀 (2026-12-23 관리자 요청)
]);

async function sendEducationReminders() {
  const today = new Date();
  const sevenDaysLater = new Date(today);
  sevenDaysLater.setDate(today.getDate() + 7);

  const activeCourses = await prisma.course.findMany({
    where: { isActive: true },
    select: { id: true, title: true },
  });
  if (activeCourses.length === 0) return;

  // 수신 대상 = "라인별 수강 현황(팀장 기준)"에 나오는 사람만 (TBM 작성 팀장)
  // 같은 기준: 교육 대상·활성 사용자를 팀 이름별로 묶어 팀장 1명 (팀 leaderId → TEAM_LEADER 역할 → 첫 사용자),
  // 팀 없는 사용자·안전환경보건팀 제외. (이전엔 결재자·임원·관리자·협력사까지 발송됨)
  const candidates = await prisma.user.findMany({
    where: {
      email: { not: null },
      status: 'ACTIVE',
      role: { not: 'PENDING' },
      isEducationTarget: true,
      teamId: { not: null },
      team: { isActive: true },
    } as any,
    orderBy: { name: 'asc' },
    select: {
      id: true, name: true, username: true, email: true, role: true,
      team: { select: { name: true, leaderId: true } },
      userProgress: { where: { completed: true }, select: { courseId: true } },
    },
  });
  const teamGroups = new Map<string, typeof candidates>();
  for (const u of candidates) {
    const tn = u.team?.name;
    if (!tn || tn === '안전환경보건팀') continue;
    if (!teamGroups.has(tn)) teamGroups.set(tn, []);
    teamGroups.get(tn)!.push(u);
  }
  const users: typeof candidates = [];
  for (const list of Array.from(teamGroups.values())) {
    const lid = list[0].team?.leaderId;
    const leader = (lid && list.find(u => u.id === lid)) || list.find(u => u.role === 'TEAM_LEADER') || list[0];
    users.push(leader);
  }

  // 사용자당 1통 — 미이수 과정 목록을 묶어서 (과정 수만큼 메일이 가던 문제)
  let sent = 0;
  for (const user of users) {
    if (!user.email) continue;
    const done = new Set(user.userProgress.map(p => p.courseId));
    const pending = activeCourses.filter(c => !done.has(c.id));
    if (pending.length === 0) continue;
    // 미이수 과정이 50개 초과면 사실상 미참여 → 독촉 발송 제외 (관리자 요청 2026-12-23)
    if (pending.length > EDUCATION_REMINDER_MAX_PENDING) continue;
    const courseName = pending.length === 1
      ? pending[0].title
      : `${pending[0].title} 외 ${pending.length - 1}개 과정`;
    const r: any = await sendEmailByType('EDUCATION_REMINDER', user.email, user.id, {
      userName: user.name || user.username,
      courseName,
      dueDate: sevenDaysLater.toLocaleDateString('ko-KR'),
    });
    if (r?.success !== false) sent++;
  }
  console.log(`✅ 교육 미이수 알림: ${sent}명 발송 (대상 ${users.length}명)`);
}

/**
 * TBM 작성 독려 알림 전송
 * - 마지막 TBM 작성일로부터 영업일(주말·공휴일 제외) 3일이 지난 팀에게 알림
 */
async function sendTBMReminders(bizDaysThreshold: number = 3) {
  const today = new Date();

  // 오늘이 영업일이 아니면 스킵
  const dayOfWeek = today.getDay();
  if (dayOfWeek === 0 || dayOfWeek === 6 || await isHoliday(today)) {
    console.log('📧 TBM 알림: 오늘은 주말/공휴일이므로 스킵');
    return;
  }

  // 영업일 3일 전 날짜 계산 (오늘 제외, 과거로 3영업일)
  const d = new Date(today);
  let bizCount = 0;
  while (bizCount < bizDaysThreshold) {
    d.setDate(d.getDate() - 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6 && !(await isHoliday(new Date(d)))) {
      bizCount++;
    }
  }
  const cutoffDate = new Date(d);
  cutoffDate.setHours(23, 59, 59, 999);

  console.log(`📧 TBM 알림: 마지막 작성이 ${cutoffDate.toLocaleDateString('ko-KR')} 이전인 팀 대상`);

  // 각 팀의 가장 최근 TBM과 팀장 정보를 조회
  // 활성 팀만, 안전환경보건팀(TBM 대상 아님) 제외, 활성 팀장만
  const teams = await prisma.team.findMany({
    where: { isActive: true, NOT: { name: { contains: '안전환경보건팀' } } },
    include: {
      leader: { select: { id: true, name: true, username: true, email: true, status: true } },
      members: {
        where: {
          role: 'TEAM_LEADER',
          email: { not: null },
          status: 'ACTIVE',
        } as any
      },
      dailyReports: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { createdAt: true }
      }
    }
  });

  let sentCount = 0;
  for (const team of teams) {
    const lastReport = team.dailyReports[0];

    // 관리자 지정 제외 팀
    if (TBM_REMINDER_EXCLUDED_TEAM_IDS.has(team.id)) continue;
    // TBM 기록이 없는 팀은 발송 제외 (미사용 팀)
    if (!lastReport) continue;
    // 마지막 작성일이 cutoff 이후면 아직 N영업일 안 지남 → 스킵
    if (lastReport.createdAt > cutoffDate) continue;

    const daysOverdue = Math.floor((today.getTime() - lastReport.createdAt.getTime()) / (1000 * 60 * 60 * 24));
    // 장기 미작성(20일 초과) 팀은 사실상 TBM 미운영 팀 → 독촉 발송 제외 (관리자 요청 2026-12-23)
    if (daysOverdue > TBM_REMINDER_MAX_DAYS) continue;

    // 수신자: 팀 leaderId 팀장 + 소속 팀장 역할 사용자 (중복 제거)
    const recipients = new Map<string, any>();
    if (team.leader?.email && team.leader.status === 'ACTIVE') recipients.set(team.leader.id, team.leader);
    for (const m of team.members) if (m.email) recipients.set(m.id, m);

    for (const user of Array.from(recipients.values())) {
      if (!user.email) continue;

      await sendEmailByType(
        'TBM_REMINDER',
        user.email,
        user.id,
        {
          managerName: user.name || user.username,
          teamName: team.name,
          date: today.toLocaleDateString('ko-KR'),
          daysOverdue: String(daysOverdue)
        }
      );
    }

    if (recipients.size > 0) {
      console.log(`  📧 ${team.name} - 마지막 작성: ${lastReport.createdAt.toLocaleDateString('ko-KR')}`);
      sentCount++;
    }
  }

  console.log(`📊 TBM 미작성 알림: ${sentCount}개 팀 / 전체 ${teams.length}개 팀`);
}

/**
 * 안전점검 알림 전송
 */
async function sendSafetyInspectionReminders() {
  const now = new Date();
  const year = now.getFullYear();
  const monthNum = now.getMonth() + 1;
  const month = `${year}년 ${monthNum}월`;

  // 이번 달 점검 미완료 + 점검 대상 장비 보유 활성 팀의 팀장에게만 (이전엔 모든 팀장·관리자에게 일괄 발송)
  const teams = await prisma.team.findMany({
    where: { isActive: true, teamEquipments: { some: {} } },
    select: {
      id: true, name: true,
      leader: { select: { id: true, name: true, username: true, email: true, status: true } },
      safetyInspections: { where: { year, month: monthNum }, select: { isCompleted: true } },
    },
  });

  let sent = 0;
  for (const team of teams) {
    if (team.safetyInspections.some(si => si.isCompleted)) continue;
    const leader = team.leader;
    if (!leader?.email || leader.status !== 'ACTIVE') continue;
    const r: any = await sendEmailByType('INSPECTION_REMINDER', leader.email, leader.id, {
      managerName: leader.name || leader.username,
      month,
    });
    if (r?.success !== false) sent++;
  }

  console.log(`✅ 안전점검 미완료 알림: ${sent}명 발송 (장비 보유 팀 ${teams.length}개)`);
}

/**
 * 특정 스케줄 재로드 (스케줄 수정 시 사용)
 * Note: EmailSchedule 모델이 삭제되어 SimpleEmailConfig 기반으로 변경됨
 */
export async function reloadSchedule(scheduleId: string) {
  // 기존 작업 중지
  const existingTask = activeCronJobs.get(scheduleId);
  if (existingTask) {
    existingTask.stop();
    activeCronJobs.delete(scheduleId);
    console.log(`✅ 스케줄 중지: ${scheduleId}`);
  }
  // SimpleEmailConfig 기반 시스템에서는 cron 표현식이 없으므로 재로드 불필요
  console.log(`ℹ️  스케줄 재로드 요청 (${scheduleId}) - SimpleEmailConfig 사용`);
}

/**
 * 특정 스케줄 중지
 */
export function stopSchedule(scheduleId: string) {
  const task = activeCronJobs.get(scheduleId);
  if (task) {
    task.stop();
    activeCronJobs.delete(scheduleId);
    console.log(`✅ 스케줄 중지: ${scheduleId}`);
  }
}

/**
 * 조건부 이메일 체크 스케줄러 (매 시간마다)
 */
export function scheduleConditionalEmailCheck() {
  // 매 시간마다 실행 (정각에)
  cron.schedule('0 * * * *', async () => {
    await runWithDuplicateProtection('ConditionalEmailCheck', async () => {
      console.log('⏰ 조건부 이메일 체크 시작...');
      await executeAllConditions();
    });
  });

  console.log('⏰ 조건부 이메일 체크 스케줄러 시작 (매 시간 정각)');
}

/**
 * C3. 매월 5일 오전 9시: 지난달 결재 미제출 팀장에게 알림
 * — TBM(DailyReport) 1건 이상 있는데 MonthlyApproval이 없거나 DRAFT 상태인 팀의 팀장에게 메일
 */
export function scheduleApprovalSubmissionReminder() {
  cron.schedule('0 9 5 * *', async () => {
    await runWithDuplicateProtection('ApprovalSubmissionReminder', async () => {
      console.log('📧 지난달 결재 미제출 알림 시작...');
      const now = new Date();
      // 지난달 연·월 계산 (1월에 실행되면 작년 12월)
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const year = prev.getFullYear();
      const month = prev.getMonth() + 1;

      // 지난달 TBM이 있는 팀 조회
      const startOfMonth = new Date(year, month - 1, 1);
      const endOfMonth = new Date(year, month, 1);
      const activeTeams = await prisma.team.findMany({
        where: {
          isActive: true,
          leader: { email: { not: null }, status: { not: 'SUSPENDED' } },
        },
        include: { leader: true },
      });

      let sent = 0;
      for (const team of activeTeams) {
        if (!team.leader?.email) continue;
        const tbmCount = await prisma.dailyReport.count({
          where: { teamId: team.id, reportDate: { gte: startOfMonth, lt: endOfMonth } },
        });
        if (tbmCount === 0) continue;  // TBM 없으면 건너뜀

        const approval = await prisma.monthlyApproval.findUnique({
          where: { teamId_year_month: { teamId: team.id, year, month } },
          include: { approvalRequest: true },
        });
        const needsReminder = !approval
          || !approval.approvalRequest
          || approval.approvalRequest.status === 'DRAFT'
          || approval.approvalRequest.status === 'WITHDRAWN'
          || approval.approvalRequest.status === 'REJECTED';
        if (!needsReminder) continue;

        try {
          await sendEmailByType('APPROVAL_SUBMISSION_REMINDER', team.leader.email, team.leader.id, {
            leaderName: team.leader.name || team.leader.username,
            teamName: team.name,
            year: String(year),
            month: String(month),
            tbmCount: String(tbmCount),
          });
          sent++;
        } catch (err) {
          console.error(`결재 미제출 알림 실패 (${team.name}):`, err);
        }
      }
      console.log(`✅ 결재 미제출 알림 ${sent}건 발송 완료`);
    });
  });
  console.log('⏰ 결재 미제출 알림 스케줄러 시작 (매월 5일 오전 9시)');
}

/**
 * 모든 스케줄러 시작
 */
export async function startAllSchedulers() {
  console.log('='.repeat(60));
  console.log('🚀 이메일 스케줄러 시작');
  console.log('='.repeat(60));

  // 기존 하드코딩 스케줄러 (사용 안 함)
  // scheduleEducationReminders();    // DB에서 비활성화됨
  // scheduleTBMReminders();
  // scheduleSafetyInspectionReminders();  // DB에서 비활성화됨

  // 결재 미제출 알림 (매월 4일부터 매일 8시)
  scheduleApprovalReminders();

  // C3. 매월 5일 오전 9시 — 지난달 결재 안 올린 팀장에게 알림
  scheduleApprovalSubmissionReminder();

  // 데이터베이스 기반 동적 스케줄러
  await loadEmailSchedulesFromDB();

  // 조건부 이메일 스케줄러
  scheduleConditionalEmailCheck();

  console.log('='.repeat(60));
  console.log('✅ 모든 스케줄러가 활성화되었습니다');
  console.log('='.repeat(60));
}
