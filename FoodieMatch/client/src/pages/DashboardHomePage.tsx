import { useQuery } from '@tanstack/react-query';
import { Header } from '@/components/header';
import { BottomNavigation } from '@/components/BottomNavigation';
import { useAuth } from '@/context/AuthContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useLocation, Link } from 'wouter';
import { useState, useEffect } from 'react';
import {
  Bell,
  GraduationCap,
  ClipboardCheck,
  Shield,
  TrendingUp,
  AlertCircle,
  CheckCircle,
  Calendar,
  ChevronRight,
  Clock,
  X,
  FolderOpen,
  ShieldAlert,
  AlertTriangle
} from 'lucide-react';
import { LoadingSpinner } from '@/components/LoadingSpinner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { NoticeReadersDialog } from '@/components/NoticeReadersDialog';
import { DashboardStats as DashboardStatsCharts } from '@/components/DashboardStats';
import type { Notice } from '@shared/schema';

// 시간 경과 표시 함수
function getTimeAgo(timestamp: string): string {
  const now = new Date();
  const past = new Date(timestamp);
  const diffInSeconds = Math.floor((now.getTime() - past.getTime()) / 1000);

  if (diffInSeconds < 60) return '방금 전';
  if (diffInSeconds < 3600) return `${Math.floor(diffInSeconds / 60)}분 전`;
  if (diffInSeconds < 86400) return `${Math.floor(diffInSeconds / 3600)}시간 전`;
  if (diffInSeconds < 2592000) return `${Math.floor(diffInSeconds / 86400)}일 전`;
  return past.toLocaleDateString('ko-KR');
}

// YouTube URL을 embed URL로 변환 (youtube-nocookie.com 사용)
function getYouTubeEmbedUrl(url: string): string {
  if (!url) return '';

  let videoId = '';

  // 이미 embed URL인 경우 videoId 추출
  if (url.includes('/embed/')) {
    const embedMatch = url.match(/\/embed\/([^?&#]+)/);
    if (embedMatch) videoId = embedMatch[1];
  }

  // https://www.youtube.com/watch?v=VIDEO_ID
  if (!videoId) {
    const watchMatch = url.match(/[?&]v=([^&]+)/);
    if (watchMatch) videoId = watchMatch[1];
  }

  // https://youtu.be/VIDEO_ID
  if (!videoId) {
    const shortMatch = url.match(/youtu\.be\/([^?]+)/);
    if (shortMatch) videoId = shortMatch[1];
  }

  return videoId ? `https://www.youtube-nocookie.com/embed/${videoId}` : url;
}

interface DashboardStats {
  notices: {
    total: number;
    unread: number;
  };
  education: {
    totalCourses: number;
    completedCourses: number;
    inProgressCourses: number;
  };
  tbm: {
    thisMonthSubmitted: number;
    thisMonthTotal: number;
  };
  inspection: {
    thisMonthCompleted: boolean;
    dueDate: string;
  };
  approvals?: {
    pendingReceived: number;
    pendingSent: number;
  };
}

interface RecentActivity {
  id: string;
  type: 'education' | 'tbm' | 'notice';
  title: string;
  description: string;
  timestamp: string;
  relatedId: string;
}

interface RecentActivityDisplay extends RecentActivity {
  icon: typeof GraduationCap;
  iconColor: string;
}

const fetchDashboardStats = async (): Promise<DashboardStats> => {
  const res = await fetch('/api/dashboard/stats');
  if (!res.ok) {
    throw new Error('Failed to fetch dashboard stats');
  }
  return res.json();
};

const fetchRecentNotices = async (): Promise<Notice[]> => {
  const res = await fetch('/api/notices?limit=5');
  if (!res.ok) {
    return [];
  }
  const data = await res.json();
  // API가 pagination 형식 { data: [], pagination: {} } 또는 배열을 반환할 수 있음
  return Array.isArray(data) ? data : (data.data || data.notices || []);
};

const fetchRecentActivities = async (): Promise<RecentActivity[]> => {
  const res = await fetch('/api/dashboard/recent-activities');
  if (!res.ok) {
    throw new Error('Failed to fetch recent activities');
  }
  return res.json();
};

export default function DashboardHomePage() {
  const { user, isLoading: authLoading } = useAuth();
  const [, navigate] = useLocation();

  const { data: stats, isLoading, isError: statsError, refetch: refetchStats } = useQuery<DashboardStats>({
    queryKey: ['dashboard-stats'],
    queryFn: fetchDashboardStats,
    enabled: !!user,
  });

  const { data: recentNotices } = useQuery<Notice[]>({
    queryKey: ['recent-notices'],
    queryFn: fetchRecentNotices,
    enabled: !!user,
  });

  const { data: recentActivities } = useQuery<RecentActivity[]>({
    queryKey: ['recent-activities'],
    queryFn: fetchRecentActivities,
    enabled: !!user,
  });

  // 최신 공지사항 팝업용
  const { data: latestNotice } = useQuery<Notice>({
    queryKey: ['latest-notice'],
    queryFn: async () => {
      const res = await fetch('/api/notices?latest=true');
      if (!res.ok) throw new Error('Failed to fetch latest notice');
      return res.json();
    },
    enabled: !!user,
  });

  // 내가 승인해야 할 결재 — 홈 상단 카드로 바로 접근
  const { data: pendingApprovals = [] } = useQuery<Array<{
    id: string;
    requestedAt: string;
    requester?: { name?: string | null; username: string };
    monthlyReport?: { year: number; month: number; teamId: number };
  }>>({
    queryKey: ['approvals-pending-home'],
    queryFn: async () => {
      const res = await fetch('/api/approvals/pending', { credentials: 'include' });
      if (!res.ok) return [];
      return res.json();
    },
    enabled: !!user && user.role !== 'PENDING',  // 승인 대기 사용자는 서버에서 403
  });

  // 내가 결재할 교육 결재 대기 (메일 외 진입 경로)
  const { data: pendingEduApprovals = [] } = useQuery<Array<{ id: string; site: string; year: number; month: number; requester?: { name?: string; username?: string } }>>({
    queryKey: ['edu-approvals-pending-home'],
    queryFn: async () => {
      const res = await fetch('/api/education-approvals/pending', { credentials: 'include' });
      if (!res.ok) return [];
      return res.json();
    },
    enabled: !!user && user.role !== 'PENDING',
  });

  // 잠재위험 팀별 요약 (메인 상단 2~3줄 표시용)
  const { data: potentialRiskStats } = useQuery<{
    total: number;
    completed: number;
    pending: number;
    completionRate: number;
    perTeam: Array<{ teamId: number; teamName: string; site: string; total: number; completed: number; pending: number }>;
  }>({
    queryKey: ['potential-risks-stats-home'],
    queryFn: async () => {
      const res = await fetch('/api/potential-risks/stats', { credentials: 'include' });
      if (!res.ok) throw new Error('잠재위험 통계 조회 실패');
      return res.json();
    },
    enabled: !!user && user.role !== 'PENDING',  // 승인 대기 사용자는 서버에서 403
  });

  const [showNoticePopup, setShowNoticePopup] = useState(false);
  const [enlargedImage, setEnlargedImage] = useState<string | null>(null);
  const [showNoticeReaders, setShowNoticeReaders] = useState(false);

  // 팝업 표시 로직
  useEffect(() => {
    if (!latestNotice) return;

    // 이미 읽은 공지는 팝업 표시하지 않음
    if ((latestNotice as any).isRead) {
      return;
    }

    const popupKey = `notice-popup-${latestNotice.id}`;
    const hideUntil = localStorage.getItem(popupKey);

    if (hideUntil) {
      const hideDate = new Date(hideUntil);
      if (hideDate > new Date()) {
        return;
      }
    }

    setShowNoticePopup(true);
  }, [latestNotice]);

  const handleClosePopup = (hideForToday = false) => {
    if (hideForToday && latestNotice) {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(0, 0, 0, 0);
      localStorage.setItem(`notice-popup-${latestNotice.id}`, tomorrow.toISOString());
    }
    setShowNoticePopup(false);
  };

  // API에서 받은 활동에 아이콘과 색상 추가
  const sortedActivities: RecentActivityDisplay[] = (recentActivities || []).map(activity => {
    let icon: typeof GraduationCap;
    let iconColor: string;

    switch (activity.type) {
      case 'notice':
        icon = Bell;
        iconColor = 'text-blue-500';
        break;
      case 'education':
        icon = GraduationCap;
        iconColor = 'text-green-500';
        break;
      case 'tbm':
        icon = ClipboardCheck;
        iconColor = 'text-orange-500';
        break;
      default:
        icon = Bell;
        iconColor = 'text-gray-500';
    }

    return {
      ...activity,
      icon,
      iconColor
    };
  });

  if (authLoading || isLoading) {
    return (
      <div>
        <Header />
        <main className="container mx-auto p-4 lg:p-8">
          <LoadingSpinner size="lg" text="대시보드를 불러오는 중..." className="py-16" />
        </main>
      </div>
    );
  }

  if (statsError) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-purple-50 pb-20 md:pb-0">
        <Header />
        <main className="container mx-auto p-4 lg:p-8">
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <AlertCircle className="h-12 w-12 text-destructive mb-4" />
            <h2 className="text-lg font-semibold mb-2">데이터를 불러올 수 없습니다</h2>
            <p className="text-muted-foreground mb-4">네트워크 연결을 확인하고 다시 시도해주세요.</p>
            <Button onClick={() => refetchStats()} variant="outline">다시 시도</Button>
          </div>
        </main>
        <BottomNavigation />
      </div>
    );
  }

  const menuCards = [
    {
      title: '공지사항',
      description: '최신 공지사항 및 안내사항',
      icon: Bell,
      color: 'text-blue-500',
      bgColor: 'bg-blue-50 hover:bg-blue-100',
      path: '/notices',
      stats: stats ? `새 공지 ${stats.notices.unread}건` : '공지사항 확인',
      showToAll: true,
    },
    {
      title: 'TBM',
      description: '작업 전 안전점검',
      icon: ClipboardCheck,
      color: 'text-orange-500',
      bgColor: 'bg-orange-50 hover:bg-orange-100',
      path: '/tbm',
      stats: stats
        ? `이번 달 ${stats.tbm.thisMonthSubmitted}/${stats.tbm.thisMonthTotal}일 제출`
        : 'TBM 작성하기',
      showToAll: user?.role !== 'APPROVER' && user?.role !== 'CONTRACTOR' && user?.role !== 'PENDING',
    },
    {
      title: '안전교육',
      description: '온라인 안전교육 수강',
      icon: GraduationCap,
      color: 'text-green-500',
      bgColor: 'bg-green-50 hover:bg-green-100',
      path: '/courses',
      stats: stats
        ? `이번 달 ${stats.education.completedCourses}/${stats.education.totalCourses} 완료`
        : '교육 시작하기',
      showToAll: true,
    },
    {
      title: '안전점검',
      description: '월별 장비 안전점검',
      icon: Shield,
      color: 'text-purple-500',
      bgColor: 'bg-purple-50 hover:bg-purple-100',
      path: '/safety-inspection',
      stats: stats
        ? stats.inspection.thisMonthCompleted
          ? '✅ 이번 달 점검 완료'
          : `⚠️ 점검 필요 (${stats.inspection.dueDate})`
        : '점검 시작하기',
      showToAll: user?.role === 'ADMIN' || user?.role === 'SAFETY_TEAM' || user?.role === 'TEAM_LEADER' || user?.role === 'EXECUTIVE_LEADER',
    },
    {
      title: '위험성평가',
      description: '사전교육·평가·개선 6단계',
      icon: ShieldAlert,
      color: 'text-red-500',
      bgColor: 'bg-red-50 hover:bg-red-100',
      path: '/risk-assessments',
      stats: '평가 작성/조회',
      showToAll: user?.role !== 'PENDING' && user?.role !== 'CONTRACTOR',
    },
    {
      title: '잠재위험 발굴',
      description: '현장 잠재위험 등록·회신',
      icon: AlertTriangle,
      color: 'text-amber-500',
      bgColor: 'bg-amber-50 hover:bg-amber-100',
      path: '/potential-risks',
      stats: '발굴 등록/조치',
      showToAll: user?.role !== 'PENDING' && user?.role !== 'CONTRACTOR',
    },
    {
      title: '자료실',
      description: '위험성평가 및 교육자료',
      icon: FolderOpen,
      color: 'text-teal-500',
      bgColor: 'bg-teal-50 hover:bg-teal-100',
      path: '/documents',
      stats: '자료 열람',
      showToAll: true,
    },
  ];

  const visibleCards = menuCards.filter(card => card.showToAll);

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-purple-50 pb-20 md:pb-0">
      <Header />

      {/* 공지사항 팝업 - 깔끔한 디자인 */}
      {latestNotice && (
        <Dialog open={showNoticePopup} onOpenChange={(open) => !open && handleClosePopup()}>
          <DialogContent className="max-w-5xl max-h-[85vh] overflow-hidden p-0 gap-0">
            {/* 헤더 영역 */}
            <DialogHeader className="px-6 py-5 border-b bg-muted/30">
              <div className="flex items-center gap-2 mb-2">
                <Badge variant="secondary" className="text-xs font-normal">
                  공지사항
                </Badge>
                {latestNotice.category && (
                  <Badge variant="outline" className="text-xs font-normal">
                    {latestNotice.category}
                  </Badge>
                )}
              </div>
              <DialogTitle className="text-xl font-semibold leading-tight">
                {latestNotice.title}
              </DialogTitle>
              <DialogDescription className="text-sm text-muted-foreground mt-1 flex items-center gap-3 flex-wrap">
                <span>{new Date(latestNotice.createdAt).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' })}</span>
                {typeof (latestNotice as any).readCount === 'number' && typeof (latestNotice as any).totalRecipients === 'number' && (latestNotice as any).totalRecipients > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowNoticeReaders(true)}
                    className="tabular-nums hover:text-primary hover:underline cursor-pointer"
                    title="클릭 시 본 사람·안 본 사람 리스트"
                  >
                    👁 {(latestNotice as any).readCount}/{(latestNotice as any).totalRecipients}
                  </button>
                )}
              </DialogDescription>
            </DialogHeader>

            {/* 본문 영역 */}
            <div className="overflow-y-auto max-h-[calc(85vh-200px)]">
              <div className="px-6 py-5 space-y-5">
                {/* 메인 이미지 */}
                {latestNotice.imageUrl && (
                  <div className="rounded-lg overflow-hidden border">
                    <img
                      src={latestNotice.imageUrl}
                      alt={latestNotice.title}
                      loading="lazy"
                      className="w-full h-auto object-cover cursor-pointer hover:opacity-90 transition-opacity"
                      onClick={() => setEnlargedImage(latestNotice.imageUrl || null)}
                    />
                  </div>
                )}

                {/* 메인 비디오 */}
                {latestNotice.videoUrl && (
                  <div className="rounded-lg overflow-hidden border bg-black">
                    {latestNotice.videoType === 'youtube' ? (
                      <div className="aspect-video">
                        <iframe
                          src={getYouTubeEmbedUrl(latestNotice.videoUrl)}
                          className="w-full h-full"
                          title="YouTube video"
                          frameBorder="0"
                          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                          referrerPolicy="strict-origin-when-cross-origin"
                          loading="lazy"
                          allowFullScreen
                        />
                      </div>
                    ) : (
                      <video
                        src={latestNotice.videoUrl}
                        controls
                        className="w-full max-h-[400px]"
                        preload="metadata"
                      />
                    )}
                  </div>
                )}

                {/* 본문 내용 */}
                <div className="text-sm leading-relaxed whitespace-pre-wrap text-foreground">
                  {latestNotice.content}
                </div>

                {/* 첨부파일 섹션 */}
                {latestNotice.attachments && latestNotice.attachments.length > 0 && (
                  <div className="space-y-4 pt-4 border-t">
                    <h4 className="text-sm font-medium text-muted-foreground">
                      첨부파일 ({latestNotice.attachments.length})
                    </h4>

                    {/* 이미지 갤러리 */}
                    {latestNotice.attachments.filter(a => a.type === 'image').length > 0 && (
                      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                        {latestNotice.attachments.filter(a => a.type === 'image').map((file, idx) => (
                          <div key={idx} className="rounded-lg overflow-hidden border">
                            <img
                              src={file.url}
                              alt={file.name}
                              loading="lazy"
                              className="w-full h-32 object-cover cursor-pointer hover:opacity-90 transition-opacity"
                              onClick={() => setEnlargedImage(file.url)}
                            />
                          </div>
                        ))}
                      </div>
                    )}

                    {/* 비디오 */}
                    {latestNotice.attachments.filter(a => a.type === 'video').map((file, idx) => (
                      <div key={idx} className="rounded-lg overflow-hidden border bg-black">
                        <video
                          src={file.url}
                          controls
                          className="w-full max-h-[300px]"
                          preload="metadata"
                        />
                      </div>
                    ))}

                    {/* YouTube 비디오 */}
                    {latestNotice.attachments.filter(a => a.type === 'youtube').map((file, idx) => (
                      <div key={idx} className="rounded-lg overflow-hidden border">
                        <div className="aspect-video bg-black">
                          <iframe
                            src={getYouTubeEmbedUrl(file.url)}
                            className="w-full h-full"
                            title={`YouTube video ${idx + 1}`}
                            frameBorder="0"
                            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                            referrerPolicy="strict-origin-when-cross-origin"
                            loading="lazy"
                            allowFullScreen
                          />
                        </div>
                      </div>
                    ))}

                    {/* 오디오 */}
                    {latestNotice.attachments.filter(a => a.type === 'audio').map((file, idx) => (
                      <div key={idx} className="rounded-lg border p-3">
                        <audio src={file.url} controls className="w-full" />
                        <p className="text-xs text-muted-foreground mt-2 truncate">{file.name}</p>
                      </div>
                    ))}

                    {/* 파일 첨부 */}
                    {latestNotice.attachments.filter(a => a.type === 'attachment').map((file, idx) => (
                      <div key={idx} className="flex items-center justify-between p-3 rounded-lg border">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium truncate">{file.name}</p>
                          <p className="text-xs text-muted-foreground">{(file.size / 1024).toFixed(1)} KB</p>
                        </div>
                        <Button asChild variant="ghost" size="sm">
                          <a href={file.url} download={file.name}>
                            다운로드
                          </a>
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                {/* 레거시 첨부파일 */}
                {latestNotice.attachmentUrl && !latestNotice.attachments?.length && (
                  <div className="pt-4 border-t">
                    <Button asChild variant="outline" size="sm" className="w-full">
                      <a href={latestNotice.attachmentUrl} download={latestNotice.attachmentName || true}>
                        첨부파일 다운로드: {latestNotice.attachmentName}
                      </a>
                    </Button>
                  </div>
                )}
              </div>
            </div>

            {/* 푸터 버튼 */}
            <DialogFooter className="px-6 py-4 border-t bg-muted/30 flex-col sm:flex-row gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => handleClosePopup(true)}
                className="text-muted-foreground"
              >
                오늘 하루 보지 않기
              </Button>
              <div className="flex gap-2 sm:ml-auto">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleClosePopup()}
                >
                  닫기
                </Button>
                <Button
                  asChild
                  size="sm"
                >
                  <Link href={`/notices/${latestNotice.id}`} onClick={() => setShowNoticePopup(false)}>
                    자세히 보기
                  </Link>
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* 이미지 확대 뷰어 */}
      <Dialog open={!!enlargedImage} onOpenChange={(open) => !open && setEnlargedImage(null)}>
        <DialogContent className="max-w-[90vw] max-h-[90vh] p-0 overflow-hidden">
          <div className="relative">
            <Button
              variant="ghost"
              size="icon"
              className="absolute top-2 right-2 z-10 bg-black/50 hover:bg-black/70 text-white rounded-full"
              onClick={() => setEnlargedImage(null)}
            >
              <X className="h-6 w-6" />
            </Button>
            {enlargedImage && (
              <img
                src={enlargedImage}
                alt="확대된 이미지"
                className="w-full h-auto max-h-[85vh] object-contain"
              />
            )}
          </div>
        </DialogContent>
      </Dialog>

      <main className="container mx-auto px-4 py-4 md:p-8">
        {/* 헤더 섹션 - 모바일에서 간결하게 */}
        <div className="mb-6 md:mb-8">
          <h1 className="text-2xl md:text-4xl font-bold mb-1 md:mb-2 bg-gradient-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent text-center md:text-center">
            안전관리 통합 플랫폼
          </h1>
          <p className="text-sm md:text-lg text-muted-foreground text-center">
            {user?.name || user?.username}님, 환영합니다
          </p>
        </div>

        {/* 내가 승인해야 할 결재 — 상단 노란 배너 */}
        {pendingApprovals.length > 0 && (
          <div className="mb-4 max-w-6xl mx-auto">
            <Link href={pendingApprovals.length === 1 ? `/approval/${(pendingApprovals[0] as any).id}` : '/approval-history?tab=received'}>
              <div className="rounded-lg border-2 border-yellow-300 bg-yellow-50 p-3 md:p-4 flex items-center gap-3 cursor-pointer hover:bg-yellow-100 transition-colors">
                <Clock className="w-5 h-5 md:w-6 md:h-6 text-yellow-600 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm md:text-base font-semibold text-yellow-900">
                    결재 대기 {pendingApprovals.length}건
                  </p>
                  <p className="text-xs md:text-sm text-yellow-800 truncate">
                    {pendingApprovals.slice(0, 3).map(a =>
                      `${a.requester?.name || a.requester?.username}님 (${a.monthlyReport?.year}-${String(a.monthlyReport?.month).padStart(2, '0')})`
                    ).join(', ')}
                    {pendingApprovals.length > 3 && ` 외 ${pendingApprovals.length - 3}건`}
                  </p>
                </div>
                <ChevronRight className="w-5 h-5 text-yellow-600 flex-shrink-0" />
              </div>
            </Link>
          </div>
        )}

        {/* 내가 결재할 교육 결재 */}
        {pendingEduApprovals.length > 0 && (
          <div className="mb-4 max-w-6xl mx-auto space-y-2">
            {pendingEduApprovals.map((e) => (
              <Link key={e.id} href={`/education-approval/${e.id}`}>
                <div className="rounded-lg border-2 border-yellow-300 bg-yellow-50 p-3 flex items-center gap-3 cursor-pointer hover:bg-yellow-100 transition-colors">
                  <Clock className="w-5 h-5 text-yellow-600 flex-shrink-0" />
                  <p className="flex-1 text-sm font-semibold text-yellow-900">
                    교육 결재 대기 — {e.site} {e.year}-{String(e.month).padStart(2, '0')} ({e.requester?.name || e.requester?.username}님)
                  </p>
                  <ChevronRight className="w-5 h-5 text-yellow-600 flex-shrink-0" />
                </div>
              </Link>
            ))}
          </div>
        )}

        {/* 잠재위험 요약 — 메인 상단 2~3줄 가로 스크롤 테이블 */}
        {potentialRiskStats && potentialRiskStats.total > 0 && (
          <div className="mb-4 md:mb-6 max-w-6xl mx-auto">
            <div className="rounded-lg border bg-white p-3 md:p-4 shadow-sm">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm md:text-base font-semibold flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-red-500" />
                  잠재위험 개선 현황
                </h3>
                <Link href="/potential-risks" className="text-xs text-blue-600 hover:underline">
                  전체 보기 →
                </Link>
              </div>
              <div className="flex items-center gap-4 text-sm mb-2 flex-wrap">
                <span className="text-muted-foreground">전체 <strong className="text-foreground">{potentialRiskStats.total}</strong></span>
                <span className="text-green-700">완료 <strong>{potentialRiskStats.completed}</strong></span>
                <span className="text-amber-700">미완료 <strong>{potentialRiskStats.pending}</strong></span>
                <span className="text-muted-foreground">완료율 <strong className="text-foreground">{potentialRiskStats.completionRate}%</strong></span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs md:text-sm">
                  <thead>
                    <tr className="text-muted-foreground border-b">
                      <th className="text-left py-1 pr-3 whitespace-nowrap">팀</th>
                      <th className="text-right py-1 px-2 whitespace-nowrap">등록</th>
                      <th className="text-right py-1 px-2 whitespace-nowrap">완료</th>
                      <th className="text-right py-1 px-2 whitespace-nowrap">미개선</th>
                    </tr>
                  </thead>
                  <tbody>
                    {potentialRiskStats.perTeam.slice(0, 6).map(t => (
                      <tr key={t.teamId} className="border-b border-slate-100 last:border-0">
                        <td className="py-1 pr-3 whitespace-nowrap">
                          <span className="text-muted-foreground mr-1">[{t.site}]</span>
                          {t.teamName}
                        </td>
                        <td className="text-right py-1 px-2 tabular-nums">{t.total}</td>
                        <td className="text-right py-1 px-2 tabular-nums text-green-700">{t.completed}</td>
                        <td className="text-right py-1 px-2 tabular-nums text-amber-700">{t.pending}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* 메뉴 카드 그리드 - 데스크톱 4열, 마지막 로우가 4열 미만이면 가운데 정렬 */}
        <div className="grid grid-cols-2 md:grid-cols-8 gap-3 md:gap-6 max-w-6xl mx-auto">
          {(() => {
            const total = visibleCards.length;
            const perRow = 4; // 데스크톱 기준 (grid-cols-8 / col-span-2)
            const lastRowCount = total % perRow === 0 ? perRow : total % perRow;
            const firstIdxOfLastRow = total - lastRowCount;
            // 마지막 로우 첫 카드에 col-start 지정 → 가운데 정렬
            const colStartClass =
              lastRowCount === 1 ? 'md:col-start-4'   // 1개 → col 4~5 (가운데)
              : lastRowCount === 2 ? 'md:col-start-3' // 2개 → col 3~6
              : lastRowCount === 3 ? 'md:col-start-2' // 3개 → col 2~7
              : '';                                   // 4개 → 꽉 참
            return visibleCards.map((card, idx) => {
              const Icon = card.icon;
              const isFirstOfLast = idx === firstIdxOfLastRow && colStartClass;
              return (
                <Card
                  key={card.title}
                  className={`cursor-pointer transition-all duration-300 hover:shadow-xl active:scale-95 md:hover:scale-105 ${card.bgColor} border-2 md:col-span-2 ${isFirstOfLast ? colStartClass : ''}`}
                  onClick={() => navigate(card.path)}
                >
                <CardHeader className="p-3 md:pb-3 md:p-6">
                  <div className="flex items-center justify-between mb-1 md:mb-2">
                    <Icon className={`h-8 w-8 md:h-10 md:w-10 ${card.color}`} />
                  </div>
                  <CardTitle className="text-lg md:text-2xl">{card.title}</CardTitle>
                  <CardDescription className="text-xs md:text-base line-clamp-2">
                    {card.description}
                  </CardDescription>
                </CardHeader>
                <CardContent className="p-3 pt-0 md:p-6 md:pt-0">
                  <div className="flex items-center gap-1 md:gap-2">
                    <TrendingUp className="h-3 w-3 md:h-4 md:w-4 text-muted-foreground flex-shrink-0" />
                    <p className="text-xs md:text-sm font-medium text-muted-foreground truncate">
                      {card.stats}
                    </p>
                  </div>
                </CardContent>
              </Card>
            );
          });
          })()}
        </div>

        {/* 최신 공지사항 */}
        {recentNotices && recentNotices.length > 0 && (
          <div className="mt-8 md:mt-12 max-w-6xl mx-auto">
            <div className="flex items-center justify-between mb-3 md:mb-6">
              <h2 className="text-lg md:text-2xl font-bold">최신 공지사항</h2>
              <button
                onClick={() => navigate('/notices')}
                className="text-xs md:text-sm text-blue-600 hover:text-blue-700 hover:underline flex items-center gap-1"
              >
                전체보기
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <Card>
              <CardContent className="p-0">
                {recentNotices.map((notice, index) => (
                  <div
                    key={notice.id}
                    className={`flex items-center justify-between p-3 md:p-4 hover:bg-muted/50 active:bg-muted cursor-pointer transition-colors ${
                      index !== recentNotices.length - 1 ? 'border-b' : ''
                    }`}
                    onClick={() => navigate(`/notices/${notice.id}`)}
                  >
                    <div className="flex items-center gap-2 md:gap-3 flex-1 min-w-0">
                      <Bell className="h-4 w-4 text-blue-500 flex-shrink-0" />
                      <div className="flex-1 min-w-0">
                        <span className="font-medium text-sm md:text-base block truncate">{notice.title}</span>
                        <span className="text-[10px] md:text-xs text-muted-foreground">
                          {notice.category} • {new Date(notice.createdAt).toLocaleDateString('ko-KR')}
                        </span>
                      </div>
                    </div>
                    <ChevronRight className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                  </div>
                ))}
              </CardContent>
            </Card>
          </div>
        )}

        {/* Dashboard Statistics Charts */}
        <DashboardStatsCharts />

        {/* 최근 활동 타임라인 */}
        {sortedActivities.length > 0 && (
          <div className="mt-8 md:mt-12 max-w-6xl mx-auto">
            <h2 className="text-lg md:text-2xl font-bold mb-3 md:mb-6">최근 활동</h2>
            <Card>
              <CardContent className="p-3 md:p-6">
                <div className="space-y-3 md:space-y-4">
                  {sortedActivities.map((activity, index) => {
                    const Icon = activity.icon;
                    const timeAgo = getTimeAgo(activity.timestamp);

                    return (
                      <div key={activity.id} className="flex items-start gap-3 md:gap-4">
                        <div className={`p-1.5 md:p-2 rounded-full bg-muted ${activity.iconColor} flex-shrink-0`}>
                          <Icon className="h-4 w-4 md:h-5 md:w-5" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-2 mb-0.5 md:mb-1">
                            <h3 className="font-semibold text-sm md:text-base truncate">{activity.title}</h3>
                            <span className="text-[10px] md:text-xs text-muted-foreground flex items-center gap-1 flex-shrink-0">
                              <Clock className="h-3 w-3 hidden md:block" />
                              {timeAgo}
                            </span>
                          </div>
                          <p className="text-xs md:text-sm text-muted-foreground line-clamp-2">{activity.description}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          </div>
        )}

        {/* 푸터 메시지 */}
        <div className="mt-12 text-center">
          <p className="text-sm text-muted-foreground">
            안전한 작업 환경을 위해 항상 노력하겠습니다
          </p>
        </div>
      </main>

      {/* 모바일 하단 네비게이션 */}
      <BottomNavigation />

      {/* 공지사항 조회자 모달 */}
      <NoticeReadersDialog
        noticeId={showNoticeReaders ? (latestNotice?.id || null) : null}
        noticeTitle={latestNotice?.title}
        open={showNoticeReaders}
        onOpenChange={setShowNoticeReaders}
      />
    </div>
  );
}
