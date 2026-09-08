// lib/scheduler.js - Background cron scheduler for periodic synchronization
const cron = require('node-cron');
const { config } = require('./config');
const { syncService } = require('./syncService');
const { logger } = require('./logger');

class PeriodicScheduler {
    constructor() {
        this.task = null;
        this.cronExpression = config.SYNC_CRON;
    }

    start() {
        if (!cron.validate(this.cronExpression)) {
            logger.error(`Invalid cron expression for SYNC_CRON: "${this.cronExpression}". Scheduler disabled.`);
            return;
        }

        logger.info(`Starting periodic WordPress sync scheduler with cron: "${this.cronExpression}"`);

        this.task = cron.schedule(this.cronExpression, async () => {
            logger.info('Periodic scheduler triggered WordPress synchronization...');
            try {
                const result = await syncService.runSync({ syncType: 'scheduled', force: false });
                logger.info('Periodic sync finished:', result);
            } catch (err) {
                logger.error(`Periodic sync encounter an error: ${err.message}`, { stack: err.stack });
            }
        });

        // Run on startup if configured
        if (config.SYNC_ON_STARTUP) {
            logger.info('SYNC_ON_STARTUP is true: initiating startup synchronization in 5 seconds...');
            setTimeout(async () => {
                try {
                    await syncService.runSync({ syncType: 'startup', force: false });
                } catch (e) {
                    logger.error(`Startup sync failed: ${e.message}`);
                }
            }, 5000);
        }
    }

    stop() {
        if (this.task) {
            this.task.stop();
            logger.info('Periodic WordPress sync scheduler stopped.');
        }
    }
}

const scheduler = new PeriodicScheduler();
module.exports = { PeriodicScheduler, scheduler };
