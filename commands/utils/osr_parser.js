const fs = require('fs');
const lzma = require('lzma');

const MAX_OSR_BYTES = 15 * 1024 * 1024;
const MAX_LZMA_COMPRESSED_BYTES = 5 * 1024 * 1024;
const UNKNOWN_LZMA_SIZE = 0xFFFFFFFFFFFFFFFFn;

/**
 * Descomprime un stream LZMA validando su cabecera para evitar bombas de descompresión (OOM).
 */
function safeLzmaDecompress(compressed, maxOutputBytes = 12 * 1024 * 1024) {
    if (!Buffer.isBuffer(compressed) || compressed.length < 13) {
        throw new Error('Stream LZMA inválido o incompleto');
    }
    if (compressed.length > MAX_LZMA_COMPRESSED_BYTES) {
        throw new Error('Stream LZMA comprimido excede el límite permitido');
    }
    // Cabecera LZMA estándar: [props:1][dictSize:4][uncompressedSize:8 uint64 LE]
    const declaredSize = compressed.readBigUInt64LE(5);
    if (declaredSize === UNKNOWN_LZMA_SIZE || declaredSize > BigInt(maxOutputBytes)) {
        throw new Error(`Tamaño descomprimido LZMA rechazado por seguridad (máx ${maxOutputBytes} bytes)`);
    }
    const decomp = lzma.decompress(compressed);
    const outBuf = typeof decomp === 'string' ? Buffer.from(decomp, 'utf8') : Buffer.from(decomp);
    if (outBuf.length > maxOutputBytes) {
        throw new Error('Salida descomprimida LZMA excede el límite permitido');
    }
    return outBuf;
}

class OSRParser {
    constructor(buffer) {
        if (!Buffer.isBuffer(buffer) || buffer.length > MAX_OSR_BYTES) {
            throw new Error('Archivo .osr inválido o demasiado grande');
        }
        this.buffer = buffer;
        this.offset = 0;
    }

    readByte() {
        const val = this.buffer.readUInt8(this.offset);
        this.offset += 1;
        return val;
    }

    readShort() {
        const val = this.buffer.readUInt16LE(this.offset);
        this.offset += 2;
        return val;
    }

    readInt() {
        const val = this.buffer.readUInt32LE(this.offset);
        this.offset += 4;
        return val;
    }

    readLong() {
        // Usa readBigInt64LE si node es suficientemente nuevo
        const val = this.buffer.readBigInt64LE(this.offset);
        this.offset += 8;
        return val;
    }

    readULEB128() {
        let result = 0;
        let shift = 0;
        while (shift <= 28) {
            const byte = this.readByte();
            result |= (byte & 0x7F) << shift;
            if ((byte & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
        throw new Error('ULEB128 inválido en archivo .osr');
    }

    readString() {
        const flag = this.readByte();
        if (flag === 0x00) {
            return '';
        }
        if (flag === 0x0b) {
            const length = this.readULEB128();
            if (length < 0 || this.offset + length > this.buffer.length) {
                throw new Error('Longitud de cadena fuera de rango en .osr');
            }
            const str = this.buffer.toString('utf8', this.offset, this.offset + length);
            this.offset += length;
            return str;
        }
        return '';
    }

    parse() {
        try {
            const data = {};
            data.gameMode = this.readByte();
            data.gameVersion = this.readInt();
            data.beatmapMD5 = this.readString();
            data.playerName = this.readString();
            data.replayMD5 = this.readString();
            data.count300 = this.readShort();
            data.count100 = this.readShort();
            data.count50 = this.readShort();
            data.countGeki = this.readShort();
            data.countKatu = this.readShort();
            data.countMiss = this.readShort();
            data.totalScore = this.readInt();
            data.maxCombo = this.readShort();
            data.perfect = this.readByte() === 1;
            data.mods = this.readInt();
            data.lifeBar = this.readString();
            data.timestamp = this.readLong();
            data.replayLength = this.readInt();
            if (data.replayLength < 0 || this.offset + data.replayLength > this.buffer.length) {
                throw new Error('replayLength fuera de rango en archivo .osr');
            }
            // Omitimos los frames comprimidos en el parseo de cabecera
            this.offset += data.replayLength;
            if (this.offset + 8 <= this.buffer.length) {
                data.scoreId = this.readLong();
            } else {
                data.scoreId = 0n;
            }
            
            // Lazer Extra JSON (limitado a 1 MB descomprimido contra bombas LZMA)
            const extra = this.buffer.slice(this.offset);
            if (extra.length > 17 && extra.length <= 512 * 1024) {
                const lzmaData = extra.slice(4);
                try {
                    const decompressed = safeLzmaDecompress(lzmaData, 1024 * 1024);
                    data.lazerScoreInfo = JSON.parse(decompressed.toString('utf8'));
                } catch {}
            }
            
            return data;
        } catch (e) {
            console.error("Error al parsear archivo .osr:", e.message);
            return null;
        }
    }
}

function parseOSR(buffer) {
    try {
        const parser = new OSRParser(buffer);
        return parser.parse();
    } catch (e) {
        console.error("Error al inicializar OSRParser:", e.message);
        return null;
    }
}

module.exports = { parseOSR, OSRParser, safeLzmaDecompress };
