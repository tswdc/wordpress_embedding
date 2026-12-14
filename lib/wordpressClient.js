// lib/wordpressClient.js - WordPress REST API client
const { config } = require('./config');
const { logger } = require('./logger');

/**
 * Normalizes a WordPress GMT timestamp string (which omits trailing 'Z') or Date into UTC ISO-8601.
 * @param {string|Date|null|undefined} value
 * @returns {string|null}
 */
function normalizeModifiedGmt(value) {
    if (!value) return null;
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    const raw = String(value).trim();
    if (!raw) return null;
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    const isoCandidate = hasTz ? raw : `${raw.replace(' ', 'T')}Z`;
    const parsed = new Date(isoCandidate);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Parses a GMT timestamp into epoch milliseconds (UTC).
 * @param {string|Date|null|undefined} value
 * @returns {number|null}
 */
function parseGmtMs(value) {
    const normalized = normalizeModifiedGmt(value);
    if (!normalized) return null;
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
}

class WordPressClient {
    constructor() {
        this.baseUrl = config.WORDPRESS_API_URL;
        this.timeoutMs = config.WORDPRESS_TIMEOUT_MS;
        this.defaultHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Accept-Language': 'th-TH,th;q=0.9,en-US;q=0.8,en;q=0.7',
            'Cache-Control': 'no-cache'
        };
    }

    /**
     * Decodes basic HTML entities commonly found in WordPress titles
     */
    decodeEntities(text) {
        if (!text || typeof text !== 'string') return '';
        return text
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#039;/g, "'")
            .replace(/&#8211;/g, '-')
            .replace(/&#8212;/g, '—')
            .replace(/&#8216;/g, '‘')
            .replace(/&#8217;/g, '’')
            .replace(/&#8220;/g, '“')
            .replace(/&#8221;/g, '”')
            .replace(/&hellip;/g, '...')
            .trim();
    }

    /**
     * Normalize a WordPress post/page item from WP REST API into standard format
     */
    normalizeItem(item, type = 'post') {
        const rawTitle = typeof item.title?.rendered === 'string'
            ? item.title.rendered
            : (typeof item.title === 'string' ? item.title : '');
        const title = this.decodeEntities(rawTitle);

        const content = typeof item.content?.rendered === 'string'
            ? item.content.rendered
            : (typeof item.content === 'string' ? item.content : '');

        const excerpt = typeof item.excerpt?.rendered === 'string'
            ? item.excerpt.rendered
            : (typeof item.excerpt === 'string' ? item.excerpt : '');

        const url = typeof item.link === 'string' ? item.link : `${this.baseUrl}/?p=${item.id}`;
        const slug = typeof item.slug === 'string' ? item.slug : '';
        const rawModified = item.modified_gmt || item.modified || new Date().toISOString();
        const modifiedGmt = normalizeModifiedGmt(rawModified) || new Date().toISOString();

        return {
            wp_id: parseInt(item.id, 10),
            post_type: type,
            title: String(title || ''),
            url: String(url || ''),
            slug: String(slug || ''),
            content: String(content || ''),
            excerpt: String(excerpt || ''),
            modified_gmt: modifiedGmt
        };
    }

    /**
     * Shared JSON GET helper with retries on transient 429/5xx/timeout/reset errors.
     */
    async _fetchJsonWithRetry(url, label, retries = 2, { allowOutOfRange = false } = {}) {
        let attempt = 0;
        while (attempt <= retries) {
            try {
                attempt++;
                const res = await fetch(url, {
                    method: 'GET',
                    headers: this.defaultHeaders,
                    signal: AbortSignal.timeout(this.timeoutMs)
                });

                if (allowOutOfRange && (res.status === 400 || res.status === 404)) {
                    return { outOfRange: true, data: [], totalPages: 0, total: 0 };
                }

                if (!res.ok) {
                    const errText = await res.text().catch(() => '');
                    if (attempt <= retries && (res.status >= 500 || res.status === 429)) {
                        logger.warn(`WordPress API HTTP ${res.status} on ${label}. Retrying in 2s (attempt ${attempt}/${retries + 1})...`);
                        await new Promise(r => setTimeout(r, 2000));
                        continue;
                    }
                    throw new Error(`WordPress API returned HTTP ${res.status}: ${errText.slice(0, 300)}`);
                }

                const totalPages = parseInt(res.headers.get('x-wp-totalpages') || '1', 10);
                const total = parseInt(res.headers.get('x-wp-total') || '0', 10);
                const data = await res.json();

                return { outOfRange: false, data, totalPages, total };
            } catch (error) {
                if (attempt <= retries && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'ECONNRESET')) {
                    logger.warn(`WordPress API fetch timeout/reset on ${label}. Retrying in 2s (attempt ${attempt}/${retries + 1})...`);
                    await new Promise(r => setTimeout(r, 2000));
                    continue;
                }
                logger.error(`Error fetching WordPress ${label}: ${error.message}`, { url });
                throw error;
            }
        }
    }

    /**
     * Fetches a paginated endpoint from WordPress REST API
     * @param {string} endpoint - 'posts' or 'pages'
     * @param {object} options - { page: 1, perPage: 50, after: ISO_STRING }
     * @param {number} [retries=2] - Number of retries on transient 5xx/timeout errors
     */
    async fetchPage(endpoint, options = {}, retries = 2) {
        const { page = 1, perPage = 50, after = null } = options;
        let url = `${this.baseUrl}/wp-json/wp/v2/${endpoint}?per_page=${perPage}&page=${page}&status=publish`;

        if (after) {
            url += `&after=${encodeURIComponent(after)}`;
        }

        logger.info(`Fetching WordPress ${endpoint} (page ${page}, per_page ${perPage})...`, { url });

        const res = await this._fetchJsonWithRetry(url, `${endpoint} page ${page}`, retries, { allowOutOfRange: true });
        if (res.outOfRange || !Array.isArray(res.data)) {
            return { items: [], totalPages: res.totalPages || 0, total: res.total || 0 };
        }

        const itemType = endpoint === 'pages' ? 'page' : 'post';
        const normalizedItems = res.data.map(item => this.normalizeItem(item, itemType));

        return {
            items: normalizedItems,
            totalPages: res.totalPages,
            total: res.total
        };
    }

    /**
     * Fetches lightweight manifest (id, modified_gmt) for all published items of an endpoint.
     * Tracks completeness strictly so callers never prune against an incomplete fetch.
     * @param {string} endpoint - 'posts' or 'pages'
     * @param {object} [options] - { perPage: 100, retries: 2, onProgress }
     */
    async fetchManifest(endpoint, options = {}) {
        const postType = endpoint === 'pages' ? 'page' : 'post';
        const perPage = options.perPage || 100;
        const retries = options.retries ?? 2;
        const onProgress = options.onProgress || null;

        const items = new Map();
        let currentPage = 1;
        let totalPages = 1;
        let total = 0;
        let complete = true;

        while (currentPage <= totalPages) {
            const url = `${this.baseUrl}/wp-json/wp/v2/${endpoint}?per_page=${perPage}&page=${currentPage}&status=publish&_fields=id,modified_gmt`;
            try {
                const res = await this._fetchJsonWithRetry(url, `${endpoint} manifest page ${currentPage}`, retries, { allowOutOfRange: true });
                if (res.outOfRange) {
                    if (currentPage === 1) {
                        complete = false;
                    }
                    break;
                }
                if (!Array.isArray(res.data)) {
                    complete = false;
                    break;
                }

                totalPages = res.totalPages || 1;
                total = res.total || 0;

                for (const row of res.data) {
                    const wpId = parseInt(row.id, 10);
                    if (!Number.isNaN(wpId)) {
                        items.set(wpId, normalizeModifiedGmt(row.modified_gmt || row.modified));
                    }
                }

                if (typeof onProgress === 'function') {
                    onProgress({
                        endpoint,
                        currentPage,
                        totalPages,
                        totalFound: items.size
                    });
                }

                if (res.data.length === 0) {
                    break;
                }

                currentPage++;
            } catch (err) {
                logger.error(`Manifest fetch failed for ${endpoint} at page ${currentPage}: ${err.message}`);
                complete = false;
                break;
            }
        }

        logger.info(`Fetched ${endpoint} manifest: ${items.size} live items across ${totalPages} pages (complete=${complete}).`);
        return {
            endpoint,
            postType,
            complete,
            items,
            totalPages,
            total
        };
    }

    /**
     * Fetches full normalized items for specific WordPress IDs in batches.
     * @param {string} endpoint - 'posts' or 'pages'
     * @param {number[]} ids
     * @param {object} [options] - { batchSize: 25, retries: 2, onProgress }
     */
    async fetchByIds(endpoint, ids, options = {}) {
        const uniqueIds = Array.from(
            new Set((ids || []).map(id => parseInt(id, 10)).filter(id => !Number.isNaN(id)))
        );
        if (uniqueIds.length === 0) return [];

        const itemType = endpoint === 'pages' ? 'page' : 'post';
        const batchSize = options.batchSize || 25;
        const retries = options.retries ?? 2;
        const onProgress = options.onProgress || null;
        const results = [];

        for (let i = 0; i < uniqueIds.length; i += batchSize) {
            const batch = uniqueIds.slice(i, i + batchSize);
            const url = `${this.baseUrl}/wp-json/wp/v2/${endpoint}?include=${batch.join(',')}&per_page=${batch.length}&status=publish`;
            try {
                const res = await this._fetchJsonWithRetry(
                    url,
                    `${endpoint} include batch (${i + 1}-${i + batch.length}/${uniqueIds.length})`,
                    retries
                );
                if (Array.isArray(res.data)) {
                    for (const item of res.data) {
                        results.push(this.normalizeItem(item, itemType));
                    }
                }
                if (typeof onProgress === 'function') {
                    onProgress({
                        endpoint,
                        fetchedCount: results.length,
                        totalRequested: uniqueIds.length
                    });
                }
            } catch (err) {
                logger.error(`Batch ID fetch failed for ${endpoint} [${batch.join(',')}]: ${err.message}`);
            }
        }

        return results;
    }

    /**
     * Fetches items of a given type ('posts' or 'pages'), with optional filtering of existing database IDs
     * @param {string} endpoint - 'posts' or 'pages'
     * @param {object|string} [options] - Options object or ISO date string
     */
    async fetchAll(endpoint, options = {}) {
        let after = null;
        let existingIds = null;
        let onlyNew = false;
        let onProgress = null;

        if (typeof options === 'string') {
            after = options;
        } else if (options && typeof options === 'object') {
            after = options.after || null;
            existingIds = options.existingIds || null;
            onlyNew = options.onlyNew ?? (existingIds instanceof Set ? existingIds.size > 0 : Array.isArray(existingIds) ? existingIds.length > 0 : false);
            onProgress = options.onProgress || null;
        }

        const existingSet = existingIds instanceof Set
            ? existingIds
            : (Array.isArray(existingIds) ? new Set(existingIds) : null);

        let currentPage = 1;
        let totalPages = 1;
        const allItems = [];
        let skippedExistingCount = 0;
        const perPage = 50;

        while (currentPage <= totalPages) {
            try {
                const result = await this.fetchPage(endpoint, {
                    page: currentPage,
                    perPage,
                    after
                });

                if (!result.items || result.items.length === 0) {
                    break;
                }

                totalPages = result.totalPages || 1;

                if (onlyNew && existingSet) {
                    const newItems = [];
                    for (const item of result.items) {
                        if (existingSet.has(item.wp_id)) {
                            skippedExistingCount++;
                        } else {
                            newItems.push(item);
                        }
                    }
                    allItems.push(...newItems);
                    logger.info(`WordPress ${endpoint} page ${currentPage}/${totalPages}: ${newItems.length} new items (${result.items.length - newItems.length} already in DB)`);
                } else {
                    allItems.push(...result.items);
                }

                if (typeof onProgress === 'function') {
                    onProgress({
                        endpoint,
                        currentPage,
                        totalPages,
                        totalNewFound: allItems.length,
                        skippedExistingCount
                    });
                }

                currentPage++;
            } catch (err) {
                logger.error(`Failed during fetchAll on ${endpoint} at page ${currentPage}: ${err.message}`);
                break;
            }
        }

        logger.info(`Fetched ${allItems.length} new ${endpoint} from WordPress (skipped ${skippedExistingCount} already existing in DB).`);
        return allItems;
    }

    /**
     * Fetches published posts and pages from WordPress
     * @param {object|string} [options] - Options or optional modified_after timestamp
     */
    async fetchAllContent(options = {}) {
        let after = null;
        let existingIds = null;
        let onlyNew = false;
        let onProgress = null;

        if (typeof options === 'string') {
            after = options;
        } else if (options && typeof options === 'object') {
            after = options.after || null;
            existingIds = options.existingIds || null;
            onlyNew = options.onlyNew ?? Boolean(existingIds);
            onProgress = options.onProgress || null;
        }

        logger.info(`Starting fetch of WordPress content (posts & pages)${onlyNew ? ' [fetching only data not in DB]' : ''}${after ? ` modified after ${after}` : ''}...`);

        const [posts, pages] = await Promise.allSettled([
            this.fetchAll('posts', { after, existingIds, onlyNew, onProgress }),
            this.fetchAll('pages', { after, existingIds, onlyNew, onProgress })
        ]);

        const allItems = [];
        if (posts.status === 'fulfilled') {
            allItems.push(...posts.value);
        } else {
            logger.error(`Posts fetch failed: ${posts.reason?.message}`);
        }

        if (pages.status === 'fulfilled') {
            allItems.push(...pages.value);
        } else {
            logger.error(`Pages fetch failed: ${pages.reason?.message}`);
        }

        return allItems;
    }
}

const wordpressClient = new WordPressClient();
module.exports = { WordPressClient, wordpressClient, parseGmtMs, normalizeModifiedGmt };
