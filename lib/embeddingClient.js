// lib/embeddingClient.js - Client for the existing embedding microservice
const { config } = require('./config');
const { logger } = require('./logger');
const { LRUCache } = require('./lruCache');

class EmbeddingClient {
    constructor() {
        this.batchUrl = config.batchEmbedUrl;
        this.queryUrl = config.queryEmbedUrl;
        this.timeoutMs = 30000; // 30 seconds
        this.microBatchSize = 8;
        // In-memory query vector cache (up to 1,000 unique queries for 24h)
        this.queryCache = new LRUCache({ max: 1000, ttlMs: 24 * 60 * 60 * 1000 });
    }

    /**
     * Clear the in-memory query vector cache
     */
    clearQueryCache() {
        const count = this.queryCache.size;
        this.queryCache.clear();
        logger.info(`Cleared embedding query cache (${count} entries evicted).`);
    }

    /**
     * Get statistics on query cache usage
     */
    getQueryCacheStats() {
        return {
            size: this.queryCache.size,
            max: this.queryCache.max,
            ttlMs: this.queryCache.ttlMs
        };
    }

    /**
     * Check if the embedding microservice is up and running
     */
    async checkHealth() {
        const healthUrl = `${config.EMBEDDING_API_URL}health`;
        try {
            const res = await fetch(healthUrl, {
                signal: AbortSignal.timeout(5000)
            });
            if (!res.ok) {
                return { ok: false, status: res.status, error: `HTTP ${res.status}` };
            }
            const data = await res.json();
            return { ok: true, data };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    /**
     * Embeds an array of texts in micro-batches
     * @param {string[]} texts
     * @returns {Promise<number[][]>} Array of 1024-dimension float vectors
     */
    async batchEmbed(texts) {
        if (!texts || !Array.isArray(texts) || texts.length === 0) {
            return [];
        }

        const allEmbeddings = [];

        // Chunk into micro-batches
        for (let i = 0; i < texts.length; i += this.microBatchSize) {
            const batch = texts.slice(i, i + this.microBatchSize);
            const embeddings = await this._callBatchEmbed(batch);
            allEmbeddings.push(...embeddings);
        }

        return allEmbeddings;
    }

    async _callBatchEmbed(texts, retries = 2) {
        for (let attempt = 1; attempt <= retries + 1; attempt++) {
            try {
                const res = await fetch(this.batchUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ texts }),
                    signal: AbortSignal.timeout(this.timeoutMs)
                });

                if (!res.ok) {
                    const errorText = await res.text();
                    throw new Error(`Embedding service returned ${res.status}: ${errorText}`);
                }

                const data = await res.json();
                if (!data || !Array.isArray(data.embeddings)) {
                    throw new Error('Invalid response structure from embedding service');
                }

                return data.embeddings;
            } catch (err) {
                if (attempt <= retries) {
                    logger.warn(`Retrying batch embed (attempt ${attempt}/${retries}): ${err.message}`);
                    await new Promise(r => setTimeout(r, 1000 * attempt));
                } else {
                    logger.error(`Batch embed failed after ${retries + 1} attempts: ${err.message}`);
                    throw err;
                }
            }
        }
    }

    /**
     * Embeds a search query with instruction tuning (cached in memory)
     * @param {string} query
     * @param {string} [instruction]
     * @returns {Promise<number[]>} 1024-dimension float vector
     */
    async embedQuery(query, instruction) {
        if (!query || typeof query !== 'string' || !query.trim()) {
            throw new Error('Query text must not be empty');
        }

        const cleanQuery = query.trim();
        const cacheKey = `${instruction || 'default'}:::${cleanQuery.toLowerCase()}`;
        const cached = this.queryCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        const payload = {
            query: cleanQuery
        };
        if (instruction) {
            payload.instruction = instruction;
        }

        try {
            const res = await fetch(this.queryUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(this.timeoutMs)
            });

            if (!res.ok) {
                const errorText = await res.text();
                throw new Error(`Query embedding returned ${res.status}: ${errorText}`);
            }

            const data = await res.json();
            if (!data || !Array.isArray(data.embedding)) {
                throw new Error('Invalid response structure from query embedding service');
            }

            // Save in cache for future searches
            this.queryCache.set(cacheKey, data.embedding);

            return data.embedding;
        } catch (err) {
            logger.error(`Query embed failed: ${err.message}`, { query });
            throw err;
        }
    }
}

const embeddingClient = new EmbeddingClient();
module.exports = { EmbeddingClient, embeddingClient };
