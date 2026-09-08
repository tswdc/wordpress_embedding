// lib/searchService.js - Semantic and Hybrid search engine
const { db } = require('./db');
const { embeddingClient } = require('./embeddingClient');
const { logger } = require('./logger');

class SearchService {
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

        logger.info(`Executing semantic search for "${cleanQuery}" (limit: ${limit}, type: ${postType})`);

        try {
            // 1. Generate instruction-tuned query vector
            const queryVector = await embeddingClient.embedQuery(cleanQuery);
            const vecStr = `[${queryVector.join(',')}]`;

            // 2. Query PostgreSQL with hybrid pgvector cosine similarity + trigram title match
            let typeClause = '';
            const queryParams = [vecStr, cleanQuery, limit * 3]; // Overfetch candidates for post deduplication

            if (postType === 'post' || postType === 'page') {
                typeClause = `AND p.post_type = $4`;
                queryParams.push(postType);
            }

            const sql = `
                WITH ranked_chunks AS (
                    SELECT 
                        c.id AS chunk_id,
                        c.post_id,
                        c.chunk_index,
                        c.chunk_text,
                        p.wp_id,
                        p.post_type,
                        p.title,
                        p.url,
                        p.slug,
                        p.excerpt,
                        p.modified_gmt,
                        (1.0 - (c.embedding <=> $1::vector)) AS vector_sim,
                        similarity(p.title, $2) AS title_sim,
                        ROW_NUMBER() OVER (
                            PARTITION BY c.post_id 
                            ORDER BY (c.embedding <=> $1::vector) ASC
                        ) AS chunk_rank
                    FROM wp_post_chunks c
                    JOIN wp_posts p ON c.post_id = p.id
                    WHERE (1.0 - (c.embedding <=> $1::vector)) >= ${threshold}
                    ${typeClause}
                    ORDER BY (c.embedding <=> $1::vector) ASC
                    LIMIT $3
                )
                SELECT 
                    chunk_id,
                    post_id,
                    chunk_index,
                    chunk_text,
                    wp_id,
                    post_type,
                    title,
                    url,
                    slug,
                    excerpt,
                    modified_gmt,
                    vector_sim,
                    title_sim,
                    (0.75 * vector_sim + 0.25 * title_sim) AS score
                FROM ranked_chunks
                WHERE chunk_rank = 1
                ORDER BY score DESC, vector_sim DESC
                LIMIT ${limit};
            `;

            const res = await db.query(sql, queryParams);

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

            logger.info(`Search for "${cleanQuery}" returned ${results.length} results.`);
            return {
                success: true,
                query: cleanQuery,
                count: results.length,
                results
            };
        } catch (error) {
            logger.error(`Search error for query "${cleanQuery}": ${error.message}`, { stack: error.stack });
            throw error;
        }
    }
}

const searchService = new SearchService();
module.exports = { SearchService, searchService };
