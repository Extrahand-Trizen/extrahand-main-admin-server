import { Router } from 'express';
import { verifyAuth } from '../middleware/auth';
import { AadhaarFollowUpController } from '../controllers/AadhaarFollowUpController';
import { AadhaarFollowUpWhatsAppController } from '../controllers/AadhaarFollowUpWhatsAppController';

const router = Router();

router.post('/whatsapp/webhook', AadhaarFollowUpWhatsAppController.dilogWebhook);

router.use(verifyAuth);

router.get('/', AadhaarFollowUpController.list);
router.get('/whatsapp/templates', AadhaarFollowUpWhatsAppController.listTemplates);
router.get('/whatsapp/templates/:templateId', AadhaarFollowUpWhatsAppController.getTemplate);
router.post('/whatsapp/campaigns', AadhaarFollowUpWhatsAppController.createCampaign);
router.get('/whatsapp/campaigns', AadhaarFollowUpWhatsAppController.listCampaigns);
router.get('/whatsapp/campaigns/:campaignId', AadhaarFollowUpWhatsAppController.getCampaign);
router.post('/whatsapp/bulk', AadhaarFollowUpWhatsAppController.sendBulk);
router.get('/:userId/whatsapp/recipient', AadhaarFollowUpWhatsAppController.getRecipient);
router.post('/:userId/whatsapp', AadhaarFollowUpWhatsAppController.send);
router.get('/:userId/whatsapp/history', AadhaarFollowUpWhatsAppController.history);

export default router;
