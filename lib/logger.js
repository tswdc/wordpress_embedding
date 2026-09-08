// lib/logger.js - Logging service with Winston and DailyRotateFile
const fs = require('fs');
const path = require('path');
const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');
const { config } = require('./config');

class Logger {
    constructor(context = 'WP-SERVICE') {
        this.context = context;
        const logDir = config.LOG_DIR;

        // Ensure the log directory exists
        try {
            if (!fs.existsSync(logDir)) {
                fs.mkdirSync(logDir, { recursive: true });
            }
        } catch (e) {
            console.error(`Could not create log directory: ${logDir}`, e);
        }

        const customFormat = winston.format.printf(({ level, message, timestamp, ...meta }) => {
            let logMsg = `${timestamp} [${this.context.toUpperCase()}] [${level.toUpperCase()}] ${message}`;
            if (Object.keys(meta).length > 0 && meta.metadata && Object.keys(meta.metadata).length > 0) {
                logMsg += ` ${JSON.stringify(meta.metadata)}`;
            }
            return logMsg;
        });

        const rotateTransport = new DailyRotateFile({
            filename: path.join(logDir, 'wp_service-%DATE%.log'),
            datePattern: 'YYYY-MM-DD',
            zippedArchive: true, // Compress rotated logs (.gz)
            maxSize: '20m',      // 20MB maximum size per file
            maxFiles: '14d',     // Retain logs for 14 days
            level: config.LOG_LEVEL || 'info',
            handleExceptions: true
        });

        const consoleTransport = new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
                winston.format.printf(({ level, message, timestamp }) => {
                    return `${timestamp} [${this.context}] ${level}: ${message}`;
                })
            )
        });

        this.winstonLogger = winston.createLogger({
            level: config.LOG_LEVEL || 'info',
            format: winston.format.combine(
                winston.format.timestamp({ format: 'YYYY-MM-DDTHH:mm:ss.SSSZ' }),
                customFormat
            ),
            transports: [
                consoleTransport,
                rotateTransport
            ]
        });
    }

    info(message, meta) {
        this.winstonLogger.info(message, meta ? { metadata: meta } : undefined);
    }

    warn(message, meta) {
        this.winstonLogger.warn(message, meta ? { metadata: meta } : undefined);
    }

    error(message, meta) {
        this.winstonLogger.error(message, meta ? { metadata: meta } : undefined);
    }

    debug(message, meta) {
        this.winstonLogger.debug(message, meta ? { metadata: meta } : undefined);
    }
}

const logger = new Logger('WP-SERVICE');
module.exports = { Logger, logger };
