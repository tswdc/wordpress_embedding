// server.js - WordPress Semantic Search Microservice
const express = require('express');
const { config } = require('./lib/config');
const { logger } = require('./lib/logger');
const { db } = require('./lib/db');
const { embeddingClient } = require('./lib/embeddingClient');
const { searchService } = require('./lib/searchService');
const { syncService } = require('./lib/syncService');
const { scheduler } = require('./lib/scheduler');

const crypto = require('crypto');
const app = express();
app.use(express.json());

// Request logging and correlation ID middleware
app.use((req, res, next) => {
    const correlationId = req.headers['x-correlation-id'] || req.headers['x-request-id'] || crypto.randomUUID();
    req.correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);

    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        if (req.path !== '/health') {
            logger.info(`[${correlationId}] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${duration}ms)`);
        }
    });
    next();
});

// Health check endpoint
app.get('/health', async (req, res) => {
    let dbStatus = 'ok';
    let embStatus = 'ok';

    try {
        await db.query('SELECT 1;');
    } catch (e) {
        dbStatus = `unhealthy: ${e.message}`;
    }

    const embHealth = await embeddingClient.checkHealth();
    if (!embHealth.ok) {
        embStatus = `unhealthy: ${embHealth.error}`;
    }

    const isHealthy = dbStatus === 'ok' && embStatus === 'ok';
    res.status(isHealthy ? 200 : 503).json({
        status: isHealthy ? 'ok' : 'degraded',
        service: 'wordpress-embedding-service',
        timestamp: new Date().toISOString(),
        dependencies: {
            database: dbStatus,
            embedding_service: embStatus
        }
    });
});

// Status and statistics endpoint
app.get('/api/status', async (req, res) => {
    try {
        const stats = await db.getStats();
        const syncStatus = syncService.getStatus();

        res.json({
            success: true,
            service: 'wordpress-embedding-service',
            wordpress_api_url: config.WORDPRESS_API_URL,
            cron_schedule: config.SYNC_CRON,
            stats,
            cache: {
                query_vector_cache: embeddingClient.getQueryCacheStats(),
                search_results_cache_size: searchService.searchCache.size
            },
            sync: syncStatus
        });
    } catch (err) {
        logger.error(`Error fetching status: ${err.message}`, { stack: err.stack });
        res.status(500).json({ success: false, error: err.message });
    }
});

// Semantic Search Endpoint (GET)
// Query params: q (required), limit, type, threshold
app.get('/api/search', async (req, res) => {
    const query = req.query.q || req.query.query;
    if (!query || !query.trim()) {
        return res.status(400).json({
            success: false,
            error: 'Missing required query parameter "q" or "query"'
        });
    }

    try {
        const results = await searchService.search(query, {
            limit: req.query.limit,
            type: req.query.type,
            threshold: req.query.threshold ? parseFloat(req.query.threshold) : undefined,
            correlationId: req.correlationId
        });

        res.json(results);
    } catch (err) {
        logger.error(`Search failed: ${err.message}`, { query, stack: err.stack });
        res.status(500).json({ success: false, error: err.message });
    }
});

// Semantic Search Endpoint (POST)
// Body: { query: string, limit?: number, type?: 'post'|'page'|'all', threshold?: number }
app.post('/api/search', async (req, res) => {
    const { query, limit, type, threshold } = req.body || {};
    if (!query || !query.trim()) {
        return res.status(400).json({
            success: false,
            error: 'Missing required field "query" in request body'
        });
    }

    try {
        const results = await searchService.search(query, {
            limit,
            type,
            threshold: typeof threshold === 'number' ? threshold : undefined,
            correlationId: req.correlationId
        });

        res.json(results);
    } catch (err) {
        logger.error(`POST search failed: ${err.message}`, { query, stack: err.stack });
        res.status(500).json({ success: false, error: err.message });
    }
});

// Trigger WordPress Content Sync
// Body/Query: { force?: boolean, async?: boolean }
app.post('/api/sync', async (req, res) => {
    const force = req.body?.force === true || req.query.force === 'true';
    const isAsync = req.body?.async !== false && req.query.async !== 'false';

    if (syncService.isSyncing) {
        return res.status(409).json({
            success: false,
            message: 'A synchronization is already currently in progress.',
            job: syncService.getStatus().currentJob
        });
    }

    if (isAsync) {
        // Run asynchronously in background
        syncService.runSync({ force, syncType: 'api' }).catch(err => {
            logger.error(`Background sync error: ${err.message}`);
        });

        return res.json({
            success: true,
            message: 'WordPress synchronization started in background.',
            statusEndpoint: '/api/sync/status'
        });
    } else {
        // Synchronous run (blocks until completion)
        try {
            const result = await syncService.runSync({ force, syncType: 'api' });
            return res.json(result);
        } catch (err) {
            return res.status(500).json({ success: false, error: err.message });
        }
    }
});

// Check Sync Status
app.get('/api/sync/status', (req, res) => {
    res.json({
        success: true,
        ...syncService.getStatus()
    });
});

// Initialize database schema and start server
async function startServer() {
    try {
        // 1. Verify / initialize DB schema
        await db.initSchema();

        // 2. Start HTTP server
        const port = config.PORT;
        app.listen(port, config.HOST, () => {
            logger.info(`=======================================================`);
            logger.info(`WordPress Semantic Search Service running on ${config.HOST}:${port}`);
            logger.info(`WordPress Target: ${config.WORDPRESS_API_URL}`);
            logger.info(`Embedding Microservice: ${config.EMBEDDING_API_URL}`);
            logger.info(`PostgreSQL DB: ${config.PSQL_DB} (user: ${config.PSQL_USER})`);
            logger.info(`Periodic Sync Cron: "${config.SYNC_CRON}"`);
            logger.info(`Log Directory: ${config.LOG_DIR}`);
            logger.info(`=======================================================`);

            // 3. Start background periodic scheduler
            scheduler.start();

            // 4. Pre-warm embedding service and search pipeline in background
            logger.info('Pre-warming embedding service and search pipeline...');
            searchService.search('admission', { limit: 1 }).then((warmRes) => {
                logger.info(`Warmup completed in ${warmRes.took_ms}ms.`);
            }).catch(warmErr => {
                logger.warn(`Warmup search notice: ${warmErr.message}`);
            });
        });
    } catch (err) {
        logger.error(`Failed to start WordPress Semantic Search Service: ${err.message}`, { stack: err.stack });
        process.exit(1);
    }
}

startServer();
