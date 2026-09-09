// lib/lruCache.js - In-memory Least Recently Used (LRU) Cache with TTL
class LRUCache {
    /**
     * @param {object} options
     * @param {number} [options.max=1000] - Maximum number of entries
     * @param {number} [options.ttlMs=86400000] - Time to live in ms (default: 24h)
     */
    constructor(options = {}) {
        this.max = typeof options.max === 'number' && options.max > 0 ? options.max : 1000;
        this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : 24 * 60 * 60 * 1000;
        this.cache = new Map();
    }

    /**
     * Retrieve an item from cache
     * @param {string} key
     * @returns {any|null}
     */
    get(key) {
        const item = this.cache.get(key);
        if (!item) return null;

        if (Date.now() > item.expiresAt) {
            this.cache.delete(key);
            return null;
        }

        // Move to most recently used
        this.cache.delete(key);
        this.cache.set(key, item);
        return item.value;
    }

    /**
     * Store an item in cache
     * @param {string} key
     * @param {any} value
     * @param {number} [customTtlMs]
     */
    set(key, value, customTtlMs) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        } else if (this.cache.size >= this.max) {
            // Evict oldest entry (first key in Map iterator)
            const oldestKey = this.cache.keys().next().value;
            this.cache.delete(oldestKey);
        }

        const ttl = typeof customTtlMs === 'number' && customTtlMs > 0 ? customTtlMs : this.ttlMs;
        this.cache.set(key, {
            value,
            expiresAt: Date.now() + ttl
        });
    }

    /**
     * Check if a valid key exists
     * @param {string} key
     * @returns {boolean}
     */
    has(key) {
        return this.get(key) !== null;
    }

    /**
     * Delete an item from cache
     * @param {string} key
     */
    delete(key) {
        return this.cache.delete(key);
    }

    /**
     * Clear all cached items
     */
    clear() {
        this.cache.clear();
    }

    /**
     * Current count of active items in cache
     */
    get size() {
        return this.cache.size;
    }
}

module.exports = { LRUCache };
