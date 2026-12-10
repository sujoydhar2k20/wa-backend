module.exports = function (agenda) {
  agenda.define('sync-templates', async (job) => {
    const { wabaId } = job.attrs.data;
    const whatsappService = require('../services/whatsapp.service');
    await whatsappService.syncTemplates(wabaId);
  });

  agenda.define('sync-all-wabas-templates', async () => {
    const { Waba } = require('../models');
    const whatsappService = require('../services/whatsapp.service');
    const wabas = await Waba.find({}).select('_id').lean();

    for (const waba of wabas) {
      await whatsappService.syncTemplates(waba._id).catch((error) => {
        require('../utils/logger').logger.error(`[template-sync] WABA ${waba._id}: ${error.message}`);
      });
    }
  });
};
