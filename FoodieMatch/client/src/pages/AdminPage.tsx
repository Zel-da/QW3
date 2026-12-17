import React, { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AdminPageLayout, PageHeader } from '@/components/admin';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Pagination, PaginationContent, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import { User, Role, Team } from '@shared/schema';
import { SITES, ROLE_LABELS } from '@/lib/constants';
import { Search, Users, UserCheck, UserX, Key, Copy, Clock, AlertCircle, UserMinus, RotateCcw, ArrowLeftRight } from 'lucide-react';
import { EmptyState } from '@/components/EmptyState';
import { apiRequest } from '@/lib/queryClient';

const fetchUsers = async (): Promise<User[]> => {
  const res = await fetch('/api/users', { credentials: 'include' });
  if (!res.ok) throw new Error('Failed to fetch users');
  return res.json();
};

const fetchPendingUsers = async (): Promise<User[]> => {
  const res = await fetch('/api/users/pending', { credentials: 'include' });
  if (!res.ok) throw new Error('Failed to fetch pending users');
  return res.json();
};

const fetchTeams = async (): Promise<Team[]> => {
  const res = await fetch('/api/teams', { credentials: 'include' });
  if (!res.ok) throw new Error('Failed to fetch teams');
  return res.json();
};

const updateUserRole = async ({ userId, role }: { userId: string; role: Role }) => {
  const res = await apiRequest('PUT', `/api/users/${userId}/role`, { role });
  return res.json();
};

const updateUserSite = async ({ userId, site, sites }: { userId: string; site: string; sites?: string }) => {
  const res = await apiRequest('PUT', `/api/users/${userId}/site`, { site, sites });
  return res.json();
};

const updateEducationTarget = async ({ userId, isEducationTarget }: { userId: string; isEducationTarget: boolean }) => {
  const res = await apiRequest('PUT', `/api/users/${userId}/education-target`, { isEducationTarget });
  return res.json();
};

const deleteUser = async (userId: string) => {
  const res = await apiRequest('DELETE', `/api/users/${userId}`);
  return res.json();
};

const approveUser = async ({ userId, role, teamId, site }: { userId: string; role: Role; teamId?: number; site?: string }) => {
  const res = await apiRequest('PUT', `/api/users/${userId}/approve`, { role, teamId, site });
  return res.json();
};

const rejectUser = async (userId: string) => {
  const res = await apiRequest('DELETE', `/api/users/${userId}/reject`);
  return res.json();
};

// 사용자 비활성화 (force=false면 가드 정보를 받음, 409 응답)
const suspendUser = async ({ userId, force }: { userId: string; force?: boolean }) => {
  const res = await fetch(`/api/users/${userId}/suspend`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ force: !!force }),
  });
  const body = await res.json();
  if (!res.ok && res.status !== 409) {
    throw new Error(body?.message || '비활성화 실패');
  }
  return { status: res.status, body };
};

const activateUser = async (userId: string) => {
  const res = await apiRequest('PUT', `/api/users/${userId}/activate`, {});
  return res.json();
};

const resetPassword = async (userId: string) => {
  const res = await apiRequest('PUT', `/api/users/${userId}/reset-password`, {});
  return res.json();
};

const transferHistory = async ({ oldId, newId, suspendOriginal }: { oldId: string; newId: string; suspendOriginal: boolean }) => {
  const res = await apiRequest('POST', `/api/users/${oldId}/transfer-history-to/${newId}`, { suspendOriginal });
  return res.json();
};

export default function AdminPage() {
  const { user: currentUser } = useAuth();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [selectedTeamId, setSelectedTeamId] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState<'name' | 'username' | 'role'>('name');
  const [currentPage, setCurrentPage] = useState(1);
  const [activeTab, setActiveTab] = useState('all');
  const ITEMS_PER_PAGE = 10;

  // 승인 다이얼로그 상태
  const [approveDialogOpen, setApproveDialogOpen] = useState(false);
  const [selectedUserForApproval, setSelectedUserForApproval] = useState<User | null>(null);
  const [approvalRole, setApprovalRole] = useState<Role>(Role.TEAM_LEADER);
  const [approvalTeamId, setApprovalTeamId] = useState<string>('');
  const [approvalSite, setApprovalSite] = useState<string>('');

  // 비밀번호 리셋 다이얼로그 상태
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [tempPassword, setTempPassword] = useState<string>('');
  const [selectedUserForPassword, setSelectedUserForPassword] = useState<User | null>(null);

  // 삭제/거절 확인 다이얼로그 상태
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [rejectConfirmOpen, setRejectConfirmOpen] = useState(false);
  const [rejectTarget, setRejectTarget] = useState<{ id: string; name: string } | null>(null);

  // 비활성화 가드 다이얼로그
  const [suspendDialogOpen, setSuspendDialogOpen] = useState(false);
  const [suspendTarget, setSuspendTarget] = useState<{ id: string; name: string } | null>(null);
  const [suspendWarning, setSuspendWarning] = useState<{
    approverTeamCount: number;
    pendingApprovalCount: number;
    pendingEduApprovalCount: number;
  } | null>(null);

  // 이력 이관 다이얼로그
  const [transferDialogOpen, setTransferDialogOpen] = useState(false);
  const [transferSource, setTransferSource] = useState<User | null>(null);
  const [transferTargetId, setTransferTargetId] = useState<string>('');
  const [transferSuspendOriginal, setTransferSuspendOriginal] = useState(true);
  const [transferResult, setTransferResult] = useState<any>(null);

  const { data: users = [], isLoading: usersLoading, isError: usersError, refetch: refetchUsers } = useQuery<User[]> ({
    queryKey: ['users'],
    queryFn: fetchUsers,
  });

  const { data: pendingUsers = [], isLoading: pendingLoading } = useQuery<User[]>({
    queryKey: ['pendingUsers'],
    queryFn: fetchPendingUsers,
  });

  const { data: teams = [], isLoading: teamsLoading } = useQuery<Team[]> ({
    queryKey: ['teams'],
    queryFn: fetchTeams,
  });

  // 모든 user mutation 후 invalidate해야 할 캐시 키 집합 — 누락 시 다른 화면에서 stale 표시
  // (TeamManagementPage가 ['teamData', selectedTeamId]·['allUsers'], 다른 곳이 ['users']·['pendingUsers'] 사용)
  const invalidateUserCaches = () => {
    queryClient.invalidateQueries({ queryKey: ['users'] });
    queryClient.invalidateQueries({ queryKey: ['allUsers'] });
    queryClient.invalidateQueries({ queryKey: ['pendingUsers'] });
    queryClient.invalidateQueries({ queryKey: ['teamData'] });
  };

  const roleMutation = useMutation({
    mutationFn: updateUserRole,
    onSuccess: () => {
      toast({ title: '성공', description: '사용자 역할이 변경되었습니다.' });
      invalidateUserCaches();
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message || '역할 변경에 실패했습니다.', variant: 'destructive' });
    }
  });

  const siteMutation = useMutation({
    mutationFn: updateUserSite,
    onSuccess: () => {
      toast({ title: '성공', description: '사용자의 소속 현장이 변경되었습니다.' });
      invalidateUserCaches();
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message || '현장 변경에 실패했습니다.', variant: 'destructive' });
    }
  });

  const educationTargetMutation = useMutation({
    mutationFn: updateEducationTarget,
    onSuccess: (data) => {
      const label = data?.isEducationTarget ? '교육 대상으로 설정' : '교육 대상에서 제외';
      toast({ title: label, description: `${data?.name || '사용자'} — 안전교육 현황 집계 반영됨` });
      invalidateUserCaches();
      queryClient.invalidateQueries({ queryKey: ['/api/admin/education-overview'] });
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message || '교육 대상 설정 실패', variant: 'destructive' });
    }
  });

  const deleteMutation = useMutation({
    mutationFn: deleteUser,
    onSuccess: (data: any) => {
      toast({ title: data?.softDeleted ? '비활성화 처리' : '성공', description: data?.message || '사용자가 삭제되었습니다.' });
      invalidateUserCaches();
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message || '사용자 삭제에 실패했습니다.', variant: 'destructive' });
    }
  });

  const approveMutation = useMutation({
    mutationFn: approveUser,
    onSuccess: () => {
      toast({ title: '성공', description: '사용자가 승인되었습니다.' });
      invalidateUserCaches();
      setApproveDialogOpen(false);
      setSelectedUserForApproval(null);
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message, variant: 'destructive' });
    }
  });

  const rejectMutation = useMutation({
    mutationFn: rejectUser,
    onSuccess: () => {
      toast({ title: '성공', description: '가입 요청이 거절되었습니다.' });
      invalidateUserCaches();
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message, variant: 'destructive' });
    }
  });

  const suspendMutation = useMutation({
    mutationFn: suspendUser,
    onSuccess: (result, variables) => {
      // 가드 트리거 (409): 다이얼로그에 경고 표시
      if (result.status === 409 && result.body?.requiresConfirmation) {
        setSuspendWarning(result.body.warning);
        return;
      }
      // 정상 처리됨
      toast({ title: '비활성화 완료', description: '사용자가 비활성화되었습니다.' });
      invalidateUserCaches();
      setSuspendDialogOpen(false);
      setSuspendTarget(null);
      setSuspendWarning(null);
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message, variant: 'destructive' });
    },
  });

  const activateMutation = useMutation({
    mutationFn: activateUser,
    onSuccess: () => {
      toast({ title: '재활성화 완료', description: '사용자가 다시 활성화되었습니다.' });
      invalidateUserCaches();
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message, variant: 'destructive' });
    },
  });

  const transferMutation = useMutation({
    mutationFn: transferHistory,
    onSuccess: (data) => {
      setTransferResult(data);
      toast({ title: '이력 이관 완료', description: `${data.from?.name} → ${data.to?.name}` });
      invalidateUserCaches();
    },
    onError: (error: Error) => {
      toast({ title: '이관 실패', description: error.message || '이력 이관 중 오류가 발생했습니다.', variant: 'destructive' });
    },
  });

  const passwordResetMutation = useMutation({
    mutationFn: resetPassword,
    onSuccess: (data) => {
      setTempPassword(data.tempPassword);
      toast({ title: '성공', description: '임시 비밀번호가 생성되었습니다.' });
    },
    onError: (error: Error) => {
      toast({ title: '오류', description: error.message, variant: 'destructive' });
    }
  });

  const handleRoleChange = (userId: string, role: Role) => {
    roleMutation.mutate({ userId, role });
  };

  const handleSiteChange = (userId: string, site: string) => {
    if (site === '전체') {
      // 전체 선택 시: site는 아산(기본), sites에 양쪽 모두 저장
      siteMutation.mutate({ userId, site: '아산', sites: '아산,화성' });
    } else {
      // 단일 사이트 선택 시: sites 초기화
      siteMutation.mutate({ userId, site, sites: '' });
    }
  };

  const handleDeleteUser = (userId: string, username: string) => {
    if (currentUser?.id === userId) {
      toast({ title: "오류", description: "현재 로그인된 관리자 계정은 삭제할 수 없습니다.", variant: "destructive" });
      return;
    }
    setDeleteTarget({ id: userId, name: username });
    setDeleteConfirmOpen(true);
  };

  const confirmDeleteUser = () => {
    if (deleteTarget) {
      deleteMutation.mutate(deleteTarget.id);
    }
    setDeleteConfirmOpen(false);
    setDeleteTarget(null);
  };

  const openApproveDialog = (user: User) => {
    setSelectedUserForApproval(user);
    setApprovalRole(Role.TEAM_LEADER);
    setApprovalTeamId('');
    setApprovalSite('');
    setApproveDialogOpen(true);
  };

  const handleApprove = () => {
    if (!selectedUserForApproval) return;
    approveMutation.mutate({
      userId: selectedUserForApproval.id,
      role: approvalRole,
      teamId: approvalTeamId ? parseInt(approvalTeamId, 10) : undefined,
      site: approvalSite || undefined
    });
  };

  const handleReject = (userId: string, username: string) => {
    setRejectTarget({ id: userId, name: username });
    setRejectConfirmOpen(true);
  };

  const confirmRejectUser = () => {
    if (rejectTarget) {
      rejectMutation.mutate(rejectTarget.id);
    }
    setRejectConfirmOpen(false);
    setRejectTarget(null);
  };

  // 비활성화 시작 (가드 검사 1차)
  const handleSuspend = (userId: string, name: string) => {
    if (currentUser?.id === userId) {
      toast({ title: '오류', description: '본인 계정은 비활성화할 수 없습니다.', variant: 'destructive' });
      return;
    }
    setSuspendTarget({ id: userId, name });
    setSuspendWarning(null);
    setSuspendDialogOpen(true);
    suspendMutation.mutate({ userId, force: false });
  };

  // 비활성화 강제 진행 (가드 우회)
  const confirmSuspendForce = () => {
    if (suspendTarget) {
      suspendMutation.mutate({ userId: suspendTarget.id, force: true });
    }
  };

  const handleActivate = (userId: string) => {
    activateMutation.mutate(userId);
  };

  const openTransferDialog = (user: User) => {
    setTransferSource(user);
    setTransferTargetId('');
    setTransferSuspendOriginal(true);
    setTransferResult(null);
    setTransferDialogOpen(true);
  };

  const handleTransferSubmit = () => {
    if (!transferSource || !transferTargetId) return;
    transferMutation.mutate({
      oldId: transferSource.id,
      newId: transferTargetId,
      suspendOriginal: transferSuspendOriginal,
    });
  };

  const openPasswordDialog = (user: User) => {
    setSelectedUserForPassword(user);
    setTempPassword('');
    setPasswordDialogOpen(true);
  };

  const handlePasswordReset = () => {
    if (!selectedUserForPassword) return;
    passwordResetMutation.mutate(selectedUserForPassword.id);
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    toast({ title: '복사됨', description: '클립보드에 복사되었습니다.' });
  };

  // 활성 사용자만 (PENDING·SUSPENDED 제외) — 전체 사용자 탭
  const filteredUsers = users.filter(user => {
    if (user.role === 'PENDING') return false;
    if ((user as any).status === 'SUSPENDED') return false;

    const teamMatch = selectedTeamId === 'all' || (user.teamId ? user.teamId === parseInt(selectedTeamId) : false);
    const searchMatch = searchTerm === '' ||
      user.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      user.username.toLowerCase().includes(searchTerm.toLowerCase());

    return teamMatch && searchMatch;
  });

  // 비활성 사용자 — 비활성 탭
  const suspendedUsers = users.filter(user => (user as any).status === 'SUSPENDED');

  // Sort filtered users
  const sortedUsers = [...filteredUsers].sort((a, b) => {
    if (sortBy === 'name') {
      return (a.name || '').localeCompare(b.name || '', 'ko-KR');
    } else if (sortBy === 'username') {
      return a.username.localeCompare(b.username);
    } else {
      // role
      return (ROLE_LABELS[a.role] || '').localeCompare(ROLE_LABELS[b.role] || '', 'ko-KR');
    }
  });

  // Pagination
  const totalPages = Math.ceil(sortedUsers.length / ITEMS_PER_PAGE);
  const paginatedUsers = sortedUsers.slice(
    (currentPage - 1) * ITEMS_PER_PAGE,
    currentPage * ITEMS_PER_PAGE
  );

  // Reset to page 1 when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedTeamId, searchTerm, sortBy]);

  if (usersLoading || teamsLoading) {
    return (
      <AdminPageLayout>
        <PageHeader
          title="사용자 관리"
          description="사용자 계정 생성, 수정, 삭제 및 권한 관리"
          icon={<Users className="h-6 w-6" />}
          backUrl="/admin-dashboard"
          backText="대시보드"
        />
        <Card>
          <CardContent className="pt-6">
            <div className="space-y-4">
              <div className="h-10 w-64 bg-muted rounded animate-pulse" />
              <div className="space-y-3">
                {[...Array(5)].map((_, i) => (
                  <div key={i} className="flex gap-4">
                    <div className="h-12 w-1/4 bg-muted rounded animate-pulse" />
                    <div className="h-12 w-1/4 bg-muted rounded animate-pulse" />
                    <div className="h-12 w-1/4 bg-muted rounded animate-pulse" />
                    <div className="h-12 w-1/4 bg-muted rounded animate-pulse" />
                  </div>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
      </AdminPageLayout>
    );
  }

  if (usersError) {
    return (
      <AdminPageLayout>
        <PageHeader
          title="사용자 관리"
          description="사용자 계정 생성, 수정, 삭제 및 권한 관리"
          icon={<Users className="h-6 w-6" />}
          backUrl="/admin-dashboard"
          backText="대시보드"
        />
        <Card>
          <CardContent className="pt-6">
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <AlertCircle className="h-12 w-12 text-destructive mb-4" />
              <h2 className="text-lg font-semibold mb-2">사용자 목록을 불러올 수 없습니다</h2>
              <p className="text-muted-foreground mb-4">네트워크 연결을 확인하고 다시 시도해주세요.</p>
              <Button onClick={() => refetchUsers()} variant="outline">다시 시도</Button>
            </div>
          </CardContent>
        </Card>
      </AdminPageLayout>
    );
  }

  return (
    <AdminPageLayout>
      <PageHeader
        title="사용자 관리"
        description="사용자 계정 생성, 수정, 삭제 및 권한 관리"
        icon={<Users className="h-6 w-6" />}
        backUrl="/admin-dashboard"
        backText="대시보드"
      />

      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <TabsList>
          <TabsTrigger value="all" className="gap-2">
            <Users className="h-4 w-4" />
            활성 사용자
          </TabsTrigger>
          <TabsTrigger value="pending" className="gap-2">
            <Clock className="h-4 w-4" />
            승인 대기
            {pendingUsers.length > 0 && (
              <Badge variant="destructive" className="ml-1">{pendingUsers.length}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="suspended" className="gap-2">
            <UserMinus className="h-4 w-4" />
            비활성 사용자
            {suspendedUsers.length > 0 && (
              <Badge variant="secondary" className="ml-1">{suspendedUsers.length}</Badge>
            )}
          </TabsTrigger>
        </TabsList>

        {/* 승인 대기 탭 */}
        <TabsContent value="pending">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Clock className="h-5 w-5" />
                승인 대기 사용자
              </CardTitle>
            </CardHeader>
            <CardContent>
              {pendingLoading ? (
                <div className="space-y-3">
                  {[...Array(3)].map((_, i) => (
                    <div key={i} className="h-16 bg-muted rounded animate-pulse" />
                  ))}
                </div>
              ) : pendingUsers.length === 0 ? (
                <EmptyState
                  icon={UserCheck}
                  title="승인 대기 중인 사용자가 없습니다"
                  description="모든 가입 요청이 처리되었습니다."
                />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>사용자명</TableHead>
                      <TableHead>이름</TableHead>
                      <TableHead>이메일</TableHead>
                      <TableHead>가입일</TableHead>
                      <TableHead className="text-right">작업</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pendingUsers.map((user) => (
                      <TableRow key={user.id}>
                        <TableCell className="font-medium">{user.username}</TableCell>
                        <TableCell>{user.name}</TableCell>
                        <TableCell className="text-muted-foreground">{user.email}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {user.createdAt ? new Date(user.createdAt).toLocaleDateString('ko-KR') : '-'}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex gap-2 justify-end">
                            <Button
                              variant="default"
                              size="sm"
                              onClick={() => openApproveDialog(user)}
                              className="gap-1"
                            >
                              <UserCheck className="h-4 w-4" />
                              승인
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              onClick={() => handleReject(user.id, user.name || user.username)}
                              className="gap-1"
                            >
                              <UserX className="h-4 w-4" />
                              거절
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* 전체 사용자 탭 */}
        <TabsContent value="all">
          <Card>
            <CardContent className="pt-6">
              <div className="mb-4 flex flex-col sm:flex-row gap-3">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    placeholder="이름 또는 사용자명으로 검색..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-9"
                  />
                </div>
                <Select value={selectedTeamId} onValueChange={setSelectedTeamId}>
                  <SelectTrigger className="w-full sm:w-[200px]">
                    <SelectValue placeholder="팀별로 보기" />
                  </SelectTrigger>
                  <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                    <SelectItem value="all">모든 팀</SelectItem>
                    {teams.map(team => (
                      <SelectItem key={team.id} value={String(team.id)}>{team.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={sortBy} onValueChange={(value) => setSortBy(value as 'name' | 'username' | 'role')}>
                  <SelectTrigger className="w-full sm:w-[200px]">
                    <SelectValue placeholder="정렬 기준" />
                  </SelectTrigger>
                  <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                    <SelectItem value="name">이름순</SelectItem>
                    <SelectItem value="username">사용자명순</SelectItem>
                    <SelectItem value="role">권한순</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {sortedUsers.length === 0 ? (
                <EmptyState
                  icon={Users}
                  title={searchTerm ? "검색 결과가 없습니다" : "사용자가 없습니다"}
                  description={searchTerm
                    ? `"${searchTerm}"에 대한 검색 결과가 없습니다. 다른 검색어를 입력해보세요.`
                    : "등록된 사용자가 없습니다."
                  }
                />
              ) : (
                <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>사용자명</TableHead>
                        <TableHead>이름</TableHead>
                        <TableHead>현장</TableHead>
                        <TableHead>권한</TableHead>
                        <TableHead className="text-center" title="안전교육 현황 집계에 포함 여부">교육 대상</TableHead>
                        <TableHead className="text-right">작업</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {paginatedUsers.map((user) => (
                        <TableRow key={user.id}>
                          <TableCell>{user.username}</TableCell>
                          <TableCell>{user.name}</TableCell>
                          <TableCell>
                            <Select value={user.sites ? '전체' : (user.site || '')} onValueChange={(newSite) => handleSiteChange(user.id, newSite)} disabled={siteMutation.isPending}>
                              <SelectTrigger className="w-[120px]">
                                <SelectValue placeholder="현장 선택" />
                              </SelectTrigger>
                              <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                                {SITES.map(site => (
                                  <SelectItem key={site} value={site}>{site}</SelectItem>
                                ))}
                                <SelectItem value="전체">전체</SelectItem>
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell>
                            <Select value={user.role} onValueChange={(newRole) => handleRoleChange(user.id, newRole as Role)} disabled={roleMutation.isPending}>
                              <SelectTrigger className="w-[180px]">
                                <SelectValue placeholder="역할 선택" />
                              </SelectTrigger>
                              <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                                {Object.entries(ROLE_LABELS)
                                  .filter(([role]) => role !== 'PENDING')
                                  .map(([role, label]) => (
                                    <SelectItem key={role} value={role}>{label}</SelectItem>
                                  ))}
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell className="text-center">
                            <div className="flex items-center justify-center gap-2" title={(user as any).isEducationTarget === false ? '안전교육 현황에서 제외됨' : '안전교육 현황에 포함됨'}>
                              <Switch
                                checked={(user as any).isEducationTarget !== false}
                                onCheckedChange={(checked) => educationTargetMutation.mutate({ userId: user.id, isEducationTarget: checked })}
                                disabled={educationTargetMutation.isPending}
                              />
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {(user as any).isEducationTarget === false ? '제외' : '포함'}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex gap-2 justify-end">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => openPasswordDialog(user)}
                                title="비밀번호 초기화"
                              >
                                <Key className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => openTransferDialog(user)}
                                disabled={currentUser?.id === user.id}
                                title="이력 이관 (교육 진도·평가·수료증을 다른 계정으로 이관)"
                                className="gap-1"
                              >
                                <ArrowLeftRight className="h-4 w-4" />
                                이관
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => handleSuspend(user.id, user.name || user.username)}
                                disabled={currentUser?.id === user.id || suspendMutation.isPending}
                                title="비활성화 (데이터 보존)"
                                className="gap-1"
                              >
                                <UserMinus className="h-4 w-4" />
                                비활성화
                              </Button>
                              <Button
                                variant="destructive"
                                size="sm"
                                onClick={() => handleDeleteUser(user.id, user.username)}
                                disabled={currentUser?.id === user.id}
                              >
                                삭제
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>

                  {/* Pagination */}
                  {totalPages > 1 && (
                    <div className="flex justify-center mt-6">
                      <Pagination>
                        <PaginationContent>
                          <PaginationItem>
                            <PaginationPrevious
                              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                              className={currentPage === 1 ? "pointer-events-none opacity-50" : "cursor-pointer"}
                            />
                          </PaginationItem>
                          {Array.from({ length: totalPages }, (_, i) => i + 1).map((page) => (
                            <PaginationItem key={page}>
                              <PaginationLink
                                onClick={() => setCurrentPage(page)}
                                isActive={currentPage === page}
                                className="cursor-pointer"
                              >
                                {page}
                              </PaginationLink>
                            </PaginationItem>
                          ))}
                          <PaginationItem>
                            <PaginationNext
                              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                              className={currentPage === totalPages ? "pointer-events-none opacity-50" : "cursor-pointer"}
                            />
                          </PaginationItem>
                        </PaginationContent>
                      </Pagination>
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* 비활성 사용자 탭 */}
        <TabsContent value="suspended">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <UserMinus className="h-5 w-5" />
                비활성 사용자
              </CardTitle>
            </CardHeader>
            <CardContent>
              {suspendedUsers.length === 0 ? (
                <EmptyState
                  icon={UserMinus}
                  title="비활성 사용자가 없습니다"
                  description="모든 사용자가 활성 상태입니다."
                />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>사용자명</TableHead>
                      <TableHead>이름</TableHead>
                      <TableHead>현장</TableHead>
                      <TableHead>권한</TableHead>
                      <TableHead className="text-right">작업</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {suspendedUsers.map((user) => (
                      <TableRow key={user.id} className="opacity-60">
                        <TableCell className="font-medium">{user.username}</TableCell>
                        <TableCell>{user.name}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {user.sites ? '전체' : (user.site || '-')}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {ROLE_LABELS[user.role as keyof typeof ROLE_LABELS] || user.role}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex gap-2 justify-end">
                            <Button
                              variant="default"
                              size="sm"
                              onClick={() => handleActivate(user.id)}
                              disabled={activateMutation.isPending}
                              className="gap-1"
                            >
                              <RotateCcw className="h-4 w-4" />
                              재활성화
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              onClick={() => handleDeleteUser(user.id, user.username)}
                            >
                              삭제
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* 이력 이관 다이얼로그 */}
      <Dialog
        open={transferDialogOpen}
        onOpenChange={(open) => {
          setTransferDialogOpen(open);
          if (!open) {
            setTransferSource(null);
            setTransferTargetId('');
            setTransferResult(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>이력 이관</DialogTitle>
            <DialogDescription>
              {transferSource?.name || transferSource?.username}님의 교육 진도·평가·수료증을 다른 계정으로 이관합니다.
            </DialogDescription>
          </DialogHeader>

          {transferResult ? (
            /* 이관 결과 표시 */
            <div className="space-y-3 py-2">
              <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-1">
                <div className="font-medium mb-2">
                  {transferResult.from?.name} → {transferResult.to?.name}
                </div>
                <div className="text-muted-foreground space-y-0.5">
                  <div>• 교육 진도 이관: {transferResult.transferred?.progressMoved}건 (병합 {transferResult.transferred?.progressMerged}건)</div>
                  <div>• 평가 기록: {transferResult.transferred?.assessments}건</div>
                  <div>• 수료증 이관: {transferResult.transferred?.certsMoved}건 (기존 수료증 유지: {transferResult.transferred?.certsSkipped}건)</div>
                  {transferResult.transferred?.suspended && (
                    <div className="text-amber-600">• 원본 계정 비활성화 처리됨</div>
                  )}
                </div>
              </div>
              <Button className="w-full" onClick={() => setTransferDialogOpen(false)}>확인</Button>
            </div>
          ) : (
            /* 입력 폼 */
            <div className="space-y-4">
              <div>
                <Label className="text-sm">이관 대상 계정</Label>
                <Select value={transferTargetId} onValueChange={setTransferTargetId}>
                  <SelectTrigger>
                    <SelectValue placeholder="대상 계정을 선택하세요" />
                  </SelectTrigger>
                  <SelectContent className="max-h-[300px]">
                    {users
                      .filter(u => u.id !== transferSource?.id && u.role !== 'PENDING' && (u as any).status !== 'SUSPENDED')
                      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ko-KR'))
                      .map(u => (
                        <SelectItem key={u.id} value={u.id}>
                          {u.name || u.username} ({u.username}) — {ROLE_LABELS[u.role as keyof typeof ROLE_LABELS] || u.role}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground mt-1">
                  가입대기·비활성 계정은 대상에서 제외됩니다.
                </p>
              </div>

              <div className="flex items-start gap-2 rounded-lg border p-3">
                <input
                  type="checkbox"
                  id="suspend-original"
                  checked={transferSuspendOriginal}
                  onChange={(e) => setTransferSuspendOriginal(e.target.checked)}
                  className="mt-0.5"
                />
                <Label htmlFor="suspend-original" className="text-sm cursor-pointer">
                  이관 후 원본 계정({transferSource?.name || transferSource?.username})을 비활성화
                  <p className="text-xs text-muted-foreground font-normal mt-0.5">
                    데이터는 유지되고 로그인만 차단됩니다. 필요 시 재활성화 가능.
                  </p>
                </Label>
              </div>

              <div className="rounded-lg bg-blue-50 border border-blue-200 p-3 text-xs text-blue-900 space-y-1">
                <div className="font-medium">이관 규칙</div>
                <div>• 교육 진도: 대상에 같은 코스가 있으면 진도가 큰 쪽 유지</div>
                <div>• 수료증: 대상에 같은 코스 수료증이 있으면 기존 것 유지 (중복 방지)</div>
                <div>• TBM 서명·문서 작성 이력은 이관하지 않습니다 (감사 추적용)</div>
              </div>

              <DialogFooter>
                <Button variant="outline" onClick={() => setTransferDialogOpen(false)}>취소</Button>
                <Button
                  onClick={handleTransferSubmit}
                  disabled={!transferTargetId || transferMutation.isPending}
                >
                  {transferMutation.isPending ? '이관 중...' : '이관 실행'}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 비활성화 가드 다이얼로그 */}
      <AlertDialog
        open={suspendDialogOpen}
        onOpenChange={(open) => {
          setSuspendDialogOpen(open);
          if (!open) {
            setSuspendTarget(null);
            setSuspendWarning(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {suspendWarning ? '비활성화 전 확인 필요' : '사용자 비활성화'}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                {!suspendWarning && suspendMutation.isPending && (
                  <p>{suspendTarget?.name}님의 비활성화 가능 여부를 확인 중입니다...</p>
                )}
                {suspendWarning && (
                  <>
                    <p className="font-medium text-foreground">
                      {suspendTarget?.name}님은 다음 항목에 영향을 줍니다:
                    </p>
                    <ul className="list-disc list-inside text-sm space-y-1">
                      {suspendWarning.approverTeamCount > 0 && (
                        <li>
                          <span className="font-semibold">{suspendWarning.approverTeamCount}개 팀</span>의 결재자로 지정되어 있음
                        </li>
                      )}
                      {suspendWarning.pendingApprovalCount > 0 && (
                        <li>
                          처리 대기 중인 <span className="font-semibold">월별 결재 {suspendWarning.pendingApprovalCount}건</span>
                        </li>
                      )}
                      {suspendWarning.pendingEduApprovalCount > 0 && (
                        <li>
                          처리 대기 중인 <span className="font-semibold">교육 결재 {suspendWarning.pendingEduApprovalCount}건</span>
                        </li>
                      )}
                    </ul>
                    <p className="text-sm text-muted-foreground pt-2">
                      비활성화하면 해당 결재 흐름이 막힐 수 있습니다.
                      먼저 다른 결재자로 변경하거나 결재를 처리한 후 진행하는 것을 권장합니다.
                    </p>
                    <p className="text-sm font-medium text-destructive">
                      그래도 강제로 비활성화하시겠습니까?
                    </p>
                  </>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>취소</AlertDialogCancel>
            {suspendWarning && (
              <AlertDialogAction
                onClick={confirmSuspendForce}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                강제 비활성화
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 승인 다이얼로그 */}
      <Dialog open={approveDialogOpen} onOpenChange={setApproveDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>사용자 승인</DialogTitle>
            <DialogDescription>
              {selectedUserForApproval?.name || selectedUserForApproval?.username}님의 가입을 승인하고 역할을 지정합니다.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">역할 선택</label>
              <Select value={approvalRole} onValueChange={(value) => setApprovalRole(value as Role)}>
                <SelectTrigger>
                  <SelectValue placeholder="역할 선택" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(ROLE_LABELS)
                    .filter(([role]) => role !== 'PENDING')
                    .map(([role, label]) => (
                      <SelectItem key={role} value={role}>{label}</SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">현장 선택</label>
              <Select value={approvalSite} onValueChange={setApprovalSite}>
                <SelectTrigger>
                  <SelectValue placeholder="현장 선택 (선택사항)" />
                </SelectTrigger>
                <SelectContent>
                  {SITES.map(site => (
                    <SelectItem key={site} value={site}>{site}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">팀 선택</label>
              <Select value={approvalTeamId} onValueChange={setApprovalTeamId}>
                <SelectTrigger>
                  <SelectValue placeholder="팀 선택 (선택사항)" />
                </SelectTrigger>
                <SelectContent>
                  {teams.map(team => (
                    <SelectItem key={team.id} value={String(team.id)}>{team.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setApproveDialogOpen(false)}>
              취소
            </Button>
            <Button onClick={handleApprove} disabled={approveMutation.isPending}>
              {approveMutation.isPending ? '처리 중...' : '승인'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 비밀번호 리셋 다이얼로그 */}
      <Dialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>비밀번호 초기화</DialogTitle>
            <DialogDescription>
              {selectedUserForPassword?.name || selectedUserForPassword?.username}님의 비밀번호를 초기화합니다.
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            {tempPassword ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  임시 비밀번호가 생성되었습니다. 사용자에게 전달해주세요.
                </p>
                <div className="flex items-center gap-2 p-3 bg-muted rounded-md">
                  <code className="flex-1 font-mono text-lg">{tempPassword}</code>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => copyToClipboard(tempPassword)}
                    title="복사"
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  사용자는 로그인 후 비밀번호를 변경하도록 안내해주세요.
                </p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                임시 비밀번호가 생성되며, 사용자에게 전달해야 합니다.
              </p>
            )}
          </div>
          <DialogFooter>
            {tempPassword ? (
              <Button onClick={() => setPasswordDialogOpen(false)}>
                확인
              </Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => setPasswordDialogOpen(false)}>
                  취소
                </Button>
                <Button onClick={handlePasswordReset} disabled={passwordResetMutation.isPending}>
                  {passwordResetMutation.isPending ? '처리 중...' : '비밀번호 초기화'}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* 사용자 삭제 확인 다이얼로그 */}
      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>사용자 삭제</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.name} 사용자를 정말로 삭제하시겠습니까? 이 작업은 되돌릴 수 없습니다.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>취소</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDeleteUser} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              삭제
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 가입 거절 확인 다이얼로그 */}
      <AlertDialog open={rejectConfirmOpen} onOpenChange={setRejectConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>가입 요청 거절</AlertDialogTitle>
            <AlertDialogDescription>
              {rejectTarget?.name}님의 가입 요청을 거절하시겠습니까? 계정이 삭제됩니다.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>취소</AlertDialogCancel>
            <AlertDialogAction onClick={confirmRejectUser} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              거절
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AdminPageLayout>
  );
}