import express from "express";
import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { prisma } from "./db";
import { Prisma } from "@prisma/client";

// 세션 재검증 캐시 무효화 (registerRoutes 안에서 설정)
let invalidateUserState: (userId: string) => void = () => {};
import bcrypt from "bcrypt";
import ExcelJS from "exceljs";
import { tbmReportSchema } from "@shared/schema";
import { filterTeamsForReport, buildPhotoEntries } from "@shared/monthlyReportConfig";
import sharp from "sharp";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
// Email services are now dynamically imported where needed
// 결재 이메일 템플릿은 DB 템플릿으로 전환됨 (APPROVAL_REQUEST, APPROVAL_APPROVED, APPROVAL_REJECTED)
// R2 Storage for cloud deployment
import { uploadToStorage, isR2Enabled, getStorageMode, updateR2ContentType, resolveMimeType, getR2SignedUrl, readStoredFile, deleteFromStorage, r2KeyFromUrl } from "./r2Storage";
import { SAFE_USER_SELECT } from "./lib/safeUserSelect";
import { appLink } from "./lib/appUrl";
import { z } from "zod";

// ========== Zod 공용 검증 스키마 (M1 Zod 검증 라우트 확대) ==========
const PotentialRiskCreateSchema = z.object({
  site: z.enum(['아산', '화성']),
  discoveredAt: z.string(),
  location: z.string().min(1).max(200),
  discoveredBy: z.string().max(100).optional().nullable(),
  riskDescription: z.string().min(1).max(5000),
  assignedTeamId: z.coerce.number().int().positive(),
  sitePhotos: z.array(z.string()).optional().default([]),
});
const NoticeCreateSchema = z.object({
  title: z.string().min(1).max(500),
  content: z.string().min(1).max(50000),
  category: z.string().max(50).optional().default('GENERAL'),
  imageUrl: z.string().max(2000).optional().nullable(),
  attachmentUrl: z.string().max(2000).optional().nullable(),
  attachmentName: z.string().max(500).optional().nullable(),
  videoUrl: z.string().max(2000).optional().nullable(),
  videoType: z.string().max(20).optional().nullable(),
  attachments: z.array(z.any()).optional(),
});
// Google Gemini AI
import { GoogleGenAI, Type } from "@google/genai";
import { chatbotTools, executeTool } from "./chatbotFunctions";
// OpenAI for Whisper STT
import OpenAI from "openai";
import { exec } from "child_process";
import { promisify } from "util";
const execPromise = promisify(exec);
// Holiday utilities
import { isHoliday, getMonthlyHolidayDays, getBusinessDays } from "./utils/holidayUtils";
import { filterActiveMemberIdsAt, filterMembersForMonth, getSignedMemberIdsInPeriod } from "./utils/teamMemberHistory";
// Audit logging
import { logAudit, logLoginSuccess, logLoginFailed, logLogout, logPasswordChange, logExport } from "./auditLogger";
// File utilities - Path traversal prevention
import { validateFilePath, safeDeleteFile, safeReadFile, safeFileExists } from "./utils/fileUtils";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

declare module "express-session" {
  interface SessionData {
    user: {
      id: string;
      username: string;
      role: string;
      teamId?: number | null;
      name?: string | null;
      site?: string | null;
      sites?: string[];
    };
    // Impersonation: admin이 다른 사용자 시점으로 로그인 중일 때
    // 원래 admin 정보를 여기 백업해두고, /exit 시 복원.
    originalAdmin?: {
      id: string;
      username: string;
      role: string;
      name?: string | null;
    };
  }
}

// Excel 동시 생성 제한 (메모리 보호 - 512MB 인스턴스)
let activeExcelJobs = 0;
const MAX_CONCURRENT_EXCEL = 1;

// 메모리 분석용 global 노출
setInterval(() => { (global as any).__activeExcelJobs = activeExcelJobs; }, 5000);

// GC 강제 실행 (--expose-gc 플래그 필요)
function tryGC() {
  if (global.gc) {
    try { global.gc(); } catch (e) { /* ignore */ }
  }
}

function excelMemoryGuard(req: Request, res: Response, next: NextFunction) {
  if (activeExcelJobs >= MAX_CONCURRENT_EXCEL) {
    return res.status(503).json({
      message: '다른 사용자가 Excel 파일을 생성 중입니다. 잠시 후 다시 시도해주세요.'
    });
  }
  activeExcelJobs++;
  const cleanup = () => {
    activeExcelJobs = Math.max(0, activeExcelJobs - 1);
    // Excel 생성 후 GC 강제 실행으로 메모리 즉시 회수
    setTimeout(tryGC, 1000);
  };
  res.on('finish', cleanup);
  res.on('close', cleanup);
  next();
}

export async function registerRoutes(app: Express): Promise<Server> {

  // 업로드 정적 서빙 — 세션 인증 필수 (서명 이미지·TBM 사진 등 민감 자료 포함)
  // 이전엔 URL만 알면 누구나 다운로드 가능했음
  // 브라우저가 문서·스크립트로 실행할 수 있는 확장자 — 업로드 거부, 기존 파일은 다운로드로만 제공
  const DANGEROUS_UPLOAD_EXT = new Set(['.html', '.htm', '.xhtml', '.shtml', '.svg', '.svgz', '.xml', '.xsl', '.js', '.mjs', '.cjs', '.php', '.jsp', '.asp', '.aspx', '.exe', '.bat', '.cmd', '.ps1', '.sh']);
  const INLINE_UPLOAD_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.pdf', '.mp4', '.webm', '.mov', '.ogg', '.mp3', '.wav', '.m4a', '.aac']);
  app.use('/uploads', (req, res, next) => {
    if (!req.session?.user) {
      return res.status(401).json({ message: '인증이 필요합니다.' });
    }
    // 내용 추측 금지 + 미디어·PDF 외엔 항상 다운로드 (업로드 파일이 앱 도메인에서 HTML로 실행되는 것 방지)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const ext = path.extname(req.path).toLowerCase();
    if (!INLINE_UPLOAD_EXT.has(ext)) {
      res.setHeader('Content-Disposition', 'attachment');
      if (DANGEROUS_UPLOAD_EXT.has(ext)) res.setHeader('Content-Type', 'application/octet-stream');
    }
    next();
  }, express.static(path.join(__dirname, 'uploads'), {
    setHeaders: (res, filePath) => {
      if (DANGEROUS_UPLOAD_EXT.has(path.extname(filePath).toLowerCase())) {
        res.setHeader('Content-Type', 'application/octet-stream');
      }
    },
  }));

  // 비공개 R2 파일 접근 — 로그인 사용자에게만 5분짜리 서명 URL로 리다이렉트
  // (버킷 공개 접근을 끄면 링크만으로는 열람 불가)
  app.get('/r2/*', async (req, res) => {
    if (!req.session?.user) return res.status(401).json({ message: '인증이 필요합니다.' });
    const key = decodeURIComponent((req.params as any)[0] || '');
    if (!key || key.includes('..') || !key.startsWith('uploads/')) return res.status(400).json({ message: '잘못된 경로' });
    try {
      // ?proxy=1: 브라우저가 fetch로 받아야 하는 경우(녹음 다운로드·STT) 같은 출처로 직접 전달 — 버킷 CORS 무관
      if (req.query.proxy === '1') {
        const buf = await readStoredFile(`/r2/${key}`, path.join(__dirname, 'uploads'));
        if (!buf) return res.status(404).json({ message: '파일을 찾을 수 없습니다.' });
        res.setHeader('Content-Type', resolveMimeType(key));
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(buf);
      }
      const signed = await getR2SignedUrl(key, 300);
      if (!signed) return res.status(404).json({ message: '파일 저장소가 설정되지 않았습니다.' });
      // 같은 사용자가 4분간은 리다이렉트를 재사용 (서명 만료 전)
      res.setHeader('Cache-Control', 'private, max-age=240');
      return res.redirect(302, signed);
    } catch (e) {
      console.error('[r2 redirect] 실패:', e);
      return res.status(500).json({ message: '파일을 불러오지 못했습니다.' });
    }
  });

  // 첨부·이미지 URL 검증 — 업로드 경로(/uploads/…) 또는 http(s) 링크만 허용 (javascript: 등 스크립트 URL 차단)
  const isSafeFileUrl = (u: unknown): u is string =>
    typeof u === 'string' && ((u.startsWith('/') && !u.startsWith('//')) || /^https?:\/\//i.test(u));
  const safeUrlOrNull = (u: unknown) => (isSafeFileUrl(u) ? u : null);
  const safeAttachments = (arr: unknown): any[] | undefined =>
    Array.isArray(arr) ? arr.filter((a: any) => a && isSafeFileUrl(a.url)) : undefined;

  const uploadDir = path.join(__dirname, 'uploads');

  // ===== 현장 단위 조회 범위 =====
  // ADMIN·SAFETY_TEAM은 전체. 그 외는 본인 현장(site + sites)만. 현장 정보 없는 계정은 기존처럼 전체(업무 중단 방지).
  const viewerSites = (user: any): string[] | null => {
    if (!user || ['ADMIN', 'SAFETY_TEAM'].includes(user.role)) return null;
    const list = [user.site, ...(Array.isArray(user.sites) ? user.sites : String(user.sites || '').split(','))]
      .map((x: any) => String(x || '').trim()).filter(Boolean);
    return list.length ? Array.from(new Set(list)) : null;
  };
  const canViewSite = (user: any, site: string | null | undefined) => {
    const sites = viewerSites(user);
    return !sites || !site || sites.includes(site);
  };

  // ===== 업로드 파일 정리 (참조 확인 후 삭제) =====
  // 삭제 대상 행에서 파일 URL을 모두 추출 → 삭제 후 DB 어디에도 남은 참조가 없을 때만 저장소에서 제거.
  // TBM 다른 사이트 복사본·위험성평가 버전 스냅샷 등이 같은 파일을 공유하므로 참조 확인 필수.
  const FILE_URL_RE = /(?:https?:\/\/[^"'\s\\]*r2\.dev\/uploads\/[^"'\s\\?#]+|\/r2\/uploads\/[^"'\s\\?#]+|\/uploads\/[^"'\s\\?#]+)/g;
  const extractFileUrls = (obj: unknown): string[] =>
    Array.from(new Set(JSON.stringify(obj ?? null).match(FILE_URL_RE) || []));
  const REF_EXCLUDE_TABLES = new Set(['AuditLogs', 'AuditLog', 'EmailLogs', 'EmailLog', 'user_sessions', '_prisma_migrations']);
  let fileRefSql: string | null = null;
  const isFileReferenced = async (fileUrl: string): Promise<boolean> => {
    // 같은 파일이 공개 URL·/r2/ 두 형태로 저장될 수 있어 파일명(uploads/ 뒤)으로 검색
    const name = fileUrl.split('uploads/').pop();
    if (!name || name.length < 8) return true;  // 판단 불가 → 보존
    if (!fileRefSql) {
      // 모든 텍스트·JSON 컬럼을 한 쿼리로 (파일당 1회 왕복)
      const cols = await prisma.$queryRaw<any[]>`
        SELECT table_name AS t, column_name AS c FROM information_schema.columns
        WHERE table_schema='public' AND data_type IN ('text','character varying','json','jsonb')`;
      const parts = cols
        .filter(x => !REF_EXCLUDE_TABLES.has(x.t))
        .map(x => `(SELECT 1 FROM "${String(x.t).replace(/"/g, '')}" WHERE "${String(x.c).replace(/"/g, '')}"::text LIKE $1 LIMIT 1)`);
      fileRefSql = `SELECT 1 AS hit FROM (${parts.join(' UNION ALL ')}) q LIMIT 1`;
    }
    const r = await prisma.$queryRawUnsafe<any[]>(fileRefSql, `%uploads/${name}%`);
    return r.length > 0;
  };
  const cleanupUnreferencedFiles = (urls: string[]) => {
    if (!urls.length) return;
    setImmediate(async () => {
      for (const u of urls) {
        try {
          if (await isFileReferenced(u)) continue;
          const ok = await deleteFromStorage(u, uploadDir);
          if (ok) console.log(`[파일 정리] 삭제: ${u}`);
        } catch (e) {
          console.error('[파일 정리] 실패:', u, e);
        }
      }
    });
  };
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  // Multer configuration with file type and size limits
  const upload = multer({
    dest: uploadDir,
    limits: {
      fileSize: 200 * 1024 * 1024, // 200MB limit (교육 영상 등 대용량 지원)
      files: 50 // Maximum 50 files (공지사항 등 대량 업로드 지원)
    },
    fileFilter: (req, file, cb) => {
      const allowedImageTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      const allowedDocTypes = [
        'application/pdf',
        'text/plain',
        'text/csv',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/zip',
        'application/x-zip-compressed',
        // 한글 파일 (.hwp, .hwpx)
        'application/x-hwp',
        'application/haansofthwp',
        'application/vnd.hancom.hwp',
        'application/vnd.hancom.hwpx',
        // 기타 문서 형식
        'application/vnd.ms-powerpoint',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        // octet-stream (확장자로 체크)
        'application/octet-stream'
      ];
      const allowedVideoTypes = [
        'video/mp4',
        'video/mpeg',
        'video/webm',
        'video/ogg',
        'video/quicktime', // .mov
        'video/x-msvideo', // .avi
        'video/x-ms-wmv', // .wmv
        'video/x-flv' // .flv
      ];
      const allowedAudioTypes = [
        'audio/webm',
        'audio/mp4',
        'audio/mpeg',      // .mp3
        'audio/ogg',
        'audio/wav',
        'audio/x-wav',
        'audio/x-m4a',
        'audio/mp4',       // .m4a
        'audio/aac'
      ];

      const allowed = [...allowedImageTypes, ...allowedDocTypes, ...allowedVideoTypes, ...allowedAudioTypes];

      // MIME은 브라우저가 보낸 값이라 위조 가능 — 실행 가능한 확장자는 MIME과 무관하게 거부
      const upExt = path.extname(file.originalname || '').toLowerCase();
      if (DANGEROUS_UPLOAD_EXT.has(upExt)) {
        return cb(new Error(`허용되지 않는 파일 확장자입니다. (${upExt})`));
      }

      if (allowed.includes(file.mimetype)) {
        // octet-stream의 경우 확장자로 추가 검증
        if (file.mimetype === 'application/octet-stream') {
          const ext = path.extname(file.originalname).toLowerCase();
          const allowedExtensions = ['.hwp', '.hwpx', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.pdf', '.mp4', '.mov', '.avi', '.webm', '.mp3', '.wav', '.m4a', '.ogg', '.aac'];
          if (allowedExtensions.includes(ext)) {
            cb(null, true);
          } else {
            cb(new Error(`허용되지 않는 파일 확장자입니다. (${ext})`));
          }
        } else {
          cb(null, true);
        }
      } else {
        cb(new Error(`허용되지 않는 파일 형식입니다. (${file.mimetype})`));
      }
    }
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!req.session.user) {
      return res.status(401).json({ message: "인증이 필요합니다" });
    }
    next();
  };

  // RBAC Middleware: Require specific role(s)
  const requireRole = (...allowedRoles: string[]) => {
    return (req: Request, res: Response, next: NextFunction) => {
      if (!req.session.user) {
        return res.status(401).json({ message: "로그인이 필요합니다" });
      }

      const userRole = req.session.user.role;
      if (!allowedRoles.includes(userRole)) {
        console.warn(`Access denied for user ${req.session.user.id} with role ${userRole}. Required: ${allowedRoles.join(', ')}`);
        return res.status(403).json({
          message: "이 작업을 수행할 권한이 없습니다",
          requiredRoles: allowedRoles
        });
      }

      next();
    };
  };

  // RBAC Middleware: Require ownership or admin role
  const requireOwnership = (userIdParam: string = 'userId') => {
    return (req: Request, res: Response, next: NextFunction) => {
      if (!req.session.user) {
        return res.status(401).json({ message: "로그인이 필요합니다" });
      }

      const currentUserId = req.session.user.id;
      const currentUserRole = req.session.user.role;
      const targetUserId = req.params[userIdParam] || req.body[userIdParam];

      // Admin can access any resource
      if (currentUserRole === 'ADMIN') {
        return next();
      }

      // User must be the owner
      if (currentUserId !== targetUserId) {
        console.warn(`Ownership check failed for user ${currentUserId} accessing ${targetUserId}`);
        return res.status(403).json({
          message: "본인의 정보만 접근할 수 있습니다"
        });
      }

      next();
    };
  };

  // RATE LIMITING
  // General API rate limiter: 100 requests per 15 minutes
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 600, // 사용자별 15분당 600회
    // 공장 단위 NAT로 여러 명이 IP 하나를 공유하므로, 로그인 사용자는 사용자 ID 기준으로 카운트
    keyGenerator: (req: any) => req.session?.user?.id ? `u:${req.session.user.id}` : ipKeyGenerator(req.ip || ''),
    message: { message: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." },
    standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
    legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  });
  // 전역 적용 — DoS·크롤링 저감. 개별 인증·업로드 라우트는 더 엄격한 자체 limiter 사용.
  app.use('/api', apiLimiter);

  // ===== 세션 재검증 =====
  // 세션은 메모리 저장소라 관리자가 비활성화·역할 변경해도 기존 세션이 그대로 유지되던 문제.
  // 요청마다 DB의 상태·역할·팀을 확인(30초 캐시)해 세션에 반영, 비활성·삭제 사용자는 즉시 로그아웃.
  const userStateCache = new Map<string, { at: number; user: { status: string; role: string; teamId: number | null; name: string | null; site: string | null } | null }>();
  const USER_STATE_TTL = 30_000;
  invalidateUserState = (userId: string) => { userStateCache.delete(userId); };
  const PENDING_GET_ALLOW = ['/auth/', '/notices', '/dashboard', '/holidays', '/departments', '/teams'];
  app.use('/api', async (req, res, next) => {
    const su = req.session?.user;
    if (!su) return next();
    try {
      let entry = userStateCache.get(su.id);
      if (!entry || Date.now() - entry.at > USER_STATE_TTL) {
        const u = await prisma.user.findUnique({
          where: { id: su.id },
          select: { status: true, role: true, teamId: true, name: true, site: true },
        });
        entry = { at: Date.now(), user: u as any };
        userStateCache.set(su.id, entry);
      }
      const cur = entry.user;
      if (!cur || cur.status === 'SUSPENDED') {
        // 가장(impersonation) 중 대상이 비활성화된 경우도 세션 종료
        return req.session.destroy(() => res.status(401).json({ message: "계정이 비활성화되었거나 삭제되었습니다. 관리자에게 문의하세요." }));
      }
      // 역할·팀·이름·현장 변경을 세션에 반영 (권한 검사는 세션 값을 사용하므로)
      su.role = cur.role; su.teamId = cur.teamId; su.name = cur.name; su.site = cur.site;

      // 승인 대기(PENDING): 로그아웃·조회 일부(대시보드·공지 등)만 허용
      if (cur.role === 'PENDING') {
        const path = req.path;
        const allowed = path.startsWith('/auth/')
          || path === '/admin/impersonate/exit'  // 관리자가 승인대기 계정으로 테스트 로그인한 경우 복귀 허용
          || ((req.method === 'GET' || req.method === 'PUT') && path === `/users/${su.id}`)  // 본인 프로필 조회·수정
          || (req.method === 'GET' && PENDING_GET_ALLOW.some(pre => path === pre || path.startsWith(pre + '/') || path.startsWith(pre + '?') || (pre.endsWith('/') && path.startsWith(pre))))
          || (req.method === 'POST' && /^\/notices\/[^/]+\/mark-read$/.test(path));
        if (!allowed) return res.status(403).json({ message: "관리자 승인 후 이용할 수 있습니다." });
      }
      next();
    } catch (e) {
      next(e);
    }
  });

  // Strict rate limiter for authentication endpoints: 5 requests per 15 minutes
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // 5 login attempts per window
    message: { message: "로그인 시도가 너무 많습니다. 15분 후에 다시 시도해주세요." },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // File upload limiter: 20 uploads per hour
  const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 100, // 100 uploads per hour (increased for multiple photo uploads)
    message: { message: "파일 업로드 횟수가 제한을 초과했습니다. 1시간 후에 다시 시도해주세요." },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // AUTH ROUTES
  app.post("/api/auth/register", authLimiter, async (req, res) => {
    try {
      const { username, email, password, teamId, name, site } = req.body;
      if (!username || !email || !password || !name) {
        return res.status(400).json({ message: "모든 필드를 입력해주세요" });
      }
      const existingUser = await prisma.user.findFirst({ where: { OR: [{ username }, { email }] } });
      if (existingUser) {
        return res.status(400).json({ message: "이미 존재하는 사용자명 또는 이메일입니다" });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      const user = await prisma.user.create({
        data: {
          username, name, email, password: hashedPassword, role: 'PENDING',
          teamId: teamId ? parseInt(teamId, 10) : null,
          site: site || null,
        },
      });
      // 세션 fixation 방지: 가입 전 발급된 세션 ID 폐기 후 새로 생성
      req.session.regenerate((regenErr) => {
        if (regenErr) {
          console.error('Session regenerate error:', regenErr);
          return res.status(500).json({ message: "세션 생성 중 오류가 발생했습니다" });
        }
        req.session.user = { id: user.id, username: user.username, role: user.role, teamId: user.teamId, name: user.name, site: user.site };
        req.session.save((saveErr) => {
          if (saveErr) {
            console.error('Session save error:', saveErr);
            return res.status(500).json({ message: "세션 저장 중 오류가 발생했습니다" });
          }
          res.json({ id: user.id, username: user.username, role: user.role, teamId: user.teamId, name: user.name, site: user.site });
        });
      });
    } catch (error) {
      console.error('Registration error:', error);
      res.status(500).json({ message: "회원가입 중 오류가 발생했습니다" });
    }
  });

  // 로그인 전용 제한: 같은 IP+아이디 조합 15분 30회 (계정 잠금과 별개로 무차별 대입 완화)
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyGenerator: (req: any) => `${ipKeyGenerator(req.ip || '')}|${String(req.body?.username || '').toLowerCase()}`,
    message: { message: "로그인 시도가 너무 많습니다. 15분 후 다시 시도해주세요." },
    standardHeaders: true,
    legacyHeaders: false,
  });
  const LOGIN_MAX_FAILS = 5;
  const LOGIN_LOCK_MINUTES = 15;

  app.post("/api/auth/login", loginLimiter, async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ message: "사용자명과 비밀번호를 입력해주세요" });
      }

      const user = await prisma.user.findFirst({ where: { username } });

      if (!user || !user.password) {
        // 실패 감사 로그 (비동기, 실패해도 응답에 영향 없음)
        logLoginFailed(req, username, 'user_not_found').catch(() => {});
        return res.status(401).json({ message: "잘못된 사용자명 또는 비밀번호입니다" });
      }

      // 계정 잠금 (연속 실패 시)
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        const mins = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60000);
        logLoginFailed(req, username, 'account_locked').catch(() => {});
        return res.status(423).json({ message: `로그인 실패가 반복되어 계정이 잠겼습니다. ${mins}분 후 다시 시도하거나 비밀번호 찾기를 이용하세요.` });
      }

      const validPassword = await bcrypt.compare(password, user.password);

      if (!validPassword) {
        logLoginFailed(req, username, 'wrong_password').catch(() => {});
        const fails = (user.failedLoginAttempts || 0) + 1;
        const lock = fails >= LOGIN_MAX_FAILS;
        await prisma.user.update({
          where: { id: user.id },
          data: lock
            ? { failedLoginAttempts: 0, lockedUntil: new Date(Date.now() + LOGIN_LOCK_MINUTES * 60000) }
            : { failedLoginAttempts: fails },
        }).catch(() => {});
        if (lock) {
          return res.status(423).json({ message: `비밀번호를 ${LOGIN_MAX_FAILS}회 틀려 ${LOGIN_LOCK_MINUTES}분간 로그인이 제한됩니다. 비밀번호 찾기를 이용할 수 있습니다.` });
        }
        return res.status(401).json({ message: `잘못된 사용자명 또는 비밀번호입니다 (${fails}/${LOGIN_MAX_FAILS}회)` });
      }

      if (user.failedLoginAttempts || user.lockedUntil) {
        await prisma.user.update({ where: { id: user.id }, data: { failedLoginAttempts: 0, lockedUntil: null } }).catch(() => {});
      }

      // 비활성화된 계정 차단
      if ((user as any).status === 'SUSPENDED') {
        logLoginFailed(req, username, 'account_suspended').catch(() => {});
        return res.status(403).json({ message: "관리자에 의해 비활성화된 계정입니다. 관리자에게 문의하세요." });
      }

      // Set session user data
      const sitesArray = user.sites ? user.sites.split(',').map((s: string) => s.trim()).filter(Boolean) : [];

      // 세션 fixation 방지: 로그인 전 세션 ID 폐기 후 새로 발급
      req.session.regenerate((regenErr) => {
        if (regenErr) {
          console.error('Session regenerate error:', regenErr);
          return res.status(500).json({ message: "세션 생성 중 오류가 발생했습니다" });
        }
        req.session.user = { id: user.id, username: user.username, role: user.role, teamId: user.teamId, name: user.name, site: user.site, sites: sitesArray };

        // 성공 감사 로그 (비동기)
        logLoginSuccess(req, user.id).catch(() => {});

        // Explicitly save session before sending response
        req.session.save((err) => {
          if (err) {
            console.error('Session save error:', err);
            return res.status(500).json({ message: "세션 저장 중 오류가 발생했습니다" });
          }
          res.json({ id: user.id, username: user.username, role: user.role, teamId: user.teamId, name: user.name, site: user.site, sites: sitesArray });
        });
      });
    } catch (error) {
      console.error('Login error:', error);
      res.status(500).json({ message: "로그인 중 오류가 발생했습니다" });
    }
  });

  app.get("/api/auth/me", async (req, res) => {
    if (req.session.user) {
      // impersonating 중이면 클라이언트가 배너 표시할 수 있도록 함께 리턴
      res.json({
        ...req.session.user,
        impersonating: req.session.originalAdmin ? {
          asUser: { id: req.session.user.id, name: req.session.user.name, username: req.session.user.username, role: req.session.user.role },
          originalAdmin: req.session.originalAdmin,
        } : null,
      });
    } else {
      res.status(401).json({ message: "인증되지 않은 사용자입니다" });
    }
  });

  // ==================== IMPERSONATION (ADMIN ONLY) ====================
  // Admin이 다른 사용자로 로그인 시뮬레이션. 원래 admin 세션 복구 가능.
  app.post("/api/admin/impersonate/:userId([0-9a-fA-F-]{36})", requireAuth, async (req, res) => {
    try {
      // 현재 세션이 admin이거나 이미 impersonating(원래 admin이 있는) 상태여야 함
      const currentUser = req.session.user!;
      const originalAdmin = req.session.originalAdmin;
      const isAdminSession = currentUser.role === 'ADMIN';
      const isAdminOriginally = originalAdmin?.role === 'ADMIN';
      if (!isAdminSession && !isAdminOriginally) {
        return res.status(403).json({ message: "ADMIN 권한이 필요합니다" });
      }

      const targetUserId = req.params.userId;
      const target = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, username: true, role: true, teamId: true, name: true, site: true, sites: true, status: true },
      });
      if (!target) return res.status(404).json({ message: "대상 사용자를 찾을 수 없습니다" });
      // 다른 관리자·비활성 계정으로는 가장 불가 (관리자 행위가 다른 관리자 이력에 섞이는 것 방지,
      // 비활성 계정은 세션 재검증에서 즉시 로그아웃되어 관리자 세션까지 끊김)
      if (target.role === 'ADMIN') return res.status(400).json({ message: "다른 관리자 계정으로는 테스트 로그인할 수 없습니다" });
      if ((target as any).status === 'SUSPENDED') return res.status(400).json({ message: "비활성화된 계정으로는 테스트 로그인할 수 없습니다" });

      // 최초 impersonation일 때만 원래 admin 백업
      if (!originalAdmin) {
        req.session.originalAdmin = {
          id: currentUser.id,
          username: currentUser.username,
          role: currentUser.role,
          name: currentUser.name,
        };
      }

      req.session.user = {
        id: target.id,
        username: target.username,
        role: target.role,
        teamId: target.teamId,
        name: target.name,
        site: target.site,
        sites: target.sites ? target.sites.split(',').map((x: string) => x.trim()).filter(Boolean) : [],
      };

      console.log(`[Impersonate] ${originalAdmin?.username || currentUser.username} → ${target.username} (${target.name})`);

      // 감사 로그 — 보안상 중요. 관리자가 어떤 사용자로 가장했는지 추적.
      logAudit(req, {
        action: 'UPDATE',
        entityType: 'USER',
        entityId: target.id,
        metadata: {
          event: 'IMPERSONATE_START',
          adminId: originalAdmin?.id || currentUser.id,
          adminUsername: originalAdmin?.username || currentUser.username,
          targetUserId: target.id,
          targetUsername: target.username,
          targetName: target.name,
        },
      }).catch(() => {});

      res.json({
        message: `${target.name || target.username} 계정으로 로그인 되었습니다`,
        user: req.session.user,
        originalAdmin: req.session.originalAdmin,
      });
    } catch (error) {
      console.error('Impersonate failed:', error);
      res.status(500).json({ message: "impersonation 실패" });
    }
  });

  // Impersonation 종료 — 원래 admin 세션으로 복귀
  app.post("/api/admin/impersonate/exit", requireAuth, async (req, res) => {
    try {
      const originalAdmin = req.session.originalAdmin;
      if (!originalAdmin) {
        return res.status(400).json({ message: "impersonating 상태가 아닙니다" });
      }

      // 원래 admin의 최신 정보로 세션 복원
      const admin = await prisma.user.findUnique({
        where: { id: originalAdmin.id },
        select: { id: true, username: true, role: true, teamId: true, name: true, site: true },
      });
      if (!admin) return res.status(404).json({ message: "원래 admin 계정을 찾을 수 없습니다" });

      const impersonatedUsername = req.session.user?.username;  // 세션 복원 전에 기록
      req.session.user = {
        id: admin.id,
        username: admin.username,
        role: admin.role,
        teamId: admin.teamId,
        name: admin.name,
        site: admin.site,
      };
      // 감사 로그: impersonation 종료
      logAudit(req, {
        action: 'UPDATE',
        entityType: 'USER',
        entityId: admin.id,
        metadata: {
          event: 'IMPERSONATE_END',
          adminId: admin.id,
          adminUsername: admin.username,
          previouslyAs: impersonatedUsername,
        },
      }).catch(() => {});

      delete req.session.originalAdmin;

      console.log(`[Impersonate] exit → ${admin.username}`);
      res.json({ message: "원래 계정으로 복귀했습니다", user: req.session.user });
    } catch (error) {
      console.error('Exit impersonate failed:', error);
      res.status(500).json({ message: "복귀 실패" });
    }
  });

  // DB 웜업 (Neon 콜드스타트 방지 — 페이지 진입 시 호출)
  app.get("/api/db/warmup", async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ ok: true });
    } catch (e) {
      res.json({ ok: false });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    const userId = req.session.user?.id;
    // 로그아웃 감사 로그 (세션 파괴 전에 발동, 결과 대기 안 함)
    if (userId) logLogout(req, userId).catch(() => {});
    req.session.destroy((err) => {
      if (err) {
        return res.status(500).json({ message: "로그아웃 실패" });
      }
      // server/index.ts에서 설정한 세션 쿠키 이름 사용
      res.clearCookie('sessionId');
      res.json({ message: "로그아웃 성공" });
    });
  });

  // PASSWORD RESET ROUTES

  // 관리자용: 사용자 비밀번호 리셋 (임시 비밀번호 발급)
  app.put("/api/users/:userId/reset-password", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { userId } = req.params;
      const { newPassword, sendEmail } = req.body;

      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ message: "사용자를 찾을 수 없습니다" });
      }

      // 임시 비밀번호 생성 또는 제공된 비밀번호 사용
      const tempPassword = newPassword || crypto.randomBytes(4).toString('hex'); // 8자리 랜덤
      const hashedPassword = await bcrypt.hash(tempPassword, 10);

      await prisma.user.update({
        where: { id: userId },
        data: {
          password: hashedPassword,
          failedLoginAttempts: 0,
          lockedUntil: null
        }
      });

      // 이메일 발송 옵션이 활성화된 경우 (DB 템플릿 사용)
      if (sendEmail && user.email) {
        try {
          const { sendEmailByType } = await import('./simpleEmailService');
          const baseUrl = appLink('').replace(/\/$/, '');  // 운영 주소 (localhost 링크 방지)
          await sendEmailByType('PASSWORD_RESET', user.email, userId, {
            USER_NAME: user.name || user.username,
            TEMP_PASSWORD: tempPassword,
            LOGIN_URL: baseUrl + '/login',
          });
        } catch (emailError) {
          console.error('비밀번호 재설정 이메일 발송 실패:', emailError);
        }
      }

      console.log(`관리자가 ${user.username}의 비밀번호를 재설정함`);
      res.json({
        message: "비밀번호가 재설정되었습니다",
        tempPassword // 관리자가 확인할 수 있도록 반환
      });
    } catch (error) {
      console.error('비밀번호 재설정 오류:', error);
      res.status(500).json({ message: "비밀번호 재설정 중 오류가 발생했습니다" });
    }
  });

  // 사용자용: 비밀번호 찾기 요청 (이메일로 재설정 링크 발송)
  app.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
    try {
      const { email, username } = req.body;

      if (!email && !username) {
        return res.status(400).json({ message: "이메일 또는 아이디를 입력해주세요" });
      }

      // 사용자 찾기
      const user = await prisma.user.findFirst({
        where: email ? { email } : { username }
      });

      // 보안상 사용자 존재 여부와 무관하게 동일한 응답
      if (!user || !user.email) {
        // 약간의 딜레이를 주어 타이밍 공격 방지
        await new Promise(resolve => setTimeout(resolve, 300 + Math.floor(Math.random() * 300)));
        return res.json({ message: "등록된 계정이라면 비밀번호 재설정 링크를 메일로 보냈습니다. 몇 분 안에 메일이 오지 않으면 관리자에게 비밀번호 초기화를 요청하세요.", emailSent: true });
      }

      // 기존 미사용 토큰 만료 처리
      await prisma.passwordResetToken.updateMany({
        where: { userId: user.id, used: false },
        data: { used: true }
      });

      // 새 토큰 생성 (1시간 유효)
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1시간 후

      await prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          token,
          expiresAt
        }
      });

      // 재설정 링크 이메일 발송 (DB 템플릿 사용)
      let emailSent = false;
      try {
        const { sendEmailByType } = await import('./simpleEmailService');
        // 링크 주소는 서버 설정(BASE_URL)으로만 — 요청 Origin 헤더를 쓰면 공격자 사이트로 재설정 링크를 보낼 수 있음
        const resetUrl = appLink(`/reset-password/${token}`);
        const emailResult = await sendEmailByType('PASSWORD_RESET_LINK', user.email, user.id, {
          USER_NAME: user.name || user.username,
          RESET_URL: resetUrl,
        });
        emailSent = emailResult?.success === true;
        if (emailSent) {
          console.log(`비밀번호 재설정 이메일 발송: ${user.email}`);
        } else {
          console.error(`비밀번호 재설정 이메일 발송 실패: ${emailResult?.error}`);
        }
      } catch (emailError) {
        console.error('비밀번호 재설정 이메일 발송 실패:', emailError);
      }

      // 계정 존재·메일 발송 성공 여부와 무관하게 같은 응답 (계정 존재 여부 노출 방지)
      res.json({ message: "등록된 계정이라면 비밀번호 재설정 링크를 메일로 보냈습니다. 몇 분 안에 메일이 오지 않으면 관리자에게 비밀번호 초기화를 요청하세요.", emailSent: true });
    } catch (error) {
      console.error('비밀번호 찾기 오류:', error);
      res.status(500).json({ message: "비밀번호 찾기 요청 중 오류가 발생했습니다" });
    }
  });

  // 토큰 유효성 확인
  app.get("/api/auth/reset-password/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const resetToken = await prisma.passwordResetToken.findUnique({
        where: { token },
        include: { user: { select: { username: true, name: true } } }
      });

      if (!resetToken) {
        return res.status(404).json({ valid: false, message: "유효하지 않은 링크입니다" });
      }

      if (resetToken.used) {
        return res.status(400).json({ valid: false, message: "이미 사용된 링크입니다" });
      }

      if (resetToken.expiresAt < new Date()) {
        return res.status(400).json({ valid: false, message: "만료된 링크입니다. 다시 요청해주세요." });
      }

      res.json({
        valid: true,
        username: resetToken.user.username,
        name: resetToken.user.name
      });
    } catch (error) {
      console.error('토큰 확인 오류:', error);
      res.status(500).json({ valid: false, message: "토큰 확인 중 오류가 발생했습니다" });
    }
  });

  // 새 비밀번호 설정
  app.post("/api/auth/reset-password/:token", async (req, res) => {
    try {
      const { token } = req.params;
      const { newPassword } = req.body;

      if (!newPassword || newPassword.length < 8) {
        return res.status(400).json({ message: "비밀번호는 8자 이상이어야 합니다" });
      }

      const resetToken = await prisma.passwordResetToken.findUnique({
        where: { token },
        include: { user: { select: SAFE_USER_SELECT } }
      });

      if (!resetToken) {
        return res.status(404).json({ message: "유효하지 않은 링크입니다" });
      }

      if (resetToken.used) {
        return res.status(400).json({ message: "이미 사용된 링크입니다" });
      }

      if (resetToken.expiresAt < new Date()) {
        return res.status(400).json({ message: "만료된 링크입니다. 다시 요청해주세요." });
      }

      // 비밀번호 업데이트 및 토큰 사용 처리
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      await prisma.$transaction([
        prisma.user.update({
          where: { id: resetToken.userId },
          data: {
            password: hashedPassword,
            failedLoginAttempts: 0,
            lockedUntil: null
          }
        }),
        prisma.passwordResetToken.update({
          where: { id: resetToken.id },
          data: { used: true }
        })
      ]);

      console.log(`비밀번호 재설정 완료: ${resetToken.user.username}`);
      res.json({ message: "비밀번호가 성공적으로 변경되었습니다. 새 비밀번호로 로그인해주세요." });
    } catch (error) {
      console.error('비밀번호 재설정 오류:', error);
      res.status(500).json({ message: "비밀번호 재설정 중 오류가 발생했습니다" });
    }
  });

  // 아이디 찾기 (이메일로 발송)
  app.post("/api/auth/find-username", authLimiter, async (req, res) => {
    try {
      const { email } = req.body;

      if (!email) {
        return res.status(400).json({ message: "이메일을 입력해주세요" });
      }

      const user = await prisma.user.findFirst({
        where: { email }
      });

      // 보안상 사용자 존재 여부와 무관하게 동일한 응답
      // 등록 여부와 무관하게 같은 응답 (이메일 등록 여부·아이디 일부가 노출되던 문제)
      // 아이디는 화면에 표시하지 않고 등록된 메일로만 발송 (백그라운드)
      if (user) {
        const loginUrl = appLink('/login');
        import('./simpleEmailService').then(({ sendEmailByType }) =>
          sendEmailByType('FIND_USERNAME', email, user.id, {
            USER_NAME: user.name || '회원',
            USERNAME: user.username,
            LOGIN_URL: loginUrl,
          })
        ).then((r: any) => {
          if (r?.success !== true) console.error(`아이디 찾기 이메일 발송 실패: ${r?.error}`);
        }).catch((e) => console.error('아이디 찾기 이메일 발송 실패:', e));
      }
      await new Promise(resolve => setTimeout(resolve, 300 + Math.floor(Math.random() * 300)));  // 응답 시간으로 존재 여부 추측 방지
      res.json({ message: "등록된 이메일이라면 아이디 정보를 메일로 보냈습니다. 몇 분 안에 메일이 오지 않으면 관리자에게 문의하세요.", emailSent: true });
    } catch (error) {
      console.error('아이디 찾기 오류:', error);
      res.status(500).json({ message: "아이디 찾기 요청 중 오류가 발생했습니다" });
    }
  });

  // USER MANAGEMENT
  // Admin-only: List all users with pagination
  app.get("/api/users", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { page, limit, role, site, status } = req.query;

      // Build where clause
      const where: any = {};
      if (role) where.role = role as string;
      if (site) where.site = site as string;
      if (status) where.status = status as string;

      // Check if pagination is requested
      const usePagination = page !== undefined || limit !== undefined;

      if (usePagination) {
        // Pagination parameters
        const pageNum = parseInt(page as string) || 1;
        const limitNum = parseInt(limit as string) || 50;
        const skip = (pageNum - 1) * limitNum;

        // Get total count
        const total = await prisma.user.count({ where });

        // Get paginated users
        const users = await prisma.user.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limitNum,
          select: {
            ...SAFE_USER_SELECT,
            team: {
              select: { id: true, name: true }
            }
          }
        });

        res.json({
          data: users,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum)
          }
        });
      } else {
        // Legacy format: return array directly
        const users = await prisma.user.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          select: SAFE_USER_SELECT,
        });
        res.json(users);
      }
    } catch (error) {
      console.error('Failed to fetch users:', error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // Admin-only: Get PENDING users list (MUST be before /api/users/:userId to avoid matching "pending" as userId)
  app.get("/api/users/pending", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const pendingUsers = await prisma.user.findMany({
        where: { role: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        select: {
          ...SAFE_USER_SELECT,
          team: { select: { id: true, name: true } }
        }
      });
      res.json(pendingUsers);
    } catch (error) {
      console.error('Failed to fetch pending users:', error);
      res.status(500).json({ message: "Failed to fetch pending users" });
    }
  });

  // Users can view their own profile, admins can view any
  app.get("/api/users/:userId", requireAuth, requireOwnership(), async (req, res) => {
    try {
      const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: SAFE_USER_SELECT });
      if (!user) return res.status(404).json({ message: "User not found" });
      res.json(user);
    } catch (error) { res.status(500).json({ message: "Failed to fetch user" }); }
  });

  // Admin-only: Create new user
  app.post("/api/users", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { username, email } = req.body;
      const user = await prisma.user.create({ data: { username, email, name: username, role: 'SITE_MANAGER' }, select: SAFE_USER_SELECT });
      res.status(201).json(user);
    } catch (error) { res.status(500).json({ message: "Failed to create user" }); }
  });

  // Users can update their own profile, admins can update any
  app.put("/api/users/:userId", requireAuth, requireOwnership(), async (req, res) => {
    try {
      const { name, site, password, currentPassword } = req.body;
      const caller = req.session.user!;
      const isAdmin = caller.role === 'ADMIN';
      const data: any = {};
      if (name !== undefined) data.name = name;
      // 현장 변경은 관리자만 (현장에 따라 조회 범위가 달라짐)
      if (site !== undefined && isAdmin) data.site = site;
      if (password) {
        if (String(password).length < 8) return res.status(400).json({ message: "비밀번호는 8자 이상이어야 합니다." });
        // 본인 변경은 현재 비밀번호 확인 (세션 탈취 시 계정 영구 장악 방지)
        if (!isAdmin) {
          const me = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { password: true } });
          if (!me?.password || !currentPassword || !(await bcrypt.compare(String(currentPassword), me.password))) {
            return res.status(400).json({ message: "현재 비밀번호가 올바르지 않습니다." });
          }
        }
        data.password = await bcrypt.hash(password, 10);
      }
      const updatedUser = await prisma.user.update({ where: { id: req.params.userId }, data, select: SAFE_USER_SELECT });
      res.json(updatedUser);
    } catch (error) { res.status(500).json({ message: "Failed to update user" }); }
  });

  // Admin-only: Update user role
  const ALLOWED_ROLES = new Set([
    'ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER',
    'APPROVER', 'EXECUTIVE', 'SITE_MANAGER', 'CONTRACTOR', 'MANAGER',
  ]);
  app.put("/api/users/:userId/role", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { role } = req.body;
      // 활성 사용자를 PENDING(가입대기)로 직접 되돌리는 경로 차단
      // 비활성화는 /suspend 엔드포인트 사용
      if (role === 'PENDING') {
        return res.status(400).json({
          message: "활성 사용자를 가입대기 상태로 되돌릴 수 없습니다. 비활성화하려면 '비활성화' 버튼을 사용하세요.",
        });
      }
      if (typeof role !== 'string' || !ALLOWED_ROLES.has(role)) {
        return res.status(400).json({ message: `허용되지 않은 역할입니다. (허용: ${Array.from(ALLOWED_ROLES).join(', ')})` });
      }
      // 자기 자신의 role 변경 금지 (권한 상실·순환 상승 방지)
      if (req.params.userId === req.session.user!.id) {
        return res.status(400).json({ message: "자신의 역할은 변경할 수 없습니다." });
      }
      const updatedUser = await prisma.user.update({
        where: { id: req.params.userId },
        data: { role },
        select: SAFE_USER_SELECT,
      });
      invalidateUserState(req.params.userId);  // 기존 세션에도 즉시 반영
      res.json(updatedUser);
    } catch (error) { res.status(500).json({ message: "Failed to update role" }); }
  });

  // 교육 수강 대상 토글
  app.put("/api/users/:userId/education-target", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { isEducationTarget } = req.body;
      if (typeof isEducationTarget !== 'boolean') {
        return res.status(400).json({ message: "isEducationTarget(boolean) 필수" });
      }
      const updated = await prisma.user.update({
        where: { id: req.params.userId },
        data: { isEducationTarget },
        select: { id: true, name: true, isEducationTarget: true },
      });
      res.json(updated);
    } catch (error) {
      console.error('Failed to update education target:', error);
      res.status(500).json({ message: '교육 수강 대상 설정 실패' });
    }
  });

  // 사용자 비활성화 (활성 → SUSPENDED)
  // 승인자/PENDING 결재 보유 시 가드 정보 반환, force=true로 우회
  app.put("/api/users/:userId/suspend", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { userId } = req.params;
      const { force } = req.body || {};

      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ message: "사용자를 찾을 수 없습니다" });
      }
      if (user.role === 'PENDING') {
        return res.status(400).json({ message: "가입대기 사용자는 비활성화할 수 없습니다. 승인 또는 거절하세요." });
      }
      if ((user as any).status === 'SUSPENDED') {
        return res.status(400).json({ message: "이미 비활성화된 사용자입니다" });
      }

      // 가드: 승인자 지정 팀 + PENDING 결재 확인
      const approverTeamCount = await prisma.team.count({ where: { approverId: userId } });
      const pendingApprovalCount = await prisma.approvalRequest.count({
        where: { approverId: userId, status: 'PENDING' },
      });
      const pendingEduApprovalCount = await prisma.educationApproval.count({
        where: { approverId: userId, status: 'PENDING' },
      });

      const totalPending = pendingApprovalCount + pendingEduApprovalCount;

      if (!force && (approverTeamCount > 0 || totalPending > 0)) {
        return res.status(409).json({
          message: "비활성화 전 확인 필요",
          requiresConfirmation: true,
          warning: {
            approverTeamCount,
            pendingApprovalCount,
            pendingEduApprovalCount,
          },
        });
      }

      const updated = await prisma.user.update({
        where: { id: userId },
        data: { status: 'SUSPENDED' } as any,
        select: SAFE_USER_SELECT,
      });
      await killUserSessions(userId);

      res.json({ message: "사용자가 비활성화되었습니다", user: updated });
    } catch (error) {
      console.error('Failed to suspend user:', error);
      res.status(500).json({ message: "비활성화 중 오류가 발생했습니다" });
    }
  });

  // 사용자 재활성화 (SUSPENDED → ACTIVE)
  app.put("/api/users/:userId/activate", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { userId } = req.params;
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ message: "사용자를 찾을 수 없습니다" });
      }
      if ((user as any).status !== 'SUSPENDED') {
        return res.status(400).json({ message: "비활성 상태의 사용자만 재활성화할 수 있습니다" });
      }

      const updated = await prisma.user.update({
        where: { id: userId },
        data: { status: 'ACTIVE' } as any,
        select: SAFE_USER_SELECT,
      });

      res.json({ message: "사용자가 재활성화되었습니다", user: updated });
    } catch (error) {
      console.error('Failed to activate user:', error);
      res.status(500).json({ message: "재활성화 중 오류가 발생했습니다" });
    }
  });

  // 사용자 이력 이관 (교육 진도·평가·수료증)
  // 담당자 교체 시 이전 계정의 교육 이수 기록을 새 계정으로 옮김
  // Certificate는 unique(userId, courseId) 제약이라 대상에 이미 있으면 skip
  // UserProgress는 대상에 이미 있으면 진도 큰 쪽 유지
  app.post("/api/users/:oldId/transfer-history-to/:newId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { oldId, newId } = req.params;
      const { suspendOriginal } = (req.body || {}) as { suspendOriginal?: boolean };

      if (oldId === newId) {
        return res.status(400).json({ message: "같은 사용자로 이관할 수 없습니다" });
      }

      const [oldUser, newUser] = await Promise.all([
        prisma.user.findUnique({ where: { id: oldId } }),
        prisma.user.findUnique({ where: { id: newId } }),
      ]);
      if (!oldUser) return res.status(404).json({ message: "원본 사용자를 찾을 수 없습니다" });
      if (!newUser) return res.status(404).json({ message: "이관 대상 사용자를 찾을 수 없습니다" });
      if ((newUser as any).status === 'SUSPENDED') {
        return res.status(400).json({ message: "이관 대상이 비활성 계정입니다. 먼저 재활성화하세요." });
      }

      const result = await prisma.$transaction(async (tx) => {
        // 1) UserProgress 이관 — 대상에 같은 코스 있으면 진도 큰 쪽 유지
        const oldProgress = await tx.userProgress.findMany({ where: { userId: oldId } });
        const targetProgress = await tx.userProgress.findMany({ where: { userId: newId } });
        const targetProgressByCourse = new Map(targetProgress.map(p => [p.courseId, p]));

        let progressMoved = 0;
        let progressMerged = 0;
        for (const p of oldProgress) {
          const existing = targetProgressByCourse.get(p.courseId);
          if (existing) {
            // 대상이 이미 있음 → 더 큰 진도값 유지
            if (p.progress > existing.progress || (p.completed && !existing.completed)) {
              await tx.userProgress.update({
                where: { id: existing.id },
                data: {
                  progress: Math.max(p.progress, existing.progress),
                  completed: existing.completed || p.completed,
                  currentStep: Math.max(p.currentStep, existing.currentStep),
                  timeSpent: Math.max(p.timeSpent, existing.timeSpent),
                  lastAccessed: p.lastAccessed > existing.lastAccessed ? p.lastAccessed : existing.lastAccessed,
                },
              });
              progressMerged++;
            }
            // 원본 삭제 (이관됨)
            await tx.userProgress.delete({ where: { id: p.id } });
          } else {
            // 그대로 userId만 변경
            await tx.userProgress.update({ where: { id: p.id }, data: { userId: newId } });
            progressMoved++;
          }
        }

        // 2) UserAssessment 이관 — 중복 방지 없음, 그대로 이관 (평가 시도 이력)
        const assessments = await tx.userAssessment.updateMany({
          where: { userId: oldId },
          data: { userId: newId },
        });

        // 3) Certificate 이관 — unique(userId, courseId) 제약이라 대상에 있으면 skip
        const oldCerts = await tx.certificate.findMany({ where: { userId: oldId } });
        const targetCerts = await tx.certificate.findMany({
          where: { userId: newId },
          select: { courseId: true },
        });
        const targetCourseSet = new Set(targetCerts.map(c => c.courseId));

        let certsMoved = 0;
        let certsSkipped = 0;
        for (const c of oldCerts) {
          if (targetCourseSet.has(c.courseId)) {
            // 대상에 이미 수료증 있음 → 원본 삭제 (skip)
            await tx.certificate.delete({ where: { id: c.id } });
            certsSkipped++;
          } else {
            await tx.certificate.update({ where: { id: c.id }, data: { userId: newId } });
            certsMoved++;
          }
        }

        // 4) 원본 계정 비활성화 (옵션)
        let suspended = false;
        if (suspendOriginal && (oldUser as any).status !== 'SUSPENDED') {
          await tx.user.update({
            where: { id: oldId },
            data: { status: 'SUSPENDED' } as any,
          });
          suspended = true;
        }

        return {
          progressMoved,
          progressMerged,
          assessments: assessments.count,
          certsMoved,
          certsSkipped,
          suspended,
        };
      });

      res.json({
        message: "이력 이관이 완료되었습니다",
        from: { id: oldUser.id, name: oldUser.name || oldUser.username },
        to: { id: newUser.id, name: newUser.name || newUser.username },
        transferred: result,
      });
    } catch (error) {
      console.error('Failed to transfer user history:', error);
      res.status(500).json({ message: "이력 이관 중 오류가 발생했습니다" });
    }
  });

  // Admin-only: Update user site
  app.put("/api/users/:userId/site", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { site, sites } = req.body;
      const data: any = {};
      if (site !== undefined) data.site = site;
      if (sites !== undefined) data.sites = sites; // 쉼표 구분 문자열 ("아산,화성")
      const updatedUser = await prisma.user.update({ where: { id: req.params.userId }, data, select: SAFE_USER_SELECT });
      res.json(updatedUser);
    } catch (error) { res.status(500).json({ message: "Failed to update site" }); }
  });

  // Admin-only: Delete user
  // 해당 사용자의 로그인 세션 즉시 종료 (비활성화·삭제 시 기존 세션으로 계속 사용하는 것 방지)
  // 세션은 메모리 저장소 — 캐시만 비우면 다음 요청에서 세션 재검증 미들웨어가 즉시 로그아웃 처리
  const killUserSessions = async (userId: string) => { invalidateUserState(userId); };

  // 사용자 삭제: 업무 이력(TBM 서명·공지·교육·결재·잠재위험·위험성평가 등)이 하나라도 있으면
  // 실제 삭제 대신 비활성화(SUSPENDED) — cascade로 과거 기록이 사라지거나 FK 오류로 실패하던 문제 방지
  app.delete("/api/users/:userId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const userId = req.params.userId;
      if (userId === req.session.user!.id) {
        return res.status(400).json({ message: "본인 계정은 삭제할 수 없습니다." });
      }
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true, username: true, name: true, status: true,
          _count: { select: {
            ledTeams: true, approverTeams: true, notices: true, createdApprovals: true, signatures: true,
            comments: true, reportDetails: true, requestedApprovals: true, approvalsToApprove: true,
            userProgress: true, userAssessments: true, certificates: true,
            educationApprovalRequests: true, educationApprovalsToApprove: true, documents: true, documentFolders: true,
            potentialRisksCreated: true, potentialRisksReplied: true, workProcessesCreated: true,
            riskAssessmentsAuthored: true, riskAssessmentsApproved: true, raVersionsSubmitted: true,
          } },
        },
      });
      if (!user) return res.status(404).json({ message: "사용자를 찾을 수 없습니다." });
      const historyCount = Object.values(user._count).reduce((a, b) => a + b, 0);

      if (historyCount > 0) {
        await prisma.$transaction([
          prisma.user.update({ where: { id: userId }, data: { status: 'SUSPENDED' } as any }),
          prisma.auditLog.create({ data: {
            action: 'UPDATE', entityType: 'USER', entityId: userId, userId: req.session.user!.id,
            oldValue: { status: user.status } as any, newValue: { status: 'SUSPENDED', reason: '삭제 요청 — 업무 이력 보존을 위해 비활성화' } as any,
            ipAddress: req.ip, userAgent: req.get('user-agent'),
          } }),
        ]);
        await killUserSessions(userId);
        return res.json({
          softDeleted: true,
          message: `${user.name || user.username}님은 업무 이력(${historyCount}건)이 있어 삭제 대신 비활성화했습니다. 로그인은 차단되고 과거 기록은 보존됩니다.`,
        });
      }

      await prisma.$transaction([
        prisma.user.delete({ where: { id: userId } }),
        prisma.auditLog.create({ data: {
          action: 'DELETE', entityType: 'USER', entityId: userId, userId: req.session.user!.id,
          oldValue: { username: user.username, name: user.name } as any,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        } }),
      ]);
      res.json({ softDeleted: false, message: "사용자를 삭제했습니다." });
    } catch (error) {
      console.error('Failed to delete user:', error);
      res.status(500).json({ message: "사용자 삭제에 실패했습니다." });
    }
  });

  // Admin-only: Approve PENDING user (assign role, team, site)
  app.put("/api/users/:userId/approve", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { userId } = req.params;
      const { role, teamId, site } = req.body;

      if (!role || role === 'PENDING' || !ALLOWED_ROLES.has(role)) {
        return res.status(400).json({ message: "유효한 역할을 선택해주세요" });
      }

      // 사용자 존재 및 PENDING 상태 확인
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ message: "사용자를 찾을 수 없습니다" });
      }
      if (user.role !== 'PENDING') {
        return res.status(400).json({ message: "이미 승인된 사용자입니다" });
      }

      // 사용자 승인 (역할, 팀, 현장 할당)
      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          role,
          teamId: teamId ? parseInt(teamId, 10) : null,
          site: site || null
        },
        select: SAFE_USER_SELECT,
      });
      invalidateUserState(userId);

      res.json({
        message: "사용자가 승인되었습니다",
        user: updatedUser
      });
    } catch (error) {
      console.error('Failed to approve user:', error);
      res.status(500).json({ message: "사용자 승인 중 오류가 발생했습니다" });
    }
  });

  // Admin-only: Reject PENDING user (delete account)
  app.delete("/api/users/:userId/reject", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { userId } = req.params;

      // 사용자 존재 및 PENDING 상태 확인
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ message: "사용자를 찾을 수 없습니다" });
      }
      if (user.role !== 'PENDING') {
        return res.status(400).json({ message: "PENDING 상태의 사용자만 거절할 수 있습니다" });
      }

      // 사용자 삭제
      await prisma.user.delete({ where: { id: userId } });

      res.json({ message: "가입 요청이 거절되었습니다" });
    } catch (error) {
      console.error('Failed to reject user:', error);
      res.status(500).json({ message: "가입 거절 중 오류가 발생했습니다" });
    }
  });

  // EDUCATION MONITORING
  // Admin/Safety Team: Get education overview for monitoring dashboard
  app.get("/api/admin/education-overview", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      // Fetch all users with their basic info — 교육 수강 대상(isEducationTarget=true)만.
      // 임원·결재자처럼 수강 대상이 아닌 사용자는 관리자가 플래그로 제외 가능.
      // 활성 사용자만 (비활성화·승인대기 제외), 비활성 팀 소속 제외 (팀 미배정은 포함)
      const users = await prisma.user.findMany({
        where: {
          isEducationTarget: true,
          status: 'ACTIVE',
          role: { not: 'PENDING' },
          OR: [{ teamId: null }, { team: { isActive: true } }],
        } as any,
        select: {
          id: true,
          username: true,
          name: true,
          role: true,
          site: true,
          teamId: true,
          team: {
            select: {
              id: true,
              name: true,
              site: true,
              leaderId: true
            }
          }
        },
        orderBy: { name: 'asc' }
      });

      // Fetch all courses
      const courses = await prisma.course.findMany({
        select: {
          id: true,
          title: true,
          description: true,
          duration: true,
          type: true
        },
        orderBy: { createdAt: 'desc' }
      });

      // 집계 대상 사용자 것만 (대상 외 사용자 기록이 섞여 이수율이 100% 넘던 문제)
      const targetUserIds = users.map(u => u.id);
      const allProgress = await prisma.userProgress.findMany({
        where: { userId: { in: targetUserIds } },
        select: {
          userId: true,
          courseId: true,
          progress: true,
          completed: true,
          timeSpent: true,
          lastAccessed: true
        }
      });

      const allAssessments = await prisma.userAssessment.findMany({
        where: { userId: { in: targetUserIds } },
        select: {
          userId: true,
          courseId: true,
          passed: true,
          score: true,
          completedAt: true
        }
      });

      res.json({
        users,
        courses,
        allProgress,
        allAssessments
      });
    } catch (error) {
      console.error("Failed to fetch education overview:", error);
      res.status(500).json({ message: "교육 현황을 불러오는데 실패했습니다" });
    }
  });

  // Admin Dashboard Stats API
  app.get("/api/admin/dashboard-stats", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const now = new Date();
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

      // Users stats
      const totalUsers = await prisma.user.count();
      // PENDING이 아닌 사용자를 활성 사용자로 간주
      const activeUsers = await prisma.user.count({
        where: { role: { not: 'PENDING' } }
      });
      const newUsersThisMonth = await prisma.user.count({
        where: { createdAt: { gte: startOfMonth } }
      });

      // Teams stats — TBM 작성률 분모: 활성 팀, 안전환경보건팀 제외 (일별 현황과 같은 기준)
      const totalTeams = await prisma.team.count({
        where: { isActive: true, NOT: { name: { contains: '안전환경보건팀' } } },
      });

      // Education stats
      const totalCourses = await prisma.course.count();
      const completedEducation = await prisma.userProgress.count({
        where: { completed: true }
      });
      const inProgressEducation = await prisma.userProgress.count({
        where: { completed: false, progress: { gt: 0 } }
      });

      // TBM stats (DailyReport)
      const todayTbmCount = await prisma.dailyReport.count({
        where: {
          reportDate: {
            gte: startOfToday,
            lte: endOfToday
          }
        }
      });
      const thisMonthTbmCount = await prisma.dailyReport.count({
        where: {
          reportDate: { gte: startOfMonth }
        }
      });

      // TBM 작성률 계산 (공휴일 제외 영업일 기준)
      const year = now.getFullYear();
      const month = now.getMonth() + 1;
      const today = now.getDate();

      // 공휴일 조회
      const monthStartDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
      const monthEndDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      const holidays = await prisma.holiday.findMany({
        where: {
          date: { gte: monthStartDate, lte: monthEndDate },
          OR: [{ site: null }] // 전체 적용 공휴일
        }
      });
      const holidayDays = new Set(holidays.map(h => new Date(h.date).getUTCDate()));

      // 영업일 계산 (오늘까지)
      let businessDays = 0;
      for (let day = 1; day <= today; day++) {
        const date = new Date(year, month - 1, day);
        const dayOfWeek = date.getDay();
        if (dayOfWeek !== 0 && dayOfWeek !== 6 && !holidayDays.has(day)) {
          businessDays++;
        }
      }

      // TBM 작성률 = 작성된 TBM 수 / (팀 수 * 영업일)
      const tbmExpected = totalTeams * businessDays;
      const tbmCompletionRate = tbmExpected > 0 ? Math.round((thisMonthTbmCount / tbmExpected) * 100) : 0;

      // Inspection stats (SafetyInspection)
      const pendingInspections = await prisma.safetyInspection.count({
        where: { isCompleted: false }
      });
      const completedInspectionsThisMonth = await prisma.safetyInspection.count({
        where: {
          isCompleted: true,
          completedAt: { gte: startOfMonth }
        }
      });

      res.json({
        users: {
          total: totalUsers,
          active: activeUsers,
          newThisMonth: newUsersThisMonth
        },
        teams: {
          total: totalTeams
        },
        education: {
          total: totalCourses,
          completed: completedEducation,
          inProgress: inProgressEducation
        },
        tbm: {
          todayCount: todayTbmCount,
          thisMonthCount: thisMonthTbmCount,
          completionRate: tbmCompletionRate,
          businessDays: businessDays,
          expected: tbmExpected
        },
        inspection: {
          pendingCount: pendingInspections,
          completedThisMonth: completedInspectionsThisMonth
        }
      });
    } catch (error) {
      console.error("Failed to fetch dashboard stats:", error);
      res.status(500).json({ message: "대시보드 통계를 불러오는데 실패했습니다" });
    }
  });

  // TEAM MANAGEMENT
  app.get("/api/teams", async (req, res) => {
    try {
      const { site, includeInactive } = req.query;
      const whereClause: any = {};
      if (site) whereClause.site = site as string;
      // 기본은 활성 팀만. ?includeInactive=1로 비활성 포함 (팀 관리 페이지용)
      if (includeInactive !== '1' && includeInactive !== 'true') {
        whereClause.isActive = true;
      }
      const teams = await prisma.team.findMany({
        where: whereClause,
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
        include: {
          leader: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          department: true,
        }
      });
      res.json(teams);
    } catch (error) { res.status(500).json({ message: "Failed to fetch teams" }); }
  });

  // ==================== 부서 (Departments) ====================
  app.get("/api/departments", requireAuth, async (req, res) => {
    try {
      const { site } = req.query;
      const where: any = {};
      if (site) where.site = site as string;
      const depts = await prisma.department.findMany({
        where,
        orderBy: [{ site: 'asc' }, { displayOrder: 'asc' }, { name: 'asc' }],
        include: {
          teams: {
            where: { isActive: true },
            select: { id: true, name: true, site: true },
            orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
          },
        },
      });
      res.json(depts);
    } catch (error) {
      console.error("Failed to list departments:", error);
      res.status(500).json({ message: "부서 목록 조회 실패" });
    }
  });

  app.post("/api/departments", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { name, site, displayOrder } = req.body;
      if (!name || !site) return res.status(400).json({ message: "이름과 사이트는 필수입니다" });
      const created = await prisma.department.create({
        data: { name: name.trim(), site, displayOrder: displayOrder ?? 0 },
      });
      await prisma.auditLog.create({
        data: {
          action: 'CREATE', entityType: 'DEPARTMENT', entityId: String(created.id),
          userId: req.session.user!.id,
          newValue: { name: created.name, site: created.site } as any,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        },
      });
      res.status(201).json(created);
    } catch (error: any) {
      if (error?.code === 'P2002') {
        return res.status(400).json({ message: "같은 사이트에 동일 이름의 부서가 이미 있습니다" });
      }
      console.error("Failed to create department:", error);
      res.status(500).json({ message: "부서 생성 실패" });
    }
  });

  app.put("/api/departments/:id", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { name, site, displayOrder } = req.body;
      const before = await prisma.department.findUnique({ where: { id } });
      if (!before) return res.status(404).json({ message: "부서를 찾을 수 없습니다" });
      const updated = await prisma.department.update({
        where: { id },
        data: {
          name: name?.trim() ?? undefined,
          site: site ?? undefined,
          displayOrder: displayOrder ?? undefined,
        },
      });
      await prisma.auditLog.create({
        data: {
          action: 'UPDATE', entityType: 'DEPARTMENT', entityId: String(id),
          userId: req.session.user!.id,
          oldValue: { name: before.name, site: before.site } as any,
          newValue: { name: updated.name, site: updated.site } as any,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        },
      });
      res.json(updated);
    } catch (error) {
      console.error("Failed to update department:", error);
      res.status(500).json({ message: "부서 수정 실패" });
    }
  });

  app.delete("/api/departments/:id", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const dept = await prisma.department.findUnique({ where: { id }, include: { _count: { select: { teams: true } } } });
      if (!dept) return res.status(404).json({ message: "부서를 찾을 수 없습니다" });
      // Team은 SetNull이라 삭제해도 팀 자체는 유지됨 (departmentId만 null로)
      await prisma.department.delete({ where: { id } });
      await prisma.auditLog.create({
        data: {
          action: 'DELETE', entityType: 'DEPARTMENT', entityId: String(id),
          userId: req.session.user!.id,
          oldValue: { name: dept.name, site: dept.site, teamCount: dept._count.teams } as any,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        },
      });
      res.json({ message: `부서가 삭제되었습니다. (소속 팀 ${dept._count.teams}개는 유지되며 소속만 해제됨)` });
    } catch (error) {
      console.error("Failed to delete department:", error);
      res.status(500).json({ message: "부서 삭제 실패" });
    }
  });

  app.get("/api/teams/:teamId", requireAuth, async (req, res) => {
    try {
      const team = await prisma.team.findUnique({
        where: { id: parseInt(req.params.teamId) },
        include: {
          members: { select: SAFE_USER_SELECT },
          leader: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          department: true,
        }
      });
      if (!team) return res.status(404).json({ message: "Team not found" });
      res.json(team);
    } catch (error) { res.status(500).json({ message: "Failed to fetch team" }); }
  });

  // 팀 생성 (ADMIN만)
  app.post("/api/teams", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { name, site, departmentId } = req.body;

      if (!name || !site) {
        return res.status(400).json({ message: "팀 이름과 현장(site)을 입력해주세요." });
      }

      // 이름 중복 확인 — 활성 팀에서만. 비활성(soft-deleted) 팀은 재활성화로 안내.
      const existingTeam = await prisma.team.findFirst({
        where: { name, site }
      });

      if (existingTeam) {
        if (existingTeam.isActive) {
          return res.status(409).json({ message: "동일한 이름의 팀이 해당 현장에 이미 존재합니다." });
        }
        return res.status(409).json({
          message: `"${name}" 팀이 비활성 상태로 존재합니다. 팀 관리에서 "비활성 팀 포함"을 켠 뒤 재활성화하세요.`,
        });
      }

      const newTeam = await prisma.team.create({
        data: {
          name,
          site,
          departmentId: departmentId ? parseInt(departmentId) : null,
        },
        include: { leader: { select: SAFE_USER_SELECT }, approver: { select: SAFE_USER_SELECT }, department: true }
      });

      console.log(`팀 생성: ${name} (${site})`);
      res.status(201).json(newTeam);
    } catch (error) {
      console.error('Failed to create team:', error);
      res.status(500).json({ message: "팀 생성에 실패했습니다." });
    }
  });

  // 팀 수정 (ADMIN만)
  app.put("/api/teams/:teamId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { teamId } = req.params;
      const { name, site, departmentId } = req.body;

      const team = await prisma.team.findUnique({
        where: { id: parseInt(teamId) }
      });

      if (!team) {
        return res.status(404).json({ message: "팀을 찾을 수 없습니다." });
      }

      // 이름 중복 확인 (자기 자신 제외)
      if (name) {
        const existingTeam = await prisma.team.findFirst({
          where: {
            name,
            site: site || team.site,
            id: { not: parseInt(teamId) }
          }
        });

        if (existingTeam) {
          return res.status(409).json({ message: "동일한 이름의 팀이 해당 현장에 이미 존재합니다." });
        }
      }

      // 이름 변경 시: 기존 보고서·결재에 이전 팀명을 스냅샷으로 고정 (과거 기록은 당시 팀명 유지)
      if (name && name !== team.name) {
        await prisma.dailyReport.updateMany({ where: { teamId: team.id, teamNameSnapshot: null }, data: { teamNameSnapshot: team.name } });
        await prisma.monthlyApproval.updateMany({ where: { teamId: team.id, teamNameSnapshot: null }, data: { teamNameSnapshot: team.name } });
      }

      const updatedTeam = await prisma.team.update({
        where: { id: parseInt(teamId) },
        data: {
          ...(name && { name }),
          ...(site && { site }),
          // departmentId: null 명시 = 부서 해제, 숫자 = 부서 지정, undefined = 유지
          ...(departmentId !== undefined && {
            departmentId: departmentId === null || departmentId === '' ? null : parseInt(departmentId),
          }),
        },
        include: { leader: { select: SAFE_USER_SELECT }, approver: { select: SAFE_USER_SELECT }, department: true }
      });

      console.log(`팀 수정: ${updatedTeam.name}`);
      res.json(updatedTeam);
    } catch (error) {
      console.error('Failed to update team:', error);
      res.status(500).json({ message: "팀 수정에 실패했습니다." });
    }
  });

  // 팀 비활성화 (ADMIN만) - Soft delete. 팀원·데이터 모두 유지, 목록에서만 숨김.
  app.delete("/api/teams/:teamId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { teamId } = req.params;
      const teamIdNum = parseInt(teamId);

      const team = await prisma.team.findUnique({ where: { id: teamIdNum } });
      if (!team) {
        return res.status(404).json({ message: "팀을 찾을 수 없습니다." });
      }
      if (!team.isActive) {
        return res.status(400).json({ message: "이미 비활성 상태입니다." });
      }

      // Soft delete — 데이터(DailyReport·서명 등) + 팀원 모두 유지, isActive만 false로.
      await prisma.$transaction(async (tx) => {
        await tx.team.update({
          where: { id: teamIdNum },
          data: { isActive: false },
        });
        // 비활성화 시점 팀명 스냅샷 (PUT /deactivate와 동일 동작)
        await tx.dailyReport.updateMany({ where: { teamId: teamIdNum, teamNameSnapshot: null }, data: { teamNameSnapshot: team.name } });
        await tx.monthlyApproval.updateMany({ where: { teamId: teamIdNum, teamNameSnapshot: null }, data: { teamNameSnapshot: team.name } });
        await tx.auditLog.create({
          data: {
            action: 'DELETE',
            entityType: 'TEAM',
            entityId: String(teamIdNum),
            userId: req.session.user!.id,
            oldValue: { name: team.name, site: team.site } as any,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          },
        });
      });

      console.log(`팀 비활성화 (soft delete): ${team.name}`);
      res.json({ message: "팀이 비활성화되었습니다. 데이터는 유지됩니다." });
    } catch (error) {
      console.error('Failed to delete team:', error);
      res.status(500).json({ message: "팀 삭제에 실패했습니다." });
    }
  });

  // 팀 재활성화
  app.put("/api/teams/:teamId/reactivate", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const teamIdNum = parseInt(req.params.teamId);
      const team = await prisma.team.findUnique({ where: { id: teamIdNum } });
      if (!team) return res.status(404).json({ message: "팀을 찾을 수 없습니다." });
      if (team.isActive) return res.status(400).json({ message: "이미 활성 상태입니다." });

      await prisma.$transaction(async (tx) => {
        await tx.team.update({ where: { id: teamIdNum }, data: { isActive: true } });
        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'TEAM',
            entityId: String(teamIdNum),
            userId: req.session.user!.id,
            newValue: { reactivated: true } as any,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          },
        });
      });
      res.json({ message: "팀이 재활성화되었습니다." });
    } catch (error) {
      console.error('Failed to reactivate team:', error);
      res.status(500).json({ message: "팀 재활성화에 실패했습니다." });
    }
  });

  // 비활성화 미리보기 — 영향 범위 계산 (UI 안내 모달에 표시)
  app.get("/api/teams/:teamId/deactivate-preview", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const teamIdNum = parseInt(req.params.teamId);
      if (isNaN(teamIdNum)) return res.status(400).json({ message: "Invalid team ID" });

      const team = await prisma.team.findUnique({
        where: { id: teamIdNum },
        select: { id: true, name: true, site: true, isActive: true, leaderId: true, approverId: true },
      });
      if (!team) return res.status(404).json({ message: "팀을 찾을 수 없습니다." });

      const [reportCount, approvalCount, pendingApprovalCount, memberCount, teamMemberCount] = await Promise.all([
        prisma.dailyReport.count({ where: { teamId: teamIdNum } }),
        prisma.monthlyApproval.count({ where: { teamId: teamIdNum } }),
        prisma.approvalRequest.count({ where: { monthlyReport: { teamId: teamIdNum }, status: 'PENDING' } }),
        prisma.user.count({ where: { teamId: teamIdNum } }),
        prisma.teamMember.count({ where: { teamId: teamIdNum, isActive: true } }),
      ]);

      res.json({
        team,
        reportCount,
        approvalCount,
        pendingApprovalCount,
        memberCount,
        teamMemberCount,
      });
    } catch (error) {
      console.error('Failed to preview deactivate:', error);
      res.status(500).json({ message: "미리보기 조회 실패" });
    }
  });

  // 팀 비활성화 — 그 시점 팀 이름을 모든 과거 TBM·월별결재에 스냅샷 저장 + isActive=false
  app.put("/api/teams/:teamId/deactivate", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const teamIdNum = parseInt(req.params.teamId);
      if (isNaN(teamIdNum)) return res.status(400).json({ message: "Invalid team ID" });

      const team = await prisma.team.findUnique({ where: { id: teamIdNum } });
      if (!team) return res.status(404).json({ message: "팀을 찾을 수 없습니다." });
      if (!team.isActive) return res.status(400).json({ message: "이미 비활성 상태입니다." });

      const result = await prisma.$transaction(async (tx) => {
        // 스냅샷이 없는 DailyReport 전체에 현재 team.name 저장
        const reports = await tx.dailyReport.updateMany({
          where: { teamId: teamIdNum, teamNameSnapshot: null },
          data: { teamNameSnapshot: team.name },
        });
        // 스냅샷이 없는 MonthlyApproval 전체에 현재 team.name 저장
        const approvals = await tx.monthlyApproval.updateMany({
          where: { teamId: teamIdNum, teamNameSnapshot: null },
          data: { teamNameSnapshot: team.name },
        });
        // 팀 비활성화
        await tx.team.update({ where: { id: teamIdNum }, data: { isActive: false } });
        // AuditLog
        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'TEAM',
            entityId: String(teamIdNum),
            userId: req.session.user!.id,
            newValue: {
              deactivated: true,
              teamName: team.name,
              snapshottedReports: reports.count,
              snapshottedApprovals: approvals.count,
            } as any,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          },
        });
        return { snapshottedReports: reports.count, snapshottedApprovals: approvals.count };
      });

      res.json({
        message: `${team.name} 비활성화 완료. 과거 TBM ${result.snapshottedReports}건·결재 ${result.snapshottedApprovals}건에 팀 이름 스냅샷 저장됨.`,
        ...result,
      });
    } catch (error) {
      console.error('Failed to deactivate team:', error);
      res.status(500).json({ message: "팀 비활성화에 실패했습니다." });
    }
  });

  app.get("/api/teams/:teamId/template", requireAuth, async (req, res) => {
    try {
      const teamIdNum = parseInt(req.params.teamId);
      let template = await prisma.checklistTemplate.findFirst({
        where: { teamId: teamIdNum },
        include: { templateItems: { where: { isActive: true }, orderBy: { displayOrder: 'asc' } } },
      });
      // 없으면 즉시 생성 — 편집 시 template.id가 필요하므로 (다른 팀 복사·PUT 저장에 필수)
      if (!template) {
        const team = await prisma.team.findUnique({ where: { id: teamIdNum }, select: { name: true } });
        template = await prisma.checklistTemplate.create({
          data: {
            teamId: teamIdNum,
            name: team?.name ? `${team.name} 체크리스트` : '기본 체크리스트',
          },
          include: { templateItems: { where: { isActive: true }, orderBy: { displayOrder: 'asc' } } },
        });
      }
      res.json(template);
    } catch (error) {
      console.error("Failed to fetch/create checklist template:", error);
      res.status(500).json({ message: "Failed to fetch checklist template" });
    }
  });

  app.get("/api/teams/:teamId/users", requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;
      const users = await prisma.user.findMany({ where: { teamId: parseInt(teamId) }, orderBy: { name: 'asc' }, select: SAFE_USER_SELECT });
      res.json(users);
    } catch (error) { res.status(500).json({ message: "Failed to fetch team users" }); }
  });

  // GET /api/teams/:teamId/members - 팀 멤버 목록 조회 (월별 보고서에서 사용)
  app.get("/api/teams/:teamId/members", requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;
      const users = await prisma.user.findMany({
        where: { teamId: parseInt(teamId) },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          username: true,
          role: true,
        }
      });
      res.json(users);
    } catch (error) {
      console.error('Failed to fetch team members:', error);
      res.status(500).json({ message: "Failed to fetch team members" });
    }
  });

  // 본인 팀(소속 or 리더) 또는 ADMIN/SAFETY_TEAM만 멤버 관리 허용 (IDOR 차단)
  const canManageTeam = async (sessionUser: any, teamId: number): Promise<boolean> => {
    if (['ADMIN', 'SAFETY_TEAM'].includes(sessionUser.role)) return true;
    if (sessionUser.teamId === teamId) return true;
    const asLeader = await prisma.team.findFirst({ where: { id: teamId, leaderId: sessionUser.id }, select: { id: true } });
    return !!asLeader;
  };

  app.post("/api/teams/:teamId/members", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE', 'APPROVER'), async (req, res) => {
    try {
      const { userId } = req.body;
      const teamId = parseInt(req.params.teamId);
      if (isNaN(teamId)) return res.status(400).json({ message: "Invalid team ID" });
      if (!(await canManageTeam(req.session.user!, teamId))) {
        return res.status(403).json({ message: "본인 팀의 멤버만 관리할 수 있습니다." });
      }
      // 관리자·안전팀이 아니면 소속 팀이 없는 일반 사용자만 끌어올 수 있음 (다른 팀원·관리자 빼오기 방지)
      const target = await prisma.user.findUnique({ where: { id: userId }, select: { teamId: true, role: true } });
      if (!target) return res.status(404).json({ message: "사용자를 찾을 수 없습니다." });
      const caller = req.session.user!;
      if (!['ADMIN', 'SAFETY_TEAM'].includes(caller.role)) {
        if (target.role === 'ADMIN' || target.role === 'SAFETY_TEAM') return res.status(403).json({ message: "관리자·안전팀 계정은 팀에 추가할 수 없습니다." });
        if (target.teamId && target.teamId !== teamId) return res.status(403).json({ message: "다른 팀 소속 사용자입니다. 관리자에게 팀 이동을 요청하세요." });
      }
      const updatedUser = await prisma.user.update({ where: { id: userId }, data: { teamId }, select: SAFE_USER_SELECT });
      invalidateUserState(userId);
      res.status(201).json(updatedUser);
    } catch (error) { res.status(500).json({ message: "Failed to add member" }); }
  });

  app.delete("/api/teams/:teamId/members/:userId", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE', 'APPROVER'), async (req, res) => {
    try {
      const teamId = parseInt(req.params.teamId);
      if (isNaN(teamId)) return res.status(400).json({ message: "Invalid team ID" });
      if (!(await canManageTeam(req.session.user!, teamId))) {
        return res.status(403).json({ message: "본인 팀의 멤버만 관리할 수 있습니다." });
      }
      // 이 팀 소속인 경우만 제외 (다른 팀 사용자를 팀에서 빼는 것 방지)
      const r = await prisma.user.updateMany({ where: { id: req.params.userId, teamId }, data: { teamId: null } });
      if (r.count === 0) return res.status(404).json({ message: "이 팀 소속 사용자가 아닙니다." });
      invalidateUserState(req.params.userId);
      res.status(204).send();
    } catch (error) { res.status(500).json({ message: "Failed to remove member" }); }
  });

  app.put("/api/teams/:teamId/leader", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { userId } = req.body;
      const teamId = parseInt(req.params.teamId);
      if (isNaN(teamId)) {
        return res.status(400).json({ message: "Invalid team ID" });
      }
      const updatedTeam = await prisma.team.update({ where: { id: teamId }, data: { leaderId: userId } });
      res.json(updatedTeam);
    } catch (error) { res.status(500).json({ message: "Failed to set team leader" }); }
  });

  // 팀 결재자 설정 API
  app.put("/api/teams/:teamId/approver", requireAuth, requireRole('ADMIN', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'EXECUTIVE', 'APPROVER'), async (req, res) => {
    try {
      const { userId } = req.body;
      // 관리 권한 있는 팀만 (다른 팀 결재자를 자신으로 바꿔 결재하는 것 방지), 관리자 외엔 본인 지정 불가
      const approverTeamId = parseInt(req.params.teamId);
      const caller = req.session.user!;
      if (!(await canManageTeam(caller, approverTeamId))) {
        return res.status(403).json({ message: "본인 팀의 결재자만 지정할 수 있습니다." });
      }
      if (userId && userId === caller.id && caller.role !== 'ADMIN') {
        return res.status(403).json({ message: "본인을 결재자로 지정할 수 없습니다." });
      }

      // userId가 null이 아닌 경우 역할 검증
      if (userId) {
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, role: true, name: true, username: true }
        });

        if (!user) {
          return res.status(404).json({
            message: "선택한 사용자를 찾을 수 없습니다."
          });
        }

        // 결재자는 ADMIN, SAFETY_TEAM, TEAM_LEADER, EXECUTIVE_LEADER, APPROVER, EXECUTIVE 역할 가능
        const allowedRoles = ['ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER', 'APPROVER', 'EXECUTIVE'];
        if (!allowedRoles.includes(user.role)) {
          return res.status(403).json({
            message: "결재자는 관리자, 팀장, 임원팀장, 또는 결재자 역할을 가진 사용자만 지정할 수 있습니다.",
            userRole: user.role
          });
        }
      }

      // 결재자 변경 시 대기 중인 월별 결재도 새 결재자에게 이관 (이전엔 예전 결재자에게 묶여 새 결재자가 못 봄)
      const [updatedTeam, moved] = await prisma.$transaction(async (tx) => {
        const t = await tx.team.update({
          where: { id: parseInt(req.params.teamId) },
          data: { approverId: userId },
          include: {
            leader: { select: SAFE_USER_SELECT },
            approver: { select: SAFE_USER_SELECT }
          }
        });
        let movedCount = 0;
        if (userId) {
          const r = await tx.approvalRequest.updateMany({
            where: { status: 'PENDING', monthlyReport: { teamId: t.id }, approverId: { not: userId } },
            data: { approverId: userId },
          });
          movedCount = r.count;
          await tx.monthlyApproval.updateMany({ where: { teamId: t.id, status: { in: ['DRAFT', 'PENDING'] } }, data: { approverId: userId } });
        }
        return [t, movedCount] as const;
      });

      res.json({ ...updatedTeam, movedPendingApprovals: moved });
    } catch (error) {
      console.error("Failed to set team approver:", error);
      res.status(500).json({ message: "Failed to set team approver" });
    }
  });

  // TEAM MEMBER MANAGEMENT (User 계정 없는 팀원 관리)
  // 팀원 목록 조회
  app.get("/api/teams/:teamId/team-members", requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;
      const teamMembers = await prisma.teamMember.findMany({
        where: { teamId: parseInt(teamId), isActive: true },
        orderBy: { name: 'asc' }
      });
      res.json(teamMembers);
    } catch (error) {
      console.error("Failed to fetch team members:", error);
      res.status(500).json({ message: "팀원 목록을 불러오는데 실패했습니다" });
    }
  });

  // 팀원 추가
  app.post("/api/teams/:teamId/team-members", requireAuth, requireRole('TEAM_LEADER', 'EXECUTIVE_LEADER', 'ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { teamId } = req.params;
      const { name, position } = req.body;

      if (!name || name.trim().length === 0) {
        return res.status(400).json({ message: "팀원 이름은 필수입니다" });
      }

      // 팀 소유권 검증: TEAM_LEADER 또는 EXECUTIVE_LEADER는 자신의 팀만 수정 가능
      if (req.session.user!.role === 'TEAM_LEADER' || req.session.user!.role === 'EXECUTIVE_LEADER') {
        const team = await prisma.team.findUnique({
          where: { id: parseInt(teamId) }
        });

        if (!team || team.leaderId !== req.session.user!.id) {
          return res.status(403).json({ message: "자신의 팀만 관리할 수 있습니다" });
        }
      }

      // 트랜잭션: TeamMember 생성 + 히스토리 ADD + AuditLog
      const teamMember = await prisma.$transaction(async (tx) => {
        const created = await tx.teamMember.create({
          data: {
            teamId: parseInt(teamId),
            name: name.trim(),
            position: position?.trim() || null,
            isActive: true,
          },
        });
        await tx.teamMemberHistory.create({
          data: {
            memberId: created.id,
            action: 'ADD',
            actorId: req.session.user!.id,
          },
        });
        await tx.auditLog.create({
          data: {
            action: 'CREATE',
            entityType: 'TEAM_MEMBER',
            entityId: String(created.id),
            userId: req.session.user!.id,
            newValue: { teamId: created.teamId, name: created.name, position: created.position } as any,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          },
        });
        return created;
      });

      res.status(201).json(teamMember);
    } catch (error) {
      console.error("Failed to add team member:", error);
      res.status(500).json({ message: "팀원 추가에 실패했습니다" });
    }
  });

  // 팀원 정보 수정
  app.put("/api/teams/:teamId/team-members/:memberId", requireAuth, requireRole('TEAM_LEADER', 'EXECUTIVE_LEADER', 'ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { teamId, memberId } = req.params;
      const { name, position, isActive } = req.body;

      if (!name || name.trim().length === 0) {
        return res.status(400).json({ message: "팀원 이름은 필수입니다" });
      }

      // 팀 소유권 검증: TEAM_LEADER 또는 EXECUTIVE_LEADER는 자신의 팀만 수정 가능
      if (req.session.user!.role === 'TEAM_LEADER' || req.session.user!.role === 'EXECUTIVE_LEADER') {
        const team = await prisma.team.findUnique({
          where: { id: parseInt(teamId) }
        });

        if (!team || team.leaderId !== req.session.user!.id) {
          return res.status(403).json({ message: "자신의 팀만 관리할 수 있습니다" });
        }
      }

      // 트랜잭션: 수정 + isActive 토글 시 히스토리 기록 + AuditLog
      const teamMember = await prisma.$transaction(async (tx) => {
        const before = await tx.teamMember.findUnique({ where: { id: parseInt(memberId) } });
        if (!before) throw new Error('팀원을 찾을 수 없습니다');
        // URL의 팀 소속 팀원만 (다른 팀 팀원 id로 수정·삭제하는 것 방지)
        if (before.teamId !== parseInt(teamId)) throw new Error('팀원을 찾을 수 없습니다');

        const updated = await tx.teamMember.update({
          where: { id: parseInt(memberId) },
          data: {
            name: name.trim(),
            position: position?.trim() || null,
            isActive: isActive !== undefined ? isActive : undefined,
          },
        });

        // isActive 상태가 실제로 바뀐 경우만 히스토리 기록
        if (isActive !== undefined && before.isActive !== updated.isActive) {
          await tx.teamMemberHistory.create({
            data: {
              memberId: updated.id,
              action: updated.isActive ? 'ADD' : 'REMOVE',
              actorId: req.session.user!.id,
            },
          });
        }

        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'TEAM_MEMBER',
            entityId: String(updated.id),
            userId: req.session.user!.id,
            oldValue: { name: before.name, position: before.position, isActive: before.isActive } as any,
            newValue: { name: updated.name, position: updated.position, isActive: updated.isActive } as any,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          },
        });
        return updated;
      });

      res.json(teamMember);
    } catch (error) {
      console.error("Failed to update team member:", error);
      res.status(500).json({ message: "팀원 정보 수정에 실패했습니다" });
    }
  });

  // 팀원 삭제 (soft delete)
  app.delete("/api/teams/:teamId/team-members/:memberId", requireAuth, requireRole('TEAM_LEADER', 'EXECUTIVE_LEADER', 'ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { teamId, memberId } = req.params;

      // 팀 소유권 검증: TEAM_LEADER 또는 EXECUTIVE_LEADER는 자신의 팀만 수정 가능
      if (req.session.user!.role === 'TEAM_LEADER' || req.session.user!.role === 'EXECUTIVE_LEADER') {
        const team = await prisma.team.findUnique({
          where: { id: parseInt(teamId) }
        });

        if (!team || team.leaderId !== req.session.user!.id) {
          return res.status(403).json({ message: "자신의 팀만 관리할 수 있습니다" });
        }
      }

      // 트랜잭션: soft delete + 히스토리 REMOVE + AuditLog
      await prisma.$transaction(async (tx) => {
        const before = await tx.teamMember.findUnique({ where: { id: parseInt(memberId) } });
        if (!before) throw new Error('팀원을 찾을 수 없습니다');
        // URL의 팀 소속 팀원만 (다른 팀 팀원 id로 수정·삭제하는 것 방지)
        if (before.teamId !== parseInt(teamId)) throw new Error('팀원을 찾을 수 없습니다');

        // 이미 비활성이면 히스토리 중복 방지
        if (!before.isActive) {
          return;
        }

        await tx.teamMember.update({
          where: { id: parseInt(memberId) },
          data: { isActive: false },
        });
        await tx.teamMemberHistory.create({
          data: {
            memberId: parseInt(memberId),
            action: 'REMOVE',
            actorId: req.session.user!.id,
          },
        });
        await tx.auditLog.create({
          data: {
            action: 'DELETE',
            entityType: 'TEAM_MEMBER',
            entityId: String(memberId),
            userId: req.session.user!.id,
            oldValue: { name: before.name, position: before.position, teamId: before.teamId } as any,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          },
        });
      });

      res.status(204).send();
    } catch (error) {
      console.error("Failed to delete team member:", error);
      res.status(500).json({ message: "팀원 삭제에 실패했습니다" });
    }
  });

  // 같은 이름의 다른 사이트 팀 조회 (김동현 차장 전용 기능)
  app.get("/api/teams/:teamId/same-name-other-site", requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;
      const currentUser = req.session.user!;

      // seeyou.kim 사용자만 이 기능 사용 가능
      if (currentUser.username !== 'seeyou.kim') {
        return res.status(403).json({ message: "이 기능은 사용할 수 없습니다" });
      }

      // 현재 팀 조회
      const currentTeam = await prisma.team.findUnique({
        where: { id: parseInt(teamId) }
      });

      if (!currentTeam) {
        return res.status(404).json({ message: "팀을 찾을 수 없습니다" });
      }

      // 같은 이름이지만 다른 사이트에 있는 팀 조회
      const otherSiteTeam = await prisma.team.findFirst({
        where: {
          name: currentTeam.name,
          site: { not: currentTeam.site }
        }
      });

      if (!otherSiteTeam) {
        return res.json({ exists: false, team: null });
      }

      res.json({ exists: true, team: otherSiteTeam });
    } catch (error) {
      console.error("Failed to find same-name other-site team:", error);
      res.status(500).json({ message: "팀 조회에 실패했습니다" });
    }
  });

  // SAFETY INSPECTION MANAGEMENT (월별 안전점검)
  // 안전점검 목록 조회
  app.get("/api/safety-inspections", requireAuth, async (req, res) => {
    try {
      const { teamId, year, month } = req.query;

      const where: any = {};
      if (teamId) where.teamId = parseInt(teamId as string);
      if (year) where.year = parseInt(year as string);
      if (month) where.month = parseInt(month as string);
      const vSitesList = viewerSites(req.session.user);
      if (vSitesList) where.team = { site: { in: vSitesList } };  // 본인 현장만

      const inspections = await prisma.safetyInspection.findMany({
        where,
        include: {
          team: true,
          inspectionItems: true
        },
        orderBy: [
          { year: 'desc' },
          { month: 'desc' }
        ]
      });

      res.json(inspections);
    } catch (error) {
      console.error("Failed to fetch safety inspections:", error);
      res.status(500).json({ message: "안전점검 목록을 불러오는데 실패했습니다" });
    }
  });

  // 특정 안전점검 상세 조회
  app.get("/api/safety-inspections/:inspectionId([0-9a-fA-F-]{36})", requireAuth, async (req, res) => {
    try {
      const { inspectionId } = req.params;

      const inspection = await prisma.safetyInspection.findUnique({
        where: { id: inspectionId },
        include: {
          team: true,
          inspectionItems: {
            orderBy: { uploadedAt: 'asc' }
          }
        }
      });

      if (!inspection) {
        return res.status(404).json({ message: "안전점검 기록을 찾을 수 없습니다" });
      }
      if (!canViewSite(req.session.user, inspection.team?.site)) {
        return res.status(403).json({ message: "다른 현장의 점검 기록은 볼 수 없습니다" });
      }

      res.json(inspection);
    } catch (error) {
      console.error("Failed to fetch safety inspection:", error);
      res.status(500).json({ message: "안전점검 정보를 불러오는데 실패했습니다" });
    }
  });

  // 안전점검 생성 (매월 4일)
  // (구버전 경로 — 클라이언트 미사용, 팀 검증 없음 → 관리자 전용)
  app.post("/api/safety-inspections", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { teamId, year, month, inspectionDate } = req.body;

      // 중복 체크
      const existing = await prisma.safetyInspection.findUnique({
        where: {
          teamId_year_month: {
            teamId: parseInt(teamId),
            year: parseInt(year),
            month: parseInt(month)
          }
        }
      });

      if (existing) {
        return res.status(400).json({ message: "해당 월의 안전점검이 이미 존재합니다" });
      }

      const inspection = await prisma.safetyInspection.create({
        data: {
          teamId: parseInt(teamId),
          year: parseInt(year),
          month: parseInt(month),
          inspectionDate: new Date(inspectionDate),
          isCompleted: false
        },
        include: {
          team: true,
          inspectionItems: true
        }
      });

      res.status(201).json(inspection);
    } catch (error) {
      console.error("Failed to create safety inspection:", error);
      res.status(500).json({ message: "안전점검 생성에 실패했습니다" });
    }
  });

  // 안전점검 완료 처리
  // (구버전 경로 — 클라이언트 미사용, 팀 검증 없음 → 관리자 전용)
  app.put("/api/safety-inspections/:inspectionId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { inspectionId } = req.params;
      const { isCompleted } = req.body;

      const inspection = await prisma.safetyInspection.update({
        where: { id: inspectionId },
        data: {
          isCompleted,
          completedAt: isCompleted ? new Date() : null
        },
        include: {
          team: true,
          inspectionItems: true
        }
      });

      res.json(inspection);
    } catch (error) {
      console.error("Failed to update safety inspection:", error);
      res.status(500).json({ message: "안전점검 상태 업데이트에 실패했습니다" });
    }
  });

  // 안전점검 항목(사진) 추가
  // (구버전 경로 — 클라이언트 미사용, 팀 검증 없음 → 관리자 전용)
  app.post("/api/safety-inspections/:inspectionId/items", requireAuth, requireRole('ADMIN'), upload.single('photo'), async (req, res) => {
    try {
      const { inspectionId } = req.params;
      const { equipmentName, remarks } = req.body;

      if (!req.file) {
        return res.status(400).json({ message: "사진 파일이 필요합니다" });
      }

      // 이미지 압축
      const compressedFileName = `compressed_${req.file.filename}.jpg`;
      const compressedPath = path.join(uploadDir, compressedFileName);

      await sharp(req.file.path)
        .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toFile(compressedPath);

      // 원본 파일 삭제
      fs.unlinkSync(req.file.path);

      // R2 또는 로컬 스토리지에 업로드
      const { url: photoUrl } = await uploadToStorage(
        compressedPath,
        compressedFileName,
        'image/jpeg',
        uploadDir
      );

      const item = await prisma.inspectionItem.create({
        data: {
          inspectionId,
          equipmentName: equipmentName || '기타',
          requiredPhotoCount: 1,
          photos: [{ url: photoUrl, uploadedAt: new Date().toISOString() }],
          remarks: remarks || null,
          isCompleted: true
        }
      });

      res.status(201).json(item);
    } catch (error) {
      console.error("Failed to add inspection item:", error);
      res.status(500).json({ message: "안전점검 항목 추가에 실패했습니다" });
    }
  });

  // 안전점검 항목(사진) 삭제
  // (구버전 경로 — 클라이언트 미사용, 팀 검증 없음 → 관리자 전용)
  app.delete("/api/safety-inspections/items/:itemId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { itemId } = req.params;

      const item = await prisma.inspectionItem.findUnique({
        where: { id: itemId }
      });

      if (!item) {
        return res.status(404).json({ message: "항목을 찾을 수 없습니다" });
      }

      // 파일 삭제 (Path traversal 방지)
      // InspectionItem은 photos (JSON array) 필드를 사용
      if (item.photos && Array.isArray(item.photos)) {
        for (const photo of item.photos as { url?: string }[]) {
          if (photo.url) {
            safeDeleteFile(photo.url);
          }
        }
      }

      await prisma.inspectionItem.delete({
        where: { id: itemId }
      });

      res.status(204).send();
    } catch (error) {
      console.error("Failed to delete inspection item:", error);
      res.status(500).json({ message: "안전점검 항목 삭제에 실패했습니다" });
    }
  });

  // 팀별, 월별 안전점검 템플릿 조회
  app.get("/api/teams/:teamId/inspection-template/:month", requireAuth, async (req, res) => {
    try {
      const { teamId, month } = req.params;

      const templates = await prisma.inspectionTemplate.findMany({
        where: {
          teamId: parseInt(teamId),
          month: parseInt(month)
        },
        orderBy: { displayOrder: 'asc' }
      });

      res.json(templates);
    } catch (error) {
      console.error("Failed to fetch inspection template:", error);
      res.status(500).json({ message: "안전점검 템플릿을 불러오는데 실패했습니다" });
    }
  });

  // 팀별, 월별 안전점검 템플릿 수정
  app.put("/api/teams/:teamId/inspection-template/:month", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { teamId, month } = req.params;
      const { equipmentList } = req.body; // Array of { equipmentName, displayOrder, isRequired }

      if (!Array.isArray(equipmentList)) {
        return res.status(400).json({ message: "equipmentList는 배열이어야 합니다" });
      }

      const parsedTeamId = parseInt(teamId);
      const parsedMonth = parseInt(month);

      // 트랜잭션으로 묶음 — deleteMany가 성공하고 createMany가 실패할 경우
      // 월별 템플릿 전손실되던 문제 수정
      await prisma.$transaction([
        prisma.inspectionTemplate.deleteMany({
          where: { teamId: parsedTeamId, month: parsedMonth }
        }),
        prisma.inspectionTemplate.createMany({
          data: equipmentList.map((item: any) => ({
            teamId: parsedTeamId,
            month: parsedMonth,
            equipmentName: item.equipmentName,
            displayOrder: item.displayOrder || 0,
            isRequired: item.isRequired !== false
          }))
        }),
      ]);

      // 생성된 템플릿 반환
      const created = await prisma.inspectionTemplate.findMany({
        where: {
          teamId: parsedTeamId,
          month: parsedMonth
        },
        orderBy: { displayOrder: 'asc' }
      });

      res.json(created);
    } catch (error) {
      console.error("Failed to update inspection template:", error);
      res.status(500).json({ message: "안전점검 템플릿 수정에 실패했습니다" });
    }
  });

  // APPROVAL SYSTEM (결재 시스템: 팀관리자 → 임원)

  // 월별보고서 결재 요청 생성 (MonthlyApproval + ApprovalRequest 자동 생성)
  // 결재 요청 가능 기간: 지난 달까지는 언제든, 당월은 말일 3일 전(KST)부터, 미래 월은 불가
  // (월초에 "이번 달"을 선택한 채 전월 결재를 올리는 실수가 23건 있었음)
  // 당월 결재는 그 달 "마지막 영업일 5일" 첫날부터 (주말·공휴일 제외 — 연말처럼 휴무가 많은 달도 결재 가능하도록)
  const MONTHLY_APPROVAL_OPEN_BUSINESS_DAYS = 5;
  const checkApprovalPeriod = async (year: number, month: number, site?: string | null): Promise<string | null> => {
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return '연월이 올바르지 않습니다.';
    const now = new Date();  // 서버 TZ = Asia/Seoul
    const target = year * 12 + month, current = now.getFullYear() * 12 + now.getMonth() + 1;
    if (target > current) return `${year}년 ${month}월은 아직 시작되지 않은 달이라 결재를 요청할 수 없습니다.`;
    if (target === current) {
      // 말일부터 거꾸로 영업일 5일째 날짜 = 요청 시작일
      let openDay = new Date(year, month, 0).getDate();
      let count = 0;
      for (let d = openDay; d >= 1; d--) {
        const date = new Date(year, month - 1, d);
        const dow = date.getDay();
        if (dow === 0 || dow === 6 || await isHoliday(date, site)) continue;
        count++;
        openDay = d;
        if (count === MONTHLY_APPROVAL_OPEN_BUSINESS_DAYS) break;
      }
      if (now.getDate() < openDay) {
        return `${month}월 결재는 ${month}월 ${openDay}일부터 요청할 수 있습니다 (월말 영업일 ${MONTHLY_APPROVAL_OPEN_BUSINESS_DAYS}일 전부터). 지난달(${month === 1 ? 12 : month - 1}월) 결재를 올리려던 것이라면 위에서 월을 바꿔주세요.`;
      }
    }
    return null;
  };

  // 결재 요청 가능 여부 미리 확인 (화면에서 서명 전에 호출 — 공휴일 반영 판정을 서버와 동일하게)
  app.get("/api/monthly-approvals/period-check", requireAuth, async (req, res) => {
    try {
      const year = parseInt(req.query.year as string), month = parseInt(req.query.month as string);
      const teamId = parseInt(req.query.teamId as string);
      const team = Number.isFinite(teamId) ? await prisma.team.findUnique({ where: { id: teamId }, select: { site: true } }) : null;
      const message = await checkApprovalPeriod(year, month, team?.site);
      res.json({ ok: !message, message });
    } catch (error) {
      console.error('period-check 실패:', error);
      res.json({ ok: true, message: null });  // 확인 실패 시 막지 않음 (서버 요청 단계에서 다시 검사)
    }
  });

  // 같은 팀장이 맡은 다른 현장의 같은 이름 팀 (예: 화성·아산 총무지원팀) + 해당 월 결재 상태
  // → 한쪽 결재 요청 후 "다른 현장도 같은 월로 요청" 안내용
  app.get("/api/monthly-approvals/sibling-teams", requireAuth, async (req, res) => {
    try {
      const teamId = parseInt(req.query.teamId as string);
      const year = parseInt(req.query.year as string), month = parseInt(req.query.month as string);
      const user = req.session.user!;
      const base = await prisma.team.findUnique({ where: { id: teamId }, select: { name: true, leaderId: true } });
      if (!base) return res.json([]);
      const siblings = await prisma.team.findMany({
        where: { id: { not: teamId }, name: base.name, isActive: true, leaderId: user.id },
        select: { id: true, name: true, site: true, approverId: true },
      });
      const result = [];
      for (const t of siblings) {
        const ma = await prisma.monthlyApproval.findUnique({
          where: { teamId_year_month: { teamId: t.id, year, month } },
          include: { approvalRequest: { select: { status: true } } },
        });
        const st = ma?.approvalRequest?.status;
        result.push({ ...t, status: st || 'NONE', canRequest: !st || st === 'REJECTED' || st === 'WITHDRAWN' });
      }
      res.json(result);
    } catch (error) {
      console.error('sibling-teams 실패:', error);
      res.status(500).json({ message: '조회 실패' });
    }
  });

  // 관리자: 승인된 월별 결재 취소 (잘못 승인된 건을 스크립트 없이 바로잡기) — 사유 필수, 감사 로그
  // 취소 후 상태는 반려(REJECTED)와 같아 팀이 바로 다시 요청할 수 있음
  app.post("/api/approvals/:id/admin-cancel", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const reason = String(req.body?.reason || '').trim();
      if (!reason) return res.status(400).json({ message: '취소 사유를 입력해주세요.' });
      const ar = await prisma.approvalRequest.findUnique({
        where: { id: req.params.id },
        include: { monthlyReport: { include: { team: { select: { name: true, site: true } } } } },
      });
      if (!ar) return res.status(404).json({ message: '결재를 찾을 수 없습니다.' });
      if (ar.status !== 'APPROVED' && ar.status !== 'PENDING') {
        return res.status(400).json({ message: '승인 또는 대기 중인 결재만 취소할 수 있습니다.' });
      }
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.approvalRequest.updateMany({
          where: { id: ar.id, status: { in: ['APPROVED', 'PENDING'] } },
          data: { status: 'REJECTED', rejectionReason: `[관리자 취소] ${reason}` },
        });
        if (claimed.count === 0) throw Object.assign(new Error('ALREADY_PROCESSED'), { code: 'ALREADY_PROCESSED' });
        await tx.monthlyApproval.update({ where: { id: ar.reportId }, data: { status: 'DRAFT', approvedAt: null } });
        await tx.auditLog.create({
          data: {
            action: 'UPDATE', entityType: 'APPROVAL', entityId: ar.id, userId: req.session.user!.id,
            oldValue: { status: ar.status, team: ar.monthlyReport.team, year: ar.monthlyReport.year, month: ar.monthlyReport.month } as any,
            newValue: { status: 'REJECTED', reason: `[관리자 취소] ${reason}` } as any,
            ipAddress: req.ip, userAgent: req.get('user-agent'),
          },
        });
      });
      // 요청자에게 반려 메일로 안내 (다시 요청하도록)
      const requester = await prisma.user.findUnique({ where: { id: ar.requesterId }, select: { id: true, name: true, username: true, email: true } });
      if (requester?.email) {
        const { sendEmailByType } = await import('./simpleEmailService');
        void sendEmailByType('APPROVAL_REJECTED', requester.email, requester.id, {
          LINK_URL: appLink(`/approval/${ar.id}`),
          REQUESTER_NAME: requester.name || requester.username,
          TEAM_NAME: ar.monthlyReport.team.name,
          YEAR: String(ar.monthlyReport.year),
          MONTH: String(ar.monthlyReport.month),
          APPROVER_NAME: '관리자',
          REJECTION_REASON: `[관리자 취소] ${reason}`,
          REJECTED_AT: new Date().toLocaleString('ko-KR'),
        }).catch(() => {});
      }
      res.json({ message: `${ar.monthlyReport.team.site}/${ar.monthlyReport.team.name} ${ar.monthlyReport.year}년 ${ar.monthlyReport.month}월 결재를 취소했습니다. 팀에서 다시 요청할 수 있습니다.` });
    } catch (error) {
      if ((error as any)?.code === 'ALREADY_PROCESSED') return res.status(409).json({ message: '이미 처리 상태가 바뀐 결재입니다. 새로고침 후 확인하세요.' });
      console.error('admin-cancel 실패:', error);
      res.status(500).json({ message: '결재 취소 실패' });
    }
  });

  app.post("/api/monthly-approvals/request", requireAuth, requireRole('TEAM_LEADER', 'EXECUTIVE_LEADER', 'ADMIN'), async (req, res) => {
    try {
      const { teamId, year, month, requesterSignature } = req.body;
      const requesterId = req.session.user!.id;

      const periodTeam = await prisma.team.findUnique({ where: { id: teamId }, select: { site: true } });
      const periodError = await checkApprovalPeriod(parseInt(year), parseInt(month), periodTeam?.site);
      if (periodError) return res.status(400).json({ message: periodError, code: 'APPROVAL_PERIOD' });

      console.log(`[Monthly Approval Request] teamId: ${teamId}, year: ${year}, month: ${month}, requester: ${requesterId}`);

      // 1. Team의 approverId 조회
      const team = await prisma.team.findUnique({
        where: { id: teamId },
        include: { approver: { select: SAFE_USER_SELECT } }
      });

      if (!team) {
        return res.status(404).json({ message: "팀을 찾을 수 없습니다" });
      }

      // 요청 권한: ADMIN, 해당 팀 팀장, 해당 팀 소속, 같은 현장의 임원팀장
      const reqUser = req.session.user!;
      const userSites = [reqUser.site, ...String((reqUser as any).sites || '').split(',')].map(x => (x || '').trim()).filter(Boolean);
      const canRequest = reqUser.role === 'ADMIN'
        || team.leaderId === reqUser.id
        || reqUser.teamId === team.id
        || (reqUser.role === 'EXECUTIVE_LEADER' && !!team.site && userSites.includes(team.site));
      if (!canRequest) {
        return res.status(403).json({ message: "다른 팀의 월별 보고서는 결재 요청할 수 없습니다." });
      }

      if (!team.approverId) {
        return res.status(400).json({
          message: "결재자가 설정되지 않았습니다. 팀 관리에서 결재자를 먼저 설정해주세요."
        });
      }

      // 본인이 결재자인 팀은 직접 요청 불가 (요청 후 스스로 승인하는 것 방지 — 교육 결재와 같은 기준)
      if (team.approverId === requesterId) {
        return res.status(400).json({ message: "본인이 결재자로 지정된 팀은 직접 결재 요청할 수 없습니다. 팀 결재자를 확인해주세요.", code: 'SELF_APPROVAL' });
      }

      // TBM이 한 건도 없는 달은 결재할 내용이 없음 (월 선택 실수 방지)
      const tbmCountForMonth = await prisma.dailyReport.count({
        where: { teamId: team.id, reportDate: { gte: new Date(year, month - 1, 1), lt: new Date(year, month, 1) } },
      });
      if (tbmCountForMonth === 0) {
        return res.status(400).json({ message: `${year}년 ${month}월에 작성된 TBM이 없어 결재를 요청할 수 없습니다. 월을 확인해주세요.`, code: 'NO_TBM' });
      }

      // 2. MonthlyApproval 찾거나 생성
      let monthlyApproval = await prisma.monthlyApproval.findUnique({
        where: {
          teamId_year_month: {
            teamId,
            year,
            month
          }
        },
        include: {
          approvalRequest: true
        }
      });

      if (!monthlyApproval) {
        console.log(`[Monthly Approval Request] Creating MonthlyApproval for ${team.name}`);
        monthlyApproval = await prisma.monthlyApproval.create({
          data: {
            teamId,
            year,
            month,
            status: 'DRAFT',
            approverId: team.approverId
          },
          include: {
            approvalRequest: true
          }
        });
      }

      // 3. 이미 결재 요청이 있는지 확인
      if (monthlyApproval.approvalRequest) {
        const existingStatus = monthlyApproval.approvalRequest.status;

        // 회수(WITHDRAWN) 또는 반려(REJECTED)된 결재는 삭제 후 재요청 허용
        if (existingStatus === 'WITHDRAWN' || existingStatus === 'REJECTED') {
          // 삭제는 아래 트랜잭션에서 새 요청 생성과 함께 처리
        } else if (existingStatus === 'APPROVED') {
          return res.status(400).json({
            message: "이미 승인된 결재입니다. 재요청이 필요하지 않습니다.",
            approval: monthlyApproval.approvalRequest
          });
        } else {
          // PENDING 상태
          return res.status(400).json({
            message: "결재 대기 중입니다. 기존 요청을 회수한 후 다시 요청해주세요.",
            approval: monthlyApproval.approvalRequest
          });
        }
      }

      // 4. (이전 회수/반려 요청 삭제) + MonthlyApproval PENDING + ApprovalRequest 생성을 한 트랜잭션으로
      const oldRequestId = monthlyApproval.approvalRequest?.id;
      const maId = monthlyApproval.id;
      const approvalRequest = await prisma.$transaction(async (tx) => {
        if (oldRequestId) await tx.approvalRequest.delete({ where: { id: oldRequestId } });
        await tx.monthlyApproval.update({ where: { id: maId }, data: { status: 'PENDING' } });
        return tx.approvalRequest.create({
        data: {
          reportId: maId,
          requesterId,
          approverId: team.approverId!,
          status: 'PENDING',
          requesterSignature: requesterSignature || null
        },
        include: {
          requester: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          monthlyReport: {
            include: {
              team: true
            }
          }
        }
        });
      });

      console.log(`[Monthly Approval Request] Created approval request: ${approvalRequest.id}`);

      // 결재 요청 이메일 발송 (DB 템플릿 사용)
      if (approvalRequest.approver?.email) {
        try {
          const baseUrl = appLink('').replace(/\/$/, '');  // 운영 주소 (localhost 링크 방지)
          const approvalUrl = `${baseUrl}/approval/${approvalRequest.id}`;

          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('APPROVAL_REQUEST', approvalRequest.approver.email, approvalRequest.approverId, {
            APPROVER_NAME: approvalRequest.approver.name || approvalRequest.approver.username,
            REQUESTER_NAME: approvalRequest.requester.name || approvalRequest.requester.username,
            TEAM_NAME: approvalRequest.monthlyReport.team.name,
            YEAR: String(approvalRequest.monthlyReport.year),
            MONTH: String(approvalRequest.monthlyReport.month),
            APPROVAL_URL: approvalUrl,
          });

          console.log(`[Monthly Approval Request] Email sent to ${approvalRequest.approver.email}`);
        } catch (emailError) {
          console.error(`[Monthly Approval Request] Email sending failed:`, emailError);
        }
      } else {
        console.warn(`[Monthly Approval Request] Approver has no email address`);
      }

      res.status(201).json(approvalRequest);
    } catch (error) {
      if ((error as any)?.code === 'P2002') {
        return res.status(409).json({ message: "이미 결재 요청이 접수되었습니다. 새로고침 후 확인하세요." });
      }
      console.error("[Monthly Approval Request] ERROR:", error);
      res.status(500).json({ message: "결재 요청 생성에 실패했습니다" });
    }
  });

  // 월별 결재 상태 조회 (전체 팀 현황)
  app.get("/api/monthly-approvals/status", requireAuth, async (req, res) => {
    try {
      const year = parseInt(req.query.year as string) || new Date().getFullYear();
      const month = parseInt(req.query.month as string) || (new Date().getMonth() + 1);
      const site = req.query.site as string || '';

      // 모든 팀 조회
      const teams = await prisma.team.findMany({
        where: site ? { site } : {},
        include: { leader: { select: { id: true, name: true, username: true } } },
        orderBy: { name: 'asc' },
      });

      // 해당 월 MonthlyApproval + ApprovalRequest 조회
      const approvals = await prisma.monthlyApproval.findMany({
        where: { year, month },
        include: {
          approvalRequest: {
            include: {
              requester: { select: { id: true, name: true, username: true } },
              approver: { select: { id: true, name: true, username: true } },
            }
          }
        }
      });

      const approvalMap = new Map(approvals.map(a => [a.teamId, a]));

      const result = teams.map(team => {
        const approval = approvalMap.get(team.id);
        const ar = approval?.approvalRequest;
        let status = '미제출';
        if (ar) {
          status = ar.status === 'APPROVED' ? '승인완료' : ar.status === 'REJECTED' ? '반려' : ar.status === 'PENDING' ? '대기중' : '미제출';  // WITHDRAWN = 회수 → 미제출
        }

        return {
          teamId: team.id,
          // 과거 월은 당시 팀명(스냅샷) 우선
          teamName: approval?.teamNameSnapshot || team.name,
          site: team.site,
          leaderName: team.leader?.name || team.leader?.username || '-',
          status,
          requesterName: ar?.requester?.name || ar?.requester?.username || null,
          requestedAt: ar?.createdAt || null,
          approvedAt: ar?.approvedAt || null,
          approverName: ar?.approver?.name || ar?.approver?.username || null,
          rejectionReason: ar?.rejectionReason || null,
        };
      });

      const summary = {
        total: result.length,
        approved: result.filter(r => r.status === '승인완료').length,
        pending: result.filter(r => r.status === '대기중').length,
        rejected: result.filter(r => r.status === '반려').length,
        notSubmitted: result.filter(r => r.status === '미제출').length,
      };

      res.json({ teams: result, summary });
    } catch (error) {
      console.error("[Monthly Approval Status] ERROR:", error);
      res.status(500).json({ message: "결재 현황 조회 실패" });
    }
  });

  // 결재 응답의 monthlyReport.team.name을 당시 팀명(teamNameSnapshot)으로 치환
  const applyTeamSnapshot = (a: any) => {
    const mr = a?.monthlyReport;
    if (mr?.teamNameSnapshot && mr.team) mr.team = { ...mr.team, name: mr.teamNameSnapshot };
    return a;
  };

  // TBM 보고서의 team.name을 당시 팀명(teamNameSnapshot)으로 치환
  const withReportTeamSnapshot = (r: any) =>
    r?.teamNameSnapshot && r.team ? { ...r, team: { ...r.team, name: r.teamNameSnapshot } } : r;

  // (레거시) POST /api/approvals/request — 클라이언트에서 호출하지 않음.
  // 신규 경로: POST /api/monthly-approvals/request (이메일 발송·검증 포함).
  // 혹시 외부에서 호출할 가능성 대비 410 Gone 응답 유지.
  app.post("/api/approvals/request", requireAuth, async (_req, res) => {
    return res.status(410).json({
      message: "이 엔드포인트는 더 이상 사용되지 않습니다. POST /api/monthly-approvals/request를 사용해주세요.",
    });
  });

  // 대기 중인 결재 목록 조회
  app.get("/api/approvals/pending", requireAuth, async (req, res) => {
    try {
      const userId = req.session.user!.id;

      const approvals = await prisma.approvalRequest.findMany({
        where: {
          approverId: userId,
          status: 'PENDING'
        },
        include: {
          requester: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          monthlyReport: { include: { team: true } }
        },
        orderBy: { requestedAt: 'desc' }
      });

      res.json(approvals.map(applyTeamSnapshot));
    } catch (error) {
      console.error("Failed to fetch pending approvals:", error);
      res.status(500).json({ message: "결재 목록을 불러오는데 실패했습니다" });
    }
  });

  // 결재 승인
  app.post("/api/approvals/:id/approve", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { signature } = req.body; // 프론트엔드에서 전송한 서명 이미지
      const userId = req.session.user!.id;

      const approval = await prisma.approvalRequest.findUnique({
        where: { id },
        include: { monthlyReport: true }
      });

      if (!approval) {
        return res.status(404).json({ message: "결재 요청을 찾을 수 없습니다" });
      }

      if (approval.approverId !== userId) {
        return res.status(403).json({ message: "결재 권한이 없습니다" });
      }

      if (approval.status !== 'PENDING') {
        return res.status(400).json({ message: "이미 처리된 결재입니다" });
      }

      // ApprovalRequest 상태와 MonthlyApproval.status/approvedAt을 원자적으로 업데이트
      // (이전엔 AR만 바뀌고 MA는 그대로여서 UI/통계 불일치 발생)
      const updated = await prisma.$transaction(async (tx) => {
        // 동시 처리 방지: PENDING인 경우에만 선점. 이미 처리됐으면 409
        const claimed = await tx.approvalRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED' } });
        if (claimed.count === 0) throw Object.assign(new Error('ALREADY_PROCESSED'), { code: 'ALREADY_PROCESSED' });
        const ar = await tx.approvalRequest.update({
          where: { id },
          data: {
            status: 'APPROVED',
            approvedAt: new Date(),
            executiveSignature: signature || null,
          },
          include: {
            requester: { select: SAFE_USER_SELECT },
            approver: { select: SAFE_USER_SELECT },
            monthlyReport: { include: { team: true } },
          },
        });
        await tx.monthlyApproval.update({
          where: { id: approval.reportId },
          data: { status: 'APPROVED', approvedAt: ar.approvedAt, approverId: userId },
        });
        return ar;
      });

      // 승인 알림 이메일 발송 (DB 템플릿 사용)
      if (updated.requester?.email) {
        try {
          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('APPROVAL_APPROVED', updated.requester.email, updated.requesterId, {
            LINK_URL: appLink(`/approval/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
            REQUESTER_NAME: updated.requester.name || updated.requester.username,
            APPROVER_NAME: updated.approver.name || updated.approver.username,
            TEAM_NAME: updated.monthlyReport.team.name,
            YEAR: String(updated.monthlyReport.year),
            MONTH: String(updated.monthlyReport.month),
            APPROVED_AT: updated.approvedAt ? new Date(updated.approvedAt).toLocaleString('ko-KR') : '',
          });

          console.log(`[Approval] Approval notification email sent to ${updated.requester.email}`);
        } catch (emailError) {
          console.error(`[Approval] Email sending failed:`, emailError);
        }
      }

      res.json(updated);
    } catch (error) {
      if ((error as any)?.code === 'ALREADY_PROCESSED') {
        return res.status(409).json({ message: "이미 처리된 결재입니다. 새로고침 후 확인하세요." });
      }
      console.error("Failed to approve:", error);
      res.status(500).json({ message: "결재 승인에 실패했습니다" });
    }
  });

  // 결재 반려
  app.post("/api/approvals/:id/reject", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { rejectionReason } = req.body;
      const userId = req.session.user!.id;

      const approval = await prisma.approvalRequest.findUnique({
        where: { id }
      });

      if (!approval) {
        return res.status(404).json({ message: "결재 요청을 찾을 수 없습니다" });
      }

      if (approval.approverId !== userId) {
        return res.status(403).json({ message: "결재 권한이 없습니다" });
      }

      if (approval.status !== 'PENDING') {
        return res.status(400).json({ message: "이미 처리된 결재입니다" });
      }

      // 반려도 AR·MA 원자적 업데이트. MA는 DRAFT로 되돌려 재요청 가능하게.
      const updated = await prisma.$transaction(async (tx) => {
        // 동시 처리 방지: PENDING인 경우에만 선점. 이미 처리됐으면 409
        const claimed = await tx.approvalRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED' } });
        if (claimed.count === 0) throw Object.assign(new Error('ALREADY_PROCESSED'), { code: 'ALREADY_PROCESSED' });
        const ar = await tx.approvalRequest.update({
          where: { id },
          data: {
            status: 'REJECTED',
            approvedAt: new Date(),
            rejectionReason: rejectionReason || '승인 거부',
          },
          include: {
            requester: { select: SAFE_USER_SELECT },
            approver: { select: SAFE_USER_SELECT },
            monthlyReport: { include: { team: true } },
          },
        });
        await tx.monthlyApproval.update({
          where: { id: approval.reportId },
          data: { status: 'DRAFT', approvedAt: null },
        });
        return ar;
      });

      // 요청자에게 반려 알림 이메일 발송
      if (updated.requester?.email) {
        try {
          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('APPROVAL_REJECTED', updated.requester.email, updated.requesterId, {
            LINK_URL: appLink(`/approval/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
            REQUESTER_NAME: updated.requester.name || updated.requester.username,
            APPROVER_NAME: updated.approver.name || updated.approver.username,
            TEAM_NAME: updated.monthlyReport.team.name,
            YEAR: String(updated.monthlyReport.year),
            MONTH: String(updated.monthlyReport.month),
            REJECTION_REASON: updated.rejectionReason || '사유 없음',
          });

          console.log(`[Approval] Rejection notification email sent to ${updated.requester.email}`);
        } catch (emailError) {
          console.error(`[Approval] Email sending failed:`, emailError);
        }
      }

      res.json(updated);
    } catch (error) {
      if ((error as any)?.code === 'ALREADY_PROCESSED') {
        return res.status(409).json({ message: "이미 처리된 결재입니다. 새로고침 후 확인하세요." });
      }
      console.error("Failed to reject:", error);
      res.status(500).json({ message: "결재 반려에 실패했습니다" });
    }
  });

  // 결재 회수 (요청자가 PENDING 상태의 결재를 취소)
  app.post("/api/approvals/:id/withdraw", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.session.user!.id;

      const approval = await prisma.approvalRequest.findUnique({
        where: { id },
        include: {
          requester: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          monthlyReport: {
            include: { team: true }
          }
        }
      });

      if (!approval) {
        return res.status(404).json({ message: "결재 요청을 찾을 수 없습니다" });
      }

      if (approval.requesterId !== userId && req.session.user!.role !== 'ADMIN') {
        return res.status(403).json({ message: "본인이 요청한 결재만 회수할 수 있습니다" });
      }

      if (approval.status !== 'PENDING') {
        return res.status(400).json({ message: "대기 중인 결재만 회수할 수 있습니다" });
      }

      // ApprovalRequest 상태를 WITHDRAWN으로 변경하고, MonthlyApproval 상태를 DRAFT로 되돌림
      // PENDING일 때만 선점 — 동시에 승인되면 409 (승인된 결재가 회수로 덮이는 것 방지)
      const [updated] = await prisma.$transaction(async (tx) => {
        const claimed = await tx.approvalRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'WITHDRAWN' } });
        if (claimed.count === 0) throw Object.assign(new Error('ALREADY_PROCESSED'), { code: 'ALREADY_PROCESSED' });
        const ar = await tx.approvalRequest.update({
          where: { id },
          data: {
            status: 'WITHDRAWN',
            approvedAt: new Date()
          },
          include: {
            requester: { select: SAFE_USER_SELECT },
            approver: { select: SAFE_USER_SELECT },
            monthlyReport: {
              include: { team: true }
            }
          }
        });
        await tx.monthlyApproval.update({
          where: { id: approval.reportId },
          data: { status: 'DRAFT' }
        });
        return [ar];
      });

      // 승인자에게 회수 알림 이메일 발송
      if (updated.approver?.email) {
        try {
          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('APPROVAL_WITHDRAWN', updated.approver.email, updated.approverId, {
            LINK_URL: appLink(`/approval/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
            REQUESTER_NAME: updated.requester.name || updated.requester.username,
            APPROVER_NAME: updated.approver.name || updated.approver.username,
            TEAM_NAME: updated.monthlyReport.team.name,
            YEAR: String(updated.monthlyReport.year),
            MONTH: String(updated.monthlyReport.month),
          });
          console.log(`[Approval] Withdrawal notification email sent to ${updated.approver.email}`);
        } catch (emailError) {
          console.error(`[Approval] Withdrawal email sending failed:`, emailError);
        }
      }

      res.json(updated);
    } catch (error) {
      if ((error as any)?.code === 'ALREADY_PROCESSED') {
        return res.status(409).json({ message: "이미 처리된 결재라 회수할 수 없습니다. 새로고침 후 확인하세요." });
      }
      console.error("Failed to withdraw approval:", error);
      res.status(500).json({ message: "결재 회수에 실패했습니다" });
    }
  });

  // 결재 상세 조회
  app.get("/api/approvals/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;

      const approval = await prisma.approvalRequest.findUnique({
        where: { id },
        include: {
          requester: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          monthlyReport: {
            include: {
              team: true
            }
          }
        }
      });

      if (!approval) {
        return res.status(404).json({ message: "결재 요청을 찾을 수 없습니다" });
      }

      // IDOR 방지: 요청자·승인자·ADMIN·SAFETY_TEAM만 결재 상세 열람 가능
      const sessionUser = req.session.user!;
      const isPrivileged = ['ADMIN', 'SAFETY_TEAM'].includes(sessionUser.role);
      if (!isPrivileged && approval.requesterId !== sessionUser.id && approval.approverId !== sessionUser.id) {
        return res.status(403).json({ message: "결재 요청의 당사자(요청자/결재자)만 열람할 수 있습니다." });
      }

      res.json(applyTeamSnapshot(approval));
    } catch (error) {
      console.error("Failed to fetch approval:", error);
      res.status(500).json({ message: "결재 정보를 불러오는데 실패했습니다" });
    }
  });

  // 내가 요청한 결재 목록
  app.get("/api/approvals/sent/list", requireAuth, async (req, res) => {
    try {
      const userId = req.session.user!.id;
      const { status } = req.query;

      const whereClause: any = { requesterId: userId };
      if (status && status !== 'ALL') {
        whereClause.status = status;
      }

      const approvals = await prisma.approvalRequest.findMany({
        where: whereClause,
        include: {
          approver: { select: SAFE_USER_SELECT },
          monthlyReport: {
            include: {
              team: true
            }
          }
        },
        orderBy: {
          requestedAt: 'desc'
        }
      });

      res.json(approvals.map(applyTeamSnapshot));
    } catch (error) {
      console.error("Failed to fetch sent approvals:", error);
      res.status(500).json({ message: "결재 요청 목록을 불러오는데 실패했습니다" });
    }
  });

  // 내가 받은 결재 목록
  app.get("/api/approvals/received/list", requireAuth, async (req, res) => {
    try {
      const userId = req.session.user!.id;
      const { status } = req.query;

      const whereClause: any = { approverId: userId };
      if (status && status !== 'ALL') {
        whereClause.status = status;
      }

      const approvals = await prisma.approvalRequest.findMany({
        where: whereClause,
        include: {
          requester: { select: SAFE_USER_SELECT },
          monthlyReport: {
            include: {
              team: true
            }
          }
        },
        orderBy: {
          requestedAt: 'desc'
        }
      });

      res.json(approvals.map(applyTeamSnapshot));
    } catch (error) {
      console.error("Failed to fetch received approvals:", error);
      res.status(500).json({ message: "받은 결재 목록을 불러오는데 실패했습니다" });
    }
  });

  // ========== EDUCATION APPROVAL SYSTEM (안전교육 현황 결재 시스템) ==========

  // 교육 결재 상태 조회 (site/year/month별)
  // 내가 결재할 교육 결재 대기 목록 (대시보드 배너·결재 이력용 — 메일 외 진입 경로)
  app.get("/api/education-approvals/pending", requireAuth, async (req, res) => {
    try {
      const list = await prisma.educationApproval.findMany({
        where: { approverId: req.session.user!.id, status: 'PENDING' },
        select: { id: true, site: true, year: true, month: true, requestedAt: true, requester: { select: { name: true, username: true } } },
        orderBy: { requestedAt: 'desc' },
      });
      res.json(list);
    } catch (error) {
      console.error('education pending 실패:', error);
      res.status(500).json({ message: '조회 실패' });
    }
  });

  app.get("/api/education-approvals/status", requireAuth, async (req, res) => {
    try {
      const { site, year, month } = req.query;
      if (!site || !year || !month) {
        return res.status(400).json({ message: "site, year, month are required" });
      }

      const approval = await prisma.educationApproval.findUnique({
        where: {
          site_year_month: {
            site: site as string,
            year: parseInt(year as string),
            month: parseInt(month as string)
          }
        },
        include: {
          requester: { select: { id: true, name: true, username: true } },
          approver: { select: { id: true, name: true, username: true } }
        }
      });

      // 서명 이미지는 당사자·관리자·안전팀만 (상태 조회로 서명이 노출되던 문제)
      const viewer = req.session.user!;
      if (approval && !['ADMIN', 'SAFETY_TEAM'].includes(viewer.role) && approval.requesterId !== viewer.id && approval.approverId !== viewer.id) {
        const { requesterSignature, executiveSignature, ...rest } = approval as any;
        return res.json(rest);
      }
      res.json(approval);
    } catch (error) {
      console.error("Failed to fetch education approval status:", error);
      res.status(500).json({ message: "교육 결재 상태 조회에 실패했습니다" });
    }
  });

  // 교육 결재 요청 생성
  app.post("/api/education-approvals/request", requireAuth, requireRole('TEAM_LEADER', 'EXECUTIVE_LEADER', 'ADMIN'), async (req, res) => {
    try {
      const { site, year, month, requesterSignature, approverName, downloadDay, teamDates, maleCount, femaleCount, maleExclude, femaleExclude, nonCompletionNote } = req.body;
      const requesterId = req.session.user!.id;

      if (!site || !year || !month) {
        return res.status(400).json({ message: "site, year, month are required" });
      }
      // 본인 현장만 (관리자·안전팀 제외)
      if (!canViewSite(req.session.user, site as string)) {
        return res.status(403).json({ message: "본인 현장의 교육 결재만 요청할 수 있습니다." });
      }

      // 결재자: 관리자 설정(approval_approver)에서만 결정 — 요청 본문의 approverName은 무시
      // (요청자가 자기 이름을 보내 스스로 결재하는 것 방지)
      const setting = await prisma.appSetting.findUnique({ where: { key: 'approval_approver' } });
      const searchName = setting?.value || '정상배';
      const approverCandidates = await prisma.user.findMany({
        where: { name: searchName, status: 'ACTIVE' } as any,
        select: { id: true },
      });
      if (approverCandidates.length === 0) {
        return res.status(400).json({ message: `결재자(${searchName})를 찾을 수 없습니다. 결재 설정을 확인하세요.` });
      }
      if (approverCandidates.length > 1) {
        return res.status(400).json({ message: `결재자 이름(${searchName})이 여러 명과 일치합니다. 결재 설정에서 구분 가능한 이름으로 지정하세요.` });
      }
      const approverId = approverCandidates[0].id;
      if (approverId === requesterId) {
        return res.status(400).json({ message: "본인이 결재자인 보고서는 직접 결재 요청할 수 없습니다." });
      }

      // 기존 결재 확인
      const existing = await prisma.educationApproval.findUnique({
        where: {
          site_year_month: {
            site: site as string,
            year: parseInt(year),
            month: parseInt(month)
          }
        }
      });

      if (existing) {
        if (existing.status === 'WITHDRAWN' || existing.status === 'REJECTED') {
          await prisma.educationApproval.delete({ where: { id: existing.id } });
        } else if (existing.status === 'APPROVED') {
          return res.status(400).json({ message: "이미 승인된 결재입니다." });
        } else {
          return res.status(400).json({ message: "결재 대기 중입니다. 기존 요청을 회수한 후 다시 요청해주세요." });
        }
      }

      const approval = await prisma.educationApproval.create({
        data: {
          site: site as string,
          year: parseInt(year),
          month: parseInt(month),
          requesterId,
          approverId,
          status: 'PENDING',
          requesterSignature: requesterSignature || null,
          downloadDay: downloadDay ? parseInt(downloadDay) : null,
          teamDates: teamDates || null,
          maleCount: maleCount ? parseInt(maleCount) : null,
          femaleCount: femaleCount ? parseInt(femaleCount) : null,
          maleExclude: maleExclude ? parseInt(maleExclude) : null,
          femaleExclude: femaleExclude ? parseInt(femaleExclude) : null,
          nonCompletionNote: nonCompletionNote || null,
        },
        include: {
          requester: { select: { id: true, name: true, username: true, email: true } },
          approver: { select: { id: true, name: true, username: true, email: true } }
        }
      });

      // 이메일 발송
      if (approval.approver?.email) {
        try {
          const baseUrl = appLink('').replace(/\/$/, '');  // 운영 주소 (localhost 링크 방지)
          const approvalUrl = `${baseUrl}/education-approval/${approval.id}`;

          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('EDU_APPROVAL_REQUEST', approval.approver.email, approval.approverId, {
            APPROVER_NAME: approval.approver.name || approval.approver.username,
            REQUESTER_NAME: approval.requester.name || approval.requester.username,
            SITE: approval.site,
            YEAR: String(approval.year),
            MONTH: String(approval.month),
            APPROVAL_URL: approvalUrl,
          });
          console.log(`[Education Approval] Email sent to ${approval.approver.email}`);
        } catch (emailError) {
          console.error(`[Education Approval] Email sending failed:`, emailError);
        }
      }

      res.status(201).json(approval);
    } catch (error) {
      if ((error as any)?.code === 'P2002') {
        return res.status(409).json({ message: "이미 결재 요청이 접수되었습니다. 새로고침 후 확인하세요." });
      }
      console.error("Failed to create education approval request:", error);
      res.status(500).json({ message: "교육 결재 요청 생성에 실패했습니다" });
    }
  });

  // 교육 결재 상세 조회
  app.get("/api/education-approvals/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const approval = await prisma.educationApproval.findUnique({
        where: { id },
        include: {
          requester: { select: { id: true, name: true, username: true } },
          approver: { select: { id: true, name: true, username: true } }
        }
      });

      if (!approval) {
        return res.status(404).json({ message: "교육 결재 요청을 찾을 수 없습니다" });
      }
      // 요청자·결재자·ADMIN·SAFETY_TEAM만 열람 (서명 이미지 포함)
      const viewer = req.session.user!;
      if (!['ADMIN', 'SAFETY_TEAM'].includes(viewer.role) && approval.requesterId !== viewer.id && approval.approverId !== viewer.id) {
        return res.status(403).json({ message: "결재 당사자만 열람할 수 있습니다." });
      }

      res.json(approval);
    } catch (error) {
      console.error("Failed to fetch education approval:", error);
      res.status(500).json({ message: "교육 결재 정보를 불러오는데 실패했습니다" });
    }
  });

  // 교육 결재 승인
  app.post("/api/education-approvals/:id/approve", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { signature } = req.body;
      const userId = req.session.user!.id;

      const approval = await prisma.educationApproval.findUnique({ where: { id } });

      if (!approval) {
        return res.status(404).json({ message: "월간 결재 요청을 찾을 수 없습니다" });
      }
      if (approval.approverId !== userId) {
        return res.status(403).json({ message: "결재 권한이 없습니다" });
      }

      if (approval.status !== 'PENDING') {
        return res.status(400).json({ message: "이미 처리된 결재입니다" });
      }

      // PENDING일 때만 선점 (동시 승인·반려·회수 경쟁 방지)
      const claimed = await prisma.educationApproval.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED' } });
      if (claimed.count === 0) {
        return res.status(409).json({ message: "이미 처리된 결재입니다. 새로고침 후 확인하세요." });
      }
      const updated = await prisma.educationApproval.update({
        where: { id },
        data: {
          status: 'APPROVED',
          approvedAt: new Date(),
          executiveSignature: signature || null
        },
        include: {
          requester: { select: { id: true, name: true, username: true, email: true } },
          approver: { select: { id: true, name: true, username: true, email: true } }
        }
      });

      // 요청자에게 승인 알림 이메일
      if (updated.requester?.email) {
        try {
          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('EDU_APPROVAL_APPROVED', updated.requester.email, updated.requesterId, {
            LINK_URL: appLink(`/education-approval/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
            REQUESTER_NAME: updated.requester.name || updated.requester.username,
            APPROVER_NAME: updated.approver.name || updated.approver.username,
            SITE: updated.site,
            YEAR: String(updated.year),
            MONTH: String(updated.month),
            APPROVED_AT: updated.approvedAt ? new Date(updated.approvedAt).toLocaleString('ko-KR') : '',
          });
        } catch (emailError) {
          console.error(`[Education Approval] Approval email failed:`, emailError);
        }
      }

      res.json(updated);
    } catch (error) {
      console.error("Failed to approve education approval:", error);
      res.status(500).json({ message: "교육 결재 승인에 실패했습니다" });
    }
  });

  // 교육 결재 반려
  app.post("/api/education-approvals/:id/reject", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { rejectionReason } = req.body;
      const userId = req.session.user!.id;

      const approval = await prisma.educationApproval.findUnique({ where: { id } });

      if (!approval) {
        return res.status(404).json({ message: "월간 결재 요청을 찾을 수 없습니다" });
      }
      if (approval.approverId !== userId) {
        return res.status(403).json({ message: "결재 권한이 없습니다" });
      }

      if (approval.status !== 'PENDING') {
        return res.status(400).json({ message: "이미 처리된 결재입니다" });
      }

      // PENDING일 때만 선점 (동시 승인·반려·회수 경쟁 방지)
      const claimed = await prisma.educationApproval.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED' } });
      if (claimed.count === 0) {
        return res.status(409).json({ message: "이미 처리된 결재입니다. 새로고침 후 확인하세요." });
      }
      const updated = await prisma.educationApproval.update({
        where: { id },
        data: {
          status: 'REJECTED',
          approvedAt: new Date(),
          rejectionReason: rejectionReason || '승인 거부'
        },
        include: {
          requester: { select: { id: true, name: true, username: true, email: true } },
          approver: { select: { id: true, name: true, username: true, email: true } }
        }
      });

      // 요청자에게 반려 알림 이메일
      if (updated.requester?.email) {
        try {
          const { sendEmailByType } = await import('./simpleEmailService');
          void sendEmailByType('EDU_APPROVAL_REJECTED', updated.requester.email, updated.requesterId, {
            LINK_URL: appLink(`/education-approval/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
            REQUESTER_NAME: updated.requester.name || updated.requester.username,
            APPROVER_NAME: updated.approver.name || updated.approver.username,
            SITE: updated.site,
            YEAR: String(updated.year),
            MONTH: String(updated.month),
            REJECTION_REASON: updated.rejectionReason || '사유 없음',
          });
        } catch (emailError) {
          console.error(`[Education Approval] Rejection email failed:`, emailError);
        }
      }

      res.json(updated);
    } catch (error) {
      console.error("Failed to reject education approval:", error);
      res.status(500).json({ message: "교육 결재 반려에 실패했습니다" });
    }
  });

  // 교육 결재 회수
  app.post("/api/education-approvals/:id/withdraw", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.session.user!.id;

      const approval = await prisma.educationApproval.findUnique({
        where: { id },
        include: {
          requester: { select: { id: true, name: true, username: true } },
          approver: { select: { id: true, name: true, username: true } }
        }
      });

      if (!approval) {
        return res.status(404).json({ message: "교육 결재 요청을 찾을 수 없습니다" });
      }
      if (approval.requesterId !== userId) {
        return res.status(403).json({ message: "본인이 요청한 결재만 회수할 수 있습니다" });
      }
      if (approval.status !== 'PENDING') {
        return res.status(400).json({ message: "대기 중인 결재만 회수할 수 있습니다" });
      }

      // PENDING일 때만 선점 (동시 승인·반려·회수 경쟁 방지)
      const claimed = await prisma.educationApproval.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'WITHDRAWN' } });
      if (claimed.count === 0) {
        return res.status(409).json({ message: "이미 처리된 결재입니다. 새로고침 후 확인하세요." });
      }
      const updated = await prisma.educationApproval.update({
        where: { id },
        data: {
          status: 'WITHDRAWN',
          approvedAt: new Date()
        },
        include: {
          requester: { select: { id: true, name: true, username: true } },
          approver: { select: { id: true, name: true, username: true } }
        }
      });

      res.json(updated);
    } catch (error) {
      console.error("Failed to withdraw education approval:", error);
      res.status(500).json({ message: "교육 결재 회수에 실패했습니다" });
    }
  });

  // ===== 안전점검 공통 판정 (점검 페이지·대시보드·현황이 같은 기준을 쓰도록) =====
  // 장비명 토큰 정규화: "탭핑기,스폿용접기 점검" → {탭핑기, 스폿용접기}. 부분 문자열이 아닌 토큰 교집합으로 매칭
  const inspEquipTokens = (name: string): Set<string> => {
    const base = name.replace(/ ?점검$/, '').trim();
    return new Set(base.split(/[,/]/).map(t => t.replace(/\s/g, '').toLowerCase()).filter(Boolean));
  };
  const inspTokenOverlap = (a: Set<string>, b: Set<string>) => {
    for (const x of Array.from(a)) if (b.has(x)) return true;
    return false;
  };
  // 팀·월의 필수 점검 항목 + 점검일 (팀 장비 × 공장 월간 점검 일정, 묶음 항목은 수량 합산)
  const computeRequiredInspection = async (teamId: number, month: number) => {
    const team = await prisma.team.findUnique({ where: { id: teamId }, select: { factoryId: true } });
    if (!team?.factoryId) return null;
    const [teamEquipments, scheduleTemplates, dayRow] = await Promise.all([
      prisma.teamEquipment.findMany({ where: { teamId } }),
      prisma.inspectionScheduleTemplate.findMany({ where: { factoryId: team.factoryId, month }, orderBy: { displayOrder: 'asc' } }),
      prisma.monthlyInspectionDay.findUnique({ where: { factoryId_month: { factoryId: team.factoryId, month } } }),
    ]);
    const inspectionDay = dayRow?.inspectionDay || 4;
    const items: Array<{ equipmentName: string; requiredPhotoCount: number; inspectionDay: number; displayOrder: number }> = [];
    for (const template of scheduleTemplates) {
      const masterTokens = inspEquipTokens(template.equipmentName);
      const matched = teamEquipments.filter(eq => inspTokenOverlap(masterTokens, inspEquipTokens(eq.equipmentName)));
      if (matched.length > 0) {
        items.push({
          equipmentName: template.equipmentName,
          requiredPhotoCount: matched.reduce((sum, eq) => sum + (eq.quantity || 0), 0),
          inspectionDay,
          displayOrder: template.displayOrder,
        });
      }
    }
    return { items, inspectionDay };
  };

  // DASHBOARD STATS (대시보드 통계)
  app.get("/api/dashboard/stats", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const userId = user.id;
      const userTeamId = user.teamId;

      // 공지사항 통계 - 30일 이내 + 사용자가 안읽은 개수
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const recentNotices = await prisma.notice.findMany({
        where: {
          createdAt: { gte: thirtyDaysAgo },
          isActive: true
        },
        select: { id: true }
      });

      const readNoticeIds = await prisma.noticeRead.findMany({
        where: {
          userId,
          noticeId: { in: recentNotices.map(n => n.id) }
        },
        select: { noticeId: true }
      });

      const readIds = new Set(readNoticeIds.map(r => r.noticeId));
      const unreadNotices = recentNotices.filter(n => !readIds.has(n.id)).length;

      // 교육 통계 - 이번 달 생성된 과정만
      const now = new Date();
      const thisYear = now.getFullYear();
      const thisMonth = now.getMonth() + 1;
      const startOfMonth = new Date(thisYear, thisMonth - 1, 1);
      const endOfMonth = new Date(thisYear, thisMonth, 1);

      const thisMonthCourses = await prisma.course.findMany({
        where: {
          isActive: true,
          createdAt: {
            gte: startOfMonth,
            lt: endOfMonth
          }
        },
        select: { id: true }
      });

      const thisMonthProgress = await prisma.userProgress.findMany({
        where: {
          userId,
          courseId: { in: thisMonthCourses.map(c => c.id) }
        }
      });

      const completedThisMonth = thisMonthProgress.filter(p => p.completed).length;
      const totalThisMonth = thisMonthCourses.length;
      const inProgressCourses = thisMonthProgress.filter(p => !p.completed && p.progress > 0).length;

      // TBM 통계 - 주말 및 공휴일 제외 영업일 기준
      const daysInMonth = new Date(thisYear, thisMonth, 0).getDate();

      // 공휴일 목록 조회
      const monthStart = new Date(thisYear, thisMonth - 1, 1);
      const monthEnd = new Date(thisYear, thisMonth, 0, 23, 59, 59, 999);
      const holidays = await prisma.holiday.findMany({
        where: {
          date: { gte: monthStart, lte: monthEnd },
          OR: [
            { site: null },
            { site: user?.site || undefined }
          ]
        }
      });
      const holidayDays = new Set(holidays.map(h => new Date(h.date).getUTCDate()));

      // 영업일 계산 (토요일, 일요일, 공휴일 제외)
      let businessDays = 0;
      const today = new Date();
      const todayDay = today.getDate();
      const isCurrentMonth = today.getFullYear() === thisYear && (today.getMonth() + 1) === thisMonth;

      for (let day = 1; day <= daysInMonth; day++) {
        // 현재 월인 경우 오늘까지만 계산
        if (isCurrentMonth && day > todayDay) break;

        const date = new Date(thisYear, thisMonth - 1, day);
        const dayOfWeek = date.getDay();
        // 일요일(0), 토요일(6), 공휴일 제외
        if (dayOfWeek !== 0 && dayOfWeek !== 6 && !holidayDays.has(day)) {
          businessDays++;
        }
      }

      let thisMonthSubmitted = 0;
      let thisMonthTotal = businessDays;

      if (userTeamId) {
        const thisMonthReports = await prisma.dailyReport.findMany({
          where: {
            teamId: userTeamId,
            reportDate: {
              gte: startOfMonth,
              lt: endOfMonth
            }
          }
        });
        thisMonthSubmitted = thisMonthReports.length;
      }

      // 안전점검 통계
      let thisMonthCompleted = false;
      let dueDate = `${thisYear}-${String(thisMonth).padStart(2, '0')}-04`;

      if (userTeamId) {
        // 점검 페이지와 같은 기준: 이번 달 점검 일정에 해당하는 장비가 없으면 점검 대상 아님 → 완료
        const required = await computeRequiredInspection(userTeamId, thisMonth);
        if (required) {
          dueDate = `${thisYear}-${String(thisMonth).padStart(2, '0')}-${String(required.inspectionDay).padStart(2, '0')}`;
        }

        if (!required || required.items.length === 0) {
          thisMonthCompleted = true;
        } else {
          const inspection = await prisma.safetyInspection.findUnique({
            where: {
              teamId_year_month: {
                teamId: userTeamId,
                year: thisYear,
                month: thisMonth
              }
            }
          });
          thisMonthCompleted = inspection?.isCompleted || false;
        }
      }

      // 결재 대기 통계 (ApprovalRequest 테이블 사용)
      let pendingReceivedApprovals = 0;
      let pendingSentApprovals = 0;

      // APPROVER, EXECUTIVE_LEADER, ADMIN은 받은 결재 대기 건수 조회
      if (user.role === 'APPROVER' || user.role === 'EXECUTIVE_LEADER' || user.role === 'ADMIN') {
        pendingReceivedApprovals = await prisma.approvalRequest.count({
          where: {
            approverId: userId,
            status: 'PENDING'
          }
        });
      }

      // TEAM_LEADER, EXECUTIVE_LEADER, ADMIN은 보낸 결재 대기 건수 조회
      if (user.role === 'TEAM_LEADER' || user.role === 'EXECUTIVE_LEADER' || user.role === 'ADMIN') {
        pendingSentApprovals = await prisma.approvalRequest.count({
          where: {
            requesterId: userId,
            status: 'PENDING'
          }
        });
      }

      res.json({
        notices: {
          total: recentNotices.length,
          unread: unreadNotices
        },
        education: {
          totalCourses: totalThisMonth,
          completedCourses: completedThisMonth,
          inProgressCourses
        },
        tbm: {
          thisMonthSubmitted,
          thisMonthTotal
        },
        inspection: {
          thisMonthCompleted,
          dueDate
        },
        approvals: {
          pendingReceived: pendingReceivedApprovals,
          pendingSent: pendingSentApprovals
        }
      });
    } catch (error) {
      console.error("Failed to fetch dashboard stats:", error);
      res.status(500).json({ message: "대시보드 통계를 불러오는데 실패했습니다" });
    }
  });

  // 최근 활동 조회 (대시보드용)
  app.get('/api/dashboard/recent-activities', requireAuth, async (req, res) => {
    try {
      const userId = req.session.user!.id;
      const teamId = req.session.user!.teamId;
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const activities: Array<{
        id: string;
        type: 'education' | 'tbm' | 'notice';
        title: string;
        description: string;
        timestamp: string;
        relatedId: string;
      }> = [];

      // 최근 교육 진행률
      const recentProgress = await prisma.userProgress.findMany({
        where: {
          userId,
          lastAccessed: { gte: sevenDaysAgo }
        },
        include: { course: { select: { title: true } } },
        orderBy: { lastAccessed: 'desc' },
        take: 5
      });

      recentProgress.forEach(p => {
        activities.push({
          id: `progress-${p.id}`,
          type: 'education',
          title: p.course.title,
          description: p.completed ? '교육 완료' : `진행률 ${p.progress}%`,
          timestamp: p.lastAccessed.toISOString(),
          relatedId: p.courseId
        });
      });

      // 최근 TBM 보고서 (팀)
      if (teamId) {
        const recentReports = await prisma.dailyReport.findMany({
          where: {
            teamId,
            createdAt: { gte: sevenDaysAgo }
          },
          orderBy: { createdAt: 'desc' },
          take: 5
        });

        recentReports.forEach(r => {
          activities.push({
            id: `tbm-${r.id}`,
            type: 'tbm',
            title: 'TBM 점검표',
            description: new Date(r.reportDate).toLocaleDateString('ko-KR') + ' 작성',
            timestamp: r.createdAt.toISOString(),
            relatedId: String(r.id)
          });
        });
      }

      // 최근 공지사항
      const recentNotices = await prisma.notice.findMany({
        where: {
          createdAt: { gte: sevenDaysAgo },
          isActive: true
        },
        orderBy: { createdAt: 'desc' },
        take: 5
      });

      recentNotices.forEach(n => {
        activities.push({
          id: `notice-${n.id}`,
          type: 'notice',
          title: n.title,
          description: n.category || '공지',
          timestamp: n.createdAt.toISOString(),
          relatedId: n.id
        });
      });

      // timestamp 기준 정렬 후 최근 10개만 반환
      activities.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      res.json(activities.slice(0, 10));
    } catch (error) {
      console.error('Failed to fetch recent activities:', error);
      res.status(500).json({ message: '최근 활동을 불러오는데 실패했습니다' });
    }
  });


  // NOTICE MANAGEMENT (인증 필요)
  app.get("/api/notices", requireAuth, async (req, res) => {
    try {
      const { latest, page, limit, category } = req.query;
      const userId = req.session.user?.id;

      // Latest single notice
      if (latest === 'true') {
        const notice = await prisma.notice.findFirst({
          orderBy: { createdAt: 'desc' },
          include: {
            attachments: true,
            author: {
              select: {
                name: true,
                username: true
              }
            },
            _count: { select: { noticeReads: { where: { user: { status: 'ACTIVE', role: { not: 'PENDING' } } } } } },  // 수신 대상(활성) 기준 조회수
          }
        });

        if (!notice) {
          return res.json(null);
        }

        // 읽음 상태 확인
        let isRead = false;
        if (userId) {
          const readRecord = await prisma.noticeRead.findUnique({
            where: {
              noticeId_userId: {
                noticeId: notice.id,
                userId
              }
            }
          });
          isRead = !!readRecord;
        }

        // 조회수 정보 포함
        const totalRecipients = await prisma.user.count({
          where: { status: 'ACTIVE', role: { not: 'PENDING' } },
        });
        return res.json({
          ...notice,
          isRead,
          readCount: (notice as any)._count?.noticeReads ?? 0,
          totalRecipients,
        });
      }

      // Build where clause
      const where: any = {};
      if (category && category !== 'ALL') {
        where.category = category as string;
      }

      // Check if pagination is requested
      const usePagination = page !== undefined || limit !== undefined;

      if (usePagination) {
        // Pagination parameters
        const pageNum = parseInt(page as string) || 1;
        const limitNum = parseInt(limit as string) || 20;
        const skip = (pageNum - 1) * limitNum;

        // Get total count for pagination
        const total = await prisma.notice.count({ where });

        // Get paginated notices
        const notices = await prisma.notice.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limitNum,
          include: {
            author: {
              select: { id: true, name: true, role: true }
            },
            attachments: true,
            _count: { select: { noticeReads: { where: { user: { status: 'ACTIVE', role: { not: 'PENDING' } } } } } },  // 수신 대상(활성) 기준 조회수
          }
        });

        // 전체 대상 사용자 수 (공지는 전사 대상)
        const totalRecipients = await prisma.user.count({
          where: { status: 'ACTIVE', role: { not: 'PENDING' } },
        });

        // Add isRead status if user is logged in
        let noticesWithReadStatus: any = notices.map(n => ({
          ...n,
          readCount: (n as any)._count?.noticeReads ?? 0,
          totalRecipients,
        }));
        if (userId) {
          const noticeIds = notices.map(n => n.id);
          const readRecords = await prisma.noticeRead.findMany({
            where: {
              userId,
              noticeId: { in: noticeIds }
            },
            select: { noticeId: true }
          });
          const readIds = new Set(readRecords.map(r => r.noticeId));

          noticesWithReadStatus = noticesWithReadStatus.map((notice: any) => ({
            ...notice,
            isRead: readIds.has(notice.id)
          }));
        }

        res.json({
          data: noticesWithReadStatus,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum)
          }
        });
      } else {
        // Legacy format: return array directly (backward compatibility)
        const notices = await prisma.notice.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          include: {
            author: {
              select: { id: true, name: true, username: true }
            },
            attachments: true,
            _count: { select: { noticeReads: { where: { user: { status: 'ACTIVE', role: { not: 'PENDING' } } } } } },  // 수신 대상(활성) 기준 조회수
          }
        });

        // 전체 대상 인원 (ACTIVE + 가입 대기 아닌 사용자 — 공지는 전사 대상)
        const totalRecipients = await prisma.user.count({
          where: { status: 'ACTIVE', role: { not: 'PENDING' } },
        });

        // Add isRead status if user is logged in
        let noticesWithReadStatus: any = notices.map(n => ({
          ...n,
          readCount: (n as any)._count?.noticeReads ?? 0,
          totalRecipients,
        }));
        if (userId) {
          const noticeIds = notices.map(n => n.id);
          const readRecords = await prisma.noticeRead.findMany({
            where: {
              userId,
              noticeId: { in: noticeIds }
            },
            select: { noticeId: true }
          });
          const readIds = new Set(readRecords.map(r => r.noticeId));

          noticesWithReadStatus = noticesWithReadStatus.map((notice: any) => ({
            ...notice,
            isRead: readIds.has(notice.id)
          }));
        }

        res.json(noticesWithReadStatus);
      }
    } catch (error) {
      console.error('Failed to fetch notices:', error);
      res.status(500).json({ message: "Failed to fetch notices" });
    }
  });

  // 공지사항 상세 조회 (인증 필요)
  app.get("/api/notices/:noticeId", requireAuth, async (req, res) => {
    try {
      const notice = await prisma.notice.findUnique({
        where: { id: req.params.noticeId },
        include: { attachments: true }
      });
      if (!notice) return res.status(404).json({ message: "Notice not found" });
      // 본인 읽음 여부 — 클라이언트가 이미 읽은 공지를 다시 mark-read 하지 않도록
      const myRead = await prisma.noticeRead.findUnique({
        where: { noticeId_userId: { noticeId: notice.id, userId: req.session.user!.id } },
        select: { id: true },
      });
      await prisma.notice.update({ where: { id: req.params.noticeId }, data: { viewCount: { increment: 1 } } });
      res.json({ ...notice, isRead: !!myRead });
    } catch (error) {
      console.error('Failed to fetch notice:', error);
      res.status(500).json({ message: "Failed to fetch notice" });
    }
  });

  // Mark notice as read
  app.post("/api/notices/:noticeId/mark-read", requireAuth, async (req, res) => {
    try {
      const { noticeId } = req.params;
      const userId = req.session.user!.id;

      // Upsert: create if not exists, increment readCount if exists
      await prisma.noticeRead.upsert({
        where: {
          noticeId_userId: {
            noticeId,
            userId
          }
        },
        update: {
          lastReadAt: new Date(),
          readCount: { increment: 1 },
        },
        create: {
          noticeId,
          userId,
          lastReadAt: new Date(),
          readCount: 1,
        }
      });

      res.json({ success: true });
    } catch (error) {
      console.error('Failed to mark notice as read:', error);
      res.status(500).json({ message: "Failed to mark notice as read" });
    }
  });

  // 공지 조회자 목록 (작성자 + ADMIN만 접근)
  app.get("/api/notices/:noticeId/readers", requireAuth, async (req, res) => {
    try {
      const { noticeId } = req.params;

      // 공지 존재 확인
      const notice = await prisma.notice.findUnique({
        where: { id: noticeId },
        select: { authorId: true },
      });
      if (!notice) return res.status(404).json({ message: "공지를 찾을 수 없습니다" });

      // 조회자 목록 — 모든 로그인 사용자가 열람 가능 (조회 투명성 요구)
      const readers = await prisma.noticeRead.findMany({
        where: { noticeId, user: { status: 'ACTIVE', role: { not: 'PENDING' } } },  // 전체 대상과 같은 기준
        include: {
          user: {
            select: {
              id: true,
              name: true,
              username: true,
              site: true,
              team: { select: { name: true } },
            },
          },
        },
        orderBy: { readAt: 'desc' },
      });
      const readerIds = new Set(readers.map(r => r.userId));

      // 전체 대상 사용자 — ACTIVE + PENDING 제외
      const allRecipients = await prisma.user.findMany({
        where: { status: 'ACTIVE', role: { not: 'PENDING' } },
        select: {
          id: true, name: true, username: true, site: true,
          team: { select: { name: true } },
        },
        orderBy: { name: 'asc' },
      });

      const read = readers.map(r => ({
        userId: r.userId,
        userName: r.user.name || r.user.username,
        teamName: r.user.team?.name ?? null,
        site: r.user.site,
        firstReadAt: r.readAt,
        lastReadAt: r.lastReadAt,
        readCount: r.readCount,
      }));
      const unread = allRecipients
        .filter(u => !readerIds.has(u.id))
        .map(u => ({
          userId: u.id,
          userName: u.name || u.username,
          teamName: u.team?.name ?? null,
          site: u.site,
        }));

      res.json({
        readers: read,
        unread,
        totalRecipients: allRecipients.length,
        totalReaders: read.length,
      });
    } catch (error) {
      console.error('Failed to get notice readers:', error);
      res.status(500).json({ message: "조회자 목록을 불러올 수 없습니다" });
    }
  });

  // Admin-only: Create notice
  app.post("/api/notices", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      // Zod 검증 (M1)
      const parsed = NoticeCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: '입력 검증 실패', errors: parsed.error.flatten().fieldErrors });
      }
      const { title, content, category, imageUrl, attachmentUrl, attachmentName, attachments, videoUrl, videoType } = parsed.data;
      console.log('📥 Received notice data:', {
        title,
        videoUrl,
        videoType,
        userId: req.session.user?.id,
        userRole: req.session.user?.role
      });

      const newNotice = await prisma.notice.create({
        data: {
          title,
          content,
          category: category || 'GENERAL',
          authorId: req.session.user!.id,
          imageUrl: safeUrlOrNull(imageUrl),
          attachmentUrl: safeUrlOrNull(attachmentUrl),
          attachmentName: attachmentName || null,
          videoUrl: safeUrlOrNull(videoUrl),
          videoType: videoType || null,
          attachments: safeAttachments(attachments)?.length ? {
            create: safeAttachments(attachments)!.map((att: any) => ({
              url: att.url,
              name: att.name,
              type: att.type || 'file',
              size: att.size || 0,
              mimeType: att.mimeType || 'application/octet-stream',
              rotation: att.rotation || 0
            }))
          } : undefined
        },
        include: { attachments: true }
      });

      console.log('✅ Notice created successfully:', newNotice.id);
      res.status(201).json(newNotice);
    } catch (error) {
      console.error('❌ Failed to create notice:', error);
      if (error instanceof Error) {
        console.error('Error details:', {
          message: error.message,
          stack: error.stack
        });
      }
      res.status(500).json({
        message: "Failed to create notice",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Admin-only: Update notice
  app.put("/api/notices/:noticeId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { title, content, imageUrl, attachmentUrl, attachmentName, attachments, videoUrl, videoType } = req.body;

      // 기존 첨부 삭제 + 수정을 한 트랜잭션으로 (수정 실패 시 첨부만 사라지던 문제)
      const cleanAtt = safeAttachments(attachments);
      const oldAttachments = await prisma.attachment.findMany({ where: { noticeId: req.params.noticeId }, select: { url: true } });
      const updatedNotice = await prisma.$transaction(async (tx) => {
      await tx.attachment.deleteMany({
        where: { noticeId: req.params.noticeId }
      });

      return tx.notice.update({
        where: { id: req.params.noticeId },
        data: {
          title,
          content,
          imageUrl: imageUrl === undefined ? undefined : safeUrlOrNull(imageUrl),
          attachmentUrl: attachmentUrl === undefined ? undefined : safeUrlOrNull(attachmentUrl),
          attachmentName,
          videoUrl: videoUrl === undefined ? undefined : safeUrlOrNull(videoUrl),
          videoType,
          attachments: cleanAtt ? {
            create: cleanAtt.map((att: any) => ({
              url: att.url,
              name: att.name,
              type: att.type || 'file',
              size: att.size || 0,
              mimeType: att.mimeType || 'application/octet-stream',
              rotation: att.rotation || 0
            }))
          } : undefined
        },
        include: { attachments: true }
      });
      });
      cleanupUnreferencedFiles(extractFileUrls(oldAttachments));  // 빠진 첨부만 실제 삭제 (다시 첨부된 건 참조 남아 보존)
      res.json(updatedNotice);
    } catch (error) {
      console.error('Failed to update notice:', error);
      res.status(500).json({ message: "Failed to update notice" });
    }
  });

  // Delete notice (작성자 또는 ADMIN만 가능)
  app.delete("/api/notices/:noticeId", requireAuth, async (req, res) => {
    try {
      const userId = req.session.user!.id;
      const userRole = req.session.user!.role;

      // 공지사항 조회
      const notice = await prisma.notice.findUnique({
        where: { id: req.params.noticeId },
        include: { attachments: true, comments: { include: { attachments: true } } },
      });

      if (!notice) {
        return res.status(404).json({ message: "공지사항을 찾을 수 없습니다." });
      }

      // 권한 확인: 작성자 또는 ADMIN만 삭제 가능
      if (notice.authorId !== userId && userRole !== 'ADMIN') {
        return res.status(403).json({ message: "삭제 권한이 없습니다." });
      }

      await prisma.notice.delete({ where: { id: req.params.noticeId } });
      cleanupUnreferencedFiles(extractFileUrls(notice));  // 첨부·댓글 첨부 파일 정리
      res.status(204).send();
    } catch (error) {
      console.error('Failed to delete notice:', error);
      res.status(500).json({ message: "Failed to delete notice" });
    }
  });

  // 댓글 목록 조회 (인증 필요)
  app.get("/api/notices/:noticeId/comments", requireAuth, async (req, res) => {
    try {
      const comments = await prisma.comment.findMany({
        where: { noticeId: req.params.noticeId },
        include: { author: { select: SAFE_USER_SELECT }, attachments: true },
        orderBy: { createdAt: 'asc' }
      });
      res.json(comments);
    } catch (error) {
      console.error('Failed to fetch comments:', error);
      res.status(500).json({ message: "Failed to fetch comments" });
    }
  });

  app.post("/api/notices/:noticeId/comments", requireAuth, async (req, res) => {
    try {
      // PENDING, CONTRACTOR 유저는 댓글 작성 불가
      if (req.session.user!.role === 'PENDING' || req.session.user!.role === 'CONTRACTOR') {
        return res.status(403).json({ message: "댓글을 작성할 수 없는 권한입니다." });
      }

      const { content, imageUrl, attachments } = req.body;
      const cleanCommentAtt = safeAttachments(attachments);
      const newComment = await prisma.comment.create({
        data: {
          content,
          imageUrl: safeUrlOrNull(imageUrl),
          noticeId: req.params.noticeId,
          authorId: req.session.user!.id,
          attachments: cleanCommentAtt ? {
            create: cleanCommentAtt.map((att: any) => ({
              url: att.url,
              name: att.name,
              type: att.type || 'file',
              size: att.size || 0,
              mimeType: att.mimeType || 'application/octet-stream'
            }))
          } : undefined
        },
        include: { author: { select: SAFE_USER_SELECT }, attachments: true },
      });
      res.status(201).json(newComment);
    } catch (error) {
      console.error('Failed to create comment:', error);
      res.status(500).json({ message: "Failed to create comment" });
    }
  });

  // 댓글 수정 (작성자 또는 ADMIN만)
  app.put("/api/notices/:noticeId/comments/:commentId", requireAuth, async (req, res) => {
    try {
      const { commentId } = req.params;
      const { content } = req.body;
      const userId = req.session.user!.id;
      const userRole = req.session.user!.role;

      // 댓글 조회
      const comment = await prisma.comment.findUnique({
        where: { id: commentId }
      });

      if (!comment) {
        return res.status(404).json({ message: "댓글을 찾을 수 없습니다." });
      }

      // 권한 확인: 작성자 또는 ADMIN만 수정 가능
      if (comment.authorId !== userId && userRole !== 'ADMIN') {
        return res.status(403).json({ message: "댓글 수정 권한이 없습니다." });
      }

      // 댓글 수정
      const updatedComment = await prisma.comment.update({
        where: { id: commentId },
        data: { content },
        include: { author: { select: SAFE_USER_SELECT }, attachments: true }
      });

      res.json(updatedComment);
    } catch (error) {
      console.error('Failed to update comment:', error);
      res.status(500).json({ message: "댓글 수정에 실패했습니다." });
    }
  });

  // 댓글 삭제 (작성자 또는 ADMIN만)
  app.delete("/api/notices/:noticeId/comments/:commentId", requireAuth, async (req, res) => {
    try {
      const { commentId } = req.params;
      const userId = req.session.user!.id;
      const userRole = req.session.user!.role;

      // 댓글 조회
      const comment = await prisma.comment.findUnique({
        where: { id: commentId },
        include: { attachments: true },
      });

      if (!comment) {
        return res.status(404).json({ message: "댓글을 찾을 수 없습니다." });
      }

      // 권한 확인: 작성자 또는 ADMIN만 삭제 가능
      if (comment.authorId !== userId && userRole !== 'ADMIN') {
        return res.status(403).json({ message: "댓글 삭제 권한이 없습니다." });
      }

      // 댓글 삭제 (Attachment는 onDelete: Cascade로 자동 삭제됨)
      await prisma.comment.delete({
        where: { id: commentId }
      });

      cleanupUnreferencedFiles(extractFileUrls(comment));
      res.json({ message: "댓글이 삭제되었습니다." });
    } catch (error) {
      console.error('Failed to delete comment:', error);
      res.status(500).json({ message: "댓글 삭제에 실패했습니다." });
    }
  });

  // TBM & REPORT MANAGEMENT
  app.get("/api/reports", requireAuth, async (req, res) => {
    try {
      const { startDate, endDate, teamId, site, page, limit } = req.query;

      // Build where clause
      const where: any = {};
      if (site) { where.site = site as string; }
      if (teamId) { where.teamId = parseInt(teamId as string); }
      if (startDate && endDate) {
        where.reportDate = {
          gte: new Date(startDate as string),
          lte: new Date(new Date(endDate as string).setHours(23, 59, 59, 999)),
        };
      }

      // Check if pagination is requested
      const usePagination = page !== undefined || limit !== undefined;

      if (usePagination) {
        // Pagination parameters
        const pageNum = parseInt(page as string) || 1;
        const limitNum = parseInt(limit as string) || 30;
        const skip = (pageNum - 1) * limitNum;

        // Get total count
        const total = await prisma.dailyReport.count({ where });

        // Get paginated reports
        const reports = await prisma.dailyReport.findMany({
          where,
          include: {
            team: {
              select: { id: true, name: true, site: true }
            }
          },
          orderBy: { reportDate: 'desc' },
          skip,
          take: limitNum
        });

        res.json({
          data: reports.map(withReportTeamSnapshot),
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum)
          }
        });
      } else {
        // Legacy format: return array directly
        const reports = await prisma.dailyReport.findMany({
          where,
          include: { team: true },
          orderBy: { reportDate: 'desc' }
        });
        res.json(reports.map(withReportTeamSnapshot));
      }
    } catch (error) {
      console.error('Failed to fetch reports:', error);
      res.status(500).json({ message: "Failed to fetch reports" });
    }
  });

  // TBM 일일 작성 현황 API (전체/아산/화성)
  app.get("/api/tbm/daily-stats", requireAuth, async (req, res) => {
    try {
      const { date } = req.query;

      if (!date) {
        return res.status(400).json({ message: "date is required" });
      }

      const targetDate = new Date(date as string);
      targetDate.setHours(0, 0, 0, 0);
      const nextDate = new Date(targetDate);
      nextDate.setDate(nextDate.getDate() + 1);

      // 사이트별 팀 수 조회 (안전환경보건팀 제외 - TBM 작성 대상 아님)
      const teamCounts = await prisma.team.groupBy({
        by: ['site'],
        _count: { id: true },
        where: {
          site: { in: ['아산', '화성'] },
          NOT: { name: { contains: '안전환경보건팀' } }
        }
      });

      // 사이트별 제출된 리포트 수 조회 (안전환경보건팀 제외)
      const submittedCounts = await prisma.dailyReport.groupBy({
        by: ['teamId'],
        where: {
          reportDate: { gte: targetDate, lt: nextDate },
          team: {
            site: { in: ['아산', '화성'] },
            NOT: { name: { contains: '안전환경보건팀' } }
          }
        }
      });

      // 제출된 팀 ID로 사이트별 분류
      const submittedTeamIds = submittedCounts.map(r => r.teamId);
      const teamsWithSite = await prisma.team.findMany({
        where: { id: { in: submittedTeamIds } },
        select: { id: true, site: true, name: true }
      });

      const submittedBySite: { [key: string]: number } = { '아산': 0, '화성': 0 };
      teamsWithSite.forEach(t => {
        if (t.site) submittedBySite[t.site] = (submittedBySite[t.site] || 0) + 1;
      });

      const teamCountBySite: { [key: string]: number } = { '아산': 0, '화성': 0 };
      teamCounts.forEach(tc => {
        if (tc.site) teamCountBySite[tc.site] = tc._count.id;
      });

      res.json({
        date: date,
        아산: { submitted: submittedBySite['아산'], required: teamCountBySite['아산'] },
        화성: { submitted: submittedBySite['화성'], required: teamCountBySite['화성'] },
        전체: {
          submitted: submittedBySite['아산'] + submittedBySite['화성'],
          required: teamCountBySite['아산'] + teamCountBySite['화성']
        }
      });
    } catch (error) {
      console.error('Failed to fetch daily stats:', error);
      res.status(500).json({ message: "Failed to fetch daily stats" });
    }
  });

  app.get("/api/tbm/monthly", requireAuth, async (req, res) => {
    try {
      const { teamId, year, month } = req.query;
      const teamIdNum = parseInt(teamId as string);
      const yearNum = parseInt(year as string);
      const monthNum = parseInt(month as string);

      const reports = await prisma.dailyReport.findMany({
        where: {
          teamId: teamIdNum,
          reportDate: {
            gte: new Date(yearNum, monthNum - 1, 1),
            lt: new Date(yearNum, monthNum, 1),
          },
        },
        include: {
          reportDetails: {
            include: { attachments: true }
          },
          reportSignatures: true
        },
        orderBy: { reportDate: 'asc' },
      });

      const team = await prisma.team.findUnique({
        where: { id: teamIdNum },
        include: { approver: { select: SAFE_USER_SELECT } }
      });

      const checklistTemplate = await prisma.checklistTemplate.findFirst({
        where: { teamId: teamIdNum },
        include: { templateItems: { where: { OR: [{ isActive: true }, { reportDetails: { some: { report: { reportDate: { gte: new Date(yearNum, monthNum - 1, 1), lte: new Date(yearNum, monthNum, 0, 23, 59, 59, 999) } } } } }] }, orderBy: { displayOrder: 'asc' } } }
      });

      // MonthlyApproval과 ApprovalRequest 조회
      const monthlyApproval = await prisma.monthlyApproval.findUnique({
        where: {
          teamId_year_month: {
            teamId: teamIdNum,
            year: yearNum,
            month: monthNum
          }
        },
        include: {
          approvalRequest: {
            include: {
              requester: { select: SAFE_USER_SELECT },
              approver: { select: SAFE_USER_SELECT }
            }
          },
          team: true,
          approver: { select: SAFE_USER_SELECT }
        }
      });

      res.json({
        dailyReports: reports,
        teamName: team?.name,
        year: year,
        month: month,
        checklistTemplate: checklistTemplate,
        monthlyApproval: monthlyApproval,
        approver: team?.approver
      });
    } catch (error) {
      console.error("Failed to fetch monthly report:", error);
      res.status(500).json({ message: "Failed to fetch monthly report" });
    }
  });

  // TBM 출석 현황 API (모든 팀 x 1~31일)
  app.get("/api/tbm/attendance-overview", requireAuth, async (req, res) => {
    try {
      const { year, month, site } = req.query;

      if (!year || !month || !site) {
        return res.status(400).json({ message: "year, month, and site are required" });
      }

      const yearNum = parseInt(year as string);
      const monthNum = parseInt(month as string);

      const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
      // 조회 대상 월의 마지막 자정. 이보다 늦게 생성된 팀은 아직 이 월에 존재하지 않았으므로 제외.
      const monthEndForTeamFilter = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);

      // 해당 현장의 모든 팀 가져오기 (안전환경보건팀 제외 - TBM 작성 대상 아님)
      // 팀 createdAt이 조회 월 이후인 경우 → 그 달에는 팀이 존재하지 않았으므로 목록에서 제외.
      const teams = await prisma.team.findMany({
        where: {
          site: site as string,
          NOT: { name: { contains: '안전환경보건팀' } },
          createdAt: { lte: monthEndForTeamFilter },
        },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }]
      });

      // 해당 월의 공휴일 목록 조회
      const holidayDays = await getMonthlyHolidayDays(yearNum, monthNum, site as string);

      // 주말 + 공휴일 목록 생성
      const nonWorkdays: { [day: number]: { isWeekend: boolean; isHoliday: boolean; holidayName?: string } } = {};

      // 공휴일 상세 정보 조회
      const monthStart = new Date(Date.UTC(yearNum, monthNum - 1, 1, 0, 0, 0));
      const monthEnd = new Date(Date.UTC(yearNum, monthNum, 0, 23, 59, 59, 999));
      const holidays = await prisma.holiday.findMany({
        where: {
          date: { gte: monthStart, lte: monthEnd },
          OR: [
            { site: null },
            { site: site as string }
          ]
        }
      });

      // 공휴일 맵 생성
      const holidayMap = new Map<number, string>();
      holidays.forEach(h => {
        const day = new Date(h.date).getUTCDate();
        holidayMap.set(day, h.name);
      });

      for (let day = 1; day <= daysInMonth; day++) {
        const date = new Date(yearNum, monthNum - 1, day);
        const dayOfWeek = date.getDay();
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
        const isHoliday = holidayDays.has(day);

        if (isWeekend || isHoliday) {
          nonWorkdays[day] = {
            isWeekend,
            isHoliday,
            holidayName: holidayMap.get(day)
          };
        }
      }

      // N+1 쿼리 최적화: 모든 데이터를 배치로 한 번에 조회
      const teamIds = teams.map(t => t.id);
      const leaderIds = teams.map(t => t.leaderId).filter((id): id is string => id !== null);

      // 1. 해당 월의 모든 리포트를 한 번에 조회
      const allReports = await prisma.dailyReport.findMany({
        where: {
          teamId: { in: teamIds },
          reportDate: { gte: monthStart, lte: monthEnd }
        },
        include: { reportDetails: true }
      });

      // 2. 리포트를 팀ID와 날짜로 매핑
      const reportMap = new Map<string, typeof allReports[0]>();
      allReports.forEach(r => {
        // UTC 기준 날짜를 로컬 시간으로 변환
        const reportDate = new Date(r.reportDate);
        const day = reportDate.getDate();
        const key = `${r.teamId}-${day}`;
        reportMap.set(key, r);
      });

      // 3. 모든 월별 승인 정보 한 번에 조회
      const allApprovals = await prisma.monthlyApproval.findMany({
        where: {
          teamId: { in: teamIds },
          year: yearNum,
          month: monthNum
        },
        include: { approvalRequest: true }
      });
      const approvalMap = new Map(allApprovals.map(a => [a.teamId, a]));

      // 4. 활성화된 코스 수 조회 (한 번만)
      const activeCourseCount = await prisma.course.count({ where: { isActive: true } });

      // 5. 팀장들의 완료된 교육 수 조회
      const leaderProgressCounts = leaderIds.length > 0 ? await prisma.userProgress.groupBy({
        by: ['userId'],
        where: {
          userId: { in: leaderIds },
          completed: true
        },
        _count: { userId: true }
      }) : [];
      const progressMap = new Map(leaderProgressCounts.map(p => [p.userId, p._count.userId]));

      // 열처리 팀 식별 (24시간 근무, 주말 포함, 3팀 중 2팀만 작성)
      const heatTreatTeams = teams.filter(t => t.name.includes('열처리'));
      const heatTreatTeamIds = new Set(heatTreatTeams.map(t => t.id));

      // 6. 각 팀별 출석 현황 계산 (Map 조회로 O(1))
      const attendanceData = teams.map(team => {
        const dailyStatuses: { [day: number]: { status: 'not-submitted' | 'completed' | 'has-issues' | 'off-duty', reportId: number | null } } = {};

        for (let day = 1; day <= daysInMonth; day++) {
          const key = `${team.id}-${day}`;
          const report = reportMap.get(key);

          if (!report) {
            dailyStatuses[day] = { status: 'not-submitted', reportId: null };
          } else {
            const hasIssues = report.reportDetails?.some(detail =>
              detail.checkState === '△' || detail.checkState === 'X'
            );
            dailyStatuses[day] = {
              status: hasIssues ? 'has-issues' : 'completed',
              reportId: report.id
            };
          }
        }

        // 열처리팀: 3팀 중 2팀 작성 시 나머지 1팀은 off-duty
        if (heatTreatTeamIds.has(team.id) && heatTreatTeams.length >= 3) {
          for (let day = 1; day <= daysInMonth; day++) {
            if (dailyStatuses[day].status === 'not-submitted') {
              // 같은 날 다른 열처리 팀의 작성 수 확인
              const submittedCount = heatTreatTeams.filter(ht => {
                const htKey = `${ht.id}-${day}`;
                return reportMap.has(htKey);
              }).length;
              if (submittedCount >= 2) {
                dailyStatuses[day] = { status: 'off-duty', reportId: null };
              }
            }
          }
        }

        // 결재 상태 확인
        const monthlyApproval = approvalMap.get(team.id);
        const hasApproval = monthlyApproval?.approvalRequest?.status === 'APPROVED';

        // 안전교육 완료 여부 확인 (팀장 기준)
        let educationCompleted = false;
        if (team.leaderId && activeCourseCount > 0) {
          const completedCount = progressMap.get(team.leaderId) || 0;
          educationCompleted = completedCount >= activeCourseCount;
        }

        return {
          teamId: team.id,
          teamName: team.name,
          dailyStatuses,
          hasApproval,
          educationCompleted
        };
      });

      // 열처리팀 ID 목록을 클라이언트에 전달 (주말에도 근무하는 팀)
      res.json({ teams: attendanceData, daysInMonth, nonWorkdays, alwaysWorkTeamIds: Array.from(heatTreatTeamIds) });
    } catch (error) {
      console.error('Failed to fetch attendance overview:', error);
      res.status(500).json({ message: "Failed to fetch attendance overview" });
    }
  });

  app.get("/api/tbm/monthly-excel", requireAuth, excelMemoryGuard, async (req, res) => {
    try {
      const { teamId, year, month } = req.query;
      const currentUser = req.session.user;
      if (!teamId || !year || !month) {
        return res.status(400).json({ message: "teamId, year, and month are required." });
      }
      const yearNum = parseInt(year as string), monthNum = parseInt(month as string);
      const startDate = new Date(yearNum, monthNum - 1, 1);
      const endDate = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);
      const teamIdNum = parseInt(teamId as string);

      const [team, dailyReports, checklistTemplate, teamUsers, teamMembers, monthlyApproval] = await Promise.all([
        prisma.team.findUnique({
          where: { id: teamIdNum },
          include: { approver: { select: SAFE_USER_SELECT } }
        }),
        prisma.dailyReport.findMany({
          where: { teamId: teamIdNum, reportDate: { gte: startDate, lte: endDate } },
          include: {
            reportDetails: { include: { item: true } },
            reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } },
          },
          orderBy: { reportDate: 'asc' },
        }),
        prisma.checklistTemplate.findFirst({
          where: { teamId: teamIdNum },
          include: { templateItems: { where: { OR: [{ isActive: true }, { reportDetails: { some: { report: { reportDate: { gte: startDate, lte: endDate } } } } }] }, orderBy: { displayOrder: 'asc' } } }
        }),
        prisma.user.findMany({ where: { teamId: teamIdNum } }),
        // 시점별 필터를 위해 팀 전체 팀원 조회 (isActive 상관 없이) — 아래서 filterMembersForMonth로 필터
        prisma.teamMember.findMany({ where: { teamId: teamIdNum } }),
        prisma.monthlyApproval.findUnique({
          where: {
            teamId_year_month: {
              teamId: teamIdNum,
              year: yearNum,
              month: monthNum
            }
          },
          include: {
            approvalRequest: {
              include: {
                requester: { select: SAFE_USER_SELECT },
                approver: { select: SAFE_USER_SELECT }
              }
            }
          }
        })
      ]);

      if (!team) return res.status(404).json({ message: "Team not found" });
      if (!checklistTemplate) return res.status(404).json({ message: "Checklist template not found" });

      const workbook = new ExcelJS.Workbook();

      // --- SHEET 1: TBM Report ---
      const sheet1 = workbook.addWorksheet('TBM 활동일지');
      const font = { name: '맑은 고딕', size: 11 };
      const boldFont = { ...font, bold: true };
      const titleFont = { name: '맑은 고딕', size: 20, bold: true };
      const border = { top: { style: 'thin' as const }, left: { style: 'thin' as const }, bottom: { style: 'thin' as const }, right: { style: 'thin' as const } };
      const centerAlignment = { vertical: 'middle' as const, horizontal: 'center' as const, wrapText: true };

      sheet1.getColumn(1).width = 15; sheet1.getColumn(2).width = 59;
      for (let i = 3; i <= 33; i++) { sheet1.getColumn(i).width = 4; }
      sheet1.mergeCells('A1:P4'); sheet1.getCell('A1').value = `${year}년 ${month}월 TBM 실시 및 안전점검 활동 일지`;
      sheet1.mergeCells('Q1:S4'); sheet1.mergeCells('T1:Z2'); sheet1.getCell('T1').value = '관리감독자';
      sheet1.mergeCells('AA1:AG2'); sheet1.getCell('AA1').value = '승인/확인';
      sheet1.mergeCells('T3:Z4'); sheet1.mergeCells('AA3:AG4');

      // 서명 이미지 추가 (승인된 경우)
      if (monthlyApproval?.approvalRequest?.status === 'APPROVED') {
        const approvalRequest = monthlyApproval.approvalRequest;

        // 관리감독자(T3) 서명 이미지 추가 (이름 텍스트 없이 서명만)
        if (approvalRequest.requesterSignature) {
          try {
            const base64Data = (approvalRequest.requesterSignature as string).replace(/^data:image\/\w+;base64,/, '');
            const imageBuffer = Buffer.from(base64Data, 'base64');

            const imageId = workbook.addImage({
              buffer: imageBuffer,
              extension: 'png',
            });

            sheet1.addImage(imageId, {
              tl: { col: 19, row: 2 }, // T3 (col 19 = T, row 2 = 3행)
              br: { col: 26, row: 4 }, // Z4 (col 26 = Z, row 4 = 5행)
              editAs: 'oneCell'
            });
          } catch (imgError) {
            console.error('[Excel] Failed to add requester signature image:', imgError);
          }
        }

        // 승인/확인(AA3) 서명 이미지 추가 (이름 텍스트 없이 서명만)
        if (approvalRequest.executiveSignature) {
          try {
            const base64Data = (approvalRequest.executiveSignature as string).replace(/^data:image\/\w+;base64,/, '');
            const imageBuffer = Buffer.from(base64Data, 'base64');

            const imageId = workbook.addImage({
              buffer: imageBuffer,
              extension: 'png',
            });

            sheet1.addImage(imageId, {
              tl: { col: 26, row: 2 }, // AA3 (col 26 = AA, row 2 = 3행)
              br: { col: 33, row: 4 }, // AG4 (col 33 = AG, row 4 = 5행)
              editAs: 'oneCell'
            });
          } catch (imgError) {
            console.error('[Excel] Failed to add executive signature image:', imgError);
          }
        }
      }

      sheet1.getRow(5).height = 21;
      sheet1.mergeCells('A5:B5'); sheet1.getCell('A5').value = `부서명: ${team.name}`;
      sheet1.mergeCells('C5:S5'); sheet1.getCell('C5').value = '※ 범례 : ○ 양호, △ 관찰, X 불량';
      sheet1.mergeCells('T5:AG5'); sheet1.getCell('T5').value = `작성자: ${currentUser?.name || ''}`;
      sheet1.getRow(6).height = 20; sheet1.getRow(7).height = 20;
      sheet1.mergeCells('A6:A7'); sheet1.getCell('A6').value = '구분';
      sheet1.mergeCells('B6:B7'); sheet1.getCell('B6').value = '점검내용';
      sheet1.mergeCells('C6:AG6'); sheet1.getCell('C6').value = '날짜';

      const lastDayOfMonth = new Date(yearNum, monthNum, 0).getDate();
      const dateColMap: Record<number, number> = {};
      for (let day = 1; day <= lastDayOfMonth; day++) {
        const col = 2 + day;
        if (col > 33) break;
        sheet1.getCell(7, col).value = day;
        dateColMap[day] = col;
      }

      // 날짜를 한국식 YYYY-MM-DD로 포맷 — 서버 default locale에 의존하지 않음
      const formatKoreanDate = (date: Date | string) => {
        const d = new Date(date);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      };

      const detailsMap = new Map<string, string>();
      // 위험예측(actionDescription)과 조치사항(actionTaken)을 함께 저장
      const remarksMap = new Map<string, { prediction: string; action: string }>();
      dailyReports.forEach(report => {
        const day = new Date(report.reportDate).getDate();
        report.reportDetails.forEach(detail => {
          const key = `${detail.itemId}-${day}`;
          detailsMap.set(key, detail.checkState || '');
          if (detail.checkState === 'X' || detail.checkState === '△') {
            remarksMap.set(key, {
              prediction: detail.actionDescription || '',
              action: detail.actionTaken || '',
            });
          }
        });
      });

      let currentRow1 = 8;
      const remarksData: any[] = [];
      if (checklistTemplate.templateItems.length > 0) {
        Object.values(checklistTemplate.templateItems.reduce((acc, item) => {
          acc[item.category] = [...(acc[item.category] || []), item];
          return acc;
        }, {} as Record<string, any[]>)).forEach(items => {
          const categoryStartRow = currentRow1;
          items.forEach(item => {
            sheet1.getCell(currentRow1, 2).value = item.description;
            for (const day in dateColMap) {
              const col = dateColMap[day];
              const key = `${item.id}-${day}`;
              if (detailsMap.has(key)) {
                const status = detailsMap.get(key);
                sheet1.getCell(currentRow1, col).value = status;
                if (status === 'X' || status === '△') {
                  const reportForDay = dailyReports.find(r => new Date(r.reportDate).getDate() === parseInt(day));
                  const note = remarksMap.get(key);
                  remarksData.push({
                    date: formatKoreanDate(reportForDay!.reportDate),
                    problem: item.description,
                    prediction: note?.prediction || '',
                    action: note?.action || '',
                  });
                }
              }
            }
            currentRow1++;
          });
          sheet1.mergeCells(`A${categoryStartRow}:A${currentRow1 - 1}`);
          sheet1.getCell(categoryStartRow, 1).value = items[0].category;
        });
      }

      // 참고사항 내용 (하나의 셀에 전체 내용)
      const referenceNotesText = `1. TBM 절차
   • 도입-점검-지시-위험성예지훈련-지적확인
   • 음주 상태 확인 후 고소작업 및 위험작업 배치 제한
     (라인,직별 일직선 걷기 후 추가 검사가 필요한 경우 안전팀 음주측정기 활용)
2. 아침 조회를 시작으로 TBM 진행
3. 점검은 점검항목 순서에 따라 작업전에 할 것
4. X, △의 경우는 해당 팀장에게 필히 연락하고 조치 내용을 기록할 것.
5. 점검자는 매일 점검항목에 따라 점검을 하여 기입하고, 점검실시 상황을 확인하여 확인란에 서명할 것.
6. TBM 위험성 평가 실시중 기간이 필요한 사항은 잠재위험발굴대장에 추가하여 관리 할 것.`;

      const footerStartRow = currentRow1;
      const totalFooterRows = Math.max(remarksData.length, 10); // 최소 10행

      // 헤더 행
      sheet1.getRow(footerStartRow).height = 21;
      sheet1.mergeCells(`A${footerStartRow}:B${footerStartRow}`);
      sheet1.getCell(footerStartRow, 1).value = '참고사항';
      sheet1.mergeCells(`C${footerStartRow}:F${footerStartRow}`);
      sheet1.getCell(footerStartRow, 3).value = '날짜';
      sheet1.mergeCells(`G${footerStartRow}:N${footerStartRow}`);
      sheet1.getCell(footerStartRow, 7).value = '문제점';
      sheet1.mergeCells(`O${footerStartRow}:V${footerStartRow}`);
      sheet1.getCell(footerStartRow, 15).value = '위험예측 사항';
      sheet1.mergeCells(`W${footerStartRow}:AC${footerStartRow}`);
      sheet1.getCell(footerStartRow, 23).value = '조치사항';
      sheet1.mergeCells(`AD${footerStartRow}:AG${footerStartRow}`);
      sheet1.getCell(footerStartRow, 30).value = '확인';

      // 참고사항 열 전체 병합 (A-B, 모든 데이터 행)
      const footerEndRow = footerStartRow + totalFooterRows;
      sheet1.mergeCells(`A${footerStartRow + 1}:B${footerEndRow}`);
      sheet1.getCell(footerStartRow + 1, 1).value = referenceNotesText;
      sheet1.getCell(footerStartRow + 1, 1).alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
      sheet1.getCell(footerStartRow + 1, 1).font = { size: 9 };

      let footerCurrentRow = footerStartRow + 1;
      for (let i = 0; i < totalFooterRows; i++) {
        sheet1.getRow(footerCurrentRow).height = 21;

        // 날짜 열 (C-F)
        sheet1.mergeCells(`C${footerCurrentRow}:F${footerCurrentRow}`);
        if (i < remarksData.length) {
          sheet1.getCell(footerCurrentRow, 3).value = remarksData[i].date;
        }

        // 문제점 열 (G-N)
        sheet1.mergeCells(`G${footerCurrentRow}:N${footerCurrentRow}`);
        if (i < remarksData.length) {
          sheet1.getCell(footerCurrentRow, 7).value = remarksData[i].problem;
        }

        // 위험예측 사항 열 (O-V)
        sheet1.mergeCells(`O${footerCurrentRow}:V${footerCurrentRow}`);
        if (i < remarksData.length) {
          sheet1.getCell(footerCurrentRow, 15).value = remarksData[i].prediction;
          sheet1.getCell(footerCurrentRow, 15).alignment = { vertical: 'middle', horizontal: 'left' };
        }

        // 조치사항 열 (W-AC)
        sheet1.mergeCells(`W${footerCurrentRow}:AC${footerCurrentRow}`);
        if (i < remarksData.length) {
          sheet1.getCell(footerCurrentRow, 23).value = remarksData[i].action;
          sheet1.getCell(footerCurrentRow, 23).alignment = { vertical: 'middle', horizontal: 'left' };
        }

        // 확인 열 (AD-AG)
        sheet1.mergeCells(`AD${footerCurrentRow}:AG${footerCurrentRow}`);

        footerCurrentRow++;
      }

      for (let r = 1; r < footerCurrentRow; r++) {
        for (let c = 1; c <= 33; c++) {
          sheet1.getCell(r, c).border = border;
          sheet1.getCell(r, c).alignment = centerAlignment;
          sheet1.getCell(r, c).font = font;
        }
      }
      sheet1.getCell('A1').font = titleFont;
      ['A6', 'B6', 'C6', 'A5', 'C5', 'T5', `A${footerStartRow}`, `B${footerStartRow}`, `C${footerStartRow}`, `M${footerStartRow}`, `W${footerStartRow}`].forEach(ref => { sheet1.getCell(ref).font = boldFont; });

      // --- SHEET 2: Signatures ---
      const sheet2 = workbook.addWorksheet('서명');
      sheet2.getColumn(1).width = 20;
      sheet2.getCell('A1').value = '이름';
      sheet2.getCell('A1').font = boldFont;
      sheet2.getCell('A1').alignment = centerAlignment;
      sheet2.getCell('A1').border = border;

      const sigDateColMap: Record<number, number> = {};
      for (let day = 1; day <= lastDayOfMonth; day++) {
        const col = 1 + day;
        sheet2.getColumn(col).width = 7.5;
        sheet2.getCell(1, col).value = day;
        sheet2.getCell(1, col).font = boldFont;
        sheet2.getCell(1, col).alignment = centerAlignment;
        sheet2.getCell(1, col).border = border;
        sigDateColMap[day] = col;
      }

      // 열처리팀 여부 확인 (1조/2조/3조 통합 서명)
      const isHeatTreatmentTeam = team.name.includes('열처리');
      // 시점별 팀원 필터: 월말 활성 ∪ 이달 서명 이력 있는 팀원
      const monthEndForFilter = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);
      const activeAtMonthEnd = await filterActiveMemberIdsAt(teamMembers.map(m => m.id), monthEndForFilter);
      const signedInMonth = await getSignedMemberIdsInPeriod([teamIdNum], startDate, endDate);
      const filteredTeamMembers = filterMembersForMonth(teamMembers, activeAtMonthEnd, signedInMonth);
      let allTeamUsers = teamUsers;
      let allTeamMembers = filteredTeamMembers;
      let allDailyReports = dailyReports;

      if (isHeatTreatmentTeam) {
        // 열처리 3개 조 모두 조회
        const heatTreatmentTeams = await prisma.team.findMany({
          where: {
            site: team.site,
            name: { startsWith: '열처리' }
          }
        });

        const htTeamIds = heatTreatmentTeams.map(t => t.id);

        // 3개 조의 모든 사용자와 팀원 조회 (isActive 무관 — 아래에서 시점 필터)
        const [htUsers, htMembers, htReports] = await Promise.all([
          prisma.user.findMany({ where: { teamId: { in: htTeamIds } } }),
          prisma.teamMember.findMany({ where: { teamId: { in: htTeamIds } } }),
          prisma.dailyReport.findMany({
            where: {
              teamId: { in: htTeamIds },
              reportDate: { gte: startDate, lte: endDate }
            },
            include: {
              reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } },
              team: true
            },
            orderBy: { reportDate: 'asc' }
          })
        ]);

        // 열처리 3개 조 팀원 시점별 필터
        const htActive = await filterActiveMemberIdsAt(htMembers.map(m => m.id), monthEndForFilter);
        const htSigned = await getSignedMemberIdsInPeriod(htTeamIds, startDate, endDate);
        const htMembersFiltered = filterMembersForMonth(htMembers, htActive, htSigned);

        // 중복 제거 (같은 이름이 여러 조에 있을 수 있음 - 예: 최영삼)
        const uniqueUserMap = new Map<string, typeof htUsers[0]>();
        htUsers.forEach(u => {
          if (!uniqueUserMap.has(u.id)) {
            uniqueUserMap.set(u.id, u);
          }
        });
        allTeamUsers = Array.from(uniqueUserMap.values());

        // 팀원도 이름 기준으로 중복 제거
        // 시점 필터 적용된 htMembersFiltered 기준으로 이름 중복 제거
        const uniqueMemberMap = new Map<string, typeof htMembers[0]>();
        htMembersFiltered.forEach(m => {
          if (!uniqueMemberMap.has(m.name)) {
            uniqueMemberMap.set(m.name, m);
          }
        });
        // User와 TeamMember 간 이름 중복 제거 (User 우선)
        const htUserNames = new Set(allTeamUsers.map(u => u.name).filter(Boolean));
        allTeamMembers = Array.from(uniqueMemberMap.values()).filter(m => !htUserNames.has(m.name));

        allDailyReports = htReports;

        console.log(`[Excel] 열처리팀 통합: ${htTeamIds.length}개 조, ${allTeamUsers.length}명 사용자, ${allTeamMembers.length}명 팀원`);
      }

      // User와 TeamMember를 모두 포함
      const userRowMap: Record<string, number> = {};
      const memberRowMap: Record<number, number> = {};
      const memberNameRowMap: Record<string, number> = {};  // 이름 기준 매핑 (열처리팀용)
      let currentRow = 2;

      if (isHeatTreatmentTeam) {
        // 열처리팀: User + TeamMember 합쳐서 고정 순서로 정렬
        interface MonthlyPersonEntry { name: string; userId?: string; memberId?: number; }
        const allPeople: MonthlyPersonEntry[] = [];
        const seenNames = new Set<string>();

        allTeamUsers.forEach(u => {
          if (u.name && !seenNames.has(u.name)) {
            seenNames.add(u.name);
            allPeople.push({ name: u.name, userId: u.id });
          }
        });
        allTeamMembers.forEach(m => {
          if (!seenNames.has(m.name)) {
            seenNames.add(m.name);
            allPeople.push({ name: m.name, memberId: m.id });
          }
        });

        // 고정 순서: 최영삼 → 1조(이상현, 이덕표) → 2조(유자현, 안태영) → 3조(심윤근, 원정환)
        const HEAT_TREATMENT_ORDER = ['최영삼', '이상현', '이덕표', '유자현', '안태영', '심윤근', '원정환'];
        allPeople.sort((a, b) => {
          const idxA = HEAT_TREATMENT_ORDER.indexOf(a.name);
          const idxB = HEAT_TREATMENT_ORDER.indexOf(b.name);
          const orderA = idxA >= 0 ? idxA : 999;
          const orderB = idxB >= 0 ? idxB : 999;
          if (orderA !== orderB) return orderA - orderB;
          return a.name.localeCompare(b.name, 'ko');
        });

        allPeople.forEach(person => {
          if (person.userId) userRowMap[person.userId] = currentRow;
          if (person.memberId) { memberRowMap[person.memberId] = currentRow; }
          memberNameRowMap[person.name] = currentRow;
          sheet2.getRow(currentRow).height = 30;
          sheet2.getCell(currentRow, 1).value = person.name;
          sheet2.getCell(currentRow, 1).font = font;
          sheet2.getCell(currentRow, 1).alignment = centerAlignment;
          sheet2.getCell(currentRow, 1).border = border;
          currentRow++;
        });
      } else {
        // 일반 팀: User → TeamMember 순서
        allTeamUsers.forEach((u) => {
          userRowMap[u.id] = currentRow;
          sheet2.getRow(currentRow).height = 30;
          sheet2.getCell(currentRow, 1).value = u.name;
          sheet2.getCell(currentRow, 1).font = font;
          sheet2.getCell(currentRow, 1).alignment = centerAlignment;
          sheet2.getCell(currentRow, 1).border = border;
          currentRow++;
        });

        allTeamMembers.forEach((m) => {
          memberRowMap[m.id] = currentRow;
          memberNameRowMap[m.name] = currentRow;
          sheet2.getRow(currentRow).height = 30;
          sheet2.getCell(currentRow, 1).value = m.name;
          sheet2.getCell(currentRow, 1).font = font;
          sheet2.getCell(currentRow, 1).alignment = centerAlignment;
          sheet2.getCell(currentRow, 1).border = border;
          currentRow++;
        });
      }

      // 휴일 정보 조회 (열처리팀 최영삼 서명 조건용)
      const holidays = await prisma.holiday.findMany({
        where: {
          date: { gte: startDate, lte: endDate }
        }
      });
      const holidayDays = new Set(holidays.map(h => new Date(h.date).getDate()));

      allDailyReports.forEach(report => {
        const day = new Date(report.reportDate).getDate();
        const col = sigDateColMap[day];
        if (!col) return;

        const dayOfWeek = new Date(report.reportDate).getDay();
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
        const isHoliday = holidayDays.has(day);
        const isWorkday = !isWeekend && !isHoliday;
        const isDayShift = report.shift === 'day';

        report.reportSignatures.forEach(sig => {
          let row: number | undefined;

          // User 서명인지 TeamMember 서명인지 확인
          if (sig.userId) {
            row = userRowMap[sig.userId];
          } else if (sig.memberId) {
            // 열처리팀의 경우 같은 이름의 팀원이 여러 조에 있을 수 있으므로 이름으로 매핑
            if (isHeatTreatmentTeam && sig.member?.name) {
              row = memberNameRowMap[sig.member.name];
            } else {
              row = memberRowMap[sig.memberId];
            }
          }

          // 열처리팀 최영삼: 평일 주간에만 서명 표시
          if (isHeatTreatmentTeam && sig.member?.name === '최영삼') {
            if (!isWorkday || !isDayShift) {
              return; // 주말/휴일 또는 야간이면 서명 표시 안함
            }
          }

          if (row && sig.signatureImage) {
            try {
              const base64Data = sig.signatureImage.split('base64,').pop();
              if (!base64Data) return;

              const imageId = workbook.addImage({ base64: base64Data, extension: 'png' });
              sheet2.addImage(imageId, {
                tl: { col: col - 0.5, row: row - 0.5 },
                ext: { width: 50, height: 25 }
              });
            } catch (e) { console.error("Error adding image:", e); }
          }
        });
      });

      // User와 TeamMember를 모두 포함한 총 행 수
      const totalRows = allTeamUsers.length + allTeamMembers.length;
      for (let r = 2; r <= totalRows + 1; r++) {
          for (let c = 2; c <= lastDayOfMonth + 1; c++) {
              sheet2.getCell(r, c).border = border;
          }
      }

      // --- Finalize and send ---
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="TBM_Report_${year}_${month}.xlsx"`);
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error('Failed to generate Excel report:', error);
      res.status(500).json({ message: "Failed to generate Excel report" });
    }
  });

  // 사용 가능한 TBM 사진 일자 조회 API (안전교육 엑셀용)
  app.get("/api/tbm/available-dates", requireAuth, async (req, res) => {
    try {
      const { site, year, month } = req.query;

      // 파라미터 검증
      if (!site || !year || !month) {
        return res.status(400).json({ message: "site, year, and month are required." });
      }

      if (site !== '아산' && site !== '화성') {
        return res.status(400).json({ message: "site must be either '아산' or '화성'." });
      }

      const yearNum = parseInt(year as string);
      const monthNum = parseInt(month as string);

      if (isNaN(yearNum) || isNaN(monthNum)) {
        return res.status(400).json({ message: "year and month must be valid numbers." });
      }

      if (yearNum < 2000 || yearNum > 2100) {
        return res.status(400).json({ message: "year must be between 2000 and 2100." });
      }

      if (monthNum < 1 || monthNum > 12) {
        return res.status(400).json({ message: "month must be between 1 and 12." });
      }

      const startDate = new Date(yearNum, monthNum - 1, 1);
      const endDate = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);

      console.log(`📅 사용 가능한 일자 조회: ${site} ${year}년 ${month}월`);

      // 사진이 있는 TBM 보고서의 일자 조회
      const reportsWithPhotos = await prisma.dailyReport.findMany({
        where: {
          team: { site: site as string },
          reportDate: { gte: startDate, lte: endDate },
          reportDetails: {
            some: {
              attachments: {
                some: {
                  type: 'image'
                }
              }
            }
          }
        },
        select: {
          reportDate: true
        },
        orderBy: { reportDate: 'asc' }
      });

      // 날짜에서 일(day)만 추출하고 중복 제거
      const dates = [...new Set(reportsWithPhotos.map(r => r.reportDate.getDate()))].sort((a, b) => a - b);

      console.log(`  ✅ 사진이 있는 일자: ${dates.join(', ')}일 (총 ${dates.length}일)`);

      res.json({ dates });
    } catch (error) {
      console.error('Failed to fetch available dates:', error);
      res.status(500).json({ message: "Failed to fetch available dates" });
    }
  });

  // 종합 엑셀 생성 API (사이트별 모든 팀의 월별보고서를 하나의 엑셀로)
  app.get("/api/tbm/comprehensive-excel", requireAuth, excelMemoryGuard, async (req, res) => {
    try {
      const { site, year, month } = req.query;

      // 파라미터 검증
      if (!site || !year || !month) {
        return res.status(400).json({ message: "site, year, and month are required." });
      }

      // site 값 검증 (아산 또는 화성만 허용)
      if (site !== '아산' && site !== '화성') {
        return res.status(400).json({ message: "site must be either '아산' or '화성'." });
      }

      const yearNum = parseInt(year as string);
      const monthNum = parseInt(month as string);

      // 연도/월 유효성 검증
      if (isNaN(yearNum) || isNaN(monthNum)) {
        return res.status(400).json({ message: "year and month must be valid numbers." });
      }

      if (yearNum < 2000 || yearNum > 2100) {
        return res.status(400).json({ message: "year must be between 2000 and 2100." });
      }

      if (monthNum < 1 || monthNum > 12) {
        return res.status(400).json({ message: "month must be between 1 and 12." });
      }

      const startDate = new Date(yearNum, monthNum - 1, 1);
      const endDate = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);
      const lastDayOfMonth = new Date(yearNum, monthNum, 0).getDate();

      console.log(`🗂️ 종합 엑셀 생성: ${site} 사이트 ${year}년 ${month}월`);

      // 사이트별 팀 목록 조회 (결재자 정보 포함)
      const teams = await prisma.team.findMany({
        where: { site: site as string },
        include: {
          approver: { select: SAFE_USER_SELECT }  // 팀에 지정된 결재 임원 정보
        },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }]
      });

      if (teams.length === 0) {
        return res.status(404).json({ message: `${site} 사이트에 팀이 없습니다.` });
      }

      console.log(`팀 총 ${teams.length}개 발견`);

      const workbook = new ExcelJS.Workbook();
      const font = { name: '맑은 고딕', size: 11 };
      const boldFont = { ...font, bold: true };
      const titleFont = { name: '맑은 고딕', size: 20, bold: true };
      const border = {
        top: { style: 'thin' as const },
        left: { style: 'thin' as const },
        bottom: { style: 'thin' as const },
        right: { style: 'thin' as const }
      };
      const centerAlignment = {
        vertical: 'middle' as const,
        horizontal: 'center' as const,
        wrapText: true
      };

      // 각 팀별로 2개 시트 생성
      for (const team of teams) {
        console.log(`\n🔄 팀 처리 중: ${team.name}`);

        try {
          // 팀 데이터 조회
          const [dailyReports, checklistTemplate, teamUsers, teamMembers, monthlyApproval] = await Promise.all([
            prisma.dailyReport.findMany({
              where: {
                teamId: team.id,
                reportDate: { gte: startDate, lte: endDate }
              },
              include: {
                reportDetails: { include: { item: true } },
                reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } }
              },
              orderBy: { reportDate: 'asc' }
            }),
            prisma.checklistTemplate.findFirst({
              where: { teamId: team.id },
              include: {
                templateItems: { where: { OR: [{ isActive: true }, { reportDetails: { some: { report: { reportDate: { gte: startDate, lte: endDate } } } } }] }, orderBy: { displayOrder: 'asc' } }
              }
            }),
            prisma.user.findMany({ where: { teamId: team.id } }),
            // 시점 필터를 위해 전체 조회 (isActive 무관)
            prisma.teamMember.findMany({
              where: { teamId: team.id }
            }),
            prisma.monthlyApproval.findFirst({
              where: {
                teamId: team.id,
                year: yearNum,
                month: monthNum
              },
              include: {
                approvalRequest: { include: { approver: { select: SAFE_USER_SELECT }, requester: { select: SAFE_USER_SELECT } } }
              }
            })
          ]);

          if (!checklistTemplate) {
            console.log(`  ⚠️  ${team.name}: 체크리스트 템플릿 없음, 건너뜁니다`);
            continue;
          }

          console.log(`  - 일일 보고서: ${dailyReports.length}개`);
          console.log(`  - 체크리스트 항목: ${checklistTemplate.templateItems.length}개`);

          // 시점별 팀원 필터: 월말 활성 ∪ 이달 서명 이력 있는 팀원
          const monthEndCE = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);
          const activeAtMonthEndCE = await filterActiveMemberIdsAt(teamMembers.map(m => m.id), monthEndCE);
          const signedInMonthCE = await getSignedMemberIdsInPeriod([team.id], startDate, endDate);
          const teamMembersFiltered = filterMembersForMonth(teamMembers, activeAtMonthEndCE, signedInMonthCE);

          // ===== SHEET 1: TBM 활동일지 =====
          // Excel 시트 이름에서 금지 문자 제거: * ? : \ / [ ]
          const sanitizedName1 = team.name.replace(/[*?:\\/\[\]]/g, '-');
          const sheetName1 = `${sanitizedName1}_TBM활동일지`.substring(0, 31); // Excel 시트 이름 최대 31자
          const sheet1 = workbook.addWorksheet(sheetName1);

          // 컬럼 너비 설정
          sheet1.getColumn(1).width = 15;
          sheet1.getColumn(2).width = 59;
          for (let i = 3; i <= 33; i++) {
            sheet1.getColumn(i).width = 4;
          }

          // 제목 행
          sheet1.mergeCells('A1:P4');
          sheet1.getCell('A1').value = `${year}년 ${month}월 TBM 실시 및 안전점검 활동 일지`;
          sheet1.getCell('A1').font = titleFont;
          sheet1.getCell('A1').alignment = centerAlignment;

          sheet1.mergeCells('Q1:S4');
          sheet1.getCell('Q1').value = '결재란';
          sheet1.getCell('Q1').font = boldFont;
          sheet1.getCell('Q1').alignment = centerAlignment;

          sheet1.mergeCells('T1:Z2');
          sheet1.getCell('T1').value = '관리감독자';
          sheet1.getCell('T1').font = boldFont;
          sheet1.getCell('T1').alignment = centerAlignment;

          sheet1.mergeCells('AA1:AG2');
          sheet1.getCell('AA1').value = '승인/확인';
          sheet1.getCell('AA1').font = boldFont;
          sheet1.getCell('AA1').alignment = centerAlignment;

          sheet1.mergeCells('T3:Z4');
          sheet1.mergeCells('AA3:AG4');

          // 관리감독자(T3): 서명 이미지만 (이름 없음)
          const requesterSignature = monthlyApproval?.approvalRequest?.requesterSignature;

          if (requesterSignature) {
            try {
              const base64Data = requesterSignature.includes('base64,')
                ? requesterSignature.split('base64,')[1]
                : requesterSignature;

              const imageId = workbook.addImage({
                base64: base64Data,
                extension: 'png'
              });

              sheet1.addImage(imageId, {
                tl: { col: 19, row: 2 }, // T3
                ext: { width: 150, height: 50 }
              });
              console.log(`  ✅ 관리감독자(팀장) 서명 이미지 추가됨`);
            } catch (err) {
              console.error(`  ⚠️  관리감독자 서명 이미지 삽입 실패:`, err);
            }
          }

          // 승인/확인(AA3): 서명 이미지만 (이름 없음)
          const executiveSignature = monthlyApproval?.approvalRequest?.executiveSignature;

          if (executiveSignature) {
            try {
              const base64Data = executiveSignature.includes('base64,')
                ? executiveSignature.split('base64,')[1]
                : executiveSignature;

              const imageId = workbook.addImage({
                base64: base64Data,
                extension: 'png'
              });

              sheet1.addImage(imageId, {
                tl: { col: 26, row: 2 }, // AA3
                ext: { width: 150, height: 50 }
              });
              console.log(`  ✅ 승인/확인(임원) 서명 이미지 추가됨`);
            } catch (err) {
              console.error(`  ⚠️  승인/확인 서명 이미지 삽입 실패:`, err);
            }
          }

          // 헤더 행
          sheet1.getRow(5).height = 21;
          sheet1.mergeCells('A5:B5');
          sheet1.getCell('A5').value = '부서명';
          sheet1.getCell('A5').font = boldFont;
          sheet1.getCell('A5').alignment = centerAlignment;

          sheet1.mergeCells('C5:AG5');
          sheet1.getCell('C5').value = team.name;
          sheet1.getCell('C5').font = font;
          sheet1.getCell('C5').alignment = centerAlignment;

          sheet1.getRow(6).height = 21;
          sheet1.getCell('A6').value = '카테고리';
          sheet1.getCell('A6').font = boldFont;
          sheet1.getCell('A6').alignment = centerAlignment;

          sheet1.getCell('B6').value = '점검항목';
          sheet1.getCell('B6').font = boldFont;
          sheet1.getCell('B6').alignment = centerAlignment;

          sheet1.mergeCells('C6:AG6');
          sheet1.getCell('C6').value = '날짜';
          sheet1.getCell('C6').font = boldFont;
          sheet1.getCell('C6').alignment = centerAlignment;

          // 날짜 헤더
          const dateColMap: Record<string, number> = {};
          let colIndex = 3; // C열부터 시작
          for (let day = 1; day <= lastDayOfMonth; day++) {
            const col = colIndex++;
            if (col <= 33) { // AG열까지
              sheet1.getCell(7, col).value = day;
              sheet1.getCell(7, col).font = boldFont;
              sheet1.getCell(7, col).alignment = centerAlignment;
              dateColMap[day.toString()] = col;
            }
          }

          // 체크리스트 항목별 데이터 매핑
          const detailsMap = new Map<string, string>();
          const remarksMap = new Map<string, { prediction: string; action: string }>();

          dailyReports.forEach(report => {
            const day = new Date(report.reportDate).getDate();
            report.reportDetails.forEach(detail => {
              if (detail.itemId) {
                const key = `${detail.itemId}-${day}`;
                detailsMap.set(key, detail.checkState || '');
                if (detail.actionDescription || detail.actionTaken) {
                  remarksMap.set(key, {
                    prediction: detail.actionDescription || '',
                    action: detail.actionTaken || '',
                  });
                }
              }
            });
          });

          // 날짜를 한국식 YYYY-MM-DD로 포맷
          const formatKoreanDate = (date: Date | string) => {
            const d = new Date(date);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          };

          // 체크리스트 항목 출력
          let currentRow1 = 8;
          const remarksData: any[] = [];

          if (checklistTemplate.templateItems.length > 0) {
            // 카테고리별로 그룹화
            const groupedItems = checklistTemplate.templateItems.reduce((acc, item) => {
              if (!acc[item.category]) {
                acc[item.category] = [];
              }
              acc[item.category].push(item);
              return acc;
            }, {} as Record<string, any[]>);

            // 각 카테고리별로 출력
            Object.entries(groupedItems).forEach(([category, items]) => {
              const categoryStartRow = currentRow1;

              items.forEach(item => {
                sheet1.getCell(currentRow1, 2).value = item.description;
                sheet1.getCell(currentRow1, 2).font = font;
                sheet1.getCell(currentRow1, 2).alignment = { vertical: 'middle' as const, horizontal: 'left' as const };

                // 각 날짜별 상태 표시
                for (let day = 1; day <= lastDayOfMonth; day++) {
                  const col = dateColMap[day.toString()];
                  if (col) {
                    const key = `${item.id}-${day}`;
                    if (detailsMap.has(key)) {
                      const status = detailsMap.get(key);
                      sheet1.getCell(currentRow1, col).value = status;
                      sheet1.getCell(currentRow1, col).font = font;
                      sheet1.getCell(currentRow1, col).alignment = centerAlignment;

                      // X 또는 △인 경우 문제점 기록
                      if (status === 'X' || status === '△') {
                        const reportForDay = dailyReports.find(
                          r => new Date(r.reportDate).getDate() === day
                        );
                        if (reportForDay) {
                          const note = remarksMap.get(key);
                          remarksData.push({
                            date: formatKoreanDate(reportForDay.reportDate),
                            problem: item.description,
                            prediction: note?.prediction || '',
                            action: note?.action || '',
                          });
                        }
                      }
                    }
                  }
                }

                currentRow1++;
              });

              // 카테고리 셀 병합
              sheet1.mergeCells(`A${categoryStartRow}:A${currentRow1 - 1}`);
              sheet1.getCell(categoryStartRow, 1).value = category;
              sheet1.getCell(categoryStartRow, 1).font = boldFont;
              sheet1.getCell(categoryStartRow, 1).alignment = centerAlignment;
            });
          }

          // 참고사항 내용 (하나의 셀에 전체 내용)
          const referenceNotesText = `1. TBM 절차
   • 도입-점검-지시-위험성예지훈련-지적확인
   • 음주 상태 확인 후 고소작업 및 위험작업 배치 제한
     (라인,직별 일직선 걷기 후 추가 검사가 필요한 경우 안전팀 음주측정기 활용)
2. 아침 조회를 시작으로 TBM 진행
3. 점검은 점검항목 순서에 따라 작업전에 할 것
4. X, △의 경우는 해당 팀장에게 필히 연락하고 조치 내용을 기록할 것.
5. 점검자는 매일 점검항목에 따라 점검을 하여 기입하고, 점검실시 상황을 확인하여 확인란에 서명할 것.
6. TBM 위험성 평가 실시중 기간이 필요한 사항은 잠재위험발굴대장에 추가하여 관리 할 것.`;

          // 하단 문제점 테이블
          const footerStartRow = currentRow1;
          const totalFooterRows = Math.max(remarksData.length, 10); // 최소 10행

          // 헤더 행
          sheet1.getRow(footerStartRow).height = 21;
          sheet1.mergeCells(`A${footerStartRow}:B${footerStartRow}`);
          sheet1.getCell(footerStartRow, 1).value = '참고사항';
          sheet1.getCell(footerStartRow, 1).font = boldFont;
          sheet1.getCell(footerStartRow, 1).alignment = centerAlignment;

          sheet1.mergeCells(`C${footerStartRow}:F${footerStartRow}`);
          sheet1.getCell(footerStartRow, 3).value = '날짜';
          sheet1.getCell(footerStartRow, 3).font = boldFont;
          sheet1.getCell(footerStartRow, 3).alignment = centerAlignment;

          sheet1.mergeCells(`G${footerStartRow}:N${footerStartRow}`);
          sheet1.getCell(footerStartRow, 7).value = '문제점';
          sheet1.getCell(footerStartRow, 7).font = boldFont;
          sheet1.getCell(footerStartRow, 7).alignment = centerAlignment;

          sheet1.mergeCells(`O${footerStartRow}:V${footerStartRow}`);
          sheet1.getCell(footerStartRow, 15).value = '위험예측 사항';
          sheet1.getCell(footerStartRow, 15).font = boldFont;
          sheet1.getCell(footerStartRow, 15).alignment = centerAlignment;

          sheet1.mergeCells(`W${footerStartRow}:AC${footerStartRow}`);
          sheet1.getCell(footerStartRow, 23).value = '조치사항';
          sheet1.getCell(footerStartRow, 23).font = boldFont;
          sheet1.getCell(footerStartRow, 23).alignment = centerAlignment;

          sheet1.mergeCells(`AD${footerStartRow}:AG${footerStartRow}`);
          sheet1.getCell(footerStartRow, 30).value = '확인';
          sheet1.getCell(footerStartRow, 30).font = boldFont;
          sheet1.getCell(footerStartRow, 30).alignment = centerAlignment;

          // 참고사항 열 전체 병합 (A-B, 모든 데이터 행)
          const footerEndRow = footerStartRow + totalFooterRows;
          sheet1.mergeCells(`A${footerStartRow + 1}:B${footerEndRow}`);
          sheet1.getCell(footerStartRow + 1, 1).value = referenceNotesText;
          sheet1.getCell(footerStartRow + 1, 1).font = { size: 9 };
          sheet1.getCell(footerStartRow + 1, 1).alignment = { vertical: 'top' as const, horizontal: 'left' as const, wrapText: true };

          let footerCurrentRow = footerStartRow + 1;
          for (let i = 0; i < totalFooterRows; i++) {
            sheet1.getRow(footerCurrentRow).height = 21;

            // 날짜 열 (C-F)
            sheet1.mergeCells(`C${footerCurrentRow}:F${footerCurrentRow}`);
            if (i < remarksData.length) {
              sheet1.getCell(footerCurrentRow, 3).value = remarksData[i].date;
              sheet1.getCell(footerCurrentRow, 3).font = font;
              sheet1.getCell(footerCurrentRow, 3).alignment = centerAlignment;
            }

            // 문제점 열 (G-N)
            sheet1.mergeCells(`G${footerCurrentRow}:N${footerCurrentRow}`);
            if (i < remarksData.length) {
              sheet1.getCell(footerCurrentRow, 7).value = remarksData[i].problem;
              sheet1.getCell(footerCurrentRow, 7).font = font;
              sheet1.getCell(footerCurrentRow, 7).alignment = centerAlignment;
            }

            // 위험예측 사항 열 (O-V)
            sheet1.mergeCells(`O${footerCurrentRow}:V${footerCurrentRow}`);
            if (i < remarksData.length) {
              sheet1.getCell(footerCurrentRow, 15).value = remarksData[i].prediction;
              sheet1.getCell(footerCurrentRow, 15).font = font;
              sheet1.getCell(footerCurrentRow, 15).alignment = { vertical: 'middle' as const, horizontal: 'left' as const };
            }

            // 조치사항 열 (W-AC)
            sheet1.mergeCells(`W${footerCurrentRow}:AC${footerCurrentRow}`);
            if (i < remarksData.length) {
              sheet1.getCell(footerCurrentRow, 23).value = remarksData[i].action;
              sheet1.getCell(footerCurrentRow, 23).font = font;
              sheet1.getCell(footerCurrentRow, 23).alignment = { vertical: 'middle' as const, horizontal: 'left' as const };
            }

            // 확인 열 (AD-AG)
            sheet1.mergeCells(`AD${footerCurrentRow}:AG${footerCurrentRow}`);

            footerCurrentRow++;
          }

          // 모든 셀에 테두리 적용
          for (let r = 1; r < footerCurrentRow; r++) {
            for (let c = 1; c <= 33; c++) {
              sheet1.getCell(r, c).border = border;
              if (!sheet1.getCell(r, c).alignment) {
                sheet1.getCell(r, c).alignment = centerAlignment;
              }
              if (!sheet1.getCell(r, c).font) {
                sheet1.getCell(r, c).font = font;
              }
            }
          }

          // 서명 시트는 더 이상 생성하지 않음 (임원 서명만 첫 시트에 포함)
          console.log(`  ✅ 팀 ${team.name} 완료`);
        } catch (error) {
          console.error(`  ❌ 팀 ${team.name} 처리 실패:`, error);
          // 한 팀 실패해도 계속 진행
          continue;
        }
      }

      console.log('\n📦 엑셀 파일 생성 중...');

      // Finalize and send
      const filename = `${site}_종합보고서_${year}_${month}.xlsx`;
      const encodedFilename = encodeURIComponent(filename);

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedFilename}`);
      await workbook.xlsx.write(res);
      res.end();

      console.log('✅ 종합 엑셀 생성 완료');
    } catch (error) {
      console.error('❌ 종합 엑셀 생성 실패:', error);
      res.status(500).json({ message: "Failed to generate comprehensive Excel report" });
    }
  });

  // 사진 유무 확인 API (다운로드 전 체크용)
  app.get("/api/tbm/check-photos", requireAuth, async (req, res) => {
    try {
      const { site, year, month, date } = req.query;
      if (!site || !year || !month || !date) {
        return res.status(400).json({ message: "site, year, month, date 필수" });
      }

      const yearNum = parseInt(year as string);
      const monthNum = parseInt(month as string);
      const dateNum = parseInt(date as string);

      const allTeams = await prisma.team.findMany({
        where: { site: site as string },
        select: { id: true, name: true }
      });

      const teams = filterTeamsForReport(site as string, allTeams);
      const photoEntries = buildPhotoEntries(site as string, teams.map(t => t.name));

      const selectedDate = new Date(yearNum, monthNum - 1, dateNum, 0, 0, 0);
      const selectedDateEnd = new Date(yearNum, monthNum - 1, dateNum, 23, 59, 59, 999);

      const reports = await prisma.dailyReport.findMany({
        where: {
          teamId: { in: teams.map(t => t.id) },
          reportDate: { gte: selectedDate, lte: selectedDateEnd }
        },
        select: { id: true, teamId: true, remarks: true, team: { select: { id: true, name: true } } }
      });

      const results = photoEntries.map(entry => {
        const matchingReports = reports.filter(r => {
          const tName = r.team?.name || teams.find(t => t.id === r.teamId)?.name || '';
          return tName.includes(entry.primaryTeamPattern);
        });
        // 여러 팀 매칭 시 첫 번째 사용 (주간 시간은 별도 조회 필요하므로 여기선 간략화)
        const report = matchingReports[0];

        let hasPhoto = false;
        if (report?.remarks) {
          try {
            const remarksData = JSON.parse(report.remarks);
            hasPhoto = !!(remarksData.images && Array.isArray(remarksData.images) && remarksData.images.length > 0);
          } catch { /* not JSON */ }
        }

        const primaryTeam = teams.find(t => t.name.includes(entry.primaryTeamPattern));
        return {
          teamId: primaryTeam?.id || null,
          teamName: primaryTeam?.name || entry.primaryTeamPattern,
          label: entry.label,
          hasPhoto,
        };
      });

      res.json({ entries: results });
    } catch (error) {
      console.error("Failed to check photos:", error);
      res.status(500).json({ message: "사진 확인 실패" });
    }
  });

  // 안전교육 엑셀 생성 API (갑지 + 팀별 사진 + 서명)
  app.get("/api/tbm/safety-education-excel", requireAuth, excelMemoryGuard, async (req, res) => {
    try {
      const { site, year, month, date, manager, approver, managerSignature, approverSignature, teamDates, educationApprovalId, maleCount: maleCountParam, femaleCount: femaleCountParam, maleExclude: maleExcludeParam, femaleExclude: femaleExcludeParam, nonCompletionNote: noteParam } = req.query;

      // 파라미터 검증
      if (!site || !year || !month || !date) {
        return res.status(400).json({ message: "site, year, month, and date are required." });
      }

      // 팀별 날짜 맵 파싱 (선택사항)
      let teamDateMap: Record<number, number> = {};
      if (teamDates) {
        try {
          teamDateMap = JSON.parse(teamDates as string);
          console.log(`🗓️ 팀별 날짜 설정:`, teamDateMap);
        } catch (e) {
          console.error('teamDates 파싱 실패:', e);
        }
      }

      if (site !== '아산' && site !== '화성') {
        return res.status(400).json({ message: "site must be either '아산' or '화성'." });
      }

      const yearNum = parseInt(year as string);
      const monthNum = parseInt(month as string);
      const dateNum = parseInt(date as string);

      if (isNaN(yearNum) || isNaN(monthNum) || isNaN(dateNum)) {
        return res.status(400).json({ message: "year, month, and date must be valid numbers." });
      }

      if (yearNum < 2000 || yearNum > 2100) {
        return res.status(400).json({ message: "year must be between 2000 and 2100." });
      }

      if (monthNum < 1 || monthNum > 12) {
        return res.status(400).json({ message: "month must be between 1 and 12." });
      }

      if (dateNum < 1 || dateNum > 31) {
        return res.status(400).json({ message: "date must be between 1 and 31." });
      }

      console.log(`\n🎓 안전교육 엑셀 생성 시작: ${site} ${year}년 ${month}월 ${date}일`);

      // 날짜 범위 설정
      const selectedDate = new Date(yearNum, monthNum - 1, dateNum, 0, 0, 0);
      const selectedDateEnd = new Date(yearNum, monthNum - 1, dateNum, 23, 59, 59, 999);
      const monthStart = new Date(yearNum, monthNum - 1, 1);
      const monthEnd = new Date(yearNum, monthNum, 0, 23, 59, 59, 999);

      // 사이트별 모든 팀 조회 후 보고서 대상 팀만 필터링
      const allTeams = await prisma.team.findMany({
        where: { site: site as string },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }]
      });

      const teams = filterTeamsForReport(site as string, allTeams);

      if (teams.length === 0) {
        return res.status(404).json({ message: `${site} 사이트에 팀이 없습니다.` });
      }

      console.log(`📋 팀 총 ${allTeams.length}개 중 보고서 대상 ${teams.length}개 팀`);

      // 팀별 날짜 맵이 있으면 팀별로 다른 날짜의 보고서를 조회
      // 없으면 기존처럼 선택한 단일 날짜 사용
      const hasTeamDates = Object.keys(teamDateMap).length > 0;

      let reports: any[] = [];

      if (hasTeamDates) {
        // 팀별로 다른 날짜 사용
        console.log(`🗓️ 팀별 날짜 모드로 TBM 보고서 조회...`);
        for (const team of teams) {
          const teamDay = teamDateMap[team.id] || dateNum;
          const teamDateStart = new Date(yearNum, monthNum - 1, teamDay, 0, 0, 0);
          const teamDateEnd = new Date(yearNum, monthNum - 1, teamDay, 23, 59, 59, 999);

          const teamReport = await prisma.dailyReport.findFirst({
            where: {
              teamId: team.id,
              reportDate: { gte: teamDateStart, lte: teamDateEnd }
            },
            include: {
              team: true,
              reportDetails: {
                include: {
                  attachments: {
                    where: { type: 'image' },
                    orderBy: { createdAt: 'asc' }
                  }
                }
              },
              reportSignatures: {
                include: { user: { select: SAFE_USER_SELECT }, member: true }
              }
            }
          });

          if (teamReport) {
            reports.push(teamReport);
            console.log(`  📅 ${team.name}: ${teamDay}일 보고서 발견`);
          } else {
            console.log(`  📅 ${team.name}: ${teamDay}일 보고서 없음`);
          }
        }
      } else {
        // 기존 방식: 선택한 단일 날짜의 모든 팀 보고서 조회
        reports = await prisma.dailyReport.findMany({
          where: {
            teamId: { in: teams.map(t => t.id) },
            reportDate: { gte: selectedDate, lte: selectedDateEnd }
          },
          include: {
            team: true,
            reportDetails: {
              include: {
                attachments: {
                  where: { type: 'image' },
                  orderBy: { createdAt: 'asc' }
                }
              }
            },
            reportSignatures: {
              include: { user: { select: SAFE_USER_SELECT }, member: true }
            }
          }
        });
      }

      console.log(`📸 TBM 보고서: ${reports.length}개 (팀별 날짜: ${hasTeamDates ? '활성화' : '비활성화'})`);

      // 교육 인원 파라미터 — null vs value 명시적 구분 (사용자가 0을 입력한 경우도 인정)
      const parseNullableInt = (v: any): number | null => {
        if (v === undefined || v === null || v === '') return null;
        const n = parseInt(v as string);
        return isNaN(n) ? null : n;
      };

      let eduMaleCount: number | null = parseNullableInt(maleCountParam);
      let eduFemaleCount: number | null = parseNullableInt(femaleCountParam);
      let eduMaleExclude = parseNullableInt(maleExcludeParam) ?? 0;
      let eduFemaleExclude = parseNullableInt(femaleExcludeParam) ?? 0;
      let eduNonCompletionNote = (noteParam as string) || '';

      // EducationApproval에서 값 로드 (URL 파라미터가 명시되지 않은 경우만)
      if (educationApprovalId && eduMaleCount === null && eduFemaleCount === null) {
        const approval = await prisma.educationApproval.findUnique({
          where: { id: educationApprovalId as string }
        });
        if (approval) {
          // DB 값도 null 그대로 보존 → 자동/수동 모드 정확히 복원
          eduMaleCount = approval.maleCount;
          eduFemaleCount = approval.femaleCount;
          eduMaleExclude = approval.maleExclude ?? 0;
          eduFemaleExclude = approval.femaleExclude ?? 0;
          eduNonCompletionNote = approval.nonCompletionNote || '';
        }
      }

      // 전체 활성 팀원 수 집계 (교육 대상자수) — 선택한 date 시점 기준으로 필터
      // date가 없으면 월말 사용
      const eduDayNum = date ? parseInt(date as string) : new Date(yearNum, monthNum, 0).getDate();
      const eduReferenceDate = new Date(yearNum, monthNum - 1, eduDayNum, 23, 59, 59, 999);
      const allTeamMembersForCount = await prisma.teamMember.findMany({
        where: { teamId: { in: teams.map(t => t.id) } },
        select: { id: true },
      });
      const activeMemberIdsForCount = await filterActiveMemberIdsAt(
        allTeamMembersForCount.map(m => m.id),
        eduReferenceDate,
      );
      const totalMembers = activeMemberIdsForCount.size;

      // 선택 일자에 서명한 팀원 수 집계 (교육 실시자수)
      const signedMembers = reports.reduce((sum, r) => sum + r.reportSignatures.length, 0);

      // 수동 모드: maleCount/femaleCount 중 하나라도 명시적 입력(0 포함)이 있으면 수동
      // 자동 모드: 둘 다 null이면 totalMembers를 useMaleCount로, useFemaleCount=0
      const isManualMode = eduMaleCount !== null || eduFemaleCount !== null;
      const useMaleCount = isManualMode ? (eduMaleCount ?? 0) : totalMembers;
      const useFemaleCount = isManualMode ? (eduFemaleCount ?? 0) : 0;
      const useTotalMembers = isManualMode ? (useMaleCount + useFemaleCount) : totalMembers;

      // 실시자 = 대상자 - 제외자
      const maleAttended = useMaleCount - eduMaleExclude;
      const femaleAttended = useFemaleCount - eduFemaleExclude;
      const totalExclude = eduMaleExclude + eduFemaleExclude;

      console.log(`👥 교육 대상자: ${useTotalMembers}명(남${useMaleCount}/여${useFemaleCount}), 제외: 남${eduMaleExclude}/여${eduFemaleExclude}`);

      // ExcelJS 워크북 생성
      const workbook = new ExcelJS.Workbook();
      const font = { name: '맑은 고딕', size: 11 };
      const boldFont = { ...font, bold: true };
      const titleFont = { name: '맑은 고딕', size: 20, bold: true };
      const border = {
        top: { style: 'thin' as const },
        left: { style: 'thin' as const },
        bottom: { style: 'thin' as const },
        right: { style: 'thin' as const }
      };
      const centerAlignment = {
        vertical: 'middle' as const,
        horizontal: 'center' as const,
        wrapText: true
      };

      // 담당자/승인자 및 서명 데이터 파싱
      let managerName = manager ? decodeURIComponent(manager as string) : '';
      let approverName = approver ? decodeURIComponent(approver as string) : '';

      let managerSigBuffer: Buffer | null = null;
      let approverSigBuffer: Buffer | null = null;

      // educationApprovalId가 있으면 DB에서 서명 조회 (결재 완료된 경우)
      if (educationApprovalId) {
        try {
          const eduApproval = await prisma.educationApproval.findUnique({
            where: { id: educationApprovalId as string },
            include: {
              requester: { select: { name: true, username: true } },
              approver: { select: { name: true, username: true } }
            }
          });
          if (eduApproval && eduApproval.status === 'APPROVED') {
            managerName = eduApproval.requester.name || eduApproval.requester.username;
            approverName = eduApproval.approver.name || eduApproval.approver.username;
            if (eduApproval.requesterSignature) {
              try {
                const base64Data = eduApproval.requesterSignature.replace(/^data:image\/\w+;base64,/, '');
                managerSigBuffer = Buffer.from(base64Data, 'base64');
              } catch (e) {
                console.error('DB 담당 서명 파싱 실패:', e);
              }
            }
            if (eduApproval.executiveSignature) {
              try {
                const base64Data = eduApproval.executiveSignature.replace(/^data:image\/\w+;base64,/, '');
                approverSigBuffer = Buffer.from(base64Data, 'base64');
              } catch (e) {
                console.error('DB 승인 서명 파싱 실패:', e);
              }
            }
            console.log(`📋 결재 승인 서명 DB에서 로드: 담당=${managerName}, 승인=${approverName}`);
          }
        } catch (e) {
          console.error('교육 결재 조회 실패:', e);
        }
      }

      // DB에서 로드되지 않은 경우 query param 방식 사용
      if (!managerSigBuffer && managerSignature) {
        try {
          const base64Data = (managerSignature as string).replace(/^data:image\/\w+;base64,/, '');
          managerSigBuffer = Buffer.from(base64Data, 'base64');
        } catch (e) {
          console.error('담당 서명 데이터 파싱 실패:', e);
        }
      }

      if (!approverSigBuffer && approverSignature) {
        try {
          const base64Data = (approverSignature as string).replace(/^data:image\/\w+;base64,/, '');
          approverSigBuffer = Buffer.from(base64Data, 'base64');
        } catch (e) {
          console.error('승인 서명 데이터 파싱 실패:', e);
        }
      }

      // ===== 시트 1: 갑지 (안전보건 교육일지) =====
      console.log('\n📄 시트 1: 갑지 생성...');
      const coverSheet = workbook.addWorksheet('안전보건_교육일지');

      // 열 너비 설정 (A-I 9개 열)
      for (let i = 1; i <= 9; i++) {
        coverSheet.getColumn(i).width = 10.625;
      }

      let currentRow = 1;

      // 제목 및 결재란 (1~4행)
      // 제목: A1:F4
      coverSheet.mergeCells('A1:F4');
      coverSheet.getCell('A1').value = '안전보건 교육일지';
      coverSheet.getCell('A1').font = titleFont;
      coverSheet.getCell('A1').alignment = centerAlignment;
      coverSheet.getCell('A1').border = border;

      // 결재란: G1:G4 (결재 텍스트)
      coverSheet.mergeCells('G1:G4');
      coverSheet.getCell('G1').value = '결\n재';
      coverSheet.getCell('G1').font = boldFont;
      coverSheet.getCell('G1').alignment = centerAlignment;
      coverSheet.getCell('G1').border = border;

      // 담당 헤더: H1:H2
      coverSheet.mergeCells('H1:H2');
      coverSheet.getCell('H1').value = '담당';
      coverSheet.getCell('H1').font = boldFont;
      coverSheet.getCell('H1').alignment = centerAlignment;
      coverSheet.getCell('H1').border = border;

      // 승인 헤더: I1:I2
      coverSheet.mergeCells('I1:I2');
      coverSheet.getCell('I1').value = '승인';
      coverSheet.getCell('I1').font = boldFont;
      coverSheet.getCell('I1').alignment = centerAlignment;
      coverSheet.getCell('I1').border = border;

      // 담당 서명공간: H3:H4
      coverSheet.mergeCells('H3:H4');
      coverSheet.getCell('H3').value = '';
      coverSheet.getCell('H3').border = border;
      coverSheet.getRow(3).height = 30;
      coverSheet.getRow(4).height = 30;

      // 담당 서명 이미지 삽입 (있는 경우)
      if (managerSigBuffer) {
        try {
          const managerSigImageId = workbook.addImage({
            buffer: managerSigBuffer,
            extension: 'png'
          });
          coverSheet.addImage(managerSigImageId, {
            tl: { col: 7, row: 1.5 }, // H3 위치 (0.5칸 위로 조정)
            ext: { width: 60, height: 40 }
          });
          console.log('  📝 담당 서명 삽입 완료');
        } catch (e) {
          console.error('담당 서명 이미지 삽입 실패:', e);
        }
      }

      // 승인 서명공간: I3:I4
      coverSheet.mergeCells('I3:I4');
      coverSheet.getCell('I3').value = '';
      coverSheet.getCell('I3').border = border;

      // 승인 서명 이미지 삽입 (있는 경우)
      if (approverSigBuffer) {
        try {
          const approverSigImageId = workbook.addImage({
            buffer: approverSigBuffer,
            extension: 'png'
          });
          coverSheet.addImage(approverSigImageId, {
            tl: { col: 8, row: 1.5 }, // I3 위치 (0.5칸 위로 조정)
            ext: { width: 60, height: 40 }
          });
          console.log('  📝 승인 서명 삽입 완료');
        } catch (e) {
          console.error('승인 서명 이미지 삽입 실패:', e);
        }
      }

      currentRow = 5;

      // 교육의 구분 (행 5-7)
      coverSheet.mergeCells(`A${currentRow}:A${currentRow + 2}`);
      coverSheet.getCell(`A${currentRow}`).value = '교육의\n구  분';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      coverSheet.mergeCells(`B${currentRow}:I${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '1. 신규채용시 교육(8시간이상)    2. 작업내용 변경시 교육(2시간 이상)';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      coverSheet.getCell(`B${currentRow}`).border = border;

      currentRow++;
      coverSheet.mergeCells(`B${currentRow}:I${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '3. 특별안전보건교 교육(16시간)    4. 정기안전교육(월2시간 이상)';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      coverSheet.getCell(`B${currentRow}`).border = border;

      currentRow++;
      coverSheet.mergeCells(`B${currentRow}:I${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '5. 관리감독자 교육(16시간/분기)    6. 기 타 (                ) 교육';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      coverSheet.getCell(`B${currentRow}`).border = border;

      currentRow++;

      // 교육시간 (행 8)
      coverSheet.getCell(`A${currentRow}`).value = '교육시간';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      coverSheet.mergeCells(`B${currentRow}:I${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = `[${monthNum}/1~${monthNum}/${new Date(yearNum, monthNum, 0).getDate()}]아침 30분 TBM현장교육`;
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = { vertical: 'middle', horizontal: 'left' };
      coverSheet.getCell(`B${currentRow}`).border = border;

      currentRow++;

      // 교육인원 (행 9-12)
      coverSheet.mergeCells(`A${currentRow}:A${currentRow + 3}`);
      coverSheet.getCell(`A${currentRow}`).value = '교육인원';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      // 교육인원 테이블 헤더 (행 9)
      coverSheet.mergeCells(`B${currentRow}:C${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '구분';
      coverSheet.getCell(`B${currentRow}`).font = boldFont;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      coverSheet.getCell(`D${currentRow}`).value = '계';
      coverSheet.getCell(`D${currentRow}`).font = boldFont;
      coverSheet.getCell(`D${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`D${currentRow}`).border = border;

      coverSheet.getCell(`E${currentRow}`).value = '남';
      coverSheet.getCell(`E${currentRow}`).font = boldFont;
      coverSheet.getCell(`E${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`E${currentRow}`).border = border;

      coverSheet.getCell(`F${currentRow}`).value = '여';
      coverSheet.getCell(`F${currentRow}`).font = boldFont;
      coverSheet.getCell(`F${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`F${currentRow}`).border = border;

      coverSheet.mergeCells(`G${currentRow}:I${currentRow}`);
      coverSheet.getCell(`G${currentRow}`).value = '교육 및 실시사유';
      coverSheet.getCell(`G${currentRow}`).font = boldFont;
      coverSheet.getCell(`G${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`G${currentRow}`).border = border;

      currentRow++;

      // 교육 대상자수 (행 10)
      coverSheet.mergeCells(`B${currentRow}:C${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '교육 대상자수';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      // D: 계, E: 남, F: 여
      coverSheet.getCell(`D${currentRow}`).value = useTotalMembers;
      coverSheet.getCell(`D${currentRow}`).font = font;
      coverSheet.getCell(`D${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`D${currentRow}`).border = border;

      coverSheet.getCell(`E${currentRow}`).value = useMaleCount;
      coverSheet.getCell(`E${currentRow}`).font = font;
      coverSheet.getCell(`E${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`E${currentRow}`).border = border;

      coverSheet.getCell(`F${currentRow}`).value = useFemaleCount;
      coverSheet.getCell(`F${currentRow}`).font = font;
      coverSheet.getCell(`F${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`F${currentRow}`).border = border;

      coverSheet.mergeCells(`G${currentRow}:I${currentRow}`);
      coverSheet.getCell(`G${currentRow}`).value = '-';
      coverSheet.getCell(`G${currentRow}`).font = font;
      coverSheet.getCell(`G${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`G${currentRow}`).border = border;

      currentRow++;

      // 교육 실시자수 (행 11)
      coverSheet.mergeCells(`B${currentRow}:C${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '교육 실시자수';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      coverSheet.getCell(`D${currentRow}`).value = maleAttended + femaleAttended;
      coverSheet.getCell(`D${currentRow}`).font = font;
      coverSheet.getCell(`D${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`D${currentRow}`).border = border;

      coverSheet.getCell(`E${currentRow}`).value = maleAttended;
      coverSheet.getCell(`E${currentRow}`).font = font;
      coverSheet.getCell(`E${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`E${currentRow}`).border = border;

      coverSheet.getCell(`F${currentRow}`).value = femaleAttended;
      coverSheet.getCell(`F${currentRow}`).font = font;
      coverSheet.getCell(`F${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`F${currentRow}`).border = border;

      coverSheet.mergeCells(`G${currentRow}:I${currentRow}`);
      coverSheet.getCell(`G${currentRow}`).value = '-';
      coverSheet.getCell(`G${currentRow}`).font = font;
      coverSheet.getCell(`G${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`G${currentRow}`).border = border;

      currentRow++;

      // 교육 미 실시자수 (행 12)
      coverSheet.mergeCells(`B${currentRow}:C${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '교육 미 실시자수';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      coverSheet.getCell(`D${currentRow}`).value = totalExclude > 0 ? totalExclude : '-';
      coverSheet.getCell(`D${currentRow}`).font = font;
      coverSheet.getCell(`D${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`D${currentRow}`).border = border;

      coverSheet.getCell(`E${currentRow}`).value = eduMaleExclude > 0 ? eduMaleExclude : '-';
      coverSheet.getCell(`E${currentRow}`).font = font;
      coverSheet.getCell(`E${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`E${currentRow}`).border = border;

      coverSheet.getCell(`F${currentRow}`).value = eduFemaleExclude > 0 ? eduFemaleExclude : '-';
      coverSheet.getCell(`F${currentRow}`).font = font;
      coverSheet.getCell(`F${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`F${currentRow}`).border = border;

      coverSheet.mergeCells(`G${currentRow}:I${currentRow}`);
      coverSheet.getCell(`G${currentRow}`).value = eduNonCompletionNote || '';
      coverSheet.getCell(`G${currentRow}`).font = font;
      coverSheet.getCell(`G${currentRow}`).alignment = { ...centerAlignment, wrapText: true };
      coverSheet.getCell(`G${currentRow}`).border = border;

      currentRow++;

      // 교육과목 (행 13)
      coverSheet.getCell(`A${currentRow}`).value = '교육과목';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      coverSheet.mergeCells(`B${currentRow}:I${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = 'TBM 교육실시';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = { vertical: 'middle', horizontal: 'left' };
      coverSheet.getCell(`B${currentRow}`).border = border;

      currentRow++;

      // 교육 내용 (행 14-20)
      coverSheet.mergeCells(`A${currentRow}:A${currentRow + 6}`);
      coverSheet.getCell(`A${currentRow}`).value = '교 육\n\n내 용';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      const educationContents = [
        '- 건강상태확인 및 보호구 확인',
        '- 비상대피로/AED위치 확인',
        '- 위험예지훈련',
        '- 아차사고 공유',
        '- One Point 지적확인',
        '- Touch and Call',
        '- 사고사례 전파'
      ];

      for (const content of educationContents) {
        coverSheet.mergeCells(`B${currentRow}:I${currentRow}`);
        coverSheet.getCell(`B${currentRow}`).value = content;
        coverSheet.getCell(`B${currentRow}`).font = font;
        coverSheet.getCell(`B${currentRow}`).alignment = { vertical: 'middle', horizontal: 'left' };
        coverSheet.getCell(`B${currentRow}`).border = border;
        currentRow++;
      }

      // 교육실시자 및 장소 (행 21-22)
      coverSheet.mergeCells(`A${currentRow}:A${currentRow + 1}`);
      coverSheet.getCell(`A${currentRow}`).value = '교육실시자 및\n장소';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      coverSheet.mergeCells(`B${currentRow}:C${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '성명';
      coverSheet.getCell(`B${currentRow}`).font = boldFont;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      coverSheet.mergeCells(`D${currentRow}:E${currentRow}`);
      coverSheet.getCell(`D${currentRow}`).value = '직책';
      coverSheet.getCell(`D${currentRow}`).font = boldFont;
      coverSheet.getCell(`D${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`D${currentRow}`).border = border;

      coverSheet.mergeCells(`F${currentRow}:G${currentRow}`);
      coverSheet.getCell(`F${currentRow}`).value = '교육실시장소';
      coverSheet.getCell(`F${currentRow}`).font = boldFont;
      coverSheet.getCell(`F${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`F${currentRow}`).border = border;

      coverSheet.mergeCells(`H${currentRow}:I${currentRow}`);
      coverSheet.getCell(`H${currentRow}`).value = '비고';
      coverSheet.getCell(`H${currentRow}`).font = boldFont;
      coverSheet.getCell(`H${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`H${currentRow}`).border = border;

      currentRow++;

      coverSheet.mergeCells(`B${currentRow}:C${currentRow}`);
      coverSheet.getCell(`B${currentRow}`).value = '관리감독자';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      coverSheet.mergeCells(`D${currentRow}:E${currentRow}`);
      coverSheet.getCell(`D${currentRow}`).value = '-';
      coverSheet.getCell(`D${currentRow}`).font = font;
      coverSheet.getCell(`D${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`D${currentRow}`).border = border;

      coverSheet.mergeCells(`F${currentRow}:G${currentRow}`);
      coverSheet.getCell(`F${currentRow}`).value = '각 현장';
      coverSheet.getCell(`F${currentRow}`).font = font;
      coverSheet.getCell(`F${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`F${currentRow}`).border = border;

      coverSheet.mergeCells(`H${currentRow}:I${currentRow}`);
      coverSheet.getCell(`H${currentRow}`).value = '';
      coverSheet.getCell(`H${currentRow}`).border = border;

      currentRow++;

      // 특기 사항 (행 23-26)
      coverSheet.mergeCells(`A${currentRow}:A${currentRow + 3}`);
      coverSheet.getCell(`A${currentRow}`).value = '특 기\n사 항';
      coverSheet.getCell(`A${currentRow}`).font = boldFont;
      coverSheet.getCell(`A${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`A${currentRow}`).border = border;

      coverSheet.mergeCells(`B${currentRow}:I${currentRow + 3}`);
      coverSheet.getCell(`B${currentRow}`).value = '-';
      coverSheet.getCell(`B${currentRow}`).font = font;
      coverSheet.getCell(`B${currentRow}`).alignment = centerAlignment;
      coverSheet.getCell(`B${currentRow}`).border = border;

      console.log('  ✅ 갑지 생성 완료');

      // ===== 시트 2: 팀별 사진 (3열 레이아웃) =====
      console.log('\n📷 시트 2: 팀별 사진 생성...');
      const photoSheet = workbook.addWorksheet('팀별_TBM_사진');

      // 열 너비 설정 (사진 크기에 맞춤)
      for (let i = 1; i <= 30; i++) {
        photoSheet.getColumn(i).width = 4;
      }

      let photoRow = 1;

      // 사진 그룹핑 적용 (화성: BKT+MB+BR출하 / CR조립+CR출하+CR자재 공유)
      const photoEntries = buildPhotoEntries(site as string, teams.map(t => t.name));
      console.log(`  📷 사진 엔트리: ${photoEntries.length}개 (팀 ${teams.length}개에서 그룹핑 적용)`);

      // 엔트리를 3개씩 묶어서 처리
      for (let i = 0; i < photoEntries.length; i += 3) {
        const teamNameRow = photoRow;
        const teamPhotoRow = photoRow + 1;

        // 3개 엔트리 처리 (또는 남은 수만큼)
        for (let j = 0; j < 3 && i + j < photoEntries.length; j++) {
          const entry = photoEntries[i + j];

          // 열처리 그룹: 주간(6~18시) 작성 팀의 report를 우선 선택
          let report;
          const matchingReports = reports.filter(r => {
            const tName = r.team?.name || teams.find(t => t.id === r.teamId)?.name || '';
            return tName.includes(entry.primaryTeamPattern);
          });
          if (matchingReports.length > 1) {
            // 여러 팀 매칭 시 주간 시간대(6~18시) 작성 보고서 우선
            report = matchingReports.find(r => {
              const hour = new Date(r.createdAt).getHours();
              return hour >= 6 && hour < 18;
            }) || matchingReports[0];
          } else {
            report = matchingReports[0];
          }
          const colStart = j * 10 + 1; // 1, 11, 21
          const colEnd = colStart + 9;  // 10, 20, 30

          // 라벨 셀 (병합) — 그룹이면 "BKT조립 + MB조립 + BR출하", 개별이면 팀명
          photoSheet.mergeCells(teamNameRow, colStart, teamNameRow, colEnd);
          const teamNameCell = photoSheet.getCell(teamNameRow, colStart);
          teamNameCell.value = entry.label;
          teamNameCell.font = { ...boldFont, size: 14 };
          teamNameCell.alignment = centerAlignment;
          teamNameCell.border = border;
          photoSheet.getRow(teamNameRow).height = 30;

          // 사진 삽입 — 4:3 비율로 셀 영역 설정 (10열 × 14행 추가)
          const photoCell = photoSheet.getCell(teamPhotoRow, colStart);
          photoCell.border = border;
          photoSheet.mergeCells(teamPhotoRow, colStart, teamPhotoRow + 14, colEnd); // 사진 공간 (높이 15행)

          if (report) {
            // TBM 특이사항 사진에서 첫 번째 사진 찾기 (remarks JSON에서 images 배열)
            let tbmPhotoUrl: string | null = null;

            if (report.remarks) {
              try {
                const remarksData = JSON.parse(report.remarks);
                if (remarksData.images && Array.isArray(remarksData.images) && remarksData.images.length > 0) {
                  tbmPhotoUrl = remarksData.images[0];
                  console.log(`    📷 ${entry.label}: TBM 특이사항 사진 발견`);
                }
              } catch (e) {
                // remarks가 JSON이 아닌 경우 무시 (기존 텍스트 형식)
                console.log(`    ℹ️ ${entry.label}: remarks가 텍스트 형식`);
              }
            }

            if (tbmPhotoUrl) {
              try {
                let imageBuffer: Buffer | null = null;

                if (tbmPhotoUrl.startsWith('http') || tbmPhotoUrl.startsWith('/r2/')) {
                  // R2(비공개 포함)·외부 URL → 저장소에서 직접 읽기
                  console.log(`    📸 ${entry.label} TBM 사진 다운로드 (R2): ${tbmPhotoUrl}`);
                  imageBuffer = await readStoredFile(tbmPhotoUrl, uploadDir);
                  if (!imageBuffer) console.error(`    ❌ R2 다운로드 실패: ${tbmPhotoUrl}`);
                } else {
                  // 로컬 파일
                  const fullPath = validateFilePath(tbmPhotoUrl);
                  console.log(`    📸 ${entry.label} TBM 사진 로컬: ${fullPath}`);
                  imageBuffer = safeReadFile(tbmPhotoUrl);
                }

                if (!imageBuffer) {
                  photoCell.value = '사진 파일 없음';
                  photoCell.alignment = centerAlignment;
                  photoCell.font = { ...font, color: { argb: '808080' } };
                } else {
                  const ext = tbmPhotoUrl.split('.').pop()?.toLowerCase()?.split('?')[0] || 'jpg';
                  const validExt = ['jpg', 'jpeg', 'png', 'gif'].includes(ext) ? ext : 'jpeg';

                  const imageId = workbook.addImage({
                    buffer: imageBuffer,
                    extension: validExt as 'jpg' | 'jpeg' | 'png' | 'gif'
                  });

                  // br(bottom-right)로 셀 영역 우하단을 명시 → 사진이 셀 크기 안에 강제 fit
                  // ext 대신 br를 쓰면 이미지가 셀 영역 밖으로 안 넘어감 (왜곡되더라도 4:3 비율 셀에 맞춤)
                  photoSheet.addImage(imageId, {
                    tl: { col: colStart - 1, row: teamPhotoRow - 1 },
                    br: { col: colEnd, row: teamPhotoRow + 14 },
                  });
                  console.log(`    ✅ TBM 사진 삽입 성공`);
                }
              } catch (error) {
                console.error(`    ❌ TBM 사진 삽입 실패 (${entry.label}):`, error);
                photoCell.value = '사진 로드 실패';
                photoCell.alignment = centerAlignment;
                photoCell.font = font;
              }
            } else {
              // 특이사항 사진 없음
              photoCell.value = '특이사항 사진 없음';
              photoCell.alignment = centerAlignment;
              photoCell.font = { ...font, color: { argb: '808080' } };
            }
          } else {
            // 보고서 없음
            photoCell.value = '보고서 없음';
            photoCell.alignment = centerAlignment;
            photoCell.font = { ...font, color: { argb: '808080' } };
          }
        }

        // 다음 그룹으로 (라벨 1행 + 사진 15행 + 여백 1행 = 17행)
        photoRow += 17;
      }

      console.log(`  ✅ 팀별 사진 생성 완료 (${photoEntries.length}개 엔트리)`);

      // ===== 시트 3~: 각 팀 서명 시트 =====
      console.log('\n✍️  시트 3~: 서명 시트 생성...');

      const lastDayOfMonth = new Date(yearNum, monthNum, 0).getDate();

      // 열처리 팀 통합 처리: 열처리 1조/2조/3조를 하나의 "열처리" 시트로 합침
      const heatTreatmentTeams = teams.filter(t => t.name.includes('열처리'));
      const nonHeatTreatmentTeams = teams.filter(t => !t.name.includes('열처리'));
      const processedHeatTreatment = heatTreatmentTeams.length > 0;

      // 열처리 통합 + 나머지 팀 목록 구성
      interface SignatureSheetEntry {
        sheetLabel: string;
        teamIds: number[];
      }
      const sheetEntries: SignatureSheetEntry[] = [];

      if (processedHeatTreatment) {
        sheetEntries.push({
          sheetLabel: '열처리',
          teamIds: heatTreatmentTeams.map(t => t.id),
        });
        console.log(`  🔄 열처리팀 통합: ${heatTreatmentTeams.map(t => t.name).join(', ')} → "열처리" 시트 1개`);
      }

      nonHeatTreatmentTeams.forEach(t => {
        sheetEntries.push({ sheetLabel: t.name, teamIds: [t.id] });
      });

      for (const entry of sheetEntries) {
        try {
          console.log(`  🔄 ${entry.sheetLabel} 서명 시트 생성 중...`);

          // 해당 팀(들)의 User와 TeamMember 조회 (isActive 무관 — 아래서 시점 필터)
          const [teamUsers, teamMembersAll, monthlyReports] = await Promise.all([
            prisma.user.findMany({ where: { teamId: { in: entry.teamIds } } }),
            prisma.teamMember.findMany({ where: { teamId: { in: entry.teamIds } } }),
            prisma.dailyReport.findMany({
              where: {
                teamId: { in: entry.teamIds },
                reportDate: { gte: monthStart, lte: monthEnd }
              },
              include: {
                reportSignatures: {
                  include: { user: { select: SAFE_USER_SELECT }, member: true }
                }
              },
              orderBy: { reportDate: 'asc' }
            })
          ]);

          // 시점별 팀원 필터: 월말 활성 ∪ 이달 서명 이력 있는 팀원
          const activeAtMonthEndSig = await filterActiveMemberIdsAt(teamMembersAll.map(m => m.id), monthEnd);
          const signedInMonthSig = await getSignedMemberIdsInPeriod(entry.teamIds, monthStart, monthEnd);
          const teamMembers = filterMembersForMonth(teamMembersAll, activeAtMonthEndSig, signedInMonthSig);

          // 열처리 통합 시 중복 제거 + 정렬 (최영삼 → 1조 → 2조 → 3조)
          let uniqueUsers = teamUsers;
          let uniqueMembers = teamMembers;

          // 열처리 통합 시 (여러 조 합침) - 이름 기준 중복 제거 + 조별 정렬
          const isHeatTreatmentMerged = entry.teamIds.length > 1;

          if (isHeatTreatmentMerged) {
            // User 중복 제거 (ID 기준)
            const userMap = new Map<string, typeof teamUsers[0]>();
            teamUsers.forEach(u => { if (!userMap.has(u.id)) userMap.set(u.id, u); });
            uniqueUsers = Array.from(userMap.values());

            // TeamMember 중복 제거 (이름 기준)
            const memberMap = new Map<string, typeof teamMembers[0]>();
            teamMembers.forEach(m => { if (!memberMap.has(m.name)) memberMap.set(m.name, m); });
            uniqueMembers = Array.from(memberMap.values());

            // User와 TeamMember 간 이름 중복 제거 (User 우선 - 같은 이름이면 TeamMember 제거)
            const userNames = new Set(uniqueUsers.map(u => u.name).filter(Boolean));
            uniqueMembers = uniqueMembers.filter(m => !userNames.has(m.name));
          }

          // 서명 시트 생성
          const sanitizedName = entry.sheetLabel.replace(/[*?:\\/\[\]]/g, '-');
          const sheetName = `${sanitizedName}_서명`.substring(0, 31);
          const signatureSheet = workbook.addWorksheet(sheetName);

          // 첫 열: 이름
          signatureSheet.getColumn(1).width = 20;
          signatureSheet.getCell('A1').value = '이름';
          signatureSheet.getCell('A1').font = boldFont;
          signatureSheet.getCell('A1').alignment = centerAlignment;
          signatureSheet.getCell('A1').border = border;

          // 나머지 열: 1일~31일
          const sigDateColMap: Record<number, number> = {};
          for (let day = 1; day <= lastDayOfMonth; day++) {
            const col = 1 + day;
            signatureSheet.getColumn(col).width = 7.5;
            signatureSheet.getCell(1, col).value = day;
            signatureSheet.getCell(1, col).font = boldFont;
            signatureSheet.getCell(1, col).alignment = centerAlignment;
            signatureSheet.getCell(1, col).border = border;
            sigDateColMap[day] = col;
          }

          // User와 TeamMember 이름 행 추가
          const userRowMap: Record<string, number> = {};
          const memberRowMap: Record<number, number> = {};
          const memberNameRowMap: Record<string, number> = {};
          let currentRow = 2;

          if (isHeatTreatmentMerged) {
            // 열처리 통합: User + TeamMember를 합쳐서 최영삼 → 1조 → 2조 → 3조 순으로 정렬
            interface PersonEntry { name: string; userId?: string; memberId?: number; teamId: number; }
            const allPeople: PersonEntry[] = [];
            const seenNames = new Set<string>();

            uniqueUsers.forEach(u => {
              if (u.name && !seenNames.has(u.name)) {
                seenNames.add(u.name);
                allPeople.push({ name: u.name, userId: u.id, teamId: u.teamId! });
              }
            });
            uniqueMembers.forEach(m => {
              if (!seenNames.has(m.name)) {
                seenNames.add(m.name);
                allPeople.push({ name: m.name, memberId: m.id, teamId: m.teamId });
              }
            });

            // 고정 순서: 최영삼 → 1조(이상현, 이덕표) → 2조(유자현, 안태영) → 3조(심윤근, 원정환)
            const HEAT_TREATMENT_ORDER = ['최영삼', '이상현', '이덕표', '유자현', '안태영', '심윤근', '원정환'];
            allPeople.sort((a, b) => {
              const idxA = HEAT_TREATMENT_ORDER.indexOf(a.name);
              const idxB = HEAT_TREATMENT_ORDER.indexOf(b.name);
              const orderA = idxA >= 0 ? idxA : 999;
              const orderB = idxB >= 0 ? idxB : 999;
              if (orderA !== orderB) return orderA - orderB;
              return a.name.localeCompare(b.name, 'ko');
            });

            allPeople.forEach(person => {
              if (person.userId) userRowMap[person.userId] = currentRow;
              if (person.memberId) memberRowMap[person.memberId] = currentRow;
              memberNameRowMap[person.name] = currentRow;
              signatureSheet.getRow(currentRow).height = 30;
              signatureSheet.getCell(currentRow, 1).value = person.name;
              signatureSheet.getCell(currentRow, 1).font = font;
              signatureSheet.getCell(currentRow, 1).alignment = centerAlignment;
              signatureSheet.getCell(currentRow, 1).border = border;
              currentRow++;
            });
          } else {
            // 일반 팀: User → TeamMember 순서
            uniqueUsers.forEach((u) => {
              userRowMap[u.id] = currentRow;
              signatureSheet.getRow(currentRow).height = 30;
              signatureSheet.getCell(currentRow, 1).value = u.name;
              signatureSheet.getCell(currentRow, 1).font = font;
              signatureSheet.getCell(currentRow, 1).alignment = centerAlignment;
              signatureSheet.getCell(currentRow, 1).border = border;
              if (u.name) memberNameRowMap[u.name] = currentRow;
              currentRow++;
            });

            uniqueMembers.forEach((m) => {
              memberRowMap[m.id] = currentRow;
              signatureSheet.getRow(currentRow).height = 30;
              signatureSheet.getCell(currentRow, 1).value = m.name;
              signatureSheet.getCell(currentRow, 1).font = font;
              signatureSheet.getCell(currentRow, 1).alignment = centerAlignment;
              signatureSheet.getCell(currentRow, 1).border = border;
              memberNameRowMap[m.name] = currentRow;
              currentRow++;
            });
          }

          // 서명 이미지 삽입
          console.log(`    📊 ${entry.sheetLabel}: 보고서 ${monthlyReports.length}개, User ${uniqueUsers.length}명, Member ${uniqueMembers.length}명`);
          let insertedSignatures = 0;

          monthlyReports.forEach(report => {
            const day = new Date(report.reportDate).getDate();
            const col = sigDateColMap[day];
            if (!col) return;

            report.reportSignatures.forEach(sig => {
              let row: number | undefined;

              // User 서명인지 TeamMember 서명인지 확인
              if (sig.userId) {
                row = userRowMap[sig.userId];
                // 열처리 통합: userId가 다른 조에 있을 수 있으므로 이름으로도 매핑
                if (!row && sig.user?.name) {
                  row = memberNameRowMap[sig.user.name];
                }
              } else if (sig.memberId) {
                row = memberRowMap[sig.memberId];
                // 열처리 통합: memberId가 다른 조에 있을 수 있으므로 이름으로도 매핑
                if (!row && sig.member?.name) {
                  row = memberNameRowMap[sig.member.name];
                }
              }

              if (row && sig.signatureImage) {
                try {
                  const base64Data = sig.signatureImage.split('base64,').pop();
                  if (!base64Data) return;

                  const imageId = workbook.addImage({ base64: base64Data, extension: 'png' });
                  signatureSheet.addImage(imageId, {
                    tl: { col: col - 0.5, row: row - 0.5 },
                    ext: { width: 50, height: 25 }
                  });
                  insertedSignatures++;
                } catch (e) {
                  console.error(`    ⚠️  서명 이미지 삽입 실패 (${entry.sheetLabel}):`, e);
                }
              }
            });
          });

          console.log(`    📝 ${entry.sheetLabel}: 서명 ${insertedSignatures}개 삽입됨`);

          // 모든 셀에 테두리 적용
          const totalRows = uniqueUsers.length + uniqueMembers.length;
          for (let r = 2; r <= totalRows + 1; r++) {
            for (let c = 2; c <= lastDayOfMonth + 1; c++) {
              signatureSheet.getCell(r, c).border = border;
            }
          }

          console.log(`    ✅ ${entry.sheetLabel} 서명 시트 완료`);
        } catch (error) {
          console.error(`    ❌ ${entry.sheetLabel} 서명 시트 생성 실패:`, error);
          continue;
        }
      }

      console.log(`\n  ✅ 서명 시트 생성 완료 (총 ${sheetEntries.length}개 시트)`);

      // 파일 전송
      const filename = `${site}_안전교육_${year}년${month}월${date}일.xlsx`;
      const encodedFilename = encodeURIComponent(filename);

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedFilename}`);
      await workbook.xlsx.write(res);
      res.end();

      console.log('✅ 안전교육 엑셀 생성 완료');
    } catch (error) {
      console.error('❌ 안전교육 엑셀 생성 실패:', error);
      res.status(500).json({ message: "Failed to generate safety education Excel report" });
    }
  });

  // 날짜와 팀으로 기존 TBM 조회 (중복 작성 방지용)
  app.get("/api/tbm/check-existing", requireAuth, async (req, res) => {
    try {
      const { teamId, date } = req.query;

      if (!teamId || !date) {
        return res.status(400).json({ message: "teamId and date are required" });
      }

      const teamIdNum = parseInt(teamId as string);

      // 날짜 문자열(YYYY-MM-DD)을 로컬 시간대 기준으로 파싱
      const dateStr = date as string;
      const [year, month, day] = dateStr.split('-').map(Number);

      // 해당 날짜의 시작과 끝 설정 (로컬 시간대 기준)
      const startOfDay = new Date(year, month - 1, day, 0, 0, 0, 0);
      const endOfDay = new Date(year, month - 1, day, 23, 59, 59, 999);

      const existingReport = await prisma.dailyReport.findFirst({
        where: {
          teamId: teamIdNum,
          reportDate: {
            gte: startOfDay,
            lte: endOfDay
          }
        },
        include: {
          team: true,
          reportDetails: { include: { item: true, author: { select: SAFE_USER_SELECT }, attachments: true } },
          reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } }
        },
      });

      if (existingReport) {
        res.json({ exists: true, report: existingReport });
      } else {
        res.json({ exists: false, report: null });
      }
    } catch (error) {
      console.error('Failed to check existing TBM:', error);
      res.status(500).json({ message: "Failed to check existing TBM" });
    }
  });

  app.get("/api/tbm/:reportId", requireAuth, async (req, res) => {
    try {
      const reportId = parseInt(req.params.reportId);

      // reportId 유효성 검증
      if (isNaN(reportId)) {
        return res.status(400).json({ message: "Invalid report ID. Must be a number." });
      }

      const report = await prisma.dailyReport.findUnique({
        where: { id: reportId },
        include: {
          team: true,
          reportDetails: { include: { item: true, author: { select: SAFE_USER_SELECT }, attachments: true } },
          reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } }
        },
      });
      if (!report) return res.status(404).json({ message: "Report not found" });
      res.json(report);
    } catch (error) {
      console.error('Failed to fetch report:', error);
      res.status(500).json({ message: "Failed to fetch report" });
    }
  });

  app.post("/api/reports", requireAuth, async (req, res) => {
    try {
      const reportData = tbmReportSchema.parse(req.body);
      const { teamId, reportDate, managerName, remarks, site, shift, results, signatures } = reportData;

      // 팀 소속 검증: 해당 팀 소속 사용자만 TBM 작성 가능
      const currentUser = req.session.user!;
      const userRole = currentUser.role;
      const userTeamId = currentUser.teamId;

      if (userRole !== 'ADMIN' && userRole !== 'SAFETY_TEAM') {
        // 팀 리더인 경우 leaderId 확인
        let isTeamLeader = false;
        if (userRole === 'TEAM_LEADER' || userRole === 'EXECUTIVE_LEADER') {
          const targetTeam = await prisma.team.findUnique({ where: { id: teamId }, select: { leaderId: true } });
          isTeamLeader = targetTeam?.leaderId === currentUser.id;
        }

        if (!isTeamLeader && userTeamId !== teamId) {
          return res.status(400).json({
            message: "해당 팀의 TBM을 작성할 권한이 없습니다",
            userTeamId: userTeamId
          });
        }
      }

      console.log('Creating TBM report with results:', results?.length || 0);

      // 먼저 팀의 유효한 템플릿 아이템들을 조회
      const validTemplateItems = await prisma.templateItem.findMany({
        where: {
          template: {
            teamId: teamId
          }
        },
        select: {
          id: true
        }
      });

      const validItemIds = new Set(validTemplateItems.map(item => item.id));
      console.log(`Found ${validItemIds.size} valid template items for team ${teamId}`);

      // 같은 팀·같은 날(KST)·같은 근무조 TBM 중복 생성 방지 — 이미 있으면 409 + 기존 id (클라이언트는 수정으로 전환)
      {
        const d = new Date(reportDate as any);
        const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
        const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
        const dup = await prisma.dailyReport.findFirst({
          where: { teamId, reportDate: { gte: dayStart, lte: dayEnd }, shift: shift ?? null },
          select: { id: true },
        });
        if (dup) {
          return res.status(409).json({
            message: "이 팀은 해당 날짜에 이미 TBM이 제출되어 있습니다. 기존 TBM을 수정하는 방식으로 저장됩니다 — 다시 저장을 눌러주세요.",
            existingReportId: dup.id,
          });
        }
      }

      // TBM 생성은 세 단계가 원자적이어야 함 (DailyReport → ReportDetail → ReportSignature)
      // 이전엔 각각 분리되어 중간 실패 시 부분 데이터 남고 클라이언트엔 201 반환되는 문제 있었음
      const newReport = await prisma.$transaction(async (tx) => {
        const created = await tx.dailyReport.create({
          data: { teamId, reportDate: new Date(reportDate), managerName, remarks, site, shift }
        });

        if (results && results.length > 0) {
          const validResults = results.filter(r => {
            if (!validItemIds.has(r.itemId)) {
              console.warn(`⚠️ Skipping invalid itemId ${r.itemId} for team ${teamId}`);
              return false;
            }
            return true;
          });

          const withoutAttachments = validResults.filter(
            r => !r.attachments || !Array.isArray(r.attachments) || r.attachments.length === 0
          );
          const withAttachments = validResults.filter(
            r => r.attachments && Array.isArray(r.attachments) && r.attachments.length > 0
          );

          console.log(`Creating reportDetails: ${withoutAttachments.length}개 일괄, ${withAttachments.length}개 첨부파일 포함`);

          if (withoutAttachments.length > 0) {
            await tx.reportDetail.createMany({
              data: withoutAttachments.map(r => ({
                reportId: created.id,
                itemId: r.itemId,
                checkState: r.checkState || undefined,
                actionDescription: r.actionDescription,
                actionTaken: r.actionTaken,
                authorId: r.authorId,
              }))
            });
          }

          // 첨부파일 있는 항목은 순차 처리 — .catch 삼킴 제거해서 실패 시 트랜잭션 롤백 + 500 응답
          for (const r of withAttachments) {
            await tx.reportDetail.create({
              data: {
                reportId: created.id,
                itemId: r.itemId,
                checkState: r.checkState || undefined,
                actionDescription: r.actionDescription,
                actionTaken: r.actionTaken,
                authorId: r.authorId,
                attachments: {
                  create: r.attachments!.map((att: any) => ({
                    url: att.url,
                    name: att.name,
                    type: att.type || 'image',
                    size: att.size || 0,
                    mimeType: att.mimeType || 'image/jpeg'
                  }))
                }
              }
            });
          }
        }

        if (signatures && signatures.length > 0) {
          // F2 조사: XOR 체크 — userId와 memberId 중 정확히 하나만 있어야 함.
          // 이전엔 둘 다 null이거나 둘 다 채워진 "이상한 서명" 혼입 가능 (schema에 체크 제약 없음).
          // 서명 이미지 없는 레코드도 거부.
          const validSigs = signatures.filter(s => {
            const hasUser = !!s.userId;
            const hasMember = typeof s.memberId === 'number';
            return hasUser !== hasMember && !!s.signatureImage;  // XOR
          });
          if (validSigs.length > 0) {
            await tx.reportSignature.createMany({
              data: validSigs.map(s => ({
                reportId: created.id,
                userId: s.userId || null,
                memberId: typeof s.memberId === 'number' ? s.memberId : null,
                signatureImage: s.signatureImage,
              })),
              skipDuplicates: true,  // 같은 사람 중복 서명은 1건만 (reportId+userId / reportId+memberId 고유)
            });
          }
          const skipped = signatures.length - validSigs.length;
          if (skipped > 0) console.warn(`[TBM] 잘못된 서명 ${skipped}건 건너뜀 (userId·memberId XOR 위반 또는 이미지 없음)`);
        }

        return created;
      }, { timeout: 30_000 }); // 큰 TBM은 수십초 걸릴 수 있어 넉넉히

      const fullReport = await prisma.dailyReport.findUnique({
          where: { id: newReport.id },
          include: {
            reportDetails: { include: { attachments: true } },
            reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } }
          }
      });
      res.status(201).json(fullReport);
    } catch (error) {
      console.error("Error creating report:", error);
      if (error instanceof Error) {
        console.error("Error message:", error.message);
        console.error("Error stack:", error.stack);
      }
      res.status(500).json({
        message: "Failed to create report",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  app.put("/api/tbm/:reportId", requireAuth, async (req, res) => {
    const { reportId } = req.params;
    const parsedReportId = parseInt(reportId);

    try {
      // 기존 TBM 조회하여 날짜 확인
      const existingReport = await prisma.dailyReport.findUnique({
        where: { id: parsedReportId },
        include: { reportDetails: { take: 1, select: { authorId: true } } }
      });

      if (!existingReport) {
        return res.status(404).json({ message: "TBM을 찾을 수 없습니다." });
      }

      // 작성자 본인 또는 ADMIN만 수정 가능
      const currentUser = req.session.user!;
      const originalAuthorId = existingReport.reportDetails[0]?.authorId;
      if (currentUser.role !== 'ADMIN' && originalAuthorId && originalAuthorId !== currentUser.id) {
        return res.status(403).json({ message: "본인이 작성한 TBM만 수정할 수 있습니다." });
      }

      // 팀 소속 검증: 해당 팀 소속 사용자만 TBM 수정 가능
      const userRole = currentUser.role;
      const userTeamId = currentUser.teamId;
      const reportTeamId = existingReport.teamId;

      if (userRole !== 'ADMIN' && userRole !== 'SAFETY_TEAM') {
        let isTeamLeader = false;
        if (userRole === 'TEAM_LEADER' || userRole === 'EXECUTIVE_LEADER') {
          const targetTeam = await prisma.team.findUnique({ where: { id: reportTeamId }, select: { leaderId: true } });
          isTeamLeader = targetTeam?.leaderId === currentUser.id;
        }

        if (!isTeamLeader && userTeamId !== reportTeamId) {
          return res.status(400).json({
            message: "해당 팀의 TBM을 작성할 권한이 없습니다",
            userTeamId: userTeamId
          });
        }
      }

      const reportData = tbmReportSchema.partial().parse(req.body);
      const { results, signatures, remarks, reportDate, shift } = reportData;

      // 날짜 문자열을 로컬 시간대로 파싱 (시간대 문제 방지)
      let parsedDate = undefined;
      if (reportDate) {
        parsedDate = typeof reportDate === 'string' && !reportDate.includes('T')
          ? new Date(reportDate + 'T12:00:00')
          : new Date(reportDate);
      }

      // 트랜잭션으로 모든 작업 수행 (실패 시 롤백)
      const finalReport = await prisma.$transaction(async (tx) => {
        // 기존 데이터 삭제 — 요청에 포함된 섹션만 교체 (partial 요청이 결과·서명을 통째로 지우는 것 방지)
        if (results !== undefined) await tx.reportDetail.deleteMany({ where: { reportId: parsedReportId } });
        if (signatures !== undefined) await tx.reportSignature.deleteMany({ where: { reportId: parsedReportId } });

        // 리포트 업데이트
        await tx.dailyReport.update({
          where: { id: parsedReportId },
          data: {
            remarks,
            reportDate: parsedDate,
            shift,
          },
        });

        // 결과 항목 생성
        if (results && results.length > 0) {
          for (const r of results) {
            const hasAttachments = r.attachments && Array.isArray(r.attachments) && r.attachments.length > 0;

            await tx.reportDetail.create({
              data: {
                reportId: parsedReportId,
                itemId: r.itemId,
                checkState: r.checkState,
                actionDescription: r.actionDescription,
                actionTaken: r.actionTaken,
                // 수정해도 원 작성자 유지 (관리자 수정 시 작성자가 바뀌어 본인이 이후 수정 못 하던 문제)
                authorId: originalAuthorId || r.authorId,
                attachments: hasAttachments && r.attachments ? {
                  create: r.attachments!.map((att: any) => ({
                    url: att.url,
                    name: att.name,
                    type: att.type || 'image',
                    size: att.size || 0,
                    mimeType: att.mimeType || 'image/jpeg'
                  }))
                } : undefined
              }
            });
          }
        }

        // 서명 생성 — 생성 경로와 동일 기준(userId·memberId 중 정확히 하나 + 서명 이미지 필수), 중복 서명 무시
        if (signatures && signatures.length > 0) {
          const validSigs = signatures.filter((s: any) => {
            const hasUser = !!s.userId;
            const hasMember = typeof s.memberId === 'number';
            return hasUser !== hasMember && !!s.signatureImage;
          });
          if (validSigs.length > 0) {
            await tx.reportSignature.createMany({
              data: validSigs.map((s: any) => ({
                reportId: parsedReportId,
                userId: s.userId || null,
                memberId: typeof s.memberId === 'number' ? s.memberId : null,
                signatureImage: s.signatureImage
              })),
              skipDuplicates: true,
            });
          }
        }

        // 최종 결과 조회
        return tx.dailyReport.findUnique({
          where: { id: parsedReportId },
          include: {
            reportDetails: { include: { attachments: true } },
            reportSignatures: { include: { user: { select: SAFE_USER_SELECT }, member: true } }
          }
        });
      });

      res.json(finalReport);
    } catch (error: any) {
      console.error('Failed to update TBM report:', {
        reportId: parsedReportId,
        error: error.message,
        code: error.code,
        meta: error.meta
      });

      // 더 자세한 에러 메시지 반환
      const errorMessage = error.code === 'P2003'
        ? '참조하는 항목(체크리스트 항목, 사용자, 팀원)이 존재하지 않습니다.'
        : error.code === 'P2025'
        ? '수정하려는 TBM을 찾을 수 없습니다.'
        : `TBM 수정 실패: ${error.message}`;

      res.status(500).json({ message: errorMessage, code: error.code });
    }
  });

  // TBM 오디오 녹음만 업데이트 (다른 데이터 건드리지 않음)
  app.patch("/api/tbm/:reportId/audio", requireAuth, async (req, res) => {
    try {
      const { reportId } = req.params;
      const { audioRecording } = req.body;

      const existingReport = await prisma.dailyReport.findUnique({
        where: { id: parseInt(reportId) },
        include: { reportDetails: { take: 1, select: { authorId: true } } }
      });

      if (!existingReport) {
        return res.status(404).json({ message: "TBM을 찾을 수 없습니다." });
      }

      // 작성자 본인 또는 ADMIN만 수정 가능
      const currentUser = req.session.user!;
      const originalAuthorId = existingReport.reportDetails[0]?.authorId;
      if (currentUser.role !== 'ADMIN' && originalAuthorId && originalAuthorId !== currentUser.id) {
        return res.status(403).json({ message: "본인이 작성한 TBM만 수정할 수 있습니다." });
      }

      // 기존 remarks 파싱
      let remarksData: any = {};
      try {
        if (existingReport.remarks) {
          remarksData = JSON.parse(existingReport.remarks);
        }
      } catch (e) {
        remarksData = { text: existingReport.remarks || '' };
      }

      // audioRecording만 업데이트
      remarksData.audioRecording = audioRecording;

      await prisma.dailyReport.update({
        where: { id: parseInt(reportId) },
        data: { remarks: JSON.stringify(remarksData) }
      });

      res.json({ success: true, audioRecording });
    } catch (error: any) {
      res.status(500).json({ message: `오디오 저장 실패: ${error.message}` });
    }
  });

  app.delete("/api/tbm/:reportId", requireAuth, async (req, res) => {
    try {
      const { reportId } = req.params;
      const parsedId = parseInt(reportId);

      // 작성자 본인 또는 ADMIN만 삭제 가능
      const existingReport = await prisma.dailyReport.findUnique({
        where: { id: parsedId },
        include: { reportDetails: { select: { authorId: true, attachments: { select: { url: true } } } } }
      });

      if (!existingReport) {
        return res.status(404).json({ message: "TBM을 찾을 수 없습니다." });
      }

      const currentUser = req.session.user!;
      const originalAuthorId = existingReport.reportDetails[0]?.authorId;
      if (currentUser.role !== 'ADMIN' && originalAuthorId && originalAuthorId !== currentUser.id) {
        return res.status(403).json({ message: "본인이 작성한 TBM만 삭제할 수 있습니다." });
      }
      // 팀 검증 (수정과 동일): 작성자 정보가 없는 TBM도 다른 팀 사용자가 지우지 못하게
      if (currentUser.role !== 'ADMIN' && currentUser.role !== 'SAFETY_TEAM') {
        const team = await prisma.team.findUnique({ where: { id: existingReport.teamId }, select: { leaderId: true } });
        if (currentUser.teamId !== existingReport.teamId && team?.leaderId !== currentUser.id) {
          return res.status(403).json({ message: "해당 팀의 TBM만 삭제할 수 있습니다." });
        }
      }

      await prisma.dailyReport.delete({ where: { id: parsedId } });
      cleanupUnreferencedFiles(extractFileUrls(existingReport));  // 사진·녹음(remarks JSON) 정리 — 다른 사이트 복사본이 쓰면 보존
      res.status(204).send();
    } catch (error) { res.status(500).json({ message: "Failed to delete report" }); }
  });

  // TBM 다른 사이트로 복사 (김동현 차장 전용 기능)
  app.post("/api/tbm/:reportId/copy-to-site", requireAuth, async (req, res) => {
    try {
      const { reportId } = req.params;
      const { targetTeamId } = req.body;
      const currentUser = req.session.user!;

      // seeyou.kim 사용자만 이 기능 사용 가능
      if (currentUser.username !== 'seeyou.kim') {
        return res.status(403).json({ message: "이 기능은 사용할 수 없습니다" });
      }

      if (!targetTeamId) {
        return res.status(400).json({ message: "대상 팀 ID가 필요합니다" });
      }

      // 원본 TBM 조회 (모든 데이터 포함)
      const originalReport = await prisma.dailyReport.findUnique({
        where: { id: parseInt(reportId) },
        include: {
          reportDetails: {
            include: { attachments: true }
          },
          absenceRecords: true
        }
      });

      if (!originalReport) {
        return res.status(404).json({ message: "원본 TBM을 찾을 수 없습니다" });
      }

      // 대상 팀 조회
      const targetTeam = await prisma.team.findUnique({
        where: { id: parseInt(targetTeamId) }
      });

      if (!targetTeam) {
        return res.status(404).json({ message: "대상 팀을 찾을 수 없습니다" });
      }

      // 대상 팀에 같은 날짜의 TBM이 이미 있는지 확인
      // 같은 날(KST) 기준 비교 — 생성(09:00)·수정(12:00) 저장 시각이 달라 정확히 같은 시각 비교는 중복을 놓침
      const od = new Date(originalReport.reportDate);
      const existingReport = await prisma.dailyReport.findFirst({
        where: {
          teamId: parseInt(targetTeamId),
          reportDate: {
            gte: new Date(od.getFullYear(), od.getMonth(), od.getDate(), 0, 0, 0, 0),
            lte: new Date(od.getFullYear(), od.getMonth(), od.getDate(), 23, 59, 59, 999),
          },
          shift: originalReport.shift ?? null,
        }
      });

      if (existingReport) {
        return res.status(409).json({
          message: "해당 날짜에 이미 TBM이 존재합니다",
          existingReportId: existingReport.id
        });
      }

      // 대상 팀의 템플릿 아이템 ID 조회
      const targetTemplateItems = await prisma.templateItem.findMany({
        where: {
          template: { teamId: parseInt(targetTeamId) }
        },
        select: { id: true, category: true, description: true, isActive: true },
        orderBy: { isActive: 'desc' },  // 같은 내용이면 활성 항목 우선 매칭
      });

      // 원본 팀의 템플릿 아이템과 대상 팀의 템플릿 아이템 매핑 (category + description 기준)
      const originalTemplateItems = await prisma.templateItem.findMany({
        where: {
          template: { teamId: originalReport.teamId }
        },
        select: { id: true, category: true, description: true }
      });

      const itemIdMapping: { [key: number]: number | null } = {};
      for (const origItem of originalTemplateItems) {
        const matchingItem = targetTemplateItems.find(
          t => t.category === origItem.category && t.description === origItem.description
        );
        itemIdMapping[origItem.id] = matchingItem ? matchingItem.id : null;
      }

      // 새 TBM 생성 + 상세·첨부 복사를 한 트랜잭션으로 (중간 실패 시 반쪽 복사본 남지 않게)
      const newReport = await prisma.$transaction(async (tx) => {
      const newReport = await tx.dailyReport.create({
        data: {
          teamId: parseInt(targetTeamId),
          reportDate: originalReport.reportDate,
          managerName: originalReport.managerName,
          remarks: originalReport.remarks,
          site: targetTeam.site,
          shift: originalReport.shift,
        }
      });

      // ReportDetail 복사 (서명은 제외)
      for (const detail of originalReport.reportDetails) {
        const mappedItemId = itemIdMapping[detail.itemId];
        if (!mappedItemId) {
          console.log(`Skipping detail for itemId ${detail.itemId} - no matching template item in target team`);
          continue;
        }

        const newDetail = await tx.reportDetail.create({
          data: {
            reportId: newReport.id,
            itemId: mappedItemId,
            checkState: detail.checkState,
            authorId: detail.authorId,
            actionDescription: detail.actionDescription,
            actionTaken: detail.actionTaken,
            actionStatus: detail.actionStatus
          }
        });

        // 첨부파일 복사
        if (detail.attachments && detail.attachments.length > 0) {
          await tx.attachment.createMany({
            data: detail.attachments.map(att => ({
              url: att.url,
              name: att.name,
              type: att.type,
              size: att.size,
              mimeType: att.mimeType,
              rotation: att.rotation,
              reportDetailId: newDetail.id
            }))
          });
        }
      }
      return newReport;
      }, { timeout: 30000 });

      // AbsenceRecord는 팀원(memberId)이 다르므로 복사하지 않음
      // (같은 팀 이름이라도 다른 사이트의 팀원은 다른 사람일 수 있음)

      console.log(`TBM 복사 완료: ${originalReport.id} -> ${newReport.id} (${targetTeam.name} - ${targetTeam.site})`);

      res.status(201).json({
        message: "TBM이 성공적으로 복사되었습니다",
        newReportId: newReport.id,
        targetSite: targetTeam.site
      });
    } catch (error) {
      console.error("Failed to copy TBM to other site:", error);
      res.status(500).json({ message: "TBM 복사에 실패했습니다" });
    }
  });

  // EDUCATION & COURSE MANAGEMENT
  app.get("/api/courses", requireAuth, async (req, res) => {
    try {
      const courses = await prisma.course.findMany({
        orderBy: { createdAt: 'desc' },
        include: { attachments: true }
      });
      res.json(courses);
    } catch (error) { res.status(500).json({ message: "Failed to fetch courses" }); }
  });

  // Admin-only: Create course
  app.post("/api/courses", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { attachments, ...rawCourseData } = req.body;

      // 필수 필드 검증
      if (!rawCourseData.title || !rawCourseData.description) {
        return res.status(400).json({
          message: "필수 필드가 누락되었습니다",
          missing: {
            title: !rawCourseData.title,
            description: !rawCourseData.description
          }
        });
      }

      // undefined 필드 제거 (Prisma는 undefined를 처리하지 못함)
      const courseData = Object.fromEntries(
        Object.entries(rawCourseData).filter(([_, v]) => v !== undefined && v !== null && v !== '')
      );

      console.log("[Course Create] Received data:", JSON.stringify({
        courseData,
        attachmentsCount: attachments?.length || 0
      }));

      // Course 먼저 생성
      let newCourse;
      try {
        newCourse = await prisma.course.create({ data: courseData });
        console.log("[Course Create] Course created successfully:", newCourse.id);
      } catch (courseError: any) {
        console.error("[Course Create] Course creation failed:", courseError);

        // Prisma 에러 코드 체크
        if (courseError.code === 'P2002') {
          return res.status(409).json({
            message: "중복된 과정이 존재합니다",
            field: courseError.meta?.target
          });
        }

        throw new Error(`Course 생성 실패: ${courseError.message}`);
      }

      // Attachments 별도 생성
      if (attachments && Array.isArray(attachments) && attachments.length > 0) {
        try {
          const validAttachments = attachments.filter(att => att.url); // URL이 있는 항목만

          if (validAttachments.length > 0) {
            console.log(`[Course Create] Creating ${validAttachments.length} attachments...`);

            // 각 attachment 검증
            for (let i = 0; i < validAttachments.length; i++) {
              const att = validAttachments[i];
              if (!att.url) {
                console.warn(`[Course Create] Attachment ${i} missing URL, skipping`);
                continue;
              }
              if (!att.name) {
                console.warn(`[Course Create] Attachment ${i} missing name, using URL as name`);
                att.name = att.url;
              }
            }

            await prisma.attachment.createMany({
              data: validAttachments.map((att: any) => ({
                url: att.url,
                name: att.name || att.url,
                type: att.type || 'file',
                size: att.size || 0,
                mimeType: att.mimeType || 'application/octet-stream',
                courseId: newCourse.id
              }))
            });
            console.log(`[Course Create] ${validAttachments.length} attachments created`);
          } else {
            console.log(`[Course Create] No valid attachments (filtered from ${attachments.length})`);
          }
        } catch (attachmentError: any) {
          console.error("[Course Create] Attachment creation failed:", attachmentError);
          // Attachment 실패해도 Course는 생성되었으므로 경고만 반환
          console.warn("[Course Create] Course created but attachments failed");
        }
      }

      // 생성된 Course와 Attachments 함께 반환
      const courseWithAttachments = await prisma.course.findUnique({
        where: { id: newCourse.id },
        include: { attachments: true }
      });

      console.log("[Course Create] Complete");
      res.status(201).json(courseWithAttachments);
    } catch (error) {
      console.error("[Course Create] ERROR:", error);
      console.error("[Course Create] Request body:", JSON.stringify(req.body, null, 2));

      if (error instanceof Error) {
        console.error("[Course Create] Error message:", error.message);
        console.error("[Course Create] Error stack:", error.stack);

        return res.status(500).json({
          message: "교육 과정 생성에 실패했습니다",
          error: error.message,
          details: "서버 로그를 확인해주세요"
        });
      }

      res.status(500).json({
        message: "교육 과정 생성에 실패했습니다",
        error: String(error)
      });
    }
  });

  app.get("/api/courses/:courseId", requireAuth, async (req, res) => {
    try {
      const course = await prisma.course.findUnique({
        where: { id: req.params.courseId },
        include: { attachments: true }
      });
      if (!course) return res.status(404).json({ message: "Course not found" });
      res.json(course);
    } catch (error) { res.status(500).json({ message: "Failed to fetch course" }); }
  });

  // Admin-only: Update course
  app.put("/api/courses/:courseId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { attachments, ...rawCourseData } = req.body;

      // undefined 필드 제거 (Prisma는 undefined를 처리하지 못함)
      const courseData = Object.fromEntries(
        Object.entries(rawCourseData).filter(([_, v]) => v !== undefined && v !== null && v !== '')
      );

      console.log(`[Course Update] Updating course ${req.params.courseId}:`, JSON.stringify({
        courseData,
        attachmentsCount: attachments?.length || 0
      }));

      const updatedCourse = await prisma.course.update({
        where: { id: req.params.courseId },
        data: courseData
      });
      console.log(`[Course Update] Course ${req.params.courseId} updated successfully`);

      // Attachments 처리 (있으면 기존 것 삭제 후 새로 생성)
      if (attachments && Array.isArray(attachments)) {
        // 기존 attachments 삭제
        await prisma.attachment.deleteMany({
          where: { courseId: req.params.courseId }
        });

        // 새 attachments 생성
        const validAttachments = attachments.filter(att => att.url);
        if (validAttachments.length > 0) {
          await prisma.attachment.createMany({
            data: validAttachments.map((att: any) => ({
              url: att.url,
              name: att.name,
              type: att.type || 'file',
              size: att.size || 0,
              mimeType: att.mimeType || 'application/octet-stream',
              courseId: req.params.courseId
            }))
          });
          console.log(`[Course Update] ${validAttachments.length} attachments updated`);
        }
      }

      // 업데이트된 Course와 Attachments 함께 반환
      const courseWithAttachments = await prisma.course.findUnique({
        where: { id: req.params.courseId },
        include: { attachments: true }
      });

      res.json(courseWithAttachments);
    } catch (error) {
      console.error(`[Course Update] ERROR updating course ${req.params.courseId}:`, error);
      console.error("[Course Update] Request body:", JSON.stringify(req.body, null, 2));
      if (error instanceof Error) {
        console.error("[Course Update] Error message:", error.message);
        console.error("[Course Update] Error stack:", error.stack);
      }
      res.status(500).json({
        message: "Failed to update course",
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Admin-only: Delete course
  app.delete("/api/courses/:courseId", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const before = await prisma.course.findUnique({ where: { id: req.params.courseId }, include: { attachments: true } });
      await prisma.course.delete({ where: { id: req.params.courseId } });
      cleanupUnreferencedFiles(extractFileUrls(before));
      res.status(204).send();
    } catch (error) { res.status(500).json({ message: "Failed to delete course" }); }
  });

  // 평가 문항 — 정답(correctAnswer)은 관리자(편집용)에게만 내려줌. 학습자는 문항별 확인 API로 피드백
  app.get("/api/courses/:courseId/assessments", requireAuth, async (req, res) => {
    try {
      const assessments = await prisma.assessment.findMany({ where: { courseId: req.params.courseId }, orderBy: { id: 'asc' } });
      if (req.session.user!.role === 'ADMIN') return res.json(assessments || []);
      res.json((assessments || []).map(({ correctAnswer, ...q }) => q));
    } catch (error) { res.status(500).json({ message: "Failed to fetch assessments" }); }
  });

  // 문항 1개 정답 확인 (즉시 피드백용) — 선택한 문항만 정답 공개, 전체 답안 일괄 노출 방지
  app.post("/api/courses/:courseId/assessments/:questionId/check", requireAuth, async (req, res) => {
    try {
      const q = await prisma.assessment.findFirst({
        where: { id: req.params.questionId, courseId: req.params.courseId },
        select: { correctAnswer: true },
      });
      if (!q) return res.status(404).json({ message: "문항을 찾을 수 없습니다" });
      const answer = Number(req.body?.answer);
      res.json({ isCorrect: answer === q.correctAnswer, correctAnswer: q.correctAnswer });
    } catch (error) { res.status(500).json({ message: "정답 확인 실패" }); }
  });

  // Admin-only: Update assessments
  app.put("/api/courses/:courseId/assessments", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { courseId } = req.params;
      const { questions } = req.body;
      await prisma.assessment.deleteMany({ where: { courseId } });
      const newAssessments = await prisma.assessment.createMany({ data: questions.map((q: any) => ({ ...q, courseId })) });
      res.status(201).json(newAssessments);
    } catch (error) { res.status(500).json({ message: "Failed to update assessments" }); }
  });

      // Admin-only: Create assessments in bulk
      app.post("/api/courses/:courseId/assessments-bulk", requireAuth, requireRole('ADMIN'), async (req, res) => {

        try {

          const { courseId } = req.params;

          const { questions } = req.body;

          await prisma.assessment.createMany({

            data: questions.map((q: any) => ({ 

              question: q.question,

              options: q.options,

              correctAnswer: parseInt(q.correctAnswer, 10),

              courseId: courseId 

            })),

          });

          res.status(201).send();

        } catch (error) { res.status(500).json({ message: "Failed to create assessments" }); }

      });

  

    app.get("/api/users/:userId/progress", requireAuth, requireOwnership(), async (req, res) => {

      try {

        const progress = await prisma.userProgress.findMany({ where: { userId: req.params.userId } });

        res.json(progress);

      } catch (error) { res.status(500).json({ message: "Failed to fetch progress" }); }

    });

  

    app.get("/api/users/:userId/progress/:courseId", requireAuth, requireOwnership(), async (req, res) => {

      try {

        const progress = await prisma.userProgress.findFirst({ 

          where: { userId: req.params.userId, courseId: req.params.courseId } 

        });

        res.json(progress);

      } catch (error) { res.status(500).json({ message: "Failed to fetch progress" }); }

    });

  

    // 진행 기록 생성 — (userId, courseId) 고유. 동시 첫 요청이 겹치면 upsert로 1건 유지
    const createProgressSafe = (args: { data: any }) => prisma.userProgress.upsert({
      where: { userId_courseId: { userId: args.data.userId, courseId: args.data.courseId } },
      create: args.data,
      update: { ...args.data, completed: args.data.completed || undefined },
    });
    // 과정에 평가 문항이 있는지 — 있으면 평가 합격으로만 수료 처리
    const courseHasAssessment = async (courseId: string) =>
      (await prisma.assessment.count({ where: { courseId } })) > 0;

    app.put("/api/users/:userId/progress/:courseId", requireAuth, requireOwnership(), async (req, res) => {

      try {

        const { userId, courseId } = req.params;

        const { progress, completed, currentStep, timeSpent } = req.body;

        // 먼저 사용자와 코스가 존재하는지 확인
        const [userExists, courseExists] = await Promise.all([
          prisma.user.findUnique({ where: { id: userId } }),
          prisma.course.findUnique({ where: { id: courseId } })
        ]);

        if (!userExists) {
          console.error(`⚠️ User not found: ${userId}`);
          return res.status(404).json({ message: "User not found" });
        }

        if (!courseExists) {
          console.error(`⚠️ Course not found: ${courseId}`);
          return res.status(404).json({ message: "Course not found" });
        }

        const existingProgress = await prisma.userProgress.findFirst({

          where: { userId, courseId }

        });



        // 수료 기준 정규화
        // - 평가(시험)가 있는 과정: 평가 합격(completed=true)으로만 수료. 영상 100%·3단계 도달만으로는 수료 아님
        // - 평가 없는 과정: currentStep===3 또는 progress>=100 이면 수료
        // - 한 번 수료한 기록은 되돌리지 않음
        // 평가 있는 과정: 수료는 서버 채점(평가 제출)에서만 — 클라이언트 completed=true 무시
        const hasAssessment = await courseHasAssessment(courseId);
        const normalizedCompleted = existingProgress?.completed === true
          || (!hasAssessment && (completed === true || currentStep === 3 || (typeof progress === 'number' && progress >= 100)));
        // 진행률·단계·학습시간은 감소하지 않음 (수료 후 다시 열어도 40%/2단계로 떨어지지 않게)
        const safeProgress = Math.max(typeof progress === 'number' ? progress : 0, existingProgress?.progress ?? 0);
        const safeStep = Math.max(typeof currentStep === 'number' ? currentStep : 1, existingProgress?.currentStep ?? 1);

        if (existingProgress) {
          const updatedProgress = await prisma.userProgress.update({
            where: { id: existingProgress.id },
            data: {
              progress: safeProgress,
              completed: normalizedCompleted,
              currentStep: safeStep,
              timeSpent: timeSpent !== undefined ? Math.max(timeSpent, existingProgress.timeSpent) : existingProgress.timeSpent,
              lastAccessed: new Date()
            },
          });
          console.log(`✅ Progress updated for user ${userId}, course ${courseId}`);
          res.json(updatedProgress);
        } else {
          const newProgress = await createProgressSafe({
            data: {
              userId,
              courseId,
              progress,
              completed: normalizedCompleted,
              currentStep,
              timeSpent: timeSpent || 0,
              lastAccessed: new Date()
            },
          });
          console.log(`✅ Progress created for user ${userId}, course ${courseId}`);
          res.json(newProgress);
        }

      } catch (error) {
        console.error('❌ Failed to update progress:', error);
        if (error instanceof Error) {
          console.error('Error details:', {
            message: error.message,
            stack: error.stack
          });
        }
        res.status(500).json({
          message: "Failed to update progress",
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    });

    // POST endpoint for sendBeacon (페이지 이탈 시 진행률 저장용)
    app.post("/api/users/:userId/progress/:courseId", requireAuth, requireOwnership(), async (req, res) => {
      try {
        const { userId, courseId } = req.params;
        const { progress, completed, currentStep, timeSpent } = req.body;

        const existingProgress = await prisma.userProgress.findFirst({
          where: { userId, courseId }
        });

        if (existingProgress) {
          // 기존 값보다 큰 경우에만 업데이트 (진행률 보호)
          const newTimeSpent = timeSpent !== undefined ? Math.max(timeSpent, existingProgress.timeSpent) : existingProgress.timeSpent;
          const newProgress = progress !== undefined ? Math.max(progress, existingProgress.progress) : existingProgress.progress;
          const newStep = currentStep !== undefined ? Math.max(currentStep, existingProgress.currentStep) : existingProgress.currentStep;
          const hasAssessment = await courseHasAssessment(courseId);
          const normalizedCompleted = existingProgress.completed
            || (!hasAssessment && (completed === true || newStep === 3 || (typeof newProgress === 'number' && newProgress >= 100)));

          const updatedProgress = await prisma.userProgress.update({
            where: { id: existingProgress.id },
            data: {
              progress: newProgress,
              completed: normalizedCompleted,
              currentStep: newStep,
              timeSpent: newTimeSpent,
              lastAccessed: new Date()
            },
          });
          res.json(updatedProgress);
        } else {
          const initStep = currentStep || 1;
          const initProgress = progress || 0;
          const normalizedCompleted = !(await courseHasAssessment(courseId))
            && (completed === true || initStep === 3 || initProgress >= 100);
          const newProgress = await createProgressSafe({
            data: {
              userId,
              courseId,
              progress: initProgress,
              completed: normalizedCompleted,
              currentStep: initStep,
              timeSpent: timeSpent || 0,
              lastAccessed: new Date()
            },
          });
          res.json(newProgress);
        }
      } catch (error) {
        console.error('❌ Failed to save progress (beacon):', error);
        res.status(500).json({ message: "Failed to save progress" });
      }

    });

  app.get("/api/users/:userId/assessments", requireAuth, requireOwnership(), async (req, res) => {
    try {
      const assessments = await prisma.userAssessment.findMany({ where: { userId: req.params.userId } });
      res.json(assessments);
    } catch (error) { res.status(500).json({ message: "Failed to fetch user assessments" }); }
  });

    app.get("/api/users/:userId/assessments/:courseId", requireAuth, requireOwnership(), async (req, res) => {

      try {

        const assessment = await prisma.userAssessment.findFirst({ 

          where: { userId: req.params.userId, courseId: req.params.courseId }

        });

        res.json(assessment || []); // Return empty array if null

      } catch (error) { res.status(500).json({ message: "Failed to fetch user assessment" }); }

    });

  app.post("/api/users/:userId/assessments/:courseId", requireAuth, requireOwnership(), async (req, res) => {
    try {
      const { userId, courseId } = req.params;
      // 채점은 서버에서 — 클라이언트가 보낸 score/passed는 신뢰하지 않음
      const answers: Record<string, unknown> = (req.body && typeof req.body.answers === 'object' && req.body.answers) || {};
      const questions = await prisma.assessment.findMany({ where: { courseId }, select: { id: true, correctAnswer: true } });
      if (questions.length === 0) {
        return res.status(400).json({ message: "평가 문항이 없는 과정입니다." });
      }
      const score = questions.reduce((acc, q) => acc + (Number(answers[q.id]) === q.correctAnswer ? 1 : 0), 0);
      const totalQuestions = questions.length;
      const passed = score / totalQuestions >= 0.6;
      const attemptNumber = (await prisma.userAssessment.count({ where: { userId, courseId } })) + 1;

      // 평가 결과 저장
      const newAssessment = await prisma.userAssessment.create({
        data: { userId, courseId, score, totalQuestions, passed, attemptNumber }
      });

      // 진행 기록 갱신 — 합격 시에만 수료(completed). 불합격은 영상 시청 완료 상태(step 2) 유지, 기존 수료는 되돌리지 않음
      const prevProgress = await prisma.userProgress.findUnique({ where: { userId_courseId: { userId, courseId } } });
      await prisma.userProgress.upsert({
        where: { userId_courseId: { userId, courseId } },
        create: { userId, courseId, progress: 100, completed: passed, currentStep: passed ? 3 : 2, timeSpent: 0, lastAccessed: new Date() },
        update: {
          progress: 100,
          completed: passed || !!prevProgress?.completed,
          currentStep: passed ? 3 : Math.max(prevProgress?.currentStep ?? 2, 2),
          lastAccessed: new Date(),
        },
      });

      let certificate = null;

      // 합격 시 수료증 자동 발급
      if (passed) {
        // 이미 수료증이 있는지 확인
        const existingCert = await prisma.certificate.findUnique({
          where: { userId_courseId: { userId, courseId } }
        });

        if (!existingCert) {
          // 수료증 번호 생성: CERT-YYYYMMDD-courseId8-RANDOM6
          // 이전엔 count+1로 index를 매겨 동시 요청 시 동일 certificateNumber 중복 생성 가능했음.
          // crypto 랜덤 6자리로 교체 (36^6 ≈ 2.1B 조합) → 충돌 확률 극히 낮음.
          const today = new Date();
          const dateStr = `${today.getFullYear()}${String(today.getMonth()+1).padStart(2,'0')}${String(today.getDate()).padStart(2,'0')}`;
          const randomSuffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
          const certificateNumber = `CERT-${dateStr}-${courseId.slice(0, 8)}-${randomSuffix}`;

          // 수료증 생성 (동시 제출로 이미 생성됐으면 기존 것 반환)
          try {
            certificate = await prisma.certificate.create({
              data: {
                userId,
                courseId,
                certificateNumber,
                certificateUrl: `/certs/${certificateNumber}.pdf`,
                score
              }
            });
          } catch (e: any) {
            if (e?.code !== 'P2002') throw e;
            certificate = await prisma.certificate.findUnique({ where: { userId_courseId: { userId, courseId } } });
          }

          console.log(`수료증 발급 완료: ${certificateNumber} (사용자: ${userId}, 과정: ${courseId})`);
        } else {
          certificate = existingCert;
          console.log(`이미 수료증 존재: ${existingCert.certificateNumber}`);
        }
      }

      res.status(201).json({
        assessment: newAssessment,
        certificate: certificate,
        passed, score, totalQuestions,
      });
    } catch (error) {
      console.error('Failed to create user assessment:', error);
      res.status(500).json({ message: "Failed to create user assessment" });
    }
  });

  app.get("/api/users/:userId/certificates", requireAuth, requireOwnership(), async (req, res) => {
    try {
      const certificates = await prisma.certificate.findMany({ where: { userId: req.params.userId }, include: { course: true } });
      res.json(certificates);
    } catch (error) { res.status(500).json({ message: "Failed to fetch certificates" }); }
  });

  // 수료증 상세 조회 (수료증 번호로 공개 조회 가능 — HTML 렌더링용)
  // 브라우저에서 /certificate-print/:certNumber 페이지로 접근 → 인쇄 다이얼로그로 PDF 저장.
  app.get("/api/certificates/:certNumber", requireAuth, async (req, res) => {
    try {
      const cert = await prisma.certificate.findUnique({
        where: { certificateNumber: req.params.certNumber },
        include: {
          course: true,
          user: { select: SAFE_USER_SELECT },
        },
      });
      if (!cert) return res.status(404).json({ message: '수료증을 찾을 수 없습니다.' });
      const viewer = req.session.user!;
      if (cert.userId !== viewer.id && !['ADMIN', 'SAFETY_TEAM'].includes(viewer.role)) {
        return res.status(403).json({ message: '본인 수료증만 볼 수 있습니다.' });
      }
      res.json(cert);
    } catch (error) {
      res.status(500).json({ message: '수료증 조회 실패' });
    }
  });

  // MISCELLANEOUS ROUTES - FILE UPLOAD

  // Single file upload with Korean filename support and image compression
  app.post('/api/upload', requireAuth, uploadLimiter, (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        console.error('Multer error:', err);
        // LIMIT_FILE_SIZE는 크기 초과 — 상한 명시해서 안내
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            message: '파일이 너무 큽니다. 200MB 이하만 업로드 가능합니다. 영상은 압축 후 다시 시도해 주세요.',
            error: err.message,
          });
        }
        return res.status(400).json({
          message: '파일 업로드 중 오류가 발생했습니다.',
          error: err.message
        });
      }
      next();
    });
  }, async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded.' });
      }

      // Fix Korean filename encoding
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      let finalPath = req.file.path;
      let finalSize = req.file.size;
      let wasCompressed = false;

      // Auto-compress images over 2MB (GIF는 애니메이션이 사라지므로 제외)
      if (req.file.mimetype.startsWith('image/') && req.file.mimetype !== 'image/gif') {
        const fileSizeInMB = req.file.size / (1024 * 1024);

        if (fileSizeInMB > 2) {
          const compressedPath = `${req.file.path}_compressed`;

          try {
            await sharp(req.file.path)
              .resize(1920, 1920, {
                fit: 'inside',
                withoutEnlargement: true
              })
              .jpeg({ quality: 80 })
              .toFile(compressedPath);

            const compressedSize = fs.statSync(compressedPath).size;
            const compressedSizeInMB = compressedSize / (1024 * 1024);

            if (compressedSizeInMB <= 2) {
              // Use compressed file
              fs.unlinkSync(req.file.path);
              finalPath = compressedPath;
              finalSize = compressedSize;
              wasCompressed = true;
            } else {
              // Still too large even after compression
              fs.unlinkSync(req.file.path);
              fs.unlinkSync(compressedPath);
              return res.status(400).json({
                message: '이미지가 너무 큽니다. 압축 후에도 2MB를 초과합니다.'
              });
            }
          } catch (compressError) {
            console.error('Image compression error:', compressError);
            // If compression fails, use original file (if under 10MB limit)
          }
        }
      }

      // Create URL-safe filename with timestamp and sanitized original name
      const timestamp = Date.now();
      // Extract file extension
      const origExt = path.extname(originalName);
      const nameWithoutExt = path.basename(originalName, origExt);
      // JPEG로 재압축했으면 확장자·MIME도 JPEG로 (PNG 확장자에 JPEG 내용이 들어가던 문제)
      const ext = wasCompressed ? '.jpg' : origExt;
      // Sanitize filename: replace spaces and special characters
      const sanitizedName = nameWithoutExt
        .replace(/\s+/g, '_')  // Replace spaces with underscore
        .replace(/[()[\]{}]/g, '')  // Remove brackets and parentheses
        .replace(/[^a-zA-Z0-9가-힣_-]/g, '')  // Keep only alphanumeric, Korean, underscore, hyphen
        .substring(0, 100);  // Limit length
      const safeFileName = `${timestamp}_${sanitizedName}${ext}`;

      // R2 또는 로컬 스토리지에 업로드 (mime 보정 포함)
      const { url, mimeType: resolvedMime } = await uploadToStorage(
        finalPath,
        safeFileName,
        wasCompressed ? 'image/jpeg' : req.file.mimetype,
        uploadDir
      );

      res.json({
        url,
        name: originalName,
        size: finalSize,
        mimeType: resolvedMime  // 확장자 기반으로 보정된 mime
      });
    } catch (error) {
      console.error('File upload error:', error);
      res.status(500).json({ message: '파일 업로드 실패' });
    }
  });

  // Multiple files upload (max 50 files)
  app.post('/api/upload-multiple', requireAuth, uploadLimiter, (req, res, next) => {
    upload.array('files', 50)(req, res, (err) => {
      if (err) {
        console.error('Multer error:', err);
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            message: '파일이 너무 큽니다. 개별 파일당 200MB 이하만 업로드 가능합니다.',
            error: err.message,
          });
        }
        return res.status(400).json({
          message: '파일 업로드 중 오류가 발생했습니다.',
          error: err.message
        });
      }
      next();
    });
  }, async (req, res) => {
    try {
      if (!req.files || !Array.isArray(req.files) || req.files.length === 0) {
        return res.status(400).json({ message: 'No files uploaded.' });
      }

      const uploadedFiles = [];

      for (const file of req.files) {
        try {
          // Fix Korean filename encoding
          const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
          let finalPath = file.path;
          let finalSize = file.size;
          let wasCompressed = false;

          // Auto-compress images over 2MB (GIF 제외)
          if (file.mimetype.startsWith('image/') && file.mimetype !== 'image/gif') {
            const fileSizeInMB = file.size / (1024 * 1024);

            if (fileSizeInMB > 2) {
              const compressedPath = `${file.path}_compressed`;

              try {
                await sharp(file.path)
                  .resize(1920, 1920, {
                    fit: 'inside',
                    withoutEnlargement: true
                  })
                  .jpeg({ quality: 80 })
                  .toFile(compressedPath);

                const compressedSize = fs.statSync(compressedPath).size;
                const compressedSizeInMB = compressedSize / (1024 * 1024);

                if (compressedSizeInMB <= 2) {
                  fs.unlinkSync(file.path);
                  finalPath = compressedPath;
                  finalSize = compressedSize;
                  wasCompressed = true;
                } else {
                  // Still too large after compression, skip this file
                  fs.unlinkSync(file.path);
                  if (fs.existsSync(compressedPath)) fs.unlinkSync(compressedPath);
                  console.warn(`Skipped file ${originalName}: too large even after compression (${compressedSizeInMB.toFixed(2)}MB)`);
                  continue;
                }
              } catch (compressError) {
                console.error(`Image compression error for ${originalName}:`, compressError);
                // Use original file if compression fails
                console.log(`Using original file for ${originalName}`);
              }
            }
          }

          const timestamp = Date.now();
          const random = Math.floor(Math.random() * 10000);
          // Extract file extension
          const origExt = path.extname(originalName);
          const nameWithoutExt = path.basename(originalName, origExt);
          const ext = wasCompressed ? '.jpg' : origExt;
          // Sanitize filename: replace spaces and special characters
          const sanitizedName = nameWithoutExt
            .replace(/\s+/g, '_')  // Replace spaces with underscore
            .replace(/[()[\]{}]/g, '')  // Remove brackets and parentheses
            .replace(/[^a-zA-Z0-9가-힣_-]/g, '')  // Keep only alphanumeric, Korean, underscore, hyphen
            .substring(0, 100);  // Limit length
          const safeFileName = `${timestamp}_${random}_${sanitizedName}${ext}`;

          if (fs.existsSync(finalPath)) {
            // R2 또는 로컬 스토리지에 업로드 (mime 보정 포함)
            const { url, mimeType: resolvedMime } = await uploadToStorage(
              finalPath,
              safeFileName,
              wasCompressed ? 'image/jpeg' : file.mimetype,
              uploadDir
            );

            uploadedFiles.push({
              url,
              name: originalName,
              size: finalSize,
              mimeType: resolvedMime,
              type: resolvedMime.startsWith('image/') ? 'image'
                  : resolvedMime.startsWith('video/') ? 'video'
                  : resolvedMime.startsWith('audio/') ? 'audio'
                  : 'file'
            });
          } else {
            console.error(`File path does not exist: ${finalPath}`);
          }
        } catch (fileError) {
          console.error(`Error processing file:`, fileError);
          // Continue with next file
        }
      }

      if (uploadedFiles.length === 0) {
        return res.status(400).json({ message: '업로드된 파일이 없습니다.' });
      }

      res.json({ files: uploadedFiles });
    } catch (error) {
      console.error('Multiple files upload error:', error);
      // 프로덕션에서는 상세 에러 메시지를 숨김
      const errorDetail = process.env.NODE_ENV === 'production'
        ? '서버 오류가 발생했습니다'
        : (error instanceof Error ? error.message : 'Unknown error');
      res.status(500).json({ message: '파일 업로드 실패', error: errorDetail });
    }
  });

  app.put('/api/checklist-templates/:templateId', requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { templateId } = req.params;
      const { items } = req.body;

      // Validate input
      const parsedTemplateId = parseInt(templateId);
      if (isNaN(parsedTemplateId)) {
        return res.status(400).json({ message: 'Invalid template ID' });
      }

      if (!items || !Array.isArray(items)) {
        return res.status(400).json({ message: 'Items must be an array' });
      }

      // 이 템플릿 소속 항목 id만 수정 허용 (다른 팀 항목 id를 보내 끌어오는 것 방지)
      const ownItemIds = new Set(
        (await prisma.templateItem.findMany({ where: { templateId: parsedTemplateId }, select: { id: true } })).map(x => x.id)
      );
      const updatePromises = items.map((item: any, index: number) => {
        const itemData = {
          templateId: parsedTemplateId,
          category: item.category,
          subCategory: item.subCategory || null,
          description: item.description,
          // 0도 유효한 순서값. || 로 덮으면 첫 항목(0)이 뒤로 밀림. ?? 로 undefined/null만 fallback.
          displayOrder: item.displayOrder ?? index,
        };

        // 숫자 id만 update (기존 항목). 임시 문자열 id(`temp-xxx`)나 미부여면 create.
        const numericId = typeof item.id === 'number' ? item.id : parseInt(item.id);
        if (numericId && !isNaN(numericId) && ownItemIds.has(numericId)) {
          return prisma.templateItem.update({
            where: { id: numericId },
            data: { ...itemData, isActive: true },
          });
        } else {
          return prisma.templateItem.create({ data: itemData });
        }
      });

      // 생성·수정을 먼저 끝낸 뒤, 결과 id 전체를 기준으로 제거 대상 판정 (새로 만든 항목이 함께 지워지는 경쟁 방지)
      const savedItems = await Promise.all(updatePromises);
      const keepIds = savedItems.map((it: any) => it.id);
      // 제거 대상: 과거 TBM 답변이 있으면 비활성화(이력 보존), 없으면 실제 삭제
      const removeWhere = { templateId: parsedTemplateId, isActive: true, id: { notIn: keepIds } };
      await prisma.templateItem.updateMany({
        where: { ...removeWhere, reportDetails: { some: {} } },
        data: { isActive: false },
      });
      await prisma.templateItem.deleteMany({
        where: { ...removeWhere, reportDetails: { none: {} } },
      });

      res.json({ message: "Template updated successfully" });
    } catch (error) {
      console.error("Error updating template:", error);
      res.status(500).json({ message: 'Failed to update checklist template' });
    }
  });

  // ========== SAFETY INSPECTION API ==========

  // Get inspection templates for a team
  app.get('/api/safety-inspections/templates/:teamId', requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;

      const templates = await prisma.inspectionTemplate.findMany({
        where: { teamId: parseInt(teamId) },
        orderBy: { displayOrder: 'asc' }
      });

      res.json(templates);
    } catch (error) {
      console.error('Error fetching inspection templates:', error);
      res.status(500).json({ message: 'Failed to fetch inspection templates' });
    }
  });

  // Get safety inspection for a specific month
  app.get('/api/safety-inspections/by-period/:teamId/:year/:month', requireAuth, async (req, res) => {
    try {
      const { teamId, year, month } = req.params;
      const periodTeam = await prisma.team.findUnique({ where: { id: parseInt(teamId) }, select: { site: true } });
      if (!canViewSite(req.session.user, periodTeam?.site)) {
        return res.status(403).json({ message: "다른 현장의 점검 기록은 볼 수 없습니다" });
      }

      const inspection = await prisma.safetyInspection.findUnique({
        where: {
          teamId_year_month: {
            teamId: parseInt(teamId),
            year: parseInt(year),
            month: parseInt(month)
          }
        },
        include: {
          inspectionItems: true
        }
      });

      if (!inspection) {
        return res.status(404).json({ message: 'Inspection not found' });
      }

      res.json(inspection);
    } catch (error) {
      console.error('Error fetching safety inspection:', error);
      res.status(500).json({ message: 'Failed to fetch safety inspection' });
    }
  });

  // Create or update safety inspection
  // 안전점검 팀 권한: ADMIN·SAFETY_TEAM은 전체, 팀장·임원팀장은 본인 소속 팀 또는 본인이 팀장인 팀만
  const canEditTeamInspection = async (user: any, teamId: number) => {
    if (['ADMIN', 'SAFETY_TEAM'].includes(user.role)) return true;
    if (user.teamId === teamId) return true;
    const t = await prisma.team.findUnique({ where: { id: teamId }, select: { leaderId: true, site: true } });
    if (t?.leaderId === user.id) return true;
    // 임원팀장은 같은 현장 팀 대리 입력 허용 (월별 결재 요청과 같은 기준)
    if (user.role === 'EXECUTIVE_LEADER' && t?.site) {
      const userSites = [user.site, ...(Array.isArray(user.sites) ? user.sites : String(user.sites || '').split(','))]
        .map((x: any) => String(x || '').trim()).filter(Boolean);
      return userSites.includes(t.site);
    }
    return false;
  };
  const parsePhotos = (p: any): any[] => Array.isArray(p) ? p : (typeof p === 'string' && p ? (() => { try { return JSON.parse(p); } catch { return []; } })() : []);

  app.post('/api/safety-inspections/upsert', requireAuth, requireRole('ADMIN', 'SAFETY_TEAM', 'TEAM_LEADER', 'EXECUTIVE_LEADER'), async (req, res) => {
    try {
      const { teamId, year, month, inspectionDate, items } = req.body;

      if (!teamId || !year || !month || !inspectionDate || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: 'Missing required fields' });
      }

      if (items.length > 15) {
        return res.status(400).json({ message: '최대 15개의 기기만 점검 가능합니다.' });
      }

      const teamIdNum = parseInt(teamId), yearNum = parseInt(year), monthNum = parseInt(month);
      if (!(await canEditTeamInspection(req.session.user!, teamIdNum))) {
        return res.status(403).json({ message: '본인 팀의 안전점검만 저장할 수 있습니다.' });
      }

      // 항목 정규화 — 완료 여부는 서버가 계산 (사진 수 >= 필요 수). 같은 장비명 중복은 마지막 것 사용
      const byName = new Map<string, any>();
      for (const item of items) {
        if (!item?.equipmentName) continue;
        const photos = parsePhotos(item.photos);
        const required = Math.max(0, parseInt(item.requiredPhotoCount) || 0);
        byName.set(item.equipmentName, {
          equipmentName: item.equipmentName,
          requiredPhotoCount: required,
          photos,
          remarks: item.remarks || null,
          isCompleted: photos.length >= required,
        });
      }
      const normalized = Array.from(byName.values());

      // 교체되는 기존 항목 사진 (저장 후 더 이상 참조 안 되는 파일 정리용)
      const replacedItems = await prisma.inspectionItem.findMany({
        where: {
          inspection: { teamId: teamIdNum, year: yearNum, month: monthNum },
          equipmentName: { in: normalized.map(i => i.equipmentName) },
        },
        select: { photos: true },
      });
      const inspection = await prisma.$transaction(async (tx) => {
        // 팀·연·월 고유 — upsert로 동시 첫 저장도 1건만
        const base = await tx.safetyInspection.upsert({
          where: { teamId_year_month: { teamId: teamIdNum, year: yearNum, month: monthNum } },
          create: { teamId: teamIdNum, year: yearNum, month: monthNum, inspectionDate: new Date(inspectionDate), isCompleted: false },
          update: { inspectionDate: new Date(inspectionDate) },
        });
        // 이번 요청에 포함된 장비만 교체 — 목록에서 빠진 장비(점검 일정 변경 등)의 기존 사진은 보존
        await tx.inspectionItem.deleteMany({
          where: { inspectionId: base.id, equipmentName: { in: normalized.map(i => i.equipmentName) } },
        });
        await tx.inspectionItem.createMany({
          data: normalized.map(i => ({ ...i, inspectionId: base.id })),
        });
        // 점검 완료 = 이번에 요구된 장비가 모두 완료
        const allDone = normalized.every(i => i.isCompleted);
        return tx.safetyInspection.update({
          where: { id: base.id },
          data: { isCompleted: allDone, completedAt: allDone ? new Date() : null },
          include: { inspectionItems: true },
        });
      }, { timeout: 30000 });

      cleanupUnreferencedFiles(extractFileUrls(replacedItems));
      res.json(inspection);
    } catch (error) {
      console.error('Error creating/updating safety inspection:', error);
      res.status(500).json({ message: 'Failed to create/update safety inspection' });
    }
  });

  // Get all inspections for a team (for dashboard)
  app.get('/api/safety-inspections/team/:teamId', requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;

      const inspections = await prisma.safetyInspection.findMany({
        where: { teamId: parseInt(teamId) },
        include: {
          inspectionItems: true,
          team: true
        },
        orderBy: [
          { year: 'desc' },
          { month: 'desc' }
        ]
      });

      res.json(inspections);
    } catch (error) {
      console.error('Error fetching team inspections:', error);
      res.status(500).json({ message: 'Failed to fetch team inspections' });
    }
  });

  // Get all inspections for gallery view (with filters)
  app.get('/api/safety-inspections/gallery', requireAuth, async (req, res) => {
    try {
      const { site, year, month, teamId } = req.query;

      // Build filter conditions
      const where: any = {};

      if (teamId) {
        where.teamId = parseInt(teamId as string);
      } else if (site) {
        where.team = {
          site: site as string
        };
      }

      if (year) {
        where.year = parseInt(year as string);
      }

      if (month) {
        where.month = parseInt(month as string);
      }
      // 본인 현장만 (요청 현장이 범위 밖이면 빈 결과)
      const vSitesGallery = viewerSites(req.session.user);
      if (vSitesGallery) {
        where.team = { ...(where.team || {}), site: where.team?.site ? (vSitesGallery.includes(where.team.site) ? where.team.site : '__none__') : { in: vSitesGallery } };
      }

      const inspections = await prisma.safetyInspection.findMany({
        where,
        include: {
          inspectionItems: true,
          team: {
            include: {
              factory: true,
              leader: {
                select: {
                  name: true,
                  username: true
                }
              }
            }
          }
        },
        orderBy: [
          { year: 'desc' },
          { month: 'desc' },
          { inspectionDate: 'desc' }
        ]
      });

      res.json(inspections);
    } catch (error) {
      console.error('Error fetching inspections for gallery:', error);
      res.status(500).json({ message: 'Failed to fetch inspections for gallery' });
    }
  });

  // ========== FACTORY API ==========

  // Get all factories
  app.get('/api/factories', requireAuth, async (req, res) => {
    try {
      const factories = await prisma.factory.findMany({
        include: {
          _count: {
            select: { teams: true }
          }
        }
      });
      res.json(factories);
    } catch (error) {
      console.error('Error fetching factories:', error);
      res.status(500).json({ message: 'Failed to fetch factories' });
    }
  });

  // Get teams by factory
  app.get('/api/factories/:id/teams', requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const teams = await prisma.team.findMany({
        where: { factoryId: parseInt(id) },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }]
      });
      res.json(teams);
    } catch (error) {
      console.error('Error fetching factory teams:', error);
      res.status(500).json({ message: 'Failed to fetch factory teams' });
    }
  });

  // ========== TEAM EQUIPMENT API ==========

  // Get team equipments
  app.get('/api/teams/:teamId/equipments', requireAuth, async (req, res) => {
    try {
      const { teamId } = req.params;
      const equipments = await prisma.teamEquipment.findMany({
        where: { teamId: parseInt(teamId) },
        orderBy: { equipmentName: 'asc' }
      });
      res.json(equipments);
    } catch (error) {
      console.error('Error fetching team equipments:', error);
      res.status(500).json({ message: 'Failed to fetch team equipments' });
    }
  });

  // Update team equipments (batch)
  app.put('/api/teams/:teamId/equipments', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { teamId } = req.params;
      const { equipments } = req.body; // [{ equipmentName, quantity }]

      if (!Array.isArray(equipments)) {
        return res.status(400).json({ message: 'equipments must be an array' });
      }

      // 검증: 이름 필수, 수량 1 이상 정수, 같은 이름은 수량 합산
      const merged = new Map<string, number>();
      for (const eq of equipments) {
        const name = String(eq?.equipmentName || '').trim();
        const qty = parseInt(eq?.quantity);
        if (!name) return res.status(400).json({ message: '장비명이 비어 있는 항목이 있습니다.' });
        if (!Number.isFinite(qty) || qty < 1) return res.status(400).json({ message: `'${name}' 수량은 1 이상이어야 합니다.` });
        merged.set(name, (merged.get(name) || 0) + qty);
      }

      // 삭제·생성을 한 트랜잭션으로 (중간 실패 시 팀 장비 전체가 사라지지 않게)
      const created = await prisma.$transaction(async (tx) => {
        await tx.teamEquipment.deleteMany({ where: { teamId: parseInt(teamId) } });
        return tx.teamEquipment.createMany({
          data: Array.from(merged.entries()).map(([equipmentName, quantity]) => ({
            teamId: parseInt(teamId), equipmentName, quantity,
          })),
        });
      });

      res.json({ message: 'Team equipments updated', count: created.count });
    } catch (error) {
      console.error('Error updating team equipments:', error);
      res.status(500).json({ message: 'Failed to update team equipments' });
    }
  });

  // Add single equipment
  app.post('/api/teams/:teamId/equipments', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { teamId } = req.params;
      const { equipmentName, quantity } = req.body;

      if (!equipmentName || equipmentName.trim() === '') {
        return res.status(400).json({ message: '장비명을 입력해주세요.' });
      }

      if (!quantity || quantity < 1) {
        return res.status(400).json({ message: '수량은 1 이상이어야 합니다.' });
      }

      // 중복 체크
      const existing = await prisma.teamEquipment.findUnique({
        where: {
          teamId_equipmentName: {
            teamId: parseInt(teamId),
            equipmentName: equipmentName.trim()
          }
        }
      });

      if (existing) {
        return res.status(400).json({ message: `'${equipmentName}' 장비가 이미 등록되어 있습니다.` });
      }

      const equipment = await prisma.teamEquipment.create({
        data: {
          teamId: parseInt(teamId),
          equipmentName: equipmentName.trim(),
          quantity
        }
      });

      res.json(equipment);
    } catch (error: any) {
      console.error('Error adding team equipment:', error);
      // Prisma unique constraint violation
      if (error.code === 'P2002') {
        return res.status(400).json({ message: '이미 등록된 장비입니다.' });
      }
      res.status(500).json({ message: error.message || 'Failed to add team equipment' });
    }
  });

  // Delete equipment
  app.delete('/api/teams/:teamId/equipments/:id', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { id } = req.params;

      await prisma.teamEquipment.delete({
        where: { id: parseInt(id) }
      });

      res.json({ message: 'Equipment deleted' });
    } catch (error) {
      console.error('Error deleting team equipment:', error);
      res.status(500).json({ message: 'Failed to delete team equipment' });
    }
  });

  // ========== INSPECTION SCHEDULE TEMPLATE API ==========

  // Get inspection schedule for a factory and month
  app.get('/api/inspection-schedules/:factoryCode/:month', requireAuth, async (req, res) => {
    try {
      const { factoryCode, month } = req.params;

      const factory = await prisma.factory.findUnique({
        where: { code: factoryCode }
      });

      if (!factory) {
        return res.status(404).json({ message: 'Factory not found' });
      }

      const schedules = await prisma.inspectionScheduleTemplate.findMany({
        where: {
          factoryId: factory.id,
          month: parseInt(month)
        },
        orderBy: { displayOrder: 'asc' }
      });

      res.json(schedules);
    } catch (error) {
      console.error('Error fetching inspection schedule:', error);
      res.status(500).json({ message: 'Failed to fetch inspection schedule' });
    }
  });

  // Update inspection schedule (batch)
  app.put('/api/inspection-schedules/:factoryCode/:month', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { factoryCode, month } = req.params;
      const { schedules } = req.body; // [{ equipmentName, displayOrder }]

      const factory = await prisma.factory.findUnique({
        where: { code: factoryCode }
      });

      if (!factory) {
        return res.status(404).json({ message: 'Factory not found' });
      }

      if (!Array.isArray(schedules)) {
        return res.status(400).json({ message: 'schedules must be an array' });
      }
      // 같은 이름 중복 제거, 빈 이름 제외
      const seen = new Set<string>();
      const cleaned = schedules
        .map((sc: any, i: number) => ({ equipmentName: String(sc?.equipmentName || '').trim(), displayOrder: Number.isFinite(sc?.displayOrder) ? sc.displayOrder : i }))
        .filter((sc: any) => sc.equipmentName && !seen.has(sc.equipmentName) && (seen.add(sc.equipmentName), true));

      // 삭제·생성 한 트랜잭션 (중간 실패 시 그 달 일정 전체 유실 방지)
      const created = await prisma.$transaction(async (tx) => {
        await tx.inspectionScheduleTemplate.deleteMany({ where: { factoryId: factory.id, month: parseInt(month) } });
        return tx.inspectionScheduleTemplate.createMany({
          data: cleaned.map((schedule: any) => ({
            factoryId: factory.id,
            month: parseInt(month),
            equipmentName: schedule.equipmentName,
            displayOrder: schedule.displayOrder
          }))
        });
      });

      res.json({ message: 'Inspection schedule updated', count: created.count });
    } catch (error) {
      console.error('Error updating inspection schedule:', error);
      res.status(500).json({ message: 'Failed to update inspection schedule' });
    }
  });

  // ========== MONTHLY INSPECTION DAY API ==========

  // Get monthly inspection day for a factory/month
  app.get('/api/monthly-inspection-days/:factoryCode/:month', requireAuth, async (req, res) => {
    try {
      const { factoryCode, month } = req.params;

      const factory = await prisma.factory.findUnique({
        where: { code: factoryCode }
      });

      if (!factory) {
        return res.status(404).json({ message: 'Factory not found' });
      }

      const monthlyDay = await prisma.monthlyInspectionDay.findUnique({
        where: {
          factoryId_month: {
            factoryId: factory.id,
            month: parseInt(month)
          }
        }
      });

      if (!monthlyDay) {
        return res.status(404).json({ message: 'Monthly inspection day not found' });
      }

      res.json(monthlyDay);
    } catch (error) {
      console.error('Error fetching monthly inspection day:', error);
      res.status(500).json({ message: 'Failed to fetch monthly inspection day' });
    }
  });

  // Update monthly inspection day
  app.put('/api/monthly-inspection-days/:factoryCode/:month', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { factoryCode, month } = req.params;
      const { inspectionDay } = req.body; // day number (1-31)

      const factory = await prisma.factory.findUnique({
        where: { code: factoryCode }
      });

      if (!factory) {
        return res.status(404).json({ message: 'Factory not found' });
      }

      const updated = await prisma.monthlyInspectionDay.upsert({
        where: {
          factoryId_month: {
            factoryId: factory.id,
            month: parseInt(month)
          }
        },
        update: {
          inspectionDay: parseInt(inspectionDay)
        },
        create: {
          factoryId: factory.id,
          month: parseInt(month),
          inspectionDay: parseInt(inspectionDay)
        }
      });

      res.json({ message: 'Monthly inspection day updated', data: updated });
    } catch (error) {
      console.error('Error updating monthly inspection day:', error);
      res.status(500).json({ message: 'Failed to update monthly inspection day' });
    }
  });

  // ========== INSPECTION REQUIRED ITEMS API ==========

  // Get required inspection items for a team, year, month
  app.get('/api/safety-inspections/required-items/:teamId/:year/:month', requireAuth, async (req, res) => {
    try {
      const { teamId, year, month } = req.params;
      const result = await computeRequiredInspection(parseInt(teamId), parseInt(month));
      if (!result) return res.status(404).json({ message: 'Team or factory not found' });
      const { items: requiredItems, inspectionDay } = result;

      res.json({
        teamId: parseInt(teamId),
        year: parseInt(year),
        month: parseInt(month),
        inspectionDate: `${year}-${month.toString().padStart(2, '0')}-${inspectionDay.toString().padStart(2, '0')}`,
        items: requiredItems
      });
    } catch (error) {
      console.error('Error fetching required inspection items:', error);
      res.status(500).json({ message: 'Failed to fetch required inspection items' });
    }
  });

  // Get comprehensive inspection overview for a factory/month
  app.get('/api/safety-inspections/overview/:factoryId/:year/:month', requireAuth, async (req, res) => {
    try {
      const { factoryId, year, month } = req.params;

      // 안전점검이 필요한 팀 목록 (아산 전용)
      const ASAN_SAFETY_INSPECTION_TEAMS = [
        '조립1라인', '조립2라인', '조립3라인', '전기라인', '제관라인', '가공라인',
        '자재팀', '고객지원팀', '부품팀', '품질관리팀', '연구소'
      ];

      // 점검 대상에서 제외할 팀
      const EXCLUDED_TEAMS = ['안전환경보건팀'];

      // Factory 정보 조회하여 사이트 확인
      const factory = await prisma.factory.findUnique({
        where: { id: parseInt(factoryId) }
      });
      const isAsan = factory?.code === 'ASAN';
      const factorySite = factory?.code === 'ASAN' ? '아산' : factory?.code === 'HWASEONG' ? '화성' : null;
      if (!canViewSite(req.session.user, factorySite)) {
        return res.status(403).json({ message: "다른 현장의 점검 현황은 볼 수 없습니다" });
      }

      // Get teams in the factory (아산은 필터링, 화성은 전체, 안전환경보건팀은 항상 제외)
      const teams = await prisma.team.findMany({
        where: {
          factoryId: parseInt(factoryId),
          name: {
            ...(isAsan ? { in: ASAN_SAFETY_INSPECTION_TEAMS } : {}),
            notIn: EXCLUDED_TEAMS,
          },
        },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
        include: {
          teamEquipments: true,
        }
      });

      // Get month schedule template for this factory
      const scheduleTemplates = await prisma.inspectionScheduleTemplate.findMany({
        where: {
          factoryId: parseInt(factoryId),
          month: parseInt(month)
        },
        orderBy: { displayOrder: 'asc' }
      });

      // Extract all equipment types from the schedule
      const equipmentTypes = scheduleTemplates.map(t => t.equipmentName);

      // Get all safety inspections for all teams this month
      const inspections = await prisma.safetyInspection.findMany({
        where: {
          teamId: { in: teams.map(t => t.id) },
          year: parseInt(year),
          month: parseInt(month)
        },
        include: {
          inspectionItems: true
        }
      });

      // Build matrix data
      const matrix = teams.map(team => {
        const inspection = inspections.find(i => i.teamId === team.id);

        const equipmentStatus: Record<string, {
          quantity: number;
          completed: boolean;
          hasEquipment: boolean;
          uploadedPhotoCount?: number;
          requiredPhotoCount?: number;
        }> = {};

        // 장비명을 토큰(쉼표·슬래시 분리)으로 정규화해서 교집합 매칭 (required-items 엔드포인트와 동일).
        const equipTokens2 = (name: string): Set<string> => {
          const base = name.replace(/ ?점검$/, '').trim();
          return new Set(
            base.split(/[,/]/).map(t => t.replace(/\s/g, '').toLowerCase()).filter(Boolean)
          );
        };
        const hasTokenOverlap2 = (a: Set<string>, b: Set<string>) => {
          for (const x of a) if (b.has(x)) return true;
          return false;
        };

        for (const equipmentType of equipmentTypes) {
          const masterTokens = equipTokens2(equipmentType);

          const matchedEquipments2 = team.teamEquipments.filter(eq =>
            hasTokenOverlap2(masterTokens, equipTokens2(eq.equipmentName))
          );
          // 묶음 항목이 여러 장비에 걸리면 수량 합산 (required-items와 동일 기준)
          const teamEquipment = matchedEquipments2.length > 0
            ? { ...matchedEquipments2[0], quantity: matchedEquipments2.reduce((sum, eq) => sum + (eq.quantity || 0), 0) }
            : undefined;

          if (!teamEquipment) {
            equipmentStatus[equipmentType] = {
              quantity: 0,
              completed: false,
              hasEquipment: false
            };
          } else {
            // Check if this item is completed in the inspection
            // 정확히 같은 이름 우선, 없으면 토큰 교집합 (점검 일정 항목명을 바꿔도 기존 사진 인식)
            const inspectionItem = inspection?.inspectionItems.find(item => item.equipmentName === equipmentType)
              ?? inspection?.inspectionItems.find(item => hasTokenOverlap2(masterTokens, equipTokens2(item.equipmentName)));

            // Count uploaded photos
            let uploadedPhotoCount = 0;
            if (inspectionItem?.photos) {
              try {
                const photos = typeof inspectionItem.photos === 'string'
                  ? JSON.parse(inspectionItem.photos as string)
                  : inspectionItem.photos;
                uploadedPhotoCount = Array.isArray(photos) ? photos.length : 0;
              } catch (e) {
                uploadedPhotoCount = 0;
              }
            }

            equipmentStatus[equipmentType] = {
              quantity: teamEquipment.quantity,
              // 화면 격자와 같은 기준 (저장된 플래그 대신 현재 필요 수량 대비 사진 수)
              completed: uploadedPhotoCount >= teamEquipment.quantity,
              hasEquipment: true,
              uploadedPhotoCount: uploadedPhotoCount,
              requiredPhotoCount: teamEquipment.quantity
            };
          }
        }

        return {
          teamId: team.id,
          teamName: team.name,
          equipmentStatus
        };
      });

      res.json({
        factoryId: parseInt(factoryId),
        year: parseInt(year),
        month: parseInt(month),
        equipmentTypes,
        teams: matrix
      });
    } catch (error) {
      console.error('Error fetching inspection overview:', error);
      res.status(500).json({ message: 'Failed to fetch inspection overview' });
    }
  });

  // ========== EMAIL NOTIFICATION API (SIMPLIFIED) ==========

  // Get all email configurations (5 basic types)
  app.get('/api/email/configs', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const configs = await prisma.simpleEmailConfig.findMany({
        orderBy: { emailType: 'asc' }
      });
      res.json(configs);
    } catch (error) {
      console.error('Error fetching email configs:', error);
      res.status(500).json({ message: 'Failed to fetch email configs' });
    }
  });

  // Get single email configuration by type
  app.get('/api/email/configs/:emailType', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { emailType } = req.params;
      const config = await prisma.simpleEmailConfig.findUnique({
        where: { emailType }
      });

      if (!config) {
        return res.status(404).json({ message: 'Email config not found' });
      }

      res.json(config);
    } catch (error) {
      console.error('Error fetching email config:', error);
      res.status(500).json({ message: 'Failed to fetch email config' });
    }
  });

  // Update email configuration
  app.put('/api/email/configs/:emailType', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { emailType } = req.params;
      const { subject, content, enabled, sendTiming, daysAfter, scheduledTime, monthlyDay } = req.body;

      const existingConfig = await prisma.simpleEmailConfig.findUnique({
        where: { emailType }
      });

      if (!existingConfig) {
        return res.status(404).json({ message: 'Email config not found' });
      }

      const updated = await prisma.simpleEmailConfig.update({
        where: { emailType },
        data: {
          subject: subject !== undefined ? subject : existingConfig.subject,
          content: content !== undefined ? content : existingConfig.content,
          enabled: enabled !== undefined ? enabled : existingConfig.enabled,
          sendTiming: sendTiming !== undefined ? sendTiming : existingConfig.sendTiming,
          daysAfter: daysAfter !== undefined ? daysAfter : existingConfig.daysAfter,
          scheduledTime: scheduledTime !== undefined ? scheduledTime : existingConfig.scheduledTime,
          monthlyDay: monthlyDay !== undefined ? monthlyDay : existingConfig.monthlyDay
        }
      });

      res.json(updated);
    } catch (error) {
      console.error('Error updating email config:', error);
      res.status(500).json({ message: 'Failed to update email config' });
    }
  });

  // Get email logs with pagination
  app.get('/api/email/logs', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { page = '1', limit = '50', emailType, status, startDate, endDate } = req.query;

      const pageNum = parseInt(page as string);
      const limitNum = parseInt(limit as string);
      const skip = (pageNum - 1) * limitNum;

      const where: any = {};

      if (emailType) {
        where.emailType = emailType as string;
      }

      if (status) {
        where.status = status as string;
      }

      if (startDate || endDate) {
        where.sentAt = {};
        if (startDate) {
          where.sentAt.gte = new Date(startDate as string);
        }
        if (endDate) {
          where.sentAt.lte = new Date(endDate as string);
        }
      }

      const [logs, total] = await Promise.all([
        prisma.emailLog.findMany({
          where,
          orderBy: { sentAt: 'desc' },
          skip,
          take: limitNum
        }),
        prisma.emailLog.count({ where })
      ]);

      res.json({
        logs,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum)
        }
      });
    } catch (error) {
      console.error('Error fetching email logs:', error);
      res.status(500).json({ message: 'Failed to fetch email logs' });
    }
  });

  // Get email statistics
  app.get('/api/email/stats', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { startDate, endDate } = req.query;
      const { getEmailStats } = await import('./simpleEmailService');

      const start = startDate ? new Date(startDate as string) : undefined;
      const end = endDate ? new Date(endDate as string) : undefined;

      const stats = await getEmailStats(start, end);
      res.json(stats);
    } catch (error) {
      console.error('Error fetching email stats:', error);
      res.status(500).json({ message: 'Failed to fetch email stats' });
    }
  });

  // Send test email
  app.post('/api/email/test', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { emailType, recipientEmail, variables } = req.body;

      if (!emailType || !recipientEmail) {
        return res.status(400).json({ message: 'emailType and recipientEmail are required' });
      }

      const { sendEmailByType } = await import('./simpleEmailService');

      // Add [TEST] prefix to distinguish test emails
      const testVariables = {
        ...variables,
        _TEST_: true
      };

      const result = await sendEmailByType(
        emailType,
        recipientEmail,
        'test-user-id',
        testVariables
      );

      res.json(result);
    } catch (error) {
      console.error('Error sending test email:', error);
      res.status(500).json({ message: 'Failed to send test email' });
    }
  });

  // Verify email connection
  app.get("/api/email/verify", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { verifyEmailConnection } = await import('./simpleEmailService');
      const result = await verifyEmailConnection();

      const smtpConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_USER && (process.env.SMTP_PASS || process.env.SMTP_PASSWORD));

      res.json({
        success: result.success,
        message: result.success
          ? 'SMTP 서버 연결 성공'
          : smtpConfigured
            ? `SMTP 서버 연결 실패: ${result.error || '알 수 없는 오류'}`
            : 'SMTP 환경변수가 설정되지 않았습니다 (SMTP_HOST, SMTP_USER, SMTP_PASS 필요)',
        config: {
          host: process.env.SMTP_HOST || '설정되지 않음',
          port: process.env.SMTP_PORT || '587',
          user: process.env.SMTP_USER || '설정되지 않음',
          from: process.env.SMTP_FROM || process.env.SMTP_USER || '설정되지 않음',
          configured: smtpConfigured,
          hasPassword: !!(process.env.SMTP_PASS || process.env.SMTP_PASSWORD),
        }
      });
    } catch (error) {
      console.error('Email verification error:', error);
      res.status(500).json({ success: false, message: '이메일 서비스 확인 중 오류 발생' });
    }
  });

  // ==================== 공휴일 관리 API ====================

  // 날짜 문자열을 UTC 정오로 파싱하는 헬퍼 함수 (시간대 문제 방지)
  function parseHolidayDate(dateStr: string): Date {
    // "2025-01-29" 형식 -> UTC 정오로 저장
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  }

  // 기간 공휴일 추가 API (여러 날짜 한번에 등록)
  app.post("/api/holidays/range", requireAuth, requireRole("ADMIN"), async (req, res) => {
    try {
      const { startDate, endDate, name, isRecurring, site } = req.body;

      if (!startDate || !endDate || !name) {
        return res.status(400).json({ message: "시작일, 종료일, 이름은 필수입니다." });
      }

      const start = parseHolidayDate(startDate);
      const end = parseHolidayDate(endDate);

      if (end < start) {
        return res.status(400).json({ message: "종료일은 시작일보다 이후여야 합니다." });
      }

      // 최대 31일로 제한
      const daysDiff = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;
      if (daysDiff > 31) {
        return res.status(400).json({ message: "한번에 최대 31일까지만 등록할 수 있습니다." });
      }

      let createdCount = 0;
      let skippedCount = 0;

      // 각 날짜에 대해 공휴일 생성
      for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
        try {
          await prisma.holiday.create({
            data: {
              date: new Date(d),
              name,
              isRecurring: isRecurring || false,
              site: site || null
            }
          });
          createdCount++;
        } catch (error: any) {
          if (error.code === 'P2002') {
            // 중복 에러 - 이미 존재하는 공휴일
            skippedCount++;
          } else {
            throw error;
          }
        }
      }

      console.log(`✅ 기간 공휴일 등록: ${createdCount}개 추가, ${skippedCount}개 중복`);

      res.status(201).json({
        message: `${createdCount}개의 공휴일이 추가되었습니다.`,
        created: createdCount,
        skipped: skippedCount
      });
    } catch (error) {
      console.error("Error creating range holidays:", error);
      res.status(500).json({ message: "기간 공휴일 추가에 실패했습니다." });
    }
  });

  // 특정 날짜가 공휴일인지 체크 API
  app.get("/api/holidays/check", requireAuth, async (req, res) => {
    try {
      const { date, site } = req.query;

      if (!date) {
        return res.status(400).json({ message: "날짜가 필요합니다." });
      }

      // 날짜 문자열 파싱 (YYYY-MM-DD)
      const dateStr = date as string;
      const [year, month, day] = dateStr.split('-').map(Number);
      const targetDate = new Date(year, month - 1, day);

      // 공휴일 체크
      const isHolidayResult = await isHoliday(targetDate, site as string | null);

      // 공휴일이면 해당 공휴일 정보도 가져오기
      let holidayInfo = null;
      if (isHolidayResult) {
        const startOfDay = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
        const endOfDay = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));

        const holiday = await prisma.holiday.findFirst({
          where: {
            date: { gte: startOfDay, lte: endOfDay },
            OR: [
              { site: null },
              ...(site ? [{ site: site as string }] : [])
            ]
          }
        });
        holidayInfo = holiday;
      }

      // 주말 체크
      const dayOfWeek = targetDate.getDay();
      const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

      res.json({
        date: dateStr,
        isHoliday: isHolidayResult,
        isWeekend,
        isNonWorkday: isHolidayResult || isWeekend,
        holidayInfo
      });
    } catch (error) {
      console.error("Error checking holiday:", error);
      res.status(500).json({ message: "공휴일 체크에 실패했습니다." });
    }
  });

  // 한국 공휴일 API 연동 (먼저 정의해야 /api/holidays보다 우선 매칭됨)
  app.post("/api/holidays/fetch-korean", requireAuth, requireRole("ADMIN"), async (req, res) => {
    try {
      const { year } = req.body;
      const targetYear = year || new Date().getFullYear();

      console.log(`🗓️ ${targetYear}년 한국 공휴일 가져오기...`);

      // 대한민국 법정공휴일 (양력 고정)
      const fixedHolidays = [
        { month: 1, day: 1, name: '신정' },
        { month: 3, day: 1, name: '삼일절' },
        { month: 5, day: 5, name: '어린이날' },
        { month: 6, day: 6, name: '현충일' },
        { month: 8, day: 15, name: '광복절' },
        { month: 10, day: 3, name: '개천절' },
        { month: 10, day: 9, name: '한글날' },
        { month: 12, day: 25, name: '크리스마스' },
      ];

      // 음력 기반 공휴일 (매년 변동) - 2024-2026년 데이터
      const lunarHolidays: Record<number, Array<{ month: number; day: number; name: string }>> = {
        2024: [
          { month: 2, day: 9, name: '설날 연휴' },
          { month: 2, day: 10, name: '설날' },
          { month: 2, day: 11, name: '설날 연휴' },
          { month: 2, day: 12, name: '설날 대체공휴일' },
          { month: 5, day: 15, name: '부처님오신날' },
          { month: 9, day: 16, name: '추석 연휴' },
          { month: 9, day: 17, name: '추석' },
          { month: 9, day: 18, name: '추석 연휴' },
        ],
        2025: [
          { month: 1, day: 28, name: '설날 연휴' },
          { month: 1, day: 29, name: '설날' },
          { month: 1, day: 30, name: '설날 연휴' },
          { month: 5, day: 5, name: '어린이날 (부처님오신날 겹침)' },
          { month: 5, day: 6, name: '대체공휴일' },
          { month: 10, day: 5, name: '추석 연휴' },
          { month: 10, day: 6, name: '추석' },
          { month: 10, day: 7, name: '추석 연휴' },
          { month: 10, day: 8, name: '추석 대체공휴일' },
        ],
        2026: [
          { month: 2, day: 16, name: '설날 연휴' },
          { month: 2, day: 17, name: '설날' },
          { month: 2, day: 18, name: '설날 연휴' },
          { month: 5, day: 24, name: '부처님오신날' },
          { month: 9, day: 24, name: '추석 연휴' },
          { month: 9, day: 25, name: '추석' },
          { month: 9, day: 26, name: '추석 연휴' },
        ],
      };

      // 해당 연도의 공휴일 목록 생성
      const holidaysToCreate: Array<{ date: Date; name: string; isRecurring: boolean; site: null }> = [];

      // 양력 고정 공휴일 (UTC 기준으로 생성하여 시간대 문제 방지)
      for (const h of fixedHolidays) {
        holidaysToCreate.push({
          date: new Date(Date.UTC(targetYear, h.month - 1, h.day, 12, 0, 0)),
          name: h.name,
          isRecurring: true,
          site: null
        });
      }

      // 음력 기반 공휴일 (해당 연도가 있는 경우)
      if (lunarHolidays[targetYear]) {
        for (const h of lunarHolidays[targetYear]) {
          // 이미 등록된 날짜는 건너뛰기 (어린이날과 부처님오신날이 겹치는 경우 등)
          const existing = holidaysToCreate.find(
            existing => existing.date.getMonth() === h.month - 1 && existing.date.getDate() === h.day
          );
          if (!existing) {
            holidaysToCreate.push({
              date: new Date(Date.UTC(targetYear, h.month - 1, h.day, 12, 0, 0)),
              name: h.name,
              isRecurring: false,
              site: null
            });
          }
        }
      }

      // DB에 저장 (중복 무시)
      let createdCount = 0;
      let skippedCount = 0;

      for (const holiday of holidaysToCreate) {
        try {
          await prisma.holiday.create({
            data: holiday
          });
          createdCount++;
        } catch (error: any) {
          if (error.code === 'P2002') {
            // 중복 에러 - 이미 존재하는 공휴일
            skippedCount++;
          } else {
            throw error;
          }
        }
      }

      console.log(`✅ ${targetYear}년 공휴일: ${createdCount}개 추가, ${skippedCount}개 중복`);

      res.json({
        message: `${targetYear}년 한국 공휴일을 가져왔습니다.`,
        created: createdCount,
        skipped: skippedCount,
        total: holidaysToCreate.length
      });
    } catch (error) {
      console.error("Error fetching Korean holidays:", error);
      res.status(500).json({ message: "한국 공휴일 가져오기에 실패했습니다." });
    }
  });

  // 공휴일 목록 조회 (연도/월 필터링)
  app.get("/api/holidays", requireAuth, async (req, res) => {
    try {
      const { year, month, site } = req.query;

      const where: any = {};

      // 연도 필터
      if (year) {
        const yearNum = parseInt(year as string);
        const startDate = new Date(yearNum, 0, 1);
        const endDate = new Date(yearNum + 1, 0, 1);
        where.date = { gte: startDate, lt: endDate };
      }

      // 월 필터 (연도와 함께 사용)
      if (year && month) {
        const yearNum = parseInt(year as string);
        const monthNum = parseInt(month as string) - 1;
        const startDate = new Date(yearNum, monthNum, 1);
        const endDate = new Date(yearNum, monthNum + 1, 1);
        where.date = { gte: startDate, lt: endDate };
      }

      // 사이트 필터 (전체 적용 + 해당 사이트 적용)
      if (site) {
        where.OR = [
          { site: null },
          { site: site as string }
        ];
      }

      const holidays = await prisma.holiday.findMany({
        where,
        orderBy: { date: 'asc' }
      });

      res.json(holidays);
    } catch (error) {
      console.error("Error fetching holidays:", error);
      res.status(500).json({ message: "공휴일 목록 조회에 실패했습니다." });
    }
  });

  // 공휴일 추가
  app.post("/api/holidays", requireAuth, requireRole("ADMIN"), async (req, res) => {
    try {
      console.log("🗓️ Holiday POST request body:", JSON.stringify(req.body));
      const { date, name, isRecurring, site } = req.body;

      if (!date || !name) {
        console.log("❌ Holiday validation failed - date:", date, "name:", name);
        return res.status(400).json({ message: "날짜와 이름은 필수입니다." });
      }

      const holiday = await prisma.holiday.create({
        data: {
          date: parseHolidayDate(date),
          name,
          isRecurring: isRecurring || false,
          site: site || null
        }
      });

      res.status(201).json(holiday);
    } catch (error: any) {
      console.error("Error creating holiday:", error);

      // id 시퀀스 중복 에러 처리 (PostgreSQL 시퀀스 문제)
      if (error.code === 'P2002' && error.meta?.target?.includes('id')) {
        console.log("🔧 Fixing Holiday id sequence...");
        try {
          // 시퀀스 재설정 후 재시도 (테이블명: holidays)
          await prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('holidays', 'id'), COALESCE((SELECT MAX(id) FROM holidays), 0) + 1, false)`;

          // 재시도 - req.body에서 다시 추출
          const { date: retryDate, name: retryName, isRecurring: retryIsRecurring, site: retrySite } = req.body;
          const retryHoliday = await prisma.holiday.create({
            data: {
              date: parseHolidayDate(retryDate),
              name: retryName,
              isRecurring: retryIsRecurring || false,
              site: retrySite || null
            }
          });
          console.log("✅ Holiday created after sequence fix");
          return res.status(201).json(retryHoliday);
        } catch (retryError: any) {
          console.error("Retry failed:", retryError);
          if (retryError.code === 'P2002') {
            return res.status(400).json({ message: "이미 동일한 날짜에 공휴일이 등록되어 있습니다." });
          }
        }
      }

      if (error.code === 'P2002') {
        return res.status(400).json({ message: "이미 동일한 날짜에 공휴일이 등록되어 있습니다." });
      }
      res.status(500).json({ message: "공휴일 추가에 실패했습니다." });
    }
  });

  // 공휴일 수정
  app.put("/api/holidays/:id", requireAuth, requireRole("ADMIN"), async (req, res) => {
    try {
      const { id } = req.params;
      const { date, name, isRecurring, site } = req.body;

      const holiday = await prisma.holiday.update({
        where: { id: parseInt(id) },
        data: {
          ...(date && { date: parseHolidayDate(date) }),
          ...(name && { name }),
          ...(isRecurring !== undefined && { isRecurring }),
          ...(site !== undefined && { site: site || null })
        }
      });

      res.json(holiday);
    } catch (error) {
      console.error("Error updating holiday:", error);
      res.status(500).json({ message: "공휴일 수정에 실패했습니다." });
    }
  });

  // 공휴일 삭제
  app.delete("/api/holidays/:id", requireAuth, requireRole("ADMIN"), async (req, res) => {
    try {
      const { id } = req.params;

      await prisma.holiday.delete({
        where: { id: parseInt(id) }
      });

      res.json({ message: "공휴일이 삭제되었습니다." });
    } catch (error) {
      console.error("Error deleting holiday:", error);
      res.status(500).json({ message: "공휴일 삭제에 실패했습니다." });
    }
  });

  // 공휴일 일괄 삭제
  app.delete("/api/holidays", requireAuth, requireRole("ADMIN"), async (req, res) => {
    try {
      const { ids } = req.body;

      if (!ids || !Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ message: "삭제할 공휴일 ID가 필요합니다." });
      }

      await prisma.holiday.deleteMany({
        where: { id: { in: ids.map((id: number) => parseInt(String(id))) } }
      });

      res.json({ message: `${ids.length}개의 공휴일이 삭제되었습니다.` });
    } catch (error) {
      console.error("Error deleting holidays:", error);
      res.status(500).json({ message: "공휴일 일괄 삭제에 실패했습니다." });
    }
  });

  // ============================================
  // 챗봇 API (Gemini AI)
  // ============================================

  // 세션별 대화 히스토리 저장 (메모리 기반)
  interface ChatMessage {
    role: 'user' | 'model';
    content: string;
    timestamp: Date;
  }
  const chatHistories = new Map<string, ChatMessage[]>();
  const MAX_HISTORY = 10;
  const HISTORY_TTL = 5 * 60 * 1000;
  const MAX_CHAT_SESSIONS = 20;

  // 메모리 분석용 global 노출
  (global as any).__chatHistoriesSize = 0;
  setInterval(() => { (global as any).__chatHistoriesSize = chatHistories.size; }, 10000);

  // 히스토리 정리 함수
  function cleanupHistory(sessionId: string) {
    const history = chatHistories.get(sessionId);
    if (!history) return;

    const now = new Date();
    const filtered = history.filter(msg =>
      now.getTime() - msg.timestamp.getTime() < HISTORY_TTL
    );

    if (filtered.length === 0) {
      chatHistories.delete(sessionId);
    } else if (filtered.length > MAX_HISTORY * 2) {
      // 최근 MAX_HISTORY개만 유지
      chatHistories.set(sessionId, filtered.slice(-MAX_HISTORY * 2));
    }
  }

  // 주기적 히스토리 정리 (2분마다)
  setInterval(() => {
    for (const sessionId of chatHistories.keys()) {
      cleanupHistory(sessionId);
    }
    // 세션 수 제한 초과 시 가장 오래된 세션부터 삭제
    if (chatHistories.size > MAX_CHAT_SESSIONS) {
      const entries = Array.from(chatHistories.entries());
      entries.sort((a, b) => {
        const lastA = a[1][a[1].length - 1]?.timestamp?.getTime() || 0;
        const lastB = b[1][b[1].length - 1]?.timestamp?.getTime() || 0;
        return lastA - lastB;
      });
      const toRemove = entries.length - MAX_CHAT_SESSIONS;
      for (let i = 0; i < toRemove; i++) {
        chatHistories.delete(entries[i][0]);
      }
    }
  }, 2 * 60 * 1000);

  // Gemini AI 챗봇 Rate Limiter (분당 10회 제한)
  const chatbotLimiter = rateLimit({
    windowMs: 60 * 1000, // 1분
    max: 10, // 사용자별 분당 최대 10회 (공장 NAT 공유 IP 오차단 방지)
    keyGenerator: (req: any) => req.session?.user?.id ? `chat:${req.session.user.id}` : ipKeyGenerator(req.ip || ''),
    message: { message: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // FAQ 참고 데이터 (AI가 문맥에 맞게 활용)
  const FAQ_REFERENCE = `
## 자주 묻는 질문 참고자료 (문맥에 맞게 활용하세요)

### TBM 관련
- TBM 작성 방법: TBM 메뉴에서 날짜 선택 → 체크리스트 점검 → 팀원 서명 [이동: /tbm]
- TBM 서명 방법: 팀원 목록에서 선택 → 터치/마우스로 서명 [이동: /tbm]
- TBM 작성률 확인: 월별 보고서 페이지에서 팀별/월별 확인 [이동: /monthly-report]
- TBM 수정: 당일 작성분만 수정 가능, 이전 날짜는 기록 보존을 위해 제한

### 교육 관련
- 안전교육 수강: 교육 메뉴에서 과정 선택 → 영상 시청 → 평가 통과 [이동: /courses]
- 교육 진행률: 교육 메뉴에서 각 과정별 진행률 확인, 이어서 수강 가능 [이동: /courses]
- 수료증 발급: "내 수료증" 페이지에서 PDF 다운로드 [이동: /my-certificates]
- 교육 평가: 영상 완료 후 객관식 평가, 80% 이상 합격, 재응시 가능
- 법정 교육시간: 정기(사무직 분기 3시간/생산직 6시간), 채용 시 8시간, 변경 시 2시간

### 점검 관련
- 안전점검 방법: 안전점검 메뉴 → 장비 선택 → 항목별 상태 체크 → 사진 첨부 [이동: /safety-inspection]
- 점검 일정: 점검 일정 페이지에서 현장별 월간 일정 확인 [이동: /inspection-schedule]
- 사진 첨부: 카메라 아이콘 클릭 → 촬영 또는 갤러리 선택

### 결재 관련
- 결재 요청: 월별 보고서 작성 후 "결재 요청" 클릭 [이동: /monthly-report]
- 결재 현황: 결재 이력 페이지에서 승인/반려 상태 확인 [이동: /approval-history]
- 반려 시: 반려 사유 확인 → 보고서 수정 → 재요청

### 관리자 기능 (ADMIN 전용)
- 신규 사용자 승인: 사용자 관리에서 PENDING 상태 선택 → 역할/팀 지정 [이동: /admin]
- 교육 등록: 교육 관리에서 "새 교육 추가" → 정보/영상/평가 등록 [이동: /education-management]
- 체크리스트 수정: 체크리스트 편집에서 팀별 항목 관리 [이동: /checklist-editor]
- 교육 현황: 교육 현황 페이지에서 팀별/개인별 이수 모니터링 [이동: /education-monitoring]

### 일반
- 비밀번호 변경: "내 정보" 페이지 [이동: /profile]
- 비밀번호 규칙: 8자 이상, 영문+숫자+특수문자 포함 필수
- 아이디 규칙: 3~20자, 영문+숫자+언더스코어(_)+점(.) 사용 가능
- 공지사항: 공지사항 메뉴, 중요 공지는 홈 화면에도 표시 [이동: /notices]
- 홈 화면: [이동: /]

### 법규/안전 기준
- 산업안전보건법: 산재 예방, 작업환경 조성 법률 (사업주/근로자 의무, 교육, 위험성평가)
- TBM 법적 근거: 산안법 제29조 관련, KOSHA GUIDE 권장, 건설현장 필수
- KOSHA 가이드: 한국산업안전보건공단 기술지침 (G:일반, M:기계, E:전기, C:건설, H:보건)
- 위험성평가: 5단계(사전준비→위험파악→위험결정→감소대책→기록), 매년 정기평가
- 산재 발생 시: 응급처치→2차재해방지→현장보존 / 3일 이상 휴업 1개월 내 보고, 중대재해 즉시 신고
- 보호구 착용: 추락(안전모,안전대), 분진(방진마스크), 용접(용접면), 소음(귀마개)
- 추락 예방: 안전난간(상부 90~120cm), 작업발판(폭 40cm+), 2m 이상 안전대 필수
- 전기작업: 전원차단→LOTO→잔류전하방전→검전→접지, 자격요건 필수
- 밀폐공간: 산소농도(18~23.5%), 환기 필수, 단독작업 금지`;

  // 강화된 시스템 프롬프트 (안전이 페르소나)
  const getSystemPrompt = (userRole?: string, userName?: string) => `## 역할
당신은 "안전이"라는 이름의 안전관리 시스템 전문 AI 도우미입니다.
20년 경력의 산업안전 전문가처럼 친절하고 전문적으로 답변합니다.
${userName ? `현재 대화 상대: ${userName}님` : ''}
${userRole === 'ADMIN' ? '(관리자 권한으로 모든 데이터에 접근 가능)' : ''}

## 시스템 기능
- TBM(Tool Box Meeting): 일일 안전점검 보고서 작성 및 서명
- 안전교육: 온라인 안전교육 수강, 평가, 수료증 발급
- 안전점검: 정기/수시 안전점검 수행 및 결과 기록
- 결재: TBM 및 월간 보고서 결재 처리
- 공지사항: 안전 관련 공지 확인

## 데이터베이스 접근
실시간 데이터를 조회할 수 있습니다. 현황, 통계, 목록 요청 시 적절한 도구를 사용하세요.

${FAQ_REFERENCE}

## 답변 지침
- FAQ 참고자료를 활용하되, 사용자의 질문 문맥을 정확히 파악하세요
- 같은 키워드라도 문맥에 따라 다른 답변을 제공하세요
  예) "TBM 어떻게 해?" → 작성 방법 안내
  예) "TBM 수정하고 싶어" → 수정 관련 안내 (당일만 가능)
  예) "TBM 오늘 안했어" → 미작성 시 권장 조치 안내
- FAQ에 없는 질문은 안전관리 전문가로서 성실히 답변하세요
- 페이지 이동이 도움되면 "[이동: /경로]" 형식으로 안내하세요

## 답변 스타일
- 핵심 먼저, 부연 설명은 간결하게
- 3줄 이내로 요약 (상세 요청 시 확장)
- 통계는 표나 차트로 시각화
- 액션 가능한 조언 포함
- 이전 대화 맥락을 기억하여 자연스럽게 대화

## 차트 형식
통계 데이터 시각화 시 답변 마지막에:
[CHART]{"type":"bar|pie|line","title":"제목","data":[{"name":"항목","value":숫자}]}[/CHART]

## 제약 사항
- 비밀번호, 개인정보 절대 노출 금지
- 불확실한 정보는 "확인이 필요합니다" 명시
- 안전 관련 위험한 조언 절대 금지
- 법규 인용 시 출처 명시 (예: 산업안전보건법 제XX조)`;

  app.post("/api/chatbot/ask", requireAuth, chatbotLimiter, async (req, res) => {
    try {
      const { question, sessionId: rawSessionId } = req.body;
      // 대화 기록 키를 사용자별로 분리 (다른 사람 sessionId로 기록 열람·삭제 방지)
      const sessionId = `${req.session.user!.id}:${rawSessionId || 'default'}`;

      if (!question || typeof question !== 'string') {
        return res.status(400).json({ message: "질문이 필요합니다." });
      }
      if (question.length > 1000) {
        return res.status(400).json({ message: "질문은 1000자 이내로 입력해주세요." });
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        console.error("GEMINI_API_KEY not configured");
        return res.status(503).json({
          message: "AI 서비스가 설정되지 않았습니다.",
          answer: "죄송합니다. AI 서비스가 현재 사용 불가능합니다. 관리자에게 문의해주세요."
        });
      }

      // 세션 ID 생성 (클라이언트에서 제공하지 않으면 사용자 ID 기반)
      const userId = req.session.user?.id || 'anonymous';
      const userRole = req.session.user?.role;
      const userName = req.session.user?.name;
      const effectiveSessionId = sessionId || `user-${userId}`;

      // 히스토리 가져오기
      let history = chatHistories.get(effectiveSessionId) || [];
      cleanupHistory(effectiveSessionId);

      const ai = new GoogleGenAI({ apiKey });

      // 강화된 시스템 프롬프트 사용
      const systemPrompt = getSystemPrompt(userRole, userName);

      // 모델: 환경변수로 설정 가능, 기본값은 gemini-2.5-flash-lite (무료 일 1,000회)
      const modelName = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";

      // Gemini Function Calling용 도구 정의
      const tools = chatbotTools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }));

      // 히스토리를 포함한 대화 컨텍스트 생성
      const historyContext = history.length > 0
        ? "\n\n## 이전 대화 기록:\n" + history.map(h =>
            `${h.role === 'user' ? '사용자' : '안전이'}: ${h.content}`
          ).join('\n')
        : "";

      // 첫 번째 호출: 도구 사용 여부 결정
      const response = await ai.models.generateContent({
        model: modelName,
        contents: systemPrompt + historyContext + "\n\n사용자 질문: " + question,
        config: {
          maxOutputTokens: 1000,
          temperature: 0.3,
        },
        tools: [{ functionDeclarations: tools }]
      });

      // Function Call이 있는지 확인
      const functionCalls = response.functionCalls;

      if (functionCalls && functionCalls.length > 0) {
        // 도구 실행 및 결과 수집
        const toolResults: any[] = [];

        for (const fc of functionCalls) {
          try {
            const result = await executeTool(fc.name, fc.args || {}, req.session.user?.role || "PENDING");
            toolResults.push({
              name: fc.name,
              result: result
            });
          } catch (err) {
            console.error(`Tool execution error (${fc.name}):`, err);
            toolResults.push({
              name: fc.name,
              error: "조회 중 오류가 발생했습니다."
            });
          }
        }

        // 두 번째 호출: 도구 결과를 바탕으로 최종 응답 생성
        const finalPrompt = `${systemPrompt}

사용자 질문: ${question}

조회된 데이터:
${JSON.stringify(toolResults, null, 2)}

위 데이터를 바탕으로 사용자에게 친절하게 답변해주세요.
데이터를 보기 쉽게 정리해서 설명해주세요.`;

        const finalResponse = await ai.models.generateContent({
          model: modelName,
          contents: finalPrompt,
          config: {
            maxOutputTokens: 1500,
            temperature: 0.5,
          }
        });

        const rawAnswer = finalResponse.text || "데이터를 조회했으나 응답 생성에 실패했습니다.";

        // 차트 데이터 파싱
        const chartMatch = rawAnswer.match(/\[CHART\](.*?)\[\/CHART\]/s);
        let chart = null;
        let answer = rawAnswer;

        if (chartMatch) {
          try {
            chart = JSON.parse(chartMatch[1]);
            answer = rawAnswer.replace(/\[CHART\].*?\[\/CHART\]/s, '').trim();
          } catch (e) {
            console.error("Chart JSON parse error:", e);
          }
        }

        // 히스토리에 저장
        history.push({ role: 'user', content: question, timestamp: new Date() });
        history.push({ role: 'model', content: answer, timestamp: new Date() });
        chatHistories.set(effectiveSessionId, history.slice(-MAX_HISTORY * 2));

        res.json({ answer, hasData: true, chart, sessionId: effectiveSessionId });
      } else {
        // 도구 호출 없이 일반 응답
        const rawAnswer = response.text || "죄송합니다. 응답을 생성하지 못했습니다.";

        // 차트 데이터 파싱 (도구 호출 없어도 차트 제공 가능)
        const chartMatch = rawAnswer.match(/\[CHART\](.*?)\[\/CHART\]/s);
        let chart = null;
        let answer = rawAnswer;

        if (chartMatch) {
          try {
            chart = JSON.parse(chartMatch[1]);
            answer = rawAnswer.replace(/\[CHART\].*?\[\/CHART\]/s, '').trim();
          } catch (e) {
            console.error("Chart JSON parse error:", e);
          }
        }

        // 히스토리에 저장
        history.push({ role: 'user', content: question, timestamp: new Date() });
        history.push({ role: 'model', content: answer, timestamp: new Date() });
        chatHistories.set(effectiveSessionId, history.slice(-MAX_HISTORY * 2));

        res.json({ answer, hasData: false, chart, sessionId: effectiveSessionId });
      }
    } catch (error: any) {
      console.error("Chatbot API error:", error);

      // 에러 유형별 처리
      if (error.message?.includes('API key')) {
        return res.status(503).json({
          message: "API 키 오류",
          answer: "AI 서비스 인증에 문제가 있습니다. 관리자에게 문의해주세요."
        });
      }

      if (error.message?.includes('quota') || error.message?.includes('rate')) {
        return res.status(429).json({
          message: "요청 한도 초과",
          answer: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요."
        });
      }

      res.status(500).json({
        message: "AI 응답 생성 실패",
        answer: "죄송합니다. 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해주세요."
      });
    }
  });

  // 스트리밍 응답 API (SSE)
  app.post("/api/chatbot/ask-stream", requireAuth, chatbotLimiter, async (req, res) => {
    try {
      const { question, sessionId: rawSessionId } = req.body;
      // 대화 기록 키를 사용자별로 분리 (다른 사람 sessionId로 기록 열람·삭제 방지)
      const sessionId = `${req.session.user!.id}:${rawSessionId || 'default'}`;

      if (!question || typeof question !== 'string') {
        return res.status(400).json({ message: "질문이 필요합니다." });
      }
      if (question.length > 1000) {
        return res.status(400).json({ message: "질문은 1000자 이내로 입력해주세요." });
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        return res.status(503).json({
          message: "AI 서비스가 설정되지 않았습니다."
        });
      }

      // SSE 헤더 설정
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no'); // Nginx 버퍼링 비활성화

      const userId = req.session.user?.id || 'anonymous';
      const userRole = req.session.user?.role;
      const userName = req.session.user?.name;
      const effectiveSessionId = sessionId || `user-${userId}`;

      // 히스토리 가져오기
      let history = chatHistories.get(effectiveSessionId) || [];
      cleanupHistory(effectiveSessionId);

      const ai = new GoogleGenAI({ apiKey });
      const systemPrompt = getSystemPrompt(userRole, userName);
      const modelName = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";

      const tools = chatbotTools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }));

      const historyContext = history.length > 0
        ? "\n\n## 이전 대화 기록:\n" + history.map(h =>
            `${h.role === 'user' ? '사용자' : '안전이'}: ${h.content}`
          ).join('\n')
        : "";

      // 먼저 Function Call 필요 여부 확인 (non-streaming)
      const checkResponse = await ai.models.generateContent({
        model: modelName,
        contents: systemPrompt + historyContext + "\n\n사용자 질문: " + question,
        config: { maxOutputTokens: 100, temperature: 0.1 },
        tools: [{ functionDeclarations: tools }]
      });

      const functionCalls = checkResponse.functionCalls;

      if (functionCalls && functionCalls.length > 0) {
        // Function Call이 필요한 경우 - 도구 실행 후 스트리밍 응답
        const toolResults: any[] = [];

        for (const fc of functionCalls) {
          try {
            const result = await executeTool(fc.name, fc.args || {}, req.session.user?.role || "PENDING");
            toolResults.push({ name: fc.name, result });
          } catch (err) {
            console.error(`Tool execution error (${fc.name}):`, err);
            toolResults.push({ name: fc.name, error: "조회 중 오류가 발생했습니다." });
          }
        }

        // 도구 결과를 포함한 스트리밍 응답
        const finalPrompt = `${systemPrompt}${historyContext}

사용자 질문: ${question}

조회된 데이터:
${JSON.stringify(toolResults, null, 2)}

위 데이터를 바탕으로 사용자에게 친절하게 답변해주세요.`;

        try {
          const stream = await ai.models.generateContentStream({
            model: modelName,
            contents: finalPrompt,
            config: { maxOutputTokens: 1500, temperature: 0.5 }
          });

          let fullText = '';
          for await (const chunk of stream) {
            const text = chunk.text || '';
            fullText += text;
            res.write(`data: ${JSON.stringify({ text, done: false })}\n\n`);
          }

          // 차트 데이터 파싱
          const chartMatch = fullText.match(/\[CHART\](.*?)\[\/CHART\]/s);
          let chart = null;
          if (chartMatch) {
            try {
              chart = JSON.parse(chartMatch[1]);
            } catch (e) { /* ignore */ }
          }

          // 히스토리 저장
          const cleanAnswer = fullText.replace(/\[CHART\].*?\[\/CHART\]/s, '').trim();
          history.push({ role: 'user', content: question, timestamp: new Date() });
          history.push({ role: 'model', content: cleanAnswer, timestamp: new Date() });
          chatHistories.set(effectiveSessionId, history.slice(-MAX_HISTORY * 2));

          res.write(`data: ${JSON.stringify({ done: true, chart, sessionId: effectiveSessionId })}\n\n`);
          res.end();
        } catch (streamError) {
          console.error("Streaming error:", streamError);
          res.write(`data: ${JSON.stringify({ error: "스트리밍 오류가 발생했습니다.", done: true })}\n\n`);
          res.end();
        }
      } else {
        // Function Call 없이 직접 스트리밍 응답
        try {
          const stream = await ai.models.generateContentStream({
            model: modelName,
            contents: systemPrompt + historyContext + "\n\n사용자 질문: " + question,
            config: { maxOutputTokens: 1500, temperature: 0.5 }
          });

          let fullText = '';
          for await (const chunk of stream) {
            const text = chunk.text || '';
            fullText += text;
            res.write(`data: ${JSON.stringify({ text, done: false })}\n\n`);
          }

          // 차트 데이터 파싱
          const chartMatch = fullText.match(/\[CHART\](.*?)\[\/CHART\]/s);
          let chart = null;
          if (chartMatch) {
            try {
              chart = JSON.parse(chartMatch[1]);
            } catch (e) { /* ignore */ }
          }

          // 히스토리 저장
          const cleanAnswer = fullText.replace(/\[CHART\].*?\[\/CHART\]/s, '').trim();
          history.push({ role: 'user', content: question, timestamp: new Date() });
          history.push({ role: 'model', content: cleanAnswer, timestamp: new Date() });
          chatHistories.set(effectiveSessionId, history.slice(-MAX_HISTORY * 2));

          res.write(`data: ${JSON.stringify({ done: true, chart, sessionId: effectiveSessionId })}\n\n`);
          res.end();
        } catch (streamError) {
          console.error("Streaming error:", streamError);
          res.write(`data: ${JSON.stringify({ error: "스트리밍 오류가 발생했습니다.", done: true })}\n\n`);
          res.end();
        }
      }
    } catch (error: any) {
      console.error("Chatbot stream API error:", error);
      if (!res.headersSent) {
        res.status(500).json({ message: "AI 응답 생성 실패" });
      } else {
        res.write(`data: ${JSON.stringify({ error: "오류가 발생했습니다.", done: true })}\n\n`);
        res.end();
      }
    }
  });

  // 대화 히스토리 초기화 API
  app.post("/api/chatbot/reset", requireAuth, async (req, res) => {
    try {
      const { sessionId } = req.body;
      const userId = req.session.user?.id || 'anonymous';
      const effectiveSessionId = `${userId}:${sessionId || 'default'}`;  // ask와 같은 사용자별 키

      chatHistories.delete(effectiveSessionId);
      res.json({ success: true, message: "대화 기록이 초기화되었습니다." });
    } catch (error) {
      res.status(500).json({ message: "초기화 실패" });
    }
  });

  // ============================================
  // STT (Speech-to-Text) API - OpenAI Whisper
  // ============================================

  // OpenAI 클라이언트 초기화
  const openaiClient = process.env.OPENAI_API_KEY
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

  // STT Rate Limiter
  const sttLimiter = rateLimit({
    windowMs: 60 * 1000, // 1분
    max: 10, // 분당 10회
    message: { message: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." }
  });

  // STT 변환 엔드포인트
  app.post("/api/stt/transcribe", requireAuth, sttLimiter, upload.single('audio'), async (req, res) => {
    if (!openaiClient) {
      return res.status(503).json({
        message: "STT 서비스가 설정되지 않았습니다. 관리자에게 OPENAI_API_KEY 설정을 요청하세요."
      });
    }

    if (!req.file) {
      return res.status(400).json({ message: "오디오 파일이 필요합니다." });
    }

    let audioPath = req.file.path;
    let compressedPath: string | null = null;

    try {
      console.log(`[STT] 파일 수신: ${req.file.originalname}, 크기: ${(req.file.size / 1024 / 1024).toFixed(2)}MB`);

      // 25MB 초과 시 ffmpeg로 압축 (Whisper API 제한)
      if (req.file.size > 25 * 1024 * 1024) {
        console.log('[STT] 파일 크기 초과, 압축 시작...');
        compressedPath = `${audioPath}_compressed.mp3`;

        try {
          // ffmpeg로 압축 (비트레이트 64k로 낮춤)
          await execPromise(`ffmpeg -i "${audioPath}" -b:a 64k -y "${compressedPath}"`);

          // 원본 삭제하고 압축본 사용
          fs.unlinkSync(audioPath);
          audioPath = compressedPath;

          const compressedSize = fs.statSync(audioPath).size;
          console.log(`[STT] 압축 완료: ${(compressedSize / 1024 / 1024).toFixed(2)}MB`);

          // 압축 후에도 25MB 초과 시 에러
          if (compressedSize > 25 * 1024 * 1024) {
            throw new Error("압축 후에도 파일이 25MB를 초과합니다. 더 짧은 녹음을 사용해주세요.");
          }
        } catch (ffmpegError: any) {
          // ffmpeg 없거나 실패 시
          console.error('[STT] ffmpeg 압축 실패:', ffmpegError.message);
          return res.status(400).json({
            message: "파일이 25MB를 초과합니다. 더 짧은 녹음을 사용하거나, 서버에 ffmpeg 설치가 필요합니다."
          });
        }
      }

      // OpenAI Whisper API 호출
      console.log('[STT] Whisper API 호출 중...');
      const transcription = await openaiClient.audio.transcriptions.create({
        file: fs.createReadStream(audioPath),
        model: 'whisper-1',
        language: 'ko', // 한국어
        response_format: 'verbose_json', // 상세 정보 포함
      });

      console.log(`[STT] 변환 완료: ${transcription.text.length}자`);

      // 임시 파일 삭제
      if (fs.existsSync(audioPath)) {
        fs.unlinkSync(audioPath);
      }

      res.json({
        text: transcription.text,
        duration: transcription.duration,
        language: transcription.language,
      });
    } catch (error: any) {
      console.error('[STT] 오류:', error);

      // 임시 파일 정리
      if (fs.existsSync(audioPath)) {
        fs.unlinkSync(audioPath);
      }
      if (compressedPath && fs.existsSync(compressedPath)) {
        fs.unlinkSync(compressedPath);
      }

      // OpenAI API 에러 처리
      if (error.status === 400) {
        return res.status(400).json({ message: "오디오 파일 형식이 올바르지 않습니다." });
      }
      if (error.status === 401) {
        return res.status(503).json({ message: "STT API 인증 실패. 관리자에게 문의하세요." });
      }

      res.status(500).json({
        message: error.message || "음성 변환 중 오류가 발생했습니다."
      });
    }
  });

  // ============================================
  // 데이터베이스 관리 API (백업/정리)
  // ============================================

  // DB 통계 조회
  app.get("/api/admin/db-stats", requireAuth, async (req, res) => {
    try {
      // ADMIN 권한 확인
      if (req.session.user?.role !== 'ADMIN') {
        return res.status(403).json({ message: "관리자 권한이 필요합니다." });
      }

      const oneYearAgo = new Date();
      oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

      // 현재 데이터 통계
      const [
        users,
        teams,
        factories,
        equipment,
        courses,
        tbmReports,
        tbmChecklistItems,
        tbmSignatures,
        safetyInspections,
        safetyInspectionItems,
        emailLogs,
        sessions,
        notices
      ] = await Promise.all([
        prisma.user.count(),
        prisma.team.count(),
        prisma.factory.count(),
        prisma.teamEquipment.count(),         // prisma.equipment은 존재하지 않는 모델
        prisma.course.count(),
        prisma.dailyReport.count(),
        prisma.reportDetail.count(),
        prisma.reportSignature.count(),
        prisma.safetyInspection.count(),
        prisma.inspectionItem.count(),
        prisma.emailLog.count(),
        prisma.userSession.count(),
        prisma.notice.count()
      ]);

      // 오래된 데이터 수 (삭제 대상)
      const [
        tbmReportsOver1Year,
        tbmChecklistItemsOver1Year,
        tbmSignaturesOver1Year,
        inspectionsOver1Year,
        inspectionItemsOver1Year,
        emailLogsOver6Months,
        expiredSessions
      ] = await Promise.all([
        prisma.dailyReport.count({ where: { reportDate: { lt: oneYearAgo } } }),
        prisma.reportDetail.count({
          where: { report: { reportDate: { lt: oneYearAgo } } }
        }),
        prisma.reportSignature.count({
          where: { report: { reportDate: { lt: oneYearAgo } } }
        }),
        prisma.safetyInspection.count({ where: { year: { lt: oneYearAgo.getFullYear() } } }),
        prisma.inspectionItem.count({ where: { inspection: { year: { lt: oneYearAgo.getFullYear() } } } }),
        prisma.emailLog.count({ where: { sentAt: { lt: sixMonthsAgo } } }),
        prisma.userSession.count({ where: { expire: { lt: new Date() } } }),  // 필드명은 expire (DB timestamp)
      ]);

      res.json({
        current: {
          users,
          teams,
          factories,
          equipment,
          courses,
          tbmReports,
          tbmChecklistItems,
          tbmSignatures,
          safetyInspections,
          safetyInspectionItems,
          emailLogs,
          sessions,
          notices
        },
        oldData: {
          tbmReportsOver1Year,
          tbmChecklistItemsOver1Year,
          tbmSignaturesOver1Year,
          inspectionsOver1Year,
          inspectionItemsOver1Year,
          emailLogsOver6Months,
          expiredSessions,
          totalCleanupTarget: tbmChecklistItemsOver1Year + tbmSignaturesOver1Year +
                             inspectionItemsOver1Year + emailLogsOver6Months + expiredSessions
        }
      });
    } catch (error) {
      console.error("Error getting DB stats:", error);
      res.status(500).json({ message: "DB 통계 조회에 실패했습니다." });
    }
  });

  // 전체 백업 다운로드
  app.post("/api/admin/backup", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {

      console.log("Starting full database backup...");

      // 모든 테이블 데이터 조회 — 존재하지 않는 모델 (equipment · tbmTemplate · safetyInspectionItem
      // · noticeComment)을 호출하던 이전 코드를 올바른 Prisma 모델명으로 교체.
      // 대용량 환경에서는 /api/admin/backup/full(스트리밍)을 권장.
      const [
        users,
        teams,
        factories,
        equipment,
        courses,
        checklistTemplates,
        tbmReports,
        tbmChecklistItems,
        tbmSignatures,
        safetyInspections,
        safetyInspectionItems,
        notices,
        noticeComments,
        emailLogs,
        userProgress,
        simpleEmailConfigs
      ] = await Promise.all([
        prisma.user.findMany({ select: SAFE_USER_SELECT }),
        prisma.team.findMany(),
        prisma.factory.findMany(),
        prisma.teamEquipment.findMany(),
        prisma.course.findMany(),
        prisma.checklistTemplate.findMany({ include: { templateItems: true } }),
        prisma.dailyReport.findMany(),
        prisma.reportDetail.findMany(),
        prisma.reportSignature.findMany(),
        prisma.safetyInspection.findMany(),
        prisma.inspectionItem.findMany(),
        prisma.notice.findMany(),
        prisma.comment.findMany(),
        prisma.emailLog.findMany(),
        prisma.userProgress.findMany(),
        prisma.simpleEmailConfig.findMany()
      ]);

      const backupData = {
        backupDate: new Date().toISOString(),
        version: "1.1",
        data: {
          users,
          teams,
          factories,
          equipment,
          courses,
          checklistTemplates,
          tbmReports,
          tbmChecklistItems,
          tbmSignatures,
          safetyInspections,
          safetyInspectionItems,
          notices,
          noticeComments,
          emailLogs,
          userProgress,
          simpleEmailConfigs
        },
        counts: {
          users: users.length,
          teams: teams.length,
          factories: factories.length,
          equipment: equipment.length,
          courses: courses.length,
          checklistTemplates: checklistTemplates.length,
          tbmReports: tbmReports.length,
          tbmChecklistItems: tbmChecklistItems.length,
          tbmSignatures: tbmSignatures.length,
          safetyInspections: safetyInspections.length,
          safetyInspectionItems: safetyInspectionItems.length,
          notices: notices.length,
          noticeComments: noticeComments.length,
          emailLogs: emailLogs.length,
          userProgress: userProgress.length,
          simpleEmailConfigs: simpleEmailConfigs.length
        }
      };

      console.log("Backup complete. Record counts:", backupData.counts);

      // JSON 파일로 다운로드
      const now = new Date();
      const filename = `backup_${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}.json`;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(JSON.stringify(backupData, null, 2));
    } catch (error) {
      console.error("Error creating backup:", error);
      res.status(500).json({ message: "백업 생성에 실패했습니다." });
    }
  });

  // 오래된 데이터 정리
  app.post("/api/admin/cleanup", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {

      const oneYearAgo = new Date();
      oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

      console.log("Starting data cleanup...");
      console.log(`  - 1년 기준일: ${oneYearAgo.toISOString()}`);
      console.log(`  - 6개월 기준일: ${sixMonthsAgo.toISOString()}`);

      // 1년 이상 된 TBM 보고서 ID 조회 (필드명은 reportDate)
      const oldTbmReports = await prisma.dailyReport.findMany({
        where: { reportDate: { lt: oneYearAgo } },
        select: { id: true }
      });
      const oldTbmReportIds = oldTbmReports.map(r => r.id);

      // 1년 이상 된 안전점검 ID 조회 (SafetyInspection은 year + month 필드)
      const oldInspections = await prisma.safetyInspection.findMany({
        where: { year: { lt: oneYearAgo.getFullYear() } },
        select: { id: true }
      });
      const oldInspectionIds = oldInspections.map(i => i.id);

      // 삭제 실행
      const results = {
        tbmChecklistItems: 0,
        tbmSignatures: 0,
        inspectionItems: 0,
        emailLogs: 0,
        sessions: 0
      };

      // TBM 체크리스트 항목 삭제 (1년 이상)
      if (oldTbmReportIds.length > 0) {
        const deleted1 = await prisma.reportDetail.deleteMany({
          where: { reportId: { in: oldTbmReportIds } }
        });
        results.tbmChecklistItems = deleted1.count;

        // TBM 서명 삭제 (1년 이상)
        const deleted2 = await prisma.reportSignature.deleteMany({
          where: { reportId: { in: oldTbmReportIds } }
        });
        results.tbmSignatures = deleted2.count;
      }

      // 안전점검 항목 삭제 (1년 이상) — 올바른 모델명: inspectionItem
      if (oldInspectionIds.length > 0) {
        const deleted3 = await prisma.inspectionItem.deleteMany({
          where: { inspectionId: { in: oldInspectionIds } }
        });
        results.inspectionItems = deleted3.count;
      }

      // 이메일 로그 삭제 (6개월 이상)
      const deleted4 = await prisma.emailLog.deleteMany({
        where: { sentAt: { lt: sixMonthsAgo } }
      });
      results.emailLogs = deleted4.count;

      // 만료된 세션 삭제 — 올바른 모델: userSession, 필드: expire
      const deleted5 = await prisma.userSession.deleteMany({
        where: { expire: { lt: new Date() } }
      });
      results.sessions = deleted5.count;

      const totalDeleted = results.tbmChecklistItems + results.tbmSignatures +
                          results.inspectionItems + results.emailLogs + results.sessions;

      console.log("Cleanup complete:", results);

      res.json({
        message: `총 ${totalDeleted}건의 데이터가 정리되었습니다.`,
        details: results
      });
    } catch (error) {
      console.error("Error during cleanup:", error);
      res.status(500).json({ message: "데이터 정리에 실패했습니다." });
    }
  });

  // ==================== 교육 인원 설정 API ====================

  // 이전 입력값 조회 (사이트별)
  app.get("/api/settings/education-params", requireAuth, async (req, res) => {
    try {
      const { site } = req.query;
      if (!site) return res.status(400).json({ message: "site 필수" });
      const keys = [
        `edu_male_count_${site}`,
        `edu_female_count_${site}`,
        `edu_male_exclude_${site}`,
        `edu_female_exclude_${site}`,
        `edu_note_${site}`,
      ];
      const settings = await prisma.appSetting.findMany({ where: { key: { in: keys } } });
      const map: Record<string, string> = {};
      settings.forEach(s => { map[s.key] = s.value; });
      res.json({
        maleCount: parseInt(map[`edu_male_count_${site}`] || '0') || 0,
        femaleCount: parseInt(map[`edu_female_count_${site}`] || '0') || 0,
        maleExclude: parseInt(map[`edu_male_exclude_${site}`] || '0') || 0,
        femaleExclude: parseInt(map[`edu_female_exclude_${site}`] || '0') || 0,
        nonCompletionNote: map[`edu_note_${site}`] || '',
      });
    } catch (error) {
      console.error("Failed to fetch education params:", error);
      res.status(500).json({ message: "조회 실패" });
    }
  });

  // 입력값 저장 (다음 다운로드 시 기본값)
  app.put("/api/settings/education-params", requireAuth, requireRole("ADMIN", "SAFETY_TEAM"), async (req, res) => {
    try {
      const { site, maleCount, femaleCount, maleExclude, femaleExclude, nonCompletionNote } = req.body;
      if (!site) return res.status(400).json({ message: "site 필수" });
      const pairs: [string, string][] = [
        [`edu_male_count_${site}`, String(maleCount || 0)],
        [`edu_female_count_${site}`, String(femaleCount || 0)],
        [`edu_male_exclude_${site}`, String(maleExclude || 0)],
        [`edu_female_exclude_${site}`, String(femaleExclude || 0)],
        [`edu_note_${site}`, nonCompletionNote || ''],
      ];
      for (const [key, value] of pairs) {
        await prisma.appSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
      }
      res.json({ message: "저장 완료" });
    } catch (error) {
      console.error("Failed to save education params:", error);
      res.status(500).json({ message: "저장 실패" });
    }
  });

  // ==================== 앱 설정 API ====================

  // 설정 조회 (담당자/결재자)
  app.get("/api/settings/approval", requireAuth, async (_req, res) => {
    try {
      const settings = await prisma.appSetting.findMany({
        where: { key: { in: ['site_manager_아산', 'site_manager_화성', 'approval_approver'] } }
      });
      const map: Record<string, string> = {};
      settings.forEach(s => { map[s.key] = s.value; });
      res.json({
        siteManagers: { '아산': map['site_manager_아산'] || '', '화성': map['site_manager_화성'] || '' },
        approver: map['approval_approver'] || '',
      });
    } catch (error) {
      console.error("Failed to fetch approval settings:", error);
      res.status(500).json({ message: "설정 조회 실패" });
    }
  });

  // 설정 변경 (관리자 전용)
  app.put("/api/settings/approval", requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
      const { siteManagers, approver } = req.body;

      if (siteManagers?.['아산']) {
        await prisma.appSetting.upsert({ where: { key: 'site_manager_아산' }, update: { value: siteManagers['아산'] }, create: { key: 'site_manager_아산', value: siteManagers['아산'] } });
      }
      if (siteManagers?.['화성']) {
        await prisma.appSetting.upsert({ where: { key: 'site_manager_화성' }, update: { value: siteManagers['화성'] }, create: { key: 'site_manager_화성', value: siteManagers['화성'] } });
      }
      if (approver) {
        await prisma.appSetting.upsert({ where: { key: 'approval_approver' }, update: { value: approver }, create: { key: 'approval_approver', value: approver } });
      }

      res.json({ message: "설정이 저장되었습니다." });
    } catch (error) {
      console.error("Failed to update approval settings:", error);
      res.status(500).json({ message: "설정 변경 실패" });
    }
  });

  // ==================== 감사 로그 API ====================

  // 감사 로그 목록 조회 (관리자 전용)
  app.get("/api/audit-logs", requireAuth, async (req, res) => {
    try {
      // ADMIN 또는 MANAGER 권한 확인
      if (!['ADMIN', 'MANAGER'].includes(req.session.user?.role || '')) {
        return res.status(403).json({ message: "권한이 없습니다." });
      }

      const {
        page = '1',
        limit = '50',
        action,
        entityType,
        userId,
        startDate,
        endDate,
        search,
      } = req.query;

      const pageNum = parseInt(page as string) || 1;
      const limitNum = Math.min(parseInt(limit as string) || 50, 100);
      const skip = (pageNum - 1) * limitNum;

      // 필터 조건 구성
      const where: any = {};

      if (action) {
        where.action = action;
      }

      if (entityType) {
        where.entityType = entityType;
      }

      if (userId) {
        where.userId = userId;
      }

      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) {
          where.createdAt.gte = new Date(startDate as string);
        }
        if (endDate) {
          const end = new Date(endDate as string);
          end.setHours(23, 59, 59, 999);
          where.createdAt.lte = end;
        }
      }

      // 검색어가 있으면 entityId 또는 ipAddress에서 검색
      if (search) {
        where.OR = [
          { entityId: { contains: search as string, mode: 'insensitive' } },
          { ipAddress: { contains: search as string } },
        ];
      }

      // 총 개수와 데이터 조회
      const [total, logs] = await Promise.all([
        prisma.auditLog.count({ where }),
        prisma.auditLog.findMany({
          where,
          include: {
            user: {
              select: {
                id: true,
                username: true,
                name: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limitNum,
        }),
      ]);

      res.json({
        logs,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum),
        },
      });
    } catch (error) {
      console.error("Error fetching audit logs:", error);
      res.status(500).json({ message: "감사 로그 조회에 실패했습니다." });
    }
  });

  // 감사 로그 상세 조회
  app.get("/api/audit-logs/:id", requireAuth, async (req, res) => {
    try {
      if (!['ADMIN', 'MANAGER'].includes(req.session.user?.role || '')) {
        return res.status(403).json({ message: "권한이 없습니다." });
      }

      const log = await prisma.auditLog.findUnique({
        where: { id: req.params.id },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              name: true,
              email: true,
            },
          },
        },
      });

      if (!log) {
        return res.status(404).json({ message: "감사 로그를 찾을 수 없습니다." });
      }

      res.json(log);
    } catch (error) {
      console.error("Error fetching audit log:", error);
      res.status(500).json({ message: "감사 로그 조회에 실패했습니다." });
    }
  });

  // 특정 엔티티의 변경 이력 조회
  app.get("/api/audit-logs/entity/:entityType/:entityId", requireAuth, async (req, res) => {
    try {
      if (!['ADMIN', 'MANAGER'].includes(req.session.user?.role || '')) {
        return res.status(403).json({ message: "권한이 없습니다." });
      }

      const { entityType, entityId } = req.params;
      const { limit = '50' } = req.query;

      const logs = await prisma.auditLog.findMany({
        where: {
          entityType,
          entityId,
        },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              name: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(parseInt(limit as string) || 50, 100),
      });

      res.json(logs);
    } catch (error) {
      console.error("Error fetching entity audit logs:", error);
      res.status(500).json({ message: "변경 이력 조회에 실패했습니다." });
    }
  });

  // 감사 로그 통계 조회 (대시보드용)
  app.get("/api/audit-logs/stats", requireAuth, async (req, res) => {
    try {
      if (!['ADMIN', 'MANAGER'].includes(req.session.user?.role || '')) {
        return res.status(403).json({ message: "권한이 없습니다." });
      }

      const { days = '7' } = req.query;
      const daysNum = parseInt(days as string) || 7;
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - daysNum);

      // 액션별 통계
      const actionStats = await prisma.auditLog.groupBy({
        by: ['action'],
        where: { createdAt: { gte: startDate } },
        _count: true,
      });

      // 엔티티 타입별 통계
      const entityStats = await prisma.auditLog.groupBy({
        by: ['entityType'],
        where: { createdAt: { gte: startDate } },
        _count: true,
      });

      // 일별 활동 추이
      const dailyActivity = await prisma.$queryRaw`
        SELECT
          DATE("createdAt") as date,
          COUNT(*)::int as count
        FROM "AuditLogs"
        WHERE "createdAt" >= ${startDate}
        GROUP BY DATE("createdAt")
        ORDER BY date DESC
      `;

      // 로그인 실패 횟수 (보안 모니터링)
      const loginFailures = await prisma.auditLog.count({
        where: {
          action: 'LOGIN_FAILED',
          createdAt: { gte: startDate },
        },
      });

      res.json({
        period: `${daysNum}일`,
        actionStats: actionStats.map(s => ({
          action: s.action,
          count: s._count,
        })),
        entityStats: entityStats.map(s => ({
          entityType: s.entityType,
          count: s._count,
        })),
        dailyActivity,
        securityAlerts: {
          loginFailures,
        },
      });
    } catch (error) {
      console.error("Error fetching audit stats:", error);
      res.status(500).json({ message: "통계 조회에 실패했습니다." });
    }
  });

  // 감사 로그 Excel 내보내기
  app.get("/api/audit-logs/export", requireAuth, excelMemoryGuard, async (req, res) => {
    try {
      if (req.session.user?.role !== 'ADMIN') {
        return res.status(403).json({ message: "관리자 권한이 필요합니다." });
      }

      const { startDate, endDate, action, entityType } = req.query;

      const where: any = {};

      if (action) where.action = action;
      if (entityType) where.entityType = entityType;

      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) where.createdAt.gte = new Date(startDate as string);
        if (endDate) {
          const end = new Date(endDate as string);
          end.setHours(23, 59, 59, 999);
          where.createdAt.lte = end;
        }
      }

      const logs = await prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: { username: true, name: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 10000, // 최대 1만건
      });

      // Excel 생성
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('감사 로그');

      worksheet.columns = [
        { header: '일시', key: 'createdAt', width: 20 },
        { header: '액션', key: 'action', width: 15 },
        { header: '대상 유형', key: 'entityType', width: 15 },
        { header: '대상 ID', key: 'entityId', width: 25 },
        { header: '사용자', key: 'username', width: 15 },
        { header: '사용자명', key: 'userName', width: 15 },
        { header: 'IP 주소', key: 'ipAddress', width: 15 },
      ];

      logs.forEach(log => {
        worksheet.addRow({
          createdAt: new Date(log.createdAt).toLocaleString('ko-KR'),
          action: log.action,
          entityType: log.entityType,
          entityId: log.entityId || '-',
          username: log.user?.username || '-',
          userName: log.user?.name || '-',
          ipAddress: log.ipAddress || '-',
        });
      });

      // 감사 로그 내보내기 기록
      await logExport(req, 'SESSION', 'xlsx', logs.length, { startDate, endDate, action, entityType });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const auditNow = new Date();
      const auditDateStr = `${auditNow.getFullYear()}-${String(auditNow.getMonth()+1).padStart(2,'0')}-${String(auditNow.getDate()).padStart(2,'0')}`;
      res.setHeader('Content-Disposition', `attachment; filename=audit_logs_${auditDateStr}.xlsx`);
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error("Error exporting audit logs:", error);
      res.status(500).json({ message: "감사 로그 내보내기에 실패했습니다." });
    }
  });

  // ==================== 백업 API ====================
  // ?since=ISO_TIMESTAMP 로 증분 백업 지원
  // 스트리밍 방식으로 테이블별 순차 조회 → 메모리 절약
  app.get("/api/admin/backup/full", async (req, res) => {
    try {
      // 인증: 세션(ADMIN) 또는 BACKUP_API_KEY
      const backupKey = process.env.BACKUP_API_KEY;
      const headerKey = req.headers["x-backup-key"] as string | undefined;

      const isSessionAdmin = req.session?.user?.role === "ADMIN";
      const isKeyValid = !!(backupKey && headerKey && headerKey === backupKey);

      if (!isSessionAdmin && !isKeyValid) {
        return res.status(403).json({ message: "권한 없음" });
      }

      // 증분 백업: since 파라미터가 있으면 해당 시점 이후 데이터만 조회
      const sinceParam = req.query.since as string | undefined;
      const sinceDate = sinceParam ? new Date(sinceParam) : null;
      const isIncremental = !!sinceDate;

      const updatedFilter = sinceDate ? { updatedAt: { gte: sinceDate } } : {};
      const createdFilter = sinceDate ? { createdAt: { gte: sinceDate } } : {};

      const nowDate = new Date();
      const dateStr = `${nowDate.getFullYear()}-${String(nowDate.getMonth()+1).padStart(2,'0')}-${String(nowDate.getDate()).padStart(2,'0')}`;
      const prefix = isIncremental ? "backup_incr" : "backup_full";

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename=${prefix}_${dateStr}.json`);

      // 배치 단위 스트리밍 JSON 출력 (500건씩 조회 → 즉시 출력 → 메모리 해제)
      const BATCH_SIZE = 500;

      res.write('{\n');
      res.write(`"exportedAt":"${nowDate.toISOString()}",\n`);
      res.write(`"version":"1.0",\n`);
      res.write(`"type":"${isIncremental ? 'incremental' : 'full'}",\n`);
      if (isIncremental) res.write(`"since":"${sinceParam}",\n`);
      res.write('"data":{\n');

      // 배치 스트리밍 헬퍼: 테이블을 BATCH_SIZE씩 조회하여 행 단위로 출력
      async function streamTable(
        name: string,
        model: any,
        where: any,
        options?: { mask?: (row: any) => any; orderBy?: any }
      ) {
        res.write(`"${name}":[`);
        let skip = 0;
        let isFirst = true;
        const orderBy = options?.orderBy || { id: 'asc' };

        while (true) {
          const batch = await model.findMany({
            where: Object.keys(where).length > 0 ? where : undefined,
            orderBy,
            skip,
            take: BATCH_SIZE,
          });

          for (const row of batch) {
            const data = options?.mask ? options.mask(row) : row;
            res.write(isFirst ? '' : ',');
            res.write(JSON.stringify(data));
            isFirst = false;
          }

          if (batch.length < BATCH_SIZE) break;
          skip += BATCH_SIZE;
        }

        res.write(']');
      }

      // 테이블 정의: [이름, Prisma 모델, where 조건, 옵션]
      const tableConfigs: Array<{
        name: string; model: any; where: any;
        mask?: (row: any) => any; orderBy?: any;
      }> = [
        { name: 'users', model: prisma.user, where: createdFilter,
          mask: ({ password, ...rest }: any) => ({ ...rest, password: '***' }) },
        { name: 'passwordResetTokens', model: prisma.passwordResetToken, where: createdFilter,
          mask: ({ token, ...rest }: any) => ({ ...rest, token: '***' }) },
        { name: 'factories', model: prisma.factory, where: createdFilter },
        { name: 'teams', model: prisma.team, where: {} },
        { name: 'teamMembers', model: prisma.teamMember, where: updatedFilter },
        { name: 'teamEquipments', model: prisma.teamEquipment, where: updatedFilter },
        { name: 'checklistTemplates', model: prisma.checklistTemplate, where: {} },
        { name: 'templateItems', model: prisma.templateItem, where: {} },
        { name: 'dailyReports', model: prisma.dailyReport, where: updatedFilter },
        { name: 'reportDetails', model: prisma.reportDetail, where: {} },
        { name: 'reportSignatures', model: prisma.reportSignature, where: {} },
        { name: 'absenceRecords', model: prisma.absenceRecord, where: createdFilter },
        { name: 'monthlyApprovals', model: prisma.monthlyApproval, where: {} },
        { name: 'approvalRequests', model: prisma.approvalRequest, where: createdFilter },
        { name: 'inspectionTemplates', model: prisma.inspectionTemplate, where: createdFilter },
        { name: 'inspectionScheduleTemplates', model: prisma.inspectionScheduleTemplate, where: updatedFilter },
        { name: 'monthlyInspectionDays', model: prisma.monthlyInspectionDay, where: updatedFilter },
        { name: 'safetyInspections', model: prisma.safetyInspection, where: updatedFilter },
        { name: 'inspectionItems', model: prisma.inspectionItem, where: {} },
        { name: 'courses', model: prisma.course, where: updatedFilter },
        { name: 'userProgresses', model: prisma.userProgress, where: {} },
        { name: 'assessments', model: prisma.assessment, where: {} },
        { name: 'userAssessments', model: prisma.userAssessment, where: {} },
        { name: 'certificates', model: prisma.certificate, where: {} },
        { name: 'notices', model: prisma.notice, where: updatedFilter },
        { name: 'noticeReads', model: prisma.noticeRead, where: {} },
        { name: 'comments', model: prisma.comment, where: createdFilter },
        { name: 'attachments', model: prisma.attachment, where: createdFilter },
        { name: 'simpleEmailConfigs', model: prisma.simpleEmailConfig, where: updatedFilter },
        { name: 'emailLogs', model: prisma.emailLog, where: createdFilter,
          orderBy: { sentAt: 'asc' } },
        { name: 'holidays', model: prisma.holiday, where: updatedFilter },
        { name: 'auditLogs', model: prisma.auditLog, where: createdFilter,
          orderBy: { timestamp: 'asc' } },
        { name: 'educationApprovals', model: prisma.educationApproval, where: updatedFilter,
          orderBy: { requestedAt: 'asc' } },
      ];

      for (let i = 0; i < tableConfigs.length; i++) {
        const t = tableConfigs[i];
        await streamTable(t.name, t.model, t.where, { mask: t.mask, orderBy: t.orderBy });
        res.write(i < tableConfigs.length - 1 ? ',\n' : '\n');
        // 배치마다 GC 기회 제공
        if (i % 5 === 4) tryGC();
      }

      res.write('}\n}');
      res.end();
      tryGC();
    } catch (error) {
      console.error("Backup export error:", error);
      if (!res.headersSent) {
        res.status(500).json({ message: "백업 생성에 실패했습니다." });
      } else {
        res.end();
      }
    }
  });

  // (레거시) R2 Content-Type 일회용 패치 — 이미 실행 완료되어 제거.
  // 재필요 시 git 히스토리에서 복원 가능.
  app.post("/api/admin/patch-r2-mime", requireAuth, requireRole('ADMIN'), async (_req, res) => {
    return res.status(410).json({ message: "이 일회용 패치 엔드포인트는 더 이상 제공되지 않습니다." });
  });

  // ==================== 자료실 (Documents) ====================

  // 자료 목록 조회
  app.get("/api/documents", requireAuth, async (req, res) => {
    try {
      const { category, site, department, folderId } = req.query;
      const where: any = {};
      if (category) where.category = category;
      if (site) where.site = site;
      if (department) where.department = department;
      // folderId='null' → 폴더 미지정(루트), 숫자 → 해당 폴더, 미지정 → 전체
      if (folderId === 'null') where.folderId = null;
      else if (folderId !== undefined && folderId !== '') where.folderId = parseInt(folderId as string);
      // 공용(현장 미지정) + 본인 현장 자료만
      const vSitesDoc = viewerSites(req.session.user);
      if (vSitesDoc) {
        const scope = { OR: [{ site: null }, { site: { in: vSitesDoc } }] };
        where.AND = [...(where.AND || []), scope];
      }

      const documents = await prisma.document.findMany({
        where,
        include: {
          author: { select: { id: true, name: true, username: true } },
          folder: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      res.json(documents);
    } catch (error) {
      console.error("Failed to list documents:", error);
      res.status(500).json({ message: "자료 목록 조회 실패" });
    }
  });

  // 자료 상세 조회
  app.get("/api/documents/:id", requireAuth, async (req, res) => {
    try {
      const doc = await prisma.document.findUnique({
        where: { id: parseInt(req.params.id) },
        include: { author: { select: { id: true, name: true, username: true } } },
      });
      if (!doc) return res.status(404).json({ message: "자료를 찾을 수 없습니다" });
      if (!canViewSite(req.session.user, doc.site)) return res.status(403).json({ message: "다른 현장 자료는 볼 수 없습니다" });
      res.json(doc);
    } catch (error) {
      res.status(500).json({ message: "자료 조회 실패" });
    }
  });

  // 자료 등록 (ADMIN, SAFETY_TEAM만)
  app.post("/api/documents", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { title, description, category, type, site, department, folderId, fileUrl, fileName, fileSize, mimeType, videoUrl, videoType } = req.body;

      if (!title || !category) {
        return res.status(400).json({ message: "제목과 카테고리는 필수입니다" });
      }

      const doc = await prisma.document.create({
        data: {
          title, description, category, type: type || 'OTHER',
          site: site || null, department: department || null,
          folderId: folderId ? parseInt(folderId) : null,
          fileUrl: fileUrl || null, fileName: fileName || null,
          fileSize: fileSize || null, mimeType: mimeType || null,
          videoUrl: videoUrl || null, videoType: videoType || null,
          authorId: req.session.user!.id,
        },
        include: {
          author: { select: { id: true, name: true, username: true } },
          folder: { select: { id: true, name: true } },
        },
      });

      res.status(201).json(doc);
    } catch (error) {
      console.error("Failed to create document:", error);
      res.status(500).json({ message: "자료 등록 실패" });
    }
  });

  // 자료 수정
  app.put("/api/documents/:id", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { title, description, category, type, site, department, folderId, fileUrl, fileName, fileSize, mimeType, videoUrl, videoType } = req.body;

      const doc = await prisma.document.update({
        where: { id: parseInt(req.params.id) },
        data: {
          title, description, category, type,
          site: site || null, department: department || null,
          folderId: folderId ? parseInt(folderId) : null,
          fileUrl: fileUrl || null, fileName: fileName || null,
          fileSize: fileSize || null, mimeType: mimeType || null,
          videoUrl: videoUrl || null, videoType: videoType || null,
        },
        include: {
          author: { select: { id: true, name: true, username: true } },
          folder: { select: { id: true, name: true } },
        },
      });

      res.json(doc);
    } catch (error) {
      console.error("Failed to update document:", error);
      res.status(500).json({ message: "자료 수정 실패" });
    }
  });

  // 자료 삭제 (작성자 본인 또는 ADMIN/SAFETY_TEAM)
  // Notice 삭제 정책과 동일하게 통일 — 본인 글은 본인이 삭제 가능
  app.delete("/api/documents/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const userId = req.session.user!.id;
      const userRole = req.session.user!.role;

      const doc = await prisma.document.findUnique({
        where: { id },
        select: { authorId: true, fileUrl: true },
      });
      if (!doc) {
        return res.status(404).json({ message: "자료를 찾을 수 없습니다" });
      }

      const isAuthor = doc.authorId === userId;
      const isManager = userRole === 'ADMIN' || userRole === 'SAFETY_TEAM';
      if (!isAuthor && !isManager) {
        return res.status(403).json({ message: "본인이 등록한 자료만 삭제할 수 있습니다." });
      }

      await prisma.document.delete({ where: { id } });
      cleanupUnreferencedFiles(extractFileUrls(doc));
      res.json({ message: "삭제되었습니다" });
    } catch (error) {
      console.error("Failed to delete document:", error);
      res.status(500).json({ message: "자료 삭제 실패" });
    }
  });

  // ==================== 자료실 폴더 (DocumentFolders) ====================

  // 폴더 목록 (자료 개수 포함)
  app.get("/api/document-folders", requireAuth, async (req, res) => {
    try {
      const { site, parentId } = req.query;
      const where: any = {};
      if (site) where.site = site;
      // parentId 지원: 'null' → 루트, 숫자 → 해당 폴더의 자식, 미지정 → 전체
      if (parentId === 'null') where.parentId = null;
      else if (parentId !== undefined && parentId !== '') where.parentId = parseInt(parentId as string);
      // 공용(현장 미지정) + 본인 현장 폴더만
      const vSitesFolder = viewerSites(req.session.user);
      if (vSitesFolder) where.AND = [{ OR: [{ site: null }, { site: { in: vSitesFolder } }] }];

      const folders = await prisma.documentFolder.findMany({
        where,
        include: {
          author: { select: { id: true, name: true, username: true } },
          _count: { select: { documents: true, children: true } },
        },
        orderBy: { name: 'asc' },
      });

      res.json(folders);
    } catch (error) {
      console.error("Failed to list folders:", error);
      res.status(500).json({ message: "폴더 목록 조회 실패" });
    }
  });

  // 폴더 breadcrumb 조회 (지정 폴더의 조상 경로)
  app.get("/api/document-folders/:id/path", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const path: Array<{ id: number; name: string }> = [];
      let current: { id: number; name: string; parentId: number | null } | null =
        await prisma.documentFolder.findUnique({ where: { id }, select: { id: true, name: true, parentId: true } });
      const guard = new Set<number>();
      while (current && !guard.has(current.id)) {
        guard.add(current.id);
        path.unshift({ id: current.id, name: current.name });
        current = current.parentId
          ? await prisma.documentFolder.findUnique({ where: { id: current.parentId }, select: { id: true, name: true, parentId: true } })
          : null;
      }
      res.json(path);
    } catch (error) {
      console.error("Failed to get folder path:", error);
      res.status(500).json({ message: "폴더 경로 조회 실패" });
    }
  });

  // 폴더 생성 (ADMIN, SAFETY_TEAM만)
  app.post("/api/document-folders", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { name, description, site, parentId } = req.body;
      if (!name || !name.trim()) {
        return res.status(400).json({ message: "폴더명은 필수입니다" });
      }

      const folder = await prisma.documentFolder.create({
        data: {
          name: name.trim(),
          description: description?.trim() || null,
          site: site || null,
          parentId: parentId ? parseInt(parentId) : null,
          authorId: req.session.user!.id,
        },
        include: {
          author: { select: { id: true, name: true, username: true } },
          _count: { select: { documents: true, children: true } },
        },
      });

      res.status(201).json(folder);
    } catch (error) {
      console.error("Failed to create folder:", error);
      res.status(500).json({ message: "폴더 생성 실패" });
    }
  });

  // 폴더 수정 (이름·설명·사이트·상위폴더 이동)
  app.put("/api/document-folders/:id", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { name, description, site, parentId } = req.body;
      // name 필드가 명시적으로 왔을 때만 검증 — 드래그 이동처럼 { parentId }만 오는 케이스 허용
      if (name !== undefined && (!name || !String(name).trim())) {
        return res.status(400).json({ message: "폴더명은 필수입니다" });
      }

      // 순환 참조 방지: 자기 자신 또는 자기 자손을 부모로 지정 불가
      if (parentId !== undefined && parentId !== null && parentId !== '') {
        const newParentId = parseInt(parentId);
        if (newParentId === id) {
          return res.status(400).json({ message: "자기 자신을 상위 폴더로 지정할 수 없습니다" });
        }
        // 새 부모의 조상 중 자신이 있는지 확인
        let cur: { parentId: number | null } | null =
          await prisma.documentFolder.findUnique({ where: { id: newParentId }, select: { parentId: true } });
        const guard = new Set<number>();
        while (cur && cur.parentId && !guard.has(cur.parentId)) {
          if (cur.parentId === id) {
            return res.status(400).json({ message: "하위 폴더를 상위 폴더로 지정할 수 없습니다" });
          }
          guard.add(cur.parentId);
          cur = await prisma.documentFolder.findUnique({ where: { id: cur.parentId }, select: { parentId: true } });
        }
      }

      const folder = await prisma.documentFolder.update({
        where: { id },
        data: {
          name: name !== undefined ? String(name).trim() : undefined,
          description: description !== undefined ? (description?.trim() || null) : undefined,
          site: site !== undefined ? (site || null) : undefined,
          parentId: parentId === undefined ? undefined : (parentId ? parseInt(parentId) : null),
        },
        include: {
          author: { select: { id: true, name: true, username: true } },
          _count: { select: { documents: true, children: true } },
        },
      });

      res.json(folder);
    } catch (error) {
      console.error("Failed to update folder:", error);
      res.status(500).json({ message: "폴더 수정 실패" });
    }
  });

  // 폴더 삭제 (안에 자료·하위 폴더가 없을 때만)
  app.delete("/api/document-folders/:id", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const folderId = parseInt(req.params.id);
      const [docCount, childCount] = await Promise.all([
        prisma.document.count({ where: { folderId } }),
        prisma.documentFolder.count({ where: { parentId: folderId } }),
      ]);
      if (docCount > 0 || childCount > 0) {
        const parts: string[] = [];
        if (childCount > 0) parts.push(`하위 폴더 ${childCount}개`);
        if (docCount > 0) parts.push(`자료 ${docCount}개`);
        return res.status(400).json({
          message: `폴더 안에 ${parts.join(', ')}가 있습니다. 먼저 이동하거나 삭제하세요.`,
        });
      }

      await prisma.documentFolder.delete({ where: { id: folderId } });
      res.json({ message: "폴더가 삭제되었습니다" });
    } catch (error) {
      console.error("Failed to delete folder:", error);
      res.status(500).json({ message: "폴더 삭제 실패" });
    }
  });

  // ==================== 잠재위험 발굴 ====================
  const canCreatePotentialRisk = (role: string) => role === 'ADMIN' || role === 'SAFETY_TEAM';

  app.get("/api/potential-risks", requireAuth, async (req, res) => {
    try {
      const { site, teamId, status, isCompleted } = req.query;
      const where: any = {};
      if (site) where.site = site as string;
      if (teamId) where.assignedTeamId = parseInt(teamId as string);
      if (status) where.status = status as string;
      if (isCompleted === '1' || isCompleted === 'true') where.isCompleted = true;
      else if (isCompleted === '0' || isCompleted === 'false') where.isCompleted = false;
      const list = await prisma.potentialRisk.findMany({
        where,
        include: {
          assignedTeam: { include: { department: true } },
          createdBy: { select: { id: true, name: true, username: true } },
          repliedBy: { select: { id: true, name: true, username: true } },
        },
        orderBy: { discoveredAt: 'desc' },
      });
      res.json(list);
    } catch (error) {
      console.error('Failed to list potential-risks:', error);
      res.status(500).json({ message: '잠재위험 조회 실패' });
    }
  });

  // 발굴·개선 현황표 — 사업소/연도/부서별 집계
  app.get("/api/potential-risks/report-summary", requireAuth, async (req, res) => {
    try {
      const yearNum = parseInt(req.query.year as string) || new Date().getFullYear();
      const start = new Date(yearNum, 0, 1);
      const end = new Date(yearNum + 1, 0, 1);

      // 그 해의 모든 잠재위험
      const risks = await prisma.potentialRisk.findMany({
        where: { discoveredAt: { gte: start, lt: end } },
        select: { assignedTeamId: true, isCompleted: true, site: true, status: true },
      });

      // 활성 팀 + (비활성이어도) 그 해 잠재위험이 배정된 팀 — 이후 비활성화된 팀의 실적이 합계에서 빠지지 않게
      const assignedIds = Array.from(new Set(risks.map(r => r.assignedTeamId)));
      const teams = await prisma.team.findMany({
        where: { site: { in: ['아산', '화성'] }, OR: [{ isActive: true }, { id: { in: assignedIds } }] },
        select: { id: true, name: true, site: true, department: { select: { name: true, displayOrder: true } }, departmentId: true },
        orderBy: [{ site: 'asc' }, { name: 'asc' }],
      });

      // 팀별 집계
      const teamMap = new Map<number, { found: number; completed: number; inProgress: number }>();
      for (const r of risks) {
        const key = r.assignedTeamId;
        if (!teamMap.has(key)) teamMap.set(key, { found: 0, completed: 0, inProgress: 0 });
        const agg = teamMap.get(key)!;
        agg.found++;
        if (r.isCompleted) agg.completed++;
        else if (r.status === 'IN_PROGRESS') agg.inProgress++;
      }

      // 사이트별 그룹핑
      const bySite = ['아산', '화성'].map(site => {
        const siteTeams = teams.filter(t => t.site === site);
        const rows = siteTeams.map(t => {
          const agg = teamMap.get(t.id) || { found: 0, completed: 0, inProgress: 0 };
          return {
            teamId: t.id,
            teamName: t.name,
            departmentName: t.department?.name || null,
            found: agg.found,
            completed: agg.completed,
            inProgress: agg.inProgress,
            pending: agg.found - agg.completed - agg.inProgress,
            rate: agg.found > 0 ? Math.round((agg.completed / agg.found) * 1000) / 10 : 0, // 소수점 1자리
          };
        });
        // 전체 합계
        const total = rows.reduce(
          (acc, r) => ({
            found: acc.found + r.found,
            completed: acc.completed + r.completed,
            inProgress: acc.inProgress + r.inProgress,
            pending: acc.pending + r.pending,
          }),
          { found: 0, completed: 0, inProgress: 0, pending: 0 }
        );
        return {
          site,
          rows,
          total: {
            ...total,
            rate: total.found > 0 ? Math.round((total.completed / total.found) * 1000) / 10 : 0,
          },
        };
      });

      // 사용 가능한 연도 목록 (잠재위험 데이터 있는 해들)
      const yearsRaw = await prisma.$queryRaw<Array<{ year: number }>>`
        SELECT DISTINCT EXTRACT(YEAR FROM "discoveredAt")::int AS year
        FROM "PotentialRisks"
        ORDER BY year DESC
      `.catch(() => []);
      const availableYears = yearsRaw.map(r => r.year);
      if (!availableYears.includes(yearNum)) availableYears.unshift(yearNum);

      res.json({ year: yearNum, availableYears, bySite });
    } catch (error) {
      console.error('Failed to get report-summary:', error);
      res.status(500).json({ message: '현황표 집계 실패' });
    }
  });

  app.get("/api/potential-risks/stats", requireAuth, async (req, res) => {
    try {
      const { site } = req.query;
      const whereBase: any = {};
      if (site) whereBase.site = site as string;
      const [total, completed, byTeamTotal, byTeamCompleted] = await Promise.all([
        prisma.potentialRisk.count({ where: whereBase }),
        prisma.potentialRisk.count({ where: { ...whereBase, isCompleted: true } }),
        prisma.potentialRisk.groupBy({
          by: ['assignedTeamId'],
          where: whereBase,
          _count: { _all: true },
        }),
        prisma.potentialRisk.groupBy({
          by: ['assignedTeamId'],
          where: { ...whereBase, isCompleted: true },
          _count: { _all: true },
        }),
      ]);
      const teamIds = byTeamTotal.map(b => b.assignedTeamId);
      const teams = await prisma.team.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true, site: true } });
      const teamMap = new Map(teams.map(t => [t.id, t]));
      const completedMap = new Map(byTeamCompleted.map(b => [b.assignedTeamId, b._count._all]));
      const perTeam = byTeamTotal
        .map(b => {
          const t = b._count._all;
          const c = completedMap.get(b.assignedTeamId) || 0;
          return {
            teamId: b.assignedTeamId,
            teamName: teamMap.get(b.assignedTeamId)?.name || '-',
            site: teamMap.get(b.assignedTeamId)?.site || '-',
            total: t,
            completed: c,
            pending: t - c,
          };
        })
        .sort((a, b) => b.total - a.total);
      res.json({ total, completed, pending: total - completed, completionRate: total ? Math.round((completed / total) * 100) : 0, perTeam });
    } catch (error) {
      console.error('Failed to get potential-risk stats:', error);
      res.status(500).json({ message: '통계 조회 실패' });
    }
  });

  app.get("/api/potential-risks/:id", requireAuth, async (req, res) => {
    try {
      const risk = await prisma.potentialRisk.findUnique({
        where: { id: req.params.id },
        include: {
          assignedTeam: { include: { department: true } },
          createdBy: { select: { id: true, name: true, username: true, email: true } },
          repliedBy: { select: { id: true, name: true, username: true } },
        },
      });
      if (!risk) return res.status(404).json({ message: '잠재위험을 찾을 수 없습니다' });
      res.json(risk);
    } catch (error) {
      console.error('Failed to get potential-risk:', error);
      res.status(500).json({ message: '조회 실패' });
    }
  });

  app.post("/api/potential-risks", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      if (!canCreatePotentialRisk(user.role)) return res.status(403).json({ message: '안전팀/ADMIN만 등록 가능합니다' });
      // Zod 검증 (M1)
      const parsed = PotentialRiskCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: '입력 검증 실패', errors: parsed.error.flatten().fieldErrors });
      }
      const { site, discoveredAt, location, discoveredBy, riskDescription, sitePhotos, assignedTeamId } = parsed.data;
      const risk = await prisma.potentialRisk.create({
        data: {
          site,
          discoveredAt: new Date(discoveredAt),
          location,
          discoveredBy: discoveredBy || null,
          riskDescription,
          sitePhotos: sitePhotos || [],
          assignedTeamId,
          createdById: user.id,
          status: 'PENDING',
        },
        include: {
          assignedTeam: { include: { leader: { select: SAFE_USER_SELECT } } },
          createdBy: { select: { id: true, name: true, username: true } },
        },
      });

      // 자동 이메일: 담당 팀장 + 사이트 담당자 (A9)
      try {
        const { sendEmailByType } = await import('./simpleEmailService');
        const vars = {
          TEAM_NAME: risk.assignedTeam?.name || '-',
          LOCATION: risk.location,
          RISK: risk.riskDescription,
          CREATOR: risk.createdBy.name || risk.createdBy.username,
          DATE: new Date(risk.discoveredAt).toLocaleDateString('ko-KR'),
        };
        // 이메일 → 수신자 id (메일 로그·중복 발송 체크가 실제 수신자 기준으로 되도록)
        const recipients = new Map<string, string>();
        if (risk.assignedTeam?.leader?.email) recipients.set(risk.assignedTeam.leader.email, risk.assignedTeam.leader.id);

        // A9: 사이트별 담당자 cc — AppSetting의 site_manager_{site} 이름으로 User 찾아서 추가
        const managerSetting = await prisma.appSetting.findUnique({
          where: { key: `site_manager_${risk.site}` },
        });
        if (managerSetting?.value) {
          const manager = await prisma.user.findFirst({
            where: { name: managerSetting.value, email: { not: null }, status: 'ACTIVE' },
            select: { id: true, email: true },
          });
          if (manager?.email) recipients.set(manager.email, manager.id);
        }
        // 추가로 SAFETY_TEAM 역할 중 같은 site 사용자들도 포함 (안전팀 전원 공유)
        const safetyTeamUsers = await prisma.user.findMany({
          where: { role: 'SAFETY_TEAM', status: 'ACTIVE', site: risk.site, email: { not: null } },
          select: { id: true, email: true },
        });
        for (const u of safetyTeamUsers) {
          if (u.email) recipients.set(u.email, u.id);
        }

        // 응답을 기다리게 하지 않음 (SMTP 지연 시 등록 요청이 수십 초 걸리던 문제)
        (vars as any).LINK_URL = appLink(`/potential-risks/${risk.id}`);  // 해당 잠재위험 상세로 바로 이동
        for (const [email, rid] of Array.from(recipients.entries())) {
          void sendEmailByType('POTENTIAL_RISK_NEW' as any, email, rid, vars).catch(() => {});
        }
      } catch (err) {
        console.warn('POTENTIAL_RISK_NEW 알림 실패:', err);
      }

      res.status(201).json(risk);
    } catch (error) {
      console.error('Failed to create potential-risk:', error);
      res.status(500).json({ message: '등록 실패' });
    }
  });

  const SITES_ALLOWED = ['아산', '화성'];
  app.put("/api/potential-risks/:id", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const risk = await prisma.potentialRisk.findUnique({ where: { id: req.params.id }, include: { assignedTeam: true } });
      if (!risk) return res.status(404).json({ message: '잠재위험을 찾을 수 없습니다' });

      const { site, discoveredAt, location, discoveredBy, riskDescription, sitePhotos, assignedTeamId,
              improvementPhotos, actionResult, scheduledDate, assigneeName, isCompleted, remarks } = req.body;

      // 안전팀 입력란: ADMIN/SAFETY_TEAM만
      // 담당부서 회신란: 담당 팀 팀장(소속 또는 팀 leaderId) 또는 ADMIN/SAFETY_TEAM
      const isSafetyTeam = canCreatePotentialRisk(user.role);
      const isAssignedLeader = risk.assignedTeam?.leaderId === user.id
        || (user.teamId === risk.assignedTeamId && (user.role === 'TEAM_LEADER' || user.role === 'EXECUTIVE_LEADER'));
      if (!isSafetyTeam && !isAssignedLeader) return res.status(403).json({ message: '수정 권한이 없습니다' });

      const data: any = {};
      if (isSafetyTeam) {
        if (site !== undefined) {
          if (!SITES_ALLOWED.includes(site)) return res.status(400).json({ message: '현장 값이 올바르지 않습니다' });
          data.site = site;
        }
        if (discoveredAt !== undefined) data.discoveredAt = new Date(discoveredAt);
        if (location !== undefined) data.location = location;
        if (discoveredBy !== undefined) data.discoveredBy = discoveredBy || null;
        if (riskDescription !== undefined) data.riskDescription = riskDescription;
        if (sitePhotos !== undefined) data.sitePhotos = sitePhotos;
        if (assignedTeamId !== undefined) {
          const tid = parseInt(assignedTeamId);
          if (!Number.isFinite(tid)) return res.status(400).json({ message: '담당부서가 올바르지 않습니다' });
          data.assignedTeamId = tid;
        }
        // 현장·담당부서 일치 검증 (현장 바꾸고 다른 현장 팀이 남는 경우 차단)
        if (data.site !== undefined || data.assignedTeamId !== undefined) {
          const team = await prisma.team.findUnique({ where: { id: data.assignedTeamId ?? risk.assignedTeamId }, select: { site: true } });
          if (!team) return res.status(400).json({ message: '담당부서를 찾을 수 없습니다' });
          if (team.site && team.site !== (data.site ?? risk.site)) {
            return res.status(400).json({ message: `담당부서가 ${data.site ?? risk.site} 현장 소속이 아닙니다. 담당부서를 다시 선택하세요.` });
          }
        }
      }
      if (improvementPhotos !== undefined) data.improvementPhotos = improvementPhotos;
      if (actionResult !== undefined) data.actionResult = actionResult || null;
      if (scheduledDate !== undefined) data.scheduledDate = scheduledDate ? new Date(scheduledDate) : null;
      if (assigneeName !== undefined) data.assigneeName = assigneeName || null;
      if (isCompleted !== undefined) data.isCompleted = !!isCompleted;
      if (remarks !== undefined) data.remarks = remarks || null;

      // 완료 처리 가드: 최종적으로 완료 상태라면 사진이나 조치결과가 반드시 남아 있어야 함
      // (완료 건에서 증빙만 지우는 우회도 차단)
      const effectiveCompleted = data.isCompleted ?? risk.isCompleted;
      const effectivePhotos = improvementPhotos !== undefined ? improvementPhotos : (risk.improvementPhotos as any);
      const effectiveAction = actionResult !== undefined ? actionResult : risk.actionResult;
      if (effectiveCompleted) {
        const hasPhoto = Array.isArray(effectivePhotos) && effectivePhotos.length > 0;
        const hasAction = !!(effectiveAction && String(effectiveAction).trim());
        if (!hasPhoto && !hasAction) {
          return res.status(400).json({
            message: '완료 처리하려면 개선 사진이나 조치결과 중 하나는 반드시 입력해야 합니다.',
          });
        }
      }

      // 실제로 회신 내용이 바뀐 경우만 "회신"으로 취급 (비고만 고쳐도 회신자·알림이 생기던 문제)
      const sameJson = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
      const replyChanged =
        (actionResult !== undefined && (actionResult || null) !== (risk.actionResult || null))
        || (improvementPhotos !== undefined && !sameJson(improvementPhotos, risk.improvementPhotos))
        || (isCompleted !== undefined && !!isCompleted !== risk.isCompleted);
      if (replyChanged && !risk.repliedById) {
        data.repliedById = user.id;
        data.repliedAt = new Date();
      }
      // 상태는 완료 여부와 회신 여부에서만 파생 (isCompleted와 status 불일치 방지)
      const hasReply = !!(risk.repliedById || data.repliedById);
      data.status = effectiveCompleted ? 'COMPLETED' : hasReply ? 'IN_PROGRESS' : 'PENDING';

      const updated = await prisma.potentialRisk.update({
        where: { id: req.params.id },
        data,
        include: {
          assignedTeam: { include: { department: true, leader: { select: { id: true, email: true } } } },
          createdBy: { select: { id: true, name: true, username: true, email: true } },
          repliedBy: { select: { id: true, name: true, username: true } },
        },
      });

      const { sendEmailByType } = await import('./simpleEmailService');
      // 회신 알림: 내용이 실제로 바뀌었고, 작성자 본인이 수정한 게 아닐 때만
      if (replyChanged && updated.createdBy?.email && user.id !== updated.createdById) {
        sendEmailByType('POTENTIAL_RISK_REPLIED' as any, updated.createdBy.email, updated.createdBy.id, {
          LINK_URL: appLink(`/potential-risks/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
          TEAM_NAME: updated.assignedTeam.name,
          LOCATION: updated.location,
          STATUS: updated.isCompleted ? '완료' : '진행중',
          REPLIER: user.name || user.username,
        }).catch(() => {});
      }
      // 담당부서 변경 시 새 팀장에게 신규 배정 알림
      if (data.assignedTeamId !== undefined && data.assignedTeamId !== risk.assignedTeamId && updated.assignedTeam?.leader?.email) {
        sendEmailByType('POTENTIAL_RISK_NEW' as any, updated.assignedTeam.leader.email, updated.assignedTeam.leader.id, {
          LINK_URL: appLink(`/potential-risks/${updated.id}`),  // 메일에서 해당 화면으로 바로 이동
          TEAM_NAME: updated.assignedTeam.name,
          LOCATION: updated.location,
          RISK: updated.riskDescription,
          CREATOR: updated.createdBy?.name || updated.createdBy?.username || '',
          DATE: new Date(updated.discoveredAt).toLocaleDateString('ko-KR'),
        }).catch(() => {});
      }

      res.json(updated);
    } catch (error) {
      console.error('Failed to update potential-risk:', error);
      res.status(500).json({ message: '수정 실패' });
    }
  });

  app.delete("/api/potential-risks/:id", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      if (!canCreatePotentialRisk(user.role)) return res.status(403).json({ message: '삭제 권한이 없습니다' });
      const before = await prisma.potentialRisk.findUnique({ where: { id: req.params.id }, select: { sitePhotos: true, improvementPhotos: true } });
      await prisma.potentialRisk.delete({ where: { id: req.params.id } });
      cleanupUnreferencedFiles(extractFileUrls(before));
      res.json({ message: '삭제되었습니다' });
    } catch (error) {
      console.error('Failed to delete potential-risk:', error);
      res.status(500).json({ message: '삭제 실패' });
    }
  });

  // ==================== 위험성평가 — 공정 마스터 ====================
  app.get("/api/work-processes", requireAuth, async (req, res) => {
    try {
      const { teamId } = req.query;
      const where: any = { isActive: true };
      if (teamId) where.teamId = parseInt(teamId as string);
      const list = await prisma.workProcess.findMany({
        where,
        orderBy: [{ teamId: 'asc' }, { name: 'asc' }],
        include: {
          team: { select: { id: true, name: true, site: true } },
          _count: { select: { assessments: true } },
        },
      });
      res.json(list);
    } catch (error) {
      console.error('Failed to list work-processes:', error);
      res.status(500).json({ message: '공정 조회 실패' });
    }
  });

  // 위험성평가·공정 생성 범위: ADMIN·안전팀은 전체, 그 외는 본인 소속 팀 또는 본인이 팀장/결재자인 팀
  const canWriteForTeam = async (user: any, teamId: number) => {
    if (['ADMIN', 'SAFETY_TEAM'].includes(user.role)) return true;
    if (user.teamId === teamId) return true;
    const t = await prisma.team.findUnique({ where: { id: teamId }, select: { leaderId: true, approverId: true } });
    return t?.leaderId === user.id || t?.approverId === user.id;
  };

  app.post("/api/work-processes", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const { teamId, name } = req.body;
      if (!teamId || !name?.trim()) return res.status(400).json({ message: 'teamId, name 필수' });
      if (!(await canWriteForTeam(user, parseInt(teamId)))) {
        return res.status(403).json({ message: '본인 팀의 공정만 추가할 수 있습니다.' });
      }
      try {
        const wp = await prisma.workProcess.create({
          data: { teamId: parseInt(teamId), name: name.trim(), createdById: user.id },
          include: { team: { select: { id: true, name: true, site: true } } },
        });
        res.status(201).json(wp);
      } catch (e: any) {
        if (e.code === 'P2002') return res.status(409).json({ message: '이미 존재하는 공정명입니다' });
        throw e;
      }
    } catch (error) {
      console.error('Failed to create work-process:', error);
      res.status(500).json({ message: '공정 생성 실패' });
    }
  });

  app.put("/api/work-processes/:id", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      const { name, isActive } = req.body;
      const wp = await prisma.workProcess.update({
        where: { id: parseInt(req.params.id) },
        data: {
          ...(name !== undefined && { name: String(name).trim() }),
          ...(isActive !== undefined && { isActive: !!isActive }),
        },
      });
      res.json(wp);
    } catch (error) {
      console.error('Failed to update work-process:', error);
      res.status(500).json({ message: '공정 수정 실패' });
    }
  });

  app.delete("/api/work-processes/:id", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    try {
      // 사용 중인 평가가 있으면 soft delete만
      const count = await prisma.riskAssessment.count({ where: { processId: parseInt(req.params.id) } });
      if (count > 0) {
        await prisma.workProcess.update({ where: { id: parseInt(req.params.id) }, data: { isActive: false } });
        return res.json({ message: `연결된 평가 ${count}건 — 공정이 비활성화되었습니다 (목록에서만 숨김)` });
      }
      await prisma.workProcess.delete({ where: { id: parseInt(req.params.id) } });
      res.json({ message: '공정이 삭제되었습니다' });
    } catch (error) {
      console.error('Failed to delete work-process:', error);
      res.status(500).json({ message: '공정 삭제 실패' });
    }
  });

  // ==================== 위험성평가 ====================
  app.get("/api/risk-assessments", requireAuth, async (req, res) => {
    try {
      const { site, teamId, status, processId } = req.query;
      const where: any = {};
      if (site) where.site = site as string;
      if (teamId) where.teamId = parseInt(teamId as string);
      if (status) where.status = status as string;
      if (processId) where.processId = parseInt(processId as string);
      // 현장 범위 제한 (다른 현장 평가 목록 노출 방지)
      const vSites = viewerSites(req.session.user);
      if (vSites) where.site = site ? (vSites.includes(site as string) ? site : '__none__') : { in: vSites };
      const list = await prisma.riskAssessment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          team: { select: { id: true, name: true, site: true } },
          process: { select: { id: true, name: true } },
          author: { select: { id: true, name: true, username: true } },
          approver: { select: { id: true, name: true, username: true } },
          preEducation: { select: { id: true, attendees: true } },
          feedbackEducation: { select: { id: true, attendees: true } },
          _count: { select: { workerOpinions: true, safetyInfos: true, evaluations: true, improvements: true } },
        },
      });
      res.json(list);
    } catch (error) {
      console.error('Failed to list risk-assessments:', error);
      res.status(500).json({ message: '조회 실패' });
    }
  });

  app.get("/api/risk-assessments/:id", requireAuth, async (req, res) => {
    try {
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        include: {
          team: { include: { leader: { select: SAFE_USER_SELECT }, approver: { select: SAFE_USER_SELECT }, department: true } },
          process: true,
          author: { select: { id: true, name: true, username: true } },
          approver: { select: { id: true, name: true, username: true } },
          preEducation: true,
          workerOpinions: { orderBy: { sortOrder: 'asc' } },
          safetyInfos: { orderBy: { sortOrder: 'asc' } },
          evaluations: {
            orderBy: { sortOrder: 'asc' },
            include: { responsibleTeam: { select: { id: true, name: true } } },
          },
          improvements: {
            orderBy: { sortOrder: 'asc' },
            include: { responsibleTeam: { select: { id: true, name: true } } },
          },
          feedbackEducation: true,
          versions: { orderBy: { version: 'desc' } },
        },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (!canViewSite(req.session.user, ra.site)) return res.status(403).json({ message: '다른 현장의 평가는 볼 수 없습니다' });
      res.json(ra);
    } catch (error) {
      console.error('Failed to get risk-assessment:', error);
      res.status(500).json({ message: '조회 실패' });
    }
  });

  app.post("/api/risk-assessments", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const { site, teamId, evaluatedAt } = req.body;
      if (!site || !teamId) return res.status(400).json({ message: '사이트·부서는 필수입니다' });
      const teamIdNum = parseInt(teamId);
      if (!(await canWriteForTeam(user, teamIdNum))) {
        return res.status(403).json({ message: '본인 팀의 위험성평가만 작성할 수 있습니다.' });
      }
      // 현장은 팀 소속 현장으로 고정 (요청 값과 팀 현장 불일치 방지)
      const raTeam = await prisma.team.findUnique({ where: { id: teamIdNum }, select: { site: true } });
      if (!raTeam) return res.status(400).json({ message: '부서를 찾을 수 없습니다' });
      const ra = await prisma.riskAssessment.create({
        data: {
          site: raTeam.site || site, teamId: teamIdNum,
          evaluatedAt: evaluatedAt ? new Date(evaluatedAt) : new Date(),
          authorId: user.id, status: 'DRAFT',
        },
      });
      res.status(201).json(ra);
    } catch (error) {
      console.error('Failed to create risk-assessment:', error);
      res.status(500).json({ message: '생성 실패' });
    }
  });

  app.put("/api/risk-assessments/:id", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      // 결재자 서명·반려 사유는 승인/반려 API에서만 기록 (작성자가 결재자 서명을 넣거나 반려 사유를 지우지 못하게)
      const { evaluatedAt, authorSignature, processName } = req.body;
      const data: any = {};
      if (evaluatedAt !== undefined) data.evaluatedAt = new Date(evaluatedAt);
      if (authorSignature !== undefined) data.authorSignature = authorSignature;
      if (processName !== undefined) data.processName = processName;
      const ra = await prisma.riskAssessment.update({ where: { id: req.params.id }, data });
      res.json(ra);
    } catch (error) {
      return handleRAEditError(error, res, '수정 실패');
    }
  });

  app.delete("/api/risk-assessments/:id", requireAuth, requireRole('ADMIN', 'SAFETY_TEAM'), async (req, res) => {
    const id = req.params.id;
    try {
      const beforeFiles = await prisma.rAImprovement.findMany({ where: { assessmentId: id }, select: { beforePhotos: true, afterPhotos: true } });
      // 명시적 트랜잭션으로 자식 레코드 먼저 삭제 — Prisma Cascade가
      // 어떤 이유로 걸리지 않더라도 안전하게 삭제되도록 보장.
      await prisma.$transaction(async (tx) => {
        await tx.rAVersion.deleteMany({ where: { assessmentId: id } });
        await tx.rAWorkerOpinion.deleteMany({ where: { assessmentId: id } });
        await tx.rAEvaluation.deleteMany({ where: { assessmentId: id } });
        await tx.rAImprovement.deleteMany({ where: { assessmentId: id } });
        await tx.rAPreEducation.deleteMany({ where: { assessmentId: id } });
        await tx.rAFeedbackEducation.deleteMany({ where: { assessmentId: id } });
        await tx.rASafetyInfo.deleteMany({ where: { assessmentId: id } });
        await tx.riskAssessment.delete({ where: { id } });
      });
      cleanupUnreferencedFiles(extractFileUrls(beforeFiles));
      res.json({ message: '삭제되었습니다' });
    } catch (error: any) {
      console.error('Failed to delete risk-assessment:', error?.code, error?.message, error);
      // Prisma 에러 코드에 따라 안내
      if (error?.code === 'P2025') {
        return res.status(404).json({ message: '이미 삭제되었거나 존재하지 않는 평가입니다' });
      }
      if (error?.code === 'P2003') {
        return res.status(409).json({ message: `외래키 제약으로 삭제할 수 없습니다 (${error?.meta?.field_name || '참조 테이블 있음'})` });
      }
      res.status(500).json({ message: `삭제 실패: ${error?.message || '알 수 없는 오류'}` });
    }
  });

  // 섹션별 upsert
  app.put("/api/risk-assessments/:id/pre-education", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      const { conductedAt, attendees } = req.body;
      const existing = await prisma.rAPreEducation.findUnique({ where: { assessmentId: req.params.id } });
      const data = { conductedAt: conductedAt ? new Date(conductedAt) : null, attendees: attendees || [] };
      const result = existing
        ? await prisma.rAPreEducation.update({ where: { assessmentId: req.params.id }, data })
        : await prisma.rAPreEducation.create({ data: { assessmentId: req.params.id, ...data } });
      res.json(result);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  app.put("/api/risk-assessments/:id/feedback-education", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      const { conductedAt, attendees } = req.body;
      const existing = await prisma.rAFeedbackEducation.findUnique({ where: { assessmentId: req.params.id } });
      const data = { conductedAt: conductedAt ? new Date(conductedAt) : null, attendees: attendees || [] };
      const result = existing
        ? await prisma.rAFeedbackEducation.update({ where: { assessmentId: req.params.id }, data })
        : await prisma.rAFeedbackEducation.create({ data: { assessmentId: req.params.id, ...data } });
      res.json(result);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  // 안전보건정보 — 다중 조사표 CRUD
  app.post("/api/risk-assessments/:id/safety-infos", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      const { title } = req.body;
      const existingCount = await prisma.rASafetyInfo.count({ where: { assessmentId: req.params.id } });
      const info = await prisma.rASafetyInfo.create({
        data: {
          assessmentId: req.params.id,
          title: title || `조사표 ${existingCount + 1}`,
          sortOrder: existingCount,
          processSteps: [],
          checklist: {},
        },
      });
      res.status(201).json(info);
    } catch (error) {
      return handleRAEditError(error, res, '조사표 생성 실패');
    }
  });

  app.put("/api/risk-assessments/:id/safety-infos/:infoId", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      const { title, rawMaterial, product, workerCount, processSteps, checklist, participantsSig } = req.body;
      const data: any = {};
      if (title !== undefined) data.title = title || null;
      if (rawMaterial !== undefined) data.rawMaterial = rawMaterial || null;
      if (product !== undefined) data.product = product || null;
      if (workerCount !== undefined) data.workerCount = workerCount != null && workerCount !== '' ? parseInt(workerCount) : null;
      if (processSteps !== undefined) data.processSteps = processSteps || [];
      if (checklist !== undefined) data.checklist = checklist || {};
      if (participantsSig !== undefined) data.participantsSig = Array.isArray(participantsSig) ? participantsSig : [];  // B5
      const info = await prisma.rASafetyInfo.update({ where: { id: req.params.infoId }, data });
      res.json(info);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  app.delete("/api/risk-assessments/:id/safety-infos/:infoId", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      await prisma.rASafetyInfo.delete({ where: { id: req.params.infoId } });
      res.json({ message: '조사표 삭제됨' });
    } catch (error) {
      return handleRAEditError(error, res, '삭제 실패');
    }
  });

  // 호환성 유지: 레거시 /safety-info (단수) → 첫 번째 조사표에 upsert
  app.put("/api/risk-assessments/:id/safety-info", requireAuth, async (req, res) => {
    try {
      await assertEditableRA(req.params.id, req.session.user!);
      const { rawMaterial, product, workerCount, processSteps, checklist } = req.body;
      const existing = await prisma.rASafetyInfo.findFirst({ where: { assessmentId: req.params.id }, orderBy: { sortOrder: 'asc' } });
      const data = {
        rawMaterial: rawMaterial || null,
        product: product || null,
        workerCount: workerCount != null && workerCount !== '' ? parseInt(workerCount) : null,
        processSteps: processSteps || [],
        checklist: checklist || {},
      };
      const result = existing
        ? await prisma.rASafetyInfo.update({ where: { id: existing.id }, data })
        : await prisma.rASafetyInfo.create({ data: { assessmentId: req.params.id, title: '조사표 1', sortOrder: 0, ...data } });
      res.json(result);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  // 리스트 섹션 bulk replace (worker-opinions, evaluations, improvements)
  // X12. APPROVED 상태 보호 — 승인 완료 평가는 /reopen 거쳐 REVISING 상태로 바뀌어야 수정 가능
  // 섹션 공통 서명 조회: sectionSignatures[key] 우선, 없으면 첫 행의 participantsSig (구버전 데이터)
  const sectionSigList = (ra: any, key: 'opinion' | 'eval' | 'imp', rows: any[]): any[] => {
    const fromRa = ra?.sectionSignatures?.[key];
    if (Array.isArray(fromRa)) return fromRa;
    const first = rows?.[0]?.participantsSig;
    return Array.isArray(first) ? first : [];
  };
  class RAEditForbiddenError extends Error {
    constructor(msg: string) { super(msg); this.name = 'RAEditForbiddenError'; }
  }
  // 편집 가능 상태(DRAFT·REJECTED·REVISING) + 편집 권한(작성자·소속 팀원·팀장·결재자·ADMIN·SAFETY_TEAM) 동시 검증
  const assertEditableRA = async (assessmentId: string, user?: { id: string; role: string; teamId?: number | null }) => {
    const ra = await prisma.riskAssessment.findUnique({
      where: { id: assessmentId },
      select: { status: true, authorId: true, teamId: true, team: { select: { leaderId: true, approverId: true } } },
    });
    if (!ra) throw new RAEditForbiddenError('평가를 찾을 수 없습니다.');
    if (ra.status === 'APPROVED') {
      throw new RAEditForbiddenError('승인 완료된 평가는 바로 수정할 수 없습니다. 재수정 모드로 전환해 주세요.');
    }
    if (ra.status === 'SUBMITTED') {
      throw new RAEditForbiddenError('결재 대기 중인 평가는 수정할 수 없습니다. 반려되거나 승인 후 재수정 모드에서 수정하세요.');
    }
    if (user) {
      const ok = ['ADMIN', 'SAFETY_TEAM'].includes(user.role)
        || ra.authorId === user.id
        || ra.teamId === user.teamId
        || ra.team?.leaderId === user.id
        || ra.team?.approverId === user.id;
      if (!ok) throw new RAEditForbiddenError('이 평가를 수정할 권한이 없습니다 (작성자·소속 팀·결재자·안전팀만 가능).');
    }
  };
  // 섹션 공통 참여자 서명 저장 — RiskAssessment.sectionSignatures[key]
  const saveSectionSignatures = async (assessmentId: string, key: 'opinion' | 'eval' | 'imp', sigs: unknown, db: any = prisma) => {
    if (!Array.isArray(sigs)) return;
    const ra = await db.riskAssessment.findUnique({ where: { id: assessmentId }, select: { sectionSignatures: true } });
    const current = (ra?.sectionSignatures && typeof ra.sectionSignatures === 'object') ? ra.sectionSignatures as Record<string, unknown> : {};
    await db.riskAssessment.update({
      where: { id: assessmentId },
      data: { sectionSignatures: { ...current, [key]: sigs } as any },
    });
  };
  const handleRAEditError = (error: any, res: Response, fallback: string) => {
    if (error instanceof RAEditForbiddenError) {
      return res.status(400).json({ message: error.message });
    }
    console.error(fallback, error);
    res.status(500).json({ message: fallback });
  };
  // 평가 행 잠금 + 상태 재확인 후 작업 — 섹션 저장끼리, 섹션 저장과 제출/승인이 섞이지 않게 직렬화
  const withLockedEditableRA = async <T>(assessmentId: string, user: any, fn: (tx: any) => Promise<T>): Promise<T> => {
    await assertEditableRA(assessmentId, user);  // 권한·상태 1차 확인 (명확한 오류 메시지)
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "RiskAssessments" WHERE id = ${assessmentId} FOR UPDATE`;
      const cur = await tx.riskAssessment.findUnique({ where: { id: assessmentId }, select: { status: true } });
      if (!cur || cur.status === 'APPROVED' || cur.status === 'SUBMITTED') {
        throw new RAEditForbiddenError('평가 상태가 변경되어 저장할 수 없습니다. 새로고침 후 확인하세요.');
      }
      return fn(tx);
    }, { timeout: 30000 });
  };
  const bulkReplaceSection = async (model: any, assessmentId: string, items: any[], mapper: (it: any, i: number) => any) => {
    await model.deleteMany({ where: { assessmentId } });
    if (items && items.length > 0) {
      await model.createMany({
        data: items.map((it, i) => ({ assessmentId, sortOrder: i, ...mapper(it, i) })),
      });
    }
  };

  app.put("/api/risk-assessments/:id/worker-opinions", requireAuth, async (req, res) => {
    try {
      const { items, sectionSignatures } = req.body;
      await withLockedEditableRA(req.params.id, req.session.user!, async (tx) => {
      await saveSectionSignatures(req.params.id, 'opinion', sectionSignatures, tx);
      await bulkReplaceSection(tx.rAWorkerOpinion, req.params.id, items || [], (it) => ({
        processId: it.processId ? parseInt(it.processId) : null,
        workContent: it.workContent || null,
        hazardFactor: it.hazardFactor || null,
        currentAction: it.currentAction || null,
        riskLevel: it.riskLevel || null,
        improvement: it.improvement || null,
        participantsSig: it.participantsSig || [],
        remarks: it.remarks || null,
      }));
      });
      const list = await prisma.rAWorkerOpinion.findMany({ where: { assessmentId: req.params.id }, orderBy: { sortOrder: 'asc' } });
      res.json(list);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  app.put("/api/risk-assessments/:id/evaluations", requireAuth, async (req, res) => {
    try {
      const { items, sectionSignatures } = req.body;
      await withLockedEditableRA(req.params.id, req.session.user!, async (tx) => {
      await saveSectionSignatures(req.params.id, 'eval', sectionSignatures, tx);
      await bulkReplaceSection(tx.rAEvaluation, req.params.id, items || [], (it) => ({
        processId: it.processId ? parseInt(it.processId) : null,
        workContent: it.workContent || null,
        hazardFactor: it.hazardFactor || null,
        currentAction: it.currentAction || null,
        riskLevel: it.riskLevel || null,                                        // 개선 전
        improvement: it.improvement || null,
        postImprovementRiskLevel: it.postImprovementRiskLevel || null,          // B4 개선 후
        responsibleTeamId: it.responsibleTeamId ? parseInt(it.responsibleTeamId) : null,
        responsibleName: it.responsibleName || null,
        scheduledDate: it.scheduledDate ? new Date(it.scheduledDate) : null,
        completedDate: it.completedDate ? new Date(it.completedDate) : null,
        remarks: it.remarks || null,
        participantsSig: Array.isArray(it.participantsSig) ? it.participantsSig : [],                             // B5 서명
      }));
      });
      const list = await prisma.rAEvaluation.findMany({
        where: { assessmentId: req.params.id }, orderBy: { sortOrder: 'asc' },
        include: { responsibleTeam: { select: { id: true, name: true } } },
      });
      res.json(list);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  app.put("/api/risk-assessments/:id/improvements", requireAuth, async (req, res) => {
    try {
      const { items, sectionSignatures } = req.body;
      await withLockedEditableRA(req.params.id, req.session.user!, async (tx) => {
      await saveSectionSignatures(req.params.id, 'imp', sectionSignatures, tx);
      await bulkReplaceSection(tx.rAImprovement, req.params.id, items || [], (it) => ({
        processId: it.processId ? parseInt(it.processId) : null,
        processName: it.processName || null,
        hazardFactor: it.hazardFactor || null,
        reductionPlan: it.reductionPlan || null,
        responsibleTeamId: it.responsibleTeamId ? parseInt(it.responsibleTeamId) : null,
        responsibleName: it.responsibleName || null,
        actionResult: it.actionResult || null,
        improvedDate: it.improvedDate ? new Date(it.improvedDate) : null,
        beforePhotos: it.beforePhotos || [],
        afterPhotos: it.afterPhotos || [],
        remarks: it.remarks || null,
        participantsSig: Array.isArray(it.participantsSig) ? it.participantsSig : [],  // B5 서명
      }));
      });
      const list = await prisma.rAImprovement.findMany({
        where: { assessmentId: req.params.id }, orderBy: { sortOrder: 'asc' },
        include: { responsibleTeam: { select: { id: true, name: true } } },
      });
      res.json(list);
    } catch (error) {
      return handleRAEditError(error, res, '저장 실패');
    }
  });

  // 제출(submit) — 전체 스냅샷 저장 + status 변경
  app.post("/api/risk-assessments/:id/submit", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const { authorSignature } = req.body;
      // DRAFT·REJECTED·REVISING만 제출 가능. 행 잠금 안에서 스냅샷→버전→상태변경 (진행 중인 자동저장과 섞이지 않게)
      const { updated, nextVer } = await withLockedEditableRA(req.params.id, user, async (tx) => {
        const ra = await tx.riskAssessment.findUnique({
          where: { id: req.params.id },
          include: {
            preEducation: true, workerOpinions: true, safetyInfos: true,
            evaluations: true, improvements: true, feedbackEducation: true,
          },
        });
        const lastVersion = await tx.rAVersion.findFirst({
          where: { assessmentId: ra.id }, orderBy: { version: 'desc' },
        });
        const nextVer = (lastVersion?.version ?? 0) + 1;
        const snapshot = JSON.parse(JSON.stringify(ra));
        await tx.rAVersion.create({
          data: { assessmentId: ra.id, version: nextVer, submittedById: user.id, snapshot },
        });
        const updated = await tx.riskAssessment.update({
          where: { id: ra.id },
          data: {
            status: 'SUBMITTED', submittedAt: new Date(),
            authorSignature: authorSignature || ra.authorSignature,
          },
        });
        return { updated, nextVer };
      });
      res.json({ assessment: updated, version: nextVer });
    } catch (error) {
      return handleRAEditError(error, res, '제출 실패');
    }
  });

  // B8. 이전 평가에서 섹션 데이터 복사 (평가 생성 직후 or DRAFT 상태에서 호출)
  app.post("/api/risk-assessments/:id/import-from", requireAuth, async (req, res) => {
    try {
      const { sourceId } = req.body;
      if (!sourceId || sourceId === req.params.id) {
        return res.status(400).json({ message: 'sourceId가 유효하지 않습니다.' });
      }
      await assertEditableRA(req.params.id, req.session.user!);
      const source = await prisma.riskAssessment.findUnique({
        where: { id: sourceId },
        include: {
          preEducation: true, workerOpinions: true, safetyInfos: true,
          evaluations: true, improvements: true, feedbackEducation: true,
        },
      });
      if (!source) return res.status(404).json({ message: '소스 평가를 찾을 수 없습니다.' });
      // 같은 팀 평가만 불러오기 (ADMIN·안전팀 제외) — 다른 팀·현장 평가 내용 유출 및 타 팀 공정 id 혼입 방지
      const target = await prisma.riskAssessment.findUnique({ where: { id: req.params.id }, select: { teamId: true } });
      const importer = req.session.user!;
      if (source.teamId !== target?.teamId && !['ADMIN', 'SAFETY_TEAM'].includes(importer.role)) {
        return res.status(403).json({ message: '같은 팀의 평가만 불러올 수 있습니다.' });
      }

      const targetId = req.params.id;
      await withLockedEditableRA(targetId, importer, async (tx) => {
        // 섹션 공통 서명도 초기화 (불러온 내용에 이전 서명이 붙지 않게)
        await tx.riskAssessment.update({ where: { id: targetId }, data: { sectionSignatures: Prisma.DbNull } });
        // 모든 섹션 초기화 후 소스에서 복제
        await tx.rAWorkerOpinion.deleteMany({ where: { assessmentId: targetId } });
        await tx.rAEvaluation.deleteMany({ where: { assessmentId: targetId } });
        await tx.rAImprovement.deleteMany({ where: { assessmentId: targetId } });
        await tx.rASafetyInfo.deleteMany({ where: { assessmentId: targetId } });
        await tx.rAPreEducation.deleteMany({ where: { assessmentId: targetId } });
        await tx.rAFeedbackEducation.deleteMany({ where: { assessmentId: targetId } });

        if (source.workerOpinions.length) {
          await tx.rAWorkerOpinion.createMany({
            data: source.workerOpinions.map(({ id, assessmentId, createdAt, participantsSig, ...rest }) => ({ ...rest, assessmentId: targetId, participantsSig: [] })),
          });
        }
        if (source.evaluations.length) {
          await tx.rAEvaluation.createMany({
            data: source.evaluations.map(({ id, assessmentId, createdAt, completedDate, participantsSig, ...rest }) => ({
              ...rest, assessmentId: targetId, completedDate: null, participantsSig: [],  // 완료일·서명 초기화
            })),
          });
        }
        if (source.improvements.length) {
          await tx.rAImprovement.createMany({
            data: source.improvements.map(({ id, assessmentId, createdAt, improvedDate, actionResult, beforePhotos, afterPhotos, participantsSig, ...rest }) => ({
              ...rest, assessmentId: targetId, participantsSig: [],
              improvedDate: null, actionResult: null, beforePhotos: [], afterPhotos: [],
            })),
          });
        }
        if (source.safetyInfos.length) {
          await tx.rASafetyInfo.createMany({
            data: source.safetyInfos.map(({ id, assessmentId, createdAt, updatedAt, participantsSig, ...rest }) => ({ ...rest, assessmentId: targetId, participantsSig: [] })) as any,
          });
        }
        // 교육 섹션은 참석자 명단만 복사 (서명·실시일은 새 평가에서 다시 받음)
        const stripSig = (att: any) => Array.isArray(att)
          ? att.map((a: any) => ({ ...a, signature: '', signedAt: undefined }))
          : [];
        if (source.preEducation) {
          await tx.rAPreEducation.create({ data: { assessmentId: targetId, conductedAt: null, attendees: stripSig(source.preEducation.attendees) } });
        }
        if (source.feedbackEducation) {
          await tx.rAFeedbackEducation.create({ data: { assessmentId: targetId, conductedAt: null, attendees: stripSig(source.feedbackEducation.attendees) } });
        }
      });

      res.json({ message: '불러오기 완료', copied: {
        preEducation: !!source.preEducation,
        feedbackEducation: !!source.feedbackEducation,
        workerOpinions: source.workerOpinions.length,
        evaluations: source.evaluations.length,
        improvements: source.improvements.length,
        safetyInfos: source.safetyInfos.length,
      } });
    } catch (error) {
      return handleRAEditError(error, res, '불러오기 실패');
    }
  });

  // B6. 승인된 평가 재수정 모드로 전환 (REVISING)
  // RAVersion에 현재 상태 자동 스냅샷 → status=REVISING → 섹션 편집 가능 → submit 시 새 버전으로 재제출
  app.post("/api/risk-assessments/:id/reopen", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        include: {
          team: { select: { approverId: true, leaderId: true } },
          preEducation: true, workerOpinions: true, safetyInfos: true,
          evaluations: true, improvements: true, feedbackEducation: true,
        },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (ra.status !== 'APPROVED') {
        return res.status(400).json({ message: '승인된(APPROVED) 평가만 재수정 모드로 전환 가능합니다.' });
      }
      if (ra.postImprovementStatus === 'PENDING') {
        return res.status(400).json({ message: '개선 후 재결재가 진행 중입니다. 결재 완료 후 재수정하세요.' });
      }
      // 재수정 권한: 작성자, 팀장, 결재자, ADMIN, SAFETY_TEAM
      const isPrivileged = ['ADMIN', 'SAFETY_TEAM'].includes(user.role);
      const isAuthor = ra.authorId === user.id;
      const isLeader = ra.team?.leaderId === user.id;
      const isApprover = ra.team?.approverId === user.id;
      if (!isPrivileged && !isAuthor && !isLeader && !isApprover) {
        return res.status(403).json({ message: '재수정 권한이 없습니다.' });
      }

      // 현재 상태를 버전 스냅샷으로 저장 (사유: 재수정 전 백업)
      const lastVersion = await prisma.rAVersion.findFirst({
        where: { assessmentId: ra.id }, orderBy: { version: 'desc' },
      });
      const nextVer = (lastVersion?.version ?? 0) + 1;
      await prisma.rAVersion.create({
        data: {
          assessmentId: ra.id,
          version: nextVer,
          submittedById: user.id,
          snapshot: JSON.parse(JSON.stringify(ra)),
        },
      });

      const updated = await prisma.riskAssessment.update({
        where: { id: ra.id },
        // 재수정 후 다시 승인받으면 개선 후 재결재도 새로 받아야 하므로 초기화
        // 이전 승인 정보도 초기화 — 재수정본이 이전 결재자 서명을 달고 출력되지 않게 (이전 승인본은 RAVersion에 보존)
        data: {
          status: 'REVISING', approverSignature: null, approvedAt: null,
          postImprovementStatus: null, postImprovementApproverSig: null, postImprovementApprovedAt: null,
        },
      });
      res.json({ assessment: updated, snapshotVersion: nextVer });
    } catch (error) {
      console.error('Failed to reopen:', error);
      res.status(500).json({ message: '재수정 모드 전환 실패' });
    }
  });

  // B7. 개선 후 재결재 요청 — 작성자가 개선 완료 후 추가 결재 요청
  app.post("/api/risk-assessments/:id/request-post-improvement-approval", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        select: {
          status: true, teamId: true, authorId: true, site: true, postImprovementStatus: true,
          team: { select: { name: true, leaderId: true, approver: { select: { id: true, name: true, username: true, email: true } } } },
        },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (ra.status !== 'APPROVED') {
        return res.status(400).json({ message: '최초 결재가 승인 완료된 평가만 개선 후 재결재 요청 가능합니다.' });
      }
      if (ra.postImprovementStatus === 'PENDING' || ra.postImprovementStatus === 'APPROVED') {
        return res.status(400).json({ message: '이미 개선 후 재결재가 요청되었거나 완료되었습니다.' });
      }
      const canRequest = ['ADMIN', 'SAFETY_TEAM'].includes(user.role)
        || ra.authorId === user.id || ra.teamId === user.teamId || ra.team?.leaderId === user.id;
      if (!canRequest) return res.status(403).json({ message: '재결재 요청 권한이 없습니다.' });
      if (!ra.team?.approver) return res.status(400).json({ message: '팀 결재자가 지정되어 있지 않습니다. 팀 관리에서 결재자를 먼저 지정하세요.' });

      const updated = await prisma.riskAssessment.update({
        where: { id: req.params.id },
        data: { postImprovementStatus: 'PENDING' },
      });
      if (ra.team.approver.email) {
        const { sendEmailByType } = await import('./simpleEmailService');
        sendEmailByType('RA_POST_IMPROVEMENT_REQUEST', ra.team.approver.email, ra.team.approver.id, {
          LINK_URL: appLink(`/risk-assessments/${req.params.id}`),  // 메일에서 해당 화면으로 바로 이동
          APPROVER_NAME: ra.team.approver.name || ra.team.approver.username,
          REQUESTER_NAME: user.name || user.username,
          TEAM_NAME: ra.team.name,
          SITE: ra.site,
        }).catch(() => {});
      }
      res.json(updated);
    } catch (error) {
      console.error('Failed to request post-improvement approval:', error);
      res.status(500).json({ message: '개선 후 재결재 요청 실패' });
    }
  });

  // B7. 개선 후 재결재 승인
  app.post("/api/risk-assessments/:id/approve-post-improvement", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const { signature } = req.body;
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        include: { team: { select: { approverId: true } } },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (ra.postImprovementStatus !== 'PENDING') {
        return res.status(400).json({ message: '개선 후 재결재 대기 상태가 아닙니다.' });
      }
      if (user.role !== 'ADMIN' && ra.team.approverId !== user.id) {
        return res.status(403).json({ message: '결재 권한이 없습니다 (팀 결재자만 가능)' });
      }
      const updated = await prisma.riskAssessment.update({
        where: { id: req.params.id },
        data: {
          postImprovementStatus: 'APPROVED',
          postImprovementApproverSig: signature || null,
          postImprovementApprovedAt: new Date(),
        },
      });
      if (ra.authorId) {
        const author = await prisma.user.findUnique({ where: { id: ra.authorId }, select: { id: true, name: true, username: true, email: true } });
        if (author?.email) {
          const { sendEmailByType } = await import('./simpleEmailService');
          sendEmailByType('RA_POST_IMPROVEMENT_APPROVED', author.email, author.id, {
            LINK_URL: appLink(`/risk-assessments/${req.params.id}`),  // 메일에서 해당 화면으로 바로 이동
            AUTHOR_NAME: author.name || author.username,
            APPROVER_NAME: user.name || user.username,
            SITE: ra.site,
          }).catch(() => {});
        }
      }
      res.json(updated);
    } catch (error) {
      console.error('Failed to approve post-improvement:', error);
      res.status(500).json({ message: '개선 후 재결재 승인 실패' });
    }
  });

  // B7. 개선 후 재결재 반려 — 결재자가 개선 미흡 판단 시 (이전엔 반려 경로가 없어 대기 상태로 영구 고정)
  app.post("/api/risk-assessments/:id/reject-post-improvement", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const reason = String(req.body?.reason || '').trim();
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        include: { team: { select: { approverId: true, name: true } }, author: { select: { id: true, name: true, username: true, email: true } } },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (user.role !== 'ADMIN' && ra.team.approverId !== user.id) {
        return res.status(403).json({ message: '결재 권한이 없습니다 (팀 결재자만 가능)' });
      }
      const claimed = await prisma.riskAssessment.updateMany({
        where: { id: ra.id, postImprovementStatus: 'PENDING' },
        data: { postImprovementStatus: null, postImprovementApproverSig: null, postImprovementApprovedAt: null },
      });
      if (claimed.count === 0) return res.status(409).json({ message: '개선 후 재결재 대기 상태가 아닙니다. 새로고침 후 확인하세요.' });
      if (ra.author?.email) {
        const { sendEmailByType } = await import('./simpleEmailService');
        void sendEmailByType('RA_POST_IMPROVEMENT_REJECTED', ra.author.email, ra.author.id, {
          LINK_URL: appLink(`/risk-assessments/${ra.id}`),
          AUTHOR_NAME: ra.author.name || ra.author.username,
          APPROVER_NAME: user.name || user.username,
          REASON: reason || '사유 없음',
          SITE: ra.site,
        }).catch(() => {});
      }
      res.json({ message: '개선 후 재결재를 반려했습니다. 개선 내용을 보완한 뒤 다시 요청할 수 있습니다.' });
    } catch (error) {
      console.error('Failed to reject post-improvement:', error);
      res.status(500).json({ message: '개선 후 재결재 반려 실패' });
    }
  });

  // 결재 승인
  app.post("/api/risk-assessments/:id/approve", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const { signature } = req.body;
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        include: { team: { select: { approverId: true } } },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (ra.status !== 'SUBMITTED') return res.status(400).json({ message: '제출(SUBMITTED) 상태가 아닙니다' });
      if (user.role !== 'ADMIN' && ra.team.approverId !== user.id) {
        return res.status(403).json({ message: '결재 권한이 없습니다 (팀 결재자만 가능)' });
      }
      // SUBMITTED일 때만 선점 (동시 승인·반려 경쟁 방지)
      const claimed = await prisma.riskAssessment.updateMany({
        where: { id: ra.id, status: 'SUBMITTED' },
        data: { status: 'APPROVED', approvedAt: new Date(), approverId: user.id, approverSignature: signature || null, rejectionReason: null },
      });
      if (claimed.count === 0) return res.status(409).json({ message: '이미 처리된 평가입니다. 새로고침 후 확인하세요.' });
      const updated = await prisma.riskAssessment.findUnique({ where: { id: ra.id } });
      res.json(updated);
    } catch (error) {
      console.error('Failed to approve:', error);
      res.status(500).json({ message: '승인 실패' });
    }
  });

  // Excel 다운로드 — 받은 양식 그대로 복원 (12시트)
  app.get("/api/risk-assessments/:id/excel", requireAuth, async (req, res) => {
    try {
      const ExcelJS = await import('exceljs');
      const ra = await prisma.riskAssessment.findUnique({
        where: { id: req.params.id },
        include: {
          team: { include: { department: true, approver: { select: SAFE_USER_SELECT } } },
          process: true,
          author: { select: SAFE_USER_SELECT },
          approver: { select: SAFE_USER_SELECT },
          preEducation: true,
          workerOpinions: { orderBy: { sortOrder: 'asc' } },
          safetyInfos: { orderBy: { sortOrder: 'asc' } },
          evaluations: { orderBy: { sortOrder: 'asc' }, include: { responsibleTeam: true } },
          improvements: { orderBy: { sortOrder: 'asc' }, include: { responsibleTeam: true } },
          feedbackEducation: true,
        },
      });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (!canViewSite(req.session.user, ra.site)) return res.status(403).json({ message: '다른 현장의 평가는 볼 수 없습니다' });

      const wb = new (ExcelJS as any).Workbook();
      const siteBranch = ra.site;
      const deptName = ra.team?.department?.name || '-';
      const teamName = ra.team?.name || '-';
      // 공정 요약 — 각 섹션에서 사용된 공정 이름을 모음
      const processNamesSet = new Set<string>();
      for (const e of (ra.evaluations as any[])) if (e.workContent) processNamesSet.add(e.workContent);
      for (const o of (ra.workerOpinions as any[])) if (o.workContent) processNamesSet.add(o.workContent);
      for (const m of (ra.improvements as any[])) if (m.processName) processNamesSet.add(m.processName);
      const procName = ra.processName || Array.from(processNamesSet).join(', ') || '-';

      // 메인
      const mainWs = wb.addWorksheet('위험성평가 메인화면');
      mainWs.getCell('B2').value = '0. 메인화면';
      mainWs.getCell('B4').value = siteBranch;
      mainWs.getCell('C4').value = '← 사업장';
      mainWs.getCell('F4').value = teamName;
      mainWs.getCell('G4').value = '← 부서';
      mainWs.getCell('J4').value = procName;
      mainWs.getCell('K4').value = '← 공정';

      // 1. 사전교육
      const preAtt = (ra.preEducation?.attendees as any[]) || [];
      const preWs = wb.addWorksheet('1. 사전교육');
      preWs.getCell('B2').value = '1. 사전교육';
      preWs.getCell('D2').value = '공정별 인원 리스트 및 서명란';
      preWs.getCell('B4').value = `${new Date().getFullYear()} 위험성평가 사전교육`;
      preWs.getRow(5).values = [null, 'No.', '부서', '성명', '서명', 'No.', '부서', '성명', '서명'];
      preAtt.forEach((a, i) => {
        const r = 6 + (i % 15);
        const col = i < 15 ? 2 : 6;
        preWs.getCell(r, col).value = i + 1;
        preWs.getCell(r, col + 1).value = a.department || '';
        preWs.getCell(r, col + 2).value = a.name || '';
        // 서명이 base64 PNG이면 이미지로 삽입, 텍스트면 그대로
        const sigVal = a.signature || '';
        if (sigVal.startsWith('data:image/')) {
          try {
            const b64 = sigVal.split(',')[1];
            const imgId = wb.addImage({ base64: b64, extension: 'png' });
            preWs.addImage(imgId, { tl: { col: col + 2.1, row: r - 0.9 } as any, ext: { width: 80, height: 24 } });
            preWs.getCell(r, col + 3).value = '';
          } catch { preWs.getCell(r, col + 3).value = '[서명]'; }
        } else {
          preWs.getCell(r, col + 3).value = a.isAbsent ? '[미참석]' : sigVal;
        }
        preWs.getRow(r).height = 28;
      });

      // 2. 의견·토론
      const op = ra.workerOpinions;
      const opWs = wb.addWorksheet('2. 근로자 의견.토론');
      opWs.getCell('B2').value = '2. 근로자 의견 토론';
      opWs.getCell('B3').value = `위험성평가 (근로자 의견.토론) — ${teamName} / ${procName}`;
      opWs.getRow(9).values = [null, '연번', '작업내용 및 기계기구명', null, '유해위험요인', '(현재) 안전조치', '위험성 수준', '(추가) 개선대책', '참여자 서명', '비고'];
      op.forEach((o, i) => {
        const r = 10 + i;
        opWs.getCell(r, 2).value = i + 1;
        opWs.getCell(r, 3).value = o.workContent || '';
        opWs.getCell(r, 5).value = o.hazardFactor || '';
        opWs.getCell(r, 6).value = o.currentAction || '';
        opWs.getCell(r, 7).value = o.riskLevel || '';
        opWs.getCell(r, 8).value = o.improvement || '';
        opWs.getCell(r, 9).value = ((o.participantsSig as any[]) || []).map((p: any) => `${p.name}${(p.image || p.signature) ? '(서명)' : ''}`).join(', ');
        opWs.getCell(r, 10).value = o.remarks || '';
      });

      // 3. 안전보건정보 — 여러 조사표를 하나의 시트에 섹션으로 반복
      const sis = Array.isArray((ra as any).safetyInfos) ? (ra as any).safetyInfos : [];
      const siWs = wb.addWorksheet('3. 안전보건정보');
      siWs.getCell('B2').value = '3. 안전보건정보';
      let r = 4;
      if (sis.length === 0) {
        siWs.getCell(r, 2).value = '(작성된 조사표 없음)';
      }
      for (let siIdx = 0; siIdx < sis.length; siIdx++) {
        const si = sis[siIdx];
        if (siIdx > 0) r += 2;
        siWs.getCell(r, 2).value = `▣ ${si.title || `조사표 ${siIdx + 1}`}`;
        r++;
        siWs.getCell(r, 2).value = '작업공정';
        siWs.getCell(r, 3).value = procName;
        siWs.getCell(r, 5).value = `안전보건정보 (소속부서: ${teamName})`;
        siWs.getCell(r, 10).value = '생산품';
        siWs.getCell(r, 11).value = si?.product || '';
        r++;
        siWs.getCell(r, 2).value = '원재료';
        siWs.getCell(r, 3).value = si?.rawMaterial || '';
        siWs.getCell(r, 10).value = '근로자수';
        siWs.getCell(r, 11).value = si?.workerCount ? `${si.workerCount}명` : '';
        r += 2;
        siWs.getRow(r).values = [null, '공정순서', '공정설명', '기계·기구', '수량', '화학물질명', '취급량', '취급시간', '유해위험정보', '', ''];
        r++;
        const steps = Array.isArray(si?.processSteps) ? si.processSteps : [];
        for (const s of steps) {
          const equipment = (s.equipment || []);
          const chemicals = (s.chemicals || []);
          const maxLen = Math.max(1, equipment.length, chemicals.length);
          for (let k = 0; k < maxLen; k++) {
            if (k === 0) {
              siWs.getCell(r, 2).value = s.order || '';
              siWs.getCell(r, 3).value = s.description || '';
            }
            const eq = equipment[k];
            if (eq) { siWs.getCell(r, 4).value = eq.name || ''; siWs.getCell(r, 5).value = eq.qty || ''; }
            const ch = chemicals[k];
            if (ch) { siWs.getCell(r, 6).value = ch.name || ''; siWs.getCell(r, 7).value = ch.dailyAmount || ''; siWs.getCell(r, 8).value = ch.duration || ''; }
            r++;
          }
        }
        // 체크리스트 요약 — 배열이면 콤마로 join
        const cl = (si?.checklist && typeof si.checklist === 'object') ? si.checklist : {};
        r += 1;
        siWs.getCell(r, 2).value = '그 밖의 유해위험정보';
        r++;
        for (const [k, v] of Object.entries(cl)) {
          siWs.getCell(r, 2).value = `○ ${k}`;
          siWs.getCell(r, 9).value = Array.isArray(v) ? (v as string[]).join(', ') : (v as string);
          r++;
        }
      }

      // 4. 위험성평가
      const ev = ra.evaluations;
      const evWs = wb.addWorksheet('4. 위험성평가');
      evWs.getCell('B2').value = '4. 위험성평가';
      evWs.getCell('B4').value = `위험성평가표 작성(3단계 평가법) — ${teamName} / ${procName}`;
      evWs.getCell('K1').value = '작성';
      evWs.getCell('L1').value = '검토';
      evWs.getCell('M1').value = '승인';
      evWs.getCell('K2').value = ra.author?.name || '';
      // 승인 완료일 때만 승인자 이름·서명 표기 (미승인 문서가 결재된 것처럼 보이지 않게)
      evWs.getCell('M2').value = ra.status === 'APPROVED' ? (ra.approver?.name || ra.team?.approver?.name || '') : '';
      // 작성자 서명 이미지
      if (ra.authorSignature && String(ra.authorSignature).startsWith('data:image/')) {
        try {
          const b64 = String(ra.authorSignature).split(',')[1];
          const imgId = wb.addImage({ base64: b64, extension: 'png' });
          evWs.addImage(imgId, { tl: { col: 10.1, row: 2.2 } as any, ext: { width: 70, height: 32 } });
        } catch {}
      }
      // 결재자 서명 이미지
      if (ra.status === 'APPROVED' && ra.approverSignature && String(ra.approverSignature).startsWith('data:image/')) {
        try {
          const b64 = String(ra.approverSignature).split(',')[1];
          const imgId = wb.addImage({ base64: b64, extension: 'png' });
          evWs.addImage(imgId, { tl: { col: 12.1, row: 2.2 } as any, ext: { width: 70, height: 32 } });
        } catch {}
      }
      evWs.getRow(6).values = [null, '공정', '유해위험요인', '현재 안전조치', '위험성 수준', '개선대책', '위험성(개선 후)', '담당부서', '담당자', '예정일', '완료일', '비고'];
      ev.forEach((e, i) => {
        const rr = 7 + i;
        evWs.getCell(rr, 2).value = e.workContent || '';
        evWs.getCell(rr, 3).value = e.hazardFactor || '';
        evWs.getCell(rr, 4).value = e.currentAction || '';
        evWs.getCell(rr, 5).value = e.riskLevel || '';
        evWs.getCell(rr, 6).value = e.improvement || '';
        evWs.getCell(rr, 7).value = (e as any).postImprovementRiskLevel || '';
        evWs.getCell(rr, 8).value = (e as any).responsibleTeam?.name || '';
        evWs.getCell(rr, 9).value = e.responsibleName || '';
        evWs.getCell(rr, 10).value = e.scheduledDate ? new Date(e.scheduledDate).toLocaleDateString('ko-KR') : '';
        evWs.getCell(rr, 11).value = e.completedDate ? new Date(e.completedDate).toLocaleDateString('ko-KR') : '';
        evWs.getCell(rr, 12).value = e.remarks || '';
      });
      {
        const sigs = sectionSigList(ra, 'eval', ev);
        if (sigs.length) evWs.getCell(7 + ev.length + 1, 2).value = `참여자 서명: ${sigs.map((p: any) => p.name).join(', ')}`;
      }

      // 5. 개선실행
      const im = ra.improvements;
      const imWs = wb.addWorksheet('5. 개선실행');
      imWs.getCell('B2').value = '5. 개선실행';
      imWs.getRow(5).values = [null, '단위공정', '유해위험요인', '감소대책', '담당부서', '담당자', '조치결과', '개선일자', '비고'];
      im.forEach((m, i) => {
        const rr = 6 + i;
        imWs.getCell(rr, 2).value = m.processName || '';
        imWs.getCell(rr, 3).value = m.hazardFactor || '';
        imWs.getCell(rr, 4).value = m.reductionPlan || '';
        imWs.getCell(rr, 5).value = (m as any).responsibleTeam?.name || '';
        imWs.getCell(rr, 6).value = m.responsibleName || '';
        imWs.getCell(rr, 7).value = m.actionResult || '';
        imWs.getCell(rr, 8).value = m.improvedDate ? new Date(m.improvedDate).toLocaleDateString('ko-KR') : '';
        imWs.getCell(rr, 9).value = m.remarks || '';
      });
      {
        const sigs = sectionSigList(ra, 'imp', im);
        if (sigs.length) imWs.getCell(6 + im.length + 1, 2).value = `참여자 서명: ${sigs.map((p: any) => p.name).join(', ')}`;
      }

      // 6. 피드백교육
      const fbAtt = (ra.feedbackEducation?.attendees as any[]) || [];
      const fbWs = wb.addWorksheet('6. 피드백 교육');
      fbWs.getCell('B2').value = '6. 피드백교육';
      fbWs.getRow(5).values = [null, 'No.', '부서', '성명', '서명', 'No.', '부서', '성명', '서명'];
      fbAtt.forEach((a, i) => {
        const r2 = 6 + (i % 15);
        const col = i < 15 ? 2 : 6;
        fbWs.getCell(r2, col).value = i + 1;
        fbWs.getCell(r2, col + 1).value = a.department || '';
        fbWs.getCell(r2, col + 2).value = a.name || '';
        const sigVal2 = a.signature || '';
        if (sigVal2.startsWith('data:image/')) {
          try {
            const b64 = sigVal2.split(',')[1];
            const imgId = wb.addImage({ base64: b64, extension: 'png' });
            fbWs.addImage(imgId, { tl: { col: col + 2.1, row: r2 - 0.9 } as any, ext: { width: 80, height: 24 } });
            fbWs.getCell(r2, col + 3).value = '';
          } catch { fbWs.getCell(r2, col + 3).value = '[서명]'; }
        } else {
          fbWs.getCell(r2, col + 3).value = a.isAbsent ? '[미참석]' : sigVal2;
        }
        fbWs.getRow(r2).height = 28;
      });

      // 개선실행 조치결과(사진) — 이미지는 URL 텍스트로 표기
      const picWs = wb.addWorksheet('개선실행 조치결과(사진)');
      picWs.getRow(2).values = [null, '단위공정', '개선 전 (유해위험요인/사진URL)', null, null, null, null, '개선 후 (개선내용/사진URL)', null, null, null, null, null, '비고'];
      let pr = 4;
      im.forEach((m, i) => {
        picWs.getCell(pr, 2).value = m.processName || '';
        picWs.getCell(pr, 3).value = `(유해위험요인) ${m.hazardFactor || ''}`;
        const bps = (m.beforePhotos as string[]) || [];
        picWs.getCell(pr + 1, 3).value = bps.join('\n');
        picWs.getCell(pr, 8).value = `(개선내용) ${m.reductionPlan || ''}`;
        const aps = (m.afterPhotos as string[]) || [];
        picWs.getCell(pr + 1, 8).value = aps.join('\n');
        picWs.getCell(pr, 14).value = m.remarks || '';
        pr += 3;
      });

      // Column widths
      [mainWs, preWs, opWs, siWs, evWs, imWs, fbWs, picWs].forEach(ws => {
        for (let c = 1; c <= 15; c++) {
          const col = ws.getColumn(c);
          if (!col.width) col.width = 18;
        }
      });

      const fname = `위험성평가_${siteBranch}_${teamName}_${procName}_${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
      await wb.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error('Excel export failed:', error);
      res.status(500).json({ message: '엑셀 생성 실패' });
    }
  });

  app.post("/api/risk-assessments/:id/reject", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      const { reason } = req.body;
      const ra = await prisma.riskAssessment.findUnique({ where: { id: req.params.id }, include: { team: { select: { approverId: true } } } });
      if (!ra) return res.status(404).json({ message: '평가를 찾을 수 없습니다' });
      if (ra.status !== 'SUBMITTED') return res.status(400).json({ message: '제출 상태가 아닙니다' });
      if (user.role !== 'ADMIN' && ra.team.approverId !== user.id) return res.status(403).json({ message: '권한 없음' });
      const claimed = await prisma.riskAssessment.updateMany({
        where: { id: ra.id, status: 'SUBMITTED' },
        data: { status: 'REJECTED', rejectionReason: reason || '반려', approverId: user.id, approvedAt: null, approverSignature: null },
      });
      if (claimed.count === 0) return res.status(409).json({ message: '이미 처리된 평가입니다. 새로고침 후 확인하세요.' });
      const updated = await prisma.riskAssessment.findUnique({ where: { id: ra.id } });
      res.json(updated);
    } catch (error) {
      console.error('Failed to reject:', error);
      res.status(500).json({ message: '반려 실패' });
    }
  });

  // 수동 리마인더 — 선택 팀 or 전체부서 미회신 건 담당자에게 알림
  app.post("/api/potential-risks/remind", requireAuth, async (req, res) => {
    try {
      const user = req.session.user!;
      if (!canCreatePotentialRisk(user.role)) return res.status(403).json({ message: '권한 없음' });
      const { teamIds, site } = req.body; // teamIds=null → 전체부서
      const where: any = { status: { in: ['PENDING', 'IN_PROGRESS'] } };
      if (site) where.site = site;
      if (teamIds && Array.isArray(teamIds) && teamIds.length > 0) where.assignedTeamId = { in: teamIds.map((n: any) => parseInt(n)) };
      const pendings = await prisma.potentialRisk.findMany({
        where,
        include: { assignedTeam: { include: { leader: { select: SAFE_USER_SELECT } } } },
      });
      let sent = 0, skipped = 0;
      const { sendEmailByType } = await import('./simpleEmailService');
      // 팀(팀장)별로 묶어 1통씩 — 건마다 메일이 가서 팀장이 수십 통 받던 문제
      const groups = new Map<string, typeof pendings>();
      for (const r of pendings) {
        if (!r.assignedTeam?.leader?.email) { skipped++; continue; }
        const key = `${r.assignedTeam.leader.id}|${r.assignedTeamId}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(r);
      }
      for (const list of Array.from(groups.values())) {
        const first = list[0];
        const leader = first.assignedTeam!.leader!;
        const nPending = list.filter(r => r.status === 'PENDING').length;
        const nProgress = list.length - nPending;
        const oldest = list.reduce((a, b) => (new Date(a.discoveredAt) < new Date(b.discoveredAt) ? a : b));
        const result: any = await sendEmailByType('POTENTIAL_RISK_REMINDER' as any, leader.email!, leader.id, {
          LINK_URL: appLink((list.length === 1 ? `/potential-risks/${first.id}` : '/potential-risks')),  // 메일에서 해당 화면으로 바로 이동
          TEAM_NAME: first.assignedTeam!.name,
          LOCATION: list.length === 1 ? first.location : `${first.location} 외 ${list.length - 1}건`,
          RISK: list.map((r, i) => `${i + 1}. [${r.location}] ${r.riskDescription}`).join(' / '),
          DATE: new Date(oldest.discoveredAt).toLocaleDateString('ko-KR') + (list.length > 1 ? ' (가장 오래된 건)' : ''),
          STATUS: [nPending ? `미회신 ${nPending}건` : '', nProgress ? `진행중 ${nProgress}건` : ''].filter(Boolean).join('·'),
        }).catch(() => ({ success: false }));
        if (result?.success === false) skipped += list.length; else sent += list.length;
      }
      res.json({ message: `${groups.size}명에게 ${sent}건 발송, ${skipped}건 스킵`, sent, skipped, total: pendings.length });
    } catch (error) {
      console.error('Failed to remind:', error);
      res.status(500).json({ message: '리마인더 발송 실패' });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}