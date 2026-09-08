// test/testSearch.js - Test semantic search engine
const { searchService } = require('../lib/searchService');
const { db } = require('../lib/db');

async function runTest() {
    console.log('=== Running Semantic Search Tests ===\n');

    const testQueries = [
        'กิจกรรมนักศึกษาและค่ายวิชาการ',
        'หลักสูตรบริบาลเภสัชกรรมเรียนกี่ปี',
        'การรับสมัครรอบโควตาภาคใต้ GPAX เท่าไหร่'
    ];

    for (const query of testQueries) {
        console.log(`--- Query: "${query}" ---`);
        const response = await searchService.search(query, { limit: 2 });
        console.log(`Matched ${response.count} results:`);
        for (const res of response.results) {
            console.log(`  * [Score: ${res.score} | Sim: ${res.similarity}]`);
            console.log(`    Title: ${res.title}`);
            console.log(`    URL:   ${res.url}`);
            console.log(`    Snippet: ${res.matched_passage.slice(0, 100)}...`);
        }
        console.log('');
    }
}

runTest().catch(err => {
    console.error('Search test error:', err);
    process.exit(1);
}).finally(() => db.close());
