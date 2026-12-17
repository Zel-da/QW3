import React, { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AdminPageLayout, PageHeader } from '@/components/admin';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SearchableSelect, type SearchableSelectOption } from '@/components/ui/SearchableSelect';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/hooks/use-toast';
import { useConfirm } from '@/hooks/useConfirm';
import { Search, Users as UsersIcon, Building2 } from 'lucide-react';
import { Pagination, PaginationContent, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination';
import type { User, Team } from '@shared/schema';
import { LoadingSpinner } from '@/components/LoadingSpinner';
import { EmptyState } from '@/components/EmptyState';
import { apiRequest } from '@/lib/queryClient';

const fetchAllTeams = async (includeInactive = false): Promise<Team[]> => {
  const res = await fetch(`/api/teams${includeInactive ? '?includeInactive=1' : ''}`);
  if (!res.ok) throw new Error('Failed to fetch teams');
  return res.json();
};

const fetchTeams = async (site: string, includeInactive = false): Promise<Team[]> => {
  const params = new URLSearchParams({ site });
  if (includeInactive) params.set('includeInactive', '1');
  const res = await fetch(`/api/teams?${params}`);
  if (!res.ok) throw new Error('Failed to fetch teams');
  return res.json();
};

const reactivateTeam = async (teamId: number) => {
  const res = await apiRequest('PUT', `/api/teams/${teamId}/reactivate`);
  return res.json();
};

const fetchTeamData = async (teamId: number) => {
  const res = await fetch(`/api/teams/${teamId}`); // Assuming an endpoint to get team details including leader
  if (!res.ok) throw new Error('Failed to fetch team data');
  return res.json();
};

const fetchAllUsers = async (): Promise<User[]> => {
  const res = await fetch('/api/users');
  if (!res.ok) throw new Error('Failed to fetch all users');
  return res.json();
};

const fetchTeamMembers = async (teamId: number) => {
  const res = await fetch(`/api/teams/${teamId}/team-members`);
  if (!res.ok) throw new Error('Failed to fetch team members');
  return res.json();
};

const addTeamMember = async ({ teamId, name, position }: { teamId: number; name: string; position?: string }) => {
  const res = await apiRequest('POST', `/api/teams/${teamId}/team-members`, { name, position });
  return res.json();
};

const deleteTeamMember = async ({ teamId, memberId }: { teamId: number; memberId: string }) => {
  await apiRequest('DELETE', `/api/teams/${teamId}/team-members/${memberId}`);
};

const updateTeamMember = async ({ teamId, memberId, name, position }: { teamId: number; memberId: number; name: string; position?: string }) => {
  const res = await apiRequest('PUT', `/api/teams/${teamId}/team-members/${memberId}`, { name, position });
  return res.json();
};

const createTeam = async ({ name, site, departmentId }: { name: string; site: string; departmentId?: number | null }) => {
  const res = await apiRequest('POST', '/api/teams', { name, site, departmentId: departmentId ?? null });
  return res.json();
};

const fetchDepartments = async (site?: string) => {
  const params = site ? `?site=${encodeURIComponent(site)}` : '';
  const res = await fetch(`/api/departments${params}`);
  if (!res.ok) throw new Error('부서 조회 실패');
  return res.json();
};

const createTeamsBulk = async ({ site, teamNames }: { site: string; teamNames: string[] }) => {
  const res = await apiRequest('POST', '/api/teams/bulk', { site, teamNames });
  return res.json();
};

const updateTeam = async ({ teamId, name, site, departmentId }: { teamId: number; name?: string; site?: string; departmentId?: number | null }) => {
  const body: any = {};
  if (name !== undefined) body.name = name;
  if (site !== undefined) body.site = site;
  if (departmentId !== undefined) body.departmentId = departmentId;
  const res = await apiRequest('PUT', `/api/teams/${teamId}`, body);
  return res.json();
};

// 팀 비활성화 — 그 시점 팀 이름을 과거 TBM·월별결재에 스냅샷 저장 후 isActive=false
// (DELETE 기존 엔드포인트는 호환성 유지 위해 보존, 신규 플로우는 /deactivate 사용)
const deleteTeam = async (teamId: number) => {
  const res = await apiRequest('PUT', `/api/teams/${teamId}/deactivate`);
  return res.json();
};

const fetchDeactivatePreview = async (teamId: number) => {
  const res = await fetch(`/api/teams/${teamId}/deactivate-preview`, { credentials: 'include' });
  if (!res.ok) throw new Error('미리보기 조회 실패');
  return res.json() as Promise<{
    team: { id: number; name: string; site: string | null; isActive: boolean };
    reportCount: number;
    approvalCount: number;
    pendingApprovalCount: number;
    memberCount: number;
    teamMemberCount: number;
  }>;
};

const addUserToTeam = async ({ teamId, userId }: { teamId: number; userId: string }) => {
  const res = await apiRequest('POST', `/api/teams/${teamId}/members`, { userId });
  return res.json();
};

const removeUserFromTeam = async ({ teamId, userId }: { teamId: number; userId: string }) => {
  await apiRequest('DELETE', `/api/teams/${teamId}/members/${userId}`);
};

const setTeamLeader = async ({ teamId, userId }: { teamId: number; userId: string }) => {
  const res = await apiRequest('PUT', `/api/teams/${teamId}/leader`, { userId });
  return res.json();
};

const setTeamApprover = async ({ teamId, userId }: { teamId: number; userId: string | null }) => {
  const res = await apiRequest('PUT', `/api/teams/${teamId}/approver`, { userId });
  return res.json();
};

export default function TeamManagementPage() {
  const { user: currentUser, isLoading: authLoading } = useAuth();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const confirm = useConfirm();

  const [selectedTeamId, setSelectedTeamId] = useState<number | null>(null);
  const [selectedUser, setSelectedUser] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberPosition, setNewMemberPosition] = useState('');

  // Team CRUD states
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamSite, setNewTeamSite] = useState<string>('아산');
  const [newTeamDeptId, setNewTeamDeptId] = useState<string>(''); // 큰 분류(부서) — 빈 문자열 = 미지정
  const [bulkTeamsText, setBulkTeamsText] = useState('');
  const [bulkTeamsSite, setBulkTeamsSite] = useState<string>('화성');
  const [isEditingTeam, setIsEditingTeam] = useState(false);
  const [editTeamName, setEditTeamName] = useState('');
  const [editTeamSite, setEditTeamSite] = useState('');
  const [editTeamDeptId, setEditTeamDeptId] = useState<string>('');

  // Team selection filter
  const [selectedSiteFilter, setSelectedSiteFilter] = useState<string>('아산');
  const [showInactive, setShowInactive] = useState(false);

  const ITEMS_PER_PAGE = 10;

  // Set initial team selection
  useEffect(() => {
    if ((currentUser?.role === 'TEAM_LEADER' || currentUser?.role === 'EXECUTIVE_LEADER') && currentUser.teamId) {
      setSelectedTeamId(currentUser.teamId);
    }
  }, [currentUser]);

  // Queries
  const { data: teams = [], isLoading: teamsLoading } = useQuery<Team[]>({
    queryKey: ['teams', currentUser?.role === 'ADMIN' ? 'all' : currentUser?.site, showInactive],
    queryFn: () => currentUser?.role === 'ADMIN'
      ? fetchAllTeams(showInactive)
      : fetchTeams(currentUser!.site!, showInactive),
    enabled: !!currentUser,
  });

  const { data: teamData, isLoading: teamDataLoading } = useQuery<Team & { members: User[] }>({
    queryKey: ['teamData', selectedTeamId],
    queryFn: () => fetchTeamData(selectedTeamId!),
    enabled: !!selectedTeamId,
    staleTime: 5 * 60 * 1000, // 5분 캐시 (Neon Compute 절약)
  });

  const { data: allUsers = [], isLoading: usersLoading } = useQuery<User[]>({
    queryKey: ['allUsers'],
    queryFn: fetchAllUsers,
    enabled: currentUser?.role === 'ADMIN' || currentUser?.role === 'SAFETY_TEAM' || currentUser?.role === 'TEAM_LEADER' || currentUser?.role === 'EXECUTIVE_LEADER',
    staleTime: 5 * 60 * 1000, // 5분 캐시 (Neon Compute 절약)
  });

  const { data: teamMembers = [], isLoading: teamMembersLoading } = useQuery<any[]>({
    queryKey: ['teamMembers', selectedTeamId],
    queryFn: () => fetchTeamMembers(selectedTeamId!),
    enabled: !!selectedTeamId,
  });

  // 부서(큰 분류) 목록 — 팀 생성 시 선택용
  const { data: allDepartments = [] } = useQuery<Array<{ id: number; name: string; site: string; displayOrder: number }>>({
    queryKey: ['departments', 'all'],
    queryFn: () => fetchDepartments(),
    enabled: currentUser?.role === 'ADMIN',
    staleTime: 5 * 60 * 1000,
  });

  // Mutations
  const addMutation = useMutation({ mutationFn: addUserToTeam,
    onSuccess: () => {
      toast({ title: '성공', description: '사용자가 팀에 추가되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamData', selectedTeamId] });
      queryClient.invalidateQueries({ queryKey: ['allUsers'] });
      setSelectedUser(null);
    },
    onError: (error: any) => {
      toast({ title: '오류', description: error.response?.data?.message || error.message || '사용자 추가에 실패했습니다.', variant: 'destructive' });
    }
  });

  const removeMutation = useMutation({ mutationFn: removeUserFromTeam,
    onSuccess: () => {
      toast({ title: '성공', description: '사용자가 팀에서 삭제되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamData', selectedTeamId] });
      queryClient.invalidateQueries({ queryKey: ['allUsers'] });
    },
    onError: (error: any) => {
      toast({ title: '오류', description: error.response?.data?.message || error.message || '사용자 삭제에 실패했습니다.', variant: 'destructive' });
    }
  });

  const leaderMutation = useMutation({ mutationFn: setTeamLeader,
    onSuccess: () => {
      toast({ title: '성공', description: '팀장이 지정되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamData', selectedTeamId] });
    },
    onError: (error: any) => {
      toast({ title: '오류', description: error.response?.data?.message || error.message || '팀장 지정에 실패했습니다.', variant: 'destructive' });
    }
  });

  const approverMutation = useMutation({ mutationFn: setTeamApprover,
    onSuccess: () => {
      toast({ title: '성공', description: '결재자가 지정되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamData', selectedTeamId] });
    },
    onError: (error: any) => {
      toast({ title: '오류', description: error.response?.data?.message || error.message || '결재자 지정에 실패했습니다.', variant: 'destructive' });
    }
  });

  const addMemberMutation = useMutation({ mutationFn: addTeamMember,
    onSuccess: () => {
      toast({ title: '성공', description: '팀원이 추가되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamMembers', selectedTeamId] });
      setNewMemberName('');
      setNewMemberPosition('');
    },
    onError: (error: any) => {
      console.error('팀원 추가 에러:', error);
      toast({
        title: '오류',
        description: error.response?.data?.message || error.message || '팀원 추가에 실패했습니다.',
        variant: 'destructive'
      });
    }
  });

  const deleteMemberMutation = useMutation({ mutationFn: deleteTeamMember,
    onSuccess: () => {
      toast({ title: '성공', description: '팀원이 삭제되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamMembers', selectedTeamId] });
    }
  });

  const updateMemberMutation = useMutation({ mutationFn: updateTeamMember,
    onSuccess: () => {
      toast({ title: '성공', description: '팀원 정보가 수정되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teamMembers', selectedTeamId] });
    }
  });

  // 현재 선택된 팀이 열처리 팀인지 판단
  const selectedTeamData = teams?.find(t => t.id === selectedTeamId);
  const isHeatTreatTeam = selectedTeamData?.name?.includes('열처리') || false;

  // Team CRUD mutations
  const createTeamMutation = useMutation({ mutationFn: createTeam,
    onSuccess: () => {
      toast({ title: '성공', description: '팀이 생성되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teams'] });
      setNewTeamName('');
      setNewTeamSite('아산');
      setNewTeamDeptId('');
    },
    onError: (error: any) => {
      toast({
        title: '오류',
        description: error.message || '팀 생성에 실패했습니다.',
        variant: 'destructive'
      });
    }
  });

  const createTeamsBulkMutation = useMutation({ mutationFn: createTeamsBulk,
    onSuccess: (data) => {
      toast({ title: '성공', description: data.message || '팀들이 생성되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teams'] });
      setBulkTeamsText('');
    },
    onError: (error: any) => {
      toast({
        title: '오류',
        description: error.message || '팀 대량 생성에 실패했습니다.',
        variant: 'destructive'
      });
    }
  });

  const updateTeamMutation = useMutation({ mutationFn: updateTeam,
    onSuccess: () => {
      toast({ title: '성공', description: '팀 정보가 수정되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teams'] });
      queryClient.invalidateQueries({ queryKey: ['teamData', selectedTeamId] });
      setIsEditingTeam(false);
    },
    onError: (error: any) => {
      toast({
        title: '오류',
        description: error.message || '팀 정보 수정에 실패했습니다.',
        variant: 'destructive'
      });
    }
  });

  const deleteTeamMutation = useMutation({ mutationFn: deleteTeam,
    onSuccess: async () => {
      await queryClient.cancelQueries({ queryKey: ['teamData'] });
      queryClient.removeQueries({ queryKey: ['teamData', selectedTeamId] });
      toast({ title: '성공', description: '팀이 비활성화되었습니다. 데이터는 유지됩니다.' });
      queryClient.invalidateQueries({ queryKey: ['teams'] });
      setSelectedTeamId(null);
    },
    onError: (error: any) => {
      toast({
        title: '오류',
        description: error.message || '팀 비활성화에 실패했습니다.',
        variant: 'destructive'
      });
    }
  });

  const reactivateTeamMutation = useMutation({ mutationFn: reactivateTeam,
    onSuccess: () => {
      toast({ title: '성공', description: '팀이 재활성화되었습니다.' });
      queryClient.invalidateQueries({ queryKey: ['teams'] });
    },
    onError: (error: any) => {
      toast({
        title: '오류',
        description: error.message || '팀 재활성화에 실패했습니다.',
        variant: 'destructive'
      });
    }
  });

  // Handlers
  const handleAddUser = () => {
    if (selectedUser && selectedTeamId) {
      addMutation.mutate({ teamId: selectedTeamId, userId: selectedUser });
    }
  };

  const handleRemoveUser = (userId: string) => {
    if (selectedTeamId) {
      removeMutation.mutate({ teamId: selectedTeamId, userId });
    }
  };

  const handleSetLeader = (userId: string) => {
    if (selectedTeamId) {
      leaderMutation.mutate({ teamId: selectedTeamId, userId });
    }
  };

  const handleSetApprover = (userId: string | null) => {
    if (selectedTeamId) {
      approverMutation.mutate({ teamId: selectedTeamId, userId });
    }
  };

  const handleAddMember = () => {
    const trimmedName = newMemberName.trim();

    // 검증: 이름이 비어있는지 확인
    if (!trimmedName) {
      toast({
        title: '이름 입력 필수',
        description: '팀원 이름을 입력해주세요.',
        variant: 'destructive',
      });
      return;
    }

    // 검증: 이름 최소 길이 확인
    if (trimmedName.length < 2) {
      toast({
        title: '이름 입력 오류',
        description: '이름은 최소 2자 이상이어야 합니다.',
        variant: 'destructive',
      });
      return;
    }

    if (selectedTeamId) {
      addMemberMutation.mutate({ teamId: selectedTeamId, name: trimmedName, position: newMemberPosition.trim() || undefined });
    }
  };

  const handleDeleteMember = (memberId: string) => {
    if (selectedTeamId) {
      deleteMemberMutation.mutate({ teamId: selectedTeamId, memberId });
    }
  };

  // Team CRUD handlers
  const handleCreateTeam = () => {
    const trimmedName = newTeamName.trim();

    // 검증: 팀명이 비어있는지 확인
    if (!trimmedName) {
      toast({
        title: '팀명 입력 필수',
        description: '팀명을 입력해주세요.',
        variant: 'destructive',
      });
      return;
    }

    // 검증: 사이트가 선택되었는지 확인
    if (!newTeamSite) {
      toast({
        title: '사이트 선택 필수',
        description: '사이트를 선택해주세요.',
        variant: 'destructive',
      });
      return;
    }

    // 검증: 중복 팀명 확인 (같은 사이트 내에서)
    const isDuplicate = teams.some(
      team => team.name.toLowerCase() === trimmedName.toLowerCase() &&
              team.site === newTeamSite
    );

    if (isDuplicate) {
      toast({
        title: '중복된 팀명',
        description: `"${trimmedName}"는 이미 ${newTeamSite}에 존재하는 팀명입니다.`,
        variant: 'destructive',
      });
      return;
    }

    createTeamMutation.mutate({
      name: trimmedName,
      site: newTeamSite,
      departmentId: newTeamDeptId ? parseInt(newTeamDeptId) : null,
    });
  };

  const handleBulkCreate = () => {
    const teamNames = bulkTeamsText
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0);

    if (teamNames.length > 0 && bulkTeamsSite) {
      createTeamsBulkMutation.mutate({ site: bulkTeamsSite, teamNames });
    }
  };

  const handleStartEditTeam = () => {
    if (teamData) {
      setEditTeamName(teamData.name);
      setEditTeamSite(teamData.site || '아산');
      setEditTeamDeptId((teamData as any).departmentId != null ? String((teamData as any).departmentId) : '');
      setIsEditingTeam(true);
    }
  };

  const handleSaveTeamEdit = () => {
    if (selectedTeamId && (editTeamName.trim() || editTeamSite)) {
      updateTeamMutation.mutate({
        teamId: selectedTeamId,
        name: editTeamName.trim() || undefined,
        site: editTeamSite || undefined,
        departmentId: editTeamDeptId ? parseInt(editTeamDeptId) : null,
      });
    }
  };

  const handleCancelTeamEdit = () => {
    setIsEditingTeam(false);
    setEditTeamName('');
    setEditTeamSite('');
    setEditTeamDeptId('');
  };

  const handleDeleteTeam = async () => {
    if (!selectedTeamId || !teamData) return;
    // 영향 미리보기 — 과거 데이터 건수 안내
    let preview;
    try {
      preview = await fetchDeactivatePreview(selectedTeamId);
    } catch {
      preview = null;
    }
    const detailLines = preview
      ? [
          `과거 TBM: ${preview.reportCount}건 — 팀 이름 "${preview.team.name}" 스냅샷으로 보존`,
          `과거 월별결재: ${preview.approvalCount}건 (대기 중 ${preview.pendingApprovalCount}건) — 팀 이름 스냅샷으로 보존`,
          `소속 사용자(User 계정): ${preview.memberCount}명 — 팀 소속 해제`,
          `팀원(TeamMember): ${preview.teamMemberCount}명 — 해제`,
        ].join('\n')
      : '';
    const ok = await confirm({
      title: `"${teamData.name}" 팀 비활성화`,
      description:
`이 팀을 비활성화하면 다음과 같이 처리됩니다:

${detailLines}

이 팀의 과거 TBM·결재는 지금 이름("${teamData.name}")으로 영구 보존되며, 나중에 활성 팀의 이름이 바뀌어도 과거 기록은 그대로 유지됩니다.

재활성화는 "비활성 팀 보기" 토글에서 언제든 가능합니다.`,
      confirmText: '비활성화',
      destructive: true,
    });
    if (ok) deleteTeamMutation.mutate(selectedTeamId);
  };

  // Render Logic
  const unassignedUsers = allUsers.filter(u => !u.teamId);
  const currentLeader = teamData?.members.find(m => m.id === teamData.leaderId);

  // Filter team members based on search
  const filteredMembers = teamData?.members.filter(member => {
    const searchMatch = searchTerm === '' ||
      member.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      member.username.toLowerCase().includes(searchTerm.toLowerCase());
    return searchMatch;
  }) || [];

  // Pagination
  const totalPages = Math.ceil(filteredMembers.length / ITEMS_PER_PAGE);
  const paginatedMembers = filteredMembers.slice(
    (currentPage - 1) * ITEMS_PER_PAGE,
    currentPage * ITEMS_PER_PAGE
  );

  // Reset to page 1 when search changes
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm]);

  return (
    <AdminPageLayout>
      <PageHeader
        title="팀 관리"
        description="팀을 생성하고 팀원을 관리합니다."
        icon={<Building2 className="h-6 w-6" />}
        backUrl="/admin-dashboard"
        backText="대시보드"
      />

      {/* 관리자 전용: 팀 생성 */}
        {currentUser?.role === 'ADMIN' && (
          <div className="grid gap-8 md:grid-cols-2 mb-8">
            <Card>
              <CardHeader>
                <CardTitle>팀 생성</CardTitle>
                <CardDescription>새로운 팀을 생성합니다.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <Label htmlFor="newTeamName">팀명</Label>
                  <Input
                    id="newTeamName"
                    placeholder="예: 아산 조립 전기라인"
                    value={newTeamName}
                    onChange={(e) => setNewTeamName(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="newTeamSite">사업장 (현장)</Label>
                  <Select value={newTeamSite} onValueChange={v => { setNewTeamSite(v); setNewTeamDeptId(''); }}>
                    <SelectTrigger id="newTeamSite">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                      <SelectItem value="아산">아산</SelectItem>
                      <SelectItem value="화성">화성</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="newTeamDept">부서 (큰 분류)</Label>
                  <Select value={newTeamDeptId || 'none'} onValueChange={v => setNewTeamDeptId(v === 'none' ? '' : v)}>
                    <SelectTrigger id="newTeamDept">
                      <SelectValue placeholder="부서 선택" />
                    </SelectTrigger>
                    <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                      <SelectItem value="none">미지정</SelectItem>
                      {allDepartments
                        .filter(d => d.site === newTeamSite)
                        .sort((a, b) => a.displayOrder - b.displayOrder)
                        .map(d => (
                          <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground mt-1">
                    부서가 없으면 <a href="/department-management" className="underline">부서 관리</a>에서 먼저 생성하세요.
                  </p>
                </div>
                <Button
                  onClick={handleCreateTeam}
                  disabled={!newTeamName.trim() || !newTeamSite || createTeamMutation.isPending}
                  className="w-full"
                >
                  {createTeamMutation.isPending ? '생성 중...' : '팀 생성'}
                </Button>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>팀 대량 생성</CardTitle>
                <CardDescription>여러 팀을 한번에 생성합니다 (한 줄에 하나씩)</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <Label htmlFor="bulkTeamsSite">사업장</Label>
                  <Select value={bulkTeamsSite} onValueChange={setBulkTeamsSite}>
                    <SelectTrigger id="bulkTeamsSite">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                      <SelectItem value="아산">아산</SelectItem>
                      <SelectItem value="화성">화성</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="bulkTeamsText">팀명 목록</Label>
                  <textarea
                    id="bulkTeamsText"
                    className="w-full min-h-[150px] p-2 border rounded-md"
                    placeholder="화성 조립라인&#10;화성 가공라인&#10;화성 품질팀&#10;..."
                    value={bulkTeamsText}
                    onChange={(e) => setBulkTeamsText(e.target.value)}
                  />
                  <p className="text-sm text-muted-foreground mt-1">
                    {bulkTeamsText.split('\n').filter(l => l.trim()).length}개 팀
                  </p>
                </div>
                <Button
                  onClick={handleBulkCreate}
                  disabled={!bulkTeamsText.trim() || createTeamsBulkMutation.isPending}
                  className="w-full"
                >
                  {createTeamsBulkMutation.isPending ? '생성 중...' : '대량 생성'}
                </Button>
              </CardContent>
            </Card>
          </div>
        )}

        <Card className="mb-8">
          <CardHeader>
            <CardTitle>팀 선택 및 관리</CardTitle>
            <CardDescription>관리할 팀을 선택하세요.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {currentUser?.role === 'ADMIN' ? (
              <>
                {/* 사이트 필터 */}
                <div>
                  <Label>사업장 선택</Label>
                  <Select value={selectedSiteFilter} onValueChange={setSelectedSiteFilter}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                      <SelectItem value="아산">아산</SelectItem>
                      <SelectItem value="화성">화성</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {/* 팀 선택 */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <Label>팀 선택</Label>
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={showInactive}
                        onChange={(e) => setShowInactive(e.target.checked)}
                        className="h-3.5 w-3.5"
                      />
                      비활성 팀 포함
                    </label>
                  </div>
                  <Select onValueChange={(val) => setSelectedTeamId(Number(val))} value={selectedTeamId ? String(selectedTeamId) : undefined}>
                    <SelectTrigger>
                      <SelectValue placeholder="팀을 선택하세요..." />
                    </SelectTrigger>
                    <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                      {teams
                        .filter(team => team.site === selectedSiteFilter)
                        .map(team => {
                          const deptName = (team as any).department?.name;
                          return (
                            <SelectItem key={team.id} value={String(team.id)}>
                              <span className="inline-flex items-center gap-2">
                                <span>{team.name.replace(/^(아산|화성)\s*/, '')}</span>
                                {deptName ? (
                                  <span className="text-xs text-muted-foreground">· {deptName}</span>
                                ) : (
                                  <span className="text-xs text-orange-600">· 부서 미지정</span>
                                )}
                                {(team as any).isActive === false && (
                                  <span className="text-xs text-muted-foreground">(비활성)</span>
                                )}
                              </span>
                            </SelectItem>
                          );
                        })}
                      {teams.filter(team => team.site === selectedSiteFilter).length === 0 && (
                        <div className="px-2 py-6 text-center text-sm text-muted-foreground">
                          {selectedSiteFilter} 사업장에 팀이 없습니다.
                        </div>
                      )}
                    </SelectContent>
                  </Select>

                  {/* 선택된 팀 요약 — 대분류(부서) 상시 표시 */}
                  {selectedTeamId && teamData && !isEditingTeam && (
                    <div className="mt-3 p-3 rounded-md bg-muted/40 border text-sm space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground min-w-[64px]">사업장</span>
                        <span className="font-medium">{teamData.site || '-'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground min-w-[64px]">대분류</span>
                        {(teamData as any).department?.name ? (
                          <span className="font-medium">{(teamData as any).department.name}</span>
                        ) : (
                          <span className="text-orange-600 font-medium">미지정 (수정에서 지정하세요)</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground min-w-[64px]">팀명</span>
                        <span className="font-medium">{teamData.name}</span>
                      </div>
                    </div>
                  )}
                </div>

                {selectedTeamId && teamData && (
                  <div className="flex gap-2 pt-2">
                    {isEditingTeam ? (
                      <>
                        <div className="flex-1 space-y-2">
                          <Input
                            placeholder="팀명 (작은 분류)"
                            value={editTeamName}
                            onChange={(e) => setEditTeamName(e.target.value)}
                          />
                          <Select value={editTeamSite} onValueChange={v => { setEditTeamSite(v); setEditTeamDeptId(''); }}>
                            <SelectTrigger>
                              <SelectValue placeholder="사업장" />
                            </SelectTrigger>
                            <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                              <SelectItem value="아산">아산</SelectItem>
                              <SelectItem value="화성">화성</SelectItem>
                            </SelectContent>
                          </Select>
                          <Select value={editTeamDeptId || 'none'} onValueChange={v => setEditTeamDeptId(v === 'none' ? '' : v)}>
                            <SelectTrigger>
                              <SelectValue placeholder="부서 (큰 분류)" />
                            </SelectTrigger>
                            <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                              <SelectItem value="none">부서 미지정</SelectItem>
                              {allDepartments
                                .filter(d => d.site === editTeamSite)
                                .sort((a, b) => a.displayOrder - b.displayOrder)
                                .map(d => (
                                  <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>
                                ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex flex-col gap-2">
                          <Button
                            onClick={handleSaveTeamEdit}
                            disabled={updateTeamMutation.isPending}
                            size="sm"
                          >
                            저장
                          </Button>
                          <Button
                            onClick={handleCancelTeamEdit}
                            variant="outline"
                            size="sm"
                          >
                            취소
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <Button
                          onClick={handleStartEditTeam}
                          variant="outline"
                          size="sm"
                        >
                          수정
                        </Button>
                        {(teamData as any).isActive === false ? (
                          <Button
                            onClick={() => reactivateTeamMutation.mutate(selectedTeamId)}
                            variant="default"
                            size="sm"
                            disabled={reactivateTeamMutation.isPending}
                          >
                            재활성화
                          </Button>
                        ) : (
                          <Button
                            onClick={handleDeleteTeam}
                            variant="destructive"
                            size="sm"
                            disabled={deleteTeamMutation.isPending}
                          >
                            비활성화
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div>
                <p className="text-lg font-semibold">{teamData?.name || '당신의 팀'}</p>
                {teamData && (
                  <p className="text-xs text-muted-foreground mt-1">
                    {teamData.site && <span>{teamData.site}</span>}
                    {teamData.site && (teamData as any).department?.name && <span> · </span>}
                    {(teamData as any).department?.name
                      ? <span>{(teamData as any).department.name}</span>
                      : <span className="text-orange-600">부서 미지정</span>}
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* 결재자 설정 (관리자 전용) */}
        {currentUser?.role === 'ADMIN' && selectedTeamId && teamData && (
          <Card className="mb-8">
            <CardHeader>
              <CardTitle>월별보고서 결재자 설정</CardTitle>
              <CardDescription>
                {teamData.approver
                  ? `현재 결재자: ${teamData.approver.name} (${teamData.approver.username})`
                  : '결재자가 설정되지 않았습니다.'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label>결재자 선택 (이름·아이디·역할로 검색)</Label>
                {(() => {
                  const eligibleApprovers = allUsers.filter(user =>
                    user.role === 'ADMIN' || user.role === 'SAFETY_TEAM' ||
                    user.role === 'TEAM_LEADER' || user.role === 'APPROVER' ||
                    user.role === 'EXECUTIVE_LEADER'
                  );

                  const roleLabelOf = (role: string) => {
                    if (role === 'ADMIN') return '관리자';
                    if (role === 'SAFETY_TEAM') return '안전팀';
                    if (role === 'TEAM_LEADER') return '팀장';
                    if (role === 'EXECUTIVE_LEADER') return '임원팀장';
                    if (role === 'APPROVER') return '임원';
                    return role;
                  };

                  const options: SearchableSelectOption[] = eligibleApprovers.map(u => ({
                    value: u.id,
                    label: `${u.name} (${u.username})`,
                    sublabel: roleLabelOf(u.role),
                    keywords: `${u.name} ${u.username} ${roleLabelOf(u.role)} ${u.role}`,
                  }));

                  return (
                    <SearchableSelect
                      options={options}
                      value={teamData.approverId || null}
                      onChange={(v) => handleSetApprover(v)}
                      placeholder={
                        usersLoading
                          ? '사용자 목록 로딩 중...'
                          : eligibleApprovers.length === 0
                          ? '결재 가능한 사용자가 없습니다'
                          : '결재자를 선택하세요'
                      }
                      searchPlaceholder="이름·아이디·역할로 검색"
                      emptyText="검색 결과가 없습니다"
                      disabled={usersLoading || eligibleApprovers.length === 0}
                      clearLabel="결재자 없음"
                    />
                  );
                })()}
              </div>
            </CardContent>
          </Card>
        )}

        {selectedTeamId && (
          <div className="grid gap-8 md:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>팀장 설정</CardTitle>
                <CardDescription>
                  {currentLeader ? `현재 팀장: ${currentLeader.name}` : '팀장이 설정되지 않았습니다.'} (1명만 지정 가능)
                </CardDescription>
              </CardHeader>
              <CardContent>
                {teamDataLoading ? <LoadingSpinner size="md" text="팀원 정보를 불러오는 중..." className="py-8" /> : (
                  <>
                    {teamData && teamData.members.length > 0 && (
                      <div className="mb-4 relative">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                        <Input
                          placeholder="이름 또는 아이디로 검색..."
                          value={searchTerm}
                          onChange={(e) => setSearchTerm(e.target.value)}
                          className="pl-9"
                        />
                      </div>
                    )}
                    {!teamData || teamData.members.length === 0 ? (
                      <EmptyState
                        icon={UsersIcon}
                        title="등록된 사용자가 없습니다"
                        description="오른쪽 카드에서 사용자를 추가하여 팀장으로 지정할 수 있습니다."
                      />
                    ) : filteredMembers.length === 0 ? (
                      <EmptyState
                        icon={UsersIcon}
                        title="검색 결과가 없습니다"
                        description={`"${searchTerm}"에 대한 검색 결과가 없습니다.`}
                      />
                    ) : (
                      <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>이름</TableHead>
                        <TableHead>아이디</TableHead>
                        <TableHead className="text-right">작업</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {paginatedMembers.map((member) => (
                        <TableRow key={member.id} className={member.id === teamData.leaderId ? 'bg-primary/10' : ''}>
                          <TableCell>{member.name}</TableCell>
                          <TableCell>{member.username}</TableCell>
                          <TableCell className="text-right space-x-2">
                            <Button variant="outline" size="sm" onClick={() => handleSetLeader(member.id)} disabled={leaderMutation.isPending || member.id === teamData.leaderId}>
                              팀장 지정
                            </Button>
                            <Button variant="destructive" size="sm" onClick={() => handleRemoveUser(member.id)} disabled={removeMutation.isPending}>
                              삭제
                            </Button>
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
                  </>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>팀원 추가</CardTitle>
                <CardDescription>팀에 소속되지 않은 사용자를 추가합니다.</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {usersLoading ? <LoadingSpinner size="md" text="사용자 목록을 불러오는 중..." className="py-8" /> : (
                  <>
                    <Select onValueChange={setSelectedUser}>
                      <SelectTrigger>
                        <SelectValue placeholder="사용자를 선택하세요..." />
                      </SelectTrigger>
                      <SelectContent className="max-h-[300px] overflow-y-auto scrollbar-visible">
                        {unassignedUsers.map(user => (
                          <SelectItem key={user.id} value={user.id}>
                            {user.name} ({user.username})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button onClick={handleAddUser} disabled={!selectedUser || addMutation.isPending}>
                      {addMutation.isPending ? '추가 중...' : '팀에 추가'}
                    </Button>
                  </>
                )}
              </CardContent>
            </Card>
          </div>
        )}

        {/* 계정 없는 팀원 관리 */}
        {selectedTeamId && (
          <Card className="mt-8">
            <CardHeader>
              <CardTitle>계정 없는 팀원 관리</CardTitle>
              <CardDescription>TBM 서명만 하는 팀원을 관리합니다 (로그인 불필요)</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid gap-8 md:grid-cols-2">
                {/* 팀원 목록 */}
                <div>
                  <h3 className="font-semibold mb-4">등록된 팀원</h3>
                  {teamMembersLoading ? (
                    <LoadingSpinner size="md" text="팀원 목록을 불러오는 중..." className="py-8" />
                  ) : teamMembers.length === 0 ? (
                    <EmptyState
                      icon={UsersIcon}
                      title="등록된 팀원이 없습니다"
                      description="오른쪽에서 팀원을 추가하세요."
                    />
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>이름</TableHead>
                          <TableHead>직책</TableHead>
                          <TableHead className="text-right">작업</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {teamMembers.filter(m => m.isActive).map((member) => (
                          <TableRow key={member.id}>
                            <TableCell>{member.name}</TableCell>
                            <TableCell>
                              {isHeatTreatTeam ? (
                                <Select
                                  value={member.position || '기타'}
                                  onValueChange={(val) => {
                                    if (selectedTeamId) {
                                      updateMemberMutation.mutate({
                                        teamId: selectedTeamId,
                                        memberId: member.id,
                                        name: member.name,
                                        position: val,
                                      });
                                    }
                                  }}
                                >
                                  <SelectTrigger className={`w-28 h-8 ${
                                    member.position === '출근' ? 'border-green-500 text-green-700 font-semibold' :
                                    member.position === '주간 담당' ? 'border-blue-500 text-blue-700 font-semibold' :
                                    'border-gray-300 text-gray-500'
                                  }`}>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="출근">출근</SelectItem>
                                    <SelectItem value="기타">기타</SelectItem>
                                    <SelectItem value="주간 담당">주간 담당</SelectItem>
                                  </SelectContent>
                                </Select>
                              ) : (
                                member.position || '-'
                              )}
                            </TableCell>
                            <TableCell className="text-right">
                              <Button
                                variant="destructive"
                                size="sm"
                                onClick={() => handleDeleteMember(member.id)}
                                disabled={deleteMemberMutation.isPending}
                              >
                                삭제
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </div>

                {/* 팀원 추가 폼 */}
                <div>
                  <h3 className="font-semibold mb-4">새 팀원 추가</h3>
                  <div className="space-y-4">
                    <div>
                      <Label htmlFor="memberName">이름 *</Label>
                      <Input
                        id="memberName"
                        placeholder="팀원 이름"
                        value={newMemberName}
                        onChange={(e) => setNewMemberName(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label htmlFor="memberPosition">직책 (선택)</Label>
                      <Input
                        id="memberPosition"
                        placeholder="예: 반장, 작업자 등"
                        value={newMemberPosition}
                        onChange={(e) => setNewMemberPosition(e.target.value)}
                      />
                    </div>
                    <Button
                      onClick={handleAddMember}
                      disabled={newMemberName.trim().length < 2 || addMemberMutation.isPending}
                      className="w-full"
                    >
                      {addMemberMutation.isPending ? '추가 중...' : '팀원 추가'}
                    </Button>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        )}
    </AdminPageLayout>
  );
}