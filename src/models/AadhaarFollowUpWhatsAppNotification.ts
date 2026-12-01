import mongoose, { Document, Schema } from 'mongoose';

export type AadhaarWhatsAppSendStatus = 'sending' | 'accepted' | 'failed' | 'unknown';
export type AadhaarWhatsAppDeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'failed';

export interface AadhaarFollowUpWhatsAppNotificationDocument extends Document {
  userId: string;
  userName: string;
  phoneNumber: string;
  templateId: string;
  templateName: string;
  templateLanguage: string;
  variables: Record<string, string>;
  sentBy: {
    userId: string;
    name: string;
    email: string;
  };
  idempotencyKey: string;
  dialogIdempotencyKey: string;
  campaignId?: string;
  dilogMessageId?: string;
  metaMessageId?: string;
  sendStatus: AadhaarWhatsAppSendStatus;
  deliveryStatus: AadhaarWhatsAppDeliveryStatus;
  active: boolean;
  submittedAt: Date;
  acceptedAt?: Date;
  sentAt?: Date;
  deliveredAt?: Date;
  readAt?: Date;
  failedAt?: Date;
  failureReason?: string;
  processedWebhookEvents: string[];
  createdAt: Date;
  updatedAt: Date;
}

const OperatorSchema = new Schema(
  {
    userId: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, required: true },
  },
  { _id: false },
);

const AadhaarFollowUpWhatsAppNotificationSchema =
  new Schema<AadhaarFollowUpWhatsAppNotificationDocument>(
    {
      userId: { type: String, required: true, index: true },
      userName: { type: String, required: true },
      phoneNumber: { type: String, required: true },
      templateId: { type: String, required: true },
      templateName: { type: String, required: true },
      templateLanguage: { type: String, required: true },
      variables: { type: Schema.Types.Mixed, required: true },
      sentBy: { type: OperatorSchema, required: true },
      idempotencyKey: { type: String, required: true, unique: true },
      dialogIdempotencyKey: { type: String, required: true, unique: true },
      campaignId: { type: String, index: true },
      dilogMessageId: { type: String },
      metaMessageId: { type: String },
      sendStatus: {
        type: String,
        required: true,
        enum: ['sending', 'accepted', 'failed', 'unknown'],
      },
      deliveryStatus: {
        type: String,
        required: true,
        enum: ['pending', 'sent', 'delivered', 'read', 'failed'],
        default: 'pending',
      },
      active: { type: Boolean, required: true, default: true },
      submittedAt: { type: Date, required: true },
      acceptedAt: { type: Date },
      sentAt: { type: Date },
      deliveredAt: { type: Date },
      readAt: { type: Date },
      failedAt: { type: Date },
      failureReason: { type: String },
      processedWebhookEvents: { type: [String], default: [] },
    },
    { timestamps: true, collection: 'aadhaar_whatsapp_notifications' },
  );

AadhaarFollowUpWhatsAppNotificationSchema.index(
  { userId: 1, active: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
AadhaarFollowUpWhatsAppNotificationSchema.index({ userId: 1, submittedAt: -1 });

export const AadhaarFollowUpWhatsAppNotification: mongoose.Model<AadhaarFollowUpWhatsAppNotificationDocument> =
  mongoose.models.AadhaarFollowUpWhatsAppNotification ||
  mongoose.model<AadhaarFollowUpWhatsAppNotificationDocument>(
    'AadhaarFollowUpWhatsAppNotification',
    AadhaarFollowUpWhatsAppNotificationSchema,
  );
