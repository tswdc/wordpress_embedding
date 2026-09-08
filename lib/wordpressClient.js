// lib/wordpressClient.js - WordPress REST API client
const { config } = require('./config');
const { logger } = require('./logger');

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
        const modifiedGmt = item.modified_gmt || item.modified || new Date().toISOString();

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
     * Fetches a paginated endpoint from WordPress REST API
     * @param {string} endpoint - 'posts' or 'pages'
     * @param {object} options - { page: 1, perPage: 50, after: ISO_STRING }
     */
    async fetchPage(endpoint, options = {}) {
        const { page = 1, perPage = 50, after = null } = options;
        let url = `${this.baseUrl}/wp-json/wp/v2/${endpoint}?per_page=${perPage}&page=${page}&status=publish`;

        if (after) {
            url += `&after=${encodeURIComponent(after)}`;
        }

        logger.info(`Fetching WordPress ${endpoint} (page ${page}, per_page ${perPage})...`, { url });

        try {
            const res = await fetch(url, {
                method: 'GET',
                headers: this.defaultHeaders,
                signal: AbortSignal.timeout(this.timeoutMs)
            });

            if (res.status === 400 || res.status === 404) {
                // Typically indicates page number exceeds total available pages
                return { items: [], totalPages: 0, total: 0 };
            }

            if (!res.ok) {
                const errText = await res.text().catch(() => '');
                throw new Error(`WordPress API returned HTTP ${res.status}: ${errText.slice(0, 300)}`);
            }

            const totalPages = parseInt(res.headers.get('x-wp-totalpages') || '1', 10);
            const total = parseInt(res.headers.get('x-wp-total') || '0', 10);
            const data = await res.json();

            if (!Array.isArray(data)) {
                return { items: [], totalPages, total };
            }

            const itemType = endpoint === 'pages' ? 'page' : 'post';
            const normalizedItems = data.map(item => this.normalizeItem(item, itemType));

            return {
                items: normalizedItems,
                totalPages,
                total
            };
        } catch (error) {
            logger.error(`Error fetching WordPress ${endpoint} page ${page}: ${error.message}`, { url });
            throw error;
        }
    }

    /**
     * Fetches all items of a given type ('posts' or 'pages')
     * @param {string} endpoint - 'posts' or 'pages'
     * @param {string} [after] - ISO date string to fetch only modified content
     */
    async fetchAll(endpoint, after = null) {
        let currentPage = 1;
        let totalPages = 1;
        const allItems = [];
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

                allItems.push(...result.items);
                totalPages = result.totalPages || 1;
                currentPage++;
            } catch (err) {
                logger.error(`Failed during fetchAll on ${endpoint} at page ${currentPage}: ${err.message}`);
                break;
            }
        }

        logger.info(`Fetched total ${allItems.length} ${endpoint} from WordPress.`);
        return allItems;
    }

    /**
     * Fetches all published posts and pages from WordPress
     * @param {string} [after] - Optional modified_after timestamp
     */
    async fetchAllContent(after = null) {
        logger.info(`Starting fetch of all WordPress content (posts and pages)${after ? ` modified after ${after}` : ''}...`);

        const [posts, pages] = await Promise.allSettled([
            this.fetchAll('posts', after),
            this.fetchAll('pages', after)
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
module.exports = { WordPressClient, wordpressClient };
