import { TaskPostedEmailSettings } from '../models/TaskPostedEmailSettings';
import { Profile } from '../models/Profile';
import { TASK_POSTED_EMAIL_RECIPIENTS } from '../constants/taskAssignment';

export type TaskPostedEmailSettingsData = {
  recipients: string[];
  excludedPhones: string[];
};

const EXCLUDED_CUSTOMER_CACHE_TTL_MS = 60_000;
let excludedCustomerCache: { ids: string[]; expiresAt: number } | undefined;

function normalizePhone(phone: string): string {
  return String(phone || '').replace(/\D/g, '');
}

function normalizeEmail(email: string): string {
  return String(email || '').trim().toLowerCase();
}

export async function getTaskPostedEmailSettings(): Promise<TaskPostedEmailSettingsData> {
  const settings = await TaskPostedEmailSettings.findOne({ key: 'task_posted_email' }).lean();
  return {
    recipients: settings
      ? (settings.recipients || []).map(normalizeEmail).filter(Boolean)
      : [...TASK_POSTED_EMAIL_RECIPIENTS],
    excludedPhones: (settings?.excludedPhones || []).map(normalizePhone).filter(Boolean),
  };
}

export async function getExcludedCustomerIdentifiers(): Promise<string[]> {
  if (excludedCustomerCache && excludedCustomerCache.expiresAt > Date.now()) {
    return [...excludedCustomerCache.ids];
  }

  const { excludedPhones } = await getTaskPostedEmailSettings();
  const phoneSuffixes = Array.from(
    new Set(
      excludedPhones
        .map((phone) => phone.slice(-10))
        .filter(Boolean),
    ),
  );
  const phonePatterns = phoneSuffixes.map(
    (digits) => new RegExp(`${digits.split('').join('\\D*')}\\D*$`),
  );
  const profiles =
    phonePatterns.length > 0
      ? await Profile.find({
          $or: [
            { phone: { $in: phonePatterns } },
            { phoneNumber: { $in: phonePatterns } },
            { mobile: { $in: phonePatterns } },
          ],
        })
          .select('uid')
          .lean()
      : [];
  const ids = Array.from(
    new Set(
      profiles.flatMap((profile) =>
        [profile.uid, profile._id?.toString()]
          .map((value) => String(value || '').trim())
          .filter(Boolean),
      ),
    ),
  );
  excludedCustomerCache = {
    ids,
    expiresAt: Date.now() + EXCLUDED_CUSTOMER_CACHE_TTL_MS,
  };
  return [...ids];
}

export async function updateTaskPostedEmailSettings(
  data: TaskPostedEmailSettingsData,
  updatedBy?: string,
): Promise<TaskPostedEmailSettingsData> {
  const recipients = Array.from(new Set(data.recipients.map(normalizeEmail).filter(Boolean)));
  const excludedPhones = Array.from(new Set(data.excludedPhones.map(normalizePhone).filter(Boolean)));
  const settings = await TaskPostedEmailSettings.findOneAndUpdate(
    { key: 'task_posted_email' },
    { $set: { recipients, excludedPhones, updatedBy } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean();
  excludedCustomerCache = undefined;
  return {
    recipients: settings?.recipients || recipients,
    excludedPhones: settings?.excludedPhones || excludedPhones,
  };
}

export function isPhoneInExclusionList(phone: string | undefined, excludedPhones: string[]): boolean {
  const normalized = normalizePhone(phone || '');
  if (!normalized) return false;
  const lastTen = normalized.slice(-10);
  return excludedPhones.some((excluded) => {
    const normalizedExcluded = normalizePhone(excluded);
    return normalizedExcluded === normalized || normalizedExcluded.slice(-10) === lastTen;
  });
}

export function isPhoneExcluded(phone: string | undefined, excludedPhones: string[]): boolean {
  const normalized = normalizePhone(phone || '');
  if (!normalized) return false;
  return /^(\d)\1{9}$/.test(normalized.slice(-10)) || isPhoneInExclusionList(phone, excludedPhones);
}