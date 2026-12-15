// lib/db.js - PostgreSQL Database service with pgvector
const { Pool } = require('pg');
const { config } = require('./config');
const { logger } = require('./logger');

function quoteIdent(ident) {
    if (typeof ident !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
        throw new Error(`Invalid SQL identifier: ${String(ident)}`);
    }
    return `"${ident}"`;
}

class DatabaseService {
    constructor() {
        if (!config.PSQL_PASS) {
            throw new Error('PSQL_PASS environment variable is required');
        }
        this.pool = new Pool({
            host: config.PSQL_HOST,
            port: config.PSQL_PORT,
            user: config.PSQL_USER,
            password: config.PSQL_PASS,
            database: config.PSQL_DB,
            max: 10,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000,
            query_timeout: 15000,
        });

        this.pool.on('error', (err) => {
            logger.error(`Unexpected PostgreSQL client error: ${err.message}`, { stack: err.stack });
        });

        // Apply optimal session settings on every new pooled connection for fast HNSW index scan, RAM sort, and SSD prefetching
        this.pool.on('connect', (client) => {
            client.query("SET work_mem = '64MB'; SET random_page_cost = 1.1; SET effective_io_concurrency = 200; SET jit = off;").catch(() => {});
        });
    }

    async query(text, params) {
        return this.pool.query(text, params);
    }

    async getClient() {
        return this.pool.connect();
    }

    /**
     * Initializes the database schema, extensions, tables, and vector indexes.
     */
    async initSchema() {
        const client = await this.pool.connect();
        try {
            logger.info('Initializing PostgreSQL schema in ' + config.PSQL_DB + '...');

            // Extensions (vector and pg_trgm)
            try {
                await client.query('CREATE EXTENSION IF NOT EXISTS vector;');
                await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
                logger.info('PostgreSQL extensions (vector, pg_trgm) verified.');
            } catch (extErr) {
                logger.warn(`Notice on extensions creation (may need superuser if not pre-installed): ${extErr.message}`);
            }

            // Tables
            await client.query(`
                CREATE TABLE IF NOT EXISTS wp_posts (
                    id SERIAL PRIMARY KEY,
                    wp_id INTEGER UNIQUE NOT NULL,
                    post_type VARCHAR(32) NOT NULL DEFAULT 'post',
                    title TEXT NOT NULL,
                    url TEXT NOT NULL,
                    slug TEXT,
                    content TEXT,
                    excerpt TEXT,
                    content_hash VARCHAR(64),
                    modified_gmt TIMESTAMPTZ,
                    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE IF NOT EXISTS wp_post_chunks (
                    id SERIAL PRIMARY KEY,
                    post_id INTEGER NOT NULL REFERENCES wp_posts(id) ON DELETE CASCADE,
                    chunk_index INTEGER NOT NULL,
                    chunk_text TEXT NOT NULL,
                    embedding vector(1024) NOT NULL,
                    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE IF NOT EXISTS wp_sync_meta (
                    id SERIAL PRIMARY KEY,
                    sync_type VARCHAR(50) NOT NULL DEFAULT 'manual',
                    status VARCHAR(20) NOT NULL, -- 'running', 'completed', 'failed'
                    total_fetched INTEGER DEFAULT 0,
                    total_embedded INTEGER DEFAULT 0,
                    total_chunks INTEGER DEFAULT 0,
                    message TEXT,
                    started_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                    completed_at TIMESTAMPTZ
                );
            `);

            // Standard and B-Tree Indexes
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_wp_posts_wp_id ON wp_posts(wp_id);
                CREATE INDEX IF NOT EXISTS idx_wp_posts_type ON wp_posts(post_type);
                CREATE INDEX IF NOT EXISTS idx_wp_posts_modified ON wp_posts(modified_gmt);
                CREATE INDEX IF NOT EXISTS idx_wp_chunks_post_id ON wp_post_chunks(post_id);
            `);

            // Trigram indexes for high-speed lexical search
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_wp_posts_title_trgm ON wp_posts USING gin (title gin_trgm_ops);
                CREATE INDEX IF NOT EXISTS idx_wp_chunks_text_trgm ON wp_post_chunks USING gin (chunk_text gin_trgm_ops);
            `);

            // HNSW Vector Cosine Index
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_wp_chunks_embedding_hnsw
                ON wp_post_chunks USING hnsw (embedding vector_cosine_ops)
                WITH (m = 16, ef_construction = 64);
            `);

            // Apply optimized database & session settings for pgvector & SSD
            try {
                const safeUser = quoteIdent(config.PSQL_USER);
                const safeDb = quoteIdent(config.PSQL_DB);
                await client.query(`
                    ALTER ROLE ${safeUser} IN DATABASE ${safeDb} SET random_page_cost = 1.1;
                    ALTER ROLE ${safeUser} IN DATABASE ${safeDb} SET work_mem = '64MB';
                    ALTER ROLE ${safeUser} IN DATABASE ${safeDb} SET effective_io_concurrency = 200;
                    ALTER ROLE ${safeUser} IN DATABASE ${safeDb} SET jit = off;
                `);
                logger.info('Optimized database role settings (random_page_cost=1.1, work_mem=64MB, jit=off, effective_io_concurrency=200) verified.');
            } catch (roleErr) {
                logger.warn(`Notice setting role defaults: ${roleErr.message}`);
            }

            // Fresh table statistics for optimizer
            await client.query('ANALYZE wp_posts; ANALYZE wp_post_chunks;').catch(() => {});

            logger.info('Database tables and vector indexes successfully verified.');
            return true;
        } catch (error) {
            logger.error(`Error initializing database schema: ${error.message}`, { stack: error.stack });
            throw error;
        } finally {
            client.release();
        }
    }

    /**
     * Fetch status stats: total posts, total chunks, last sync info
     */
    async getStats() {
        const postsRes = await this.pool.query(`
            SELECT 
                COUNT(*) AS total_posts,
                COUNT(CASE WHEN post_type = 'post' THEN 1 END) AS posts_count,
                COUNT(CASE WHEN post_type = 'page' THEN 1 END) AS pages_count,
                MAX(modified_gmt) AS latest_post_modified
            FROM wp_posts;
        `);

        const chunksRes = await this.pool.query(`
            SELECT COUNT(*) AS total_chunks FROM wp_post_chunks;
        `);

        const syncRes = await this.pool.query(`
            SELECT * FROM wp_sync_meta ORDER BY started_at DESC LIMIT 1;
        `);

        return {
            total_posts: parseInt(postsRes.rows[0]?.total_posts || 0, 10),
            posts_count: parseInt(postsRes.rows[0]?.posts_count || 0, 10),
            pages_count: parseInt(postsRes.rows[0]?.pages_count || 0, 10),
            latest_post_modified: postsRes.rows[0]?.latest_post_modified || null,
            total_chunks: parseInt(chunksRes.rows[0]?.total_chunks || 0, 10),
            last_sync: syncRes.rows[0] || null
        };
    }

    async close() {
        await this.pool.end();
    }
}

const db = new DatabaseService();
module.exports = { DatabaseService, db };
