import { Request, Response } from 'express';
import { userServiceClient } from '../services/UserServiceClient';
import { taskServiceClient } from '../services/TaskServiceClient';
import { TaskManagementController } from './TaskManagementController';
import logger from '../config/logger';
import { getClientSafeStatus } from '../utils/upstreamHttp';
import { getLocationCatalog } from '../models/LocationCatalog';
import {
  AnalyticsRange,
  CustomerAnalyticsDto,
  CustomerVerificationComparisonDto,
  PartnerRegistrationAnalyticsDto,
  PartnerRegistrationCountsDto,
  UserAnalyticsDto,
} from '../contracts/analytics';

type AnyObject = Record<string, any>;

function extractTotal(result: AnyObject): number {
  const candidates = [
    result?.pagination?.total,
    result?.data?.pagination?.total,
    result?.meta?.pagination?.total,
    result?.data?.meta?.pagination?.total,
  ];

  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }

  return 0;
}

function getRange(rangeParam: string | undefined): AnalyticsRange {
  if (rangeParam === '7d' || rangeParam === '90d') return rangeParam;
  return '30d';
}

function normalizeRoles(roles: unknown): Array<'Helper' | 'Customer'> {
  if (!Array.isArray(roles)) return [];
  const normalized = new Set<'Helper' | 'Customer'>();
  for (const rawRole of roles) {
    const role = String(rawRole || '').trim().toLowerCase();
    // Map all legacy and new variants
    if (role === 'tasker' || role === 'helper') normalized.add('Helper');
    if (role === 'poster' || role === 'requester' || role === 'customer') normalized.add('Customer');
    if (role === 'both') {
      normalized.add('Helper');
      normalized.add('Customer');
    }
  }
  return Array.from(normalized);
}

function derivePrimaryRole(roles: Array<'Helper' | 'Customer'>): 'Helper' | 'Customer' | 'unknown' {
  if (roles.includes('Helper')) return 'Helper';
  if (roles.includes('Customer')) return 'Customer';
  return 'unknown';
}

function getPartnerRegistrationCounts(result: AnyObject): PartnerRegistrationCountsDto {
  const summary = result?.summary || {};
  const approved = Number(summary.approved || 0);
  const pendingReview = Number(summary.pending_review || 0);
  const rejected = Number(summary.rejected || 0);
  const suspended = Number(summary.suspended || 0);
  const total = extractTotal(result);

  return {
    total,
    approved,
    pendingReview,
    rejected,
    suspended,
    notCompleted: Math.max(0, total - approved - pendingReview - rejected - suspended),
  };
}

export class AnalyticsController {
  static async getMissingLocationAnalytics(_req: Request, res: Response): Promise<void> {
    try {
      const [customerResult, partnerResult, bothRolesResult] = await Promise.all([
        userServiceClient.listUsers({
          role: 'customer_only',
          hasLocation: false,
          page: 1,
          limit: 1,
        }),
        userServiceClient.listUsers({
          role: 'partner_only',
          hasLocation: false,
          page: 1,
          limit: 1,
        }),
        userServiceClient.listUsers({
          role: 'customer_partner_both',
          hasLocation: false,
          page: 1,
          limit: 1,
        }),
      ]);

      const customers = extractTotal(customerResult);
      const partners = extractTotal(partnerResult);
      const bothRoles = extractTotal(bothRolesResult);
      const data = {
        total: customers + partners + bothRoles,
        customers,
        partners,
        bothRoles,
        generatedAt: new Date().toISOString(),
      };

      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get missing location analytics error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch missing location analytics',
      });
    }
  }

  static async getTaskCategoryPerformance(req: Request, res: Response): Promise<void> {
    try {
      const range = getRange(req.query.range as string | undefined);
      const city = typeof req.query.city === 'string' ? req.query.city : undefined;
      const data = await TaskManagementController.getCustomerTaskCategoryPerformance(range, city);
      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get task category performance error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch task category performance',
      });
    }
  }

  static async getTaskCancellationAnalytics(req: Request, res: Response): Promise<void> {
    try {
      const range = getRange(req.query.range as string | undefined);
      const city = typeof req.query.city === 'string' ? req.query.city : undefined;
      const data = await TaskManagementController.getCustomerTaskCancellationAnalytics(range, city);
      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get task cancellation analytics error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch task cancellation analytics',
      });
    }
  }

  static async getTaskCategoryBreakdown(req: Request, res: Response): Promise<void> {
    try {
      const range = getRange(req.query.range as string | undefined);
      const city = typeof req.query.city === 'string' ? req.query.city : undefined;
      const data = await TaskManagementController.getCustomerTaskCategoryBreakdown(range, city);
      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get task category breakdown error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch task category breakdown',
      });
    }
  }

  /**
   * GET /api/v1/analytics/partner-registrations
   * Partner onboarding status totals grouped by city and registration category.
   */
  static async getPartnerRegistrationAnalytics(req: Request, res: Response): Promise<void> {
    try {
      const cityParam = typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const selectedCity = cityParam && cityParam.toLowerCase() !== 'all'
        ? cityParam
        : undefined;
      const catalog = await getLocationCatalog();
      const catalogCities = ((catalog?.get('cities') || []) as Array<any>)
        .filter((city) => city?.enabled !== false)
        .map((city) => String(city?.name || '').trim())
        .filter(Boolean);
      const cities = selectedCity
        ? [selectedCity]
        : Array.from(new Set([...catalogCities, 'Rajagopalpet']))
          .sort((a, b) => a.localeCompare(b));

      const categoryResponse = await userServiceClient.listPartnerCategories(false);
      const categories = Array.isArray(categoryResponse?.data)
        ? categoryResponse.data.filter(
            (category: AnyObject) =>
              category?.isActive !== false &&
              typeof category?.id === 'string' &&
              typeof category?.label === 'string',
          )
        : [];

      const [overallResult, cityResults, categoryResults] = await Promise.all([
        userServiceClient.listUsers({
          role: 'partner',
          city: selectedCity,
          page: 1,
          limit: 1,
          includeSummary: true,
        }),
        Promise.all(
          cities.map(async (city) => ({
            city,
            result: await userServiceClient.listUsers({
              role: 'partner',
              city,
              page: 1,
              limit: 1,
              includeSummary: true,
            }),
          })),
        ),
        Promise.all(
          categories.map(async (category: AnyObject) => ({
            category: category.label,
            result: await userServiceClient.listUsers({
              role: 'partner',
              category: category.id,
              city: selectedCity,
              page: 1,
              limit: 1,
              includeSummary: true,
            }),
          })),
        ),
      ]);

      const data: PartnerRegistrationAnalyticsDto = {
        overall: getPartnerRegistrationCounts(overallResult),
        cityWise: cityResults
          .map(({ city, result }) => ({
            city,
            counts: getPartnerRegistrationCounts(result),
          }))
          .filter((row) => row.counts.total > 0),
        categoryWise: categoryResults
          .map(({ category, result }) => ({
            category,
            counts: getPartnerRegistrationCounts(result),
          }))
          .filter((row) => row.counts.total > 0)
          .sort((a, b) => b.counts.total - a.counts.total || a.category.localeCompare(b.category)),
      };

      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get partner registration analytics error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch partner registration analytics',
      });
    }
  }

  /**
   * GET /api/v1/analytics/overview
   * Aggregated analytics for dashboard cards.
   */
  static async getOverview(req: Request, res: Response): Promise<void> {
    try {
      const cityParam = typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const city = cityParam && cityParam.toLowerCase() !== 'all' ? cityParam : undefined;
      const results = await Promise.allSettled([
        userServiceClient.listUsers({
          role: 'customer',
          city,
          page: 1,
          limit: 1,
        }),
        userServiceClient.listUsers({
          role: 'partner',
          isAadhaarVerified: true,
          city,
          page: 1,
          limit: 1,
        }),
        userServiceClient.listUsers({
          role: 'partner',
          city,
          page: 1,
          limit: 1,
        }),
        userServiceClient.getHelperCategoryCounts(),
        TaskManagementController.countCustomerTasks(city),
        TaskManagementController.countCurrentlyOpenTasks(city),
        TaskManagementController.countCurrentlyOverdueTasks(city),
        TaskManagementController.countCustomerTasksByStatus(['cancelled'], city),
        TaskManagementController.countCustomerTasksByStatus(['completed'], city),
      ]);

      const customerResult = results[0].status === 'fulfilled' ? results[0].value : {};
      const customerCount = extractTotal(customerResult);

      const partnerAadhaarResult =
        results[1].status === 'fulfilled' ? results[1].value : {};
      const partnerAadhaarVerified = extractTotal(partnerAadhaarResult);
      const partnerResult =
        results[2].status === 'fulfilled' ? results[2].value : {};
      const allRegisteredPartners = extractTotal(partnerResult);
      const helperCategoryCounts =
        results[3].status === 'fulfilled'
          ? Array.isArray(results[3].value?.data?.categories)
            ? results[3].value.data.categories
            : []
          : [];
      const helperCategorySummary =
        results[3].status === 'fulfilled' ? results[3].value?.data?.summary || {} : {};
      const totalTaskCount = results[4].status === 'fulfilled' ? results[4].value : 0;
      const openTaskCount = results[5].status === 'fulfilled' ? results[5].value : 0;
      const overdueTaskCount = results[6].status === 'fulfilled' ? results[6].value : 0;
      const cancelledTaskCount = results[7].status === 'fulfilled' ? results[7].value : 0;
      const completedTaskCount = results[8].status === 'fulfilled' ? results[8].value : 0;

      const taskServiceHealthy = results.slice(4).every((result) => result.status === 'fulfilled');

      const catalog = await getLocationCatalog();
      const catalogCities = ((catalog?.get('cities') || []) as Array<any>)
        .filter((city) => city?.enabled !== false)
        .map((city) => String(city?.name || '').trim())
        .filter(Boolean);
      const comparisonCities = Array.from(new Set([
        ...catalogCities,
        'Rajagopalpet',
      ])).sort((a, b) => a.localeCompare(b));

      const cityComparisonUnfiltered = await Promise.all(
        comparisonCities.map(async (comparisonCity) => {
          const [customers, partners, totalWorks, openWorks, completedWorks, cancelledWorks, performance] =
            await Promise.all([
              userServiceClient.listUsers({ role: 'customer', city: comparisonCity, page: 1, limit: 1 }),
              userServiceClient.listUsers({ role: 'partner', city: comparisonCity, page: 1, limit: 1 }),
              TaskManagementController.countCustomerTasks(comparisonCity),
              TaskManagementController.countCurrentlyOpenTasks(comparisonCity),
              TaskManagementController.countCustomerTasksByStatus(['completed'], comparisonCity),
              TaskManagementController.countCustomerTasksByStatus(['cancelled'], comparisonCity),
              TaskManagementController.getCustomerTaskCategoryPerformance('30d', comparisonCity),
            ]);
          const customerCount = extractTotal(customers);
          const partnerCount = extractTotal(partners);
          return {
            city: comparisonCity,
            customers: customerCount,
            partners: partnerCount,
            worksPosted: Number(totalWorks || 0),
            completionRate: Number(performance?.totals?.completionRate || 0),
            cancellationRate: Number(performance?.totals?.cancellationRate || 0),
            openWorks: Number(openWorks || 0),
            completedWorks: Number(completedWorks || 0),
            cancelledWorks: Number(cancelledWorks || 0),
            partnersPerWork: totalWorks > 0
              ? Number((partnerCount / Number(totalWorks)).toFixed(2))
              : 0,
          };
        }),
      );
      const cityComparison = cityComparisonUnfiltered
        .filter((row) => row.worksPosted > 0)
        .sort((a, b) =>
          b.worksPosted - a.worksPosted ||
          a.city.localeCompare(b.city)
        );

      const data = {
        platform: {
          totalRegisteredUsers: customerCount + allRegisteredPartners,
        },
        Customers: {
          totalRegistered: customerCount,
        },
        Helpers: {
          totalRegistered: allRegisteredPartners,
          categoryCounts: helperCategoryCounts,
          categorySummary: {
            totalHelpers: Number(helperCategorySummary?.totalHelpers || 0),
            categorizedHelpers: Number(helperCategorySummary?.categorizedHelpers || 0),
            uncategorizedHelpers: Number(helperCategorySummary?.uncategorizedHelpers || 0),
          },
        },
        Partners: {
          aadhaarVerified: partnerAadhaarVerified,
        },
        tasks: {
          total: Number(totalTaskCount || 0),
          open: openTaskCount,
          overdue: overdueTaskCount,
          cancelled: Number(cancelledTaskCount || 0),
          completed: Number(completedTaskCount || 0),
        },
        cityComparison,
        generatedAt: new Date().toISOString(),
        partial: {
          taskServiceUnavailable: !taskServiceHealthy,
        },
      };

      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get analytics overview error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch analytics overview',
      });
    }
  }

  /**
   * GET /api/v1/analytics/Customers/:requesterId
   * Per-Customer analytics including posted tasks and bid volume.
   */
  static async getCustomerAnalytics(req: Request, res: Response): Promise<void> {
    try {
      const requesterId = req.params.requesterId;
      if (!requesterId) {
        res.status(400).json({ success: false, error: 'requesterId is required' });
        return;
      }

      const range = getRange(req.query.range as string | undefined);
      const [taskData, profileBatch] = await Promise.all([
        taskServiceClient.getCustomerAnalytics(requesterId, range),
        userServiceClient.getProfilesBatch([requesterId]),
      ]);
      const profile = Array.isArray(profileBatch?.profiles) ? profileBatch.profiles[0] : null;
      const taskMetrics = taskData?.data?.metrics || { postedTasks: 0, totalBids: 0, genuineTaskCount: 0, categories: [] };
      const data: CustomerAnalyticsDto = {
        requesterId,
        range,
        profile: {
          name: profile?.name || 'Unknown',
          isVerified: Boolean(profile?.isVerified),
          isAadhaarVerified: Boolean(profile?.isAadhaarVerified),
          isPANVerified: Boolean(profile?.isPANVerified),
          isBankVerified: Boolean(profile?.isBankVerified),
        },
        metrics: {
          postedTasks: Number(taskMetrics.postedTasks || 0),
          totalBids: Number(taskMetrics.totalBids || 0),
          genuineTaskCount: Number(taskMetrics.genuineTaskCount || 0),
          categories: Array.isArray(taskMetrics.categories) ? taskMetrics.categories : [],
        },
        generatedAt: new Date().toISOString(),
      };

      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get Customer analytics error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch Customer analytics',
      });
    }
  }

  /**
   * GET /api/v1/analytics/Customers/verification-comparison
   * Compares verified vs unverified Customers behavior.
   */
  static async getCustomerVerificationComparison(req: Request, res: Response): Promise<void> {
    try {
      const range = getRange(req.query.range as string | undefined);
      const summaryResponse = await taskServiceClient.getCustomerSummary(range);
      const summaryRows = Array.isArray(summaryResponse?.data?.Customers) ? summaryResponse.data.Customers : [];
      const CustomerIds = summaryRows.map((row: any) => row.requesterId).filter(Boolean);
      const profileMap = new Map<string, any>();
      for (let i = 0; i < CustomerIds.length; i += 100) {
        const batch = CustomerIds.slice(i, i + 100);
        const response = await userServiceClient.getProfilesBatch(batch);
        const profiles = Array.isArray(response?.profiles) ? response.profiles : [];
        for (const profile of profiles) {
          const key = typeof profile?._id?.toString === 'function' ? profile._id.toString() : null;
          if (key) profileMap.set(key, profile);
        }
      }
      const buckets = {
        verified: { CustomerCount: 0, taskCount: 0, bidCount: 0 },
        unverified: { CustomerCount: 0, taskCount: 0, bidCount: 0 },
      };
      for (const row of summaryRows) {
        const CustomerId = row?.requesterId;
        if (!CustomerId) continue;
        const profile = profileMap.get(CustomerId);
        const key = profile?.isVerified ? 'verified' : 'unverified';
        buckets[key].CustomerCount += 1;
        buckets[key].taskCount += Number(row?.taskCount || 0);
        buckets[key].bidCount += Number(row?.bidCount || 0);
      }
      const toAvg = (value: number, count: number) => (count > 0 ? Number((value / count).toFixed(2)) : 0);
      const data: CustomerVerificationComparisonDto = {
        range,
        verified: {
          ...buckets.verified,
          avgTasksPerCustomer: toAvg(buckets.verified.taskCount, buckets.verified.CustomerCount),
          avgBidsPerTask: toAvg(buckets.verified.bidCount, buckets.verified.taskCount),
        },
        unverified: {
          ...buckets.unverified,
          avgTasksPerCustomer: toAvg(buckets.unverified.taskCount, buckets.unverified.CustomerCount),
          avgBidsPerTask: toAvg(buckets.unverified.bidCount, buckets.unverified.taskCount),
        },
        generatedAt: new Date().toISOString(),
      };

      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get Customer verification comparison error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch verification comparison',
      });
    }
  }

  /**
   * GET /api/v1/analytics/users/:userId
   * Unified per-user analytics (Customer + Helper + trust signals).
   */
  static async getUserAnalytics(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.params.userId;
      if (!userId) {
        res.status(400).json({ success: false, error: 'userId is required' });
        return;
      }

      const range = getRange(req.query.range as string | undefined);
      const userResponse = await userServiceClient.getUser(userId);
      const profile = userResponse?.data;

      if (!profile?._id || !profile?.uid) {
        res.status(404).json({ success: false, error: 'User profile not found for analytics' });
        return;
      }

      const taskAnalyticsResponse = await taskServiceClient.getUserAnalytics(
        String(profile._id),
        String(profile.uid),
        range
      );
      const taskAnalytics = taskAnalyticsResponse?.data || {};
      const roles = normalizeRoles(profile.roles);

      const data: UserAnalyticsDto = {
        userId,
        range,
        profile: {
          profileId: String(profile._id),
          uid: String(profile.uid),
          name: profile.name || 'Unknown',
          email: profile.email,
          role: derivePrimaryRole(roles),
          roles,
          isVerified: Boolean(profile.isVerified),
          isAadhaarVerified: Boolean(profile.isAadhaarVerified),
          isPANVerified: Boolean(profile.isPANVerified),
          isBankVerified: Boolean(profile.isBankVerified),
        },
        Customer: {
          postedTasks: Number(taskAnalytics?.Customer?.postedTasks || 0),
          totalBidsReceived: Number(taskAnalytics?.Customer?.totalBidsReceived || 0),
          tasksWithAtLeastOneBid: Number(taskAnalytics?.Customer?.tasksWithAtLeastOneBid || 0),
          openTasks: Number(taskAnalytics?.Customer?.openTasks || 0),
          activeTasks: Number(taskAnalytics?.Customer?.activeTasks || 0),
          completedTasks: Number(taskAnalytics?.Customer?.completedTasks || 0),
          questionsAskedOnMyTasks: Number(taskAnalytics?.Customer?.questionsAskedOnMyTasks || 0),
        },
        Helper: {
          applicationsPlaced: Number(taskAnalytics?.Helper?.applicationsPlaced || 0),
          acceptedApplications: Number(taskAnalytics?.Helper?.acceptedApplications || 0),
          pendingApplications: Number(taskAnalytics?.Helper?.pendingApplications || 0),
          activeAssignedTasks: Number(taskAnalytics?.Helper?.activeAssignedTasks || 0),
          completedAssignedTasks: Number(taskAnalytics?.Helper?.completedAssignedTasks || 0),
          questionsAsked: Number(taskAnalytics?.Helper?.questionsAsked || 0),
          answersGiven: Number(taskAnalytics?.Helper?.answersGiven || 0),
        },
        generatedAt: new Date().toISOString(),
      };

      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Get user analytics error:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to fetch user analytics',
      });
    }
  }
}
