import { lazy, Suspense } from "react";
import { Switch, Route } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "./context/AuthContext";
import { RecordingProvider } from "./context/RecordingContext";
import { TbmNavigationProvider } from "./context/TbmNavigationContext";
import { ConfirmProvider } from "./hooks/useConfirm";
import ErrorBoundary from "./components/ErrorBoundary";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { Role } from "@shared/schema";
import { ChatBot } from "./components/chatbot";

// 로딩 스피너 컴포넌트
function PageLoader() {
  return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-primary"></div>
    </div>
  );
}

// 동적 import - 코드 스플리팅으로 초기 번들 크기 감소
// 자주 사용되는 핵심 페이지
const DashboardHomePage = lazy(() => import("@/pages/DashboardHomePage"));
const HomePage = lazy(() => import("@/pages/HomePage"));
const LoginPage = lazy(() => import("@/pages/LoginPage"));
const RegisterPage = lazy(() => import("@/pages/RegisterPage"));
const ForgotPasswordPage = lazy(() => import("@/pages/ForgotPasswordPage"));
const ResetPasswordPage = lazy(() => import("@/pages/ResetPasswordPage"));

// TBM 관련
const TbmPage = lazy(() => import("@/pages/TbmPage"));
const MonthlyReportPage = lazy(() => import("./pages/MonthlyReportPage"));

// 교육 관련
const Dashboard = lazy(() => import("@/pages/dashboard"));
const CoursePage = lazy(() => import("@/pages/course"));
const CourseContent = lazy(() => import("@/pages/course-content"));
const AssessmentPage = lazy(() => import("@/pages/assessment"));
const MyCertificatesPage = lazy(() => import("./pages/MyCertificatesPage"));
const CertificatePrintPage = lazy(() => import("./pages/CertificatePrintPage"));
const MonthlyReportPrintPage = lazy(() => import("./pages/MonthlyReportPrintPage"));

// 공지사항 관련
const NoticeDetailPage = lazy(() => import("@/pages/NoticeDetailPage"));
const NoticeEditor = lazy(() => import("@/pages/NoticeEditor"));

// 안전점검 관련
const SafetyInspectionPage = lazy(() => import("./pages/SafetyInspectionPage"));
const InspectionGalleryPage = lazy(() => import("./pages/InspectionGalleryPage"));

// 결재 관련
const ApprovalPage = lazy(() => import("./pages/ApprovalPage"));
const ApprovalHistoryPage = lazy(() => import("./pages/ApprovalHistoryPage"));
const EducationApprovalPage = lazy(() => import("./pages/EducationApprovalPage"));
const DocumentLibraryPage = lazy(() => import("./pages/DocumentLibraryPage"));

// 관리 페이지
const TeamManagementPage = lazy(() => import("./pages/TeamManagementPage"));
const DepartmentManagementPage = lazy(() => import("./pages/DepartmentManagementPage"));
const AdminImpersonatePage = lazy(() => import("./pages/AdminImpersonatePage"));
const PotentialRiskListPage = lazy(() => import("./pages/PotentialRiskListPage"));
const PotentialRiskNewPage = lazy(() => import("./pages/PotentialRiskNewPage"));
const PotentialRiskDetailPage = lazy(() => import("./pages/PotentialRiskDetailPage"));
const PotentialRiskReportPage = lazy(() => import("./pages/PotentialRiskReportPage"));
const RiskAssessmentListPage = lazy(() => import("./pages/RiskAssessmentListPage"));
const RiskAssessmentDetailPage = lazy(() => import("./pages/RiskAssessmentDetailPage"));
const AdminPage = lazy(() => import("./pages/AdminPage"));
const ChecklistEditorPage = lazy(() => import("./pages/ChecklistEditorPage"));
const EducationManagementPage = lazy(() => import("./pages/EducationManagementPage"));
const EducationMonitoringPage = lazy(() => import("./pages/EducationMonitoringPage"));
const InspectionTemplateEditorPage = lazy(() => import("./pages/InspectionTemplateEditorPage"));
const EmailSettingsPage = lazy(() => import("./pages/EmailSettingsPage"));
const ApprovalSettingsPage = lazy(() => import("./pages/ApprovalSettingsPage"));
const HolidayManagementPage = lazy(() => import("./pages/HolidayManagementPage"));
const TeamEquipmentPage = lazy(() => import("./pages/TeamEquipmentPage"));
const TeamEquipmentManagementPage = lazy(() => import("./pages/TeamEquipmentManagementPage"));
const InspectionSchedulePage = lazy(() => import("./pages/InspectionSchedulePage"));
const AdminDashboardPage = lazy(() => import("./pages/AdminDashboardPage"));
const DbManagementPage = lazy(() => import("./pages/DbManagementPage"));
const AuditLogPage = lazy(() => import("./pages/AuditLogPage"));

// 기타
const UserProfilePage = lazy(() => import("./pages/UserProfilePage"));
const MorePage = lazy(() => import("./pages/MorePage"));
const HelpPage = lazy(() => import("./pages/HelpPage"));
const TroubleshootingPage = lazy(() => import("./pages/TroubleshootingPage"));
const AdminHelpPage = lazy(() => import("./pages/AdminHelpPage"));
const NotFound = lazy(() => import("@/pages/not-found"));

// 권한 그룹 정의
const ALL_ROLES = [Role.ADMIN, Role.SAFETY_TEAM, Role.APPROVER, Role.EXECUTIVE_LEADER, Role.TEAM_LEADER, Role.CONTRACTOR, Role.PENDING];
const ACTIVE_ROLES = [Role.ADMIN, Role.SAFETY_TEAM, Role.APPROVER, Role.EXECUTIVE_LEADER, Role.TEAM_LEADER, Role.CONTRACTOR]; // PENDING 제외
const WORKER_ROLES = [Role.ADMIN, Role.SAFETY_TEAM, Role.EXECUTIVE_LEADER, Role.TEAM_LEADER]; // TBM, 점검 작성 가능 (안전팀 포함)

function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <RecordingProvider>
          <TbmNavigationProvider>
            <QueryClientProvider client={queryClient}>
              <ConfirmProvider>
              <Suspense fallback={<PageLoader />}>
              <Switch>
              {/* 공개 페이지 */}
              <Route path="/login" component={LoginPage} />
              <Route path="/register" component={RegisterPage} />
              <Route path="/forgot-password" component={ForgotPasswordPage} />
              <Route path="/reset-password/:token" component={ResetPasswordPage} />

              {/* PENDING 포함 - 모든 로그인 사용자 접근 가능 */}
              <Route path="/">
                <ProtectedRoute roles={ALL_ROLES}>
                  <DashboardHomePage />
                </ProtectedRoute>
              </Route>
              <Route path="/notices">
                <ProtectedRoute roles={ALL_ROLES}>
                  <HomePage />
                </ProtectedRoute>
              </Route>
              {/* /notices/new와 /notices/edit/:id는 /notices/:id보다 먼저 와야 함 */}
              <Route path="/notices/new">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <NoticeEditor />
                </ProtectedRoute>
              </Route>
              <Route path="/notices/edit/:id">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <NoticeEditor />
                </ProtectedRoute>
              </Route>
              <Route path="/notices/:id">
                <ProtectedRoute roles={ALL_ROLES}>
                  <NoticeDetailPage />
                </ProtectedRoute>
              </Route>
              <Route path="/profile">
                <ProtectedRoute roles={ALL_ROLES}>
                  <UserProfilePage />
                </ProtectedRoute>
              </Route>
              <Route path="/help">
                <ProtectedRoute roles={ALL_ROLES}>
                  <HelpPage />
                </ProtectedRoute>
              </Route>
              <Route path="/troubleshooting">
                <ProtectedRoute roles={ALL_ROLES}>
                  <TroubleshootingPage />
                </ProtectedRoute>
              </Route>

              {/* ACTIVE_ROLES - 승인된 사용자만 (PENDING 제외) */}
              <Route path="/dashboard">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <Dashboard />
                </ProtectedRoute>
              </Route>
              <Route path="/education">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <Dashboard />
                </ProtectedRoute>
              </Route>
              <Route path="/documents">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <DocumentLibraryPage />
                </ProtectedRoute>
              </Route>
              <Route path="/courses">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <Dashboard />
                </ProtectedRoute>
              </Route>
              <Route path="/courses/:id">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <CoursePage />
                </ProtectedRoute>
              </Route>
              <Route path="/courses/:id/content">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <CourseContent />
                </ProtectedRoute>
              </Route>
              <Route path="/assessment/:courseId">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <AssessmentPage />
                </ProtectedRoute>
              </Route>
              <Route path="/monthly-report">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <MonthlyReportPage />
                </ProtectedRoute>
              </Route>
              <Route path="/approval/:approvalId">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <ApprovalPage />
                </ProtectedRoute>
              </Route>
              <Route path="/approval-history">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <ApprovalHistoryPage />
                </ProtectedRoute>
              </Route>
              <Route path="/education-approval/:id">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <EducationApprovalPage />
                </ProtectedRoute>
              </Route>
              <Route path="/inspection-gallery">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <InspectionGalleryPage />
                </ProtectedRoute>
              </Route>
              <Route path="/my-certificates">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <MyCertificatesPage />
                </ProtectedRoute>
              </Route>
              <Route path="/certificate-print/:certNumber">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <CertificatePrintPage />
                </ProtectedRoute>
              </Route>
              <Route path="/monthly-approval-print/:approvalId">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <MonthlyReportPrintPage />
                </ProtectedRoute>
              </Route>
              <Route path="/more">
                <ProtectedRoute roles={ALL_ROLES}>
                  <MorePage />
                </ProtectedRoute>
              </Route>

              {/* WORKER_ROLES - TBM, 점검 작성 가능 (ADMIN, TEAM_LEADER) */}
              <Route path="/tbm">
                <ProtectedRoute roles={WORKER_ROLES}>
                  <TbmPage />
                </ProtectedRoute>
              </Route>
              <Route path="/team-management">
                <ProtectedRoute roles={WORKER_ROLES}>
                  <TeamManagementPage />
                </ProtectedRoute>
              </Route>
              <Route path="/department-management">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <DepartmentManagementPage />
                </ProtectedRoute>
              </Route>
              <Route path="/admin-impersonate">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <AdminImpersonatePage />
                </ProtectedRoute>
              </Route>
              <Route path="/potential-risks">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <PotentialRiskListPage />
                </ProtectedRoute>
              </Route>
              <Route path="/potential-risks/new">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <PotentialRiskNewPage />
                </ProtectedRoute>
              </Route>
              <Route path="/potential-risks/report">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <PotentialRiskReportPage />
                </ProtectedRoute>
              </Route>
              <Route path="/potential-risks/:id">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <PotentialRiskDetailPage />
                </ProtectedRoute>
              </Route>
              <Route path="/risk-assessments">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <RiskAssessmentListPage />
                </ProtectedRoute>
              </Route>
              <Route path="/risk-assessments/:id">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <RiskAssessmentDetailPage />
                </ProtectedRoute>
              </Route>
              <Route path="/safety-inspection">
                <ProtectedRoute roles={WORKER_ROLES}>
                  <SafetyInspectionPage />
                </ProtectedRoute>
              </Route>
              <Route path="/admin-dashboard">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <AdminDashboardPage />
                </ProtectedRoute>
              </Route>

              {/* ADMIN 전용 */}
              <Route path="/admin">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <AdminPage />
                </ProtectedRoute>
              </Route>
              <Route path="/checklist-editor">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <ChecklistEditorPage />
                </ProtectedRoute>
              </Route>
              <Route path="/education-management">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <EducationManagementPage />
                </ProtectedRoute>
              </Route>
              <Route path="/education-monitoring">
                <ProtectedRoute roles={ACTIVE_ROLES}>
                  <EducationMonitoringPage />
                </ProtectedRoute>
              </Route>
              <Route path="/team-equipment">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <TeamEquipmentPage />
                </ProtectedRoute>
              </Route>
              <Route path="/team-equipment-management">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <TeamEquipmentManagementPage />
                </ProtectedRoute>
              </Route>
              <Route path="/inspection-schedule">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <InspectionSchedulePage />
                </ProtectedRoute>
              </Route>
              <Route path="/inspection-template-editor">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <InspectionTemplateEditorPage />
                </ProtectedRoute>
              </Route>
              <Route path="/approval-settings">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <ApprovalSettingsPage />
                </ProtectedRoute>
              </Route>
              <Route path="/email-settings">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <EmailSettingsPage />
                </ProtectedRoute>
              </Route>
              <Route path="/holiday-management">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <HolidayManagementPage />
                </ProtectedRoute>
              </Route>
              <Route path="/db-management">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <DbManagementPage />
                </ProtectedRoute>
              </Route>
              <Route path="/audit-logs">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <AuditLogPage />
                </ProtectedRoute>
              </Route>
              <Route path="/admin-help">
                <ProtectedRoute roles={[Role.ADMIN]}>
                  <AdminHelpPage />
                </ProtectedRoute>
              </Route>

              <Route component={NotFound} />
              </Switch>
            </Suspense>
            {/* 챗봇 - 모든 페이지에서 표시 */}
            <ChatBot />
            </ConfirmProvider>
            </QueryClientProvider>
          </TbmNavigationProvider>
        </RecordingProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;
