// scripts/sync.js - CLI runner for WordPress synchronization
const { syncService } = require('../lib/syncService');
const { db } = require('../lib/db');

async function main() {
    const force = process.argv.includes('--force');
    console.log(`Starting WordPress manual sync (force: ${force})...`);

    try {
        const result = await syncService.runSync({ force, syncType: 'cli' });
        console.log('Sync Result:', JSON.stringify(result, null, 2));
    } catch (err) {
        console.error('CLI sync encountered error:', err);
        process.exit(1);
    } finally {
        await db.close();
    }
}

main();
