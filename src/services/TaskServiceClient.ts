import axios, { AxiosInstance } from 'axios';
import { env } from '../config/env';
import logger from '../config/logger';

const taskCache = new Map<string, { data: any; expiry: number }>();
const TASK_CACHE_TTL_MS = 60_000;

export class TaskServiceClient {
  private client: AxiosInstance;
  private readonly serviceUserId = 'main-admin-service';
  
  constructor() {
    this.client = axios.create({
      baseURL: env.TASK_SERVICE_URL || 'http://localhost:4002',
      timeout: 30000,
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
        'X-Service-Name': 'main-admin-service',
      },
    });
    
    this.client.interceptors.request.use(
      (config) => {
        config.headers = config.headers || {};
        if (!config.headers['X-User-Id']) {
          config.headers['X-User-Id'] = this.serviceUserId;
        }
        logger.debug(`Task Service Request: ${config.method?.toUpperCase()} ${config.url}`);
        return config;
      },
      (error) => {
        logger.error('Task Service Request Error:', error);
        return Promise.reject(error);
      }
    );
    
    this.client.interceptors.response.use(
      (response) => response,
      (error) => {
        logger.error('Task Service Response Error:', {
          status: error.response?.status,
          data: error.response?.data,
          message: error.message,
        });
        return Promise.reject(error);
      }
    );
  }
  
  /**
   * Evict a task (and any batch that contains it) from the local in-process cache.
   * Call this after any mutation that changes assignment state so the next
   * getTask() call fetches fresh data instead of serving stale cached results.
   */
  invalidateTaskCache(taskId: string): void {
    taskCache.delete(taskId);
    // Also evict any batch cache entries that may include this task
    for (const key of taskCache.keys()) {
      if (key.startsWith('batch:') && key.includes(taskId)) {
        taskCache.delete(key);
      }
    }
  }

  /**
   * Get task by ID — always fetches fresh from task service, no in-process cache.
   * Caching was removed because a 60-second TTL caused stale assignment state
   * (assigned/unassigned) to be served on page reload.
   */
  async getTask(taskId: string): Promise<any> {
    const response = await this.client.get(`/api/v1/tasks/${taskId}`);
    return response.data;
  }

  async getTaskAssignmentHistory(taskId: string): Promise<any> {
    const response = await this.client.get(
      `/api/v1/admin/assignment-history/${encodeURIComponent(taskId)}`
    );
    return response.data;
  }

  async getTasksBatch(taskIds: string[]): Promise<any> {
    if (!taskIds.length) return { tasks: [] };
    const key = `batch:${taskIds.sort().join(',')}`;
    const cached = taskCache.get(key);
    if (cached && cached.expiry > Date.now()) return cached.data;
    
    try {
      const mongoose = require('mongoose');
      if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
        const objectIds = taskIds.map((id: string) => {
          try { return new mongoose.Types.ObjectId(id); } catch { return null; }
        }).filter(Boolean);
        
        const tasks = await mongoose.connection.db.collection('tasks').find({
          $or: [
            { _id: { $in: objectIds } },
            { id: { $in: taskIds } }
          ]
        }).project({
          _id: 1,
          id: 1,
          title: 1,
          CustomerId: 1,
          customerId: 1,
          requesterId: 1,
          assigneeUid: 1,
          assigneeId: 1,
        }).toArray();
        
        const data = { tasks };
        taskCache.set(key, { data, expiry: Date.now() + TASK_CACHE_TTL_MS });
        return data;
      }
    } catch (err) {
      logger.warn('Direct MongoDB fetch failed for tasks batch, falling back to HTTP:', err);
    }

    const response = await this.client.post('/api/v1/tasks/batch', { taskIds });
    taskCache.set(key, { data: response.data, expiry: Date.now() + TASK_CACHE_TTL_MS });
    return response.data;
  }
  
  /**
   * List tasks with filters
   */
  async listTasks(params: {
    page?: number;
    limit?: number;
    search?: string;
    status?: string;
    excludeOverdue?: string;
    category?: string;
    CustomerId?: string;
    assigneeId?: string;
    bookingSource?: string;
    scheduledDateFrom?: string;
    scheduledDateTo?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }): Promise<any> {
    const normalizedParams: Record<string, any> = { ...params };

    // Task service filters by requesterId (profile ObjectId), while admin UI
    // sends CustomerId. Mirror it so posted-task queries are accurate.
    if (normalizedParams.CustomerId && !normalizedParams.requesterId) {
      normalizedParams.requesterId = normalizedParams.CustomerId;
    }

    const response = await this.client.get('/api/v1/tasks', { params: normalizedParams });
    return response.data;
  }

  async getOperationsSlotAvailability(params: Record<string, string | number>): Promise<any> {
    const response = await this.client.get(
      '/api/v1/bookings/internal/operations/slot-availability',
      { params },
    );
    return response.data;
  }

  async listPendingRefundFollowUps(params: {
    q?: string;
    postedBy?: 'customer' | 'team_member';
    status?: 'pending_admin' | 'initiated' | 'bank_processing' | 'refund_credited';
    excludedCustomerIds?: string;
    limit: number;
    offset: number;
  }): Promise<any> {
    const response = await this.client.get(
      '/api/v1/bookings/internal/refund-follow-ups',
      { params },
    );
    return response.data;
  }

  async updateRefundFollowUpStatus(
    id: string,
    status: 'pending_admin' | 'initiated' | 'bank_processing' | 'refund_credited',
  ): Promise<{
    success: boolean;
    data?: { id: string; refundFollowUpStatus: typeof status };
    error?: string;
  }> {
    const response = await this.client.patch(
      `/api/v1/bookings/internal/refund-follow-ups/${encodeURIComponent(id)}/status`,
      { status },
    );
    return response.data;
  }

  async createOperationsBooking(payload: {
    customerProfileId: string;
    addressRef?: string;
    newAddress?: {
      address: string;
      area: string;
      city: string;
      state: string;
      pinCode: string;
    };
    items: Array<{ skuSlug: string; categorySlug: string }>;
    scheduledDate: string;
    scheduledTimeStart: string;
    scheduledTimeEnd: string;
    timeSlot: 'morning' | 'midday' | 'afternoon' | 'evening';
    paymentReference?: string;
    couponApplied?: boolean;
    razorpayPaymentId?: string;
    checkoutAttemptId: string;
    createdByAdminId: string;
  }): Promise<any> {
    const response = await this.client.post(
      '/api/v1/bookings/internal/operations',
      payload,
    );
    return response.data;
  }

  async linkOperationsBookingPayment(
    orderId: string,
    payload: {
      paymentReference: string;
      couponApplied?: boolean;
      reassignExistingTask?: boolean;
      linkedByAdminId: string;
    },
  ): Promise<any> {
    const response = await this.client.post(
      `/api/v1/bookings/internal/operations/${encodeURIComponent(orderId)}/payment`,
      payload,
    );
    return response.data;
  }

  async getOperationsBookingPaymentLinks(
    orderId: string,
    paymentReference: string,
  ): Promise<any> {
    const response = await this.client.post(
      `/api/v1/bookings/internal/operations/${encodeURIComponent(orderId)}/payment/check`,
      { paymentReference },
    );
    return response.data;
  }
  
  /**
   * Update task
   */
  async updateTask(taskId: string, updates: any): Promise<any> {
    const response = await this.client.patch(`/api/v1/tasks/${taskId}`, updates);
    return response.data;
  }

  async updateTaskStatus(taskId: string, status: string): Promise<any> {
    const response = await this.client.patch(`/api/v1/tasks/${taskId}/status`, { status });
    return response.data;
  }

  async notifyBookNowDispatchStage(
    taskId: string,
    stage: 'area_rule' | 'all',
  ): Promise<any> {
    const response = await this.client.post(
      `/api/v1/tasks/${taskId}/dispatch/notify-stage`,
      { stage },
    );
    return response.data;
  }

  async getOperationsBookingDispatchPreview(taskId: string): Promise<any> {
    const response = await this.client.get(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/dispatch-preview`,
    );
    return response.data;
  }

  async startOperationsBookingDispatch(
    taskId: string,
    selection: { preferredPartnerUids: string[]; otherEligiblePartnerUids: string[] },
  ): Promise<any> {
    const response = await this.client.post(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/dispatch/start`,
      selection,
    );
    return response.data;
  }

  async updateOperationsBookingDispatchSelection(
    taskId: string,
    selection: { preferredPartnerUids: string[]; otherEligiblePartnerUids: string[] },
  ): Promise<any> {
    const response = await this.client.patch(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/dispatch/selection`,
      selection,
    );
    return response.data;
  }
  
  /**
   * Delete task (admin call — task-service detects X-Service-Name: main-admin-service and bypasses requester check)
   */
  async deleteTask(taskId: string, reason: string): Promise<any> {
    const response = await this.client.delete(`/api/v1/tasks/${taskId}`, {
      data: { reason },
    });
    return response.data;
  }

  async listDeletedTasks(params?: { page?: number; limit?: number; search?: string }): Promise<any> {
    const response = await this.client.get('/api/v1/tasks/recycle-bin', { params });
    return response.data;
  }

  async restoreTask(taskId: string): Promise<any> {
    const response = await this.client.post(`/api/v1/tasks/${taskId}/restore`, {});
    return response.data;
  }

  async permanentlyDeleteTask(taskId: string, opts?: { reason?: string }): Promise<any> {
    const response = await this.client.delete(`/api/v1/tasks/${taskId}/permanent`, {
      data: opts?.reason ? { reason: opts.reason } : {},
    });
    return response.data;
  }
  
  /**
   * Get task applications
   */
  async getTaskApplications(taskId: string, params?: {
    page?: number;
    limit?: number;
    status?: string;
  }): Promise<any> {
    const response = await this.client.get(`/api/v1/tasks/${taskId}/applications`, { params });
    return response.data;
  }

  /**
   * Get a partner's current month's cancellation pass status for a specific user UID.
   */
  async getCancellationPassStatusForUser(uid: string): Promise<any> {
    const response = await this.client.get('/api/v1/book-now/cancellation-pass-status', {
      headers: {
        'X-User-Id': uid,
      },
    });
    return response.data;
  }

  /**
   * List applications with filters
   */
  async listApplications(params: {
    page?: number;
    limit?: number;
    status?: string;
    taskId?: string;
    mine?: boolean;
  }, profileId?: string): Promise<any> {
    const response = await this.client.get('/api/v1/applications', {
      params,
      headers: profileId ? { 'X-Profile-Id': profileId } : undefined,
    });
    return response.data;
  }

  /**
   * Assign a helper to a Book Now task via task service.
   * adminUserId is passed as X-User-Id so task service records the acting admin.
   */
  async assignHelper(params: {
    orderId: string;
    helperUid: string;
    helperProfileId: string;
    helperName?: string;
    bookingItemId?: string;
  }, adminUserId?: string): Promise<any> {
    const headers: Record<string, string> = {};
    if (adminUserId) {
      headers['X-User-Id'] = adminUserId;
    }
    const response = await this.client.post('/api/v1/admin/assignments/assign', params, { headers });
    return response.data;
  }

  async unassignHelper(params: {
    taskId: string;
    escrowId?: string;
  }, adminUserId?: string): Promise<any> {
    const headers: Record<string, string> = {};
    if (adminUserId) {
      headers['X-User-Id'] = adminUserId;
    }
    const response = await this.client.post('/api/v1/admin/assignments/unassign', params, { headers });
    // Invalidate cache so the next getTask() returns fresh (unassigned) data
    this.invalidateTaskCache(params.taskId);
    return response.data;
  }

  /**
   * Directly assign a helper to a task (fallback).
   */
  async assignHelperDirect(params: {
    taskId: string;
    helperUid: string;
    helperProfileId: string;
    helperName?: string;
  }, adminUserId?: string): Promise<any> {
    const headers: Record<string, string> = {};
    if (adminUserId) {
      headers['X-User-Id'] = adminUserId;
    }
    const response = await this.client.post('/api/v1/admin/assignments/assign-direct', params, { headers });
    // Invalidate cache so the next getTask() returns fresh (assigned) data
    this.invalidateTaskCache(params.taskId);
    return response.data;
  }

  /**
   * Assign a user as a PARTNER to a Book Now task (admin).
   * Sets task.partnerId so it shows in partner home screen. No TaskApplication created.
   */
  async assignPartnerDirect(params: {
    taskId: string;
    partnerUid: string;
    partnerProfileId: string;
    partnerName?: string;
  }, adminUserId?: string): Promise<any> {
    const headers: Record<string, string> = {};
    if (adminUserId) {
      headers['X-User-Id'] = adminUserId;
    }
    const response = await this.client.post('/api/v1/admin/assignments/assign-partner-direct', params, { headers });
    // Invalidate cache so the next getTask() returns fresh (partner-assigned) data
    this.invalidateTaskCache(params.taskId);
    return response.data;
  }

  /**
   * Get booking order info for a task (admin endpoint, no ownership check).
   */
  async getBookingByTaskId(taskId: string): Promise<any> {
    const response = await this.client.get(`/api/v1/admin/assignments/by-task/${taskId}`);
    return response.data;
  }

  async getCustomerAnalytics(requesterId: string, range: '7d' | '30d' | '90d' = '30d'): Promise<any> {
    const response = await this.client.get(`/api/v1/analytics/Customers/${requesterId}`, {
      params: { range },
    });
    return response.data;
  }

  async getCustomerSummary(range: '7d' | '30d' | '90d' = '30d'): Promise<any> {
    const response = await this.client.get('/api/v1/analytics/Customers/summary', {
      params: { range },
    });
    return response.data;
  }

  async getTaskCategoryBreakdown(range: '7d' | '30d' | '90d' = '30d'): Promise<any> {
    const response = await this.client.get('/api/v1/analytics/categories/breakdown', {
      params: { range },
    });
    return response.data;
  }

  async getTaskCategoryPerformance(range: '7d' | '30d' | '90d' = '30d'): Promise<any> {
    const response = await this.client.get('/api/v1/analytics/categories/performance', {
      params: { range },
    });
    return response.data;
  }

  async getTaskCancellationAnalytics(range: '7d' | '30d' | '90d' = '30d'): Promise<any> {
    const response = await this.client.get('/api/v1/analytics/tasks/cancellations', {
      params: { range },
    });
    return response.data;
  }

  async getUserAnalytics(
    profileId: string,
    uid: string,
    range: '7d' | '30d' | '90d' = '30d'
  ): Promise<any> {
    const response = await this.client.get(`/api/v1/analytics/users/${profileId}`, {
      params: { uid, range },
    });
    return response.data;
  }
  
  /**
   * List pending Book Now assignments
   */
  async listPendingBookNowAssignments(params?: any): Promise<any> {
    const response = await this.client.get('/api/v1/admin/book-now/assignments/pending', { params });
    return response.data;
  }

  /**
   * Assign a helper to a Book Now assignment
   */
  async assignBookNowHelper(body: any): Promise<any> {
    const response = await this.client.post('/api/v1/admin/book-now/assignments/assign', body);
    return response.data;
  }

  /**
   * Update application status
   */
  async updateApplicationStatus(
    taskId: string,
    applicationId: string,
    status: string
  ): Promise<any> {
    const response = await this.client.patch(
      `/api/v1/tasks/${taskId}/applications/${applicationId}`,
      { status }
    );
    return response.data;
  }
}

export const taskServiceClient = new TaskServiceClient();
