// lib/config.js - Configuration loader
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

// Load environment variables from .env.local first, fallback to .env
const envLocalPath = path.resolve(__dirname, '../.env.local');
const envPath = path.resolve(__dirname, '../.env');

if (fs.existsSync(envLocalPath)) {
    dotenv.config({ path: envLocalPath });
} else if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
} else {
    dotenv.config();
}

function normalizeUrl(url) {
    if (!url) return '';
    return url.endsWith('/') ? url : `${url}/`;
}

class Config {
    constructor() {
        this.PORT = parseInt(process.env.PORT, 10) || 8003;
        this.HOST = process.env.HOST || '127.0.0.1';

        // WordPress API
        this.WORDPRESS_API_URL = (process.env.WORDPRESS_API_URL || 'https://pharmacy.wu.ac.th').replace(/\/+$/, '');
        // Default to 500 seconds (converted to milliseconds for fetch/abort)
        const rawWpTimeout = parseInt(process.env.WORDPRESS_TIMEOUT, 10);
        this.WORDPRESS_TIMEOUT_SEC = !isNaN(rawWpTimeout) && rawWpTimeout > 0 ? rawWpTimeout : 500;
        this.WORDPRESS_TIMEOUT_MS = this.WORDPRESS_TIMEOUT_SEC * 1000;

        // PostgreSQL
        this.PSQL_HOST = process.env.PSQL_HOST || '127.0.0.1';
        this.PSQL_PORT = parseInt(process.env.PSQL_PORT, 10) || 5432;
        this.PSQL_USER = process.env.PSQL_USER || 'chatbot';
        this.PSQL_PASS = process.env.PSQL_PASS || '';
        this.PSQL_DB = process.env.PSQL_DB || 'wp_embedding';
        this.API_KEY = (process.env.WP_SERVICE_API_KEY || process.env.INTERNAL_API_KEY || '').trim();

        // Embedding Microservice
        this.EMBEDDING_API_URL = normalizeUrl(process.env.EMBEDDING_API_URL || 'http://127.0.0.1:8001/');
        this.BATCH_EMBED = (process.env.BATCH_EMBED || 'embed').replace(/^\//, '');
        this.QUERY_EMBED = (process.env.QUERY_EMBED || 'embed-query').replace(/^\//, '');

        // Periodic Sync Scheduler
        this.SYNC_CRON = process.env.SYNC_CRON || '0 */6 * * *';
        this.SYNC_ON_STARTUP = process.env.SYNC_ON_STARTUP === 'true';

        // Logging
        this.LOG_LEVEL = process.env.LOG_LEVEL || 'info';
        this.LOG_DIR = path.resolve(__dirname, '../log');
        this.LOG_FILE = path.join(this.LOG_DIR, 'wp_service.log');
    }

    get batchEmbedUrl() {
        return `${this.EMBEDDING_API_URL}${this.BATCH_EMBED}`;
    }

    get queryEmbedUrl() {
        return `${this.EMBEDDING_API_URL}${this.QUERY_EMBED}`;
    }
}

const config = new Config();
module.exports = { Config, config };
