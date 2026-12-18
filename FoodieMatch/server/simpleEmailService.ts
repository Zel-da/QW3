import nodemailer from 'nodemailer';
import { getAppUrl, appLink, DEFAULT_EMAIL_LINK_PATH, EMAIL_LINK_LABEL } from './lib/appUrl';
import { prisma } from './db'; // 싱글턴 PrismaClient 사용 (별도 인스턴스 생성 금지 - 메모리 절약)

// 사이트별 발신자 이름 매핑
const SITE_SENDER_NAMES: Record<string, string> = {
  'ASAN': '아산 안전보건팀',
  'HWASEONG': '화성 안전보건팀',
  'DEFAULT': '안전보건팀'
};

// 사이트별 발신 이메일 주소
const SITE_FROM_EMAIL: Record<string, string> = {
  'ASAN': 'soosan7143@soosan.co.kr',
  'HWASEONG': 'gy.pyo@soosan.co.kr',
};

/**
 * 사이트에 따른 발신자 이름 반환
 */
export function getSenderNameBySite(site?: string): string {
  if (!site) return SITE_SENDER_NAMES['DEFAULT'];
  const upperSite = site.toUpperCase();
  return SITE_SENDER_NAMES[upperSite] || SITE_SENDER_NAMES['DEFAULT'];
}

/**
 * 발신자 이메일 주소 생성 (사이트별 이름 적용)
 */
export function getSenderAddress(site?: string): string {
  const senderName = getSenderNameBySite(site);
  // 사이트별 발신 이메일이 있으면 사용, 없으면 기본값
  const defaultEmail = process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@soosan.co.kr';
  const upperSite = site?.toUpperCase() || '';
  const senderEmail = SITE_FROM_EMAIL[upperSite] || defaultEmail;
  return `${senderName} <${senderEmail}>`;
}

/**
 * 사이트별 Reply-To 주소 반환 (FROM과 동일한 담당자 이메일)
 */
export function getReplyToAddress(site?: string): string | undefined {
  if (!site) return undefined;
  const upperSite = site.toUpperCase();
  return SITE_FROM_EMAIL[upperSite];
}

/**
 * SMTP 설정을 동적으로 생성 (환경변수 변경 반영)
 */
function getEmailConfig() {
  const smtpPort = parseInt(process.env.SMTP_PORT || '587');
  const smtpPass = process.env.SMTP_PASS || process.env.SMTP_PASSWORD;

  const config: any = {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: smtpPort,
    secure: smtpPort === 465,
    tls: {
      rejectUnauthorized: false,
    },
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 30000
  };

  // 인증 정보가 있을 때만 추가
  if (process.env.SMTP_USER && smtpPass) {
    config.auth = {
      user: process.env.SMTP_USER,
      pass: smtpPass
    };
  }

  return config;
}

/**
 * SMTP Transporter 캐싱 (매번 새로 생성하면 소켓 누수 발생)
 * 환경변수 변경 시 서버 재시작하면 반영됨
 */
let cachedTransporter: nodemailer.Transporter | null = null;

function getTransporter() {
  if (!cachedTransporter) {
    const config = getEmailConfig();
    console.log('Creating SMTP transporter with config:', {
      host: config.host,
      port: config.port,
      secure: config.secure,
      hasAuth: !!config.auth,
      user: config.auth?.user || 'not set'
    });
    cachedTransporter = nodemailer.createTransport({
      ...config,
      pool: true, // 연결 풀 사용 (소켓 재사용)
      maxConnections: 3, // 최대 동시 연결 수
      maxMessages: 100, // 연결당 최대 메시지 수
    });
  }
  return cachedTransporter;
}

/**
 * SMTP 연결 확인
 */
export async function verifyEmailConnection(): Promise<{ success: boolean; error?: string }> {
  try {
    const transporter = getTransporter();
    await transporter.verify();
    console.log('✅ Email service is ready');
    return { success: true };
  } catch (error: any) {
    const errorMsg = error.message || String(error);
    console.error('❌ Email service error:', errorMsg);
    return { success: false, error: errorMsg };
  }
}

/**
 * 템플릿 변수 렌더링 - {{variable}} 형식을 실제 값으로 치환
 */
const escapeHtml = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * 메일 제목·본문 생성 — 링크 기준 주소, 메일 종류별 바로가기 링크(LINK_URL), 버튼 자동 추가.
 * (발송 없이 렌더링만 검증할 수 있도록 분리)
 */
export function buildEmailContent(emailType: string, subjectTpl: string, contentTpl: string, variables: Record<string, any>) {
  const vars: Record<string, any> = { ...variables };
  const appUrl = getAppUrl();
  if (!vars.baseUrl) vars.baseUrl = appUrl;
  if (!vars.APP_URL) vars.APP_URL = appUrl;
  if (!vars.LINK_URL) {
    vars.LINK_URL = vars.APPROVAL_URL || vars.REPORT_URL || appLink(DEFAULT_EMAIL_LINK_PATH[emailType] || '/');
  }
  // 템플릿에 링크 변수가 있는데 값이 비면 기본 링크로 (빈 링크·{{REPORT_URL}} 원문 노출 방지)
  for (const key of ['APPROVAL_URL', 'REPORT_URL', 'LOGIN_URL']) {
    if (!vars[key]) vars[key] = key === 'LOGIN_URL' ? appLink('/login') : vars.LINK_URL;
  }
  const subject = renderTemplate(subjectTpl, vars);
  // 과거 템플릿에 고정된 접속 불가 도메인 → 실제 앱 주소
  let content = contentTpl.replace(/https?:\/\/safety\.soosan\.co\.kr/g, appUrl);
  // 링크 버튼이 없는 템플릿엔 바로가기 버튼 자동 추가 (독촉·알림 메일에서 바로 이동)
  if (!/<a\s[^>]*href=/i.test(content)) {
    const label = EMAIL_LINK_LABEL[emailType] || '안전보건 플랫폼 열기';
    const button = `<p style="margin-top:16px;"><a href="{{LINK_URL}}" style="background-color:#2563eb;color:#ffffff;padding:10px 20px;text-decoration:none;border-radius:5px;display:inline-block;">${label}</a></p>`;
    const idx = content.lastIndexOf('</div>');
    content = idx >= 0 ? content.slice(0, idx) + button + content.slice(idx) : content + button;
  }
  const html = renderTemplate(content, vars, true);
  return { subject, html };
}

export function renderTemplate(template: string, variables: Record<string, any>, html: boolean = false): string {
  let rendered = template;

  // Replace all {{variableName}} with actual values
  // - 본문(html=true)은 HTML 이스케이프: 사용자가 입력한 위험요소·반려사유 등에 태그·링크가 섞여 메일에 그대로 렌더되던 문제
  // - 치환은 함수로 ($& 같은 특수 패턴이 값에 있어도 깨지지 않게), 0은 빈 문자열이 아니라 "0"
  for (const [key, value] of Object.entries(variables)) {
    const regex = new RegExp(`{{${key}}}`, 'g');
    const str = String(value ?? '');
    const out = html ? escapeHtml(str) : str;
    rendered = rendered.replace(regex, () => out);
  }

  return rendered;
}

/**
 * 기본 이메일 발송 함수
 */
export async function sendEmail(options: {
  to: string | string[];
  subject: string;
  html: string;
  from?: string;
  site?: string; // 사이트별 발신자 이름을 위한 파라미터
}) {
  // 글로벌 이메일 발송 토글 확인
  if (process.env.ENABLE_EMAIL === 'false') {
    console.log(`📧 이메일 발송 비활성화 (ENABLE_EMAIL=false) - 수신: ${Array.isArray(options.to) ? options.to.join(', ') : options.to}, 제목: ${options.subject}`);
    return { success: false, error: 'Email disabled (ENABLE_EMAIL=false)' };
  }

  // 개발 환경에서는 이메일 발송 차단
  if (process.env.NODE_ENV === 'development') {
    console.log(`📧 [DEV] 이메일 발송 차단 - 수신: ${Array.isArray(options.to) ? options.to.join(', ') : options.to}, 제목: ${options.subject}`);
    return { success: false, error: 'Email blocked in development environment' };
  }

  try {
    // 사이트가 지정되면 사이트별 발신자 사용, 아니면 기본값 사용
    const fromAddress = options.from || getSenderAddress(options.site);
    const replyTo = getReplyToAddress(options.site);

    const mailOptions: any = {
      from: fromAddress,
      to: Array.isArray(options.to) ? options.to.join(', ') : options.to,
      subject: options.subject,
      html: options.html,
      ...(replyTo && { replyTo }),
    };

    // 캐시된 transporter 사용 (소켓 재사용, 메모리 절약)
    const transporter = getTransporter();
    const info = await transporter.sendMail(mailOptions);
    console.log('✅ Email sent:', info.messageId, 'to:', mailOptions.to);

    return { success: true, messageId: info.messageId };
  } catch (error: any) {
    console.error('❌ Email send error:', error.message || error);
    return { success: false, error };
  }
}

/**
 * 데이터베이스에서 이메일 설정 조회 및 발송
 * @param emailType - 이메일 타입 (EXEC_SIGNATURE_REQUEST, TBM_REMINDER 등)
 * @param recipientEmail - 수신자 이메일
 * @param recipientId - 수신자 ID
 * @param variables - 템플릿 변수
 * @param site - 사이트 코드 (ASAN, HWASEONG) - 발신자 이름 결정용
 */
export async function sendEmailByType(
  emailType: string,
  recipientEmail: string,
  recipientId: string,
  variables: Record<string, any>,
  site?: string
) {
  try {
    // 이메일 설정 조회
    const config = await prisma.simpleEmailConfig.findUnique({
      where: {
        emailType: emailType
      }
    });

    if (!config) {
      console.error(`Email config not found for type: ${emailType}`);
      return { success: false, error: 'Email config not found' };
    }

    // 인증 관련 이메일(비밀번호 재설정, 아이디 찾기)은 enabled 플래그와 무관하게 항상 발송
    const alwaysSendTypes = ['PASSWORD_RESET_LINK', 'FIND_USERNAME', 'PASSWORD_RESET'];
    if (!config.enabled && !alwaysSendTypes.includes(emailType)) {
      console.log(`Email type ${emailType} is disabled, skipping send`);
      return { success: false, error: 'Email type is disabled' };
    }

    // 제목·본문 생성 (링크 기본값·바로가기 버튼 포함)
    const { subject, html } = buildEmailContent(emailType, config.subject, config.content, variables);

    // 이메일 발송 (사이트별 발신자 이름 적용)
    const result = await sendEmail({
      to: recipientEmail,
      subject,
      html,
      site: site // 사이트 코드 전달
    });

    // 발송 로그 저장
    await prisma.emailLog.create({
      data: {
        emailType: emailType,
        recipientId: recipientId,
        recipientEmail: recipientEmail,
        subject: subject,
        status: result.success ? 'sent' : 'failed',
        errorMessage: result.success ? null : String(result.error)
      }
    });

    return result;
  } catch (error) {
    console.error('Error in sendEmailByType:', error);

    // 실패 로그 저장
    try {
      await prisma.emailLog.create({
        data: {
          emailType: emailType,
          recipientId: recipientId,
          recipientEmail: recipientEmail,
          subject: 'Email send failed',
          status: 'failed',
          errorMessage: String(error)
        }
      });
    } catch (logError) {
      console.error('Failed to log email error:', logError);
    }

    return { success: false, error };
  }
}

/**
 * 임원 서명 요청 이메일 발송
 */
export async function sendExecSignatureRequest(
  executiveEmail: string,
  executiveId: string,
  variables: {
    MONTH: string;
    REPORT_NAME: string;
    TEAM_NAME: string;
    CREATED_DATE: string;
    REPORT_URL: string;
  },
  site?: string
) {
  return sendEmailByType('EXEC_SIGNATURE_REQUEST', executiveEmail, executiveId, variables, site);
}

/**
 * 임원 서명 완료 이메일 발송
 */
export async function sendExecSignatureComplete(
  recipientEmail: string,
  recipientId: string,
  variables: {
    MONTH: string;
    REPORT_NAME: string;
    SIGNER_NAME: string;
    SIGNER_ROLE: string;
    SIGNED_DATE: string;
    REPORT_URL: string;
  },
  site?: string
) {
  return sendEmailByType('EXEC_SIGNATURE_COMPLETE', recipientEmail, recipientId, variables, site);
}

/**
 * TBM 미작성 알림 발송
 */
export async function sendTBMReminder(
  userEmail: string,
  userId: string,
  variables: {
    USER_NAME: string;
    DATE: string;
    TEAM_NAME: string;
    DAYS_OVERDUE: number;
    TBM_URL: string;
  },
  site?: string
) {
  return sendEmailByType('TBM_REMINDER', userEmail, userId, variables, site);
}

/**
 * 안전교육 미수강 알림 발송
 */
export async function sendEducationReminder(
  userEmail: string,
  userId: string,
  variables: {
    USER_NAME: string;
    COURSE_NAME: string;
    DUE_DATE: string;
    PROGRESS: number;
    COURSE_URL: string;
  },
  site?: string
) {
  return sendEmailByType('EDUCATION_REMINDER', userEmail, userId, variables, site);
}

/**
 * 안전점검 미작성 알림 발송
 */
export async function sendInspectionReminder(
  userEmail: string,
  userId: string,
  variables: {
    USER_NAME: string;
    MONTH: string;
    TEAM_NAME: string;
    INSPECTION_URL: string;
  },
  site?: string
) {
  return sendEmailByType('INSPECTION_REMINDER', userEmail, userId, variables, site);
}

/**
 * 이메일 발송 통계 조회
 */
export async function getEmailStats(startDate?: Date, endDate?: Date) {
  const where: any = {};

  if (startDate || endDate) {
    where.sentAt = {};
    if (startDate) where.sentAt.gte = startDate;
    if (endDate) where.sentAt.lte = endDate;
  }

  const total = await prisma.emailLog.count({ where });
  const sent = await prisma.emailLog.count({ where: { ...where, status: 'sent' } });
  const failed = await prisma.emailLog.count({ where: { ...where, status: 'failed' } });

  const byType = await prisma.emailLog.groupBy({
    by: ['emailType'],
    where,
    _count: true
  });

  return {
    total,
    sent,
    failed,
    successRate: total > 0 ? Math.round((sent / total) * 100) : 0,
    byType: byType.map(item => ({
      emailType: item.emailType,
      count: item._count
    }))
  };
}

/**
 * 누락된 이메일 설정을 자동 생성 (프로덕션 DB 호환)
 * 서버 시작 시 한 번 실행하여 새로 추가된 이메일 타입이 DB에 없으면 자동 생성
 */
export async function ensureEmailConfigs() {
  const requiredConfigs: Array<{ emailType: string; subject: string; content: string; sendTiming: string; daysAfter?: number | null; monthlyDay?: number | null }> = [
    {
      emailType: 'PASSWORD_RESET',
      subject: '비밀번호가 재설정되었습니다',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #3b82f6;">비밀번호 재설정 안내</h2>
  <p>{{USER_NAME}}님의 비밀번호가 관리자에 의해 재설정되었습니다.</p>
  <p><strong>임시 비밀번호:</strong> {{TEMP_PASSWORD}}</p>
  <p>로그인 후 반드시 비밀번호를 변경해주세요.</p>
  <p><a href="{{LOGIN_URL}}" style="background-color: #3b82f6; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">로그인하기</a></p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'PASSWORD_RESET_LINK',
      subject: '비밀번호 재설정 요청',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #3b82f6;">비밀번호 재설정</h2>
  <p>{{USER_NAME}}님, 비밀번호 재설정 요청이 접수되었습니다.</p>
  <p>아래 링크를 클릭하여 새 비밀번호를 설정해주세요.</p>
  <p><a href="{{RESET_URL}}" style="background-color: #3b82f6; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">비밀번호 재설정</a></p>
  <p style="color: #666; font-size: 14px;">이 링크는 1시간 동안만 유효합니다.</p>
  <p style="color: #666; font-size: 14px;">본인이 요청하지 않았다면 이 이메일을 무시해주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'FIND_USERNAME',
      subject: '아이디 찾기 결과',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #3b82f6;">아이디 찾기 결과</h2>
  <p>{{USER_NAME}}님의 아이디는 <strong>{{USERNAME}}</strong>입니다.</p>
  <p><a href="{{LOGIN_URL}}" style="background-color: #3b82f6; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">로그인하기</a></p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'APPROVAL_REQUEST',
      subject: '[결재요청] {{TEAM_NAME}} {{YEAR}}년 {{MONTH}}월 TBM 보고서 결재',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #2563eb;">월별보고서 결재 요청</h2>
  <p>{{APPROVER_NAME}}님, 안녕하세요.</p>
  <p>{{TEAM_NAME}}의 {{YEAR}}년 {{MONTH}}월 TBM 보고서 결재가 요청되었습니다.</p>
  <p><strong>요청자:</strong> {{REQUESTER_NAME}}</p>
  <p><strong>팀명:</strong> {{TEAM_NAME}}</p>
  <p><strong>보고 기간:</strong> {{YEAR}}년 {{MONTH}}월</p>
  <p>아래 버튼을 클릭하여 보고서를 확인하고 서명해주세요.</p>
  <p><a href="{{APPROVAL_URL}}" style="background-color: #2563eb; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">결재하러 가기</a></p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'APPROVAL_APPROVED',
      subject: '[결재승인] {{TEAM_NAME}} {{YEAR}}년 {{MONTH}}월 TBM 보고서 승인 완료',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #16a34a;">결재 승인 완료</h2>
  <p>{{REQUESTER_NAME}}님, 안녕하세요.</p>
  <p>요청하신 {{TEAM_NAME}}의 {{YEAR}}년 {{MONTH}}월 TBM 보고서가 승인되었습니다.</p>
  <p><strong>결재자:</strong> {{APPROVER_NAME}}</p>
  <p><strong>팀명:</strong> {{TEAM_NAME}}</p>
  <p><strong>보고 기간:</strong> {{YEAR}}년 {{MONTH}}월</p>
  <p><strong>승인 일시:</strong> {{APPROVED_AT}}</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'APPROVAL_REJECTED',
      subject: '[결재반려] {{TEAM_NAME}} {{YEAR}}년 {{MONTH}}월 TBM 보고서 반려',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">결재 반려</h2>
  <p>{{REQUESTER_NAME}}님, 안녕하세요.</p>
  <p>요청하신 {{TEAM_NAME}}의 {{YEAR}}년 {{MONTH}}월 TBM 보고서가 반려되었습니다.</p>
  <p><strong>결재자:</strong> {{APPROVER_NAME}}</p>
  <p><strong>팀명:</strong> {{TEAM_NAME}}</p>
  <p><strong>보고 기간:</strong> {{YEAR}}년 {{MONTH}}월</p>
  <p style="background-color: #fef2f2; border-left: 4px solid #dc2626; padding: 12px; margin: 12px 0;"><strong>반려 사유:</strong> {{REJECTION_REASON}}</p>
  <p>보고서를 수정한 후 다시 결재 요청해주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'EDU_APPROVAL_REQUEST',
      subject: '[월간결재요청] {{SITE}} {{YEAR}}년 {{MONTH}}월 월간 결재',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #2563eb;">월간 결재 요청</h2>
  <p>{{APPROVER_NAME}}님, 안녕하세요.</p>
  <p>{{SITE}} {{YEAR}}년 {{MONTH}}월 월간 결재가 요청되었습니다.</p>
  <p><strong>요청자:</strong> {{REQUESTER_NAME}}</p>
  <p><strong>현장:</strong> {{SITE}}</p>
  <p><strong>보고 기간:</strong> {{YEAR}}년 {{MONTH}}월</p>
  <p>아래 버튼을 클릭하여 확인하고 서명해주세요.</p>
  <p><a href="{{APPROVAL_URL}}" style="background-color: #2563eb; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">결재하러 가기</a></p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'EDU_APPROVAL_APPROVED',
      subject: '[월간결재승인] {{SITE}} {{YEAR}}년 {{MONTH}}월 월간 결재 승인 완료',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #16a34a;">월간 결재 승인 완료</h2>
  <p>{{REQUESTER_NAME}}님, 안녕하세요.</p>
  <p>요청하신 {{SITE}} {{YEAR}}년 {{MONTH}}월 월간 결재가 승인되었습니다.</p>
  <p><strong>결재자:</strong> {{APPROVER_NAME}}</p>
  <p><strong>현장:</strong> {{SITE}}</p>
  <p><strong>보고 기간:</strong> {{YEAR}}년 {{MONTH}}월</p>
  <p><strong>승인 일시:</strong> {{APPROVED_AT}}</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'EDU_APPROVAL_REJECTED',
      subject: '[월간결재반려] {{SITE}} {{YEAR}}년 {{MONTH}}월 월간 결재 반려',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">월간 결재 반려</h2>
  <p>{{REQUESTER_NAME}}님, 안녕하세요.</p>
  <p>요청하신 {{SITE}} {{YEAR}}년 {{MONTH}}월 월간 결재가 반려되었습니다.</p>
  <p><strong>결재자:</strong> {{APPROVER_NAME}}</p>
  <p><strong>현장:</strong> {{SITE}}</p>
  <p><strong>보고 기간:</strong> {{YEAR}}년 {{MONTH}}월</p>
  <p style="background-color: #fef2f2; border-left: 4px solid #dc2626; padding: 12px; margin: 12px 0;"><strong>반려 사유:</strong> {{REJECTION_REASON}}</p>
  <p>수정한 후 다시 결재 요청해주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    // ── 이하 10종은 호출부 코드가 이미 있지만 템플릿이 DB에 없어 조용히 실패하던 것들. ──
    // 변수명은 호출부가 실제로 넘기는 키와 글자 그대로 일치해야 치환됨 (대소문자 구분).
    {
      emailType: 'APPROVAL_SUBMISSION_REMINDER',
      subject: '[결재 미제출] {{teamName}} {{year}}년 {{month}}월 TBM 결재를 올려주세요 ({{tbmCount}}건 작성됨)',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">월별 TBM 결재 요청 안내</h2>
  <p>{{leaderName}}님, 안녕하세요.</p>
  <p>{{teamName}}의 <strong>{{year}}년 {{month}}월 TBM {{tbmCount}}건</strong>이 작성되었으나, 결재가 아직 올라가지 않았습니다.</p>
  <p>안전보건플랫폼 → 월별 보고서에서 결재 요청을 올려주세요.</p>
  <p style="color: #666; font-size: 14px;">결재가 누락되면 노동부 자료 제출 시 지장이 생길 수 있습니다.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'APPROVAL_WITHDRAWN',
      subject: '[결재회수] {{TEAM_NAME}} {{YEAR}}년 {{MONTH}}월 TBM 보고서 결재 요청이 회수되었습니다',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #f59e0b;">결재 요청 회수</h2>
  <p>{{APPROVER_NAME}}님, 안녕하세요.</p>
  <p>{{REQUESTER_NAME}}님이 {{TEAM_NAME}} {{YEAR}}년 {{MONTH}}월 TBM 보고서 결재 요청을 회수하셨습니다.</p>
  <p>해당 결재 건은 '작성 중' 상태로 되돌아갔으며, 재작성 후 다시 요청이 올라올 수 있습니다.</p>
  <p style="color: #666; font-size: 14px;">별도의 조치는 필요하지 않습니다.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'APPROVAL_REMINDER',
      subject: '[결재독촉] {{teamName}} {{year}}년 {{month}}월 TBM 결재 대기 중 ({{daysSinceDeadline}}일 경과)',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">결재 처리 요청</h2>
  <p>{{leaderName}}님, 안녕하세요.</p>
  <p>{{requesterName}}님이 요청하신 <strong>{{teamName}} {{year}}년 {{month}}월 TBM 보고서</strong> 결재가 {{daysSinceDeadline}}일 째 대기 중입니다.</p>
  <p>안전보건플랫폼에서 보고서를 확인하고 결재를 완료해 주세요.</p>
  <p style="color: #666; font-size: 14px;">결재가 지연되면 현장 업무에 지장이 생길 수 있습니다.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'POTENTIAL_RISK_NEW',
      subject: '[잠재위험 신규 등록] {{TEAM_NAME}} — {{LOCATION}}',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">담당 부서 잠재위험 알림</h2>
  <p>안전팀에서 아래와 같이 잠재위험을 등록했습니다. 확인 후 개선 조치를 회신해 주세요.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 12px 0;">
    <tr><td style="padding: 6px; background: #f9fafb; width: 120px;"><strong>담당 부서</strong></td><td style="padding: 6px;">{{TEAM_NAME}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>발견 장소</strong></td><td style="padding: 6px;">{{LOCATION}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>발견 일자</strong></td><td style="padding: 6px;">{{DATE}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>등록자</strong></td><td style="padding: 6px;">{{CREATOR}}</td></tr>
  </table>
  <p style="background-color: #fef2f2; border-left: 4px solid #dc2626; padding: 12px; margin: 12px 0;"><strong>위험 내용:</strong><br>{{RISK}}</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'POTENTIAL_RISK_REPLIED',
      subject: '[잠재위험 회신] {{TEAM_NAME}} — {{LOCATION}} ({{STATUS}})',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #16a34a;">잠재위험 회신 접수</h2>
  <p>{{REPLIER}}님이 잠재위험에 대한 회신을 완료했습니다.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 12px 0;">
    <tr><td style="padding: 6px; background: #f9fafb; width: 120px;"><strong>담당 부서</strong></td><td style="padding: 6px;">{{TEAM_NAME}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>발견 장소</strong></td><td style="padding: 6px;">{{LOCATION}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>현재 상태</strong></td><td style="padding: 6px;"><strong>{{STATUS}}</strong></td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>회신자</strong></td><td style="padding: 6px;">{{REPLIER}}</td></tr>
  </table>
  <p>안전보건플랫폼에서 회신 내용을 확인해 주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'POTENTIAL_RISK_REMINDER',
      subject: '[잠재위험 미회신 독촉] {{TEAM_NAME}} — {{LOCATION}} ({{STATUS}})',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">잠재위험 회신 요청</h2>
  <p>아래 잠재위험이 아직 {{STATUS}} 상태입니다. 개선 조치를 입력하고 회신해 주세요.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 12px 0;">
    <tr><td style="padding: 6px; background: #f9fafb; width: 120px;"><strong>담당 부서</strong></td><td style="padding: 6px;">{{TEAM_NAME}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>발견 장소</strong></td><td style="padding: 6px;">{{LOCATION}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>발견 일자</strong></td><td style="padding: 6px;">{{DATE}}</td></tr>
  </table>
  <p style="background-color: #fef2f2; border-left: 4px solid #dc2626; padding: 12px; margin: 12px 0;"><strong>위험 내용:</strong><br>{{RISK}}</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'TBM_REMINDER',
      subject: '[TBM 미작성 알림] {{teamName}} — {{daysOverdue}}일 미작성',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #f59e0b;">TBM 작성 요청</h2>
  <p>{{managerName}}님, 안녕하세요.</p>
  <p>{{teamName}}의 TBM이 <strong>{{daysOverdue}}일</strong> 미작성 상태입니다. ({{date}} 기준)</p>
  <p>영업일 기준 TBM은 매일 작성되어야 합니다. 안전보건플랫폼에서 오늘 TBM을 작성해 주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'EDUCATION_REMINDER',
      subject: '[안전교육 미이수] {{courseName}}',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #f59e0b;">안전교육 이수 요청</h2>
  <p>{{userName}}님, 안녕하세요.</p>
  <p>아직 이수하지 않으신 안전교육이 있습니다.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 12px 0;">
    <tr><td style="padding: 6px; background: #f9fafb; width: 120px;"><strong>과정명</strong></td><td style="padding: 6px;">{{courseName}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>권장 이수일</strong></td><td style="padding: 6px;">{{dueDate}}</td></tr>
  </table>
  <p>안전보건플랫폼에 접속하여 교육을 완료해 주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'INSPECTION_REMINDER',
      subject: '[안전점검 알림] {{month}} 점검 실시 안내',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #2563eb;">월간 안전점검 실시 알림</h2>
  <p>{{managerName}}님, 안녕하세요.</p>
  <p>{{month}} 안전점검 실시일입니다. 담당 팀의 월간 안전점검을 진행하고, 사진과 점검 결과를 안전보건플랫폼에 업로드해 주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'EXEC_SIGNATURE_REQUEST',
      subject: '[임원서명 요청] {{REPORT_NAME}} ({{MONTH}}월)',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #2563eb;">임원 서명 요청</h2>
  <p>{{TEAM_NAME}}의 {{MONTH}}월 {{REPORT_NAME}}에 대한 임원 서명이 요청되었습니다.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 12px 0;">
    <tr><td style="padding: 6px; background: #f9fafb; width: 120px;"><strong>보고서</strong></td><td style="padding: 6px;">{{REPORT_NAME}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>팀명</strong></td><td style="padding: 6px;">{{TEAM_NAME}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>보고 월</strong></td><td style="padding: 6px;">{{MONTH}}월</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>생성일</strong></td><td style="padding: 6px;">{{CREATED_DATE}}</td></tr>
  </table>
  <p><a href="{{REPORT_URL}}" style="background-color: #2563eb; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">보고서 확인 및 서명</a></p>
  <p style="color: #999; font-size: 12px;">※ 이 템플릿은 호출 경로가 아직 연결되지 않았습니다. 트리거 코드 추가 시 자동 발송됩니다.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'EXEC_SIGNATURE_COMPLETE',
      subject: '[임원서명 완료] {{REPORT_NAME}} ({{MONTH}}월)',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #16a34a;">임원 서명 완료</h2>
  <p>{{SIGNER_NAME}} {{SIGNER_ROLE}}님이 {{REPORT_NAME}}에 서명을 완료하셨습니다.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 12px 0;">
    <tr><td style="padding: 6px; background: #f9fafb; width: 120px;"><strong>보고서</strong></td><td style="padding: 6px;">{{REPORT_NAME}}</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>보고 월</strong></td><td style="padding: 6px;">{{MONTH}}월</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>서명자</strong></td><td style="padding: 6px;">{{SIGNER_NAME}} ({{SIGNER_ROLE}})</td></tr>
    <tr><td style="padding: 6px; background: #f9fafb;"><strong>서명 일시</strong></td><td style="padding: 6px;">{{SIGNED_DATE}}</td></tr>
  </table>
  <p><a href="{{REPORT_URL}}" style="background-color: #16a34a; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">최종 보고서 보기</a></p>
  <p style="color: #999; font-size: 12px;">※ 이 템플릿은 호출 경로가 아직 연결되지 않았습니다. 트리거 코드 추가 시 자동 발송됩니다.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'RA_POST_IMPROVEMENT_REQUEST',
      subject: '[위험성평가] {{TEAM_NAME}} 개선 후 재결재 요청',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #2563eb;">위험성평가 개선 후 재결재 요청</h2>
  <p>{{APPROVER_NAME}}님, {{REQUESTER_NAME}}님이 {{TEAM_NAME}} ({{SITE}}) 위험성평가의 개선 완료 후 재결재를 요청했습니다.</p>
  <p>안전관리 플랫폼 → 위험성평가에서 해당 평가를 열어 개선 결과를 확인하고 서명해 주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'RA_POST_IMPROVEMENT_REJECTED',
      subject: '[위험성평가] 개선 후 재결재 반려',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #dc2626;">개선 후 재결재 반려</h2>
  <p>{{AUTHOR_NAME}}님, 요청하신 위험성평가({{SITE}}) 개선 후 재결재를 {{APPROVER_NAME}}님이 반려했습니다.</p>
  <p style="background-color: #fef2f2; border-left: 4px solid #dc2626; padding: 12px;"><strong>반려 사유:</strong> {{REASON}}</p>
  <p>개선 내용을 보완한 뒤 다시 재결재를 요청해 주세요.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
    {
      emailType: 'RA_POST_IMPROVEMENT_APPROVED',
      subject: '[위험성평가] 개선 후 재결재 승인 완료',
      content: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #16a34a;">개선 후 재결재 승인 완료</h2>
  <p>{{AUTHOR_NAME}}님, 요청하신 위험성평가({{SITE}}) 개선 후 재결재를 {{APPROVER_NAME}}님이 승인했습니다.</p>
</div>`,
      sendTiming: 'IMMEDIATE',
    },
  ];

  let created = 0;
  for (const config of requiredConfigs) {
    const existing = await prisma.simpleEmailConfig.findUnique({
      where: { emailType: config.emailType }
    });
    if (!existing) {
      await prisma.simpleEmailConfig.create({
        data: {
          emailType: config.emailType,
          subject: config.subject,
          content: config.content,
          enabled: true,
          sendTiming: config.sendTiming,
          daysAfter: config.daysAfter || null,
          scheduledTime: null,
          monthlyDay: config.monthlyDay || null,
        }
      });
      created++;
      console.log(`📧 이메일 설정 자동 생성: ${config.emailType}`);
    }
  }
  if (created > 0) {
    console.log(`📧 ${created}개의 누락된 이메일 설정이 자동 생성되었습니다.`);
  }
}
