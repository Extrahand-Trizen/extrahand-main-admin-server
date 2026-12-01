import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import axios from 'axios';

process.env.MONGODB_URI = 'mongodb://localhost/aadhaar-whatsapp-tests';
process.env.JWT_SECRET = 'aadhaar-whatsapp-test-jwt-secret-minimum-32';
process.env.JWT_REFRESH_SECRET = 'aadhaar-whatsapp-test-refresh-secret-minimum-32';
process.env.SERVICE_AUTH_TOKEN = 'aadhaar-whatsapp-test-service-auth-token';
process.env.NODE_ENV = 'production';
process.env.DIALOG_AADHAAR_SEND_ENABLED = 'true';
process.env.DIALOG_SERVICE_URL = 'http://dialog.test';
process.env.DIALOG_ORGANIZATION_ID = '';
process.env.DIALOG_API_KEY = 'tdk_live_test-dialog-messages-key';

const webhookTestSecret = 'aadhaar-webhook-test-secret-0123456789';

const service = require('../services/AadhaarFollowUpWhatsAppService') as typeof import('../services/AadhaarFollowUpWhatsAppService');
const notificationModel = require('../models/AadhaarFollowUpWhatsAppNotification') as typeof import('../models/AadhaarFollowUpWhatsAppNotification');
const campaignModel = require('../models/AadhaarWhatsAppCampaign') as typeof import('../models/AadhaarWhatsAppCampaign');
const profileModel = require('../models/Profile') as typeof import('../models/Profile');
const assignmentModel = require('../models/AadhaarKycAssignment') as typeof import('../models/AadhaarKycAssignment');

type MockRecord = Record<string, any>;

const savedDescriptors = new Map<object, Map<string, PropertyDescriptor | undefined>>();
let records: MockRecord[] = [];
let campaigns: MockRecord[] = [];
let currentProfile: MockRecord;
let sendCount = 0;
let sendMode: 'success' | 'timeout' | 'rejected' = 'success';
let lastSend: MockRecord | null = null;
let sentPayloads: MockRecord[] = [];
let unsupportedBulkVariable = false;
let unnamedTemplateVariable = false;
let dialogMessageStatus: MockRecord = {
  id: '',
  status: 'QUEUED',
  metaMessageId: null,
  errorCode: null,
  errorMessage: null,
  sentAt: null,
  deliveredAt: null,
  readAt: null,
  failedAt: null,
  updatedAt: new Date().toISOString(),
};

function replaceMethod(target: object, name: string, value: unknown): void {
  if (!savedDescriptors.has(target)) savedDescriptors.set(target, new Map());
  savedDescriptors.get(target)!.set(name, Object.getOwnPropertyDescriptor(target, name));
  Object.defineProperty(target, name, { configurable: true, value });
}

function restoreMethods(): void {
  for (const [target, methods] of savedDescriptors) {
    for (const [name, descriptor] of methods) {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    }
  }
  savedDescriptors.clear();
}

function queryFor(record: MockRecord | null) {
  return {
    select() {
      return this;
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean: async () => record,
  };
}

function matches(record: MockRecord, filter: MockRecord): boolean {
  if (filter._id && record._id !== filter._id) return false;
  if (filter.userId && record.userId !== filter.userId) return false;
  if (filter.idempotencyKey && record.idempotencyKey !== filter.idempotencyKey) return false;
  if (filter.dialogIdempotencyKey && record.dialogIdempotencyKey !== filter.dialogIdempotencyKey) return false;
  if (filter.active !== undefined && record.active !== filter.active) return false;
  if (typeof filter.sendStatus === 'string' && record.sendStatus !== filter.sendStatus) return false;
  if (typeof filter.deliveryStatus === 'string' && record.deliveryStatus !== filter.deliveryStatus) return false;
  if (
    filter.sendStatus?.$in &&
    !filter.sendStatus.$in.includes(record.sendStatus)
  ) return false;
  if (
    filter.deliveryStatus?.$in &&
    !filter.deliveryStatus.$in.includes(record.deliveryStatus)
  ) return false;
  if (
    filter.processedWebhookEvents?.$ne &&
    record.processedWebhookEvents.includes(filter.processedWebhookEvents.$ne)
  ) return false;
  return true;
}

function applyUpdate(record: MockRecord, update: MockRecord): void {
  Object.assign(record, update.$set || {});
  for (const [field, value] of Object.entries(update.$addToSet || {})) {
    const values = Array.isArray(record[field]) ? record[field] : [];
    if (!values.includes(value)) values.push(value);
    record[field] = values;
  }
}

function installMocks(): void {
  currentProfile = {
    uid: 'helper-1',
    name: 'Test Helper',
    phone: '9876543210',
    roles: ['helper'],
    isAadhaarVerified: false,
    aadhaarKyc: { visibleStatus: 'Not verified' },
  };
  records = [];
  campaigns = [];
  sendCount = 0;
  sendMode = 'success';
  lastSend = null;
  sentPayloads = [];
  unsupportedBulkVariable = false;
  unnamedTemplateVariable = false;
  dialogMessageStatus = {
    id: '',
    status: 'QUEUED',
    metaMessageId: null,
    errorCode: null,
    errorMessage: null,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    updatedAt: new Date().toISOString(),
  };

  replaceMethod(profileModel.Profile, 'findOne', (filter: MockRecord) => ({
    select() {
      return this;
    },
    lean: async () =>
      filter.uid === 'helper-2'
        ? { ...currentProfile, uid: 'helper-2', name: 'Second Helper' }
        : currentProfile,
  }));
  replaceMethod(assignmentModel.AadhaarKycAssignment, 'findOne', () =>
    queryFor({ assignedToUserId: 'operator-1' }),
  );
  replaceMethod(notificationModel.AadhaarFollowUpWhatsAppNotification, 'findOne', (filter: MockRecord) =>
    queryFor(records.find((record) => matches(record, filter)) || null),
  );
  replaceMethod(notificationModel.AadhaarFollowUpWhatsAppNotification, 'findById', (id: string) =>
    queryFor(records.find((record) => record._id === id) || null),
  );
  replaceMethod(notificationModel.AadhaarFollowUpWhatsAppNotification, 'create', async (input: MockRecord) => {
    const record = { ...input, _id: `notification-${records.length + 1}`, processedWebhookEvents: [] };
    records.push(record);
    return record;
  });
  replaceMethod(notificationModel.AadhaarFollowUpWhatsAppNotification, 'updateOne', async (filter: MockRecord, update: MockRecord) => {
    const record = records.find((item) => matches(item, filter));
    if (!record) return { modifiedCount: 0 };
    applyUpdate(record, update);
    return { modifiedCount: 1 };
  });
  replaceMethod(notificationModel.AadhaarFollowUpWhatsAppNotification, 'find', (filter: MockRecord) => ({
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean: async () => records.filter((record) => matches(record, filter)),
  }));
  replaceMethod(campaignModel.AadhaarWhatsAppCampaign, 'findOne', (filter: MockRecord) =>
    queryFor(
      campaigns.find((campaign) => {
        if (campaign.campaignId !== filter.campaignId) return false;
        if (filter.templateId && campaign.templateId !== filter.templateId) return false;
        const requestedIds = filter.recipients?.$elemMatch?.userId?.$in;
        return !requestedIds || campaign.recipients.some((recipient: MockRecord) => requestedIds.includes(recipient.userId));
      }) || null,
    ),
  );
  replaceMethod(campaignModel.AadhaarWhatsAppCampaign, 'create', async (input: MockRecord) => {
    const campaign = {
      ...input,
      createdAt: new Date(),
      updatedAt: new Date(),
      toObject() {
        return this;
      },
    };
    campaigns.push(campaign);
    return campaign;
  });
  replaceMethod(campaignModel.AadhaarWhatsAppCampaign, 'updateOne', async (filter: MockRecord, update: MockRecord) => {
    const campaign = campaigns.find((item) => item.campaignId === filter.campaignId);
    const recipient = campaign?.recipients.find(
      (item: MockRecord) => item.userId === filter['recipients.userId'],
    );
    if (!recipient) return { modifiedCount: 0 };
    for (const [field, value] of Object.entries(update.$set || {})) {
      const property = field.replace('recipients.$.', '');
      recipient[property] = value;
    }
    return { modifiedCount: 1 };
  });
  replaceMethod(axios, 'get', async (url: string) => {
    if (url.endsWith('/api/v1/aadhaar-followups/config/runtime')) {
      return {
        data: {
          data: {
            template: {
              id: 'template-id',
              metaTemplateName: 'aadhaar_followup_approved',
              language: 'en',
            },
            webhookUrl: 'http://admin.test/api/v1/aadhaar-followups/whatsapp/webhook',
            webhookEnabled: true,
            webhookSecret: webhookTestSecret,
            webhookTemplateId: 'template-id',
          },
        },
      };
    }
    if (url.endsWith('/api/v1/templates')) {
      return {
        data: {
          data: [{
            id: 'template-id',
            organizationId: 'dialog-test-organization',
            metaTemplateName: 'aadhaar_followup_approved',
            category: 'UTILITY',
            language: 'en',
            metaStatus: 'APPROVED',
            preview: {
              bodyText: unnamedTemplateVariable ? 'Hello {{1}}' : 'Hello {{1}}, {{2}}',
            },
          }],
          meta: { totalPages: 1 },
        },
      };
    }
    if (/\/api\/v1\/messages\/[^/]+\/status$/.test(url)) {
      return {
        data: {
          data: {
            ...dialogMessageStatus,
            id: decodeURIComponent(url.split('/').slice(-2)[0]),
          },
        },
      };
    }
    return {
      data: {
        data: {
          id: 'template-id',
          organizationId: 'dialog-test-organization',
          metaTemplateName: 'aadhaar_followup_approved',
          category: 'UTILITY',
          language: 'en',
          metaStatus: 'APPROVED',
          preview: {
            bodyText: unnamedTemplateVariable ? 'Hello {{1}}' : 'Hello {{1}}, {{2}}',
          },
          currentVersionDetail: {
            variableSchema: {
              variables: unnamedTemplateVariable
                ? [{ index: 1 }]
                : [
                    { index: 1, name: 'user_name' },
                    {
                      index: 2,
                      name: unsupportedBulkVariable ? 'operator_note' : 'aadhaar_followup_context',
                    },
                  ],
            },
            components: [
              {
                type: 'BODY',
                text: unnamedTemplateVariable ? 'Hello {{1}}' : 'Hello {{1}}, {{2}}',
              },
            ],
          },
        },
      },
    };
  });
  replaceMethod(axios, 'post', async (_url: string, payload: MockRecord) => {
    sendCount += 1;
    lastSend = payload;
    sentPayloads.push(payload);
    if (sendMode === 'timeout') {
      throw Object.assign(new Error('timeout'), { isAxiosError: true, code: 'ECONNABORTED' });
    }
    if (sendMode === 'rejected') {
      throw Object.assign(new Error('bad request'), {
        isAxiosError: true,
        response: { status: 400 },
      });
    }
    return { status: 202, data: { data: { messageId: `dilog-message-${sendCount}` } } };
  });
}

beforeEach(installMocks);
afterEach(restoreMethods);

const operator = {
  userId: 'operator-1',
  name: 'Operations User',
  email: 'ops@example.test',
  role: 'operations_admin',
  isSuperAdmin: false,
};

function send(idempotencyKey = '123e4567-e89b-42d3-a456-426614174000') {
  return service.sendAadhaarWhatsAppNotification({
    userId: 'helper-1',
    templateId: 'template-id',
    variables: {},
    idempotencyKey,
    operator,
  });
}

test('non-operations users cannot access or send Aadhaar WhatsApp notifications', async () => {
  const unauthorizedOperator = { ...operator, role: 'reviewer' };
  await assert.rejects(
    service.getAadhaarWhatsAppRecipient('helper-1', unauthorizedOperator),
    (error: unknown) =>
      error instanceof service.AadhaarFollowUpWhatsAppError && error.statusCode === 403,
  );
  await assert.rejects(
    service.sendAadhaarWhatsAppNotification({
      userId: 'helper-1',
      templateId: 'template-id',
      variables: {},
      idempotencyKey: '123e4567-e89b-42d3-a456-426614174001',
      operator: unauthorizedOperator,
    }),
    (error: unknown) =>
      error instanceof service.AadhaarFollowUpWhatsAppError && error.statusCode === 403,
  );
  assert.equal(sendCount, 0);
});

test('Aadhaar sends use the approved template selected in Dialog Integrations', async () => {
  const templates = await service.listAadhaarWhatsAppTemplates();
  assert.equal(templates.length, 1);
  assert.equal(templates[0].metaTemplateName, 'aadhaar_followup_approved');
  const detail = await service.getAadhaarWhatsAppTemplate('template-id');
  assert.deepEqual(detail.variables, [
    { index: 1, name: 'user_name' },
    { index: 2, name: 'aadhaar_followup_context' },
  ]);
});

test('send uses Dilog, fills named variables, and records acceptance separately from delivery', async () => {
  const result = await send();
  assert.equal(sendCount, 1);
  assert.deepEqual(lastSend?.variables, {
    '1': 'Test Helper',
    '2': 'Aadhaar verification follow-up',
  });
  assert.equal(lastSend?.to, '919876543210');
  assert.equal(result.notification.sendStatus, 'accepted');
  assert.equal(result.notification.deliveryStatus, 'pending');
  assert.equal(result.notification.sentBy.userId, operator.userId);

  const duplicate = await send();
  assert.equal(duplicate.duplicate, true);
  assert.equal(sendCount, 1, 'same idempotency key must not submit a second message');
});

test('a single unnamed template variable uses the recipient name from their profile', async () => {
  unnamedTemplateVariable = true;
  const result = await send();

  assert.equal(result.notification.sendStatus, 'accepted');
  assert.deepEqual(lastSend?.variables, { '1': 'Test Helper' });
});

test('bulk send fills a single unnamed template variable from each profile', async () => {
  unnamedTemplateVariable = true;
  const result = await service.sendAadhaarWhatsAppNotificationsBulk({
    userIds: ['helper-1'],
    expectedPhones: { 'helper-1': '919876543210' },
    templateId: 'template-id',
    batchId: '123e4567-e89b-42d3-a456-426614174005',
    operator,
  });

  assert.equal(result.accepted, 1);
  assert.deepEqual(lastSend?.variables, { '1': 'Test Helper' });
});

test('bulk send uses one template for selected users and safely replays the same batch', async () => {
  const input = {
    userIds: ['helper-1', 'helper-2'],
    expectedPhones: {
      'helper-1': '919876543210',
      'helper-2': '919876543210',
    },
    templateId: 'template-id',
    batchId: '123e4567-e89b-42d3-a456-426614174002',
    operator,
  };
  const result = await service.sendAadhaarWhatsAppNotificationsBulk(input);
  assert.equal(result.total, 2);
  assert.equal(result.accepted, 2);
  assert.equal(result.failed, 0);
  assert.equal(sendCount, 2);
  assert.deepEqual(
    new Set(sentPayloads.map((payload) => payload.variables['1'])),
    new Set(['Test Helper', 'Second Helper']),
  );
  assert.ok(
    sentPayloads.every(
      (payload) => payload.variables['2'] === 'Aadhaar verification follow-up',
    ),
  );

  const replay = await service.sendAadhaarWhatsAppNotificationsBulk(input);
  assert.equal(replay.accepted, 2);
  assert.equal(replay.results.every((item) => item.duplicate), true);
  assert.equal(sendCount, 2, 'replaying a batch must not submit duplicate messages');
});

test('bulk send does not message a phone number that changed after queue loading', async () => {
  const result = await service.sendAadhaarWhatsAppNotificationsBulk({
    userIds: ['helper-1'],
    expectedPhones: { 'helper-1': '919999999999' },
    templateId: 'template-id',
    batchId: '123e4567-e89b-42d3-a456-426614174004',
    operator,
  });
  assert.equal(result.failed, 1);
  assert.match(result.results[0].error || '', /phone number changed/);
  assert.equal(sendCount, 0);
});

test('one campaign keeps accepted and failed recipient outcomes together across batches', async () => {
  const allUsersOperator = { ...operator, role: 'platform_admin' };
  const campaignId = '123e4567-e89b-42d3-a456-426614174006';
  await service.createAadhaarWhatsAppCampaign({
    campaignId,
    templateId: 'template-id',
    recipients: [
      { userId: 'helper-1', userName: 'Test Helper', phoneNumber: '919876543210' },
      { userId: 'helper-2', userName: 'Second Helper', phoneNumber: '919876543210' },
    ],
    operator: allUsersOperator,
  });

  const result = await service.sendAadhaarWhatsAppNotificationsBulk({
    userIds: ['helper-1', 'helper-2'],
    expectedPhones: {
      'helper-1': '919876543210',
      'helper-2': '919999999999',
    },
    templateId: 'template-id',
    batchId: '123e4567-e89b-42d3-a456-426614174007',
    campaignId,
    operator: allUsersOperator,
  });

  assert.equal(result.accepted, 1);
  assert.equal(result.failed, 1);
  const campaign = await service.getAadhaarWhatsAppCampaign(campaignId, allUsersOperator);
  assert.deepEqual(campaign.counts, {
    total: 2,
    accepted: 1,
    failed: 1,
    unknown: 0,
    pending: 0,
    delivered: 0,
  });
  assert.deepEqual(
    campaign.recipients?.map((recipient: MockRecord) => [recipient.userId, recipient.status]),
    [
      ['helper-1', 'accepted'],
      ['helper-2', 'failed'],
    ],
  );
  assert.match(
    campaign.recipients?.[1].failureReason || '',
    /does not match this campaign recipient/,
  );

  const notification = records.find((record) => record.userId === 'helper-1');
  assert.ok(notification?.campaignId);
  await service.processDilogWhatsAppWebhook({
    event: 'message.delivered',
    data: {
      messageId: 'dilog-delivered-campaign-message',
      idempotencyKey: notification.dialogIdempotencyKey,
    },
  });
  const updatedCampaign = await service.getAadhaarWhatsAppCampaign(campaignId, allUsersOperator);
  assert.equal(updatedCampaign.counts.delivered, 1);
  assert.equal(updatedCampaign.recipients?.[0].status, 'delivered');
});

test('bulk send rejects templates with variables that need operator input', async () => {
  unsupportedBulkVariable = true;
  await assert.rejects(
    service.sendAadhaarWhatsAppNotificationsBulk({
      userIds: ['helper-1'],
      expectedPhones: { 'helper-1': '919876543210' },
      templateId: 'template-id',
      batchId: '123e4567-e89b-42d3-a456-426614174003',
      operator,
    }),
    { statusCode: 400 },
  );
  assert.equal(sendCount, 0);
});

test('invalid registered phone is rejected before making a Dilog request', async () => {
  currentProfile.phone = 'not-a-phone';
  await assert.rejects(send(), { statusCode: 400 });
  assert.equal(sendCount, 0);
});

test('timeout is recorded as unknown and blocks a second submission', async () => {
  sendMode = 'timeout';
  const result = await send();
  assert.equal(result.notification.sendStatus, 'unknown');
  assert.match(result.notification.failureReason || '', /outcome is unknown/);
  await assert.rejects(
    send('123e4567-e89b-42d3-a456-426614174001'),
    { statusCode: 409 },
  );
  assert.equal(sendCount, 1);
});

test('definite Dilog rejection is recorded and appears in notification history', async () => {
  sendMode = 'rejected';
  const result = await send();
  assert.equal(result.notification.sendStatus, 'failed');
  assert.equal(result.notification.deliveryStatus, 'pending');
  const history = await service.listAadhaarWhatsAppHistory('helper-1', operator);
  assert.equal(history.length, 1);
  assert.equal(history[0].sendStatus, 'failed');
});

test('notification history refreshes sent messages until Dialog confirms delivery', async () => {
  const sent = await send();
  const sentAt = new Date().toISOString();
  dialogMessageStatus = {
    id: sent.notification.dilogMessageId,
    status: 'SENT',
    metaMessageId: 'meta-message-1',
    errorCode: null,
    errorMessage: null,
    sentAt,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    updatedAt: sentAt,
  };

  let history = await service.listAadhaarWhatsAppHistory('helper-1', operator);
  assert.equal(history[0].deliveryStatus, 'sent');
  assert.equal(history[0].active, true);

  const deliveredAt = new Date().toISOString();
  dialogMessageStatus = {
    ...dialogMessageStatus,
    status: 'DELIVERED',
    deliveredAt,
    updatedAt: deliveredAt,
  };
  history = await service.listAadhaarWhatsAppHistory('helper-1', operator);
  assert.equal(history[0].deliveryStatus, 'delivered');
  assert.equal(history[0].metaMessageId, 'meta-message-1');
  assert.equal(history[0].active, false);
  assert.equal(records[0].active, false);
});

test('a sent message can be followed by another send without delivery confirmation', async () => {
  const first = await send();
  await service.processDilogWhatsAppWebhook({
    event: 'message.sent',
    timestamp: new Date().toISOString(),
    data: {
      messageId: first.notification.dilogMessageId!,
      idempotencyKey: records[0].dialogIdempotencyKey,
    },
  });
  assert.equal(records[0].deliveryStatus, 'sent');
  assert.equal(records[0].deliveredAt, undefined);

  const resent = await send('123e4567-e89b-42d3-a456-426614174002');
  assert.equal(resent.duplicate, false);
  assert.equal(sendCount, 2);
  assert.equal(records.length, 2);
  assert.equal(records[0].active, false);
  assert.equal(records[1].active, true);
  assert.notEqual(records[0].idempotencyKey, records[1].idempotencyKey);
});

test('manual resend cannot override a message whose delivery outcome is unresolved', async () => {
  await send();
  await assert.rejects(
    send('123e4567-e89b-42d3-a456-426614174003'),
    (error: unknown) =>
      error instanceof service.AadhaarFollowUpWhatsAppError && error.statusCode === 409,
  );
  assert.equal(sendCount, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].active, true);
});

test('signed Dilog webhook updates delivered, read, and failed states idempotently', async () => {
  const accepted = await send();
  const dilogKey = records[0].dialogIdempotencyKey;
  const makePayload = (event: string, messageId: string) => ({
    event,
    timestamp: new Date().toISOString(),
    data: {
      messageId,
      idempotencyKey: dilogKey,
      metaMessageId: `meta-${messageId}`,
      errorMessage: event === 'message.failed' ? 'Provider reported failure' : null,
    },
  });
  const payload = makePayload('message.delivered', accepted.notification.dilogMessageId!);
  const rawBody = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', webhookTestSecret)
    .update(rawBody)
    .digest('hex')}`;
  assert.equal(service.verifyDilogWebhookSignature(rawBody, signature, webhookTestSecret), true);
  assert.equal(service.verifyDilogWebhookSignature(`${rawBody} `, signature, webhookTestSecret), false);
  assert.equal(service.verifyDilogWebhookSignature(undefined, signature, webhookTestSecret), false);
  assert.equal(await service.processDilogWhatsAppWebhook(payload), true);
  assert.equal(await service.processDilogWhatsAppWebhook(payload), false);
  assert.equal(records[0].deliveryStatus, 'delivered');

  const readPayload = makePayload('message.read', accepted.notification.dilogMessageId!);
  assert.equal(await service.processDilogWhatsAppWebhook(readPayload), true);
  assert.equal(records[0].deliveryStatus, 'read');
  assert.equal(records[0].active, false);

  records.push({
    ...records[0],
    _id: 'notification-failed',
    userId: 'helper-2',
    dialogIdempotencyKey: 'aadhaar_followup:failure',
    deliveryStatus: 'pending',
    active: true,
    processedWebhookEvents: [],
  });
  const failedPayload = {
    ...makePayload('message.failed', 'dilog-failed'),
    data: {
      ...makePayload('message.failed', 'dilog-failed').data,
      idempotencyKey: 'aadhaar_followup:failure',
    },
  };
  assert.equal(await service.processDilogWhatsAppWebhook(failedPayload), true);
  assert.equal(records[1].deliveryStatus, 'failed');
  assert.equal(records[1].active, false);
});
