// scripts/initDb.js - Database initialization script
const { db } = require('../lib/db');
const { logger } = require('../lib/logger');

async function main() {
    try {
        console.log('Verifying PostgreSQL database connection and schema...');
        await db.initSchema();
        const stats = await db.getStats();
        console.log('Database schema successfully initialized!');
        console.log('Current Stats:', JSON.stringify(stats, null, 2));
    } catch (err) {
        console.error('Error during database initialization:', err);
        process.exit(1);
    } finally {
        await db.close();
    }
}

main();
