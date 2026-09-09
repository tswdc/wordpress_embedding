// lib/syncService.js - Synchronization and Ingestion coordinator
const { db } = require('./db');
const { wordpressClient } = require('./wordpressClient');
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
     * Runs sync operation (incremental by default, or forced)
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

        this.currentJob = {
            syncType,
            startedAt,
            status: 'running',
            progress: 'Starting synchronization...'
        };

        try {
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

            // Fetch existing post hashes to identify what has changed
            const existingRes = await db.query(`
                SELECT id, wp_id, content_hash, modified_gmt FROM wp_posts;
            `);
            const existingMap = new Map();
            const existingIds = new Set();
            for (const row of existingRes.rows) {
                existingMap.set(row.wp_id, row);
                existingIds.add(row.wp_id);
            }

            logger.info(`Found ${existingIds.size} existing posts/pages currently in database.`);

            this.currentJob.progress = 'Fetching posts and pages from WordPress...';
            // Fetch only data not appearing in database (unless force=true)
            const items = await wordpressClient.fetchAllContent({
                existingIds: force ? null : existingIds,
                onlyNew: !force,
                onProgress: (p) => {
                    this.currentJob.progress = `Fetching ${p.endpoint} (page ${p.currentPage}/${p.totalPages})... Found ${p.totalNewFound} new items`;
                }
            });
            logger.info(`Fetched ${items.length} new items from WordPress to process.`);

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

                    // Check if post is unchanged
                    if (!force && existing && existing.content_hash === hash) {
                        skippedCount++;
                        continue;
                    }

                    // Chunk the document
                    const chunks = textChunker.chunkText(title, content, item.url);
                    if (chunks.length === 0) {
                        logger.warn(`Post ${item.wp_id} ("${title}") resulted in 0 text chunks. Skipping embedding.`);
                        continue;
                    }

                    // Generate embeddings for each chunk's passage
                    const passageTexts = chunks.map(c => c.passage);
                    logger.info(`Embedding ${chunks.length} chunks for post ${item.wp_id}: "${title.slice(0, 60)}"`);
                    const embeddings = await embeddingClient.batchEmbed(passageTexts);

                    if (embeddings.length !== chunks.length) {
                        throw new Error(`Embedding count mismatch: expected ${chunks.length}, received ${embeddings.length}`);
                    }

                    // Upsert post into database
                    const client = await db.getClient();
                    try {
                        await client.query('BEGIN');

                        let internalPostId;
                        if (existing) {
                            const updateRes = await client.query(`
                                UPDATE wp_posts
                                SET post_type = $1,
                                    title = $2,
                                    url = $3,
                                    slug = $4,
                                    content = $5,
                                    excerpt = $6,
                                    content_hash = $7,
                                    modified_gmt = $8,
                                    updated_at = CURRENT_TIMESTAMP
                                WHERE wp_id = $9
                                RETURNING id;
                            `, [
                                item.post_type,
                                title,
                                item.url,
                                item.slug,
                                content,
                                item.excerpt,
                                hash,
                                item.modified_gmt,
                                item.wp_id
                            ]);
                            internalPostId = updateRes.rows[0].id;

                            // Delete old chunks before re-inserting
                            await client.query('DELETE FROM wp_post_chunks WHERE post_id = $1;', [internalPostId]);
                            updatedCount++;
                        } else {
                            const insertRes = await client.query(`
                                INSERT INTO wp_posts (
                                    wp_id, post_type, title, url, slug, content, excerpt, content_hash, modified_gmt
                                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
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
                            internalPostId = insertRes.rows[0].id;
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

            const elapsedSec = ((Date.now() - startedAt.getTime()) / 1000).toFixed(2);
            const summaryMessage = `Sync completed in ${elapsedSec}s. Fetched: ${items.length}, New: ${newCount}, Updated: ${updatedCount}, Skipped: ${skippedCount}, Chunks: ${totalChunksCreated}`;
            logger.info(`=== ${summaryMessage} ===`);

            // Invalidate caches and refresh statistics if data changed
            if (newCount > 0 || updatedCount > 0) {
                embeddingClient.clearQueryCache();
                try {
                    const { searchService } = require('./searchService');
                    searchService.clearCache();
                } catch (e) {}

                await db.query('ANALYZE wp_posts; ANALYZE wp_post_chunks;').catch(() => {});
            }

            if (syncMetaId) {
                await db.query(`
                    UPDATE wp_sync_meta
                    SET status = 'completed',
                        total_fetched = $1,
                        total_embedded = $2,
                        total_chunks = $3,
                        message = $4,
                        completed_at = CURRENT_TIMESTAMP
                    WHERE id = $5;
                `, [items.length, newCount + updatedCount, totalChunksCreated, summaryMessage, syncMetaId]);
            }

            const result = {
                success: true,
                message: summaryMessage,
                stats: {
                    total_fetched: items.length,
                    new_posts: newCount,
                    updated_posts: updatedCount,
                    skipped_posts: skippedCount,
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
            this.isSyncing = false;
        }
    }
}

const syncService = new SyncService();
module.exports = { SyncService, syncService };
