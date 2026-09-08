// test/testChunker.js - Unit tests for TextChunker
const assert = require('assert');
const { textChunker } = require('../lib/textChunker');

console.log('Testing TextChunker...');

// Test 1: Clean HTML with scripts and tags
const rawHtml = `
    <div>
        <h1>หลักสูตรเภสัชศาสตรบัณฑิต</h1>
        <script>console.log("malicious");</script>
        <p>สำนักวิชาเภสัชศาสตร์ มหาวิทยาลัยวลัยลักษณ์ มุ่งผลิตเภสัชกรที่มีคุณภาพ&nbsp;มีคุณธรรม</p>
        <ul>
            <li>การบริบาลทางเภสัชกรรม (Pharmaceutical Care)</li>
            <li>วิทยาศาสตร์ทางเภสัชกรรม (Pharmaceutical Sciences)</li>
        </ul>
    </div>
`;

const cleaned = textChunker.cleanHtml(rawHtml);
console.log('Cleaned text output:\n', cleaned);

assert(!cleaned.includes('script'), 'Should remove script tag');
assert(!cleaned.includes('console.log'), 'Should remove script content');
assert(cleaned.includes('หลักสูตรเภสัชศาสตรบัณฑิต'), 'Should retain h1');
assert(cleaned.includes('การบริบาลทางเภสัชกรรม'), 'Should retain list items');
assert(!cleaned.includes('&nbsp;'), 'Should decode HTML entities');

// Test 2: Chunking
const title = 'หลักสูตรเภสัชศาสตรบัณฑิต ม.วลัยลักษณ์';
const chunks = textChunker.chunkText(title, cleaned, 'https://pharmacy.wu.ac.th/course');
console.log(`Generated ${chunks.length} chunks.`);

assert(chunks.length > 0, 'Should generate at least 1 chunk');
assert(chunks[0].passage.includes('หัวข้อ: หลักสูตรเภสัชศาสตรบัณฑิต'), 'Passage should include contextual title');
assert(chunks[0].text.length > 0, 'Chunk text should not be empty');

// Test 3: Hash computation
const hash1 = textChunker.computeHash('Title A', 'Content A');
const hash2 = textChunker.computeHash('Title A', 'Content A');
const hash3 = textChunker.computeHash('Title A', 'Content B');

assert.strictEqual(hash1, hash2, 'Identical content should yield identical hash');
assert.notStrictEqual(hash1, hash3, 'Different content should yield different hash');

console.log('All TextChunker tests PASSED successfully!');
