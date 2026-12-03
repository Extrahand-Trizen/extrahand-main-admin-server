import { Request, Response } from 'express';
import { env } from '../config/env';
import logger from '../config/logger';
import { AdminNotification } from '../models/AdminNotification';
import { AdminUser } from '../models/AdminUser';
import { Profile } from '../models/Profile';
import { KycFollowUpStatus, KycReview, KycReviewStatus } from '../models/KycReview';
import { KycSession } from '../models/KycSession';
import { DashboardType } from '../types/dashboard';
import { userServiceClient } from '../services/UserServiceClient';
import { minioService } from '../services/MinioService';
import { createAadhaarKycAdminNotification } from '../services/AadhaarKycNotificationService';
import { listAllAadhaarKycAdmins } from '../services/AadhaarKycRecipientService';
import { AadhaarFollowUpController } from './AadhaarFollowUpController';
import { shouldShowKycReviewRow } from '../utils/kycReviewVisibility';

const AADHAAR_NOTIFICATION_TYPES = [
  'aadhaar_verification_failed',
  'aadhaar_verification_under_review',
];

const REVIEW_STATUSES: KycReviewStatus[] = ['pending', 'accepted', 'rejected'];
const FOLLOW_UP_STATUSES: KycFollowUpStatus[] = [
  'none',
  'follow_up',
  'not_interested',
  'followup_uploaded',
];

function isOperationsRole(role?: string): boolean {
  return ['operations_admin', 'operation_admin', 'operations'].includes(role || '');
}

function isAllReviewsRole(req: Request): boolean {
  return Boolean(req.admin?.isSuperAdmin || req.admin?.role === 'platform_admin');
}

function hasKycReviewAccess(req: Request): boolean {
  return Boolean(isAllReviewsRole(req) || isOperationsRole(req.admin?.role));
}

function requireKycReviewAccess(req: Request, res: Response): boolean {
  if (!req.admin) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return false;
  }
  if (!hasKycReviewAccess(req)) {
    res.status(403).json({ success: false, error: 'KYC review access required' });
    return false;
  }
  return true;
}

function actor(req: Request) {
  return {
    userId: req.admin!.userId,
    email: req.admin!.email,
    name: req.admin!.name,
  };
}

function notificationQuery(req: Request): Record<string, any> {
  return {
    dashboardType: DashboardType.MAIN_ADMIN,
    type: { $in: AADHAAR_NOTIFICATION_TYPES },
  };
}

function resolveProfileUid(user: any, fallbackUserId: string): string {
  return String(user?.uid || user?.userId || fallbackUserId).trim();
}

function latestPendingManualUploadReviews(reviews: any[]): Map<string, any> {
  const latestByUserId = new Map<string, any>();
  const timestamp = (review: any) =>
    new Date(review.uploadedAt || review.updatedAt || review.createdAt || 0).getTime();

  for (const review of reviews) {
    if (
      review.reviewStatus !== 'pending' ||
      !String(review.sessionId || '').startsWith('admin_upload_')
    ) {
      continue;
    }

    const userId = String(review.userId || '');
    const existing = latestByUserId.get(userId);
    if (!existing || timestamp(review) > timestamp(existing)) {
      latestByUserId.set(userId, review);
    }
  }

  return latestByUserId;
}

function isProfileAadhaarVerified(user: any): boolean {
  if (!user) return false;
  if (user.isAadhaarVerified === true) return true;
  const status = String(
    user?.aadhaarKyc?.visibleStatus ||
      user?.aadhaarKyc?.internalStatus ||
      user?.aadhaarKyc?.status ||
      '',
  ).toLowerCase();
  return status === 'verified';
}

async function syncKycSessionVerified(userId: string, verificationId?: string): Promise<void> {
  const query: Record<string, unknown> = verificationId
    ? { verification_id: verificationId }
    : { userId, sessionType: 'aadhaar_ocr' };

  await KycSession.findOneAndUpdate(
    query,
    {
      $set: {
        visibleStatus: 'verified',
        internalStatus: 'completed',
        status: 'completed',
      },
    },
    { sort: { updatedAt: -1 } },
  );
}

function isAcceptedFilter(value: string): boolean {
  return ['accepted', 'accept'].includes(value);
}

function isRejectedFilter(value: string): boolean {
  return ['rejected', 'reject'].includes(value);
}

function normalizeReviewStatus(value: unknown): KycReviewStatus | null {
  const status = String(value || '').trim().toLowerCase();
  if (REVIEW_STATUSES.includes(status as KycReviewStatus)) return status as KycReviewStatus;
  return null;
}

function normalizeFollowUpStatus(value: unknown): KycFollowUpStatus | null {
  const status = String(value || '').trim().toLowerCase();
  if (FOLLOW_UP_STATUSES.includes(status as KycFollowUpStatus)) return status as KycFollowUpStatus;
  return null;
}

function getAadhaarStatus(user: any, notification: any): string {
  return String(
    user?.aadhaarKyc?.visibleStatus ||
      user?.aadhaarKyc?.internalStatus ||
      user?.aadhaarKyc?.status ||
      notification?.metadata?.status ||
      '',
  );
}

function buildVaultSessionPrefix(userId: string, verificationId: string): string {
  const safeUser = String(userId).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeSession = String(verificationId).replace(/[^a-zA-Z0-9_-]/g, '');
  return `aadhaar-ocr/${safeUser}/${safeSession}/`;
}

function labelForVaultKey(key: string): string {
  const fileName = key.split('/').pop() || key;
  if (fileName.startsWith('back_')) return 'Aadhaar back';
  if (fileName.startsWith('front_')) return 'Aadhaar front';
  return 'Aadhaar image';
}

function pickLatestVaultSideKeys(
  objects: Array<{ key: string; lastModified?: Date }>,
): Array<{ key: string; label: string }> {
  let front: { key: string; label: string; ts: number } | null = null;
  let back: { key: string; label: string; ts: number } | null = null;

  for (const object of objects) {
    const fileName = object.key.split('/').pop() || object.key;
    const ts = object.lastModified?.getTime() || 0;
    const entry = { key: object.key, label: labelForVaultKey(object.key), ts };

    if (fileName.startsWith('front_')) {
      if (!front || ts > front.ts) front = entry;
      continue;
    }
    if (fileName.startsWith('back_')) {
      if (!back || ts > back.ts) back = entry;
    }
  }

  const picked: Array<{ key: string; label: string }> = [];
  if (front) picked.push({ key: front.key, label: front.label });
  if (back) picked.push({ key: back.key, label: back.label });
  return picked;
}

async function getVaultKeysForSession(
  userId: string,
  verificationId: string,
  sessionOcr?: { frontImageKey?: string; backImageKey?: string },
): Promise<Array<{ key: string; label: string }>> {
  const merged = new Map<string, { key: string; label: string }>();

  if (verificationId && userId) {
    const prefix = buildVaultSessionPrefix(userId, verificationId);
    const objects = await minioService.listObjectKeys(prefix);
    const existingKeys = new Set(objects.map((item) => item.key));

    if (sessionOcr?.frontImageKey && existingKeys.has(sessionOcr.frontImageKey)) {
      merged.set(sessionOcr.frontImageKey, {
        key: sessionOcr.frontImageKey,
        label: 'Aadhaar front',
      });
    }
    if (sessionOcr?.backImageKey && existingKeys.has(sessionOcr.backImageKey)) {
      merged.set(sessionOcr.backImageKey, {
        key: sessionOcr.backImageKey,
        label: 'Aadhaar back',
      });
    }

    for (const item of pickLatestVaultSideKeys(objects)) {
      merged.set(item.key, item);
    }
  }

  const ordered: Array<{ key: string; label: string }> = [];
  for (const item of merged.values()) {
    if (item.label === 'Aadhaar front') ordered.unshift(item);
    else if (item.label === 'Aadhaar back') ordered.push(item);
    else ordered.push(item);
  }

  return ordered.sort((a, b) => {
    const rank = (label: string) =>
      label === 'Aadhaar front' ? 0 : label === 'Aadhaar back' ? 1 : 2;
    return rank(a.label) - rank(b.label);
  });
}

/**
 * Fetch Aadhaar image presigned URLs from the KYC vault via MinIO.
 *
 * Lookup strategy (in priority order):
 *  1. KycSession by verification_id (the `eh_abc123...` string from user.aadhaarKyc.verificationId)
 *  2. KycSession by userId + sessionType fallback (when verificationId is missing)
 *  3. Legacy documents / imageUrls already stored on the user profile
 *
 * NOTE: user.aadhaarKyc.id  = MongoDB _id  (do NOT use for verification_id query)
 *       user.aadhaarKyc.verificationId = verification_id (eh_...)  ← use this
 */
async function getAadhaarDocuments(
  user: any,
  verificationId: string,
  userId: string,
  /** Admin-upload session ID (admin_upload_...) — searched as a separate MinIO prefix */
  adminSessionId?: string,
): Promise<Array<{ label: string; url: string }>> {
  if (minioService.isReady) {
    try {
      const sessionProjection = {
        verification_id: 1,
        'ocr.frontImageKey': 1,
        'ocr.backImageKey': 1,
      };
      const sessionSort = { updatedAt: -1, createdAt: -1 } as const;

      // 1. If this is an admin-upload session, search that MinIO prefix first.
      //    Admin uploads store objects under aadhaar-ocr/{userId}/{adminSessionId}/
      //    and never create a KycSession record, so skip the DB lookup entirely.
      if (adminSessionId && adminSessionId.startsWith('admin_upload_')) {
        const adminKeys = await getVaultKeysForSession(userId, adminSessionId, undefined);
        if (adminKeys.length > 0) {
          const adminDocs = await minioService.getPresignedUrls(adminKeys);
          if (adminDocs.length > 0) {
            logger.debug('KycReviewController: served admin-upload images from vault', {
              adminSessionId,
              userId,
              count: adminDocs.length,
            });
            return adminDocs;
          }
        }
        logger.warn('KycReviewController: admin-upload session had no vault images', {
          adminSessionId,
          userId,
        });
      }

      // 2. Prefer exact verification_id match (DigiLocker / OCR sessions), then fall
      //    back to the latest OCR session for the user.
      let session = verificationId && !verificationId.startsWith('admin_upload_')
        ? await KycSession.findOne({ verification_id: verificationId }, sessionProjection)
            .sort(sessionSort)
            .lean()
        : null;

      if (!session?.ocr?.frontImageKey && !session?.ocr?.backImageKey) {
        session = await KycSession.findOne(
          { userId, sessionType: 'aadhaar_ocr' },
          sessionProjection,
        )
          .sort(sessionSort)
          .lean();
      }

      if (session?.ocr || (verificationId && !verificationId.startsWith('admin_upload_'))) {
        const keysToSign = await getVaultKeysForSession(
          userId,
          verificationId || String(session?.verification_id || ''),
          session?.ocr,
        );
        if (keysToSign.length > 0) {
          const docs = await minioService.getPresignedUrls(keysToSign);
          if (docs.length > 0) return docs;
          logger.warn('KycReviewController: KycSession had image keys but presigning returned none', {
            verificationId,
            userId,
            keys: keysToSign.map((item) => item.key),
          });
        }
      } else {
        logger.debug('KycReviewController: no KycSession OCR image keys found', {
          verificationId,
          userId,
        });
      }
    } catch (error: any) {
      logger.warn('KycReviewController: failed to fetch KycSession image keys', {
        verificationId,
        userId,
        error: error.message,
      });
    }
  }

  // --- Fallback: legacy documents / imageUrls stored on user profile ---
  const rawDocuments = user?.aadhaarKyc?.documents;
  if (Array.isArray(rawDocuments) && rawDocuments.length > 0) {
    return rawDocuments
      .map((item: any, index: number) => ({
        label: String(item?.label || `Aadhaar image ${index + 1}`),
        url: String(item?.url || ''),
      }))
      .filter((item: { label: string; url: string }) => item.url);
  }

  const imageUrls = Array.isArray(user?.aadhaarKyc?.imageUrls) ? user.aadhaarKyc.imageUrls : [];
  return imageUrls
    .map((url: unknown, index: number) => ({
      label: `Aadhaar image ${index + 1}`,
      url: String(url || ''),
    }))
    .filter((item: { label: string; url: string }) => item.url);
}

async function filterRowsWithoutAadhaarImages(rows: any[]): Promise<any[]> {
  const rowsWithImages: any[] = [];
  const lookupBatchSize = 10;

  for (let offset = 0; offset < rows.length; offset += lookupBatchSize) {
    const batch = rows.slice(offset, offset + lookupBatchSize);
    const results = await Promise.all(
      batch.map(async (row) => {
        const adminSessionId = row.isManualUpload ? row.sessionId : undefined;
        const documents = await getAadhaarDocuments(
          null,
          String(row.verificationId || ''),
          String(row.userId || ''),
          adminSessionId,
        );
        return documents.length > 0 ? row : null;
      }),
    );

    rowsWithImages.push(...results.filter(Boolean));
  }

  return rowsWithImages;
}

async function buildReviewRows() {
  // Notification-driven approach: only show users who have triggered an Aadhaar
  // KYC review event (aadhaar_verification_failed or aadhaar_verification_under_review).
  // Parallelize notifications, pending reviews, and session userIds
  const [notifications, pendingReviews, sessionUserIds] = await Promise.all([
    AdminNotification.find({
      dashboardType: DashboardType.MAIN_ADMIN,
      type: { $in: AADHAAR_NOTIFICATION_TYPES },
    })
      .sort({ createdAt: -1 })
      .limit(300)
      .select('_id metadata createdAt type dashboardType')
      .lean(),
    KycReview.find({
      $or: [
        { reviewStatus: 'pending' },
        { followUpStatus: 'followup_uploaded' },
      ],
    })
      .select('userId')
      .lean(),
    KycSession.distinct('userId', {
      sessionType: 'aadhaar_ocr',
      visibleStatus: { $in: ['expired', 'under_review', 'failed', 'rejected', 'pending'] },
    }),
  ]);

  const latestByUserId = new Map<string, any>();
  for (const notification of notifications) {
    const userId = String(notification.metadata?.userId || '').trim();
    if (!userId || latestByUserId.has(userId)) continue;
    latestByUserId.set(userId, notification);
  }

  const userIdsSet = new Set<string>(latestByUserId.keys());
  for (const review of pendingReviews) {
    const userId = String(review.userId || '').trim();
    if (userId) userIdsSet.add(userId);
  }
  for (const sessionUserId of sessionUserIds) {
    const userId = String(sessionUserId || '').trim();
    if (userId) userIdsSet.add(userId);
  }

  const userIds = Array.from(userIdsSet);
  const objectIdUserIds = userIds.filter((userId) => /^[0-9a-fA-F]{24}$/.test(userId));
  const profiles = userIds.length > 0
    ? await Profile.find({
        $or: [
          { uid: { $in: userIds } },
          ...(objectIdUserIds.length > 0
            ? [{ _id: { $in: objectIdUserIds } }]
            : []),
        ],
      })
        .select('uid name email phone createdAt isAadhaarVerified maskedAadhaar')
        .lean()
    : [];

  const profileById = new Map<string, any>();
  const profileUids = new Set<string>();
  for (const profile of profiles) {
    const profileUid = resolveProfileUid(profile, String(profile._id));
    profileById.set(profileUid, profile);
    profileById.set(String(profile._id), profile);
    profileUids.add(profileUid);
  }

  const [reviewDocs, aadhaarSessions] = await Promise.all([
    KycReview.find({ userId: { $in: Array.from(new Set([...userIds, ...profileUids])) } })
      .select('userId sessionId reviewStatus followUpStatus followUpDate rejectionReason reviewedBy reviewedAt uploadedBy uploadedAt claimedBy claimedAt createdAt updatedAt')
      .lean(),
    profileUids.size > 0
      ? KycSession.aggregate([
          {
            $match: {
              userId: { $in: Array.from(profileUids) },
              sessionType: 'aadhaar_ocr',
            },
          },
          { $sort: { userId: 1, updatedAt: -1, createdAt: -1, _id: -1 } },
          { $group: { _id: '$userId', session: { $first: '$$ROOT' } } },
          { $replaceRoot: { newRoot: '$session' } },
          {
            $project: {
              userId: 1,
              verification_id: 1,
              sessionType: 1,
              status: 1,
              internalStatus: 1,
              visibleStatus: 1,
              failureReason: 1,
              visibleFailureAt: 1,
              updatedAt: 1,
              maskedAadhaar: 1,
              createdAt: 1,
            },
          },
        ])
      : Promise.resolve([]),
  ]);

  const latestSessionByUserId = new Map<string, any>();
  for (const session of aadhaarSessions) {
    if (!latestSessionByUserId.has(String(session.userId))) {
      latestSessionByUserId.set(String(session.userId), session);
    }
  }

  const resolvedUserMap = new Map<string, { user: any; profileUid: string }>();
  for (const userId of userIds) {
    const profile = profileById.get(userId);
    const profileUid = profile ? resolveProfileUid(profile, userId) : userId;
    const aadhaarKyc = latestSessionByUserId.get(profileUid);
    resolvedUserMap.set(userId, {
      user: profile
        ? {
            ...profile,
            userId: profileUid,
            aadhaarKyc: aadhaarKyc
              ? {
                  ...aadhaarKyc,
                  id: String(aadhaarKyc._id),
                  verificationId: aadhaarKyc.verification_id,
                }
              : null,
          }
        : null,
      profileUid,
    });
  }

  const reviewMap = new Map<string, any>();
  const pendingManualUploadReviews = latestPendingManualUploadReviews(reviewDocs);
  for (const review of reviewDocs) {
    reviewMap.set(`${review.userId}:${review.sessionId || ''}`, review);
  }
  const fallbackReviewMap = new Map<string, any>();
  for (const review of reviewDocs) {
    fallbackReviewMap.set(review.userId, review);
  }

  const rows = userIds.map((userId) => {
    const notification = latestByUserId.get(userId);
    const resolved = resolvedUserMap.get(userId);
    const user = resolved?.user || null;
    const profileUid = resolved?.profileUid || userId;

    // aadhaarKyc.verificationId = the `verification_id` (eh_...) string stored in KycSession.
    // aadhaarKyc.id             = MongoDB _id — do NOT use for KycSession lookup.
    const pendingManualUploadReview =
      pendingManualUploadReviews.get(profileUid) || pendingManualUploadReviews.get(userId);
    const manualSessionId = String(
      pendingManualUploadReview?.sessionId || notification?.metadata?.sessionId || '',
    );
    const verificationId = String(
      user?.aadhaarKyc?.verificationId ||
      notification?.metadata?.verificationId ||
      notification?.metadata?.sessionId ||
      '',
    );
    // sessionId is used for KycReview record keying (can be verificationId or a legacy id)
    const sessionId = manualSessionId.startsWith('admin_upload_')
      ? manualSessionId
      : verificationId || String(user?.aadhaarKyc?.id || '');
    
    // Check both profileUid and unresolved userId keys in review maps
    const exactReview = reviewMap.get(`${profileUid}:${sessionId}`) || reviewMap.get(`${userId}:${sessionId}`) || null;
    const previousReview = fallbackReviewMap.get(profileUid) || fallbackReviewMap.get(userId) || null;
    const review = pendingManualUploadReview || exactReview || previousReview || null;
    const hasNewUploadAfterReview =
      !exactReview && Boolean(sessionId) && Boolean(previousReview?.sessionId);

    const claimedBy = review?.claimedBy || null;
    const claimedAt = review?.claimedAt || null;

    // Detect manual admin-upload sessions (sessionId starts with "admin_upload_").
    // The review document holds the canonical admin sessionId even when verificationId
    // points to an older DigiLocker session, so we must use it for MinIO lookup.
    const isManualUpload = sessionId.startsWith('admin_upload_');
    const uploadedBy = review?.uploadedBy || null;

    // Resolve the admin upload session ID from the review record if available.
    // This ensures we always look in the correct MinIO prefix for admin uploads,
    // even when the user also has a prior DigiLocker verificationId.
    const adminSessionId =
      (review?.sessionId && String(review.sessionId).startsWith('admin_upload_')
        ? review.sessionId
        : undefined) ||
      (notification?.metadata?.sessionId && String(notification.metadata.sessionId).startsWith('admin_upload_')
        ? notification.metadata.sessionId
        : undefined);

    // Resolve presigned Aadhaar image URLs from the KYC vault.
    // For admin uploads, adminSessionId takes priority over verificationId.
    const documents: any[] = [];

    return {
      notificationId: notification ? String(notification._id) : '',
      userId,
      userName: user?.name || notification?.metadata?.userName || 'Unknown user',
      userEmail: user?.email || notification?.metadata?.userEmail || '',
      userPhone: user?.phone || notification?.metadata?.userPhone || '',
      registeredAt: String(user?.createdAt || user?.created_at || notification?.createdAt || ''),
      aadhaar: getAadhaarStatus(user, notification) || 'Under Review',
      failureReason:
        user?.aadhaarKyc?.failureReason ||
        notification?.metadata?.failureReason ||
        review?.rejectionReason ||
        '',
      failedOn:
        user?.aadhaarKyc?.visibleFailureAt ||
        notification?.createdAt ||
        user?.aadhaarKyc?.updatedAt ||
        null,
      // Use notification.createdAt as the primary sort key — this is the immutable
      // timestamp of the KYC event (failure / under-review trigger). Falling back to
      // aadhaarKyc.updatedAt only when no notification exists (e.g. KycSession-only rows).
      // Do NOT prefer aadhaarKyc.updatedAt first: it gets mutated whenever an admin
      // verifies/accepts the user, causing accepted users to sort above pending ones.
      aadhaarUpdatedAt: notification?.createdAt || user?.aadhaarKyc?.updatedAt || null,
      followUpStatus: hasNewUploadAfterReview ? 'followup_uploaded' : review?.followUpStatus || 'none',
      followUpDate: review?.followUpDate || null,
      claimedBy,
      claimedAt,
      reviewStatus: hasNewUploadAfterReview ? 'pending' : review?.reviewStatus || 'pending',
      reviewedBy: review?.reviewedBy || null,
      reviewedAt: review?.reviewedAt || null,
      sessionId,
      verificationId: user?.aadhaarKyc?.verificationId || notification?.metadata?.verificationId || '',
      isAadhaarVerified: isProfileAadhaarVerified(user),
      isManualUpload,
      uploadedBy,
      uploadedAt: review?.uploadedAt || null,
      documents,
      profileUrl: `/users/${encodeURIComponent(userId)}?tab=verification`,
    };
  });

  return filterRowsWithoutAadhaarImages(rows);
}

const REVIEW_ROWS_CACHE_TTL_MS = 30_000;
let reviewRowsCache: { rows: any[]; expiresAt: number } | null = null;
let reviewRowsBuildPromise: Promise<any[]> | null = null;
let reviewRowsCacheVersion = 0;

function invalidateReviewRowsCache(): void {
  reviewRowsCacheVersion += 1;
  reviewRowsCache = null;
  reviewRowsBuildPromise = null;
  AadhaarFollowUpController.invalidateCache();
}

async function getReviewRows(): Promise<any[]> {
  const now = Date.now();

  // 1. Fresh cache: return immediately (< 1ms)
  if (reviewRowsCache && reviewRowsCache.expiresAt > now) {
    return reviewRowsCache.rows;
  }

  // 2. Stale-while-revalidate: serve stale cache immediately, refresh in background
  if (reviewRowsCache && reviewRowsCache.rows.length > 0) {
    if (!reviewRowsBuildPromise) {
      const version = reviewRowsCacheVersion;
      reviewRowsBuildPromise = buildReviewRows()
        .then((newRows) => {
          if (version === reviewRowsCacheVersion) {
            reviewRowsCache = { rows: newRows, expiresAt: Date.now() + REVIEW_ROWS_CACHE_TTL_MS };
          }
          return newRows;
        })
        .catch((err) => {
          logger.warn('KycReviewController: background review rows refresh failed', err);
          return reviewRowsCache!.rows;
        })
        .finally(() => {
          reviewRowsBuildPromise = null;
        });
    }
    return reviewRowsCache.rows;
  }

  // 3. Cold start: wait for build
  if (reviewRowsBuildPromise) return reviewRowsBuildPromise;

  const version = reviewRowsCacheVersion;
  const buildPromise = buildReviewRows();
  reviewRowsBuildPromise = buildPromise;

  try {
    const rows = await buildPromise;
    if (version === reviewRowsCacheVersion) {
      reviewRowsCache = { rows, expiresAt: Date.now() + REVIEW_ROWS_CACHE_TTL_MS };
    }
    return rows;
  } finally {
    if (reviewRowsBuildPromise === buildPromise) {
      reviewRowsBuildPromise = null;
    }
  }
}

/**
 * Like buildReviewRows but scoped to a known list of userIds.
 * Used by myClaims so that claimed reviews always appear regardless of whether
 * the user has a recent notification or a pending KycSession.
 */
async function buildReviewRowsForUserIds(req: Request, userIds: string[]) {
  if (userIds.length === 0) return [];

  // Deduplicate
  const uniqueUserIds = Array.from(new Set(userIds));

  // Fetch all notifications for these users (no limit, scoped to these users)
  const notifications = await AdminNotification.find({
    dashboardType: DashboardType.MAIN_ADMIN,
    type: { $in: AADHAAR_NOTIFICATION_TYPES },
    'metadata.userId': { $in: uniqueUserIds },
  })
    .sort({ createdAt: -1 })
    .lean();

  const latestByUserId = new Map<string, any>();
  for (const notification of notifications) {
    const userId = String(notification.metadata?.userId || '').trim();
    if (!userId || latestByUserId.has(userId)) continue;
    latestByUserId.set(userId, notification);
  }

  // Resolve all user profiles
  const resolvedUsers = await Promise.all(
    uniqueUserIds.map(async (userId) => {
      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('KYC review user enrichment failed (myClaims)', {
          userId,
          error: error.message,
        });
      }
      const profileUid = resolveProfileUid(user, userId);
      return { userId, user, profileUid };
    })
  );

  const resolvedUserMap = new Map<string, { user: any; profileUid: string }>();
  const allLookupIds = new Set<string>();
  for (const item of resolvedUsers) {
    resolvedUserMap.set(item.userId, { user: item.user, profileUid: item.profileUid });
    allLookupIds.add(item.userId);
    allLookupIds.add(item.profileUid);
  }

  const reviewDocs = await KycReview.find({ userId: { $in: Array.from(allLookupIds) } }).lean();
  const reviewMap = new Map<string, any>();
  const pendingManualUploadReviews = latestPendingManualUploadReviews(reviewDocs);
  for (const review of reviewDocs) {
    reviewMap.set(`${review.userId}:${review.sessionId || ''}`, review);
  }
  const fallbackReviewMap = new Map<string, any>();
  for (const review of reviewDocs) {
    fallbackReviewMap.set(review.userId, review);
  }

  const rowPromises = uniqueUserIds.map(async (userId) => {
    const notification = latestByUserId.get(userId);
    const resolved = resolvedUserMap.get(userId);
    const user = resolved?.user || null;
    const profileUid = resolved?.profileUid || userId;

    const pendingManualUploadReview =
      pendingManualUploadReviews.get(profileUid) || pendingManualUploadReviews.get(userId);
    const manualSessionId = String(
      pendingManualUploadReview?.sessionId || notification?.metadata?.sessionId || '',
    );
    const verificationId = String(
      user?.aadhaarKyc?.verificationId ||
      notification?.metadata?.verificationId ||
      notification?.metadata?.sessionId ||
      '',
    );
    const sessionId = manualSessionId.startsWith('admin_upload_')
      ? manualSessionId
      : verificationId || String(user?.aadhaarKyc?.id || '');

    const exactReview = reviewMap.get(`${profileUid}:${sessionId}`) || reviewMap.get(`${userId}:${sessionId}`) || null;
    const previousReview = fallbackReviewMap.get(profileUid) || fallbackReviewMap.get(userId) || null;
    const review = pendingManualUploadReview || exactReview || previousReview || null;
    const hasNewUploadAfterReview =
      !exactReview && Boolean(sessionId) && Boolean(previousReview?.sessionId);

    const claimedBy = review?.claimedBy || null;
    const claimedAt = review?.claimedAt || null;

    const isManualUpload = sessionId.startsWith('admin_upload_');
    const uploadedBy = review?.uploadedBy || null;

    const adminSessionId =
      (review?.sessionId && String(review.sessionId).startsWith('admin_upload_')
        ? review.sessionId
        : undefined) ||
      (notification?.metadata?.sessionId && String(notification.metadata.sessionId).startsWith('admin_upload_')
        ? notification.metadata.sessionId
        : undefined);

    const documents: any[] = [];

    return {
      notificationId: notification ? String(notification._id) : '',
      userId,
      userName: user?.name || notification?.metadata?.userName || 'Unknown user',
      userEmail: user?.email || notification?.metadata?.userEmail || '',
      userPhone: user?.phone || notification?.metadata?.userPhone || '',
      registeredAt: String(user?.createdAt || user?.created_at || notification?.createdAt || ''),
      aadhaar: getAadhaarStatus(user, notification) || 'Under Review',
      failureReason:
        user?.aadhaarKyc?.failureReason ||
        notification?.metadata?.failureReason ||
        review?.rejectionReason ||
        '',
      failedOn:
        user?.aadhaarKyc?.visibleFailureAt ||
        notification?.createdAt ||
        user?.aadhaarKyc?.updatedAt ||
        null,
      // Same fix as buildReviewRows: prefer notification.createdAt (immutable event time).
      aadhaarUpdatedAt: notification?.createdAt || user?.aadhaarKyc?.updatedAt || null,
      followUpStatus: hasNewUploadAfterReview ? 'followup_uploaded' : review?.followUpStatus || 'none',
      followUpDate: review?.followUpDate || null,
      claimedBy,
      claimedAt,
      reviewStatus: hasNewUploadAfterReview ? 'pending' : review?.reviewStatus || 'pending',
      reviewedBy: review?.reviewedBy || null,
      reviewedAt: review?.reviewedAt || null,
      sessionId,
      verificationId: user?.aadhaarKyc?.verificationId || notification?.metadata?.verificationId || '',
      isAadhaarVerified: isProfileAadhaarVerified(user),
      isManualUpload,
      uploadedBy,
      uploadedAt: review?.uploadedAt || null,
      documents,
      profileUrl: `/users/${encodeURIComponent(userId)}?tab=verification`,
    };
  });

  const rows = await Promise.all(rowPromises);
  return filterRowsWithoutAadhaarImages(rows);
}

// ──────────────────────────────────────────────────────────────────────────────
// Admin-initiated Aadhaar document upload
// ──────────────────────────────────────────────────────────────────────────────

const ALLOWED_UPLOAD_SIDES = ['front', 'back'] as const;
type AadhaarSide = (typeof ALLOWED_UPLOAD_SIDES)[number];

function isValidSide(value: unknown): value is AadhaarSide {
  return ALLOWED_UPLOAD_SIDES.includes(value as AadhaarSide);
}

/**
 * Generate a fresh admin-upload session ID for this batch.
 * Format: admin_upload_{userId}_{timestamp}
 * Each new upload batch (front+back pair) gets its own folder so re-uploads
 * never mix old and new images. The KYC review panel always picks the latest
 * pair via pickLatestVaultSideKeys which sorts by lastModified descending.
 */
function newAdminUploadSessionId(userId: string): string {
  return `admin_upload_${userId}_${Date.now()}`;
}

/**
 * GET /api/v1/kyc-reviews/:userId/upload-status
 *
 * Returns whether admin-uploaded photos exist for this user and, if so,
 * the most recent session details.  Used by the UI to decide whether to show
 * "Upload photos" or "Re-upload photos".
 */

/**
 * POST /api/v1/kyc-reviews/:userId/upload-aadhaar
 *
 * Uploads a single Aadhaar photo (front or back) to the KYC vault on behalf
 * of a user.  The caller must pass `sessionId` in the form body so that both
 * front and back of the same batch land in the same folder.
 *
 * Flow:
 *   1. Frontend calls GET upload-status to get (or create) a sessionId.
 *   2. Front image uploaded with that sessionId.
 *   3. Back image uploaded with the same sessionId.
 *   4. After back-side upload, notification is sent and KycReview is upserted.
 *
 * On re-upload the frontend generates a brand-new sessionId (from the
 * newAdminUploadSessionId helper echoed in the upload-status response) so
 * the new batch lives in a different prefix and the review panel picks only
 * the latest pair.
 */

export class KycReviewController {
  /**
   * Pre-warm KYC review cache on server startup
   */
  public static warmCache(): void {
    getReviewRows()
      .then((rows) => {
        logger.info(`✅ KycReviewController: cache warmed with ${rows.length} rows`);
      })
      .catch((err) => {
        logger.warn('KycReviewController: failed to warm cache on startup', err);
      });
  }

  /** Returns existing upload info so the UI can show "Re-upload" if photos exist. */
  static async getUploadStatus(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const { userId } = req.params;

      // Find the most recent KycReview for this user that has an admin-upload sessionId
      const review = await KycReview.findOne({
        userId,
        sessionId: { $regex: /^admin_upload_/ },
      })
        .sort({ updatedAt: -1 })
        .lean();

      // Generate a fresh session ID that the frontend will use for the next upload batch.
      // This ensures re-uploads always land in a new folder.
      const nextSessionId = newAdminUploadSessionId(userId);

      if (!review) {
        res.json({
          success: true,
          data: {
            hasUpload: false,
            sessionId: null,
            uploadedAt: null,
            reviewStatus: null,
            nextSessionId,
            claimedBy: null,
            claimedAt: null,
          },
        });
        return;
      }

      res.json({
        success: true,
        data: {
          hasUpload: true,
          sessionId: review.sessionId,
          uploadedAt: review.updatedAt,
          reviewStatus: review.reviewStatus,
          nextSessionId,
          claimedBy: review.claimedBy || null,
          claimedAt: review.claimedAt || null,
        },
      });
    } catch (error: any) {
      logger.error('getUploadStatus error:', error);
      res.status(500).json({ success: false, error: 'Failed to get upload status' });
    }
  }

  static async uploadAadhaarDocument(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const { userId } = req.params;

      // Restrict upload if claimed by someone else
      const review = await KycReview.findOne({ userId }).sort({ updatedAt: -1 }).lean();
      if (review && review.claimedBy && review.claimedBy.userId !== req.admin!.userId && !req.admin!.isSuperAdmin) {
        res.status(403).json({ success: false, error: 'This review is claimed by another admin' });
        return;
      }

      const side = String(req.body?.side || '').trim().toLowerCase();

      if (!isValidSide(side)) {
        res.status(400).json({ success: false, error: 'side must be "front" or "back"' });
        return;
      }

      const file = (req as Request & { file?: Express.Multer.File }).file;
      if (!file) {
        res.status(400).json({ success: false, error: 'Image file is required' });
        return;
      }

      // sessionId must be provided by the caller (from upload-status nextSessionId)
      // so front and back of the same batch share the same folder.
      const sessionId = String(req.body?.sessionId || '').trim();
      if (!sessionId) {
        res.status(400).json({ success: false, error: 'sessionId is required' });
        return;
      }

      if (!minioService.isReady) {
        res.status(503).json({
          success: false,
          error: 'Storage service not available. Please configure MinIO/S3.',
        });
        return;
      }

      // Fetch user profile for notification metadata
      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (err: any) {
        logger.warn('uploadAadhaarDocument: user lookup failed', { userId, error: err.message });
      }

      const existingVerificationId = String(user?.aadhaarKyc?.verificationId || '').trim();

      // Build object key — side prefix ensures pickLatestVaultSideKeys can identify front/back
      const timestamp = Date.now();
      const ext = file.mimetype.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
      const objectKey = `aadhaar-ocr/${userId}/${sessionId}/${side}_${timestamp}.${ext}`;

      // ── Write directly to the KYC vault bucket ──────────────────────────────
      await minioService.uploadFile(objectKey, file.buffer, file.mimetype);

      logger.info('Admin uploaded Aadhaar document to KYC vault', {
        adminUserId: req.admin!.userId,
        userId,
        side,
        objectKey,
        bucket: 'extrahand-kyc-vault (via MinioService)',
      });

      // ── After back-side upload: notify + upsert KycReview ───────────────────
      if (side === 'back') {
        // Upsert KycReview with this sessionId (new batch = new record keyed by sessionId)
        try {
          await KycReview.findOneAndUpdate(
            { userId, sessionId },
            {
              $set: {
                userId,
                sessionId,
                verificationId: existingVerificationId || '',
                reviewStatus: 'pending',
                followUpStatus: 'none',
                followUpDate: null,
                rejectionReason: '',
                uploadedBy: {
                  userId: req.admin!.userId,
                  email: req.admin!.email,
                  name: req.admin!.name,
                },
                uploadedAt: new Date(),
              },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          );
          invalidateReviewRowsCache();
        } catch (reviewErr: any) {
          logger.warn('Failed to upsert KycReview after admin upload', {
            userId,
            error: reviewErr.message,
          });
        }

        // Send notification to operations admin (cyclic round-robin)
        try {
          const payload = {
            type: 'aadhaar_verification_under_review' as const,
            userId,
            userName: user?.name || undefined,
            userEmail: user?.email || undefined,
            userPhone: user?.phone || undefined,
            status: 'under_review',
            verificationId: sessionId,
            sessionId,
            occurredAt: new Date().toISOString(),
          };
          const notifResult = await createAadhaarKycAdminNotification(payload);
          logger.info('Aadhaar under_review notification sent after admin upload', {
            userId,
            notificationId: notifResult.notificationId,
          });
        } catch (notifErr: any) {
          logger.warn('Failed to send aadhaar_verification_under_review notification', {
            userId,
            error: notifErr.message,
          });
        }
      }

      res.json({
        success: true,
        data: {
          side,
          objectKey,
          sessionId,
          message:
            side === 'back'
              ? 'Both Aadhaar photos uploaded. Notification sent to operations admin.'
              : 'Front photo uploaded. Please upload the back side next.',
        },
      });
    } catch (error: any) {
      logger.error('uploadAadhaarDocument error:', error);
      res.status(500).json({ success: false, error: 'Failed to upload Aadhaar document' });
    }
  }

  static async list(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const search = String(req.query.search || '').trim().toLowerCase();
      const reviewStatus = String(req.query.reviewStatus || 'all').trim().toLowerCase();
      const followUpStatus = String(req.query.followUpStatus || 'all').trim().toLowerCase();
      const includeVerified = String(req.query.includeVerified || 'false').trim().toLowerCase() === 'true';
      const sortOrder = String(req.query.sortOrder || 'newest').trim().toLowerCase();
      const page = Math.max(1, parseInt(String(req.query.page || '1')));
      const limit = Math.max(1, parseInt(String(req.query.limit || '20')));

      let rows = await getReviewRows();

      rows = rows.filter((row) => shouldShowKycReviewRow(row, reviewStatus));

      // Filter: operations admin only sees unclaimed reviews
      if (!req.admin?.isSuperAdmin) {
        rows = rows.filter((row) => !row.claimedBy);
      }

      if (reviewStatus !== 'all') {
        if (isAcceptedFilter(reviewStatus)) {
          rows = rows.filter((row) => row.reviewStatus === 'accepted' || row.isAadhaarVerified);
        } else if (isRejectedFilter(reviewStatus)) {
          rows = rows.filter((row) => row.reviewStatus === 'rejected');
        } else if (reviewStatus === 'pending') {
          rows = rows.filter(
            (row) =>
              !row.isAadhaarVerified &&
              row.reviewStatus !== 'accepted' &&
              row.reviewStatus !== 'rejected',
          );
        } else {
          rows = rows.filter((row) => row.reviewStatus === reviewStatus);
        }
      }

      if (!includeVerified) {
        rows = rows.filter((row) => !row.isAadhaarVerified);
      }

      if (followUpStatus !== 'all') {
        rows = rows.filter((row) => row.followUpStatus === followUpStatus);
      }

      if (search) {
        rows = rows.filter((row) =>
          [
            row.userName,
            row.userEmail,
            row.userPhone,
            row.userId,
            row.aadhaar,
            row.failureReason,
            row.claimedBy ? `${row.claimedBy.name} ${row.claimedBy.email}` : '',
          ]
            .join(' ')
            .toLowerCase()
            .includes(search),
        );
      }

      // Sort by the displayed date in the table:
      // For manual admin uploads: uploadedAt
      // For all others: failedOn (fallback to aadhaarUpdatedAt or registeredAt)
      rows.sort((a, b) => {
        const getRowTime = (row: any) => {
          const primaryDate = row.isManualUpload ? row.uploadedAt : (row.failedOn || row.aadhaarUpdatedAt);
          const time = primaryDate ? new Date(primaryDate).getTime() : 0;
          return time || (row.registeredAt ? new Date(row.registeredAt).getTime() : 0);
        };

        const aTime = getRowTime(a);
        const bTime = getRowTime(b);

        if (sortOrder === 'oldest') return aTime - bTime;
        return bTime - aTime;
      });

      // Paginate
      const total = rows.length;
      const startIndex = (page - 1) * limit;
      const paginatedRows = rows.slice(startIndex, startIndex + limit);
      const pages = Math.ceil(total / limit);

      res.json({
        success: true,
        data: paginatedRows,
        pagination: {
          page,
          limit,
          total,
          pages,
        },
      });
    } catch (error: any) {
      logger.error('List KYC reviews error:', error);
      res.status(500).json({ success: false, error: 'Failed to list KYC reviews' });
    }
  }

  static async delete(req: Request, res: Response): Promise<void> {
    if (!isAllReviewsRole(req)) {
      res.status(req.admin ? 403 : 401).json({
        success: false,
        error: req.admin ? 'Super admin access required' : 'Authentication required',
      });
      return;
    }

    const userId = String(req.params.userId || '').trim();
    if (!userId) {
      res.status(400).json({ success: false, error: 'User ID is required' });
      return;
    }

    if (!minioService.isReady) {
      res.status(503).json({
        success: false,
        error: 'Storage service is unavailable. KYC data was not deleted.',
      });
      return;
    }

    try {
      const [sessions, reviews] = await Promise.all([
        KycSession.find({ userId, sessionType: 'aadhaar_ocr' })
          .select('ocr.frontImageKey ocr.backImageKey')
          .lean(),
        KycReview.find({ userId }).select('sessionId verificationId').lean(),
      ]);
      const imageKeys = sessions.flatMap((session) =>
        [session.ocr?.frontImageKey, session.ocr?.backImageKey].filter(
          (key): key is string => Boolean(key),
        ),
      );

      const deletedImages = await minioService.deleteKycVaultObjectsForUser(userId, imageKeys);
      const verificationReset = await userServiceClient.resetAadhaarVerification(userId);
      const deletedReviews = await KycReview.deleteMany({ userId });
      const deletedNotifications = await AdminNotification.deleteMany({
        ...notificationQuery(req),
        'metadata.userId': userId,
      });

      invalidateReviewRowsCache();
      logger.info('KYC review data permanently deleted', {
        adminUserId: req.admin!.userId,
        userId,
        deletedImages,
        deletedSessions: verificationReset.deletedKycSessions || 0,
        deletedVerifications: verificationReset.deletedVerifications || 0,
        deletedReviews: deletedReviews.deletedCount || 0,
        deletedNotifications: deletedNotifications.deletedCount || 0,
      });

      res.json({
        success: true,
        data: {
          deletedImages,
          deletedSessions: verificationReset.deletedKycSessions || 0,
          deletedVerifications: verificationReset.deletedVerifications || 0,
          deletedReviews: deletedReviews.deletedCount || 0,
          deletedNotifications: deletedNotifications.deletedCount || 0,
        },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Delete KYC review data error:', {
        userId,
        adminUserId: req.admin!.userId,
        error: message,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to permanently delete KYC review data',
      });
    }
  }

  static async accept(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const { userId } = req.params;
      const { sessionId, verificationId } = req.body || {};

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Accept KYC review: user lookup failed', { userId, error: error.message });
      }

      const profileUid = resolveProfileUid(user, userId);

      if (isProfileAadhaarVerified(user)) {
        res.status(400).json({
          success: false,
          error: 'Aadhaar is already verified for this user',
        });
        return;
      }

      let maskedAadhaar =
        user?.maskedAadhaar ||
        (typeof user?.aadhaarKyc?.maskedAadhaar === 'string' ? user.aadhaarKyc.maskedAadhaar : undefined);

      if (!maskedAadhaar && verificationId) {
        const session = await KycSession.findOne(
          { verification_id: verificationId },
          { 'ocr.maskedAadhaar': 1 },
        ).lean();
        maskedAadhaar = session?.ocr?.maskedAadhaar;
      }

      const verifiedAt = new Date().toISOString();
      await userServiceClient.updateAadhaarVerification(
        profileUid,
        {
          isAadhaarVerified: true,
          aadhaarVerifiedAt: verifiedAt,
          ...(maskedAadhaar ? { maskedAadhaar } : {}),
          status: 'verified',
          internalStatus: 'verified',
          visibleStatus: 'Verified',
        },
        req.admin!.userId,
      );

      await syncKycSessionVerified(profileUid, verificationId || sessionId || undefined);

      const review = await KycReview.findOneAndUpdate(
        { userId: profileUid, sessionId: sessionId || '' },
        {
          $set: {
            userId: profileUid,
            sessionId: sessionId || '',
            verificationId: verificationId || '',
            reviewStatus: 'accepted',
            followUpStatus: 'none',
            followUpDate: null,
            rejectionReason: '',
            reviewedBy: actor(req),
            reviewedAt: new Date(),
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      ).lean();
      invalidateReviewRowsCache();

      res.json({
        success: true,
        data: {
          ...review,
          isAadhaarVerified: true,
          aadhaarVerifiedAt: verifiedAt,
        },
      });
    } catch (error: any) {
      logger.error('Accept KYC review error:', error);
      res.status(500).json({
        success: false,
        error: error.response?.data?.error || error.message || 'Failed to accept Aadhaar review',
      });
    }
  }

  static async reject(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const { userId } = req.params;
      const { sessionId, verificationId, reason } = req.body || {};
      const followUpStatus = normalizeFollowUpStatus(req.body?.followUpStatus) || 'follow_up';
      const followUpDate = req.body?.followUpDate ? new Date(req.body.followUpDate) : null;

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Reject KYC review: user lookup failed', { userId, error: error.message });
      }

      if (isProfileAadhaarVerified(user)) {
        res.status(400).json({
          success: false,
          error: 'Cannot reject: Aadhaar is already verified for this user',
        });
        return;
      }

      const profileUid = resolveProfileUid(user, userId);

      if (followUpStatus === 'follow_up' && (!followUpDate || Number.isNaN(followUpDate.getTime()))) {
        res.status(400).json({ success: false, error: 'Follow-up date is required' });
        return;
      }

      const review = await KycReview.findOneAndUpdate(
        { userId: profileUid, sessionId: sessionId || '' },
        {
          $set: {
            userId: profileUid,
            sessionId: sessionId || '',
            verificationId: verificationId || '',
            reviewStatus: 'rejected',
            followUpStatus,
            followUpDate: followUpStatus === 'follow_up' ? followUpDate : null,
            rejectionReason: String(reason || '').trim(),
            reviewedBy: actor(req),
            reviewedAt: new Date(),
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      ).lean();
      invalidateReviewRowsCache();

      res.json({ success: true, data: review });
    } catch (error: any) {
      logger.error('Reject KYC review error:', error);
      res.status(500).json({ success: false, error: 'Failed to reject Aadhaar review' });
    }
  }

  static async updateFollowUp(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const { userId } = req.params;
      const followUpStatus = normalizeFollowUpStatus(req.body?.followUpStatus);
      if (!followUpStatus) {
        res.status(400).json({ success: false, error: 'Valid follow-up status is required' });
        return;
      }

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Update KYC follow-up user lookup failed', { userId, error: error.message });
      }
      const profileUid = resolveProfileUid(user, userId);

      let followUpDate = req.body?.followUpDate ? new Date(req.body.followUpDate) : null;
      if (followUpStatus === 'follow_up' && (!followUpDate || Number.isNaN(followUpDate.getTime()))) {
        followUpDate = new Date();
      }

      const reviewStatus = normalizeReviewStatus(req.body?.reviewStatus) || (followUpStatus === 'none' ? 'pending' : 'rejected');
      const review = await KycReview.findOneAndUpdate(
        { userId: profileUid, sessionId: req.body?.sessionId || '' },
        {
          $set: {
            userId: profileUid,
            sessionId: req.body?.sessionId || '',
            verificationId: req.body?.verificationId || '',
            reviewStatus,
            followUpStatus,
            followUpDate: followUpStatus === 'follow_up' ? followUpDate : null,
            reviewedBy: actor(req),
            reviewedAt: new Date(),
            ...(reviewStatus === 'pending' ? { rejectionReason: '' } : {}),
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      ).lean();
      invalidateReviewRowsCache();

      res.json({ success: true, data: review });
    } catch (error: any) {
      logger.error('Update KYC follow-up error:', error);
      res.status(500).json({ success: false, error: 'Failed to update follow-up status' });
    }
  }

  static async claim(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;
    try {
      const { userId } = req.params;
      const { sessionId } = req.body || {};

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Claim KYC review: user lookup failed', { userId, error: error.message });
      }
      const profileUid = resolveProfileUid(user, userId);

      const query = sessionId ? { userId: profileUid, sessionId } : { userId: profileUid };
      let review = await KycReview.findOne(query).sort({ updatedAt: -1 });

      if (review && review.claimedBy && review.claimedBy.userId !== req.admin!.userId) {
        res.status(409).json({ success: false, error: `Review is already claimed by ${review.claimedBy.name}` });
        return;
      }

      const adminActor = actor(req);
      if (!review) {
        review = new KycReview({
          userId: profileUid,
          sessionId: sessionId || '',
          reviewStatus: 'pending',
          followUpStatus: 'none',
          claimedBy: adminActor,
          claimedAt: new Date(),
        });
        await review.save();
      } else {
        review.claimedBy = adminActor;
        review.claimedAt = new Date();
        await review.save();
      }
      invalidateReviewRowsCache();

      res.json({ success: true, data: review });
    } catch (error: any) {
      logger.error('Claim KYC review error:', error);
      res.status(500).json({ success: false, error: 'Failed to claim KYC review' });
    }
  }

  static async unclaim(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;
    try {
      const { userId } = req.params;
      const { sessionId } = req.body || {};

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Unclaim KYC review: user lookup failed', { userId, error: error.message });
      }
      const profileUid = resolveProfileUid(user, userId);

      const query = sessionId ? { userId: profileUid, sessionId } : { userId: profileUid };
      const review = await KycReview.findOne(query).sort({ updatedAt: -1 });

      if (!review) {
        res.status(404).json({ success: false, error: 'KYC review not found' });
        return;
      }

      if (review.claimedBy && review.claimedBy.userId !== req.admin!.userId && !req.admin!.isSuperAdmin) {
        res.status(403).json({ success: false, error: 'You are not the claimer of this review' });
        return;
      }

      review.claimedBy = undefined;
      review.claimedAt = undefined;
      await review.save();
      invalidateReviewRowsCache();

      res.json({ success: true, data: review });
    } catch (error: any) {
      logger.error('Unclaim KYC review error:', error);
      res.status(500).json({ success: false, error: 'Failed to unclaim KYC review' });
    }
  }

  static async transfer(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;
    try {
      const { userId } = req.params;
      const { sessionId, targetAdminUserId } = req.body || {};

      if (!targetAdminUserId) {
        res.status(400).json({ success: false, error: 'targetAdminUserId is required' });
        return;
      }

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Transfer KYC review: user lookup failed', { userId, error: error.message });
      }
      const profileUid = resolveProfileUid(user, userId);

      const query = sessionId ? { userId: profileUid, sessionId } : { userId: profileUid };
      const review = await KycReview.findOne(query).sort({ updatedAt: -1 });

      if (!review) {
        res.status(404).json({ success: false, error: 'KYC review not found' });
        return;
      }

      if (review.claimedBy && review.claimedBy.userId !== req.admin!.userId && !req.admin!.isSuperAdmin) {
        res.status(403).json({ success: false, error: 'You are not the claimer of this review' });
        return;
      }

      const targetAdmin = await AdminUser.findOne({ userId: targetAdminUserId, status: 'active' }).lean();
      if (!targetAdmin) {
        res.status(404).json({ success: false, error: 'Target admin not found or inactive' });
        return;
      }

      review.claimedBy = {
        userId: targetAdmin.userId,
        email: targetAdmin.email,
        name: targetAdmin.name,
      };
      review.claimedAt = new Date();
      await review.save();
      invalidateReviewRowsCache();

      res.json({ success: true, data: review });
    } catch (error: any) {
      logger.error('Transfer KYC review error:', error);
      res.status(500).json({ success: false, error: 'Failed to transfer KYC review' });
    }
  }

  static async myClaims(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;

    try {
      const search = String(req.query.search || '').trim().toLowerCase();
      const reviewStatus = String(req.query.reviewStatus || 'all').trim().toLowerCase();
      const followUpStatus = String(req.query.followUpStatus || 'all').trim().toLowerCase();
      const includeVerified = String(req.query.includeVerified || 'false').trim().toLowerCase() === 'true';
      const sortOrder = String(req.query.sortOrder || 'newest').trim().toLowerCase();
      const page = Math.max(1, parseInt(String(req.query.page || '1')));
      const limit = Math.max(1, parseInt(String(req.query.limit || '20')));

      // DEBUG: Log admin info
      const adminUserId = req.admin!.userId;
      logger.debug('My Claims request', {
        adminUserId,
        adminEmail: req.admin!.email,
        adminName: req.admin!.name,
        filters: { reviewStatus, followUpStatus, includeVerified, sortOrder, page, limit },
      });

      // Fetch ALL reviews claimed by this admin directly — this is the source-of-truth
      // for My Claims and ensures claimed leads are never dropped, even if they don't
      // appear in the notification window or have non-pending KycSession statuses.
      let claimedReviews = await KycReview.find({
        'claimedBy.userId': adminUserId,
      }).lean();
      
      logger.debug('My Claims database query (by userId)', {
        adminUserId,
        adminEmail: req.admin!.email,
        claimedReviewsCount: claimedReviews.length,
        firstReviewUserId: claimedReviews[0]?.userId,
        firstReviewClaimedBy: claimedReviews[0]?.claimedBy,
      });

      // FALLBACK: If no reviews found by userId, try by email (handles userId mismatch scenarios)
      if (claimedReviews.length === 0) {
        logger.warn('No claimed reviews found by userId, trying by email', { adminUserId, adminEmail: req.admin!.email });
        claimedReviews = await KycReview.find({
          'claimedBy.email': req.admin!.email,
        }).lean();
        
        logger.debug('My Claims database query (by email fallback)', {
          adminUserId,
          adminEmail: req.admin!.email,
          claimedReviewsCount: claimedReviews.length,
        });
      }
      
      const claimedUserIds = claimedReviews.map((r) => String(r.userId || '').trim()).filter(Boolean);

      let rows = await buildReviewRowsForUserIds(req, claimedUserIds);

      rows = rows.filter((row) => row.claimedBy?.userId === req.admin!.userId);

      if (reviewStatus !== 'all') {
        if (isAcceptedFilter(reviewStatus)) {
          rows = rows.filter((row) => row.reviewStatus === 'accepted' || row.isAadhaarVerified);
        } else if (isRejectedFilter(reviewStatus)) {
          rows = rows.filter((row) => row.reviewStatus === 'rejected');
        } else if (reviewStatus === 'pending') {
          rows = rows.filter(
            (row) =>
              !row.isAadhaarVerified &&
              row.reviewStatus !== 'accepted' &&
              row.reviewStatus !== 'rejected',
          );
        } else {
          rows = rows.filter((row) => row.reviewStatus === reviewStatus);
        }
      }

      if (!includeVerified) {
        rows = rows.filter((row) => !row.isAadhaarVerified);
      }

      if (followUpStatus !== 'all') {
        rows = rows.filter((row) => row.followUpStatus === followUpStatus);
      }

      if (search) {
        rows = rows.filter((row) =>
          [
            row.userName,
            row.userEmail,
            row.userPhone,
            row.userId,
            row.aadhaar,
            row.failureReason,
          ]
            .join(' ')
            .toLowerCase()
            .includes(search),
        );
      }

      // Sort by the displayed date in the table:
      // For manual admin uploads: uploadedAt
      // For all others: failedOn (fallback to aadhaarUpdatedAt or registeredAt)
      rows.sort((a, b) => {
        const getRowTime = (row: any) => {
          const primaryDate = row.isManualUpload ? row.uploadedAt : (row.failedOn || row.aadhaarUpdatedAt);
          const time = primaryDate ? new Date(primaryDate).getTime() : 0;
          return time || (row.registeredAt ? new Date(row.registeredAt).getTime() : 0);
        };

        const aTime = getRowTime(a);
        const bTime = getRowTime(b);

        if (sortOrder === 'oldest') return aTime - bTime;
        return bTime - aTime;
      });

      const total = rows.length;
      const startIndex = (page - 1) * limit;
      const paginatedRows = rows.slice(startIndex, startIndex + limit);
      const pages = Math.ceil(total / limit);

      logger.debug('My Claims result', {
        adminUserId,
        totalAfterFiltering: total,
        returnedCount: paginatedRows.length,
        pagination: { page, limit, total, pages },
      });

      res.json({
        success: true,
        data: paginatedRows,
        pagination: {
          page,
          limit,
          total,
          pages,
        },
      });
    } catch (error: any) {
      logger.error('List my KYC claims error:', error);
      res.status(500).json({ success: false, error: 'Failed to list my KYC claims' });
    }
  }

  static async getDocuments(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;
    try {
      const { userId } = req.params;
      const sessionId = String(req.query.sessionId || '').trim();
      const verificationId = String(req.query.verificationId || '').trim();

      let user: any = null;
      try {
        const result = await userServiceClient.getUser(userId, req.admin!.userId);
        user = result?.data || result;
      } catch (error: any) {
        logger.warn('Get KYC documents user lookup failed', { userId, error: error.message });
      }
      const profileUid = resolveProfileUid(user, userId);

      const query = sessionId ? { userId: profileUid, sessionId } : { userId: profileUid };
      const review = await KycReview.findOne(query).sort({ updatedAt: -1 }).lean();
      const pendingManualUploadReview = await KycReview.findOne({
        userId: { $in: Array.from(new Set([profileUid, userId])) },
        sessionId: { $regex: /^admin_upload_/ },
        reviewStatus: 'pending',
      })
        .sort({ uploadedAt: -1, updatedAt: -1 })
        .lean();

      const adminSessionId =
        pendingManualUploadReview?.sessionId ||
        (review?.sessionId && String(review.sessionId).startsWith('admin_upload_')
          ? review.sessionId
          : undefined) ||
        (sessionId.startsWith('admin_upload_') ? sessionId : undefined);

      const documents = await getAadhaarDocuments(user, verificationId, userId, adminSessionId);
      res.json({ success: true, data: documents });
    } catch (error: any) {
      logger.error('Get KYC documents error:', error);
      res.status(500).json({ success: false, error: 'Failed to get Aadhaar documents' });
    }
  }

  static async listOpsAdmins(req: Request, res: Response): Promise<void> {
    if (!requireKycReviewAccess(req, res)) return;
    try {
      const admins = await listAllAadhaarKycAdmins();
      res.json({ success: true, data: admins });
    } catch (error: any) {
      logger.error('List ops admins error:', error);
      res.status(500).json({ success: false, error: 'Failed to list operations admins' });
    }
  }
}
