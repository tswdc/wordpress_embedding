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

        // Circuit Breaker state
        this.failureCount = 0;
        this.failureThreshold = 3;
        this.resetTimeoutMs = 20000;
        this.circuitState = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
        this.lastFailureTime = 0;
        this.halfOpenInFlight = false;
    }

    _canExecute() {
        if (this.circuitState === 'OPEN') {
            if (Date.now() - this.lastFailureTime >= this.resetTimeoutMs) {
                this.circuitState = 'HALF_OPEN';
                this.halfOpenInFlight = true;
                logger.info('WordPress embeddingClient circuit breaker entering HALF_OPEN state; allowing probe.');
                return true;
            }
            return false;
        }
        if (this.circuitState === 'HALF_OPEN') {
            if (this.halfOpenInFlight) {
                return false;
            }
            this.halfOpenInFlight = true;
            return true;
        }
        return true;
    }

    _recordSuccess() {
        if (this.circuitState !== 'CLOSED') {
            logger.info('WordPress embeddingClient recovered; circuit breaker reset to CLOSED.');
        }
        this.circuitState = 'CLOSED';
        this.failureCount = 0;
        this.halfOpenInFlight = false;
    }

    _recordFailure(err) {
        this.lastFailureTime = Date.now();
        this.failureCount++;
        this.halfOpenInFlight = false;
        if (this.circuitState === 'HALF_OPEN' || this.failureCount >= this.failureThreshold) {
            if (this.circuitState !== 'OPEN') {
                logger.warn(`WordPress embeddingClient circuit breaker tripped to OPEN after ${this.failureCount} failures (${err?.message || 'unknown'}). Fast-failing calls for ${this.resetTimeoutMs / 1000}s.`);
            }
            this.circuitState = 'OPEN';
        }
    }

    getCircuitStatus() {
        return {
            state: this.circuitState,
            failureCount: this.failureCount,
            lastFailureTime: this.lastFailureTime,
            isOpen: this.circuitState === 'OPEN' && (Date.now() - this.lastFailureTime < this.resetTimeoutMs)
        };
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
            ttlMs: this.queryCache.ttlMs,
            circuitBreaker: this.getCircuitStatus()
        };
    }

    /**
     * Check if the embedding microservice is up and running
     */
    async checkHealth() {
        if (!this._canExecute()) {
            return { ok: false, status: 503, error: 'Circuit breaker OPEN' };
        }
        const healthUrl = `${config.EMBEDDING_API_URL}health`;
        try {
            const res = await fetch(healthUrl, {
                signal: AbortSignal.timeout(5000)
            });
            if (!res.ok) {
                this._recordFailure(new Error(`HTTP ${res.status}`));
                return { ok: false, status: res.status, error: `HTTP ${res.status}` };
            }
            const data = await res.json();
            this._recordSuccess();
            return { ok: true, data };
        } catch (e) {
            this._recordFailure(e);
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

    async _callBatchEmbed(texts, retries = 2, options = {}) {
        if (!this._canExecute()) {
            throw new Error('Embedding microservice circuit breaker is OPEN');
        }

        const headers = { 'Content-Type': 'application/json' };
        if (process.env.EMBEDDING_SERVICE_API_KEY) {
            headers['X-API-Key'] = process.env.EMBEDDING_SERVICE_API_KEY;
        }
        if (options?.correlationId) {
            headers['X-Correlation-ID'] = options.correlationId;
        }

        for (let attempt = 1; attempt <= retries + 1; attempt++) {
            try {
                const res = await fetch(this.batchUrl, {
                    method: 'POST',
                    headers,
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

                this._recordSuccess();
                return data.embeddings;
            } catch (err) {
                if (attempt <= retries) {
                    logger.warn(`Retrying batch embed (attempt ${attempt}/${retries}): ${err.message}`);
                    await new Promise(r => setTimeout(r, 1000 * attempt));
                } else {
                    this._recordFailure(err);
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
     * @param {object} [options]
     * @returns {Promise<number[]>} 1024-dimension float vector
     */
    async embedQuery(query, instruction, options = {}) {
        let actualInstruction = instruction;
        let actualOptions = options;
        if (typeof instruction === 'object' && instruction !== null) {
            actualOptions = instruction;
            actualInstruction = actualOptions.instruction;
        }

        if (!query || typeof query !== 'string' || !query.trim()) {
            throw new Error('Query text must not be empty');
        }

        const cleanQuery = query.trim();
        const cacheKey = `${actualInstruction || 'default'}:::${cleanQuery.toLowerCase()}`;
        const cached = this.queryCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        if (!this._canExecute()) {
            throw new Error('Embedding microservice circuit breaker is OPEN');
        }

        const payload = {
            query: cleanQuery
        };
        if (actualInstruction) {
            payload.instruction = actualInstruction;
        }

        try {
            const headers = { 'Content-Type': 'application/json' };
            if (process.env.EMBEDDING_SERVICE_API_KEY) {
                headers['X-API-Key'] = process.env.EMBEDDING_SERVICE_API_KEY;
            }
            if (actualOptions?.correlationId) {
                headers['X-Correlation-ID'] = actualOptions.correlationId;
            }

            const res = await fetch(this.queryUrl, {
                method: 'POST',
                headers,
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

            this._recordSuccess();
            // Save in cache for future searches
            this.queryCache.set(cacheKey, data.embedding);

            return data.embedding;
        } catch (err) {
            this._recordFailure(err);
            logger.error(`Query embed failed: ${err.message}`, { query });
            throw err;
        }
    }
}

const embeddingClient = new EmbeddingClient();
module.exports = { EmbeddingClient, embeddingClient };
