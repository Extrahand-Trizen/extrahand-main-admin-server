import mongoose, { Document, Schema } from 'mongoose';

export type AadhaarWhatsAppCampaignRecipientStatus =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'unknown';

export interface AadhaarWhatsAppCampaignRecipient {
  userId: string;
  userName: string;
  phoneNumber: string;
  status: AadhaarWhatsAppCampaignRecipientStatus;
  notificationId?: string;
  failureReason?: string;
  submittedAt?: Date;
}

export interface AadhaarWhatsAppCampaignDocument extends Document {
  campaignId: string;
  templateId: string;
  templateName: string;
  templateLanguage: string;
  createdBy: {
    userId: string;
    name: string;
    email: string;
  };
  recipients: AadhaarWhatsAppCampaignRecipient[];
  createdAt: Date;
  updatedAt: Date;
}

const RecipientSchema = new Schema<AadhaarWhatsAppCampaignRecipient>(
  {
    userId: { type: String, required: true },
    userName: { type: String, required: true },
    phoneNumber: { type: String, required: true },
    status: {
      type: String,
      required: true,
      enum: ['pending', 'sending', 'accepted', 'sent', 'delivered', 'read', 'failed', 'unknown'],
      default: 'pending',
    },
    notificationId: { type: String },
    failureReason: { type: String },
    submittedAt: { type: Date },
  },
  { _id: false },
);

const AadhaarWhatsAppCampaignSchema = new Schema<AadhaarWhatsAppCampaignDocument>(
  {
    campaignId: { type: String, required: true, unique: true, index: true },
    templateId: { type: String, required: true },
    templateName: { type: String, required: true },
    templateLanguage: { type: String, required: true },
    createdBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
      email: { type: String, required: true },
    },
    recipients: { type: [RecipientSchema], required: true },
  },
  { timestamps: true, collection: 'aadhaar_whatsapp_campaigns' },
);

AadhaarWhatsAppCampaignSchema.index({ createdAt: -1 });

export const AadhaarWhatsAppCampaign: mongoose.Model<AadhaarWhatsAppCampaignDocument> =
  mongoose.models.AadhaarWhatsAppCampaign ||
  mongoose.model<AadhaarWhatsAppCampaignDocument>(
    'AadhaarWhatsAppCampaign',
    AadhaarWhatsAppCampaignSchema,
  );
