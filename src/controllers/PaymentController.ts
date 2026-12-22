import { Request, Response } from 'express';
import logger from '../config/logger';
import { paymentServiceClient } from '../services/PaymentServiceClient';
import { userServiceClient } from '../services/UserServiceClient';
import { taskServiceClient } from '../services/TaskServiceClient';
import { Profile } from '../models/Profile';
import { AdminUser } from '../models/AdminUser';
import { Task } from '../models/Task';
import { enrichEntities } from '../utils/enrichment';
import { getClientSafeStatus } from '../utils/upstreamHttp';
import { getExcludedCustomerIdentifiers } from '../services/TaskPostedEmailSettingsService';

async function safeGet<T>(
  path: string,
  params?: Record<string, any>,
  fallback?: T
): Promise<T> {
  try {
    return await paymentServiceClient.get(path, params);
  } catch (error: any) {
    logger.error(`PaymentController safeGet failed for ${path}:`, {
      message: error?.message,
      status: error?.response?.status,
      data: error?.response?.data,
    });
    if (fallback !== undefined) {
      return fallback;
    }
    throw error;
  }
}

export class PaymentController {
  static async getOverview(req: Request, res: Response): Promise<void> {
    try {
      const [overviewResult, anomaliesResult] = await Promise.all([
        safeGet<any>(
          '/api/v1/dashboard/overview',
          req.query as Record<string, any>,
          {}
        ),
        safeGet<any>(
          '/api/v1/dashboard/anomalies',
          {},
          { anomalies: { counts: {} } }
        ),
      ]);

      const o = overviewResult?.overview ?? overviewResult ?? {};
      const counts = anomaliesResult?.anomalies?.counts ?? {};
      res.json({
        success: true,
        data: {
          metrics: {
            totalPayins: o.gmv ?? null,
            totalPayouts: o.totalPayouts ?? null,
            revenue: o.revenue ?? null,
            totalTax: o.totalTax ?? null,
          },
          alerts: [
            {
              type: 'failed_payout_spike',
              count: counts.failedPayoutsNoRetry ?? 0,
              windowHours: 24,
            },
            {
              type: 'pending_payouts',
              count: counts.pendingJobQueuePayouts ?? 0,
              windowHours: 24,
            },
            {
              type: 'escrows_held_too_long',
              count: counts.escrowsHeldTooLong ?? 0,
              windowHours: 168,
            },
          ],
        },
      });
    } catch (error: any) {
      logger.error('Payment overview error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch payments overview',
      });
    }
  }

  static async listTransactions(req: Request, res: Response): Promise<void> {
    try {
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const matchingCustomerUids = new Set<string>();
      const matchingTaskIds = new Set<string>();

      if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(escapedSearch, 'i');
        await Promise.all([
          (async () => {
            try {
              const profiles = await Profile.find({ name: searchRegex })
                .select('uid')
                .lean();
              for (const profile of profiles) {
                if (profile.uid) matchingCustomerUids.add(profile.uid);
                if (profile._id) matchingCustomerUids.add(String(profile._id));
              }
            } catch (error) {
              logger.warn('Customer profile lookup failed for payment search', {
                message: (error as any)?.message,
              });
            }
          })(),
          (async () => {
            try {
              const tasks = await Task.find({ title: searchRegex }).select('_id').lean();
              for (const task of tasks) {
                matchingTaskIds.add(String(task._id));
              }
            } catch (error) {
              logger.warn('Task title lookup failed for payment search', {
                message: (error as any)?.message,
              });
            }
          })(),
        ]);
      }

      const upstreamParams: Record<string, any> = { ...(req.query as Record<string, any>) };
      if (search) {
        upstreamParams.q = search;
        upstreamParams.taskId = search;
      }
      if (matchingCustomerUids.size > 0) {
        upstreamParams.customerUids = Array.from(matchingCustomerUids).join(',');
      }
      if (matchingTaskIds.size > 0) {
        upstreamParams.taskIds = Array.from(matchingTaskIds).join(',');
      }

      const data = await safeGet<any>(
        '/api/v1/dashboard/all-transactions',
        upstreamParams,
        { success: true, total: 0, transactions: [] }
      );

      const rawTransactions = data.data ?? data.transactions ?? [];
      const { userCache, taskTitleCache } = await enrichEntities(
        rawTransactions.map((row: any) => row.taskId).filter(Boolean),
        rawTransactions.flatMap((row: any) =>
          [row.posterUid || row.CustomerUid, row.performerUid].filter(Boolean)
        ),
      );

      const transactions = rawTransactions.map((row: any) => {
        const posterUid = row.posterUid || row.CustomerUid;
        const customer = posterUid ? userCache.get(posterUid) : undefined;
        const helper = row.performerUid ? userCache.get(row.performerUid) : undefined;
        return {
          ...row,
          posterUid,
          links: {
            customerUserId: customer?.userId,
            helperUserId: helper?.userId,
            taskId: row.taskId,
            customerName: customer?.name || posterUid,
            taskTitle: taskTitleCache.get(row.taskId) || row.taskId,
            helperName: helper?.name || row.performerUid,
          },
        };
      });

      res.json({
        success: true,
        data: transactions,
        total: data.pagination?.total ?? data.total ?? 0,
      });
    } catch (error: any) {
      logger.error('List transactions error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to list transactions',
      });
    }
  }

  static async markTransactionTeamTest(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { teamTest } = req.body || {};
      if (!id) {
        throw new Error('Transaction id is required');
      }
      if (typeof teamTest !== 'boolean') {
        throw new Error('teamTest must be a boolean');
      }

      const payload = await paymentServiceClient.patch(`/api/v1/dashboard/transactions/${id}/team-test`, { teamTest });
      res.json({ success: true, data: payload });
    } catch (error: any) {
      logger.error('Mark transaction team test error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to update transaction test status',
      });
    }
  }

  static async deleteTransaction(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!id) {
        throw new Error('Transaction id is required');
      }

      const payload = await paymentServiceClient.delete(
        `/api/v1/dashboard/transactions/${encodeURIComponent(id)}`
      );
      res.json({ success: true, data: payload });
    } catch (error: any) {
      logger.error('Delete transaction error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to delete transaction',
      });
    }
  }

  static async updatePayoutStatus(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const { status } = req.body || {};
    try {
      if (!id) {
        throw new Error('Payout id is required');
      }
      if (!status || typeof status !== 'string') {
        throw new Error('status is required');
      }

      // Encode so IDs with underscores/special chars never break path parsing.
      // Prefer dashboard route (has PATCH status). Lookup accepts both internal id and business payoutId.
      const encodedId = encodeURIComponent(id);
      const payload = await paymentServiceClient.patch(
        `/api/v1/dashboard/payouts/${encodedId}/status`,
        { status },
      );
      res.json({ success: true, data: payload });
    } catch (error: any) {
      logger.error('Update payout status error:', {
        payoutId: id,
        status,
        message: error?.message,
        upstreamStatus: error?.response?.status,
        upstreamError: error?.response?.data,
      });
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to update payout status',
      });
    }
  }

  static async listPayouts(req: Request, res: Response): Promise<void> {
    try {
      const q = (req.query as any).q as string | undefined;
      const params: Record<string, any> = {
        ...(req.query as Record<string, any>),
        ...(q ? { q } : {}),
        limit: Math.min(Number(req.query.limit) || 200, 200),
        offset: Number(req.query.offset) || 0,
      };
      delete params.q;

      const data = await safeGet<any>('/api/v1/admin/payouts', params, {
        success: true,
        payouts: [],
        total: 0,
      });

      const rawRows = data.data ?? data.payouts ?? data.items ?? [];
      const rows = rawRows.map((row: any) => ({
        payoutId: row.payoutId,
        performerUid: row.performerUid,
        taskId: row.taskId || row.escrow?.taskId || null,
        CustomerUid: row.CustomerUid || row.escrow?.posterUid || null,
        amount: String(row.amount ?? ''),
        netAmount: String(row.netAmount ?? ''),
        status: row.status,
        source: row.source || row.type || null,
        type: row.type || null,
        createdAt: row.createdAt,
      }));
      const { userCache, taskTitleCache } = await enrichEntities(
        rows.map((row: any) => row.taskId).filter(Boolean),
        rows.flatMap((row: any) => [row.CustomerUid, row.performerUid].filter(Boolean)),
      );
      const enrichedRows = rows.map((row: any) => {
        const customer = row.CustomerUid ? userCache.get(row.CustomerUid) : undefined;
        const helper = row.performerUid ? userCache.get(row.performerUid) : undefined;

        return {
          ...row,
          links: {
            customerUserId: customer?.userId,
            helperUserId: helper?.userId,
            taskId: row.taskId,
            customerName: customer?.name,
            taskTitle: row.taskId ? taskTitleCache.get(row.taskId) : undefined,
            helperName: helper?.name,
          },
        };
      });

      res.json({
        success: true,
        data: enrichedRows,
        total: data.pagination?.total ?? data.total ?? enrichedRows.length,
      });
    } catch (error: any) {
      logger.error('List payouts error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to list payouts',
      });
    }
  }

  static async updateRefundFollowUpStatus(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const { status } = req.body || {};
    if (!id) {
      res.status(400).json({ success: false, error: 'Refund follow-up id is required' });
      return;
    }
    if (
      status !== 'pending_admin' &&
      status !== 'initiated' &&
      status !== 'bank_processing' &&
      status !== 'refund_credited'
    ) {
      res.status(400).json({
        success: false,
        error: 'status must be pending_admin, initiated, bank_processing, or refund_credited',
      });
      return;
    }

    try {
      const result = await taskServiceClient.updateRefundFollowUpStatus(id, status);
      if (
        !result.success ||
        !result.data ||
        result.data.id !== id ||
        result.data.refundFollowUpStatus !== status
      ) {
        throw new Error(result.error || 'Task service did not confirm the refund status update');
      }
      res.json({ success: true, data: result.data });
    } catch (error: any) {
      logger.error('Update refund follow-up status error:', {
        id,
        status,
        message: error?.message,
        upstreamStatus: error?.response?.status,
        upstreamError: error?.response?.data,
      });
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to update refund follow-up status',
      });
    }
  }

  static async getRefundById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const data = await safeGet<any>(
        `/api/v1/dashboard/refunds/${encodeURIComponent(id)}`,
        req.query as Record<string, any>
      );

      res.json({
        success: true,
        data: {
          refund: data.refund,
          timeline: data.timeline ?? [],
        },
      });
    } catch (error: any) {
      logger.error('Get refund details error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to get refund details',
      });
    }
  }

  static async listRefundFollowUps(req: Request, res: Response): Promise<void> {
    try {
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : undefined;
      const rawPostedBy = req.query.postedBy;
      let postedBy: 'customer' | 'team_member' | undefined;
      if (rawPostedBy !== undefined) {
        if (
          typeof rawPostedBy !== 'string' ||
          (rawPostedBy !== 'customer' && rawPostedBy !== 'team_member')
        ) {
          res.status(400).json({
            success: false,
            error: 'postedBy must be customer or team_member',
          });
          return;
        }
        postedBy = rawPostedBy;
      }
      const rawStatus = req.query.status;
      let status: 'pending_admin' | 'initiated' | 'bank_processing' | 'refund_credited' | undefined;
      if (rawStatus !== undefined) {
        if (
          typeof rawStatus !== 'string' ||
          (rawStatus !== 'pending_admin' &&
            rawStatus !== 'initiated' &&
            rawStatus !== 'bank_processing' &&
            rawStatus !== 'refund_credited')
        ) {
          res.status(400).json({
            success: false,
            error: 'status must be pending_admin, initiated, bank_processing, or refund_credited',
          });
          return;
        }
        status = rawStatus;
      }

      const rawLimit = Number(req.query.limit);
      const rawOffset = Number(req.query.offset);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), 100)
        : 20;
      const offset = Number.isFinite(rawOffset) ? Math.max(Math.floor(rawOffset), 0) : 0;
      const excludedCustomerIds = await getExcludedCustomerIdentifiers();
      const result = await taskServiceClient.listPendingRefundFollowUps({
        q: search || undefined,
        postedBy,
        status,
        excludedCustomerIds: excludedCustomerIds.join(','),
        limit,
        offset,
      });
      const total = Number(result?.pagination?.total);
      if (!Array.isArray(result?.data) || !Number.isFinite(total)) {
        throw new Error('Task service returned an invalid pending refund follow-up response');
      }
      const teamMemberIds = Array.from(
        new Set<string>(
          (result.data as any[])
            .map((row: any): string => String(row.teamMemberId || '').trim())
            .filter(Boolean),
        ),
      );
      const customerIds = Array.from(
        new Set<string>(
          (result.data as any[])
            .map((row: any): string => String(row.customerUid || '').trim())
            .filter(Boolean),
        ),
      );
      const [teamMembers, customerProfiles] = await Promise.all([
        teamMemberIds.length > 0
          ? AdminUser.find({ userId: { $in: teamMemberIds } })
              .select('userId name')
              .lean()
          : Promise.resolve([]),
        customerIds.length > 0
          ? Profile.find({
              $or: [
                { uid: { $in: customerIds } },
                {
                  _id: {
                    $in: customerIds.filter((id: string) => /^[\da-f]{24}$/i.test(id)),
                  },
                },
              ],
            })
              .select('uid name phone mobile phoneNumber')
              .lean()
          : Promise.resolve([]),
      ]);
      const teamMemberNames = new Map(
        teamMembers.map((teamMember) => [teamMember.userId, teamMember.name]),
      );
      const customerNames = new Map<string, string>();
      const customerPhones = new Map<string, string>();
      customerProfiles.forEach((profile: any) => {
        if (profile.uid && profile.name) customerNames.set(String(profile.uid), profile.name);
        if (profile._id && profile.name) customerNames.set(String(profile._id), profile.name);
        const phone = profile.phoneNumber || profile.phone || profile.mobile;
        if (phone && profile.uid) customerPhones.set(String(profile.uid), String(phone));
        if (phone && profile._id) customerPhones.set(String(profile._id), String(phone));
      });

      res.json({
        success: true,
        data: result.data.map((row: any) => ({
          ...row,
          customerName: row.customerName || (row.customerUid
            ? customerNames.get(String(row.customerUid))
            : undefined),
          customerPhone: row.customerPhone || (row.customerUid
            ? customerPhones.get(String(row.customerUid))
            : undefined),
          teamMemberName: row.teamMemberId
            ? teamMemberNames.get(String(row.teamMemberId))
            : undefined,
        })),
        pagination: {
          page: Math.floor(offset / limit) + 1,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      });
    } catch (error: any) {
      logger.error('List pending refund follow-ups error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to list pending refund follow-ups',
      });
    }
  }

  static async listRefunds(req: Request, res: Response): Promise<void> {
    try {
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const matchingUserUids = new Set<string>();
      const matchingTaskIds = new Set<string>();

      if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(escapedSearch, 'i');
        await Promise.all([
          (async () => {
            try {
              const profiles = await Profile.find({ name: searchRegex })
                .select('uid')
                .lean();
              for (const profile of profiles) {
                if (profile.uid) matchingUserUids.add(profile.uid);
                if (profile._id) matchingUserUids.add(String(profile._id));
              }
            } catch (error) {
              logger.warn('Profile lookup failed for refund search', {
                message: (error as any)?.message,
              });
            }
          })(),
          (async () => {
            try {
              const tasks = await Task.find({ title: searchRegex }).select('_id').lean();
              for (const task of tasks) {
                matchingTaskIds.add(String(task._id));
              }
            } catch (error) {
              logger.warn('Task title lookup failed for refund search', {
                message: (error as any)?.message,
              });
            }
          })(),
        ]);
      }

      const upstreamParams: Record<string, any> = { ...(req.query as Record<string, any>) };
      if (search) {
        upstreamParams.q = search;
        upstreamParams.taskId = search;
      }
      if (matchingUserUids.size > 0) {
        upstreamParams.userUids = Array.from(matchingUserUids).join(',');
      }
      if (matchingTaskIds.size > 0) {
        upstreamParams.taskIds = Array.from(matchingTaskIds).join(',');
      }

      const data = await safeGet<any>(
        '/api/v1/dashboard/refunds',
        upstreamParams,
        { success: true, data: [], items: [], total: 0 }
      );

      const rawRefunds = data.data ?? data.refunds ?? data.items ?? [];
      const userCache = new Map<string, { userId?: string; name?: string }>();
      const taskTitleCache = new Map<string, string>();
      const uniqueUids = new Set<string>();
      const uniqueTaskIds = new Set<string>();

      rawRefunds.forEach((row: any) => {
        const posterUid =
          row.posterUid ||
          row.CustomerUid ||
          row.CustomerId ||
          row.customerUid ||
          row.customerId ||
          row.requesterId ||
          row.escrow?.posterUid ||
          row.escrow?.customerUid;
        if (posterUid) uniqueUids.add(posterUid);
        if (row.performerUid) uniqueUids.add(row.performerUid);
        const taskId = row.taskId || row.escrow?.taskId;
        if (taskId) uniqueTaskIds.add(taskId);
      });

      // If CustomerUid was missing on some rows, look up the task to get customerId / posterUid
      const taskCustomerMap = new Map<string, string>();
      if (uniqueTaskIds.size > 0) {
        try {
          const tasksResult = await taskServiceClient.getTasksBatch(Array.from(uniqueTaskIds));
          const tasks = tasksResult?.tasks || [];
          tasks.forEach((t: any) => {
            const tid = String(t._id || t.id);
            if (t.title) taskTitleCache.set(tid, t.title);
            const custId =
              t.CustomerId ||
              t.customerId ||
              t.requesterId ||
              t.posterUid ||
              t.customerUid ||
              t.userId ||
              t.creatorId;
            if (custId) {
              taskCustomerMap.set(tid, String(custId));
              uniqueUids.add(String(custId));
            }
          });
        } catch (err) {
          logger.warn('Batch task lookup for refunds failed');
        }
      }

      if (uniqueUids.size > 0) {
        try {
          const userIds = Array.from(uniqueUids);
          const profileObjectIds = userIds.filter((id) => /^[\da-f]{24}$/i.test(id));
          const profiles = await Profile.find({
            $or: [
              { uid: { $in: userIds } },
              ...(profileObjectIds.length > 0
                ? [{ _id: { $in: profileObjectIds } }]
                : []),
            ],
          })
            .select('uid name')
            .lean();
          profiles.forEach((profile: any) => {
            const resolved = {
              userId: profile.uid || String(profile._id),
              name: profile.name,
            };
            if (profile.uid) userCache.set(profile.uid, resolved);
            if (profile._id) userCache.set(String(profile._id), resolved);
          });
        } catch (err) {
          logger.warn('Mongo profile lookup for refund customers failed', {
            message: (err as any)?.message,
          });
        }
      }

      const resolveUser = async (uid?: string): Promise<{ userId?: string; name?: string }> => {
        if (!uid) return {};
        const cachedUser = userCache.get(uid);
        if (cachedUser?.name) return cachedUser;
        try {
          const userResult = await userServiceClient.getUser(uid);
          const exact = userResult?.data || userResult;
          const resolved = {
            userId: exact?.uid || exact?.userId || exact?._id,
            name: exact?.name || [exact?.firstName, exact?.lastName].filter(Boolean).join(' ') || undefined,
          };
          userCache.set(uid, resolved);
          return resolved;
        } catch { /* ignore */ }
        return {};
      };

      const resolveTaskTitle = async (taskId?: string): Promise<string | undefined> => {
        if (!taskId) return undefined;
        if (taskTitleCache.has(taskId)) return taskTitleCache.get(taskId);
        try {
          const taskResult = await taskServiceClient.getTask(taskId);
          const taskData = taskResult?.data || taskResult;
          const title = taskData?.title as string | undefined;
          if (title) {
            taskTitleCache.set(taskId, title);
            return title;
          }
        } catch { /* ignore */ }
        return undefined;
      };

      const refunds = await Promise.all(
        rawRefunds.map(async (row: any) => {
          const taskId = row.taskId || row.escrow?.taskId;
          let posterUid =
            row.CustomerUid ||
            row.posterUid ||
            row.CustomerId ||
            row.customerUid ||
            row.customerId ||
            row.requesterId ||
            row.escrow?.posterUid ||
            row.escrow?.customerUid;
          if (!posterUid && taskId && taskCustomerMap.has(taskId)) {
            posterUid = taskCustomerMap.get(taskId);
          }

          const [customer, helper, taskTitle] = await Promise.all([
            resolveUser(posterUid),
            resolveUser(row.performerUid),
            resolveTaskTitle(taskId),
          ]);

          return {
            ...row,
            CustomerUid: posterUid || null,
            links: {
              customerUserId: customer.userId || posterUid,
              helperUserId: helper.userId || row.performerUid,
              taskId,
              customerName: customer.name || posterUid,
              taskTitle: taskTitle || taskId,
              helperName: helper.name || row.performerUid,
            },
          };
        })
      );

      res.json({
        success: true,
        data: refunds,
        total: data.pagination?.total ?? data.total ?? refunds.length,
      });
    } catch (error: any) {
      logger.error('List refunds error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to list refunds',
      });
    }
  }

  static async listLedger(req: Request, res: Response): Promise<void> {
    try {
      const data = await safeGet<any>(
        '/api/v1/dashboard/ledger',
        req.query as Record<string, any>,
        { success: true, items: [], total: 0 }
      );
      res.json({
        success: true,
        data: data.ledger ?? data.items ?? [],
        total: data.total ?? 0,
      });
    } catch (error: any) {
      logger.error('List ledger error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to list ledger',
      });
    }
  }

  static async getUserBankAccounts(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!id) {
        throw new Error('User id is required');
      }
      const data = await safeGet<any>(
        `/api/v1/admin/users/${id}/financial-profile`,
        undefined,
        { success: true, bankAccounts: [] }
      );
      res.json({
        success: true,
        data: {
          bankAccounts: data?.bankAccounts ?? [],
        },
      });
    } catch (error: any) {
      logger.error('Get user bank accounts error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch user bank accounts',
      });
    }
  }

  static async processRefund(req: Request, res: Response): Promise<void> {
    try {
      const {
        razorpayOrderId,
        razorpayPaymentId,
        taskId,
        reason,
        cancelledBy,
        taskStartDate,
        cancelledAt,
        userId,
        amount,
        assignedAt,
        feeBaseAmount,
      } = req.body;

      // Allow refund if we at least have a taskId to fall back on
      if (!razorpayOrderId && !taskId) {
        res.status(400).json({
          success: false,
          error: 'razorpayOrderId or taskId is required',
        });
        return;
      }

      if (!cancelledBy || !['poster', 'performer'].includes(cancelledBy)) {
        res.status(400).json({
          success: false,
          error: 'cancelledBy must be either "poster" or "performer"',
        });
        return;
      }

      if (!taskStartDate || !cancelledAt) {
        res.status(400).json({
          success: false,
          error: 'taskStartDate and cancelledAt are required',
        });
        return;
      }

      const data = await paymentServiceClient.post('/api/v1/refunds/process', {
        razorpayOrderId: razorpayOrderId || '',
        razorpayPaymentId: razorpayPaymentId || '',
        taskId,
        reason,
        cancelledBy,
        taskStartDate,
        cancelledAt,
        userId,
        amount,
        assignedAt,
        feeBaseAmount,
      });

      res.json({
        success: true,
        data: data.refund ?? data,
      });
    } catch (error: any) {
      logger.error('Process refund error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || error.message || 'Failed to process refund',
      });
    }
  }
}
