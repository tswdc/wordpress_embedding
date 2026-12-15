# WordPress Semantic Search Microservice

Standalone semantic embedding search microservice for WordPress posts and pages using `pgvector` and the existing local SentenceTransformer embedding microservice (`intfloat/multilingual-e5-large-instruct`).

## Features
- **Semantic Search**: Fast cosine vector similarity search using PostgreSQL `pgvector` with HNSW indexing (`vector_cosine_ops`).
- **Hybrid Ranking**: Blends vector embeddings with Trigram (`pg_trgm`) keyword matching for high accuracy on Thai and English terminology.
- **Direct Source Attribution**: Always returns the WordPress title, source URL, relevant matched text snippet, and similarity score.
- **Incremental Synchronization**: Hashes post content (`MD5`) and tracks `modified_gmt` to only re-embed new or changed articles, saving CPU/GPU time.
- **Periodic Crawler**: Background scheduler (`node-cron`) automatically polls WordPress for new or updated articles on a configurable schedule.
- **Rotating Operation Logs**: Writes all operations, crawling status, and search queries to `log/wp_service-%DATE%.log` with daily rotation, 20MB file caps, and automatic gzip compression.

---

## Configuration (`.env.local`)

```bash
# WordPress API URL
WORDPRESS_API_URL=https://pharmacy.wu.ac.th
WORDPRESS_TIMEOUT=500

# Service Port
PORT=8003
HOST=127.0.0.1

# PostgreSQL Database Configuration
PSQL_HOST=127.0.0.1
PSQL_PORT=5432
PSQL_USER=chatbot
PSQL_PASS=your_postgres_password
PSQL_DB=wp_embedding

# Existing Embedding Microservice (port 8001)
EMBEDDING_API_URL=http://127.0.0.1:8001/
BATCH_EMBED=embed
QUERY_EMBED=embed-query

# Periodic Sync Scheduler (Cron expression: every 6 hours)
SYNC_CRON="0 */6 * * *"
SYNC_ON_STARTUP=false

# Logging
LOG_LEVEL=info
```

---

## REST API Reference

### 1. Semantic Search
#### `GET /api/search`
**Query Parameters:**
- `q` or `query` (required): Search term (e.g. `?q=หลักสูตรเภสัช`)
- `limit` (optional, default 5): Number of results (1-50)
- `type` (optional, default `all`): Filter by `post`, `page`, or `all`
- `threshold` (optional, default 0.25): Minimum cosine similarity

**Example Request:**
```bash
curl "http://127.0.0.1:8003/api/search?q=หลักสูตรเภสัช&limit=2"
```

#### `POST /api/search`
**Request Body:**
```json
{
  "query": "รับสมัคร TCAS รอบ 2",
  "limit": 5,
  "type": "all",
  "threshold": 0.25
}
```

**Example Response:**
```json
{
  "success": true,
  "query": "รับสมัคร TCAS รอบ 2",
  "count": 1,
  "results": [
    {
      "wp_id": 103,
      "type": "post",
      "title": "กำหนดการรับสมัครนักศึกษาใหม่ TCAS รอบ 2 โควตาภาคใต้ ประจำปี 2568",
      "url": "https://pharmacy.wu.ac.th/tcas68-quota-announcement",
      "slug": "tcas68-quota-announcement",
      "similarity": 0.9264,
      "score": 0.7612,
      "matched_passage": "สำนักวิชาเภสัชศาสตร์ มหาวิทยาลัยวลัยลักษณ์ ประกาศรับสมัครบุคคลเข้าศึกษา...",
      "excerpt": "ประกาศรับสมัครนักศึกษาใหม่ TCAS รอบ 2 โควตาภาคใต้...",
      "modified": "2024-07-01T14:20:00.000Z"
    }
  ]
}
```

---

### 2. Service Status & Health
- `GET /health`: Overall health and connectivity to PostgreSQL and the Embedding Microservice.
- `GET /api/status`: Number of indexed posts, pages, chunks, and last sync timestamp.

---

### 3. Synchronization
- `POST /api/sync`: Manually trigger crawler sync.
  - Body/Query parameter `force=true`: Force re-indexing of all posts even if unchanged.
  - Body/Query parameter `async=false`: Wait for sync to complete before responding (default is async background run).
- `GET /api/sync/status`: Check progress of active synchronization job.

---

## CLI Commands

```bash
# Verify and initialize PostgreSQL schema & indexes
npm run init-db

# Run manual WordPress synchronization
npm run sync

# Run force sync (re-embed all posts)
node scripts/sync.js --force

# Seed sample data for local testing
node scripts/seedSampleData.js

# Test semantic search queries
npm test

# Start server directly
npm start
```

---

## PM2 Process Management

```bash
# Start with PM2
pm2 start ecosystem.config.js

# Check status
pm2 status wordpress-embedding

# View live logs
pm2 logs wordpress-embedding
```
