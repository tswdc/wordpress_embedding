// lib/searchService.js - Semantic and Hybrid search engine
const { db } = require('./db');
const { embeddingClient } = require('./embeddingClient');
const { logger } = require('./logger');
const { LRUCache } = require('./lruCache');

class SearchService {
    constructor() {
        // Search response cache (up to 500 queries, 10 min TTL)
        this.searchCache = new LRUCache({ max: 500, ttlMs: 10 * 60 * 1000 });
    }

    /**
     * Invalidate the search results cache (e.g. after sync)
     */
    clearCache() {
        const count = this.searchCache.size;
        this.searchCache.clear();
        logger.info(`Cleared search service results cache (${count} entries evicted).`);
    }

    /**
     * Performs semantic and hybrid search for a query string
     * @param {string} searchTerm - Search text
     * @param {object} options - { limit: 5, type: 'all', threshold: 0.25 }
     */
    async search(searchTerm, options = {}) {
        const cleanQuery = (searchTerm || '').trim();
        if (!cleanQuery) {
            return { success: true, query: '', count: 0, results: [] };
        }

        const limit = Math.min(Math.max(parseInt(options.limit, 10) || 5, 1), 50);
        const postType = (options.type || 'all').toLowerCase();
        const threshold = typeof options.threshold === 'number' ? options.threshold : 0.25;

        // Check full search results cache
        const cacheKey = `${postType}:${limit}:${threshold}:${cleanQuery.toLowerCase()}`;
        const cachedResult = this.searchCache.get(cacheKey);
        if (cachedResult) {
            return {
                ...cachedResult,
                cached: true,
                took_ms: 0.5
            };
        }

        const startTime = performance.now();
        logger.info(`Executing semantic search for "${cleanQuery}" (limit: ${limit}, type: ${postType})`);

        try {
            // 1. Generate instruction-tuned query vector (in-memory LRU cached)
            const tEmbedStart = performance.now();
            const queryVector = await embeddingClient.embedQuery(cleanQuery, undefined, {
                correlationId: options.correlationId
            });
            const embedTimeMs = parseFloat((performance.now() - tEmbedStart).toFixed(2));
            const vecStr = `[${queryVector.join(',')}]`;

            // 2. Query PostgreSQL with fast two-stage candidate CTE
            // Candidate pool: overfetch candidates for diverse post representation
            const candidateLimit = Math.max(limit * 6, 30);
            let typeClause = '';
            const queryParams = [vecStr, cleanQuery, threshold];

            if (postType === 'post' || postType === 'page') {
                typeClause = `AND p.post_type = $4`;
                queryParams.push(postType);
            }

            const sql = `
                WITH top_chunks AS (
                    SELECT 
                        c.id AS chunk_id,
                        c.post_id,
                        c.chunk_index,
                        c.chunk_text,
                        (1.0 - (c.embedding <=> $1::vector)) AS vector_sim
                    FROM wp_post_chunks c
                    ORDER BY c.embedding <=> $1::vector ASC
                    LIMIT ${candidateLimit}
                ),
                ranked AS (
                    SELECT 
                        tc.chunk_id,
                        tc.post_id,
                        tc.chunk_index,
                        tc.chunk_text,
                        tc.vector_sim,
                        p.wp_id,
                        p.post_type,
                        p.title,
                        p.url,
                        p.slug,
                        p.excerpt,
                        p.modified_gmt,
                        similarity(p.title, $2) AS title_sim,
                        (0.75 * tc.vector_sim + 0.25 * similarity(p.title, $2)) AS score,
                        ROW_NUMBER() OVER (
                            PARTITION BY tc.post_id 
                            ORDER BY tc.vector_sim DESC
                        ) AS post_rank
                    FROM top_chunks tc
                    JOIN wp_posts p ON tc.post_id = p.id
                    WHERE tc.vector_sim >= $3
                    ${typeClause}
                )
                SELECT *
                FROM ranked
                WHERE post_rank = 1
                ORDER BY score DESC, vector_sim DESC
                LIMIT ${limit};
            `;

            const tDbStart = performance.now();
            const client = await db.getClient();
            let res;
            try {
                await client.query('BEGIN;');
                await client.query('SET LOCAL enable_seqscan = off;');
                res = await client.query(sql, queryParams);
                await client.query('COMMIT;');
            } catch (dbErr) {
                await client.query('ROLLBACK;').catch(() => {});
                throw dbErr;
            } finally {
                client.release();
            }

            const dbTimeMs = parseFloat((performance.now() - tDbStart).toFixed(2));
            const totalTimeMs = parseFloat((performance.now() - startTime).toFixed(2));

            const results = res.rows.map(row => {
                const cleanSnippet = row.chunk_text ? row.chunk_text.replace(/\s+/g, ' ').trim() : '';
                return {
                    wp_id: row.wp_id,
                    type: row.post_type,
                    title: row.title,
                    url: row.url,
                    slug: row.slug,
                    similarity: parseFloat(row.vector_sim.toFixed(4)),
                    score: parseFloat(row.score.toFixed(4)),
                    matched_passage: cleanSnippet.length > 350 ? cleanSnippet.slice(0, 350) + '...' : cleanSnippet,
                    excerpt: row.excerpt || '',
                    modified: row.modified_gmt
                };
            });

            logger.info(`Search for "${cleanQuery}" returned ${results.length} results in ${totalTimeMs}ms (embed: ${embedTimeMs}ms, db: ${dbTimeMs}ms).`);

            const responsePayload = {
                success: true,
                query: cleanQuery,
                count: results.length,
                took_ms: totalTimeMs,
                timings: {
                    embed_ms: embedTimeMs,
                    db_ms: dbTimeMs
                },
                results
            };

            // Cache response
            this.searchCache.set(cacheKey, responsePayload);

            return responsePayload;
        } catch (error) {
            logger.error(`Search error for query "${cleanQuery}": ${error.message}`, { stack: error.stack });
            throw error;
        }
    }
}

const searchService = new SearchService();
module.exports = { SearchService, searchService };
