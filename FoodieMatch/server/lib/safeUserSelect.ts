/**
 * User 모델을 include할 때 기본으로 사용해야 하는 안전 select.
 * password · passwordResetTokens 같은 민감 필드를 누락시킨다.
 *
 * `include: { user: true }` 또는 `{ leader: true }` 같은 bare include는
 * bcrypt 비밀번호 해시 전체를 응답에 노출시킨다. 전역에서 이 상수를 쓰도록 통일.
 */
export const SAFE_USER_SELECT = {
  id: true,
  username: true,
  name: true,
  email: true,
  role: true,
  status: true,
  teamId: true,
  site: true,
  sites: true,
  isEducationTarget: true,
  createdAt: true,
} as const;

/** 최소 정보만 (리스트·뱃지 등 서명·요청자 단순 표시용) */
export const MINIMAL_USER_SELECT = {
  id: true,
  username: true,
  name: true,
  role: true,
} as const;
