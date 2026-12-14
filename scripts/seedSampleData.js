// scripts/seedSampleData.js - Seeds realistic sample posts for testing embedding & search
const { db } = require('../lib/db');
const { textChunker } = require('../lib/textChunker');
const { embeddingClient } = require('../lib/embeddingClient');
const { logger } = require('../lib/logger');

const SAMPLE_POSTS = [
    {
        wp_id: 101,
        post_type: 'post',
        title: 'โครงการค่ายเสริมสร้างทักษะทางวิชาการและวิชาชีพเภสัชกรรม ประจำปีการศึกษา 2567',
        url: 'https://pharmacy.wu.ac.th/student-camp-2024',
        slug: 'student-camp-2024',
        content: `
            <p>สำนักวิชาเภสัชศาสตร์ มหาวิทยาลัยวลัยลักษณ์ จัดกิจกรรมโครงการค่ายเสริมสร้างทักษะทางวิชาการและวิชาชีพเภสัชกรรมสำหรับนักศึกษาชั้นปีที่ 1-6 ณ อาคารปฏิบัติการเภสัชกรรมและการแพทย์ทางเลือก เพื่อเตรียมความพร้อมในการปฏิบัติงานบริบาลเภสัชกรรมในโรงพยาบาลและร้านยาชุมชน</p>
            <p>กิจกรรมประกอบด้วยการฝึกทักษะการให้คำปรึกษาด้านการใช้ยาแก่ผู้ป่วย การตรวจติดตามผลการใช้ยา และการจำลองสถานการณ์การจ่ายยาในร้านยาชุมชน นักศึกษาได้เรียนรู้ประสบการณ์จริงจากอาจารย์เภสัชกรผู้เชี่ยวชาญ</p>
        `,
        excerpt: 'กิจกรรมเสริมสร้างทักษะทางวิชาการและวิชาชีพเภสัชกรรมสำหรับนักศึกษาเภสัชศาสตร์ ม.วลัยลักษณ์',
        modified_gmt: '2024-06-15T08:30:00Z'
    },
    {
        wp_id: 102,
        post_type: 'page',
        title: 'หลักสูตรเภสัชศาสตรบัณฑิต สาขาวิชาการบริบาลทางเภสัชกรรม (หลักสูตร 6 ปี)',
        url: 'https://pharmacy.wu.ac.th/curriculum-pharm-care',
        slug: 'curriculum-pharm-care',
        content: `
            <h2>รายละเอียดหลักสูตร</h2>
            <p>หลักสูตรเภสัชศาสตรบัณฑิต สาขาวิชาการบริบาลทางเภสัชกรรม (Doctor of Pharmacy Program in Pharmaceutical Care) มหาวิทยาลัยวลัยลักษณ์ ได้รับการรับรองจากสภาเภสัชกรรม ใช้เวลาศึกษา 6 ปีการศึกษา มุ่งเน้นการดูแลผู้ป่วยอย่างรอบด้าน การติดตามอาการไม่พึงประสงค์จากการใช้ยา และการทำงานร่วมกับทีมสหวิชาชีพในโรงพยาบาล</p>
            <p>คุณสมบัติของผู้สมัคร: สำเร็จการศึกษาระดับมัธยมศึกษาตอนปลาย แผนการเรียนวิทยาศาสตร์-คณิตศาสตร์ ผ่านการคัดเลือกในระบบ TCAS รอบ 1 Portfolio, รอบ 2 Quota, หรือรอบ 3 Admission</p>
        `,
        excerpt: 'ข้อมูลหลักสูตรเภสัชศาสตรบัณฑิต การบริบาลทางเภสัชกรรม 6 ปี ม.วลัยลักษณ์',
        modified_gmt: '2024-05-10T10:00:00Z'
    },
    {
        wp_id: 103,
        post_type: 'post',
        title: 'กำหนดการรับสมัครนักศึกษาใหม่ TCAS รอบ 2 โควตาภาคใต้ ประจำปี 2568',
        url: 'https://pharmacy.wu.ac.th/tcas68-quota-announcement',
        slug: 'tcas68-quota-announcement',
        content: `
            <p>สำนักวิชาเภสัชศาสตร์ มหาวิทยาลัยวลัยลักษณ์ ประกาศรับสมัครบุคคลเข้าศึกษาในหลักสูตรเภสัชศาสตรบัณฑิต ในระบบ TCAS รอบ 2 (โควตา 14 จังหวัดภาคใต้) ผู้สมัครจะต้องมีเกรดเฉลี่ยสะสม (GPAX) ไม่ต่ำกว่า 3.00 ในกลุ่มสาระการเรียนรู้วิทยาศาสตร์และคณิตศาสตร์</p>
            <p>เปิดรับสมัครทางระบบออนไลน์ที่เว็บไซต์ entry.wu.ac.th ตั้งแต่วันที่ 15 กุมภาพันธ์ ถึง 25 มีนาคม พร้อมส่งเอกสารรับรองคุณสมบัติทางไปรษณีย์</p>
        `,
        excerpt: 'ประกาศรับสมัครนักศึกษาใหม่ TCAS รอบ 2 โควตาภาคใต้ สำนักวิชาเภสัชศาสตร์ มหาวิทยาลัยวลัยลักษณ์',
        modified_gmt: '2024-07-01T14:20:00Z'
    }
];

async function seed() {
    if (process.env.ALLOW_SAMPLE_SEED !== 'true') {
        logger.warn('seedSampleData.js aborted: sample posts contain non-existent test URLs and must not be seeded into production. Set ALLOW_SAMPLE_SEED=true to override.');
        return;
    }

    console.log('Seeding sample posts and generating embeddings via microservice...');
    await db.initSchema();

    for (const item of SAMPLE_POSTS) {
        const hash = textChunker.computeHash(item.title, item.content);
        const chunks = textChunker.chunkText(item.title, item.content, item.url);
        const passageTexts = chunks.map(c => c.passage);

        console.log(`Generating embeddings for "${item.title}" (${chunks.length} chunks)...`);
        const embeddings = await embeddingClient.batchEmbed(passageTexts);

        const client = await db.getClient();
        try {
            await client.query('BEGIN');

            const postRes = await client.query(`
                INSERT INTO wp_posts (wp_id, post_type, title, url, slug, content, excerpt, content_hash, modified_gmt)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT (wp_id) DO UPDATE
                SET title = EXCLUDED.title,
                    url = EXCLUDED.url,
                    content = EXCLUDED.content,
                    excerpt = EXCLUDED.excerpt,
                    content_hash = EXCLUDED.content_hash,
                    modified_gmt = EXCLUDED.modified_gmt,
                    updated_at = CURRENT_TIMESTAMP
                RETURNING id;
            `, [
                item.wp_id,
                item.post_type,
                item.title,
                item.url,
                item.slug,
                item.content,
                item.excerpt,
                hash,
                item.modified_gmt
            ]);

            const internalPostId = postRes.rows[0].id;
            await client.query('DELETE FROM wp_post_chunks WHERE post_id = $1;', [internalPostId]);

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
            console.log(`Successfully stored post ${item.wp_id} with ${chunks.length} embeddings.`);
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    const stats = await db.getStats();
    console.log('Seeding complete! Current Stats:', stats);
}

seed().catch(err => {
    console.error('Seed failed:', err);
    process.exit(1);
}).finally(() => db.close());
