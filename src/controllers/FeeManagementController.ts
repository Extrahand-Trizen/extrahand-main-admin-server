import { Request, Response } from 'express';
import { z } from 'zod';
import { AxiosError } from 'axios';
import logger from '../config/logger';
import { paymentServiceClient } from '../services/PaymentServiceClient';
import { locationPricingClient } from '../services/LocationPricingClient';
import { getClientSafeStatus } from '../utils/upstreamHttp';

const categoryKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const feeCategorySchema = z.object({
  mode: z.enum(['BIDDING', 'BOOK_NOW']),
  displayName: z.string().trim().max(120).nullable().optional(),
  sacCode: z.string().trim().max(32).nullable().optional(),
  sacHeading: z.string().trim().max(200).nullable().optional(),
  gstPercentage: z.number().min(0).max(1),
  platformFeePercentage: z.number().min(0).max(1).nullable(),
});
const cancellationFeesSchema = z.object({
  within24Hours: z.number().min(0).max(100000),
  withinShortWindow: z.number().min(0).max(100000),
  partnerReached: z.number().min(0).max(100000),
});
const cancellationPolicySchema = z.object({
  bookNow: z.object({
    freeWindowHours: z.number().min(0).max(168),
    shortWindowHours: z.number().min(0).max(168),
    feesByCategory: z.record(
      z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
      cancellationFeesSchema,
    ),
  }).refine(
    (bookNow) => bookNow.shortWindowHours <= bookNow.freeWindowHours,
    'Short window cannot exceed the free window',
  ),
  hourly: z.object({
    freeWindowMinutes: z.number().int().min(0).max(10080),
    lateCancellationFeeRupees: z.number().min(0).max(100000),
  }),
});

export class FeeManagementController {
  static async listCancellationCategories(_req: Request, res: Response): Promise<void> {
    try {
      const response = (await locationPricingClient.listPricingCategories()) as {
        data?: unknown;
      };
      if (!Array.isArray(response.data)) {
        throw new Error('Catalog returned an invalid category list');
      }

      const categories = new Map<
        string,
        { displayName: string; categorySlugs: Set<string> }
      >();
      for (const rawGroup of response.data) {
        if (!rawGroup || typeof rawGroup !== 'object') continue;
        const group = rawGroup as {
          id?: unknown;
          name?: unknown;
          subcategories?: unknown;
        };
        const categoryKey = String(group.id || '')
          .trim()
          .toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(categoryKey)) continue;
        const category = categories.get(categoryKey) || {
          displayName: String(group.name || categoryKey).trim(),
          categorySlugs: new Set<string>(),
        };
        category.categorySlugs.add(categoryKey);
        if (!Array.isArray(group.subcategories)) {
          categories.set(categoryKey, category);
          continue;
        }
        for (const rawSubcategory of group.subcategories) {
          if (!rawSubcategory || typeof rawSubcategory !== 'object') continue;
          const subcategory = rawSubcategory as {
            id?: unknown;
            categorySlug?: unknown;
          };
          for (const rawKey of [subcategory.categorySlug, subcategory.id]) {
            const categorySlug = String(rawKey || '').trim().toLowerCase();
            if (/^[a-z0-9][a-z0-9_-]*$/.test(categorySlug)) {
              category.categorySlugs.add(categorySlug);
            }
          }
        }
        categories.set(categoryKey, category);
      }

      res.status(200).json({
        success: true,
        categories: Array.from(categories, ([categoryKey, category]) => ({
          categoryKey,
          displayName: category.displayName,
          categorySlugs: Array.from(category.categorySlugs),
        })),
      });
    } catch (error) {
      logger.error('Fee management failed to list Book Now cancellation categories', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(502).json({
        success: false,
        error: 'Book Now categories could not be loaded from the catalog.',
      });
    }
  }

  static async getCancellationPolicy(_req: Request, res: Response): Promise<void> {
    try {
      const response = await paymentServiceClient.get(
        '/api/v1/fees/cancellation-policy',
      );
      res.status(200).json(response);
    } catch (error) {
      FeeManagementController.respondWithUpstreamError(
        error,
        res,
        'get cancellation policy',
      );
    }
  }

  static async updateCancellationPolicy(req: Request, res: Response): Promise<void> {
    const body = cancellationPolicySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({
        success: false,
        error: 'Invalid cancellation policy',
        details: body.error.flatten(),
      });
      return;
    }

    try {
      const response = await paymentServiceClient.put(
        '/api/v1/fees/cancellation-policy',
        { ...body.data, updatedBy: req.admin?.userId || 'operations' },
      );
      res.status(200).json(response);
    } catch (error) {
      FeeManagementController.respondWithUpstreamError(
        error,
        res,
        'update cancellation policy',
      );
    }
  }

  static async list(req: Request, res: Response): Promise<void> {
    const mode = z.enum(['BIDDING', 'BOOK_NOW']).safeParse(req.query.mode);
    if (!mode.success) {
      res.status(400).json({ success: false, error: 'mode must be BIDDING or BOOK_NOW' });
      return;
    }

    try {
      const response = await paymentServiceClient.get('/api/v1/fees/categories', {
        mode: mode.data,
      });
      res.status(200).json(response);
    } catch (error) {
      FeeManagementController.respondWithUpstreamError(error, res, 'list fee categories');
    }
  }

  static async upsert(req: Request, res: Response): Promise<void> {
    const categoryKey = categoryKeySchema.safeParse(req.params.categoryKey);
    const body = feeCategorySchema.safeParse(req.body);
    if (!categoryKey.success || !body.success) {
      res.status(400).json({
        success: false,
        error: 'Invalid category key or fee configuration',
        details: body.success ? undefined : body.error.flatten(),
      });
      return;
    }

    try {
      const response = await paymentServiceClient.put(
        `/api/v1/fees/categories/${encodeURIComponent(categoryKey.data)}`,
        { ...body.data, categoryKey: categoryKey.data },
      );
      res.status(200).json(response);
    } catch (error) {
      FeeManagementController.respondWithUpstreamError(error, res, 'save fee category');
    }
  }

  static async remove(req: Request, res: Response): Promise<void> {
    const categoryKey = categoryKeySchema.safeParse(req.params.categoryKey);
    const mode = z.enum(['BIDDING', 'BOOK_NOW']).safeParse(req.query.mode);
    if (!categoryKey.success || !mode.success) {
      res.status(400).json({
        success: false,
        error: 'Invalid category key or fee mode',
      });
      return;
    }

    try {
      const response = await paymentServiceClient.delete(
        `/api/v1/fees/categories/${encodeURIComponent(categoryKey.data)}?mode=${mode.data}`,
      );
      res.status(200).json(response);
    } catch (error) {
      FeeManagementController.respondWithUpstreamError(error, res, 'delete fee category');
    }
  }

  private static respondWithUpstreamError(
    error: unknown,
    res: Response,
    action: string,
  ): void {
    const axiosError = error as AxiosError<{ error?: string; message?: string }>;
    const status = axiosError.response ? getClientSafeStatus(error) : 502;
    const body = axiosError.response?.data;
    logger.error(`Fee management failed to ${action}`, {
      status,
      message: axiosError.message,
    });
    res.status(status).json(
      body || { success: false, error: `Unable to ${action}; payment service is unavailable` },
    );
  }
}
