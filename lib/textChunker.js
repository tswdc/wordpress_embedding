// lib/textChunker.js - HTML cleaning and semantic text chunking
const cheerio = require('cheerio');
const crypto = require('crypto');

class TextChunker {
    constructor(options = {}) {
        this.chunkSize = options.chunkSize || 600;       // target chunk size in characters
        this.chunkOverlap = options.chunkOverlap || 100; // character overlap between chunks
        this.minChunkSize = options.minChunkSize || 50;   // discard tiny residue chunks
    }

    /**
     * Cleans raw HTML from WordPress content.rendered
     * Strips scripts, styles, navigations, normalizes whitespace.
     */
    cleanHtml(html) {
        if (!html || typeof html !== 'string') {
            if (html && typeof html === 'object' && typeof html.rendered === 'string') {
                html = html.rendered;
            } else if (html != null && typeof html !== 'object') {
                html = String(html);
            } else {
                return '';
            }
        }

        try {
            const $ = cheerio.load(html, null, false);

            // Remove non-content tags
            $('script, style, noscript, svg, iframe, nav, header, footer, form').remove();

            // Insert linebreaks before block elements to preserve logical paragraphs
            $('p, div, br, h1, h2, h3, h4, h5, h6, li, tr').each((_, el) => {
                $(el).prepend('\n');
            });

            // Extract plain text
            let text = $.text();

            // Decode and normalize whitespace
            text = text
                .replace(/[\r\t\f\v]/g, ' ')
                .replace(/\u00a0/g, ' ') // non-breaking space
                .replace(/ +/g, ' ')
                .replace(/\n\s*\n+/g, '\n\n')
                .trim();

            return text;
        } catch (e) {
            // Fallback regex cleaning if cheerio encounters issue
            return String(html)
                .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
                .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
        }
    }

    /**
     * Computes MD5 hash of title + content to detect changes
     */
    computeHash(title, content) {
        const cleanTitle = typeof title === 'string' ? title.trim() : (title != null && typeof title !== 'object' ? String(title).trim() : '');
        const cleanContent = typeof content === 'string' ? content.trim() : (content != null && typeof content !== 'object' ? String(content).trim() : '');
        const text = `${cleanTitle}::${cleanContent}`;
        return crypto.createHash('md5').update(text, 'utf8').digest('hex');
    }

    /**
     * Splits cleaned text into overlapping chunks
     * Generates both plain chunk text and contextual passage text (with title).
     */
    chunkText(title, content, url) {
        const cleanTitle = typeof title === 'string' ? title.trim() : (title != null && typeof title !== 'object' ? String(title).trim() : '');
        const cleanContent = this.cleanHtml(content);

        if (!cleanContent && !cleanTitle) {
            return [];
        }

        // If total content is within chunk limit, return single chunk
        if (cleanContent.length <= this.chunkSize) {
            const passage = cleanTitle 
                ? `หัวข้อ: ${cleanTitle}\nเนื้อหา: ${cleanContent}`
                : cleanContent;
            return [{
                index: 0,
                text: cleanContent || cleanTitle,
                passage: passage
            }];
        }

        const chunks = [];
        let start = 0;
        let index = 0;

        while (start < cleanContent.length) {
            let end = start + this.chunkSize;

            if (end < cleanContent.length) {
                // Try to find a natural break point (newline, period, Thai space, comma)
                const searchSlice = cleanContent.slice(Math.max(start + this.chunkSize - 100, start), Math.min(end + 50, cleanContent.length));
                const relativeSearchStart = Math.max(start + this.chunkSize - 100, start);

                const breakPositions = [
                    searchSlice.lastIndexOf('\n'),
                    searchSlice.lastIndexOf('. '),
                    searchSlice.lastIndexOf(' '),
                    searchSlice.lastIndexOf('ฯ') // Thai sentence terminal
                ].filter(pos => pos !== -1);

                if (breakPositions.length > 0) {
                    const bestRelativeBreak = Math.max(...breakPositions);
                    end = relativeSearchStart + bestRelativeBreak + 1;
                }
            } else {
                end = cleanContent.length;
            }

            const chunkText = cleanContent.slice(start, end).trim();

            if (chunkText.length >= this.minChunkSize || (chunks.length === 0 && chunkText.length > 0)) {
                const passage = cleanTitle 
                    ? `หัวข้อ: ${cleanTitle}\nเนื้อหา: ${chunkText}`
                    : chunkText;

                chunks.push({
                    index: index++,
                    text: chunkText,
                    passage: passage
                });
            }

            if (end >= cleanContent.length) break;

            // Move forward by chunkSize - chunkOverlap
            start = Math.max(end - this.chunkOverlap, start + 1);
        }

        return chunks;
    }
}

const textChunker = new TextChunker();
module.exports = { TextChunker, textChunker };
