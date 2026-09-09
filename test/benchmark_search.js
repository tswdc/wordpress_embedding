// test/benchmark_search.js - Latency and performance verification
const { searchService } = require('../lib/searchService');
const { embeddingClient } = require('../lib/embeddingClient');
const { db } = require('../lib/db');

async function main() {
    console.log('================================================================');
    console.log('   WordPress Semantic Search Sub-1000ms Latency Benchmark       ');
    console.log('================================================================\n');

    // Ensure schema and settings are initialized
    await db.initSchema();

    // Clear caches for clean benchmark
    embeddingClient.clearQueryCache();
    searchService.clearCache();

    const queries = [
        'admission',
        'ค่าเทอม เภสัชศาสตร์',
        'อาจารย์ประจำสาขา',
        'ทุนการศึกษา',
        'Doctor of Pharmacy program',
        'TCAS Portfolio'
    ];

    console.log('--- Phase 1: Cold Searches (Cache Miss, Full Pipeline) ---');
    const coldLatencies = [];
    for (const q of queries) {
        const res = await searchService.search(q, { limit: 5 });
        const took = res.took_ms;
        coldLatencies.push(took);
        const pass = took < 1000;
        console.log(`[${pass ? 'PASS' : 'FAIL'}] Query: "${q}" | Latency: ${took}ms (Embed: ${res.timings?.embed_ms}ms, DB: ${res.timings?.db_ms}ms) | Found: ${res.count}`);
        if (!pass) {
            console.error(`ERROR: Query "${q}" exceeded 1000ms limit! Took: ${took}ms`);
        }
    }

    console.log('\n--- Phase 2: Repeat Searches (Cache Hit) ---');
    const cacheLatencies = [];
    for (const q of queries) {
        const res = await searchService.search(q, { limit: 5 });
        const took = res.took_ms;
        cacheLatencies.push(took);
        const pass = took < 50;
        console.log(`[${pass ? 'PASS' : 'FAIL'}] Query: "${q}" | Latency: ${took}ms | Cached: ${res.cached}`);
    }

    const avgCold = (coldLatencies.reduce((a, b) => a + b, 0) / coldLatencies.length).toFixed(1);
    const maxCold = Math.max(...coldLatencies).toFixed(1);
    const minCold = Math.min(...coldLatencies).toFixed(1);

    const avgCached = (cacheLatencies.reduce((a, b) => a + b, 0) / cacheLatencies.length).toFixed(1);

    console.log('\n================================================================');
    console.log(`Cold Searches   -> Avg: ${avgCold}ms | Min: ${minCold}ms | Max: ${maxCold}ms (Target: < 1000ms)`);
    console.log(`Cached Searches -> Avg: ${avgCached}ms (Target: < 50ms)`);
    console.log('================================================================');

    const allPassed = coldLatencies.every(t => t < 1000);
    if (!allPassed) {
        console.error('FAILED: One or more queries failed sub-1000ms target!');
        process.exit(1);
    } else {
        console.log('SUCCESS: All queries strictly met sub-1000ms requirement!');
    }
}

main().catch(err => {
    console.error('Benchmark error:', err);
    process.exit(1);
}).finally(() => db.close());
