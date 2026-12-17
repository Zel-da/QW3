export interface FAQItem {
  id: string;
  keywords: string[];
  question: string;
  answer: string;
  navigateTo?: string;
  category: 'tbm' | 'education' | 'inspection' | 'admin' | 'general' | 'approval' | 'regulation';
  roles?: ('ADMIN' | 'SAFETY_TEAM' | 'TEAM_LEADER' | 'EXECUTIVE_LEADER' | 'EXECUTIVE' | 'APPROVER' | 'PENDING')[];
}

export const faqData: FAQItem[] = [
  // TBM 관련
  {
    id: 'tbm-1',
    keywords: ['tbm', '작성', '일일점검', '어떻게'],
    question: 'TBM은 어떻게 작성하나요?',
    answer: 'TBM 메뉴에서 오늘 날짜를 선택하고, 체크리스트 항목을 점검한 후 팀원 서명을 받으면 됩니다.',
    navigateTo: '/tbm',
    category: 'tbm',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },
  {
    id: 'tbm-2',
    keywords: ['tbm', '서명', '팀원'],
    question: 'TBM 서명은 어떻게 하나요?',
    answer: '팀원 목록에서 서명할 팀원을 선택하고, 터치 또는 마우스로 서명란에 서명하면 됩니다.',
    navigateTo: '/tbm',
    category: 'tbm',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },
  {
    id: 'tbm-3',
    keywords: ['tbm', '작성률', '확인', '통계'],
    question: 'TBM 작성률은 어디서 확인하나요?',
    answer: '월별 보고서 페이지에서 팀별/월별 TBM 작성률을 확인할 수 있습니다.',
    navigateTo: '/monthly-report',
    category: 'tbm',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },
  {
    id: 'tbm-4',
    keywords: ['tbm', '수정', '이전'],
    question: '이전에 작성한 TBM을 수정할 수 있나요?',
    answer: '당일 작성한 TBM만 수정 가능합니다. 이전 날짜의 TBM은 기록 보존을 위해 수정이 제한됩니다.',
    category: 'tbm',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },

  // 교육 관련
  {
    id: 'edu-1',
    keywords: ['교육', '안전교육', '수강', '어디서'],
    question: '안전교육은 어디서 수강하나요?',
    answer: '교육 메뉴에서 필수 안전교육 과정을 선택하여 수강할 수 있습니다. 영상 시청 후 평가를 통과하면 수료됩니다.',
    navigateTo: '/courses',
    category: 'education',
  },
  {
    id: 'edu-2',
    keywords: ['교육', '진행률', '확인', '어디까지'],
    question: '교육 진행률은 어디서 확인하나요?',
    answer: '교육 메뉴에서 각 과정별 진행률을 확인할 수 있습니다. 진행 중인 교육은 이어서 수강할 수 있습니다.',
    navigateTo: '/courses',
    category: 'education',
  },
  {
    id: 'edu-3',
    keywords: ['수료증', '발급', '인쇄', '출력'],
    question: '수료증은 어디서 발급받나요?',
    answer: '교육 수료 후 "내 수료증" 페이지에서 수료증을 확인하고 PDF로 다운로드할 수 있습니다.',
    navigateTo: '/my-certificates',
    category: 'education',
  },
  {
    id: 'edu-4',
    keywords: ['평가', '시험', '문제', '통과'],
    question: '교육 평가는 어떻게 진행되나요?',
    answer: '영상 시청 완료 후 객관식 평가가 진행됩니다. 80% 이상 정답 시 합격이며, 불합격 시 재응시할 수 있습니다.',
    category: 'education',
  },
  {
    id: 'edu-5',
    keywords: ['교육', '기한', '마감', '언제까지'],
    question: '안전교육 이수 기한은 언제까지인가요?',
    answer: '각 교육 과정별로 이수 기한이 다를 수 있습니다. 교육 상세 페이지에서 마감일을 확인해주세요.',
    navigateTo: '/courses',
    category: 'education',
  },

  // 점검 관련
  {
    id: 'insp-1',
    keywords: ['안전점검', '점검', '장비', '어떻게'],
    question: '안전점검은 어떻게 하나요?',
    answer: '안전점검 메뉴에서 점검할 장비를 선택하고, 각 항목별로 상태를 체크한 후 사진을 첨부하면 됩니다.',
    navigateTo: '/safety-inspection',
    category: 'inspection',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },
  {
    id: 'insp-2',
    keywords: ['점검', '일정', '날짜', '언제'],
    question: '점검 일정은 어디서 확인하나요?',
    answer: '점검 일정 페이지에서 현장별 월간 점검 일정을 확인할 수 있습니다.',
    navigateTo: '/inspection-schedule',
    category: 'inspection',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },
  {
    id: 'insp-3',
    keywords: ['점검', '사진', '첨부', '업로드'],
    question: '점검 사진은 어떻게 첨부하나요?',
    answer: '각 점검 항목에서 카메라 아이콘을 클릭하여 사진을 촬영하거나, 갤러리에서 선택할 수 있습니다.',
    navigateTo: '/safety-inspection',
    category: 'inspection',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },

  // 결재 관련
  {
    id: 'appr-1',
    keywords: ['결재', '승인', '요청', '어떻게'],
    question: '결재 요청은 어떻게 하나요?',
    answer: '월별 보고서 작성 후 "결재 요청" 버튼을 클릭하면 지정된 결재자에게 승인 요청이 전송됩니다.',
    navigateTo: '/monthly-report',
    category: 'approval',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },
  {
    id: 'appr-2',
    keywords: ['결재', '현황', '상태', '확인'],
    question: '결재 현황은 어디서 확인하나요?',
    answer: '결재 이력 페이지에서 요청한 결재의 승인/반려 상태를 확인할 수 있습니다.',
    navigateTo: '/approval-history',
    category: 'approval',
  },
  {
    id: 'appr-3',
    keywords: ['결재', '반려', '재요청'],
    question: '결재가 반려되면 어떻게 하나요?',
    answer: '반려 사유를 확인하고 보고서를 수정한 후 다시 결재를 요청할 수 있습니다.',
    navigateTo: '/monthly-report',
    category: 'approval',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },

  // 관리자 관련
  {
    id: 'admin-1',
    keywords: ['사용자', '승인', '가입', '회원'],
    question: '신규 사용자는 어떻게 승인하나요?',
    answer: '사용자 관리 페이지에서 PENDING 상태의 사용자를 선택하고 역할과 팀을 지정하여 승인할 수 있습니다.',
    navigateTo: '/admin',
    category: 'admin',
    roles: ['ADMIN'],
  },
  {
    id: 'admin-2',
    keywords: ['교육', '등록', '추가', '새로운'],
    question: '새 교육 과정은 어떻게 등록하나요?',
    answer: '교육 관리 페이지에서 "새 교육 추가" 버튼을 클릭하여 교육 정보, 영상, 평가 문제를 등록할 수 있습니다.',
    navigateTo: '/education-management',
    category: 'admin',
    roles: ['ADMIN'],
  },
  {
    id: 'admin-3',
    keywords: ['체크리스트', '항목', '수정', '편집'],
    question: '체크리스트 항목은 어떻게 수정하나요?',
    answer: '체크리스트 편집 페이지에서 팀별 TBM 체크리스트 항목을 추가, 수정, 삭제할 수 있습니다.',
    navigateTo: '/checklist-editor',
    category: 'admin',
    roles: ['ADMIN'],
  },
  {
    id: 'admin-4',
    keywords: ['교육', '현황', '이수', '모니터링'],
    question: '직원들의 교육 이수 현황은 어디서 확인하나요?',
    answer: '교육 현황 페이지에서 팀별, 개인별 교육 이수 현황을 모니터링할 수 있습니다.',
    navigateTo: '/education-monitoring',
    category: 'admin',
    roles: ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE'],
  },

  // 일반
  {
    id: 'gen-1',
    keywords: ['비밀번호', '변경', '수정'],
    question: '비밀번호는 어떻게 변경하나요?',
    answer: '"내 정보" 페이지에서 새 비밀번호를 설정할 수 있습니다.\n\n📋 비밀번호 규칙:\n• 8자 이상\n• 영문자 포함\n• 숫자 포함\n• 특수문자 포함 (!@#$%^&* 등)',
    navigateTo: '/profile',
    category: 'general',
  },
  {
    id: 'gen-1b',
    keywords: ['아이디', '회원가입', '가입', '규칙'],
    question: '아이디 규칙은 무엇인가요?',
    answer: '회원가입 시 아이디 규칙입니다:\n\n📋 아이디 규칙:\n• 3~20자\n• 영문자, 숫자 사용 가능\n• 언더스코어(_), 점(.) 사용 가능\n• 한글, 공백, 특수문자 불가',
    category: 'general',
  },
  {
    id: 'gen-2',
    keywords: ['로그아웃', '종료', '나가기'],
    question: '로그아웃은 어떻게 하나요?',
    answer: '화면 우측 상단의 메뉴를 열고 "로그아웃" 버튼을 클릭하세요.',
    category: 'general',
  },
  {
    id: 'gen-3',
    keywords: ['공지사항', '공지', '알림'],
    question: '공지사항은 어디서 확인하나요?',
    answer: '공지사항 메뉴에서 회사 공지를 확인할 수 있습니다. 중요 공지는 홈 화면에도 표시됩니다.',
    navigateTo: '/notices',
    category: 'general',
  },
  {
    id: 'gen-4',
    keywords: ['문의', '연락', '도움', '지원'],
    question: '시스템 사용 중 문제가 발생하면 어떻게 하나요?',
    answer: '사용 중 문제가 발생하면 시스템 관리자에게 문의하세요. "더보기 > 도움말"에서 자세한 안내를 확인할 수 있습니다.',
    navigateTo: '/help',
    category: 'general',
  },
  {
    id: 'gen-5',
    keywords: ['홈', '메인', '대시보드'],
    question: '메인 화면으로 가고 싶어요',
    answer: '홈 화면으로 이동합니다.',
    navigateTo: '/',
    category: 'general',
  },

  // 법규/가이드라인 관련 (산업안전보건법, KOSHA)
  {
    id: 'reg-1',
    keywords: ['산업안전보건법', '산안법', '안전보건법', '법규'],
    question: '산업안전보건법이란 무엇인가요?',
    answer: '산업안전보건법은 산업 재해를 예방하고 쾌적한 작업환경을 조성하기 위한 법률입니다.\n\n주요 내용:\n• 사업주의 안전보건 조치 의무\n• 근로자의 안전수칙 준수 의무\n• 안전보건교육 실시 의무\n• 위험성평가 실시 의무\n• 산업재해 발생 시 보고 의무',
    category: 'regulation',
  },
  {
    id: 'reg-2',
    keywords: ['안전교육', '법정교육', '교육시간', '몇시간', '의무교육'],
    question: '법정 안전교육 시간은 얼마인가요?',
    answer: '산업안전보건법에 따른 안전보건교육 시간입니다:\n\n📋 정기교육 (분기별)\n• 사무직: 분기당 3시간 이상\n• 생산직: 분기당 6시간 이상\n\n📋 채용 시 교육\n• 일반: 8시간 이상\n• 일용직: 1시간 이상\n\n📋 작업내용 변경 시\n• 2시간 이상\n\n📋 특별교육 (유해위험작업)\n• 16시간 이상 (최초 작업 전 4시간, 이후 12시간)',
    category: 'regulation',
  },
  {
    id: 'reg-3',
    keywords: ['tbm', '법적', '의무', '근거', '왜'],
    question: 'TBM은 법적 의무인가요?',
    answer: 'TBM(Tool Box Meeting)은 산업안전보건법 제29조(근로자에 대한 안전보건교육)와 관련됩니다.\n\n⚖️ 법적 근거:\n• 작업 전 안전점검회의 권장 (KOSHA GUIDE)\n• 건설현장 필수 (건설업 산재예방 지침)\n\n✅ TBM의 효과:\n• 당일 작업 위험요소 사전 파악\n• 안전의식 고취\n• 의사소통 활성화\n• 산재 예방 효과 입증',
    category: 'regulation',
  },
  {
    id: 'reg-4',
    keywords: ['kosha', '코샤', '가이드', '안전보건공단'],
    question: 'KOSHA 가이드란 무엇인가요?',
    answer: 'KOSHA 가이드는 한국산업안전보건공단에서 발간하는 안전보건 기술지침입니다.\n\n📚 주요 분야:\n• G: 일반 분야\n• M: 기계 분야\n• E: 전기 분야\n• C: 건설 분야\n• H: 보건 분야\n• P: 공정안전 분야\n\n💡 활용:\n• 법적 기준 보완\n• 현장 안전관리 참고자료\n• 위험성평가 시 활용\n\n🔗 공단 홈페이지(kosha.or.kr)에서 무료 다운로드 가능',
    category: 'regulation',
  },
  {
    id: 'reg-5',
    keywords: ['위험성평가', '위험성', '평가', '어떻게'],
    question: '위험성평가는 어떻게 하나요?',
    answer: '위험성평가는 사업장의 유해위험요인을 파악하고 감소대책을 수립하는 과정입니다.\n\n📝 5단계 절차:\n1. 사전준비: 평가팀 구성, 자료수집\n2. 유해위험요인 파악: 작업/장소별 위험 도출\n3. 위험성 결정: 빈도×강도 평가\n4. 감소대책 수립: 제거>대체>공학적>관리적>보호구\n5. 기록 및 공유: 결과 문서화, 근로자 공유\n\n⚠️ 최초평가 후 매년 정기평가 필수!',
    category: 'regulation',
  },
  {
    id: 'reg-6',
    keywords: ['산재', '산업재해', '보고', '신고', '발생'],
    question: '산업재해 발생 시 어떻게 해야 하나요?',
    answer: '산업재해 발생 시 법적 조치사항입니다:\n\n🚨 즉시 조치:\n1. 부상자 응급처치 및 병원 이송\n2. 2차 재해 방지 조치\n3. 현장 보존 (중대재해 시)\n\n📋 보고 의무:\n• 사망/3일 이상 휴업: 1개월 내 산재보고\n• 중대재해: 즉시 관할 고용노동부 신고\n\n⚠️ 중대재해 기준:\n• 사망자 1인 이상\n• 3개월 이상 치료 부상자 2인 이상\n• 직업성 질병자 10인 이상',
    category: 'regulation',
  },
  {
    id: 'reg-7',
    keywords: ['보호구', 'ppe', '안전모', '안전화', '착용'],
    question: '개인보호구 착용 기준은 무엇인가요?',
    answer: '산업안전보건기준에 관한 규칙에 따른 보호구 착용 기준입니다:\n\n🦺 필수 보호구 (작업별):\n• 추락위험: 안전모, 안전대\n• 물체 낙하: 안전모\n• 분진작업: 방진마스크\n• 용접작업: 용접면, 가죽장갑\n• 소음작업: 귀마개/귀덮개\n• 화학물질: 화학물질용 보호복, 장갑\n\n✅ 사업주 의무:\n• 적합한 보호구 지급\n• 착용방법 교육\n• 정기 점검 및 교체',
    category: 'regulation',
  },
  {
    id: 'reg-8',
    keywords: ['추락', '방지', '고소작업', '안전난간'],
    question: '추락재해 예방 기준은 무엇인가요?',
    answer: '추락 재해 예방을 위한 법적 기준입니다:\n\n📏 안전난간 설치 기준:\n• 상부 난간대: 바닥면 90~120cm\n• 중간 난간대: 상부와 바닥 중간\n• 발끝막이판: 10cm 이상\n• 난간 강도: 100kg 이상 하중 견딤\n\n🔧 작업발판 기준:\n• 폭 40cm 이상\n• 발판간 틈 3cm 이하\n• 추락높이 2m 이상 시 안전난간 필수\n\n⛑️ 안전대 착용:\n• 2m 이상 추락위험장소\n• 작업발판 설치 곤란 시',
    category: 'regulation',
  },
  {
    id: 'reg-9',
    keywords: ['전기', '안전', '감전', '예방'],
    question: '전기작업 안전기준은 무엇인가요?',
    answer: '전기작업 시 안전기준입니다:\n\n⚡ 작업 전 조치:\n• 전원 차단 및 잠금장치(LOTO)\n• 잔류전하 방전\n• 검전기로 무전압 확인\n• 접지 실시\n\n🔌 활선작업 시:\n• 절연용 보호구 착용\n• 활선작업용 기구 사용\n• 감시인 배치\n\n📋 자격 요건:\n• 전기기능사 이상 자격\n• 특별안전교육 이수\n\n⚠️ 접근 금지거리:\n• 저압(600V 이하): 접촉 금지\n• 고압(7kV 이하): 60cm 이상\n• 특고압: 전압별 상이',
    category: 'regulation',
  },
  {
    id: 'reg-10',
    keywords: ['밀폐공간', '질식', '유해가스', '환기'],
    question: '밀폐공간 작업 시 주의사항은 무엇인가요?',
    answer: '밀폐공간 작업 시 안전기준입니다:\n\n⚠️ 밀폐공간 예시:\n맨홀, 정화조, 탱크 내부, 지하실 등\n\n📋 작업 전 조치:\n1. 산소농도 측정 (18~23.5% 정상)\n2. 유해가스 측정 (H2S, CO 등)\n3. 환기 실시 (작업 전·중)\n4. 출입금지 표시\n\n🦺 필수 장비:\n• 송기마스크 또는 공기호흡기\n• 안전대 및 구조용 삼각대\n• 무전기/경보장치\n• 감시인 배치 필수\n\n🚫 절대 금지:\n• 환기 없이 진입\n• 산소농도 미확인 진입\n• 단독 작업',
    category: 'regulation',
  },
  {
    id: 'reg-11',
    keywords: ['안전관리자', '보건관리자', '선임', '기준'],
    question: '안전관리자/보건관리자 선임 기준은?',
    answer: '사업장 규모별 안전보건관리자 선임 기준입니다:\n\n👷 안전관리자:\n• 50인 이상 (건설업 50억 이상)\n• 업종별 상이 (제조업 기준)\n\n👨‍⚕️ 보건관리자:\n• 50인 이상 (건설업 600억 이상)\n\n📋 자격 요건:\n• 산업안전(보건)지도사\n• 산업안전(보건)기사\n• 산업위생관리기사\n• 관련 학과 졸업 + 경력\n\n💡 전문기관 위탁 가능:\n• 300인 미만 사업장\n• 건설업 120억 미만',
    category: 'regulation',
  },
  {
    id: 'reg-12',
    keywords: ['안전보건표지', '표지', '색상', '종류'],
    question: '안전보건표지 종류와 색상은?',
    answer: '안전보건표지 색상과 의미입니다:\n\n🔴 빨강 (금지표지):\n• 출입금지, 보행금지, 흡연금지 등\n\n🟡 노랑 (경고표지):\n• 인화성물질, 고압전기, 방사능 등\n\n🔵 파랑 (지시표지):\n• 보안경착용, 안전모착용 등\n\n🟢 녹색 (안내표지):\n• 비상구, 응급구호표시, 피난경로\n\n📏 표지 크기:\n• 가로×세로 비율 1:1\n• 거리 10m당 약 200mm 이상\n\n⚠️ 설치 높이:\n• 바닥 1~1.5m (일반)\n• 눈높이 고려',
    category: 'regulation',
  },
];

// FAQ 키워드 매칭 함수
export function findFAQMatch(input: string, userRole?: string): FAQItem | null {
  const normalized = input.toLowerCase().trim();

  // 점수 기반 매칭
  let bestMatch: FAQItem | null = null;
  let highestScore = 0;

  for (const faq of faqData) {
    // 역할 기반 필터링
    if (faq.roles && userRole && !faq.roles.includes(userRole as any)) {
      continue;
    }

    let score = 0;
    for (const keyword of faq.keywords) {
      if (normalized.includes(keyword.toLowerCase())) {
        score += keyword.length; // 더 긴 키워드에 높은 점수
      }
    }

    if (score > highestScore) {
      highestScore = score;
      bestMatch = faq;
    }
  }

  return highestScore >= 2 ? bestMatch : null;
}

// 카테고리별 빠른 질문 목록
export function getQuickQuestions(userRole?: string): FAQItem[] {
  const quickIds = ['tbm-1', 'edu-1', 'insp-1', 'gen-1', 'gen-3'];

  return faqData.filter(faq => {
    if (!quickIds.includes(faq.id)) return false;
    if (faq.roles && userRole && !faq.roles.includes(userRole as any)) return false;
    return true;
  });
}
