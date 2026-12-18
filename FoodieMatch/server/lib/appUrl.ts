/**
 * 메일 등 외부로 나가는 링크의 기준 주소.
 * - APP_URL > BASE_URL 순으로 사용하되, localhost 값은 운영 메일에 쓰지 않음
 * - 둘 다 없으면 운영 주소 (Render)
 * 이전엔 BASE_URL 미설정 시 localhost 링크가, 일부 템플릿엔 접속 불가 도메인(safety.soosan.co.kr)이 들어가 있었음
 */
const PROD_APP_URL = 'https://tbm-0nu9.onrender.com';

export function getAppUrl(): string {
  for (const v of [process.env.APP_URL, process.env.BASE_URL]) {
    const s = (v || '').trim().replace(/\/+$/, '');
    if (s && /^https?:\/\//.test(s) && (!/localhost|127\.0\.0\.1/.test(s) || process.env.NODE_ENV !== 'production')) return s;
  }
  return PROD_APP_URL;
}

export const appLink = (path: string) => `${getAppUrl()}${path.startsWith('/') ? path : `/${path}`}`;

/** 메일 종류별 기본 이동 화면 (호출부가 LINK_URL을 안 넘기면 사용) */
export const DEFAULT_EMAIL_LINK_PATH: Record<string, string> = {
  APPROVAL_REQUEST: '/approval-history',
  APPROVAL_REMINDER: '/approval-history',
  APPROVAL_SUBMISSION_REMINDER: '/monthly-report',
  APPROVAL_APPROVED: '/approval-history',
  APPROVAL_REJECTED: '/approval-history',
  APPROVAL_WITHDRAWN: '/approval-history',
  EDU_APPROVAL_REQUEST: '/monthly-report',
  EDU_APPROVAL_APPROVED: '/monthly-report',
  EDU_APPROVAL_REJECTED: '/monthly-report',
  TBM_REMINDER: '/tbm',
  EDUCATION_REMINDER: '/education',
  INSPECTION_REMINDER: '/safety-inspection',
  POTENTIAL_RISK_NEW: '/potential-risks',
  POTENTIAL_RISK_REPLIED: '/potential-risks',
  POTENTIAL_RISK_REMINDER: '/potential-risks',
  RA_POST_IMPROVEMENT_REQUEST: '/risk-assessments',
  RA_POST_IMPROVEMENT_APPROVED: '/risk-assessments',
  RA_POST_IMPROVEMENT_REJECTED: '/risk-assessments',
  FIND_USERNAME: '/login',
  PASSWORD_RESET: '/login',
};

export const EMAIL_LINK_LABEL: Record<string, string> = {
  APPROVAL_REQUEST: '결재하러 가기',
  APPROVAL_REMINDER: '결재하러 가기',
  EDU_APPROVAL_REQUEST: '결재하러 가기',
  APPROVAL_SUBMISSION_REMINDER: '월별 보고서 결재 요청하기',
  TBM_REMINDER: 'TBM 작성하러 가기',
  EDUCATION_REMINDER: '교육 들으러 가기',
  INSPECTION_REMINDER: '안전점검 하러 가기',
  POTENTIAL_RISK_NEW: '잠재위험 확인·회신하기',
  POTENTIAL_RISK_REMINDER: '잠재위험 회신하기',
  POTENTIAL_RISK_REPLIED: '회신 내용 확인하기',
  RA_POST_IMPROVEMENT_REQUEST: '위험성평가 결재하기',
  RA_POST_IMPROVEMENT_APPROVED: '위험성평가 확인하기',
};
