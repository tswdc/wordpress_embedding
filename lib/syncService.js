// lib/syncService.js - Synchronization and Ingestion coordinator
const { db } = require('./db');
const { wordpressClient, parseGmtMs } = require('./wordpressClient');
const { textChunker } = require('./textChunker');
const { embeddingClient } = require('./embeddingClient');
const { logger } = require('./logger');

class SyncService {
    constructor() {
        this.isSyncing = false;
        this.currentJob = null;
    }

    getStatus() {
        return {
            isSyncing: this.isSyncing,
            currentJob: this.currentJob
        };
    }

    /**
     * Runs sync operation (reconciles new, modified, and deleted/unpublished items; force=true re-embeds all)
     * @param {object} options - { force: boolean, syncType: string }
     */
    async runSync(options = {}) {
        const { force = false, syncType = 'manual' } = options;

        if (this.isSyncing) {
            logger.warn('Sync request rejected: another synchronization is currently running.');
            return {
                success: false,
                message: 'A synchronization is already in progress',
                job: this.currentJob
            };
        }

        this.isSyncing = true;
        const startedAt = new Date();
        let syncMetaId = null;
        let lockClient = null;
        let lockAcquired = false;

        this.currentJob = {
            syncType,
            startedAt,
            status: 'running',
            progress: 'Starting synchronization...'
        };

        try {
            lockClient = await db.getClient();
            const lockRes = await lockClient.query(
                `SELECT pg_try_advisory_lock(hashtext('wp_embedding_sync')) AS acquired;`
            );
            lockAcquired = Boolean(lockRes.rows[0]?.acquired);
            if (!lockAcquired) {
                logger.warn('Sync request rejected: another synchronization process holds the advisory lock.');
                const msg = 'Another synchronization process holds the advisory lock';
                this.currentJob = { status: 'skipped', message: msg, completedAt: new Date() };
                return { success: false, message: msg };
            }

            // Ensure tables and extensions exist
            await db.initSchema();

            // Record initial sync entry in db
            const metaRes = await db.query(`
                INSERT INTO wp_sync_meta (sync_type, status, message, started_at)
                VALUES ($1, 'running', 'Sync started', CURRENT_TIMESTAMP)
                RETURNING id;
            `, [syncType]);
            syncMetaId = metaRes.rows[0]?.id;

            logger.info(`=== Starting WordPress Sync [Type: ${syncType}, Force: ${force}] ===`);

            // Fetch existing rows to detect additions, modifications, and deletions
            const existingRes = await db.query(`
                SELECT id, wp_id, post_type, title, url, content_hash, modified_gmt FROM wp_posts;
            `);
            const existingMap = new Map();
            for (const row of existingRes.rows) {
                existingMap.set(row.wp_id, row);
            }

            logger.info(`Found ${existingMap.size} existing posts/pages currently in database.`);

            this.currentJob.progress = 'Scanning WordPress posts and pages manifests...';
            const [postsManifest, pagesManifest] = await Promise.all([
                wordpressClient.fetchManifest('posts', {
                    onProgress: (p) => {
                        this.currentJob.progress = `Scanning ${p.endpoint} manifest (page ${p.currentPage}/${p.totalPages}, ${p.totalFound} found)...`;
                    }
                }),
                wordpressClient.fetchManifest('pages', {
                    onProgress: (p) => {
                        this.currentJob.progress = `Scanning ${p.endpoint} manifest (page ${p.currentPage}/${p.totalPages}, ${p.totalFound} found)...`;
                    }
                })
            ]);

            const allLiveIds = new Set([
                ...postsManifest.items.keys(),
                ...pagesManifest.items.keys()
            ]);

            const staleWpIds = [];
            const toFetchByEndpoint = { posts: [], pages: [] };

            for (const manifest of [postsManifest, pagesManifest]) {
                // Safety guard: only prune stale DB rows if the full manifest for this type succeeded and is non-empty
                if (manifest.complete && manifest.items.size > 0) {
                    for (const [wpId, row] of existingMap.entries()) {
                        if (row.post_type === manifest.postType && !manifest.items.has(wpId) && !allLiveIds.has(wpId)) {
                            staleWpIds.push(wpId);
                        }
                    }
                } else {
                    logger.warn(`Skipping stale pruning for ${manifest.endpoint}: complete=${manifest.complete}, liveCount=${manifest.items.size}`);
                }

                for (const [wpId, liveModGmt] of manifest.items.entries()) {
                    const existing = existingMap.get(wpId);
                    const liveMs = parseGmtMs(liveModGmt);
                    const existingMs = existing ? parseGmtMs(existing.modified_gmt) : null;
                    if (
                        force ||
                        !existing ||
                        existing.post_type !== manifest.postType ||
                        liveMs !== existingMs
                    ) {
                        toFetchByEndpoint[manifest.endpoint].push(wpId);
                    }
                }
            }

            logger.info(
                `Manifest diff: ${toFetchByEndpoint.posts.length} posts to fetch, ${toFetchByEndpoint.pages.length} pages to fetch, ${staleWpIds.length} stale/deleted rows to prune.`
            );

            this.currentJob.progress = `Fetching ${toFetchByEndpoint.posts.length} posts and ${toFetchByEndpoint.pages.length} pages from WordPress...`;
            const [fetchedPosts, fetchedPages] = await Promise.all([
                wordpressClient.fetchByIds('posts', toFetchByEndpoint.posts, {
                    onProgress: (p) => {
                        this.currentJob.progress = `Fetching ${p.endpoint} (${p.fetchedCount}/${p.totalRequested})...`;
                    }
                }),
                wordpressClient.fetchByIds('pages', toFetchByEndpoint.pages, {
                    onProgress: (p) => {
                        this.currentJob.progress = `Fetching ${p.endpoint} (${p.fetchedCount}/${p.totalRequested})...`;
                    }
                })
            ]);

            const items = [...fetchedPosts, ...fetchedPages];
            logger.info(`Fetched ${items.length} new or modified items from WordPress to process.`);

            let newCount = 0;
            let updatedCount = 0;
            let skippedCount = 0;
            let totalChunksCreated = 0;
            let failedCount = 0;

            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                try {
                    const title = String(item.title || '');
                    const content = String(item.content || '');
                    this.currentJob.progress = `Processing item ${i + 1}/${items.length}: "${title.slice(0, 50)}"`;

                    const hash = textChunker.computeHash(title, content);
                    const existing = existingMap.get(item.wp_id);

                    // Check if content is unchanged; sync metadata timestamp/URL to prevent future re-fetches
                    if (!force && existing && existing.content_hash === hash) {
                        await db.query(`
                            UPDATE wp_posts
                            SET post_type = $1,
                                url = $2,
                                slug = $3,
                                excerpt = $4,
                                modified_gmt = $5,
                                updated_at = CURRENT_TIMESTAMP
                            WHERE wp_id = $6;
                        `, [
                            item.post_type,
                            item.url,
                            item.slug,
                            item.excerpt,
                            item.modified_gmt,
                            item.wp_id
                        ]);
                        skippedCount++;
                        continue;
                    }

                    // Chunk the document
                    const chunks = textChunker.chunkText(title, content, item.url);
                    if (chunks.length === 0) {
                        logger.warn(`Post ${item.wp_id} ("${title}") resulted in 0 text chunks. Skipping embedding.`);
                        skippedCount++;
                        continue;
                    }

                    // Generate embeddings for each chunk's passage
                    const passageTexts = chunks.map(c => c.passage);
                    logger.info(`Embedding ${chunks.length} chunks for ${item.post_type} ${item.wp_id}: "${title.slice(0, 60)}"`);
                    const embeddings = await embeddingClient.batchEmbed(passageTexts);

                    if (embeddings.length !== chunks.length) {
                        throw new Error(`Embedding count mismatch: expected ${chunks.length}, received ${embeddings.length}`);
                    }

                    // Upsert post into database
                    const client = await db.getClient();
                    try {
                        await client.query('BEGIN');

                        const upsertRes = await client.query(`
                            INSERT INTO wp_posts (
                                wp_id, post_type, title, url, slug, content, excerpt, content_hash, modified_gmt
                            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                            ON CONFLICT (wp_id) DO UPDATE
                            SET post_type = EXCLUDED.post_type,
                                title = EXCLUDED.title,
                                url = EXCLUDED.url,
                                slug = EXCLUDED.slug,
                                content = EXCLUDED.content,
                                excerpt = EXCLUDED.excerpt,
                                content_hash = EXCLUDED.content_hash,
                                modified_gmt = EXCLUDED.modified_gmt,
                                updated_at = CURRENT_TIMESTAMP
                            RETURNING id;
                        `, [
                            item.wp_id,
                            item.post_type,
                            title,
                            item.url,
                            item.slug,
                            content,
                            item.excerpt,
                            hash,
                            item.modified_gmt
                        ]);
                        const internalPostId = upsertRes.rows[0].id;

                        await client.query('DELETE FROM wp_post_chunks WHERE post_id = $1;', [internalPostId]);

                        if (existing) {
                            updatedCount++;
                        } else {
                            newCount++;
                        }

                        // Insert chunks and vector embeddings
                        for (let c = 0; c < chunks.length; c++) {
                            const chunk = chunks[c];
                            const emb = embeddings[c];
                            const vecStr = `[${emb.join(',')}]`;

                            await client.query(`
                                INSERT INTO wp_post_chunks (post_id, chunk_index, chunk_text, embedding)
                                VALUES ($1, $2, $3, $4::vector);
                            `, [internalPostId, chunk.index, chunk.text, vecStr]);
                        }

                        await client.query('COMMIT');
                        totalChunksCreated += chunks.length;
                    } catch (txErr) {
                        await client.query('ROLLBACK');
                        logger.error(`Transaction failed for post ${item.wp_id}: ${txErr.message}`, { stack: txErr.stack });
                        throw txErr;
                    } finally {
                        client.release();
                    }
                } catch (itemErr) {
                    failedCount++;
                    logger.error(`Error processing item ${item?.wp_id}: ${itemErr.message}`, { stack: itemErr.stack });
                    continue;
                }
            }

            // Prune stale / deleted / unpublished rows (ON DELETE CASCADE removes wp_post_chunks)
            let deletedCount = 0;
            if (staleWpIds.length > 0) {
                this.currentJob.progress = `Pruning ${staleWpIds.length} deleted/stale WordPress entries...`;
                const delRes = await db.query(
                    `DELETE FROM wp_posts WHERE wp_id = ANY($1::int[]) RETURNING wp_id, post_type, title, url;`,
                    [staleWpIds]
                );
                deletedCount = delRes.rowCount || 0;
                for (const deleted of delRes.rows) {
                    logger.info(`Pruned stale/deleted WordPress ${deleted.post_type} [wp_id=${deleted.wp_id}] "${deleted.title}" (${deleted.url})`);
                }
            }

            const elapsedSec = ((Date.now() - startedAt.getTime()) / 1000).toFixed(2);
            const summaryMessage = `Sync completed in ${elapsedSec}s. Fetched: ${items.length}, New: ${newCount}, Updated: ${updatedCount}, Deleted: ${deletedCount}, Skipped: ${skippedCount}, Failed: ${failedCount}, Chunks: ${totalChunksCreated}`;
            logger.info(`=== ${summaryMessage} ===`);

            // Invalidate caches and refresh statistics if data changed
            if (newCount > 0 || updatedCount > 0 || deletedCount > 0) {
                embeddingClient.clearQueryCache();
                try {
                    const { searchService } = require('./searchService');
                    searchService.clearCache();
                } catch (e) {}

                await db.query('ANALYZE wp_posts; ANALYZE wp_post_chunks;').catch(() => {});
            }

            let metaStatus = 'completed';
            if (failedCount > 0) {
                metaStatus = (newCount + updatedCount) > 0 ? 'partial' : 'failed';
            }

            if (syncMetaId) {
                await db.query(`
                    UPDATE wp_sync_meta
                    SET status = $1,
                        total_fetched = $2,
                        total_embedded = $3,
                        total_chunks = $4,
                        message = $5,
                        completed_at = CURRENT_TIMESTAMP
                    WHERE id = $6;
                `, [metaStatus, items.length, newCount + updatedCount, totalChunksCreated, summaryMessage, syncMetaId]);
            }

            const result = {
                success: metaStatus !== 'failed',
                status: metaStatus,
                message: summaryMessage,
                stats: {
                    total_fetched: items.length,
                    new_posts: newCount,
                    updated_posts: updatedCount,
                    deleted_posts: deletedCount,
                    skipped_posts: skippedCount,
                    failed_posts: failedCount,
                    total_chunks: totalChunksCreated,
                    elapsed_seconds: parseFloat(elapsedSec)
                }
            };

            this.currentJob = { ...result, completedAt: new Date() };
            return result;
        } catch (error) {
            logger.error(`Sync failed: ${error.message}`, { stack: error.stack });

            if (syncMetaId) {
                await db.query(`
                    UPDATE wp_sync_meta
                    SET status = 'failed',
                        message = $1,
                        completed_at = CURRENT_TIMESTAMP
                    WHERE id = $2;
                `, [error.message, syncMetaId]).catch(() => {});
            }

            this.currentJob = {
                status: 'failed',
                error: error.message,
                completedAt: new Date()
            };

            return {
                success: false,
                error: error.message
            };
        } finally {
            if (lockClient) {
                if (lockAcquired) {
                    await lockClient.query(`SELECT pg_advisory_unlock(hashtext('wp_embedding_sync'));`).catch(() => {});
                }
                lockClient.release();
            }
            this.isSyncing = false;
        }
    }
}

const syncService = new SyncService();
module.exports = { SyncService, syncService };
