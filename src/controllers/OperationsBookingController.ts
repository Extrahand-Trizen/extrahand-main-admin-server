import { Request, Response } from 'express';
import { taskServiceClient } from '../services/TaskServiceClient';
import logger from '../config/logger';
import { getClientSafeStatus } from '../utils/upstreamHttp';

export class OperationsBookingController {
  static async getSlotAvailability(req: Request, res: Response): Promise<void> {
    try {
      const allowedKeys = [
        'date',
        'city',
        'durationMinutes',
        'area',
        'serviceArea',
        'serviceAddress',
        'state',
        'lat',
        'lng',
      ];
      const params: Record<string, string | number> = {};
      for (const key of allowedKeys) {
        const value = req.query[key];
        if (typeof value === 'string' && value.trim()) {
          params[key] = value.trim();
        }
      }
      const result = await taskServiceClient.getOperationsSlotAvailability(params);
      res.json(result);
    } catch (error: any) {
      logger.error('Operations booking slot availability failed:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to load available slots',
      });
    }
  }

  static async createBooking(req: Request, res: Response): Promise<void> {
    try {
      if (!req.admin?.userId) {
        res.status(401).json({ success: false, error: 'Admin authentication required' });
        return;
      }
      const result = await taskServiceClient.createOperationsBooking({
        ...req.body,
        createdByAdminId: req.admin.userId,
      });
      logger.info('Operations booking created', {
        createdByAdminId: req.admin.userId,
        orderId: result?.data?.order?.orderId,
        taskIds: Array.isArray(result?.data?.tasks)
          ? result.data.tasks.map((task: any) => String(task?._id || task?.id || ''))
          : [],
      });
      res.status(201).json(result);
    } catch (error: any) {
      logger.error('Operations booking creation failed:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to create booking',
      });
    }
  }

  static async linkPayment(req: Request, res: Response): Promise<void> {
    try {
      if (!req.admin?.userId) {
        res.status(401).json({ success: false, error: 'Admin authentication required' });
        return;
      }
      const paymentReference = String(
        req.body?.paymentReference || req.body?.razorpayPaymentId || '',
      ).trim();
      const couponApplied = req.body?.couponApplied;
      const reassignExistingTask = req.body?.reassignExistingTask;
      if (!paymentReference) {
        res.status(400).json({ success: false, error: 'Payment reference is required' });
        return;
      }
      if (couponApplied !== undefined && typeof couponApplied !== 'boolean') {
        res.status(400).json({ success: false, error: 'couponApplied must be a boolean' });
        return;
      }
      if (reassignExistingTask !== undefined && typeof reassignExistingTask !== 'boolean') {
        res.status(400).json({ success: false, error: 'reassignExistingTask must be a boolean' });
        return;
      }
      const result = await taskServiceClient.linkOperationsBookingPayment(
        req.params.orderId,
        {
          paymentReference,
          couponApplied,
          reassignExistingTask,
          linkedByAdminId: req.admin.userId,
        },
      );
      logger.info('Operations booking payment linked', {
        linkedByAdminId: req.admin.userId,
        orderId: result?.data?.order?.orderId,
        taskCount: Array.isArray(result?.data?.tasks) ? result.data.tasks.length : 0,
      });
      res.json(result);
    } catch (error: any) {
      logger.error('Operations booking payment link failed:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to link payment to booking',
      });
    }
  }

  static async getPaymentLinks(req: Request, res: Response): Promise<void> {
    try {
      if (!req.admin?.userId) {
        res.status(401).json({ success: false, error: 'Admin authentication required' });
        return;
      }
      const paymentReference = String(req.body?.paymentReference || '').trim();
      if (!paymentReference) {
        res.status(400).json({ success: false, error: 'Payment reference is required' });
        return;
      }
      const result = await taskServiceClient.getOperationsBookingPaymentLinks(
        req.params.orderId,
        paymentReference,
      );
      res.json(result);
    } catch (error: any) {
      logger.error('Operations booking payment link check failed:', error);
      res.status(getClientSafeStatus(error)).json({
        success: false,
        error: error.response?.data?.error || 'Failed to check payment links',
      });
    }
  }
}
