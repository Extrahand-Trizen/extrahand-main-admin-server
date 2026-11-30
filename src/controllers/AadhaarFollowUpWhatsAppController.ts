import axios from 'axios';
import { Request, Response } from 'express';
import logger from '../config/logger';
import { env } from '../config/env';
import {
  AadhaarFollowUpWhatsAppError,
  getAadhaarWhatsAppRecipient,
  getAadhaarWhatsAppTemplate,
  listAadhaarWhatsAppHistory,
  listAadhaarWhatsAppTemplates,
  processDilogWhatsAppWebhook,
  sendAadhaarWhatsAppNotification,
  sendAadhaarWhatsAppNotificationsBulk,
  verifyDilogWebhookSignature,
} from '../services/AadhaarFollowUpWhatsAppService';
import {
  getAadhaarFollowUpRuntimeConfig,
  WhatsAppCampaignInputError,
} from '../services/WhatsAppCampaignService';

const OPERATIONS_ROLES = ['operations_admin', 'operation_admin', 'operations'];

function isAuthorizedOperator(req: Request): boolean {
  return Boolean(
    req.admin &&
      (req.admin.isSuperAdmin ||
        req.admin.role === 'platform_admin' ||
        OPERATIONS_ROLES.includes(req.admin.role)),
  );
}

function requireOperator(req: Request, res: Response): boolean {
  if (!req.admin) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return false;
  }
  if (!isAuthorizedOperator(req)) {
    res.status(403).json({ success: false, error: 'Operations admin access required' });
    return false;
  }
  return true;
}

function operatorFromRequest(req: Request) {
  return {
    userId: req.admin!.userId,
    name: req.admin!.name,
    email: req.admin!.email,
    role: req.admin!.role,
    isSuperAdmin: req.admin!.isSuperAdmin,
  };
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.entries(value).every(
        ([key, item]) =>
          /^\d{1,3}$/.test(key) && typeof item === 'string' && item.length <= 1024,
      ),
  );
}

function isExpectedPhoneRecord(
  value: unknown,
  userIds: string[],
): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const phones = value as Record<string, unknown>;
  return (
    Object.keys(phones).length === userIds.length &&
    userIds.every(
      (userId) =>
        typeof phones[userId] === 'string' && /^[1-9]\d{7,14}$/.test(phones[userId] as string),
    )
  );
}

export class AadhaarFollowUpWhatsAppController {
  static async listTemplates(req: Request, res: Response): Promise<void> {
    if (!requireOperator(req, res)) return;
    const missingConfiguration = [
      !env.DIALOG_SERVICE_URL && 'DIALOG_SERVICE_URL',
      !env.DIALOG_API_KEY && 'DIALOG_API_KEY',
    ].filter((key): key is string => Boolean(key));
    if (missingConfiguration.length > 0) {
      res.status(503).json({
        success: false,
        error: `Set ${missingConfiguration.join(', ')} on the admin server`,
      });
      return;
    }
    try {
      res.json({ success: true, data: await listAadhaarWhatsAppTemplates() });
    } catch (error) {
      const dilogStatus = axios.isAxiosError(error) ? error.response?.status : undefined;
      logger.error('List Aadhaar WhatsApp templates failed', {
        message: error instanceof Error ? error.message : String(error),
        statusCode: dilogStatus,
      });
      if (error instanceof WhatsAppCampaignInputError) {
        res.status(409).json({ success: false, error: error.message });
        return;
      }
      res.status(502).json({
        success: false,
        error:
          dilogStatus === 403
          ? 'The Dilog API key must include messages:write, templates:read, and aadhaar:config:read scopes'
            : dilogStatus === 401
              ? 'Dilog rejected the configured API key'
              : 'Failed to load approved Aadhaar follow-up templates from Dilog',
      });
    }
  }

  static async getTemplate(req: Request, res: Response): Promise<void> {
    if (!requireOperator(req, res)) return;
    try {
      res.json({
        success: true,
        data: await getAadhaarWhatsAppTemplate(req.params.templateId),
      });
    } catch (error) {
      logger.warn('Get Aadhaar WhatsApp template failed', {
        templateId: req.params.templateId,
        message: error instanceof Error ? error.message : String(error),
      });
      const status = error instanceof Error && error.name === 'WhatsAppCampaignInputError'
        ? 409
        : 502;
      res.status(status).json({
        success: false,
        error:
          status === 409
            ? 'The selected template is no longer available for Aadhaar follow-ups'
            : 'Failed to load the approved template from Dilog',
      });
    }
  }

  static async getRecipient(req: Request, res: Response): Promise<void> {
    if (!requireOperator(req, res)) return;
    try {
      res.json({
        success: true,
        data: await getAadhaarWhatsAppRecipient(req.params.userId, operatorFromRequest(req)),
      });
    } catch (error) {
      if (error instanceof AadhaarFollowUpWhatsAppError) {
        res.status(error.statusCode).json({ success: false, error: error.message });
        return;
      }
      logger.error('Resolve Aadhaar WhatsApp recipient failed', {
        userId: req.params.userId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ success: false, error: 'Failed to load the current user phone number' });
    }
  }

  static async send(req: Request, res: Response): Promise<void> {
    if (!requireOperator(req, res)) return;
    const { templateId, variables, idempotencyKey, allowPendingResend } = req.body || {};
    if (
      typeof templateId !== 'string' ||
      !templateId.trim() ||
      templateId.length > 200 ||
      !isStringRecord(variables) ||
      (allowPendingResend !== undefined && typeof allowPendingResend !== 'boolean') ||
      typeof idempotencyKey !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)
    ) {
      res.status(400).json({ success: false, error: 'Invalid Aadhaar WhatsApp request' });
      return;
    }

    try {
      const result = await sendAadhaarWhatsAppNotification({
        userId: req.params.userId,
        templateId: templateId.trim(),
        variables,
        idempotencyKey,
        allowPendingResend,
        operator: operatorFromRequest(req),
      });
      res.status(202).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof AadhaarFollowUpWhatsAppError) {
        res.status(error.statusCode).json({ success: false, error: error.message });
        return;
      }
      logger.error('Send Aadhaar WhatsApp notification failed', {
        userId: req.params.userId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(502).json({
        success: false,
        error: 'Failed to submit the Aadhaar WhatsApp notification',
      });
    }
  }

  static async sendBulk(req: Request, res: Response): Promise<void> {
    if (!requireOperator(req, res)) return;
    const { userIds, expectedPhones, templateId, batchId } = req.body || {};
    if (
      !Array.isArray(userIds) ||
      userIds.length < 1 ||
      userIds.length > 100 ||
      userIds.some((userId) => typeof userId !== 'string' || !userId.trim() || userId.length > 200) ||
      typeof templateId !== 'string' ||
      !templateId.trim() ||
      templateId.length > 200 ||
      typeof batchId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(batchId)
    ) {
      res.status(400).json({ success: false, error: 'Invalid Aadhaar WhatsApp bulk request' });
      return;
    }
    const normalizedUserIds = userIds.map((userId: string) => userId.trim());
    if (
      new Set(normalizedUserIds).size !== normalizedUserIds.length ||
      !isExpectedPhoneRecord(expectedPhones, normalizedUserIds)
    ) {
      res.status(400).json({ success: false, error: 'Invalid Aadhaar WhatsApp recipients' });
      return;
    }

    try {
      const result = await sendAadhaarWhatsAppNotificationsBulk({
        userIds: normalizedUserIds,
        expectedPhones,
        templateId: templateId.trim(),
        batchId,
        operator: operatorFromRequest(req),
      });
      res.status(202).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof AadhaarFollowUpWhatsAppError) {
        res.status(error.statusCode).json({ success: false, error: error.message });
        return;
      }
      if (error instanceof WhatsAppCampaignInputError) {
        res.status(409).json({
          success: false,
          error: 'The selected template is no longer available for Aadhaar follow-ups',
        });
        return;
      }
      logger.error('Bulk send Aadhaar WhatsApp notifications failed', {
        batchId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(502).json({
        success: false,
        error: 'Failed to prepare Aadhaar WhatsApp bulk send',
      });
    }
  }

  static async history(req: Request, res: Response): Promise<void> {
    if (!requireOperator(req, res)) return;
    try {
      res.json({
        success: true,
        data: await listAadhaarWhatsAppHistory(req.params.userId, operatorFromRequest(req)),
      });
    } catch (error) {
      if (error instanceof AadhaarFollowUpWhatsAppError) {
        res.status(error.statusCode).json({ success: false, error: error.message });
        return;
      }
      logger.error('Load Aadhaar WhatsApp history failed', {
        userId: req.params.userId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ success: false, error: 'Failed to load WhatsApp history' });
    }
  }

  static async dilogWebhook(req: Request, res: Response): Promise<void> {
    let runtimeConfig;
    try {
      runtimeConfig = await getAadhaarFollowUpRuntimeConfig();
    } catch (error) {
      logger.error('Load Dilog Aadhaar webhook configuration failed', {
        message: error instanceof Error ? error.message : String(error),
      });
      res.status(503).json({
        success: false,
        error: 'Dilog Aadhaar follow-up webhook configuration is unavailable',
      });
      return;
    }
    const secret = runtimeConfig.webhookEnabled ? runtimeConfig.webhookSecret : null;
    if (!secret) {
      res.status(503).json({ success: false, error: 'Dilog webhook is not configured' });
      return;
    }
    if (
      !verifyDilogWebhookSignature(
        (req as Request & { rawBody?: Buffer }).rawBody,
        req.header('x-trizendialog-signature'),
        secret,
      )
    ) {
      res.status(401).json({ success: false, error: 'Invalid Dilog webhook signature' });
      return;
    }
    try {
      const processed = await processDilogWhatsAppWebhook(req.body);
      res.json({ success: true, processed });
    } catch (error) {
      logger.error('Process Dilog Aadhaar WhatsApp webhook failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ success: false, error: 'Failed to process Dilog webhook' });
    }
  }
}
