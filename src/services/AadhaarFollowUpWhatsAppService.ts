import axios from 'axios';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';
import logger from '../config/logger';
import { AadhaarKycAssignment } from '../models/AadhaarKycAssignment';
import {
  AadhaarWhatsAppCampaign,
  type AadhaarWhatsAppCampaignRecipientStatus,
} from '../models/AadhaarWhatsAppCampaign';
import {
  AadhaarFollowUpWhatsAppNotification,
  type AadhaarFollowUpWhatsAppNotificationDocument,
  type AadhaarWhatsAppDeliveryStatus,
  type AadhaarWhatsAppSendStatus,
} from '../models/AadhaarFollowUpWhatsAppNotification';
import { Profile } from '../models/Profile';
import {
  getApprovedAadhaarWhatsAppTemplate,
  listApprovedAadhaarWhatsAppTemplates,
  templateVariableDefinitions,
} from './WhatsAppCampaignService';
import {
  getDialogMessageStatus,
  normalizeWhatsAppRecipientPhone,
  sendDialogTemplateMessage,
} from './WhatsAppDispatchService';

const OPERATIONS_ROLES = ['operations_admin', 'operation_admin', 'operations'];
const FOLLOW_UP_ROLES = ['tasker', 'both', 'helper', 'partner'];
const AUTOMATIC_TEMPLATE_VARIABLES = new Set([
  'name',
  'username',
  'customername',
  'partnername',
  'firstname',
  'recipientname',
  'phone',
  'phonenumber',
  'mobile',
  'mobilenumber',
  'context',
  'aadhaarcontext',
  'aadhaarfollowupcontext',
  'followupcontext',
  'verificationcontext',
  'aadhaarstatus',
  'verificationstatus',
  'status',
]);

export class AadhaarFollowUpWhatsAppError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'AadhaarFollowUpWhatsAppError';
  }
}

export type AadhaarFollowUpOperator = {
  userId: string;
  name: string;
  email: string;
  role: string;
  isSuperAdmin: boolean;
};

type AadhaarNotificationRecord = Pick<
  AadhaarFollowUpWhatsAppNotificationDocument,
  | 'userId'
  | 'userName'
  | 'phoneNumber'
  | 'templateId'
  | 'templateName'
  | 'templateLanguage'
  | 'dialogIdempotencyKey'
  | 'campaignId'
  | 'sentBy'
  | 'dilogMessageId'
  | 'metaMessageId'
  | 'active'
  | 'sendStatus'
  | 'deliveryStatus'
  | 'submittedAt'
  | 'acceptedAt'
  | 'sentAt'
  | 'deliveredAt'
  | 'readAt'
  | 'failedAt'
  | 'failureReason'
> & { _id: unknown };

function isAllUsersOperator(operator: AadhaarFollowUpOperator): boolean {
  return operator.isSuperAdmin || operator.role === 'platform_admin';
}

function assertOperationsAccess(operator: AadhaarFollowUpOperator): void {
  if (
    !OPERATIONS_ROLES.includes(operator.role) &&
    !operator.isSuperAdmin &&
    operator.role !== 'platform_admin'
  ) {
    throw new AadhaarFollowUpWhatsAppError('Operations admin access required', 403);
  }
}

function assertDialogSendConfiguration(): void {
  if (env.NODE_ENV !== 'production' || !env.DIALOG_AADHAAR_SEND_ENABLED) {
    throw new AadhaarFollowUpWhatsAppError(
      'Aadhaar WhatsApp sending is disabled outside explicitly enabled production',
      503,
    );
  }
  if (!env.DIALOG_SERVICE_URL || !env.DIALOG_API_KEY) {
    throw new AadhaarFollowUpWhatsAppError('Dilog messaging is not fully configured', 503);
  }
}

function normalizePhone(profile: Record<string, unknown>): string {
  const phone = normalizeWhatsAppRecipientPhone(profile);
  if (!phone || !/^[1-9]\d{7,14}$/.test(phone)) {
    throw new AadhaarFollowUpWhatsAppError(
      'The registered phone number is invalid for WhatsApp',
      400,
    );
  }
  return phone;
}

async function findEligibleProfile(userId: string, operator: AadhaarFollowUpOperator) {
  const profile = await Profile.findOne({
    uid: userId,
    roles: { $in: FOLLOW_UP_ROLES },
    isAadhaarVerified: false,
  })
    .select('uid name phone mobile phoneNumber roles isAadhaarVerified aadhaarKyc')
    .lean();

  if (!profile) {
    throw new AadhaarFollowUpWhatsAppError(
      'This user is no longer eligible for Aadhaar follow-up',
      409,
    );
  }

  if (!isAllUsersOperator(operator)) {
    const assignment = await AadhaarKycAssignment.findOne({ userId })
      .select('assignedToUserId')
      .lean();
    if (assignment?.assignedToUserId !== operator.userId) {
      throw new AadhaarFollowUpWhatsAppError(
        'This Aadhaar follow-up is not assigned to you',
        403,
      );
    }
  }

  return profile;
}

function knownVariableValue(
  name: string | undefined,
  profile: { name?: unknown; aadhaarKyc?: unknown },
  phone: string,
  useSingleUnnamedVariableAsName = false,
): string | undefined {
  if (!name || /^\d+$/.test(name)) {
    if (useSingleUnnamedVariableAsName) {
      return String(profile.name || '').trim() || undefined;
    }
    return undefined;
  }
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const userName = String(profile.name || '').trim();
  const aadhaar = profile.aadhaarKyc;
  const aadhaarStatus =
    aadhaar && typeof aadhaar === 'object'
      ? String(
          (aadhaar as Record<string, unknown>).visibleStatus ||
            (aadhaar as Record<string, unknown>).status ||
            'Not verified',
        )
      : 'Not verified';

  if (
    ['name', 'username', 'customername', 'partnername', 'firstname', 'recipientname'].includes(key)
  ) {
    return userName || undefined;
  }
  if (['phone', 'phonenumber', 'mobile', 'mobilenumber'].includes(key)) {
    return phone;
  }
  if (
    [
      'context',
      'aadhaarcontext',
      'aadhaarfollowupcontext',
      'followupcontext',
      'verificationcontext',
    ].includes(key)
  ) {
    return 'Aadhaar verification follow-up';
  }
  if (['aadhaarstatus', 'verificationstatus', 'status'].includes(key)) {
    return aadhaarStatus;
  }
  return undefined;
}

function isAutomaticallyResolvedVariable(
  name: string | undefined,
  variableCount: number,
): boolean {
  if (variableCount === 1 && (!name || /^\d+$/.test(name))) {
    return true;
  }
  return Boolean(
    name && AUTOMATIC_TEMPLATE_VARIABLES.has(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
  );
}

function resolveTemplateVariables(
  definitions: Array<{ index: number; name?: string }>,
  supplied: Record<string, string>,
  profile: { name?: unknown; aadhaarKyc?: unknown },
  phone: string,
): Record<string, string> {
  const expectedKeys = new Set(definitions.map(({ index }) => String(index)));
  if (Object.keys(supplied).some((key) => !expectedKeys.has(key))) {
    throw new AadhaarFollowUpWhatsAppError(
      'Unexpected variable supplied for the selected Dilog template',
      400,
    );
  }

  const result: Record<string, string> = {};
  for (const definition of definitions) {
    const automatic = knownVariableValue(
      definition.name,
      profile,
      phone,
      definitions.length === 1 && (!definition.name || /^\d+$/.test(definition.name)),
    );
    const value = automatic ?? supplied[String(definition.index)]?.trim();
    if (!value || value.length > 1024) {
      throw new AadhaarFollowUpWhatsAppError(
        `Enter a valid value for template variable ${definition.name || definition.index}`,
        400,
      );
    }
    result[String(definition.index)] = value;
  }
  return result;
}

function serializeNotification(record: AadhaarNotificationRecord) {
  return {
    id: String(record._id),
    userId: record.userId,
    userName: record.userName,
    phoneNumber: record.phoneNumber,
    templateId: record.templateId,
    templateName: record.templateName,
    templateLanguage: record.templateLanguage,
    campaignId: record.campaignId || null,
    sentBy: record.sentBy,
    dilogMessageId: record.dilogMessageId || null,
    metaMessageId: record.metaMessageId || null,
    active: record.active,
    sendStatus: record.sendStatus,
    deliveryStatus: record.deliveryStatus,
    submittedAt: record.submittedAt,
    acceptedAt: record.acceptedAt || null,
    sentAt: record.sentAt || null,
    deliveredAt: record.deliveredAt || null,
    readAt: record.readAt || null,
    failedAt: record.failedAt || null,
    failureReason: record.failureReason || null,
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 11000);
}

export async function listAadhaarWhatsAppTemplates() {
  const templates = await listApprovedAadhaarWhatsAppTemplates();
  return templates.map((template) => ({
    id: template.id,
    metaTemplateName: template.metaTemplateName,
    category: template.category,
    language: template.language,
    preview: template.preview,
  }));
}

export async function getAadhaarWhatsAppTemplate(templateId: string) {
  const template = await getApprovedAadhaarWhatsAppTemplate(templateId);
  return {
    id: template.id,
    metaTemplateName: template.metaTemplateName,
    category: template.category,
    language: template.language,
    preview: template.preview,
    variables: templateVariableDefinitions(template),
  };
}

export async function getAadhaarWhatsAppRecipient(
  userId: string,
  operator: AadhaarFollowUpOperator,
) {
  assertOperationsAccess(operator);
  const profile = await findEligibleProfile(userId, operator);
  const phoneNumber = normalizePhone({
    phone: profile.phone,
    mobile: profile.mobile,
    phoneNumber: profile.phoneNumber,
  });
  return {
    userId,
    name: String(profile.name || 'Unknown').trim(),
    phoneNumber,
    aadhaarStatus: String(
      profile.aadhaarKyc?.visibleStatus || profile.aadhaarKyc?.status || 'Not verified',
    ),
  };
}

type SendAadhaarWhatsAppInput = {
  userId: string;
  templateId: string;
  variables: Record<string, string>;
  idempotencyKey: string;
  campaignId?: string;
  expectedPhone?: string;
  operator: AadhaarFollowUpOperator;
};

type AadhaarCampaignRecipientInput = {
  userId: string;
  userName: string;
  phoneNumber: string;
};

async function updateCampaignRecipient(
  campaignId: string | undefined,
  userId: string,
  status: AadhaarWhatsAppCampaignRecipientStatus,
  details: { notificationId?: string; failureReason?: string; submittedAt?: Date } = {},
): Promise<void> {
  if (!campaignId) return;
  const set: Record<string, unknown> = {
    'recipients.$.status': status,
  };
  if (details.notificationId !== undefined) {
    set['recipients.$.notificationId'] = details.notificationId;
  }
  if (details.failureReason !== undefined) {
    set['recipients.$.failureReason'] = details.failureReason;
  }
  if (details.submittedAt !== undefined) {
    set['recipients.$.submittedAt'] = details.submittedAt;
  }
  await AadhaarWhatsAppCampaign.updateOne(
    { campaignId, 'recipients.userId': userId },
    { $set: set },
  );
}

export async function createAadhaarWhatsAppCampaign(input: {
  campaignId: string;
  templateId: string;
  recipients: AadhaarCampaignRecipientInput[];
  operator: AadhaarFollowUpOperator;
}) {
  assertOperationsAccess(input.operator);
  if (
    !input.recipients.length ||
    input.recipients.length > 10000 ||
    new Set(input.recipients.map(({ userId }) => userId)).size !== input.recipients.length ||
    input.recipients.some(
      ({ userId, userName, phoneNumber }) =>
        !userId.trim() ||
        userId.length > 200 ||
        !userName.trim() ||
        userName.length > 200 ||
        !/^[1-9]\d{7,14}$/.test(phoneNumber),
    )
  ) {
    throw new AadhaarFollowUpWhatsAppError('Invalid Aadhaar WhatsApp campaign recipients', 400);
  }

  const existing = await AadhaarWhatsAppCampaign.findOne({ campaignId: input.campaignId }).lean();
  if (existing) {
    if (existing.createdBy.userId !== input.operator.userId) {
      throw new AadhaarFollowUpWhatsAppError('Campaign ID is already in use', 409);
    }
    return serializeCampaign(existing);
  }

  if (!isAllUsersOperator(input.operator)) {
    const assignments = await AadhaarKycAssignment.find({
      userId: { $in: input.recipients.map(({ userId }) => userId) },
    })
      .select('userId assignedToUserId')
      .lean();
    const assignedToOperator = new Set(
      assignments
        .filter((assignment) => assignment.assignedToUserId === input.operator.userId)
        .map((assignment) => assignment.userId),
    );
    if (input.recipients.some(({ userId }) => !assignedToOperator.has(userId))) {
      throw new AadhaarFollowUpWhatsAppError(
        'One or more selected Aadhaar follow-ups are not assigned to you',
        403,
      );
    }
  }

  const template = await getApprovedAadhaarWhatsAppTemplate(input.templateId);
  const campaign = await AadhaarWhatsAppCampaign.create({
    campaignId: input.campaignId,
    templateId: template.id,
    templateName: template.metaTemplateName,
    templateLanguage: template.language,
    createdBy: {
      userId: input.operator.userId,
      name: input.operator.name,
      email: input.operator.email,
    },
    recipients: input.recipients.map((recipient) => ({
      ...recipient,
      status: 'pending',
    })),
  });
  return serializeCampaign(campaign.toObject());
}

function campaignRecipientCounts(recipients: Array<{ status: string }>) {
  return {
    total: recipients.length,
    accepted: recipients.filter(({ status }) =>
      ['accepted', 'sent', 'delivered', 'read'].includes(status),
    ).length,
    failed: recipients.filter(({ status }) => status === 'failed').length,
    unknown: recipients.filter(({ status }) => status === 'unknown').length,
    pending: recipients.filter(({ status }) => ['pending', 'sending'].includes(status)).length,
    delivered: recipients.filter(({ status }) =>
      ['delivered', 'read'].includes(status),
    ).length,
  };
}

function serializeCampaign(
  campaign: {
    campaignId: string;
    templateId: string;
    templateName: string;
    templateLanguage: string;
    createdBy: { userId: string; name: string; email: string };
    createdAt: Date;
    updatedAt: Date;
    recipients: Array<{
      userId: string;
      userName: string;
      phoneNumber: string;
      status: string;
      notificationId?: string;
      failureReason?: string;
      submittedAt?: Date;
    }>;
  },
  includeRecipients = false,
) {
  return {
    id: campaign.campaignId,
    templateId: campaign.templateId,
    templateName: campaign.templateName,
    templateLanguage: campaign.templateLanguage,
    createdBy: campaign.createdBy,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
    counts: campaignRecipientCounts(campaign.recipients),
    ...(includeRecipients
      ? {
          recipients: campaign.recipients.map((recipient) => ({
            userId: recipient.userId,
            userName: recipient.userName,
            phoneNumber: recipient.phoneNumber,
            status: recipient.status,
            notificationId: recipient.notificationId || null,
            failureReason: recipient.failureReason || null,
            submittedAt: recipient.submittedAt || null,
          })),
        }
      : {}),
  };
}

export async function listAadhaarWhatsAppCampaigns(
  operator: AadhaarFollowUpOperator,
  page = 1,
  limit = 20,
) {
  assertOperationsAccess(operator);
  const filter = isAllUsersOperator(operator)
    ? {}
    : { 'createdBy.userId': operator.userId };
  const [campaigns, total] = await Promise.all([
    AadhaarWhatsAppCampaign.find(filter)
      .select(
        'campaignId templateId templateName templateLanguage createdBy createdAt updatedAt recipients.status',
      )
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AadhaarWhatsAppCampaign.countDocuments(filter),
  ]);
  return {
    data: campaigns.map((campaign) => serializeCampaign(campaign)),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
}

export async function getAadhaarWhatsAppCampaign(
  campaignId: string,
  operator: AadhaarFollowUpOperator,
) {
  assertOperationsAccess(operator);
  const campaign = await AadhaarWhatsAppCampaign.findOne({ campaignId }).lean();
  if (!campaign) throw new AadhaarFollowUpWhatsAppError('Campaign not found', 404);
  if (!isAllUsersOperator(operator) && campaign.createdBy.userId !== operator.userId) {
    throw new AadhaarFollowUpWhatsAppError('Campaign not found', 404);
  }
  return serializeCampaign(campaign, true);
}

type AadhaarWhatsAppTemplate = Awaited<ReturnType<typeof getApprovedAadhaarWhatsAppTemplate>>;

async function sendAadhaarWhatsAppNotificationWithTemplate(
  input: SendAadhaarWhatsAppInput,
  approvedTemplate?: AadhaarWhatsAppTemplate,
): Promise<{
  notification: ReturnType<typeof serializeNotification>;
  duplicate: boolean;
}> {
  assertOperationsAccess(input.operator);
  const existing = await AadhaarFollowUpWhatsAppNotification.findOne({
    idempotencyKey: input.idempotencyKey,
  }).lean();
  if (existing) {
    if (existing.userId !== input.userId) {
      throw new AadhaarFollowUpWhatsAppError('Idempotency key is already in use', 409);
    }
    if (!isAllUsersOperator(input.operator)) {
      const assignment = await AadhaarKycAssignment.findOne({ userId: input.userId })
        .select('assignedToUserId')
        .lean();
      if (assignment?.assignedToUserId !== input.operator.userId) {
        throw new AadhaarFollowUpWhatsAppError(
          'This Aadhaar follow-up is not assigned to you',
          403,
        );
      }
    }
    return { notification: serializeNotification(existing), duplicate: true };
  }

  assertDialogSendConfiguration();
  const profile = await findEligibleProfile(input.userId, input.operator);
  const profileValues: Record<string, unknown> = {
    phone: profile.phone,
    mobile: profile.mobile,
    phoneNumber: profile.phoneNumber,
  };
  const phone = normalizePhone(profileValues);
  if (input.expectedPhone && phone !== input.expectedPhone) {
    throw new AadhaarFollowUpWhatsAppError(
      'The registered phone number changed; refresh the follow-up queue before sending',
      409,
    );
  }
  const template = approvedTemplate || await getApprovedAadhaarWhatsAppTemplate(input.templateId);
  const variables = resolveTemplateVariables(
    templateVariableDefinitions(template),
    input.variables,
    profile,
    phone,
  );

  const active = await AadhaarFollowUpWhatsAppNotification.findOne({
    userId: input.userId,
    active: true,
  }).lean();
  if (active) {
    const canExplicitlyResend =
      active.sendStatus === 'accepted' &&
      active.deliveryStatus === 'sent';
    if (!canExplicitlyResend) {
      throw new AadhaarFollowUpWhatsAppError(
        active.deliveryStatus === 'sent'
          ? 'The previous message status is inconsistent. Refresh history before trying again.'
          : 'A previous WhatsApp notification is still sending or awaiting a delivery result',
        409,
      );
    }

    const released = await AadhaarFollowUpWhatsAppNotification.updateOne(
      {
        _id: active._id,
        active: true,
        sendStatus: 'accepted',
        deliveryStatus: 'sent',
      },
      { $set: { active: false } },
    );
    if (released.modifiedCount !== 1) {
      throw new AadhaarFollowUpWhatsAppError(
        'The previous message status changed. Refresh history before trying again.',
        409,
      );
    }
  }

  const dialogIdempotencyKey = `aadhaar_followup:${createHash('sha256')
    .update(`${input.userId}:${input.idempotencyKey}`)
    .digest('hex')}`;
  let reservation: AadhaarFollowUpWhatsAppNotificationDocument;
  try {
    reservation = await AadhaarFollowUpWhatsAppNotification.create({
      userId: input.userId,
      userName: String(profile.name || 'Unknown').trim(),
      phoneNumber: phone,
      templateId: template.id,
      templateName: template.metaTemplateName,
      templateLanguage: template.language,
      variables,
      sentBy: {
        userId: input.operator.userId,
        name: input.operator.name,
        email: input.operator.email,
      },
      idempotencyKey: input.idempotencyKey,
      dialogIdempotencyKey,
      campaignId: input.campaignId,
      sendStatus: 'sending',
      deliveryStatus: 'pending',
      active: true,
      submittedAt: new Date(),
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const duplicate = await AadhaarFollowUpWhatsAppNotification.findOne({
      idempotencyKey: input.idempotencyKey,
    }).lean();
    if (duplicate?.userId === input.userId) {
      return { notification: serializeNotification(duplicate), duplicate: true };
    }
    throw new AadhaarFollowUpWhatsAppError(
      'A notification is already active for this Aadhaar follow-up',
      409,
    );
  }

  try {
    const dilogMessageId = await sendDialogTemplateMessage({
      template: template.metaTemplateName,
      language: template.language,
      to: phone,
      variables,
      idempotencyKey: dialogIdempotencyKey,
    });
    if (!dilogMessageId) {
      await AadhaarFollowUpWhatsAppNotification.updateOne(
        { _id: reservation._id },
        {
          $set: {
            sendStatus: 'unknown',
            failureReason: 'Dilog did not return a message ID; delivery outcome is unknown',
          },
        },
      );
    } else {
      await AadhaarFollowUpWhatsAppNotification.updateOne(
        { _id: reservation._id, sendStatus: { $in: ['sending', 'unknown'] } },
        {
          $set: {
            dilogMessageId,
            sendStatus: 'accepted',
            acceptedAt: new Date(),
            failureReason: null,
          },
        },
      );
    }
  } catch (error) {
    const statusCode =
      axios.isAxiosError(error) && typeof error.response?.status === 'number'
        ? error.response.status
        : undefined;
    const unknownOutcome = statusCode === undefined || statusCode >= 500;
    const failureReason = unknownOutcome
      ? 'Dilog request outcome is unknown; do not retry until status is confirmed'
      : `Dilog rejected the message request (${statusCode})`;
    const sendStatus: AadhaarWhatsAppSendStatus = unknownOutcome ? 'unknown' : 'failed';
    await AadhaarFollowUpWhatsAppNotification.updateOne(
      { _id: reservation._id, sendStatus: 'sending' },
      {
        $set: {
          sendStatus,
          active: unknownOutcome,
          failureReason,
          ...(unknownOutcome ? {} : { failedAt: new Date() }),
        },
      },
    );
    logger.warn('Aadhaar WhatsApp send request did not complete', {
      userId: input.userId,
      sendStatus,
      statusCode,
      errorCode: axios.isAxiosError(error) ? error.code : undefined,
    });
  }

  const notification = await AadhaarFollowUpWhatsAppNotification.findById(reservation._id).lean();
  if (!notification) {
    throw new Error('Aadhaar WhatsApp notification record was not found after send');
  }
  return { notification: serializeNotification(notification), duplicate: false };
}

export async function sendAadhaarWhatsAppNotification(
  input: SendAadhaarWhatsAppInput,
): Promise<{
  notification: ReturnType<typeof serializeNotification>;
  duplicate: boolean;
}> {
  try {
    let sendInput = input;
    if (input.campaignId) {
      const campaign = await AadhaarWhatsAppCampaign.findOne({
        campaignId: input.campaignId,
        'recipients.userId': input.userId,
      })
        .select('recipients.userId recipients.phoneNumber')
        .lean();
      const campaignRecipient = campaign?.recipients.find(
        (recipient: { userId: string }) => recipient.userId === input.userId,
      );
      if (!campaignRecipient) {
        throw new AadhaarFollowUpWhatsAppError('Campaign recipient was not found', 404);
      }
      if (input.expectedPhone && input.expectedPhone !== campaignRecipient.phoneNumber) {
        throw new AadhaarFollowUpWhatsAppError(
          'The expected phone number does not match this campaign recipient',
          409,
        );
      }
      sendInput = { ...input, expectedPhone: input.expectedPhone || campaignRecipient.phoneNumber };
      await updateCampaignRecipient(input.campaignId, input.userId, 'sending');
    }

    const result = await sendAadhaarWhatsAppNotificationWithTemplate(sendInput);
    await updateCampaignRecipient(
      input.campaignId,
      input.userId,
      result.notification.sendStatus === 'accepted'
        ? result.notification.deliveryStatus === 'sent'
          ? 'sent'
          : 'accepted'
        : result.notification.sendStatus === 'failed'
          ? 'failed'
          : 'unknown',
      {
        notificationId: result.notification.id,
        failureReason: result.notification.failureReason || undefined,
        submittedAt: new Date(result.notification.submittedAt),
      },
    );
    return result;
  } catch (error) {
    await updateCampaignRecipient(
      input.campaignId,
      input.userId,
      error instanceof AadhaarFollowUpWhatsAppError ? 'failed' : 'unknown',
      {
        failureReason: error instanceof Error ? error.message : String(error),
      },
    );
    throw error;
  }
}

function bulkRecipientIdempotencyKey(batchId: string, userId: string): string {
  const uuidHex = createHash('sha256')
    .update(`aadhaar-whatsapp-bulk:${batchId}:${userId}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  uuidHex[12] = '4';
  uuidHex[16] = ((parseInt(uuidHex[16], 16) & 0x3) | 0x8).toString(16);
  const hex = uuidHex.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function sendAadhaarWhatsAppNotificationsBulk(input: {
  userIds: string[];
  expectedPhones: Record<string, string>;
  templateId: string;
  batchId: string;
  campaignId?: string;
  operator: AadhaarFollowUpOperator;
}): Promise<{
  batchId: string;
  total: number;
  accepted: number;
  unknown: number;
  failed: number;
  results: Array<{
    userId: string;
    status: 'accepted' | 'unknown' | 'failed';
    notification?: ReturnType<typeof serializeNotification>;
    duplicate?: boolean;
    error?: string;
  }>;
}> {
  assertOperationsAccess(input.operator);
  if (
    !input.userIds.length ||
    input.userIds.length > 100 ||
    new Set(input.userIds).size !== input.userIds.length ||
    Object.keys(input.expectedPhones).length !== input.userIds.length ||
    input.userIds.some(
      (userId) =>
        !/^[1-9]\d{7,14}$/.test(input.expectedPhones[userId] || ''),
    ) ||
    !input.batchId.trim()
  ) {
    throw new AadhaarFollowUpWhatsAppError('Select between 1 and 100 unique users', 400);
  }
  assertDialogSendConfiguration();
  const template = await getApprovedAadhaarWhatsAppTemplate(input.templateId);
  let campaignPhones = new Map<string, string>();
  if (input.campaignId) {
    const campaign = await AadhaarWhatsAppCampaign.findOne({
      campaignId: input.campaignId,
      templateId: input.templateId,
    })
      .select('campaignId')
      .lean();
    if (!campaign) {
      throw new AadhaarFollowUpWhatsAppError('Campaign was not found for this template', 404);
    }
    const campaignRecipients = await AadhaarWhatsAppCampaign.findOne({
      campaignId: input.campaignId,
      recipients: {
        $elemMatch: { userId: { $in: input.userIds } },
      },
    })
      .select('recipients.userId recipients.phoneNumber')
      .lean();
    campaignPhones = new Map(
      (campaignRecipients?.recipients || []).map(
        (recipient: { userId: string; phoneNumber: string }) => [
          recipient.userId,
          recipient.phoneNumber,
        ],
      ),
    );
    if (input.userIds.some((userId) => !campaignPhones.has(userId))) {
      throw new AadhaarFollowUpWhatsAppError('Batch contains users outside this campaign', 400);
    }
  }
  const definitions = templateVariableDefinitions(template);
  if (definitions.some(({ name }) => !isAutomaticallyResolvedVariable(name, definitions.length))) {
    throw new AadhaarFollowUpWhatsAppError(
      'Bulk sending requires a template whose variables can be filled from each user profile',
      400,
    );
  }

  const results: Array<{
    userId: string;
    status: 'accepted' | 'unknown' | 'failed';
    notification?: ReturnType<typeof serializeNotification>;
    duplicate?: boolean;
    error?: string;
  }> = new Array(input.userIds.length);
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= input.userIds.length) return;
      const userId = input.userIds[index];
      if (
        input.campaignId &&
        campaignPhones.get(userId) !== input.expectedPhones[userId]
      ) {
        const error = 'The expected phone number does not match this campaign recipient';
        results[index] = { userId, status: 'failed', error };
        await updateCampaignRecipient(input.campaignId, userId, 'failed', {
          failureReason: error,
        });
        continue;
      }
      try {
        await updateCampaignRecipient(input.campaignId, userId, 'sending');
        const result = await sendAadhaarWhatsAppNotificationWithTemplate(
          {
            userId,
            templateId: input.templateId,
            variables: {},
            idempotencyKey: bulkRecipientIdempotencyKey(input.batchId, userId),
            campaignId: input.campaignId,
            expectedPhone: input.expectedPhones[userId],
            operator: input.operator,
          },
          template,
        );
        results[index] = {
          userId,
          status:
            result.notification.sendStatus === 'accepted'
              ? 'accepted'
              : result.notification.sendStatus === 'failed'
                ? 'failed'
                : 'unknown',
          notification: result.notification,
          duplicate: result.duplicate,
          ...(result.notification.failureReason
            ? { error: result.notification.failureReason }
            : result.notification.sendStatus === 'sending'
              ? { error: 'This notification is still sending; check its history before retrying' }
              : {}),
        };
        await updateCampaignRecipient(
          input.campaignId,
          userId,
          results[index].status === 'accepted'
            ? result.notification.deliveryStatus === 'sent'
              ? 'sent'
              : 'accepted'
            : results[index].status,
          {
            notificationId: result.notification.id,
            failureReason: result.notification.failureReason || undefined,
            submittedAt: new Date(result.notification.submittedAt),
          },
        );
      } catch (error) {
        const knownError = error instanceof AadhaarFollowUpWhatsAppError;
        logger.warn('Aadhaar WhatsApp bulk recipient failed', {
          userId,
          batchId: input.batchId,
          error: error instanceof Error ? error.message : String(error),
        });
        results[index] = {
          userId,
          status: knownError ? 'failed' : 'unknown',
          error: knownError
            ? error.message
            : 'The send outcome could not be confirmed; check notification history before retrying',
        };
        await updateCampaignRecipient(
          input.campaignId,
          userId,
          knownError ? 'failed' : 'unknown',
          { failureReason: results[index].error },
        );
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(5, input.userIds.length) }, () => worker()),
  );
  return {
    batchId: input.batchId,
    total: results.length,
    accepted: results.filter((result) => result.status === 'accepted').length,
    unknown: results.filter((result) => result.status === 'unknown').length,
    failed: results.filter((result) => result.status === 'failed').length,
    results,
  };
}

export async function listAadhaarWhatsAppHistory(
  userId: string,
  operator: AadhaarFollowUpOperator,
) {
  assertOperationsAccess(operator);
  if (!isAllUsersOperator(operator)) {
    const assignment = await AadhaarKycAssignment.findOne({ userId })
      .select('assignedToUserId')
      .lean();
    if (assignment?.assignedToUserId !== operator.userId) {
      throw new AadhaarFollowUpWhatsAppError(
        'This Aadhaar follow-up is not assigned to you',
        403,
      );
    }
  }
  const records = await AadhaarFollowUpWhatsAppNotification.find({ userId })
    .sort({ submittedAt: -1 })
    .limit(50)
    .lean();
  const refreshErrors = new Map<string, string>();
  const refreshable = records.filter(
    (record) =>
      record.dilogMessageId &&
      record.active &&
      ['pending', 'sent'].includes(record.deliveryStatus) &&
      ['accepted', 'unknown'].includes(record.sendStatus),
  );

  await Promise.all(
    refreshable.map(async (record) => {
      try {
        const status = await getDialogMessageStatus(record.dilogMessageId!);
        const eventByStatus = {
          QUEUED: 'message.accepted',
          SENT: 'message.sent',
          DELIVERED: 'message.delivered',
          READ: 'message.read',
          FAILED: 'message.failed',
        } as const;
        const timestamp =
          status.readAt ??
          status.deliveredAt ??
          status.sentAt ??
          status.failedAt ??
          status.updatedAt;

        await processDilogWhatsAppWebhook({
          event: eventByStatus[status.status],
          timestamp,
          data: {
            messageId: status.id,
            idempotencyKey: record.dialogIdempotencyKey,
            metaMessageId: status.metaMessageId,
            errorMessage: status.errorMessage,
          },
        });
      } catch (error) {
        logger.warn('Failed to refresh Aadhaar message status from Dialog', {
          userId,
          notificationId: String(record._id),
          error: error instanceof Error ? error.message : String(error),
        });
        refreshErrors.set(
          String(record._id),
          'Could not refresh from Dialog; showing the last saved status.',
        );
      }
    }),
  );

  const latestRecords =
    refreshable.length > 0
      ? await AadhaarFollowUpWhatsAppNotification.find({ userId })
          .sort({ submittedAt: -1 })
          .limit(50)
          .lean()
      : records;
  return latestRecords.map((record) => ({
    ...serializeNotification(record),
    ...(refreshErrors.has(String(record._id))
      ? { statusRefreshError: refreshErrors.get(String(record._id)) }
      : {}),
  }));
}

export function verifyDilogWebhookSignature(
  rawBody: Buffer | string | undefined,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!rawBody || !signature) return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(signature);
  if (!match) return false;
  const supplied = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret)
    .update(rawBody)
    .digest();
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

type DilogWebhookPayload = {
  event?: string;
  timestamp?: string;
  data?: {
    messageId?: string;
    idempotencyKey?: string | null;
    metaMessageId?: string | null;
    errorMessage?: string | null;
  };
};

export async function processDilogWhatsAppWebhook(payload: DilogWebhookPayload): Promise<boolean> {
  const event = payload.event;
  const data = payload.data;
  const supportedEvents = [
    'message.accepted',
    'message.sent',
    'message.delivered',
    'message.read',
    'message.failed',
  ];
  if (
    !event ||
    !supportedEvents.includes(event) ||
    !data?.messageId ||
    !data.idempotencyKey
  ) {
    return false;
  }

  const notification = await AadhaarFollowUpWhatsAppNotification.findOne({
    dialogIdempotencyKey: data.idempotencyKey,
  })
    .select('_id userId campaignId')
    .lean();
  if (!notification) return false;

  const eventKey = `${event}:${data.messageId}`;
  const parsedTimestamp = payload.timestamp ? new Date(payload.timestamp) : new Date();
  const eventDate = Number.isNaN(parsedTimestamp.getTime()) ? new Date() : parsedTimestamp;
  const update: Record<string, unknown> = {
    dilogMessageId: data.messageId,
    ...(data.metaMessageId ? { metaMessageId: data.metaMessageId } : {}),
  };
  let allowedStatuses: AadhaarWhatsAppDeliveryStatus[];
  if (event === 'message.accepted') {
    allowedStatuses = ['pending'];
    update.acceptedAt = eventDate;
    update.sendStatus = 'accepted' satisfies AadhaarWhatsAppSendStatus;
  } else if (event === 'message.sent') {
    allowedStatuses = ['pending', 'sent'];
    update.sendStatus = 'accepted' satisfies AadhaarWhatsAppSendStatus;
    update.deliveryStatus = 'sent';
    update.sentAt = eventDate;
  } else if (event === 'message.delivered') {
    allowedStatuses = ['pending', 'sent', 'delivered'];
    update.sendStatus = 'accepted' satisfies AadhaarWhatsAppSendStatus;
    update.deliveryStatus = 'delivered';
    update.deliveredAt = eventDate;
    update.active = false;
  } else if (event === 'message.read') {
    allowedStatuses = ['pending', 'sent', 'delivered', 'read'];
    update.sendStatus = 'accepted' satisfies AadhaarWhatsAppSendStatus;
    update.deliveryStatus = 'read';
    update.readAt = eventDate;
    update.active = false;
  } else {
    allowedStatuses = ['pending', 'sent', 'failed'];
    update.sendStatus = 'accepted' satisfies AadhaarWhatsAppSendStatus;
    update.deliveryStatus = 'failed';
    update.failedAt = eventDate;
    update.active = false;
    update.failureReason = String(
      data.errorMessage || 'Dilog reported message delivery failure',
    ).slice(0, 1000);
  }

  const result = await AadhaarFollowUpWhatsAppNotification.updateOne(
    {
      _id: notification._id,
      processedWebhookEvents: { $ne: eventKey },
      deliveryStatus: { $in: allowedStatuses },
    },
    {
      $set: update,
      $addToSet: { processedWebhookEvents: eventKey },
    },
  );
  if (result.modifiedCount === 1 && notification.campaignId) {
    const campaignStatus: AadhaarWhatsAppCampaignRecipientStatus =
      event === 'message.sent'
        ? 'sent'
        : event === 'message.delivered'
          ? 'delivered'
          : event === 'message.read'
            ? 'read'
            : event === 'message.failed'
              ? 'failed'
              : 'accepted';
    await updateCampaignRecipient(
      notification.campaignId,
      notification.userId,
      campaignStatus,
      {
        failureReason:
          event === 'message.failed'
            ? String(data.errorMessage || 'Dilog reported message delivery failure').slice(0, 1000)
            : undefined,
      },
    );
  }
  return result.modifiedCount === 1;
}

